const { query, pool } = require('../config/db');
const { ensureReconciliationTables } = require('../services/logisticsReconciliationService');
const { captureMarketingContact } = require('../services/whatsappService');

const verifyKaiSecret = (req, res) => {
  const expected = String(process.env.KAI_TICKET_SECRET || process.env.KAI_BROADCAST_KEY || '').trim();
  if (!expected) {
    res.status(503).json({ status: 'ERROR', message: 'KAI_TICKET_SECRET no está configurado.' });
    return false;
  }
  const provided = String(req.headers['x-kai-secret'] || req.headers['x-kai-broadcast-key'] || '').trim();
  if (provided !== expected) {
    res.status(401).json({ status: 'ERROR', message: 'No autorizado.' });
    return false;
  }
  return true;
};

const normalizeLogisticsPhone = (raw) => {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('09') && digits.length === 10) return '593' + digits.slice(1);
  if (digits.length === 9 && digits.startsWith('9')) return '593' + digits;
  return digits.length >= 9 ? digits : '';
};

const extractLogisticsContact = (assignedData) => {
  const data = (assignedData && typeof assignedData === 'object' && !Array.isArray(assignedData)) ? assignedData : {};
  let name = '';
  let phone = '';
  let email = '';
  let group = '';
  const keys = Object.keys(data);

  for (const rawKey of keys) {
    if (rawKey === 'batch_codes' || rawKey === 'cantidad') continue;
    const rawVal = data[rawKey];
    if (rawVal === null || rawVal === undefined) continue;
    const valStr = typeof rawVal === 'string' || typeof rawVal === 'number' ? String(rawVal).trim() : '';
    if (!valStr) continue;

    const normKey = rawKey.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

    if (!phone && /(whatsapp|telefono|tel|celular|movil|phone|contacto|numero|cel)/.test(normKey)) {
      const candidate = normalizeLogisticsPhone(valStr);
      if (candidate) phone = candidate;
    } else if (!email && /(email|correo|mail)/.test(normKey)) {
      if (valStr.includes('@')) email = valStr.toLowerCase();
    } else if (!name && /(nombre|name|beneficiario|responsable|persona|cliente|familia|donante|padrino|encargado)/.test(normKey)) {
      name = valStr;
    } else if (!group && /(grupo|sector|comunidad|parroquia|zona|curso|ministerio|area|equipo|barrio|ciudadela)/.test(normKey)) {
      group = valStr;
    }
  }

  // Fallback por valor si no coincidió nombre de clave para teléfono o email
  if (!phone) {
    for (const rawKey of keys) {
      if (rawKey === 'batch_codes' || rawKey === 'cantidad') continue;
      const valStr = typeof data[rawKey] === 'string' || typeof data[rawKey] === 'number' ? String(data[rawKey]).trim() : '';
      if (!valStr) continue;
      const digits = valStr.replace(/\D/g, '');
      if (digits.length >= 9 && digits.length <= 15 && !valStr.includes('@')) {
        const candidate = normalizeLogisticsPhone(valStr);
        if (candidate) { phone = candidate; break; }
      }
    }
  }

  return {
    name: name || 'Amigo(a)',
    phone,
    email,
    group,
    keys: keys.filter(k => k !== 'batch_codes' && k !== 'cantidad')
  };
};

const syncLogisticsContactToKai = async (assignedData, { campaignName = '', status = 'DISPATCHED', itemCodes = [] } = {}) => {
  const c = extractLogisticsContact(assignedData);
  if (!c.phone && !c.email) return;
  await captureMarketingContact({
    platform: 'tickets-logistica',
    full_name: c.name,
    email: c.email,
    phone: c.phone,
    source_action: status === 'RECEIVED' ? 'logistics_received' : 'logistics_dispatched',
    segment_tag: status === 'RECEIVED' ? 'Entregado' : 'Pendiente',
    metadata: { campaign_name: campaignName, group: c.group, codes: itemCodes, status }
  });
};

// Helper interno: resuelve todas las filas activas de un lote a partir de un ítem
const resolveBatchRows = async (campaignId, item, clientQuery = query, lockRows = false) => {
  const rawCodes = Array.isArray(item?.assigned_data?.batch_codes) && item.assigned_data.batch_codes.length > 0
    ? item.assigned_data.batch_codes.map(c => String(c).trim()).filter(Boolean)
    : [item.item_code];
  if (!rawCodes.includes(item.item_code)) {
    rawCodes.push(item.item_code);
  }
  const uniqueCodes = [...new Set(rawCodes)];

  const res = await clientQuery(
    `SELECT id, item_code, status, delivered_quantity, assigned_data, dispatched_at, received_at
     FROM logistics_items
     WHERE campaign_id = $1 AND item_code = ANY($2::varchar[])
     ORDER BY item_code ASC${lockRows ? ' FOR UPDATE' : ''}`,
    [campaignId, uniqueCodes]
  );

  const activeRows = (res.rows || []).filter(row => (
    row.id === item.id ||
    (row.status !== 'AVAILABLE' && (!Array.isArray(row.assigned_data?.batch_codes) || row.assigned_data.batch_codes.includes(item.item_code)))
  ));

  const receivedRows = activeRows.filter(r => r.status === 'RECEIVED');
  const pendingRows = activeRows.filter(r => r.status === 'DISPATCHED');

  return {
    rows: activeRows,
    total: activeRows.length,
    receivedRows,
    pendingRows,
    receivedCount: receivedRows.length,
    pendingCount: pendingRows.length
  };
};

// Helper interno: desvincular un código liberado de los batch_codes de sus hermanos
const detachFromBatchSiblings = async (campaignId, current) => {
  const rawCodes = Array.isArray(current?.assigned_data?.batch_codes) ? current.assigned_data.batch_codes : [];
  const remainingCodes = [...new Set(rawCodes.map(c => String(c).trim()).filter(c => c && c !== current.item_code))];
  if (remainingCodes.length === 0) return;

  await query(
    `UPDATE logistics_items
     SET assigned_data = jsonb_set(
       jsonb_set(
         COALESCE(assigned_data, '{}'::jsonb),
         '{batch_codes}',
         $3::jsonb
       ),
       '{cantidad}',
       to_jsonb($4::integer)
     )
     WHERE campaign_id = $1
       AND item_code = ANY($2::varchar[])
       AND status <> 'AVAILABLE'
       AND (assigned_data->'batch_codes') ? $5`,
    [campaignId, remainingCodes, JSON.stringify(remainingCodes), remainingCodes.length, current.item_code]
  );
};

