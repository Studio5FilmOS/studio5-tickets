const { query, pool } = require('../config/db');

const RECONCILIATION_MIGRATION_KEY = 'reconcile_logistics_units_2026_12_09';

/**
 * Crea las tablas de auditoría de reconciliación logística si no existen.
 */
const ensureReconciliationTables = async (execQuery = query) => {
  await execQuery(`
    CREATE TABLE IF NOT EXISTS logistics_reconciliation_runs (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      migration_key VARCHAR(120) NOT NULL,
      campaign_id UUID REFERENCES logistics_campaigns(id) ON DELETE CASCADE,
      campaign_name VARCHAR(255),
      before_total_items INTEGER NOT NULL DEFAULT 0,
      before_available INTEGER NOT NULL DEFAULT 0,
      before_dispatched INTEGER NOT NULL DEFAULT 0,
      before_received_displayed INTEGER NOT NULL DEFAULT 0,
      before_received_rows INTEGER NOT NULL DEFAULT 0,
      before_sum_displayed INTEGER NOT NULL DEFAULT 0,
      before_discrepancy INTEGER NOT NULL DEFAULT 0,
      after_available INTEGER NOT NULL DEFAULT 0,
      after_dispatched INTEGER NOT NULL DEFAULT 0,
      after_received INTEGER NOT NULL DEFAULT 0,
      after_sum_displayed INTEGER NOT NULL DEFAULT 0,
      after_discrepancy INTEGER NOT NULL DEFAULT 0,
      affected_records_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (migration_key, campaign_id)
    );
  `);

  await execQuery(`
    CREATE TABLE IF NOT EXISTS logistics_reconciliation_audit (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      migration_key VARCHAR(120) NOT NULL,
      campaign_id UUID REFERENCES logistics_campaigns(id) ON DELETE CASCADE,
      item_code VARCHAR(100) NOT NULL,
      beneficiario VARCHAR(255),
      celular VARCHAR(100),
      anomaly_type VARCHAR(80) NOT NULL,
      batch_size INTEGER NOT NULL DEFAULT 1,
      batch_codes JSONB DEFAULT '[]'::jsonb,
      status_before VARCHAR(50),
      delivered_before INTEGER NOT NULL DEFAULT 0,
      status_after VARCHAR(50),
      delivered_after INTEGER NOT NULL DEFAULT 0,
      discrepancy_delta INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await execQuery(`
    CREATE INDEX IF NOT EXISTS idx_logistics_recon_audit_camp
    ON logistics_reconciliation_audit (campaign_id, migration_key);
  `);
};

/**
 * Normaliza los registros de una campaña para cumplir la invariante:
 * 1 sticker físico = 1 unidad (AVAILABLE=0, DISPATCHED=0, RECEIVED=1).
 * Registra cada registro corregido en logistics_reconciliation_audit y el resumen en logistics_reconciliation_runs.
 */
const reconcileCampaign = async (client, campaign, migrationKey = RECONCILIATION_MIGRATION_KEY) => {
  const beforeRes = await client.query(
    `SELECT
      COUNT(*)::integer AS total_rows,
      COUNT(*) FILTER (WHERE status = 'AVAILABLE')::integer AS avail_rows,
      COUNT(*) FILTER (WHERE status = 'DISPATCHED')::integer AS disp_rows,
      COUNT(*) FILTER (WHERE status = 'RECEIVED')::integer AS recv_rows,
      COALESCE(SUM(COALESCE(delivered_quantity, CASE WHEN status = 'RECEIVED' THEN 1 ELSE 0 END)), 0)::integer AS recv_displayed
     FROM logistics_items
     WHERE campaign_id = $1`,
    [campaign.id]
  );

  const before = beforeRes.rows[0] || {
    total_rows: 0,
    avail_rows: 0,
    disp_rows: 0,
    recv_rows: 0,
    recv_displayed: 0
  };

  const beforeTotalItems = parseInt(before.total_rows, 10) || 0;
  const beforeAvail = parseInt(before.avail_rows, 10) || 0;
  const beforeDisp = parseInt(before.disp_rows, 10) || 0;
  const beforeRecvRows = parseInt(before.recv_rows, 10) || 0;
  const beforeRecvDisplayed = parseInt(before.recv_displayed, 10) || 0;
  const beforeSumDisplayed = beforeAvail + beforeDisp + beforeRecvDisplayed;
  const beforeDiscrepancy = beforeSumDisplayed - beforeTotalItems;

  const anomaliesRes = await client.query(
    `SELECT id, item_code, status, delivered_quantity, assigned_data, dispatched_at, dispatched_by, received_at, received_by
     FROM logistics_items
     WHERE campaign_id = $1
       AND (
         (status = 'DISPATCHED' AND COALESCE(delivered_quantity, 0) <> 0)
         OR (status = 'RECEIVED' AND COALESCE(delivered_quantity, 1) <> 1)
         OR (status = 'AVAILABLE' AND COALESCE(delivered_quantity, 0) <> 0)
       )
     ORDER BY item_code ASC
     FOR UPDATE`,
    [campaign.id]
  );

  const anomalousRows = anomaliesRes.rows || [];
  const processedIds = new Set();
  const auditEntries = [];

  const getBeneficiary = (row) => ({
    nombre: row.assigned_data?.nombre ? String(row.assigned_data.nombre).trim() : null,
    celular: row.assigned_data?.celular ? String(row.assigned_data.celular).trim() : null
  });

  // A. Limpiar AVAILABLE con delivered_quantity distinto de 0
  for (const row of anomalousRows) {
    if (row.status !== 'AVAILABLE' || processedIds.has(row.id)) continue;
    const deliveredBefore = row.delivered_quantity === null || row.delivered_quantity === undefined
      ? 0
      : parseInt(row.delivered_quantity, 10) || 0;

    await client.query(
      `UPDATE logistics_items SET delivered_quantity = 0 WHERE id = $1`,
      [row.id]
    );
    processedIds.add(row.id);

    const { nombre, celular } = getBeneficiary(row);
    auditEntries.push({
      item_code: row.item_code,
      beneficiario: nombre,
      celular,
      anomaly_type: 'AVAILABLE_QTY_NONZERO',
      batch_size: 1,
      batch_codes: [row.item_code],
      status_before: 'AVAILABLE',
      delivered_before: deliveredBefore,
      status_after: 'AVAILABLE',
      delivered_after: 0,
      discrepancy_delta: deliveredBefore,
      notes: `Sticker Disponible tenía delivered_quantity=${deliveredBefore} (desfase ${deliveredBefore >= 0 ? '+' : ''}${deliveredBefore}). Restablecido a 0.`
    });
  }

  // B. Normalizar DISPATCHED con delivered_quantity > 0 (entregas parciales de lotes)
  for (const row of anomalousRows) {
    if (row.status !== 'DISPATCHED' || processedIds.has(row.id)) continue;
    const rowDelivered = row.delivered_quantity === null || row.delivered_quantity === undefined
      ? 0
      : parseInt(row.delivered_quantity, 10) || 0;

    if (rowDelivered <= 0) continue;

    const rawBatch = Array.isArray(row.assigned_data?.batch_codes) && row.assigned_data.batch_codes.length > 0
      ? row.assigned_data.batch_codes.map(c => String(c).trim())
      : [row.item_code];
    if (!rawBatch.includes(row.item_code)) rawBatch.push(row.item_code);
    const uniqueBatchCodes = [...new Set(rawBatch)];

    const batchRes = await client.query(
      `SELECT id, item_code, status, delivered_quantity, assigned_data, dispatched_at, dispatched_by, received_at, received_by
       FROM logistics_items
       WHERE campaign_id = $1 AND item_code = ANY($2::varchar[])
       ORDER BY item_code ASC
       FOR UPDATE`,
      [campaign.id, uniqueBatchCodes]
    );

    const activeBatchRows = (batchRes.rows || []).filter(r => (
      r.id === row.id ||
      (r.status !== 'AVAILABLE' && (!Array.isArray(r.assigned_data?.batch_codes) || r.assigned_data.batch_codes.includes(row.item_code)))
    ));

    const dispatchedBatchRows = activeBatchRows.filter(r => r.status === 'DISPATCHED' && !processedIds.has(r.id));
    if (dispatchedBatchRows.length === 0) continue;

    const totalPartialRequested = dispatchedBatchRows.reduce(
      (sum, r) => sum + Math.max(0, parseInt(r.delivered_quantity || 0, 10) || 0),
      0
    );

    const orderedDispatched = [
      ...dispatchedBatchRows.filter(r => (parseInt(r.delivered_quantity || 0, 10) || 0) > 0),
      ...dispatchedBatchRows.filter(r => (parseInt(r.delivered_quantity || 0, 10) || 0) <= 0)
    ];

    const toPromoteCount = Math.min(totalPartialRequested, orderedDispatched.length);
    const toPromote = orderedDispatched.slice(0, toPromoteCount);
    const remaining = orderedDispatched.slice(toPromoteCount);

    const sourceRows = dispatchedBatchRows.filter(r => (parseInt(r.delivered_quantity || 0, 10) || 0) > 0);
    const fallbackReceivedAt = sourceRows.find(r => r.received_at)?.received_at || null;
    const fallbackReceivedBy = sourceRows.find(r => r.received_by)?.received_by || null;
    const sourceCodesLabel = sourceRows.map(r => `#${r.item_code}`).join(', ');
    const excessUnmatched = Math.max(0, totalPartialRequested - orderedDispatched.length);
    const batchCodesList = activeBatchRows.map(r => r.item_code);
    const batchSize = activeBatchRows.length;

    for (const pRow of toPromote) {
      const origDeliv = pRow.delivered_quantity === null || pRow.delivered_quantity === undefined
        ? 0
        : parseInt(pRow.delivered_quantity, 10) || 0;

      await client.query(
        `UPDATE logistics_items
         SET status = 'RECEIVED',
             delivered_quantity = 1,
             received_at = COALESCE(received_at, $2, NOW()),
             received_by = COALESCE(received_by, $3)
         WHERE id = $1`,
        [pRow.id, fallbackReceivedAt, fallbackReceivedBy]
      );
      processedIds.add(pRow.id);

      const { nombre, celular } = getBeneficiary(pRow);
      if (origDeliv > 0) {
        auditEntries.push({
          item_code: pRow.item_code,
          beneficiario: nombre,
          celular,
          anomaly_type: 'DISPATCHED_PARTIAL_CONVERTED',
          batch_size: batchSize,
          batch_codes: batchCodesList,
          status_before: 'DISPATCHED',
          delivered_before: origDeliv,
          status_after: 'RECEIVED',
          delivered_after: 1,
          discrepancy_delta: origDeliv,
          notes: `Estaba en Asignado con entrega parcial (${origDeliv} en ${sourceCodesLabel}); se convirtió a Entregado (1 unidad) y se promovieron ${toPromoteCount} de ${batchSize} stickers del lote.${excessUnmatched > 0 ? ` Exceso sin stickers disponibles: ${excessUnmatched}.` : ''}`
        });
      } else {
        auditEntries.push({
          item_code: pRow.item_code,
          beneficiario: nombre,
          celular,
          anomaly_type: 'DISPATCHED_PARTIAL_SIBLING_PROMOTED',
          batch_size: batchSize,
          batch_codes: batchCodesList,
          status_before: 'DISPATCHED',
          delivered_before: origDeliv,
          status_after: 'RECEIVED',
          delivered_after: 1,
          discrepancy_delta: 0,
          notes: `Sticker hermano del lote (${batchSize} códigos) promovido de Asignado a Entregado para cuadrar la entrega parcial registrada en ${sourceCodesLabel}.`
        });
      }
    }

    for (const remRow of remaining) {
      const origDeliv = remRow.delivered_quantity === null || remRow.delivered_quantity === undefined
        ? 0
        : parseInt(remRow.delivered_quantity, 10) || 0;
      if (origDeliv === 0) continue;

      await client.query(
        `UPDATE logistics_items
         SET delivered_quantity = 0,
             received_at = NULL,
             received_by = NULL
         WHERE id = $1`,
        [remRow.id]
      );
      processedIds.add(remRow.id);

      const { nombre, celular } = getBeneficiary(remRow);
      auditEntries.push({
        item_code: remRow.item_code,
        beneficiario: nombre,
        celular,
        anomaly_type: 'DISPATCHED_PARTIAL_EXCESS_CLAMPED',
        batch_size: batchSize,
        batch_codes: batchCodesList,
        status_before: 'DISPATCHED',
        delivered_before: origDeliv,
        status_after: 'DISPATCHED',
        delivered_after: 0,
        discrepancy_delta: origDeliv,
        notes: `Sticker en Asignado tenía delivered_quantity=${origDeliv} excedente respecto al tamaño del lote (${batchSize}). Se mantuvo en Asignado con delivered_quantity=0.`
      });
    }
  }

  // B2. Cualquier DISPATCHED restante con delivered_quantity negativo
  for (const row of anomalousRows) {
    if (row.status !== 'DISPATCHED' || processedIds.has(row.id)) continue;
    const origDeliv = row.delivered_quantity === null || row.delivered_quantity === undefined
      ? 0
      : parseInt(row.delivered_quantity, 10) || 0;
    if (origDeliv === 0) continue;

    await client.query(
      `UPDATE logistics_items SET delivered_quantity = 0, received_at = NULL, received_by = NULL WHERE id = $1`,
      [row.id]
    );
    processedIds.add(row.id);

    const { nombre, celular } = getBeneficiary(row);
    auditEntries.push({
      item_code: row.item_code,
      beneficiario: nombre,
      celular,
      anomaly_type: 'DISPATCHED_NEGATIVE_QTY_RESET',
      batch_size: 1,
      batch_codes: [row.item_code],
      status_before: 'DISPATCHED',
      delivered_before: origDeliv,
      status_after: 'DISPATCHED',
      delivered_after: 0,
      discrepancy_delta: origDeliv,
      notes: `Sticker en Asignado tenía delivered_quantity=${origDeliv}. Restablecido a 0.`
    });
  }

  // C. Normalizar RECEIVED con delivered_quantity <> 1 (incluyendo NULL->1 implícito pero cubierto si era 0 o >1)
  for (const row of anomalousRows) {
    if (row.status !== 'RECEIVED' || processedIds.has(row.id)) continue;
    const oldVal = row.delivered_quantity === null || row.delivered_quantity === undefined
      ? 1
      : parseInt(row.delivered_quantity, 10) || 0;
    const delta = oldVal - 1;

    await client.query(
      `UPDATE logistics_items SET delivered_quantity = 1 WHERE id = $1`,
      [row.id]
    );
    processedIds.add(row.id);

    const rawBatch = Array.isArray(row.assigned_data?.batch_codes) && row.assigned_data.batch_codes.length > 0
      ? row.assigned_data.batch_codes.map(c => String(c).trim())
      : [row.item_code];
    if (!rawBatch.includes(row.item_code)) rawBatch.push(row.item_code);
    const uniqueBatchCodes = [...new Set(rawBatch)];

    const sibRes = await client.query(
      `SELECT item_code, status
       FROM logistics_items
       WHERE campaign_id = $1 AND item_code = ANY($2::varchar[]) AND status <> 'AVAILABLE'
       ORDER BY item_code ASC`,
      [campaign.id, uniqueBatchCodes]
    );
    const sibRows = sibRes.rows || [];
    const batchTotal = sibRows.length || 1;
    const batchRecv = sibRows.filter(r => r.status === 'RECEIVED').length;
    const batchDisp = sibRows.filter(r => r.status === 'DISPATCHED').length;

    const { nombre, celular } = getBeneficiary(row);
    auditEntries.push({
      item_code: row.item_code,
      beneficiario: nombre,
      celular,
      anomaly_type: delta > 0 ? 'RECEIVED_QTY_OVER_1' : 'RECEIVED_QTY_ZERO',
      batch_size: batchTotal,
      batch_codes: sibRows.length > 0 ? sibRows.map(r => r.item_code) : [row.item_code],
      status_before: 'RECEIVED',
      delivered_before: oldVal,
      status_after: 'RECEIVED',
      delivered_after: 1,
      discrepancy_delta: delta,
      notes: `Sticker en Entregado tenía delivered_quantity=${oldVal} (desfase ${delta >= 0 ? '+' : ''}${delta}). Normalizado a 1. Estado del lote (${batchTotal}): ${batchRecv} entregados, ${batchDisp} pendientes.`
    });
  }

  // Snapshot final exacto
  const afterRes = await client.query(
    `SELECT
      COUNT(*) FILTER (WHERE status = 'AVAILABLE')::integer AS avail_rows,
      COUNT(*) FILTER (WHERE status = 'DISPATCHED')::integer AS disp_rows,
      COUNT(*) FILTER (WHERE status = 'RECEIVED')::integer AS recv_rows
     FROM logistics_items
     WHERE campaign_id = $1`,
    [campaign.id]
  );
  const after = afterRes.rows[0] || { avail_rows: 0, disp_rows: 0, recv_rows: 0 };
  const afterAvail = parseInt(after.avail_rows, 10) || 0;
  const afterDisp = parseInt(after.disp_rows, 10) || 0;
  const afterRecv = parseInt(after.recv_rows, 10) || 0;
  const afterSumDisplayed = afterAvail + afterDisp + afterRecv;
  const afterDiscrepancy = afterSumDisplayed - beforeTotalItems;

  await client.query(
    `INSERT INTO logistics_reconciliation_runs (
      migration_key, campaign_id, campaign_name,
      before_total_items, before_available, before_dispatched, before_received_displayed,
      before_received_rows, before_sum_displayed, before_discrepancy,
      after_available, after_dispatched, after_received, after_sum_displayed, after_discrepancy,
      affected_records_count
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    ON CONFLICT (migration_key, campaign_id) DO NOTHING`,
    [
      migrationKey,
      campaign.id,
      campaign.name,
      beforeTotalItems,
      beforeAvail,
      beforeDisp,
      beforeRecvDisplayed,
      beforeRecvRows,
      beforeSumDisplayed,
      beforeDiscrepancy,
      afterAvail,
      afterDisp,
      afterRecv,
      afterSumDisplayed,
      afterDiscrepancy,
      auditEntries.length
    ]
  );

  for (const entry of auditEntries) {
    await client.query(
      `INSERT INTO logistics_reconciliation_audit (
        migration_key, campaign_id, item_code, beneficiario, celular,
        anomaly_type, batch_size, batch_codes,
        status_before, delivered_before, status_after, delivered_after,
        discrepancy_delta, notes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        migrationKey,
        campaign.id,
        entry.item_code,
        entry.beneficiario,
        entry.celular,
        entry.anomaly_type,
        entry.batch_size,
        JSON.stringify(entry.batch_codes || []),
        entry.status_before,
        entry.delivered_before,
        entry.status_after,
        entry.delivered_after,
        entry.discrepancy_delta,
        entry.notes
      ]
    );
  }

  return {
    campaign_id: campaign.id,
    campaign_name: campaign.name,
    before: {
      total_items: beforeTotalItems,
      available: beforeAvail,
      dispatched: beforeDisp,
      received_displayed: beforeRecvDisplayed,
      received_rows: beforeRecvRows,
      sum_displayed: beforeSumDisplayed,
      discrepancy: beforeDiscrepancy
    },
    after: {
      total_items: beforeTotalItems,
      available: afterAvail,
      dispatched: afterDisp,
      received: afterRecv,
      sum_displayed: afterSumDisplayed,
      discrepancy: afterDiscrepancy
    },
    audit_entries: auditEntries
  };
};

/**
 * Ejecuta la migración única de reconciliación para todas las campañas existentes.
 */
const runReconciliationMigration = async (dbPool = pool, migrationKey = RECONCILIATION_MIGRATION_KEY) => {
  await ensureReconciliationTables();

  const existing = await query('SELECT 1 FROM app_migrations WHERE key = $1', [migrationKey]);
  if (existing.rows.length > 0) {
    return { alreadyApplied: true, results: [] };
  }

  const campaignsRes = await query('SELECT id, name, total_items FROM logistics_campaigns ORDER BY created_at ASC');
  const results = [];

  for (const camp of campaignsRes.rows) {
    const client = await dbPool.connect();
    try {
      await client.query('BEGIN');
      const result = await reconcileCampaign(client, camp, migrationKey);
      await client.query('COMMIT');
      results.push(result);

      console.log(
        `📊 Cuadre Logística [${camp.name}]: ` +
        `Antes (${result.before.available}+${result.before.dispatched}+${result.before.received_displayed}=${result.before.sum_displayed}, desfase ${result.before.discrepancy >= 0 ? '+' : ''}${result.before.discrepancy}) -> ` +
        `Después (${result.after.available}+${result.after.dispatched}+${result.after.received}=${result.after.sum_displayed}, desfase ${result.after.discrepancy})`
      );
      if (result.audit_entries.length > 0) {
        for (const e of result.audit_entries) {
          console.log(
            `   • #${e.item_code} | ${e.beneficiario || 'Sin nombre'} | ${e.anomaly_type} | ${e.status_before}(${e.delivered_before}) -> ${e.status_after}(${e.delivered_after}) | delta=${e.discrepancy_delta >= 0 ? '+' : ''}${e.discrepancy_delta}`
          );
        }
      }
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`❌ Error reconciliando campaña ${camp.name}:`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }

  await query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [migrationKey]);
  return { alreadyApplied: false, results };
};

module.exports = {
  RECONCILIATION_MIGRATION_KEY,
  ensureReconciliationTables,
  reconcileCampaign,
  runReconciliationMigration
};