// Obtener todas las campañas con métricas en tiempo real
exports.getCampaigns = async (req, res) => {
  const user = req.user;
  try {
    let sql = `
      SELECT 
        c.*,
        u.name as organizer_name,
        COUNT(i.id) FILTER (WHERE i.status = 'AVAILABLE')::integer as available_count,
        COUNT(i.id) FILTER (WHERE i.status = 'DISPATCHED')::integer as dispatched_count,
        COUNT(i.id) FILTER (WHERE i.status = 'RECEIVED')::integer as received_count,
        COUNT(i.id)::integer as total_items_count
      FROM logistics_campaigns c
      LEFT JOIN users u ON c.organizer_id = u.id
      LEFT JOIN logistics_items i ON c.id = i.campaign_id
    `;
    const params = [];

    // Separación estricta por inquilino/organizador o asignación de staff
    if (user && user.role === 'staff') {
      const orgId = user.workgroup_organizer_id;
      // Mostrar campañas asignadas específicamente al staff, o las campañas activas de su organizador si no tiene asignación restrictiva
      sql += ` WHERE (
        c.id IN (SELECT campaign_id FROM logistics_staff_assignments WHERE staff_id = $1)
        OR (
          NOT EXISTS (SELECT 1 FROM logistics_staff_assignments WHERE staff_id = $1)
          AND c.organizer_id = $2
        )
      ) AND c.status = 'active'`;
      params.push(user.id, orgId || user.id);
    } else if (user && user.role === 'organizer') {
      sql += ' WHERE c.organizer_id = $1';
      params.push(user.id);
    }

    sql += ' GROUP BY c.id, u.name ORDER BY c.created_at DESC';

    const result = await query(sql, params);
    res.json({ status: 'OK', data: result.rows });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Obtener detalle de una campaña
exports.getCampaignById = async (req, res) => {
  const { id } = req.params;
  const user = req.user;
  try {
    const targetOrgId = user?.role === 'staff' ? user.workgroup_organizer_id : user?.id;
    let sql = `SELECT c.*, u.name as organizer_name 
               FROM logistics_campaigns c
               LEFT JOIN users u ON c.organizer_id = u.id
               WHERE c.id = $1`;
    const params = [id];

    if (user?.role !== 'admin') {
      if (user?.role === 'staff') {
        sql += ` AND (c.organizer_id = $2 OR c.id IN (SELECT campaign_id FROM logistics_staff_assignments WHERE staff_id = $3))`;
        params.push(targetOrgId || user.id, user.id);
      } else {
        sql += ` AND c.organizer_id = $2`;
        params.push(targetOrgId);
      }
    }

    const result = await query(sql, params);

    if (result.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Campaña no encontrada.' });
    }

    // Obtener staff asignado con lotes
    const staffRes = await query(
      `SELECT u.id, u.name, u.email, u.phone, a.batch_start_code, a.batch_end_code, a.quantity_assigned 
       FROM logistics_staff_assignments a
       JOIN users u ON a.staff_id = u.id
       WHERE a.campaign_id = $1`,
      [id]
    );

    res.json({ 
      status: 'OK', 
      data: { 
        ...result.rows[0], 
        assigned_staff: staffRes.rows 
      } 
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Crear una nueva campaña
exports.createCampaign = async (req, res) => {
  const { name, description, total_items = 100, items_breakdown = [], form_schema = [], theme_config = {} } = req.body;
  const organizer_id = req.user?.id || null;

  try {
    await query('BEGIN');

    // 1. Crear Campaña
    const campaignResult = await query(
      `INSERT INTO logistics_campaigns (organizer_id, name, description, total_items, items_breakdown, form_schema, theme_config) 
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        organizer_id, 
        name, 
        description, 
        parseInt(total_items, 10), 
        JSON.stringify(items_breakdown || []), 
        JSON.stringify(form_schema || []), 
        JSON.stringify(theme_config || { primaryColor: '#DEB841', tenantName: 'Studio 5' })
      ]
    );
    const campaign = campaignResult.rows[0];

    // 2. Generar Items secuenciales (Ej: 001, 002... o código con prefijo)
    const count = parseInt(total_items, 10);
    const batchSize = 500;
    for (let start = 1; start <= count; start += batchSize) {
      const end = Math.min(start + batchSize - 1, count);
      let itemsValues = [];
      for (let i = start; i <= end; i++) {
        const code = String(i).padStart(4, '0'); // 0001, 0002...
        itemsValues.push(`('${campaign.id}', '${code}', 'AVAILABLE')`);
      }
      if (itemsValues.length > 0) {
        await query(`INSERT INTO logistics_items (campaign_id, item_code, status) VALUES ${itemsValues.join(',')}`);
      }
    }

    await query('COMMIT');
    res.status(201).json({ status: 'OK', data: campaign });
  } catch (error) {
    await query('ROLLBACK');
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Eliminar campaña
exports.deleteCampaign = async (req, res) => {
  const { id } = req.params;
  const user = req.user;
  try {
    const targetOrgId = user?.role === 'staff' ? user.workgroup_organizer_id : user?.id;
    await query('DELETE FROM logistics_campaigns WHERE id = $1 AND organizer_id = $2', [id, targetOrgId]);
    res.json({ status: 'OK', message: 'Campaña eliminada correctamente.' });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Obtener items/tickets de una campaña (para imprimir stickers, ver registros o exportar)
exports.getCampaignItems = async (req, res) => {
  const { campaign_id } = req.params;
  const { status, limit = 50, offset = 0, search, export_all } = req.query;

  try {
    let sql = `
      SELECT 
        i.*,
        u_disp.name as dispatched_by_name,
        u_recv.name as received_by_name
      FROM logistics_items i
      LEFT JOIN users u_disp ON i.dispatched_by = u_disp.id
      LEFT JOIN users u_recv ON i.received_by = u_recv.id
      WHERE i.campaign_id = $1
    `;
    const params = [campaign_id];

    if (status && status !== 'ALL') {
      params.push(status);
      sql += ` AND i.status = $${params.length}`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      sql += ` AND (
        LOWER(i.item_code) LIKE $${params.length} 
        OR LOWER(COALESCE(i.assigned_data->>'nombre', '')) LIKE $${params.length} 
        OR LOWER(COALESCE(i.assigned_data->>'celular', '')) LIKE $${params.length}
      )`;
    }

    sql += ' ORDER BY i.item_code ASC';

    if (export_all !== 'true') {
      params.push(parseInt(limit, 10) || 50, parseInt(offset, 10) || 0);
      sql += ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }

    const result = await query(sql, params);

    // Enriquecer cada fila con unidades reales por sticker (0/1) y progreso real del lote
    if (result.rows.length > 0) {
      const hasMultiBatch = result.rows.some(
        r => r.status !== 'AVAILABLE' && Array.isArray(r.assigned_data?.batch_codes) && r.assigned_data.batch_codes.length > 1
      );

      let batchStatusMap = new Map();
      if (hasMultiBatch) {
        if (result.rows.length > 250 || export_all === 'true') {
          const allNonAvail = await query(
            `SELECT item_code, status, assigned_data->'batch_codes' as batch_codes
             FROM logistics_items
             WHERE campaign_id = $1 AND status <> 'AVAILABLE'`,
            [campaign_id]
          );
          batchStatusMap = new Map(allNonAvail.rows.map(r => [r.item_code, r]));
        } else {
          const codeSet = new Set();
          for (const r of result.rows) {
            if (r.status === 'AVAILABLE') continue;
            codeSet.add(r.item_code);
            if (Array.isArray(r.assigned_data?.batch_codes)) {
              for (const c of r.assigned_data.batch_codes) {
                if (c) codeSet.add(String(c).trim());
              }
            }
          }
          if (codeSet.size > 0) {
            const sibRes = await query(
              `SELECT item_code, status, assigned_data->'batch_codes' as batch_codes
               FROM logistics_items
               WHERE campaign_id = $1 AND item_code = ANY($2::varchar[])`,
              [campaign_id, [...codeSet]]
            );
            batchStatusMap = new Map(sibRes.rows.map(r => [r.item_code, r]));
          }
        }
      }

      result.rows = result.rows.map(r => {
        if (r.status === 'AVAILABLE') {
          return {
            ...r,
            unit_assigned: 0,
            unit_delivered: 0,
            unit_pending: 0,
            batch_total: 0,
            batch_delivered: 0,
            batch_pending: 0
          };
        }

        const unitAssigned = 1;
        const unitDelivered = r.status === 'RECEIVED' ? 1 : 0;
        const unitPending = r.status === 'DISPATCHED' ? 1 : 0;

        const rawCodes = Array.isArray(r.assigned_data?.batch_codes) && r.assigned_data.batch_codes.length > 1
          ? [...new Set(r.assigned_data.batch_codes.map(c => String(c).trim()).filter(Boolean))]
          : null;

        if (!rawCodes) {
          return {
            ...r,
            unit_assigned: unitAssigned,
            unit_delivered: unitDelivered,
            unit_pending: unitPending,
            batch_total: 1,
            batch_delivered: unitDelivered,
            batch_pending: unitPending
          };
        }

        if (!rawCodes.includes(r.item_code)) rawCodes.push(r.item_code);
        let batchTotal = 0;
        let batchDelivered = 0;
        let batchPending = 0;

        for (const code of rawCodes) {
          const sib = batchStatusMap.get(code);
          if (!sib) continue;
          const sameBatch = code === r.item_code || (
            sib.status !== 'AVAILABLE' &&
            (!Array.isArray(sib.batch_codes) || sib.batch_codes.includes(r.item_code))
          );
          if (!sameBatch) continue;
          batchTotal += 1;
          if (sib.status === 'RECEIVED') batchDelivered += 1;
          else if (sib.status === 'DISPATCHED') batchPending += 1;
        }

        if (batchTotal === 0) {
          batchTotal = 1;
          batchDelivered = unitDelivered;
          batchPending = unitPending;
        }

        return {
          ...r,
          unit_assigned: unitAssigned,
          unit_delivered: unitDelivered,
          unit_pending: unitPending,
          batch_total: batchTotal,
          batch_delivered: batchDelivered,
          batch_pending: batchPending
        };
      });
    }

    // Contar total con los mismos filtros
    let countSql = 'SELECT COUNT(*) FROM logistics_items i WHERE i.campaign_id = $1';
    const countParams = [campaign_id];
    if (status && status !== 'ALL') {
      countParams.push(status);
      countSql += ` AND i.status = $${countParams.length}`;
    }
    if (search && search.trim()) {
      countParams.push(`%${search.trim().toLowerCase()}%`);
      countSql += ` AND (
        LOWER(i.item_code) LIKE $${countParams.length} 
        OR LOWER(COALESCE(i.assigned_data->>'nombre', '')) LIKE $${countParams.length} 
        OR LOWER(COALESCE(i.assigned_data->>'celular', '')) LIKE $${countParams.length}
      )`;
    }
    const totalCountRes = await query(countSql, countParams);

    res.json({ 
      status: 'OK', 
      data: result.rows,
      total: parseInt(totalCountRes.rows[0].count, 10)
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Asignar personal (Staff) a una campaña con soporte de lotes asignados
exports.assignStaff = async (req, res) => {
  const { campaign_id } = req.params;
  const { staff_ids, assignments } = req.body; 

  try {
    await query('BEGIN');
    await query('DELETE FROM logistics_staff_assignments WHERE campaign_id = $1', [campaign_id]);

    if (Array.isArray(assignments) && assignments.length > 0) {
      for (const a of assignments) {
        if (!a.staff_id) continue;
        await query(
          `INSERT INTO logistics_staff_assignments 
           (campaign_id, staff_id, batch_start_code, batch_end_code, quantity_assigned) 
           VALUES ($1, $2, $3, $4, $5)`,
          [
            campaign_id, 
            a.staff_id, 
            a.batch_start_code || null, 
            a.batch_end_code || null, 
            parseInt(a.quantity_assigned, 10) || 0
          ]
        );
      }
    } else if (Array.isArray(staff_ids) && staff_ids.length > 0) {
      const values = staff_ids.map(sid => `('${campaign_id}', '${sid}')`).join(',');
      await query(`INSERT INTO logistics_staff_assignments (campaign_id, staff_id) VALUES ${values}`);
    }

    await query('COMMIT');
    res.json({ status: 'OK', message: 'Personal y lotes asignados correctamente.' });
  } catch (error) {
    await query('ROLLBACK');
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Helper para validar si un código está dentro del rango asignado a un staff
const isCodeWithinBatch = (code, startCode, endCode) => {
  if (!startCode || !endCode) return true;
  const numCode = parseInt(code, 10);
  const numStart = parseInt(startCode, 10);
  const numEnd = parseInt(endCode, 10);
  if (!isNaN(numCode) && !isNaN(numStart) && !isNaN(numEnd)) {
    return numCode >= numStart && numCode <= numEnd;
  }
  const cleanCode = String(code).padStart(4, '0');
  const cleanStart = String(startCode).padStart(4, '0');
  const cleanEnd = String(endCode).padStart(4, '0');
  return cleanCode >= cleanStart && cleanCode <= cleanEnd;
};

// Consultar estado de un código/ticket para el escáner flotante
exports.lookupItem = async (req, res) => {
  const { campaign_id, item_code } = req.query;
  const user = req.user;
  if (!campaign_id || !item_code) {
    return res.status(400).json({ status: 'ERROR', message: 'campaign_id e item_code son requeridos.' });
  }

  try {
    const rawCode = item_code.trim();
    const padded = rawCode.padStart(4, '0');

    // 1. Validar restricción de lotes si el operador es Staff
    if (user && user.role === 'staff') {
      const assignRes = await query(
        `SELECT batch_start_code, batch_end_code FROM logistics_staff_assignments 
         WHERE campaign_id = $1 AND staff_id = $2`,
        [campaign_id, user.id]
      );
      if (assignRes.rows.length > 0) {
        const { batch_start_code, batch_end_code } = assignRes.rows[0];
        if (batch_start_code && batch_end_code) {
          if (!isCodeWithinBatch(rawCode, batch_start_code, batch_end_code)) {
            return res.status(403).json({
              status: 'FORBIDDEN_BATCH',
              message: `⛔ ACCESO RESTRINGIDO\nEl código #${rawCode} no pertenece a tu lote autorizado.\nTu rango asignado es del #${batch_start_code} al #${batch_end_code}.`
            });
          }
        }
      }
    }

    const result = await query(
      `SELECT i.*, c.name as campaign_name, c.items_breakdown 
       FROM logistics_items i
       JOIN logistics_campaigns c ON i.campaign_id = c.id
       WHERE i.campaign_id = $1 AND (i.item_code = $2 OR i.item_code = $3)`,
      [campaign_id, rawCode, padded]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ 
        status: 'ERROR', 
        message: `El código #${rawCode} no existe en esta campaña.` 
      });
    }

    const item = result.rows[0];
    if (item.status === 'AVAILABLE') {
      return res.json({
        status: 'OK',
        item: {
          id: item.id,
          item_code: item.item_code,
          status: 'AVAILABLE',
          item_status: 'AVAILABLE',
          assigned_data: null,
          total_quantity: 0,
          delivered_quantity: 0,
          pending_quantity: 0,
          batch_codes: [],
          pending_codes: [],
          received_codes: [],
          batch_items: [],
          dispatched_at: item.dispatched_at,
          received_at: item.received_at,
          campaign_name: item.campaign_name,
          items_breakdown: item.items_breakdown || []
        }
      });
    }

    const batch = await resolveBatchRows(campaign_id, item);

    res.json({
      status: 'OK',
      item: {
        id: item.id,
        item_code: item.item_code,
        status: batch.pendingCount > 0 ? 'DISPATCHED' : 'RECEIVED',
        item_status: item.status,
        assigned_data: item.assigned_data || null,
        total_quantity: batch.total,
        delivered_quantity: batch.receivedCount,
        pending_quantity: batch.pendingCount,
        batch_codes: batch.rows.map(r => r.item_code),
        pending_codes: batch.pendingRows.map(r => r.item_code),
        received_codes: batch.receivedRows.map(r => r.item_code),
        batch_items: batch.rows.map(r => ({
          id: r.id,
          item_code: r.item_code,
          status: r.status,
          received_at: r.received_at
        })),
        dispatched_at: item.dispatched_at,
        received_at: item.received_at,
        campaign_name: item.campaign_name,
        items_breakdown: item.items_breakdown || []
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Obtener campañas asignadas al staff actual (o de su organizador padre)
exports.getStaffCampaigns = async (req, res) => {
  const user = req.user;
  const userId = user?.id;
  try {
    let sql;
    let params = [];

    if (user?.role === 'admin') {
      sql = `SELECT * FROM logistics_campaigns WHERE status = 'active' ORDER BY created_at DESC`;
    } else if (user?.role === 'organizer') {
      sql = `SELECT * FROM logistics_campaigns WHERE organizer_id = $1 AND status = 'active' ORDER BY created_at DESC`;
      params = [userId];
    } else {
      // Staff: campañas asignadas o de su organizador de trabajo
      const orgId = user?.workgroup_organizer_id;
      sql = `
        SELECT DISTINCT c.*, a.batch_start_code, a.batch_end_code, a.quantity_assigned 
        FROM logistics_campaigns c
        LEFT JOIN logistics_staff_assignments a ON c.id = a.campaign_id AND a.staff_id = $1
        WHERE (
          a.staff_id = $1 
          OR (
            NOT EXISTS (SELECT 1 FROM logistics_staff_assignments WHERE staff_id = $1)
            AND c.organizer_id = $2
          )
        ) AND c.status = 'active'
        ORDER BY c.created_at DESC
      `;
      params = [userId, orgId || userId];
    }

    const result = await query(sql, params);
    res.json({ status: 'OK', data: result.rows });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Asignar un lote de canastas / tickets (soporta modo consecutivo o códigos dispersos)
exports.dispatchItems = async (req, res) => {
  const { campaign_id, start_code, quantity = 1, item_codes, assigned_data, immediate_delivery = false } = req.body;
  const user = req.user;
  const staff_id = user?.id || null;
  const hasScatteredCodes = Array.isArray(item_codes) && item_codes.length > 0;
  const countToAssign = hasScatteredCodes ? item_codes.length : Math.max(1, parseInt(quantity, 10));

  let client;
  try {
    const normalizedScattered = hasScatteredCodes
      ? [...new Set(item_codes.map(c => String(c).trim().replace(/^#/, '').padStart(4, '0')).filter(Boolean))]
      : [];
    const cleanStart = !hasScatteredCodes && start_code ? String(start_code).trim().padStart(4, '0') : null;

    if (!hasScatteredCodes && !cleanStart) {
      return res.status(400).json({ status: 'ERROR', message: 'Debes indicar un código inicial o una lista de códigos.' });
    }

    // 1. Validar restricción de lotes para personal de Staff
    if (user && user.role === 'staff') {
      const assignRes = await query(
        `SELECT batch_start_code, batch_end_code FROM logistics_staff_assignments 
         WHERE campaign_id = $1 AND staff_id = $2`,
        [campaign_id, user.id]
      );
      if (assignRes.rows.length > 0) {
        const { batch_start_code, batch_end_code } = assignRes.rows[0];
        if (batch_start_code && batch_end_code) {
          if (hasScatteredCodes) {
            const invalidCodes = normalizedScattered.filter(c => !isCodeWithinBatch(c, batch_start_code, batch_end_code));
            if (invalidCodes.length > 0) {
              return res.status(403).json({
                status: 'ERROR',
                message: `⛔ CÓDIGO RESTRINGIDO\nLos códigos ${invalidCodes.map(c => `#${c}`).join(', ')} están fuera de tu lote autorizado (#${batch_start_code} al #${batch_end_code}).`
              });
            }
          } else {
            const numStart = parseInt(batch_start_code, 10);
            const numEnd = parseInt(batch_end_code, 10);
            const numCode = parseInt(cleanStart, 10);
            const lastCodeToAssign = numCode + countToAssign - 1;

            const isStartOk = (!isNaN(numCode) && !isNaN(numStart)) ? (numCode >= numStart) : isCodeWithinBatch(cleanStart, batch_start_code, batch_end_code);
            const isEndOk = (!isNaN(lastCodeToAssign) && !isNaN(numEnd)) ? (lastCodeToAssign <= numEnd) : true;

            if (!isStartOk || !isEndOk) {
              return res.status(403).json({
                status: 'ERROR',
                message: `⛔ CÓDIGO RESTRINGIDO\nNo puedes registrar códigos fuera de tu lote autorizado (#${batch_start_code} al #${batch_end_code}).`
              });
            }
          }
        }
      }
    }

    client = await pool.connect();
    await client.query('BEGIN');

    let itemsResult;
    if (hasScatteredCodes) {
      const foundRes = await client.query(
        `SELECT id, item_code, status FROM logistics_items
         WHERE campaign_id = $1 AND item_code = ANY($2::text[])
         ORDER BY item_code ASC
         FOR UPDATE`,
        [campaign_id, normalizedScattered]
      );

      const foundMap = new Map(foundRes.rows.map(r => [r.item_code, r]));
      const missing = normalizedScattered.filter(c => !foundMap.has(c));
      const unavailable = foundRes.rows.filter(r => r.status !== 'AVAILABLE').map(r => `#${r.item_code} (${r.status})`);

      if (missing.length > 0 || unavailable.length > 0) {
        await client.query('ROLLBACK');
        const parts = [];
        if (missing.length > 0) parts.push(`No existen: ${missing.map(c => `#${c}`).join(', ')}`);
        if (unavailable.length > 0) parts.push(`Ya usados: ${unavailable.join(', ')}`);
        return res.status(400).json({
          status: 'ERROR',
          message: `No se pudieron asignar todos los códigos seleccionados. ${parts.join(' | ')}`
        });
      }
      itemsResult = { rows: foundRes.rows };
    } else {
      // Buscar disponibles secuenciales a partir de start_code
      itemsResult = await client.query(
        `SELECT id, item_code FROM logistics_items 
         WHERE campaign_id = $1 AND status = 'AVAILABLE' AND item_code >= $2 
         ORDER BY item_code ASC LIMIT $3
         FOR UPDATE`,
        [campaign_id, cleanStart, countToAssign]
      );

      if (itemsResult.rows.length < countToAssign) {
        await client.query('ROLLBACK');
        return res.status(400).json({ 
          status: 'ERROR', 
          message: `Solo se encontraron ${itemsResult.rows.length} códigos consecutivos disponibles.` 
        });
      }
    }

    const idsToUpdate = itemsResult.rows.map(row => row.id);
    const batchCodes = itemsResult.rows.map(row => row.item_code);
    const effectiveQty = batchCodes.length;

    const mergedData = {
      ...(assigned_data || {}),
      cantidad: effectiveQty,
      batch_codes: batchCodes
    };

    const targetStatus = immediate_delivery ? 'RECEIVED' : 'DISPATCHED';
    const deliveredQty = immediate_delivery ? 1 : 0;

    await client.query(
      `UPDATE logistics_items 
       SET status = $1, 
           assigned_data = $2, 
           delivered_quantity = $3, 
           dispatched_at = NOW(), 
           dispatched_by = $4,
           received_at = CASE WHEN $5 THEN NOW() ELSE received_at END,
           received_by = CASE WHEN $5 THEN $4 ELSE received_by END
       WHERE id = ANY($6::uuid[])`,
      [targetStatus, JSON.stringify(mergedData), deliveredQty, staff_id, immediate_delivery, idsToUpdate]
    );

    await client.query('COMMIT');
    syncLogisticsContactToKai(mergedData, {
      campaignName: `Campaña ${campaign_id}`,
      status: targetStatus,
      itemCodes: batchCodes
    }).catch(() => {});
    res.json({ 
      status: 'OK', 
      message: immediate_delivery 
        ? `Asignados y entregados ${effectiveQty} artículos exitosamente.`
        : `Asignados ${effectiveQty} artículos exitosamente al lote.`,
      dispatched_range: batchCodes.length > 1 && !hasScatteredCodes
        ? `${batchCodes[0]} al ${batchCodes[batchCodes.length - 1]}`
        : batchCodes.map(c => `#${c}`).join(', '),
      batch_codes: batchCodes
    });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    res.status(500).json({ status: 'ERROR', message: error.message });
  } finally {
    if (client) client.release();
  }
};

// Validar Recepción / Canje de un código con selector individual o de cantidad (1 sticker = 1 unidad física)
exports.receiveItem = async (req, res) => {
  const { item_code, item_codes, campaign_id, quantity_to_deliver = 1 } = req.body;
  const user = req.user;
  const staff_id = user?.id || null;

  let client;
  try {
    const rawCode = String(item_code || '').trim();
    const padded = rawCode.padStart(4, '0');

    // 1. Validar restricción de lotes para personal de Staff
    if (user && user.role === 'staff') {
      const assignRes = await query(
        `SELECT batch_start_code, batch_end_code FROM logistics_staff_assignments 
         WHERE campaign_id = $1 AND staff_id = $2`,
        [campaign_id, user.id]
      );
      if (assignRes.rows.length > 0) {
        const { batch_start_code, batch_end_code } = assignRes.rows[0];
        if (batch_start_code && batch_end_code) {
          if (!isCodeWithinBatch(rawCode, batch_start_code, batch_end_code)) {
            return res.status(403).json({
              status: 'ERROR',
              message: `⛔ CÓDIGO RESTRINGIDO\nEl código #${rawCode} no pertenece a tu lote autorizado (#${batch_start_code} al #${batch_end_code}).`
            });
          }
        }
      }
    }

    client = await pool.connect();
    await client.query('BEGIN');

    const itemResult = await client.query(
      `SELECT i.*, c.name as campaign_name, c.items_breakdown 
       FROM logistics_items i
       JOIN logistics_campaigns c ON i.campaign_id = c.id
       WHERE i.campaign_id = $1 AND (i.item_code = $2 OR i.item_code = $3)
       FOR UPDATE OF i`,
      [campaign_id, rawCode, padded]
    );

    if (itemResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'ERROR', message: 'Código no encontrado en esta campaña.' });
    }

    const item = itemResult.rows[0];
    if (item.status === 'AVAILABLE') {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'ERROR', message: 'Este código aún no ha sido asignado a ningún beneficiario.' });
    }

    const batch = await resolveBatchRows(campaign_id, item, (t, p) => client.query(t, p), true);
    if (batch.pendingRows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'ALREADY_RECEIVED',
        message: '⚠️ Este código ya fue validado y entregado en su totalidad anteriormente.',
        received_at: item.received_at,
        assigned_data: item.assigned_data,
        total_quantity: batch.total,
        delivered_quantity: batch.receivedCount,
        items_breakdown: item.items_breakdown
      });
    }

    let rowsToMark;
    let remainingPending;

    if (Array.isArray(item_codes) && item_codes.length > 0) {
      const requestedRaw = [...new Set(item_codes.map(c => String(c).trim().replace(/^#/, '')).filter(Boolean))];
      const pendingByCode = new Map(batch.pendingRows.map(r => [r.item_code, r]));
      const invalidCodes = [];
      const matchedRows = [];
      const matchedIds = new Set();

      for (const reqCode of requestedRaw) {
        const paddedReq = reqCode.padStart(4, '0');
        const rowMatch = pendingByCode.get(reqCode) || pendingByCode.get(paddedReq);
        if (!rowMatch) {
          invalidCodes.push(`#${paddedReq}`);
        } else if (!matchedIds.has(rowMatch.id)) {
          matchedIds.add(rowMatch.id);
          matchedRows.push(rowMatch);
        }
      }

      if (invalidCodes.length > 0 || matchedRows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'ERROR',
          message: `Los códigos ${invalidCodes.join(', ')} ya fueron entregados o no pertenecen a los pendientes de este lote.`
        });
      }

      rowsToMark = matchedRows;
      remainingPending = batch.pendingRows.filter(r => !matchedIds.has(r.id));
    } else {
      const toDeliver = Math.min(batch.pendingRows.length, Math.max(1, parseInt(quantity_to_deliver, 10) || 1));
      const orderedPending = item.status === 'DISPATCHED'
        ? [
            ...batch.pendingRows.filter(r => r.id === item.id),
            ...batch.pendingRows.filter(r => r.id !== item.id)
          ]
        : batch.pendingRows;

      rowsToMark = orderedPending.slice(0, toDeliver);
      remainingPending = orderedPending.slice(toDeliver);
    }

    const idsToMark = rowsToMark.map(r => r.id);

    await client.query(
      `UPDATE logistics_items
       SET status = 'RECEIVED', delivered_quantity = 1, received_at = NOW(), received_by = $1
       WHERE id = ANY($2::uuid[])`,
      [staff_id, idsToMark]
    );

    if (remainingPending.length > 0) {
      const remainingIds = remainingPending.map(r => r.id);
      await client.query(
        `UPDATE logistics_items
         SET delivered_quantity = 0
         WHERE id = ANY($1::uuid[]) AND COALESCE(delivered_quantity, 0) <> 0`,
        [remainingIds]
      );
    }

    await client.query('COMMIT');

    const newDelivered = batch.receivedCount + rowsToMark.length;
    const totalAssigned = batch.total;
    const remainingCount = Math.max(0, totalAssigned - newDelivered);
    const isCompleted = newDelivered >= totalAssigned;
    syncLogisticsContactToKai(item.assigned_data, {
      campaignName: item.campaign_name || '',
      status: isCompleted ? 'RECEIVED' : 'DISPATCHED',
      itemCodes: rowsToMark.map(r => r.item_code)
    }).catch(() => {});

    res.json({
      status: 'OK',
      message: isCompleted
        ? '¡Entrega total completada exitosamente!'
        : `Entrega parcial registrada: ${newDelivered} de ${totalAssigned}. Quedan ${remainingCount} pendientes.`,
      delivered_now: rowsToMark.length,
      delivered_codes: rowsToMark.map(r => r.item_code),
      total_delivered: newDelivered,
      total_assigned: totalAssigned,
      remaining_pending: remainingCount,
      is_completed: isCompleted,
      assigned_data: item.assigned_data,
      items_breakdown: item.items_breakdown
    });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    res.status(500).json({ status: 'ERROR', message: error.message });
  } finally {
    if (client) client.release();
  }
};

// Obtener métricas en tiempo real de la campaña (1 sticker = 1 unidad física)
exports.getMetrics = async (req, res) => {
  const { campaign_id } = req.params;

  try {
    const statsResult = await query(
      `SELECT 
        COUNT(*)::integer as total_items,
        COUNT(*) FILTER (WHERE status = 'AVAILABLE')::integer as available_count,
        COUNT(*) FILTER (WHERE status = 'DISPATCHED')::integer as dispatched_count,
        COUNT(*) FILTER (WHERE status = 'RECEIVED')::integer as received_count
       FROM logistics_items 
       WHERE campaign_id = $1`,
      [campaign_id]
    );

    const row = statsResult.rows[0];
    const availableCount = parseInt(row.available_count, 10) || 0;
    const dispatchedCount = parseInt(row.dispatched_count, 10) || 0;
    const receivedCount = parseInt(row.received_count, 10) || 0;
    const totalItems = parseInt(row.total_items, 10) || 0;

    const metrics = {
      TOTAL: totalItems,
      AVAILABLE: availableCount,
      DISPATCHED: dispatchedCount,
      RECEIVED: receivedCount,
      TOTAL_DELIVERED_UNITS: receivedCount,
      TOTAL_ASSIGNED_UNITS: dispatchedCount + receivedCount,
      TOTAL_ITEMS: totalItems
    };

    res.json({ status: 'OK', data: metrics });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Obtener datos públicos de una campaña para pantalla en vivo
exports.getPublicCampaign = async (req, res) => {
  const { id } = req.params;
  try {
    const result = await query(
      `SELECT c.id, c.name, c.description, c.total_items, c.items_breakdown, c.theme_config, u.name as organizer_name
       FROM logistics_campaigns c
       LEFT JOIN users u ON c.organizer_id = u.id
       WHERE c.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Campaña no encontrada.' });
    }

    res.json({ status: 'OK', data: result.rows[0] });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Editar un registro individual de canasta/artículo (Admin, Organizador dueño, o Staff autorizado)
exports.updateItemRecord = async (req, res) => {
  const { id } = req.params;
  const { nombre, celular, notas, status } = req.body;
  const user = req.user;

  try {
    if (user.role === 'staff' && !user.can_edit_logistics_records) {
      return res.status(403).json({ status: 'ERROR', message: 'No tienes autorización del organizador para editar registros.' });
    }

    const ownerId = user.role === 'staff' ? user.workgroup_organizer_id : user.id;
    const checkSql = user.role === 'admin'
      ? `SELECT i.*, c.organizer_id FROM logistics_items i JOIN logistics_campaigns c ON i.campaign_id = c.id WHERE i.id = $1`
      : `SELECT i.*, c.organizer_id FROM logistics_items i JOIN logistics_campaigns c ON i.campaign_id = c.id WHERE i.id = $1 AND c.organizer_id = $2`;
    const checkParams = user.role === 'admin' ? [id] : [id, ownerId];

    const itemRes = await query(checkSql, checkParams);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Registro no encontrado o sin permisos.' });
    }

    const current = itemRes.rows[0];
    const targetStatus = status || current.status;

    if (targetStatus === 'AVAILABLE') {
      const updated = await query(
        `UPDATE logistics_items
         SET status = 'AVAILABLE',
             assigned_data = NULL,
             delivered_quantity = 0,
             dispatched_at = NULL,
             dispatched_by = NULL,
             received_at = NULL,
             received_by = NULL
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      await detachFromBatchSiblings(current.campaign_id, current);
      return res.json({ status: 'OK', message: 'Registro liberado a Disponible.', data: updated.rows[0] });
    }

    const prevData = current.assigned_data || {};
    const nextData = {
      ...prevData,
      ...(nombre !== undefined ? { nombre: nombre.trim() } : {}),
      ...(celular !== undefined ? { celular: celular.trim() } : {}),
      ...(notas !== undefined ? { notas: notas.trim() } : {})
    };

    // Invariante estricta: 1 sticker = 1 unidad (DISPATCHED=0, RECEIVED=1)
    const nextDelivered = targetStatus === 'RECEIVED' ? 1 : 0;

    const updated = await query(
      `UPDATE logistics_items
       SET status = $1,
           assigned_data = $2,
           delivered_quantity = $3,
           dispatched_at = COALESCE(dispatched_at, NOW()),
           dispatched_by = COALESCE(dispatched_by, $4),
           received_at = CASE WHEN $1 = 'RECEIVED' THEN COALESCE(received_at, NOW()) ELSE NULL END,
           received_by = CASE WHEN $1 = 'RECEIVED' THEN COALESCE(received_by, $4) ELSE NULL END
       WHERE id = $5
       RETURNING *`,
      [targetStatus, JSON.stringify(nextData), nextDelivered, user.id, id]
    );

    res.json({ status: 'OK', message: 'Registro actualizado correctamente.', data: updated.rows[0] });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Limpiar / Dejar vacío un registro (siempre vuelve a AVAILABLE, nunca borra el código)
exports.deleteItemRecord = async (req, res) => {
  const { id } = req.params;
  const user = req.user;

  try {
    if (user.role === 'staff' && !user.can_edit_logistics_records) {
      return res.status(403).json({ status: 'ERROR', message: 'No tienes autorización del organizador para limpiar registros.' });
    }

    const ownerId = user.role === 'staff' ? user.workgroup_organizer_id : user.id;
    const checkSql = user.role === 'admin'
      ? `SELECT i.id, i.campaign_id, i.item_code, i.assigned_data FROM logistics_items i JOIN logistics_campaigns c ON i.campaign_id = c.id WHERE i.id = $1`
      : `SELECT i.id, i.campaign_id, i.item_code, i.assigned_data FROM logistics_items i JOIN logistics_campaigns c ON i.campaign_id = c.id WHERE i.id = $1 AND c.organizer_id = $2`;
    const checkParams = user.role === 'admin' ? [id] : [id, ownerId];

    const itemRes = await query(checkSql, checkParams);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Registro no encontrado o sin permisos.' });
    }

    const item = itemRes.rows[0];
    await query(
      `UPDATE logistics_items
       SET status = 'AVAILABLE',
           assigned_data = NULL,
           delivered_quantity = 0,
           dispatched_at = NULL,
           dispatched_by = NULL,
           received_at = NULL,
           received_by = NULL
       WHERE id = $1`,
      [id]
    );
    await detachFromBatchSiblings(item.campaign_id, item);

    res.json({ status: 'OK', message: `Código #${item.item_code} limpiado. Ahora vuelve a estar Disponible.` });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Obtener reporte exacto de cuadre / auditoría de reconciliación para entregar al cliente
exports.getReconciliationReport = async (req, res) => {
  const { campaign_id } = req.params;
  const user = req.user;

  try {
    await ensureReconciliationTables();

    const campSql = user?.role === 'admin'
      ? `SELECT id, name, total_items, organizer_id FROM logistics_campaigns WHERE id = $1`
      : `SELECT id, name, total_items, organizer_id FROM logistics_campaigns WHERE id = $1 AND organizer_id = $2`;
    const campParams = user?.role === 'admin' ? [campaign_id] : [campaign_id, user.id];

    const campRes = await query(campSql, campParams);
    if (campRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Campaña no encontrada o sin permisos.' });
    }
    const campaign = campRes.rows[0];

    const metricsRes = await query(
      `SELECT
        COUNT(*)::integer AS total,
        COUNT(*) FILTER (WHERE status = 'AVAILABLE')::integer AS available,
        COUNT(*) FILTER (WHERE status = 'DISPATCHED')::integer AS dispatched,
        COUNT(*) FILTER (WHERE status = 'RECEIVED')::integer AS received
       FROM logistics_items
       WHERE campaign_id = $1`,
      [campaign_id]
    );
    const m = metricsRes.rows[0] || { total: 0, available: 0, dispatched: 0, received: 0 };
    const currentMetrics = {
      TOTAL: parseInt(m.total, 10) || 0,
      AVAILABLE: parseInt(m.available, 10) || 0,
      DISPATCHED: parseInt(m.dispatched, 10) || 0,
      RECEIVED: parseInt(m.received, 10) || 0,
      discrepancy: ((parseInt(m.available, 10) || 0) + (parseInt(m.dispatched, 10) || 0) + (parseInt(m.received, 10) || 0)) - (parseInt(m.total, 10) || 0)
    };

    const runRes = await query(
      `SELECT * FROM logistics_reconciliation_runs
       WHERE campaign_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [campaign_id]
    );
    const latestRun = runRes.rows[0] || null;

    const auditRes = latestRun
      ? await query(
          `SELECT * FROM logistics_reconciliation_audit
           WHERE campaign_id = $1 AND migration_key = $2
           ORDER BY ABS(discrepancy_delta) DESC, item_code ASC`,
          [campaign_id, latestRun.migration_key]
        )
      : await query(
          `SELECT * FROM logistics_reconciliation_audit
           WHERE campaign_id = $1
           ORDER BY ABS(discrepancy_delta) DESC, item_code ASC`,
          [campaign_id]
        );
    const affectedRecords = auditRes.rows || [];

    const groupedMap = new Map();
    for (const row of affectedRecords) {
      const nombre = (row.beneficiario || '').trim() || 'Sin nombre';
      const celular = (row.celular || '').trim();
      const key = `${nombre.toLowerCase()}||${celular}`;
      if (!groupedMap.has(key)) {
        groupedMap.set(key, {
          beneficiario: nombre,
          celular,
          total_affected_codes: 0,
          codes: [],
          total_discrepancy_delta: 0,
          anomaly_types: [],
          notesList: []
        });
      }
      const g = groupedMap.get(key);
      g.total_affected_codes += 1;
      if (!g.codes.includes(row.item_code)) g.codes.push(row.item_code);
      g.total_discrepancy_delta += parseInt(row.discrepancy_delta || 0, 10);
      if (row.anomaly_type && !g.anomaly_types.includes(row.anomaly_type)) {
        g.anomaly_types.push(row.anomaly_type);
      }
      if (row.notes && !g.notesList.includes(row.notes)) {
        g.notesList.push(row.notes);
      }
    }

    const affectedByBeneficiary = [...groupedMap.values()]
      .map(g => ({
        beneficiario: g.beneficiario,
        celular: g.celular,
        total_affected_codes: g.total_affected_codes,
        codes: g.codes.sort(),
        total_discrepancy_delta: g.total_discrepancy_delta,
        anomaly_types: g.anomaly_types,
        summary: g.notesList.join(' | ')
      }))
      .sort((a, b) => Math.abs(b.total_discrepancy_delta) - Math.abs(a.total_discrepancy_delta) || a.beneficiario.localeCompare(b.beneficiario));

    const liveAnomaliesRes = await query(
      `SELECT item_code, status, delivered_quantity,
              assigned_data->>'nombre' AS beneficiario,
              assigned_data->>'celular' AS celular
       FROM logistics_items
       WHERE campaign_id = $1
         AND (
           (status = 'DISPATCHED' AND COALESCE(delivered_quantity, 0) <> 0)
           OR (status = 'RECEIVED' AND COALESCE(delivered_quantity, 1) <> 1)
           OR (status = 'AVAILABLE' AND COALESCE(delivered_quantity, 0) <> 0)
         )
       ORDER BY item_code ASC`,
      [campaign_id]
    );

    res.json({
      status: 'OK',
      data: {
        campaign: {
          id: campaign.id,
          name: campaign.name,
          total_items: campaign.total_items
        },
        current_metrics: currentMetrics,
        latest_run: latestRun,
        affected_records: affectedRecords,
        affected_by_beneficiary: affectedByBeneficiary,
        live_anomalies: liveAnomaliesRes.rows || []
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Cargar y agrupar contactos reales de campañas logísticas (deduplicados por teléfono por campaña)
const loadGroupedLogisticsContacts = async ({ campaignId = '', campaignName = '' } = {}) => {
  const conds = ["i.status IN ('DISPATCHED', 'RECEIVED')"];
  const params = [];

  if (campaignId) {
    params.push(campaignId);
    conds.push(`c.id = $${params.length}`);
  }
  if (campaignName) {
    params.push(`%${campaignName}%`);
    conds.push(`c.name ILIKE $${params.length}`);
  }

  const itemsRes = await query(
    `SELECT
       c.id AS campaign_id,
       c.name AS campaign_name,
       i.item_code,
       i.status,
       i.assigned_data,
       i.dispatched_at,
       i.received_at
     FROM logistics_items i
     JOIN logistics_campaigns c ON c.id = i.campaign_id
     WHERE ${conds.join(' AND ')}
     ORDER BY c.created_at DESC, i.item_code ASC`,
    params
  );

  const grouped = new Map();
  let syntheticId = 1;

  for (const row of itemsRes.rows || []) {
    const info = extractLogisticsContact(row.assigned_data);
    const dedupKey = info.phone
      ? `${row.campaign_id}:p:${info.phone}`
      : `${row.campaign_id}:n:${info.name.toLowerCase()}:${row.item_code}`;

    if (!grouped.has(dedupKey)) {
      grouped.set(dedupKey, {
        id: syntheticId++,
        platform: 'tickets-logistica',
        campaign_id: row.campaign_id,
        campaign_name: row.campaign_name,
        full_name: info.name,
        phone: info.phone,
        email: info.email,
        group: info.group,
        pending_codes: [],
        received_codes: [],
        data_keys: info.keys,
        last_activity_at: row.received_at || row.dispatched_at || null
      });
    }

    const entry = grouped.get(dedupKey);
    if ((!entry.full_name || entry.full_name === 'Amigo(a)') && info.name && info.name !== 'Amigo(a)') {
      entry.full_name = info.name;
    }
    if (!entry.email && info.email) entry.email = info.email;
    if (!entry.group && info.group) entry.group = info.group;
    for (const k of info.keys) {
      if (!entry.data_keys.includes(k)) entry.data_keys.push(k);
    }

    if (row.status === 'DISPATCHED') {
      if (!entry.pending_codes.includes(row.item_code)) entry.pending_codes.push(row.item_code);
    } else if (row.status === 'RECEIVED') {
      if (!entry.received_codes.includes(row.item_code)) entry.received_codes.push(row.item_code);
    }
  }

  return Array.from(grouped.values()).map((entry) => {
    const logisticsStatus = entry.pending_codes.length > 0 ? 'DISPATCHED' : 'RECEIVED';
    return {
      ...entry,
      logistics_status: logisticsStatus,
      pending_count: entry.pending_codes.length,
      received_count: entry.received_codes.length,
      segment_tag: `${entry.campaign_name} (${logisticsStatus === 'DISPATCHED' ? 'Pendiente' : 'Entregado'})`,
      ai_profile: [entry.campaign_name, entry.group, logisticsStatus === 'DISPATCHED' ? 'asignado_pendiente' : 'entregado'].filter(Boolean).join(' '),
      tags: ['tickets-logistica', logisticsStatus.toLowerCase(), ...(entry.group ? [entry.group.toLowerCase()] : [])],
      whatsapp_opt_in: Boolean(entry.phone),
      email_opt_in: Boolean(entry.email)
    };
  });
};

// Endpoint KAI: Resumen en tiempo real de campañas de Logística (Canastas)
exports.kaiGetCampaigns = async (req, res) => {
  if (!verifyKaiSecret(req, res)) return;

  try {
    const campRes = await query(
      `SELECT
         c.id,
         c.name,
         c.description,
         c.status,
         u.name AS organizer_name,
         COUNT(i.id)::integer AS total_items_count,
         COUNT(i.id) FILTER (WHERE i.status = 'AVAILABLE')::integer AS available_count,
         COUNT(i.id) FILTER (WHERE i.status = 'DISPATCHED')::integer AS dispatched_count,
         COUNT(i.id) FILTER (WHERE i.status = 'RECEIVED')::integer AS received_count
       FROM logistics_campaigns c
       LEFT JOIN users u ON u.id = c.organizer_id
       LEFT JOIN logistics_items i ON i.campaign_id = c.id
       GROUP BY c.id, u.name
       ORDER BY c.created_at DESC`
    );

    const contacts = await loadGroupedLogisticsContacts({});
    const byCampaign = new Map();
    for (const c of contacts) {
      if (!byCampaign.has(c.campaign_id)) {
        byCampaign.set(c.campaign_id, {
          pendingTotal: 0,
          pendingWa: 0,
          deliveredTotal: 0,
          deliveredWa: 0,
          keys: new Set(),
          groups: new Set()
        });
      }
      const agg = byCampaign.get(c.campaign_id);
      for (const k of c.data_keys || []) agg.keys.add(k);
      if (c.group) agg.groups.add(c.group);
      if (c.logistics_status === 'DISPATCHED') {
        agg.pendingTotal++;
        if (c.phone) agg.pendingWa++;
      } else {
        agg.deliveredTotal++;
        if (c.phone) agg.deliveredWa++;
      }
    }

    const campaigns = (campRes.rows || []).map((row) => {
      const agg = byCampaign.get(row.id);
      return {
        ...row,
        unique_pending_contacts: agg?.pendingTotal || 0,
        unique_pending_whatsapp: agg?.pendingWa || 0,
        unique_delivered_contacts: agg?.deliveredTotal || 0,
        unique_delivered_whatsapp: agg?.deliveredWa || 0,
        sample_groups: agg ? Array.from(agg.groups).slice(0, 20) : [],
        assigned_data_keys: agg ? Array.from(agg.keys) : []
      };
    });

    res.json({
      status: 'OK',
      total_campaigns: campaigns.length,
      campaigns
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Endpoint KAI: Contactos reales filtrados por campaña y estado (DISPATCHED / RECEIVED / ALL)
exports.kaiGetContacts = async (req, res) => {
  if (!verifyKaiSecret(req, res)) return;

  try {
    const campaignId = String(req.query.campaign_id || '').trim();
    const campaignName = String(req.query.campaign_name || '').trim();
    const statusRaw = String(req.query.status || 'DISPATCHED').trim().toUpperCase();
    const statusFilter = ['DISPATCHED', 'RECEIVED', 'ALL'].includes(statusRaw) ? statusRaw : 'DISPATCHED';
    const keyword = String(req.query.keyword || '').trim().toLowerCase();

    let contacts = await loadGroupedLogisticsContacts({ campaignId, campaignName });

    if (statusFilter !== 'ALL') {
      contacts = contacts.filter(c => c.logistics_status === statusFilter);
    }

    if (keyword) {
      contacts = contacts.filter((c) => {
        const hay = [
          c.full_name,
          c.phone,
          c.email,
          c.group,
          c.campaign_name,
          c.pending_codes.join(' '),
          c.received_codes.join(' ')
        ].join(' ').toLowerCase();
        return hay.includes(keyword);
      });
    }

    const withWhatsapp = contacts.filter(c => Boolean(c.phone)).length;
    const withEmail = contacts.filter(c => Boolean(c.email)).length;

    res.json({
      status: 'OK',
      status_filter: statusFilter,
      total_contacts: contacts.length,
      with_whatsapp: withWhatsapp,
      with_email: withEmail,
      contacts
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Tarifa oficial Meta WhatsApp Cloud API - Plantilla Marketing Ecuador / Resto de LATAM ($0.074 USD por mensaje)
const META_WA_UNIT_COST_USD = parseFloat(process.env.META_WA_MARKETING_COST_USD || '0.074') || 0.074;
const N8N_BROADCAST_WEBHOOK_URL = process.env.N8N_BROADCAST_WEBHOOK_URL || 'https://studio5-n8n.twoxnx.easypanel.host/webhook/crm-broadcast';
const VALID_LOGISTICS_TEMPLATES = ['mensaje_directo_studio5', 'comunicado_externo_studio5'];

const sanitizeLogisticsMessageText = (raw) => String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

const assertCampaignMessagingAccess = async (campaignId, user, res) => {
  const campRes = await query(
    `SELECT c.id, c.name, c.organizer_id, c.status, c.message_config, u.name AS organizer_name
     FROM logistics_campaigns c
     LEFT JOIN users u ON u.id = c.organizer_id
     WHERE c.id = $1`,
    [campaignId]
  );
  if (campRes.rows.length === 0) {
    res.status(404).json({ status: 'ERROR', message: 'Campaña no encontrada.' });
    return null;
  }
  const campaign = campRes.rows[0];
  if (user?.role !== 'admin' && campaign.organizer_id !== user?.id) {
    res.status(403).json({ status: 'ERROR', message: 'No tienes permiso para gestionar los mensajes de esta campaña.' });
    return null;
  }
  return campaign;
};

const getSentPhonesSet = async (campaignId, targetGroup) => {
  const res = await query(
    `SELECT sent_phones FROM logistics_message_logs WHERE campaign_id = $1 AND target_group = $2`,
    [campaignId, targetGroup]
  );
  const set = new Set();
  for (const row of res.rows || []) {
    const arr = Array.isArray(row.sent_phones) ? row.sent_phones : [];
    for (const p of arr) {
      const clean = String(p || '').replace(/\D/g, '');
      if (clean) set.add(clean);
    }
  }
  return set;
};

// Obtener borradores, conteos reales (pendientes/entregados) e historial de costos Meta para una campaña
exports.getCampaignMessaging = async (req, res) => {
  const { campaign_id } = req.params;
  try {
    const campaign = await assertCampaignMessagingAccess(campaign_id, req.user, res);
    if (!campaign) return;

    const [contacts, sentPendingSet, sentDeliveredSet, logsRes, campaignSpentRes, organizerSpentRes] = await Promise.all([
      loadGroupedLogisticsContacts({ campaignId: campaign.id }),
      getSentPhonesSet(campaign.id, 'DISPATCHED'),
      getSentPhonesSet(campaign.id, 'RECEIVED'),
      query(
        `SELECT id, target_group, template_name, sender_brand, message_text,
                total_targeted, sent_count, failed_count, unit_cost_usd, estimated_cost_usd,
                sent_by_name, details, created_at
         FROM logistics_message_logs
         WHERE campaign_id = $1
         ORDER BY created_at DESC
         LIMIT 25`,
        [campaign.id]
      ),
      query(
        `SELECT COALESCE(SUM(sent_count), 0)::integer AS total_sent,
                COALESCE(SUM(estimated_cost_usd), 0)::numeric(10,2) AS total_spent_usd
         FROM logistics_message_logs
         WHERE campaign_id = $1`,
        [campaign.id]
      ),
      campaign.organizer_id
        ? query(
            `SELECT COALESCE(SUM(sent_count), 0)::integer AS total_sent,
                    COALESCE(SUM(estimated_cost_usd), 0)::numeric(10,2) AS total_spent_usd
             FROM logistics_message_logs
             WHERE organizer_id = $1`,
            [campaign.organizer_id]
          )
        : Promise.resolve({ rows: [{ total_sent: 0, total_spent_usd: 0 }] })
    ]);

    let pendingTotal = 0, pendingWa = 0, pendingNewWa = 0;
    let deliveredTotal = 0, deliveredWa = 0, deliveredNewWa = 0;

    for (const c of contacts) {
      if (c.logistics_status === 'DISPATCHED') {
        pendingTotal++;
        if (c.phone) {
          pendingWa++;
          if (!sentPendingSet.has(c.phone)) pendingNewWa++;
        }
      } else {
        deliveredTotal++;
        if (c.phone) {
          deliveredWa++;
          if (!sentDeliveredSet.has(c.phone)) deliveredNewWa++;
        }
      }
    }

    const cfg = (campaign.message_config && typeof campaign.message_config === 'object') ? campaign.message_config : {};
    const campSum = campaignSpentRes.rows[0] || { total_sent: 0, total_spent_usd: 0 };
    const orgSum = organizerSpentRes.rows[0] || { total_sent: 0, total_spent_usd: 0 };

    res.json({
      status: 'OK',
      data: {
        campaign: {
          id: campaign.id,
          name: campaign.name,
          status: campaign.status,
          organizer_id: campaign.organizer_id,
          organizer_name: campaign.organizer_name || 'Organizador'
        },
        config: {
          template_name: VALID_LOGISTICS_TEMPLATES.includes(cfg.template_name) ? cfg.template_name : 'mensaje_directo_studio5',
          sender_brand: String(cfg.sender_brand || ''),
          pending_message: String(cfg.pending_message || ''),
          delivered_message: String(cfg.delivered_message || ''),
          updated_at: cfg.updated_at || null
        },
        unit_cost_usd: META_WA_UNIT_COST_USD,
        counts: {
          pending_total: pendingTotal,
          pending_whatsapp: pendingWa,
          pending_new_whatsapp: pendingNewWa,
          delivered_total: deliveredTotal,
          delivered_whatsapp: deliveredWa,
          delivered_new_whatsapp: deliveredNewWa
        },
        spent_summary: {
          campaign_sent_messages: parseInt(campSum.total_sent || 0, 10),
          campaign_spent_usd: parseFloat(campSum.total_spent_usd || 0),
          organizer_sent_messages: parseInt(orgSum.total_sent || 0, 10),
          organizer_spent_usd: parseFloat(orgSum.total_spent_usd || 0),
          unit_cost_usd: META_WA_UNIT_COST_USD
        },
        logs: logsRes.rows || []
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Guardar borradores personalizados de Pendientes y Entregados sin enviar todavía
exports.saveCampaignMessaging = async (req, res) => {
  const { campaign_id } = req.params;
  const { pending_message, delivered_message, template_name, sender_brand } = req.body || {};

  try {
    const campaign = await assertCampaignMessagingAccess(campaign_id, req.user, res);
    if (!campaign) return;

    const existing = (campaign.message_config && typeof campaign.message_config === 'object') ? campaign.message_config : {};
    const nextConfig = {
      template_name: VALID_LOGISTICS_TEMPLATES.includes(template_name) ? template_name : (existing.template_name || 'mensaje_directo_studio5'),
      sender_brand: sender_brand !== undefined ? String(sender_brand || '').trim().slice(0, 120) : String(existing.sender_brand || ''),
      pending_message: pending_message !== undefined ? sanitizeLogisticsMessageText(pending_message).slice(0, 950) : String(existing.pending_message || ''),
      delivered_message: delivered_message !== undefined ? sanitizeLogisticsMessageText(delivered_message).slice(0, 950) : String(existing.delivered_message || ''),
      updated_at: new Date().toISOString()
    };

    await query(
      `UPDATE logistics_campaigns SET message_config = $1::jsonb, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(nextConfig), campaign.id]
    );

    res.json({ status: 'OK', message: 'Borradores guardados correctamente.', data: nextConfig });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};

// Aprobar y disparar envío masivo por KAI en segundo plano por lotes de 25 (sin timeouts y respetando límite Meta TIER_250)
exports.sendCampaignMessaging = async (req, res) => {
  const { campaign_id } = req.params;
  const {
    target_group,
    message,
    template_name = 'mensaje_directo_studio5',
    sender_brand = '',
    skip_already_sent = true,
    max_batch = 220
  } = req.body || {};

  const targetGroup = String(target_group || '').trim().toUpperCase();
  if (!['DISPATCHED', 'RECEIVED'].includes(targetGroup)) {
    return res.status(400).json({ status: 'ERROR', message: 'target_group debe ser DISPATCHED (Pendientes) o RECEIVED (Entregados).' });
  }

  const cleanMessage = sanitizeLogisticsMessageText(message).slice(0, 950);
  if (!cleanMessage) {
    return res.status(400).json({ status: 'ERROR', message: 'Escribe el mensaje antes de aprobar el envío.' });
  }

  const tpl = VALID_LOGISTICS_TEMPLATES.includes(template_name) ? template_name : 'mensaje_directo_studio5';
  const cleanBrand = String(sender_brand || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
  const parsedBatch = parseInt(max_batch, 10);
  const maxBatch = Math.min(1500, Math.max(1, isNaN(parsedBatch) ? 220 : parsedBatch));

  try {
    const campaign = await assertCampaignMessagingAccess(campaign_id, req.user, res);
    if (!campaign) return;

    const contacts = await loadGroupedLogisticsContacts({ campaignId: campaign.id });
    const sentSet = skip_already_sent ? await getSentPhonesSet(campaign.id, targetGroup) : new Set();

    const phoneMap = new Map();
    for (const c of contacts) {
      if (c.logistics_status !== targetGroup || !c.phone) continue;
      if (skip_already_sent && sentSet.has(c.phone)) continue;
      if (!phoneMap.has(c.phone)) phoneMap.set(c.phone, c);
    }

    const allEligiblePhones = Array.from(phoneMap.keys());
    if (allEligiblePhones.length === 0) {
      return res.status(400).json({
        status: 'ERROR',
        message: skip_already_sent
          ? 'No hay destinatarios nuevos pendientes de recibir este mensaje en este grupo (todos los teléfonos válidos ya fueron notificados).'
          : 'No se encontraron destinatarios con WhatsApp válido en este grupo.'
      });
    }

    const targetPhones = allEligiblePhones.slice(0, maxBatch);

    // Guardar borrador actualizado antes de despachar
    const existingCfg = (campaign.message_config && typeof campaign.message_config === 'object') ? campaign.message_config : {};
    const nextConfig = {
      ...existingCfg,
      template_name: tpl,
      sender_brand: cleanBrand || existingCfg.sender_brand || '',
      ...(targetGroup === 'DISPATCHED' ? { pending_message: cleanMessage } : { delivered_message: cleanMessage }),
      updated_at: new Date().toISOString()
    };
    await query(
      `UPDATE logistics_campaigns SET message_config = $1::jsonb, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(nextConfig), campaign.id]
    );

    const groupLabel = targetGroup === 'DISPATCHED' ? 'Pendientes' : 'Entregados';
    const CHUNK_SIZE = 25;
    const totalChunks = Math.ceil(targetPhones.length / CHUNK_SIZE);

    const logRes = await query(
      `INSERT INTO logistics_message_logs
       (campaign_id, organizer_id, sent_by, sent_by_name, target_group, template_name, sender_brand, message_text,
        total_targeted, sent_count, failed_count, unit_cost_usd, estimated_cost_usd, sent_phones, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, 0, '[]'::jsonb, $11::jsonb)
       RETURNING *`,
      [
        campaign.id,
        campaign.organizer_id || null,
        req.user?.id || null,
        req.user?.name || req.user?.email || 'Admin',
        targetGroup,
        tpl,
        cleanBrand || null,
        cleanMessage,
        targetPhones.length,
        META_WA_UNIT_COST_USD,
        JSON.stringify({ status: 'processing', progress_pct: 0, chunks_done: 0, chunks_total: totalChunks, skip_already_sent, max_batch: maxBatch, errorsSample: [] })
      ]
    );
    const logRow = logRes.rows[0];

    res.json({
      status: 'OK',
      processing: true,
      message: `Envío iniciado en segundo plano para ${campaign.name} (${groupLabel}): ${targetPhones.length} destinatarios en ${totalChunks} lotes.`,
      data: {
        log_id: logRow.id,
        total_targeted: targetPhones.length,
        unit_cost_usd: META_WA_UNIT_COST_USD,
        log: logRow
      }
    });

    setImmediate(async () => {
      let sentCount = 0;
      let failedCount = 0;
      const sentPhones = [];
      const errorsSample = [];

      try {
        for (let idx = 0; idx < targetPhones.length; idx += CHUNK_SIZE) {
          const chunk = targetPhones.slice(idx, idx + CHUNK_SIZE);
          const chunkNum = Math.floor(idx / CHUNK_SIZE) + 1;
          try {
            const webhookRes = await fetch(N8N_BROADCAST_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                mode: 'execute',
                campaign_name: `${campaign.name} (${groupLabel} #${chunkNum}/${totalChunks})`,
                channel: 'whatsapp',
                filter_platform: 'tickets-logistica',
                logistics_campaign_id: campaign.id,
                logistics_campaign: campaign.name,
                logistics_status: targetGroup,
                only_phones: chunk,
                template_name: tpl,
                sender_brand: cleanBrand || campaign.name,
                max_recipients: 50,
                message: cleanMessage
              })
            });
            const n8nData = await webhookRes.json().catch(() => ({}));
            if (webhookRes.ok && n8nData?.ok) {
              sentCount += parseInt(n8nData.sent_whatsapp || 0, 10) || 0;
              failedCount += parseInt(n8nData.failed_count || 0, 10) || 0;
              if (Array.isArray(n8nData.sentPhones)) {
                for (const sp of n8nData.sentPhones) {
                  if (!sentPhones.includes(sp)) sentPhones.push(sp);
                }
              }
              if (Array.isArray(n8nData.errorsSample)) {
                for (const errItem of n8nData.errorsSample) {
                  if (errorsSample.length < 10) errorsSample.push(errItem);
                }
              }
            } else {
              failedCount += chunk.length;
              if (errorsSample.length < 10) errorsSample.push(`chunk_${chunkNum}: ${n8nData?.error || webhookRes.status}`);
            }
          } catch (chunkErr) {
            failedCount += chunk.length;
            if (errorsSample.length < 10) errorsSample.push(`chunk_${chunkNum}: ${chunkErr.message}`);
          }

          const estUsd = Math.round(sentCount * META_WA_UNIT_COST_USD * 100) / 100;
          const pct = Math.min(99, Math.round((chunkNum / totalChunks) * 100));
          await query(
            `UPDATE logistics_message_logs
             SET sent_count = $1, failed_count = $2, estimated_cost_usd = $3, sent_phones = $4::jsonb, details = $5::jsonb
             WHERE id = $6`,
            [
              sentCount,
              failedCount,
              estUsd,
              JSON.stringify(sentPhones),
              JSON.stringify({ status: chunkNum < totalChunks ? 'processing' : 'completed', progress_pct: chunkNum < totalChunks ? pct : 100, chunks_done: chunkNum, chunks_total: totalChunks, skip_already_sent, max_batch: maxBatch, errorsSample }),
              logRow.id
            ]
          );
        }

        // Sincronizar contactos notificados en platform_contacts para filtrado en OS Inbox
        for (const p of sentPhones) {
          const cObj = phoneMap.get(p);
          if (!cObj) continue;
          captureMarketingContact({
            platform: 'tickets-logistica',
            full_name: cObj.full_name || 'Amigo(a)',
            email: cObj.email || '',
            phone: p,
            source_action: targetGroup === 'RECEIVED' ? 'logistics_received' : 'logistics_dispatched',
            segment_tag: campaign.name,
            metadata: { campaign_id: campaign.id, campaign_name: campaign.name, status: targetGroup }
          }).catch(() => {});
        }
      } catch (fatalErr) {
        console.error('Error en worker de difusión logística:', fatalErr);
        await query(
          `UPDATE logistics_message_logs SET details = $1::jsonb WHERE id = $2`,
          [JSON.stringify({ status: 'error', error: fatalErr.message, progress_pct: 100, errorsSample }), logRow.id]
        ).catch(() => {});
      }
    });
  } catch (error) {
    res.status(500).json({ status: 'ERROR', message: error.message });
  }
};
