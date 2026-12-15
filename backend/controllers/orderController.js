const { query, pool } = require('../config/db');
const { sendTicketEmail, sendPendingTransferEmail } = require('../services/emailService');
const { sendPushToAdmins } = require('../services/pushService');
const { sendWhatsAppTicketWebhook, captureMarketingContact } = require('../services/whatsappService');
const { generateTicketImage } = require('../services/ticketImageService');
const { verifyTransaction: verifyPayphoneGateway } = require('../services/payphoneService');
const fs = require('fs');
const path = require('path');

const PLATFORM_FEE_PER_TICKET = parseFloat(process.env.PLATFORM_FEE_PER_TICKET || '0.50');

// Helper compartido para guardar archivos subidos desde Base64 (comprobantes o documentos de respaldo)
const saveUploadedAsset = (rawValue, folder = 'receipts', prefix = 'recibo') => {
  if (!rawValue) return null;
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/uploads/')) {
      return trimmed;
    }
  }
  if (typeof rawValue !== 'string' || !rawValue.startsWith('data:')) return null;

  try {
    const matches = rawValue.match(/^data:([A-Za-z0-9.+\/-]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      throw new Error('Formato base64 inválido');
    }

    const fileType = matches[1].toLowerCase();
    const buffer = Buffer.from(matches[2], 'base64');
    if (buffer.length > 8 * 1024 * 1024) {
      throw new Error('El archivo supera el límite de 8MB');
    }

    let extension = 'jpg';
    if (fileType.includes('png')) extension = 'png';
    else if (fileType.includes('webp')) extension = 'webp';
    else if (fileType.includes('pdf')) extension = 'pdf';

    const fileName = `${prefix}-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}.${extension}`;
    const uploadDir = path.join(__dirname, '..', 'public', 'uploads', folder);

    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, fileName), buffer);

    return `/uploads/${folder}/${fileName}`;
  } catch (err) {
    console.error(`Error al guardar archivo (${folder}):`, err);
    return null;
  }
};

const saveReceiptFile = (base64Data) => saveUploadedAsset(base64Data, 'receipts', 'recibo');
const saveDiscountDocFile = (base64Data) => saveUploadedAsset(base64Data, 'discounts', 'doc');

const formatTicketDesglose = ({ cAd = 0, cNi = 0, cSen = 0, isSingleRate = false, localidadName = null, totalQty = 0 }) => {
  const ad = parseInt(cAd || 0) || 0;
  const ni = parseInt(cNi || 0) || 0;
  const sen = parseInt(cSen || 0) || 0;
  const qty = parseInt(totalQty || 0) || (ad + ni + sen);

  if (localidadName) {
    return sen > 0 ? `${qty}x ${localidadName} (${sen} 3ra Edad/Disc.)` : `${qty}x ${localidadName}`;
  }
  if (isSingleRate) {
    return sen > 0 ? `${qty} Entradas (${ad} Gen / ${sen} 3ra Edad/Disc.)` : `${qty} Entradas`;
  }
  const parts = [];
  if (ad > 0) parts.push(`${ad} Ad`);
  if (ni > 0) parts.push(`${ni} Ni`);
  if (sen > 0) parts.push(`${sen} 3ra Edad/Disc.`);
  return parts.length > 0 ? parts.join(' / ') : `${ad} Ad / ${ni} Ni`;
};

exports.uploadDiscountDoc = async (req, res) => {
  const { fileData } = req.body || {};
  if (!fileData) {
    return res.status(400).json({ status: 'ERROR', message: 'Adjunta la imagen o PDF de la cédula o carnet.' });
  }
  const url = saveDiscountDocFile(fileData);
  if (!url) {
    return res.status(400).json({ status: 'ERROR', message: 'No se pudo procesar el documento (máx. 8MB, formato JPG, PNG, WEBP o PDF).' });
  }
  return res.json({ status: 'OK', url });
};

// Crear una venta o reserva
exports.createOrder = async (req, res) => {
  const {
    idEvento, fecha: scheduleId, nombre, email, whatsapp,
    cantAdultos, cantNinos, cantAdultoMayor, cantSenior,
    senior_doc_type, senior_doc_number, senior_doc_name, senior_doc_url, senior_doc_file,
    tipoVenta, metodoPago, banco, numTransaccion,
    seat_labels, clientTxId, localidad_id,
    // Campos de facturación
    is_final_consumer, billing_id_number, billing_name, billing_address, billing_email,
    comprobante
  } = req.body;

  // Validación de campos básicos
  if (!idEvento || !scheduleId || !nombre) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Faltan campos obligatorios para registrar la venta.'
    });
  }

  const cAd = Math.max(0, parseInt(cantAdultos) || 0);
  const cNi = Math.max(0, parseInt(cantNinos) || 0);
  const cSen = Math.max(0, parseInt(cantAdultoMayor ?? cantSenior ?? 0) || 0);
  let totalQty = cAd + cNi + cSen;

  if (totalQty <= 0 && (!seat_labels || seat_labels.length === 0)) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'La cantidad total de entradas debe ser mayor a 0.'
    });
  }

  if (totalQty <= 0 && seat_labels && seat_labels.length > 0) {
    totalQty = seat_labels.length;
  }

  // Si es transferencia y es comprador público, exigir comprobante
  const isTransfer = metodoPago && (metodoPago === 'Transferencia' || metodoPago === 'Transferencia Bancaria' || metodoPago.startsWith('Transf'));
  const isPublic = !req.user || req.user.role === 'buyer';
  if (isTransfer && isPublic && !comprobante) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'El comprobante de pago es obligatorio para procesar la transferencia bancaria.'
    });
  }

  const cleanSeniorDocNumber = String(senior_doc_number || '').trim();
  const cleanSeniorDocType = cSen > 0 ? String(senior_doc_type || 'Adulto Mayor').trim() : null;
  const cleanSeniorDocName = cSen > 0 ? String(senior_doc_name || nombre || '').trim() : null;
  const rawSeniorDocInput = senior_doc_url || senior_doc_file || null;

  if (cSen > 0 && isPublic && (!cleanSeniorDocNumber || !rawSeniorDocInput)) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Para aplicar el 50% de descuento (Adulto Mayor / Discapacidad), ingresa el número y adjunta la foto o PDF de la cédula o carnet correspondiente para verificación y reporte al teatro.'
    });
  }

  const client = await pool.connect();

  try {
    // Iniciar transacción SQL para control de concurrencia y aforos
    await client.query('BEGIN');

    // 1. Obtener evento con bloqueo de fila
    const eventRes = await client.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [idEvento]);
    if (eventRes.rows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ status: 'ERROR', message: 'Evento no encontrado.' });
    }
    const event = eventRes.rows[0];

    // 2. Verificar existencia de la función
    const scheduleRes = await client.query('SELECT * FROM event_schedules WHERE id = $1 AND event_id = $2', [scheduleId, idEvento]);
    if (scheduleRes.rows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ status: 'ERROR', message: 'La función especificada no existe para este evento.' });
    }
    const schedule = scheduleRes.rows[0];

    // 3. Manejo de Localidad y Control de Concurrencia (Anti-Sobrevuelos)
    let targetLocalidad = null;
    if (localidad_id) {
      const locRes = await client.query(
        'SELECT * FROM localidades WHERE id = $1 AND event_id = $2 FOR UPDATE',
        [localidad_id, idEvento]
      );
      if (locRes.rows.length === 0) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(404).json({ status: 'ERROR', message: 'La localidad seleccionada no existe para este evento.' });
      }
      targetLocalidad = locRes.rows[0];

      if (targetLocalidad.aforo_disponible < totalQty) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          status: 'ERROR',
          message: `Aforo insuficiente en la localidad "${targetLocalidad.nombre}". Solo quedan ${targetLocalidad.aforo_disponible} disponibles.`
        });
      }

      // Restar disponibilidad en la localidad seleccionada de forma atómica
      await client.query(
        'UPDATE localidades SET aforo_disponible = aforo_disponible - $1, updated_at = NOW() WHERE id = $2',
        [totalQty, targetLocalidad.id]
      );
    }

    // 4. Validación de asientos numerados (si aplica)
    if (event.has_assigned_seats) {
      if (!seat_labels || !Array.isArray(seat_labels) || seat_labels.length !== totalQty) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          status: 'ERROR',
          message: `Debes seleccionar exactamente ${totalQty} butacas para este evento.`
        });
      }

      for (let seat of seat_labels) {
        const layout = event.seating_layout;
        const isSeatValid = Array.isArray(layout)
          ? (Array.isArray(layout[0]) ? layout.flat().includes(seat) : layout.includes(seat))
          : false;
        if (layout && !isSeatValid) {
          await client.query('ROLLBACK');
          client.release();
          return res.status(400).json({
            status: 'ERROR',
            message: `El asiento "${seat}" no existe en la sala.`
          });
        }

        const seatCheck = await client.query(
          `SELECT t.id FROM tickets t
           JOIN orders o ON o.id = t.order_id
           WHERE o.schedule_id = $1 AND o.payment_status != 'Anulado' AND t.seat_label = $2`,
          [scheduleId, seat]
        );

        if (seatCheck.rows.length > 0) {
          await client.query('ROLLBACK');
          client.release();
          return res.status(400).json({
            status: 'ERROR',
            message: `El asiento "${seat}" ya se encuentra reservado.`
          });
        }
      }
    } else if (!targetLocalidad) {
      // Si no usa localidades pero es aforo general
      const soldRes = await client.query(
        `SELECT COALESCE(SUM(ticket_count_adult + ticket_count_child + COALESCE(ticket_count_senior, 0)), 0)::integer as sold
         FROM orders WHERE schedule_id = $1 AND payment_status != 'Anulado'`,
        [scheduleId]
      );
      const soldTickets = soldRes.rows[0].sold;
      const availableCapacity = event.capacity_total - soldTickets;

      if (totalQty > availableCapacity) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          status: 'ERROR',
          message: `Aforo general insuficiente. Solo quedan ${availableCapacity} entradas disponibles.`
        });
      }
    }

    // 5. Calcular Precios Netos (50% Adulto Mayor / Discapacidad aplica SIEMPRE sobre taquilla general/base y NO se acumula con otras promociones)
    let promoActiva = false;
    if (event.promo_type !== 'Ninguna') {
      if (!event.promo_deadline) promoActiva = true;
      else if (new Date() <= new Date(event.promo_deadline)) promoActiva = true;
    }

    const baseAdultPrice = parseFloat(event.price_adult) || 0;
    const priceSeniorBase = Math.round(baseAdultPrice * 0.5 * 100) / 100;
    const regularQtyForSingleOrLoc = Math.max(0, totalQty - cSen);
    let precioNeto = 0;

    if (targetLocalidad) {
      const baseLocPrice = parseFloat(targetLocalidad.precio) || 0;
      const priceSeniorLoc = Math.round(baseLocPrice * 0.5 * 100) / 100;
      precioNeto = (regularQtyForSingleOrLoc * baseLocPrice) + (cSen * priceSeniorLoc);
    } else if (event.is_single_rate) {
      const priceUnit = promoActiva && event.promo_type === 'Preventa' ? parseFloat(event.price_promo) : baseAdultPrice;
      if (promoActiva && event.promo_type === '2x1') {
        precioNeto = ((Math.floor(regularQtyForSingleOrLoc / 2) * baseAdultPrice) + ((regularQtyForSingleOrLoc % 2) * baseAdultPrice)) + (cSen * priceSeniorBase);
      } else {
        precioNeto = (regularQtyForSingleOrLoc * priceUnit) + (cSen * priceSeniorBase);
      }
    } else {
      const priceAd = promoActiva && event.promo_type === 'Preventa' ? parseFloat(event.price_promo) : baseAdultPrice;
      const priceNi = parseFloat(event.price_child) || 0;
      const promoChildPrice = parseFloat(event.price_promo) || 0;

      if (promoActiva && event.promo_type === '2x1') {
        precioNeto = ((Math.floor(cAd / 2) * baseAdultPrice) + ((cAd % 2) * baseAdultPrice)) + (cNi * priceNi) + (cSen * priceSeniorBase);
      } else if (promoActiva && event.promo_type === '2xNinos' && promoChildPrice > 0) {
        const childNet = (Math.floor(cNi / 2) * promoChildPrice) + ((cNi % 2) * priceNi);
        precioNeto = (cAd * priceAd) + childNet + (cSen * priceSeniorBase);
      } else {
        precioNeto = (cAd * priceAd) + (cNi * priceNi) + (cSen * priceSeniorBase);
      }
    }
    precioNeto = Math.round(precioNeto * 100) / 100;

    const operation = tipoVenta || 'Venta';
    let finalAmount = operation === 'Cortesia' ? 0.00 : precioNeto;

    // Recargo Payphone si aplica
    if (metodoPago === 'Payphone' && operation === 'Venta') {
      const surchargeEnable = process.env.PAYPHONE_SURCHARGE_ENABLE !== 'false';
      if (surchargeEnable) {
        const rate = parseFloat(process.env.PAYPHONE_SURCHARGE_RATE) || 0.043;
        const fixed = parseFloat(process.env.PAYPHONE_SURCHARGE_FIXED) || 0.30;
        const rawTotal = (precioNeto + fixed) / (1 - rate);
        finalAmount = Math.round(rawTotal * 100) / 100;
      }
    }

    // Generar código de orden único
    const timestamp = Date.now();
    const rand = Math.floor(1000 + Math.random() * 9000);
    const orderNum = `ORD-${timestamp}-${rand}`;

    // Verificación Payphone para cobros online
    if (metodoPago === 'Payphone' && operation === 'Venta') {
      if (!numTransaccion) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          status: 'ERROR',
          message: 'Se requiere el ID de transacción de Payphone para verificar el cobro.'
        });
      }

      const isApproved = await verifyPayphoneGateway(numTransaccion, clientTxId || orderNum);
      if (!isApproved) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(400).json({
          status: 'ERROR',
          message: 'Transacción Payphone no aprobada o inválida. Por favor intenta de nuevo.'
        });
      }
    }

    let paymentStatus = 'Pendiente';
    const userRole = req.user ? req.user.role : null;
    
    if (operation === 'Cortesia') {
      paymentStatus = 'Cortesía';
    } else if (isTransfer) {
      paymentStatus = (userRole === 'admin') ? 'Pagado' : 'Pendiente';
    } else if (operation === 'Venta') {
      paymentStatus = 'Pagado';
    }

    let comprobanteUrl = null;
    if (comprobante) {
      comprobanteUrl = saveReceiptFile(comprobante);
    }

    const resolvedSeniorDocUrl = (cSen > 0 && rawSeniorDocInput) ? saveDiscountDocFile(rawSeniorDocInput) : null;
    if (cSen > 0 && isPublic && !resolvedSeniorDocUrl) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(400).json({
        status: 'ERROR',
        message: 'El archivo de cédula o carnet de discapacidad no es válido (usa JPG, PNG, WEBP o PDF de hasta 8MB).'
      });
    }

    // Desglose descriptivo
    const savedAdultCount = (targetLocalidad || event.is_single_rate) ? regularQtyForSingleOrLoc : cAd;
    const savedChildCount = (targetLocalidad || event.is_single_rate) ? 0 : cNi;
    let desglose = formatTicketDesglose({
      cAd: savedAdultCount,
      cNi: savedChildCount,
      cSen,
      isSingleRate: event.is_single_rate,
      localidadName: targetLocalidad?.nombre,
      totalQty
    });
    if (event.has_assigned_seats && seat_labels) {
      desglose += ` [Asientos: ${seat_labels.join(', ')}]`;
    }

    const localidadBreakdown = targetLocalidad ? {
      localidad_id: targetLocalidad.id,
      nombre: targetLocalidad.nombre,
      precio: targetLocalidad.precio,
      cantidad: totalQty
    } : null;

    const cleanWhatsapp = whatsapp ? (whatsapp.startsWith('+') ? '+' + whatsapp.replace(/\D/g, '') : whatsapp.replace(/\D/g, '')) : null;
    const buyerId = req.user ? req.user.id : null;

    // 6. Insertar la Orden
    const orderInsertRes = await client.query(
      `INSERT INTO orders 
       (order_num, buyer_id, customer_name, customer_email, customer_whatsapp, event_id, schedule_id, operation_type, payment_method, payment_status, amount_total, amount_net, ticket_count_adult, ticket_count_child, ticket_count_senior, senior_doc_type, senior_doc_number, senior_doc_name, senior_doc_url, localidad_breakdown, transaction_ref, bank_name, is_final_consumer, billing_id_number, billing_name, billing_address, billing_email, comprobante_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
       RETURNING *`,
      [
        orderNum, buyerId, nombre, email || null, cleanWhatsapp, idEvento, scheduleId,
        operation, metodoPago || 'Efectivo', paymentStatus, finalAmount, operation === 'Cortesia' ? 0.00 : precioNeto,
        savedAdultCount, savedChildCount, cSen,
        cleanSeniorDocType, cleanSeniorDocNumber || null, cleanSeniorDocName, resolvedSeniorDocUrl,
        localidadBreakdown ? JSON.stringify(localidadBreakdown) : null,
        numTransaccion || null, banco || null,
        is_final_consumer !== false, billing_id_number || null, billing_name || null, billing_address || null, billing_email || null,
        comprobanteUrl
      ]
    );
    const newOrder = orderInsertRes.rows[0];

    // 7. Crear tickets individuales
    const createdTickets = [];
    for (let idx = 0; idx < totalQty; idx++) {
      const ticketCode = `TKT-${timestamp}-${idx + 1}`;
      const seat = event.has_assigned_seats ? seat_labels[idx] : null;
      let type = 'General';
      if (targetLocalidad) {
        type = idx < regularQtyForSingleOrLoc ? targetLocalidad.nombre : `${targetLocalidad.nombre} (3ra Edad/Disc.)`;
      } else if (event.is_single_rate) {
        type = idx < regularQtyForSingleOrLoc ? 'General' : 'Adulto Mayor / Discapacidad';
      } else {
        type = idx < cAd ? 'Adulto' : (idx < cAd + cNi ? 'Niño' : 'Adulto Mayor / Discapacidad');
      }

      const ticketInsertRes = await client.query(
        `INSERT INTO tickets (order_id, localidad_id, ticket_code, ticket_type, seat_label, status)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [newOrder.id, targetLocalidad?.id || null, ticketCode, type, seat, 'Active']
      );
      createdTickets.push(ticketInsertRes.rows[0]);
    }

    // 8. Si el evento pertenece a un organizador y la orden está pagada, sumar tarifa por ticket a su deuda
    if (event.organizer_id && paymentStatus === 'Pagado') {
      let billableTickets = totalQty;
      if (operation === 'Cortesia') {
        const courtesyCountRes = await client.query(
          `SELECT COALESCE(SUM(ticket_count_adult + ticket_count_child + COALESCE(ticket_count_senior, 0)), 0)::integer as total_courtesies
           FROM orders 
           WHERE schedule_id = $1 AND operation_type = 'Cortesia' AND payment_status != 'Anulado' AND id != $2`,
          [scheduleId, newOrder.id]
        );
        const previousCourtesies = courtesyCountRes.rows[0].total_courtesies;
        const FREE_COURTESY_LIMIT = 4;
        const freeSpotsRemaining = Math.max(0, FREE_COURTESY_LIMIT - previousCourtesies);
        billableTickets = Math.max(0, totalQty - freeSpotsRemaining);
      }

      if (billableTickets > 0) {
        const debtAddition = billableTickets * PLATFORM_FEE_PER_TICKET;
        await client.query(
          'UPDATE users SET debt_balance = debt_balance + $1, updated_at = NOW() WHERE id = $2',
          [debtAddition, event.organizer_id]
        );
      }
    }

    await client.query('COMMIT');
    client.release();

    // 9. Despacho Asíncrono de Notificaciones (Email, Push, WhatsApp Bot)
    const hostUrl = process.env.FRONTEND_URL || 'https://studio5tickets.com';
    const ticketUrl = `${hostUrl}/boleto/${createdTickets[0]?.ticket_code || newOrder.order_num}`;

    if (paymentStatus === 'Pendiente') {
      if (email && email.includes('@')) {
        sendPendingTransferEmail({
          email,
          customerName: nombre,
          orderNum: newOrder.order_num,
          eventTitle: event.title,
          eventVenue: event.venue,
          scheduleTime: schedule.schedule_time,
          ticketCount: totalQty,
          ticketDesglose: desglose,
          amountTotal: finalAmount
        }).catch(err => console.error('Error al enviar email de transferencia pendiente:', err));
      }

      sendPushToAdmins(
        '🧾 Comprobante por revisar',
        `${nombre} envió un comprobante por $${finalAmount.toFixed(2)} — ${event.title}`,
        { tag: 'transfer-pending', url: '/admin?tab=transferencias' }
      ).catch(() => {});

    } else if (paymentStatus === 'Pagado') {
      // 1. Generar UN SOLO boleto gráfico oficial con el QR que contiene todas las entradas de la compra
      let ticketImage = null;
      try {
        ticketImage = await generateTicketImage({
          ticket_code: newOrder.order_num,
          customer_name: nombre,
          event_title: event.title,
          event_venue: event.venue,
          schedule_time: schedule.schedule_time,
          ticket_type: targetLocalidad?.nombre || 'General',
          ticket_count: totalQty,
          ticket_desglose: desglose,
          banner_url: event.banner_url,
          operation_type: newOrder.operation_type || 'Venta'
        });
      } catch (imgErr) {
        console.error('Error generando imagen de boleto:', imgErr.message);
      }

      // 2. Entrega por correo: UN SOLO boleto oficial adjunto y embebido en el HTML
      if (email && email.includes('@')) {
        sendTicketEmail({
          email,
          customerName: nombre,
          orderNum: newOrder.order_num,
          eventTitle: event.title,
          eventVenue: event.venue,
          scheduleTime: schedule.schedule_time,
          ticketCount: totalQty,
          ticketDesglose: desglose,
          tickets: createdTickets,
          ticketImages: ticketImage ? [ticketImage] : []
        }).catch(err => console.error('Error al enviar email:', err));
      }

      // 3. Entrega por WhatsApp: UN SOLO boleto gráfico con el QR único que valida todas las entradas
      if (cleanWhatsapp) {
        const primaryImage = ticketImage?.publicUrl || ticketUrl;
        sendWhatsAppTicketWebhook({
          numero_whatsapp_cliente: cleanWhatsapp,
          nombre_cliente: nombre,
          email_cliente: email || '',
          nombre_evento: event.title,
          lugar_evento: event.venue,
          ticket_image_url: primaryImage,
          orden_numero: newOrder.order_num,
          total: finalAmount,
          localidad: desglose || targetLocalidad?.nombre || 'General'
        }).catch(err => console.error('Error en webhook de WhatsApp:', err));
      } else {
        captureMarketingContact({
          full_name: nombre,
          email: email || '',
          phone: '',
          source_action: 'ticket_purchase',
          segment_tag: event.title,
          metadata: { orden: newOrder.order_num, total: finalAmount }
        }).catch(() => {});
      }

      sendPushToAdmins(
        '💳 Venta confirmada',
        `${nombre} compró ${totalQty} entrada(s) para ${event.title} — ${finalAmount.toFixed(2)}`,
        { tag: 'new-sale', url: '/admin?tab=ventas' }
      ).catch(() => {});
    }

    res.status(201).json({
      status: 'OK',
      order: newOrder,
      tickets: createdTickets,
      evento: {
        title: event.title,
        venue: event.venue,
        banner_url: event.banner_url,
        ticket_template_url: event.ticket_template_url
      },
      schedule_time: schedule.schedule_time
    });

  } catch (err) {
    await client.query('ROLLBACK');
    client.release();
    console.error('Error in createOrder:', err);
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al registrar la venta: ' + err.message,
      error: err.message
    });
  }
};

// Listar todas las órdenes
exports.getAllOrders = async (req, res) => {
  const user = req.user;
  const isOrganizer = user && user.role === 'organizer';
  const isStaffWithOrg = user && user.role === 'staff' && user.workgroup_organizer_id;

  try {
    const { event_id, schedule_id, date_from, date_to } = req.query;
    const conditions = [];
    const params = [];

    if (isOrganizer) {
      params.push(user.id);
      conditions.push(`e.organizer_id = $${params.length}`);
    } else if (isStaffWithOrg) {
      params.push(user.workgroup_organizer_id);
      conditions.push(`e.organizer_id = $${params.length}`);
    }

    if (event_id) { params.push(event_id); conditions.push(`o.event_id = $${params.length}`); }
    if (schedule_id) { params.push(schedule_id); conditions.push(`o.schedule_id = $${params.length}`); }
    if (date_from) { params.push(date_from); conditions.push(`o.created_at >= $${params.length}::date`); }
    if (date_to) { params.push(date_to); conditions.push(`o.created_at < ($${params.length}::date + interval '1 day')`); }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const ordersRes = await query(
      `SELECT o.*,
       CASE 
         WHEN LOWER(TRIM(o.payment_status)) IN ('pagado', 'paid', 'approved', 'completado') THEN 'Pagado'
         WHEN LOWER(TRIM(o.payment_status)) IN ('pendiente', 'pending', 'reserva') THEN 'Pendiente'
         WHEN LOWER(TRIM(o.payment_status)) IN ('anulado', 'cancelled', 'canceled') THEN 'Anulado'
         WHEN LOWER(TRIM(o.payment_status)) IN ('cortesía', 'cortesia', 'courtesy') THEN 'Cortesía'
         ELSE o.payment_status
       END as payment_status,
       e.title as event_title, es.schedule_time,
       (SELECT COUNT(*)::integer FROM tickets t WHERE t.order_id = o.id AND t.status = 'Used') as checked_in_count
       FROM orders o
       JOIN events e ON e.id = o.event_id
       JOIN event_schedules es ON es.id = o.schedule_id
       ${whereClause}
       ORDER BY o.created_at DESC`,
      params
    );

    res.json({ status: 'OK', orders: ordersRes.rows });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener el historial de ventas',
      error: err.message
    });
  }
};

// Obtener detalle de una orden y sus tickets
exports.getOrderById = async (req, res) => {
  const { id } = req.params;

  try {
    const orderRes = await query(
      `SELECT o.*, e.title as event_title, e.venue as event_venue, e.banner_url, e.ticket_template_url, es.schedule_time
       FROM orders o
       JOIN events e ON e.id = o.event_id
       JOIN event_schedules es ON es.id = o.schedule_id
       WHERE o.id = $1`,
      [id]
    );

    if (orderRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }

    const order = orderRes.rows[0];
    const ticketsRes = await query('SELECT * FROM tickets WHERE order_id = $1 ORDER BY id ASC', [id]);

    res.json({
      status: 'OK',
      order,
      tickets: ticketsRes.rows
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener la orden',
      error: err.message
    });
  }
};

// Obtener detalle de una orden por order_num (Público)
exports.getOrderByNum = async (req, res) => {
  const { orderNum } = req.params;

  try {
    const orderRes = await query(
      `SELECT o.*, e.title as event_title, e.venue as event_venue, e.banner_url, e.ticket_template_url, es.schedule_time
       FROM orders o
       JOIN events e ON e.id = o.event_id
       JOIN event_schedules es ON es.id = o.schedule_id
       WHERE o.order_num = $1`,
      [orderNum]
    );

    if (orderRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }

    const order = orderRes.rows[0];
    const ticketsRes = await query('SELECT * FROM tickets WHERE order_id = $1 ORDER BY id ASC', [order.id]);

    res.json({
      status: 'OK',
      order,
      tickets: ticketsRes.rows
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener la orden',
      error: err.message
    });
  }
};

// Helper compartido: genera boleto gráfico único de una orden pagada y opcionalmente lo envía por correo/WhatsApp
async function dispatchPaidOrderTicket(order, tickets, { notify = true, captureEmailOnly = false } = {}) {
  const eventRes = await query('SELECT * FROM events WHERE id = $1', [order.event_id]);
  const scheduleRes = await query('SELECT * FROM event_schedules WHERE id = $1', [order.schedule_id]);
  if (eventRes.rows.length === 0 || scheduleRes.rows.length === 0) {
    return null;
  }

  const event = eventRes.rows[0];
  const schedule = scheduleRes.rows[0];
  const totalQty = (order.ticket_count_adult + order.ticket_count_child + (parseInt(order.ticket_count_senior || 0))) || tickets.length;
  let desglose = formatTicketDesglose({
    cAd: order.ticket_count_adult,
    cNi: order.ticket_count_child,
    cSen: order.ticket_count_senior || 0,
    isSingleRate: event.is_single_rate,
    localidadName: order.localidad_breakdown?.nombre,
    totalQty
  });

  const seatLabels = tickets.map(t => t.seat_label).filter(Boolean);
  if (seatLabels.length > 0) desglose += ` [Asientos: ${seatLabels.join(', ')}]`;

  let ticketImage = null;
  try {
    ticketImage = await generateTicketImage({
      ticket_code: order.order_num,
      customer_name: order.customer_name,
      event_title: event.title,
      event_venue: event.venue,
      schedule_time: schedule.schedule_time,
      ticket_type: order.localidad_breakdown?.nombre || 'General',
      ticket_count: totalQty,
      ticket_desglose: desglose,
      seat_label: seatLabels.join(', '),
      banner_url: event.banner_url,
      operation_type: order.operation_type || 'Venta'
    });
  } catch (imgErr) {
    console.error('Error generando imagen de boleto:', imgErr.message);
  }

  if (notify) {
    if (order.customer_email) {
      sendTicketEmail({
        email: order.customer_email,
        customerName: order.customer_name,
        orderNum: order.order_num,
        eventTitle: event.title,
        eventVenue: event.venue,
        scheduleTime: schedule.schedule_time,
        ticketCount: totalQty,
        ticketDesglose: desglose,
        tickets,
        ticketImages: ticketImage ? [ticketImage] : []
      }).catch(err => console.error('Error al enviar email al actualizar orden:', err));
    }

    if (order.customer_whatsapp) {
      const hostUrl = process.env.FRONTEND_URL || 'https://ticket.studio5film.com';
      const primaryImage = ticketImage?.publicUrl || `${hostUrl}/boleto/${order.order_num}`;
      sendWhatsAppTicketWebhook({
        numero_whatsapp_cliente: order.customer_whatsapp,
        nombre_cliente: order.customer_name,
        email_cliente: order.customer_email || '',
        nombre_evento: event.title,
        lugar_evento: event.venue,
        ticket_image_url: primaryImage,
        orden_numero: order.order_num,
        total: order.amount_total,
        localidad: desglose || order.localidad_breakdown?.nombre || 'General'
      }).catch(err => console.error('Error al enviar WhatsApp Webhook:', err));
    } else if (captureEmailOnly) {
      captureMarketingContact({
        full_name: order.customer_name,
        email: order.customer_email || '',
        phone: '',
        source_action: 'ticket_purchase',
        segment_tag: event.title,
        metadata: { orden: order.order_num, total: order.amount_total }
      }).catch(() => {});
    }
  }

  return ticketImage;
}

// Actualizar estado de pago/operación de la orden
exports.updateOrderStatus = async (req, res) => {
  const { id } = req.params;
  let { payment_status } = req.body;

  if (payment_status) {
    const s = String(payment_status).trim().toLowerCase();
    if (s === 'pagado' || s === 'paid' || s === 'approved' || s === 'completado') payment_status = 'Pagado';
    else if (s === 'pendiente' || s === 'pending' || s === 'reserva') payment_status = 'Pendiente';
    else if (s === 'anulado' || s === 'cancelled' || s === 'canceled') payment_status = 'Anulado';
  }

  if (!payment_status || !['Pagado', 'Pendiente', 'Anulado'].includes(payment_status)) {
    return res.status(400).json({ status: 'ERROR', message: 'Estado de pago inválido.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (orderRes.rows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }
    const order = orderRes.rows[0];

    if (payment_status === 'Anulado') {
      await client.query("UPDATE tickets SET status = 'Cancelled' WHERE order_id = $1", [id]);
    } else if (order.payment_status === 'Anulado' && payment_status !== 'Anulado') {
      await client.query("UPDATE tickets SET status = 'Active' WHERE order_id = $1", [id]);
    }

    const updateRes = await client.query(
      "UPDATE orders SET payment_status = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
      [payment_status, id]
    );
    const updatedOrder = updateRes.rows[0];

    const ticketsRes = await client.query('SELECT * FROM tickets WHERE order_id = $1', [id]);
    const tickets = ticketsRes.rows;

    // Si pasa a Pagado y el evento es de un organizador, sumar deuda de plataforma
    if (payment_status === 'Pagado' && order.payment_status !== 'Pagado') {
      const eventRes = await client.query('SELECT * FROM events WHERE id = $1', [order.event_id]);
      const event = eventRes.rows[0];
      if (event && event.organizer_id) {
        let billableTickets = (order.ticket_count_adult + order.ticket_count_child + (parseInt(order.ticket_count_senior || 0))) || tickets.length;
        if (order.operation_type === 'Cortesia') {
          const courtesyCountRes = await client.query(
            `SELECT COALESCE(SUM(ticket_count_adult + ticket_count_child + COALESCE(ticket_count_senior, 0)), 0)::integer as total_courtesies
             FROM orders 
             WHERE schedule_id = $1 AND operation_type = 'Cortesia' AND payment_status = 'Pagado' AND id != $2`,
            [order.schedule_id, id]
          );
          const previousCourtesies = courtesyCountRes.rows[0].total_courtesies;
          const FREE_COURTESY_LIMIT = 4;
          const freeSpotsRemaining = Math.max(0, FREE_COURTESY_LIMIT - previousCourtesies);
          billableTickets = Math.max(0, billableTickets - freeSpotsRemaining);
        }
        if (billableTickets > 0) {
          const fee = billableTickets * PLATFORM_FEE_PER_TICKET;
          await client.query('UPDATE users SET debt_balance = debt_balance + $1 WHERE id = $2', [fee, event.organizer_id]);
        }
      }
    }

    await client.query('COMMIT');
    client.release();

    // Notificaciones al aprobar
    if (payment_status === 'Pagado' && order.payment_status !== 'Pagado') {
      await dispatchPaidOrderTicket(order, tickets, { notify: true, captureEmailOnly: true });
    }

    res.json({
      status: 'OK',
      order,
      tickets: ticketsRes.rows
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener la orden',
      error: err.message
    });
  }
};

// Obtener detalle de una orden por order_num (Público)
exports.getOrderByNum = async (req, res) => {
  const { orderNum } = req.params;

  try {
    const orderRes = await query(
      `SELECT o.*, e.title as event_title, e.venue as event_venue, e.banner_url, e.ticket_template_url, es.schedule_time
       FROM orders o
       JOIN events e ON e.id = o.event_id
       JOIN event_schedules es ON es.id = o.schedule_id
       WHERE o.order_num = $1`,
      [orderNum]
    );

    if (orderRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }

    const order = orderRes.rows[0];
    const ticketsRes = await query('SELECT * FROM tickets WHERE order_id = $1 ORDER BY id ASC', [order.id]);

    res.json({
      status: 'OK',
      order,
      tickets: ticketsRes.rows
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener la orden',
      error: err.message
    });
  }
};

// Helper compartido: genera boleto gráfico único de una orden pagada y opcionalmente lo envía por correo/WhatsApp
async function dispatchPaidOrderTicket(order, tickets, { notify = true, captureEmailOnly = false } = {}) {
  const eventRes = await query('SELECT * FROM events WHERE id = $1', [order.event_id]);
  const scheduleRes = await query('SELECT * FROM event_schedules WHERE id = $1', [order.schedule_id]);
  if (eventRes.rows.length === 0 || scheduleRes.rows.length === 0) {
    return null;
  }

  const event = eventRes.rows[0];
  const schedule = scheduleRes.rows[0];
  const totalQty = (order.ticket_count_adult + order.ticket_count_child + (parseInt(order.ticket_count_senior || 0))) || tickets.length;
  let desglose = formatTicketDesglose({
    cAd: order.ticket_count_adult,
    cNi: order.ticket_count_child,
    cSen: order.ticket_count_senior || 0,
    isSingleRate: event.is_single_rate,
    localidadName: order.localidad_breakdown?.nombre,
    totalQty
  });

  const seatLabels = tickets.map(t => t.seat_label).filter(Boolean);
  if (seatLabels.length > 0) desglose += ` [Asientos: ${seatLabels.join(', ')}]`;

  let ticketImage = null;
  try {
    ticketImage = await generateTicketImage({
      ticket_code: order.order_num,
      customer_name: order.customer_name,
      event_title: event.title,
      event_venue: event.venue,
      schedule_time: schedule.schedule_time,
      ticket_type: order.localidad_breakdown?.nombre || 'General',
      ticket_count: totalQty,
      ticket_desglose: desglose,
      seat_label: seatLabels.join(', '),
      banner_url: event.banner_url,
      operation_type: order.operation_type || 'Venta'
    });
  } catch (imgErr) {
    console.error('Error generando imagen de boleto:', imgErr.message);
  }

  if (notify) {
    if (order.customer_email) {
      sendTicketEmail({
        email: order.customer_email,
        customerName: order.customer_name,
        orderNum: order.order_num,
        eventTitle: event.title,
        eventVenue: event.venue,
        scheduleTime: schedule.schedule_time,
        ticketCount: totalQty,
        ticketDesglose: desglose,
        tickets,
        ticketImages: ticketImage ? [ticketImage] : []
      }).catch(err => console.error('Error al enviar email al actualizar orden:', err));
    }

    if (order.customer_whatsapp) {
      const hostUrl = process.env.FRONTEND_URL || 'https://ticket.studio5film.com';
      const primaryImage = ticketImage?.publicUrl || `${hostUrl}/boleto/${order.order_num}`;
      sendWhatsAppTicketWebhook({
        numero_whatsapp_cliente: order.customer_whatsapp,
        nombre_cliente: order.customer_name,
        email_cliente: order.customer_email || '',
        nombre_evento: event.title,
        lugar_evento: event.venue,
        ticket_image_url: primaryImage,
        orden_numero: order.order_num,
        total: order.amount_total,
        localidad: desglose || order.localidad_breakdown?.nombre || 'General'
      }).catch(err => console.error('Error al enviar WhatsApp Webhook:', err));
    } else if (captureEmailOnly) {
      captureMarketingContact({
        full_name: order.customer_name,
        email: order.customer_email || '',
        phone: '',
        source_action: 'ticket_purchase',
        segment_tag: event.title,
        metadata: { orden: order.order_num, total: order.amount_total }
      }).catch(() => {});
    }
  }

  return ticketImage;
}

// Actualizar estado de pago/operación de la orden
exports.updateOrderStatus = async (req, res) => {
  const { id } = req.params;
  let { payment_status } = req.body;

  if (payment_status) {
    const s = String(payment_status).trim().toLowerCase();
    if (s === 'pagado' || s === 'paid' || s === 'approved' || s === 'completado') payment_status = 'Pagado';
    else if (s === 'pendiente' || s === 'pending' || s === 'reserva') payment_status = 'Pendiente';
    else if (s === 'anulado' || s === 'cancelled' || s === 'canceled') payment_status = 'Anulado';
  }

  if (!payment_status || !['Pagado', 'Pendiente', 'Anulado'].includes(payment_status)) {
    return res.status(400).json({ status: 'ERROR', message: 'Estado de pago inválido.' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (orderRes.rows.length === 0) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }
    const order = orderRes.rows[0];

    if (payment_status === 'Anulado') {
      await client.query("UPDATE tickets SET status = 'Cancelled' WHERE order_id = $1", [id]);
    } else if (order.payment_status === 'Anulado' && payment_status !== 'Anulado') {
      await client.query("UPDATE tickets SET status = 'Active' WHERE order_id = $1", [id]);
    }

    const updateRes = await client.query(
      "UPDATE orders SET payment_status = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
      [payment_status, id]
    );
    const updatedOrder = updateRes.rows[0];

    const ticketsRes = await client.query('SELECT * FROM tickets WHERE order_id = $1', [id]);
    const tickets = ticketsRes.rows;

    // Si pasa a Pagado y el evento es de un organizador, sumar deuda de plataforma
    if (payment_status === 'Pagado' && order.payment_status !== 'Pagado') {
      const eventRes = await client.query('SELECT * FROM events WHERE id = $1', [order.event_id]);
      const event = eventRes.rows[0];
      if (event && event.organizer_id) {
        let billableTickets = (order.ticket_count_adult + order.ticket_count_child + (parseInt(order.ticket_count_senior || 0))) || tickets.length;
        if (order.operation_type === 'Cortesia') {
          const courtesyCountRes = await client.query(
            `SELECT COALESCE(SUM(ticket_count_adult + ticket_count_child + COALESCE(ticket_count_senior, 0)), 0)::integer as total_courtesies
             FROM orders 
             WHERE schedule_id = $1 AND operation_type = 'Cortesia' AND payment_status = 'Pagado' AND id != $2`,
            [order.schedule_id, id]
          );
          const previousCourtesies = courtesyCountRes.rows[0].total_courtesies;
          const FREE_COURTESY_LIMIT = 4;
          const freeSpotsRemaining = Math.max(0, FREE_COURTESY_LIMIT - previousCourtesies);
          billableTickets = Math.max(0, billableTickets - freeSpotsRemaining);
        }
        if (billableTickets > 0) {
          const fee = billableTickets * PLATFORM_FEE_PER_TICKET;
          await client.query('UPDATE users SET debt_balance = debt_balance + $1 WHERE id = $2', [fee, event.organizer_id]);
        }
      }
    }

    await client.query('COMMIT');
    client.release();

    // Notificaciones al aprobar
    if (payment_status === 'Pagado' && order.payment_status !== 'Pagado') {
      const eventRes = await query('SELECT * FROM events WHERE id = $1', [order.event_id]);
      const scheduleRes = await query('SELECT * FROM event_schedules WHERE id = $1', [order.schedule_id]);

      if (eventRes.rows.length > 0 && scheduleRes.rows.length > 0) {
        const event = eventRes.rows[0];
        const schedule = scheduleRes.rows[0];
        const totalQty = (order.ticket_count_adult + order.ticket_count_child + (parseInt(order.ticket_count_senior || 0))) || tickets.length;
        let desglose = formatTicketDesglose({
          cAd: order.ticket_count_adult,
          cNi: order.ticket_count_child,
          cSen: order.ticket_count_senior || 0,
          isSingleRate: event.is_single_rate,
          localidadName: order.localidad_breakdown?.nombre,
          totalQty
        });
        
        const seatLabels = tickets.map(t => t.seat_label).filter(Boolean);
        if (seatLabels.length > 0) desglose += ` [Asientos: ${seatLabels.join(', ')}]`;

        // 1. Generar UN SOLO boleto gráfico oficial consolidado con QR único que valida todas las entradas de la orden
        let ticketImage = null;
        try {
          ticketImage = await generateTicketImage({
            ticket_code: order.order_num,
            customer_name: order.customer_name,
            event_title: event.title,
            event_venue: event.venue,
            schedule_time: schedule.schedule_time,
            ticket_type: order.localidad_breakdown?.nombre || 'General',
            ticket_count: totalQty,
            ticket_desglose: desglose,
            seat_label: seatLabels.join(', '),
            banner_url: event.banner_url,
            operation_type: order.operation_type || 'Venta'
          });
        } catch (imgErr) {
          console.error('Error generando imagen de boleto en updateOrder:', imgErr.message);
        }

        // 2. Envío por correo: UN SOLO boleto oficial consolidado adjunto y embebido
        if (order.customer_email) {
          sendTicketEmail({
            email: order.customer_email,
            customerName: order.customer_name,
            orderNum: order.order_num,
            eventTitle: event.title,
            eventVenue: event.venue,
            scheduleTime: schedule.schedule_time,
            ticketCount: totalQty,
            ticketDesglose: desglose,
            tickets: tickets,
            ticketImages: ticketImage ? [ticketImage] : []
          }).catch(err => console.error('Error al enviar email al actualizar orden:', err));
        }

        // 3. Envío por WhatsApp: UN SOLO boleto gráfico consolidado con el QR único de la orden
        if (order.customer_whatsapp) {
          const hostUrl = process.env.FRONTEND_URL || 'https://ticket.studio5film.com';
          const primaryImage = ticketImage?.publicUrl || `${hostUrl}/boleto/${order.order_num}`;
          sendWhatsAppTicketWebhook({
            numero_whatsapp_cliente: order.customer_whatsapp,
            nombre_cliente: order.customer_name,
            email_cliente: order.customer_email || '',
            nombre_evento: event.title,
            lugar_evento: event.venue,
            ticket_image_url: primaryImage,
            orden_numero: order.order_num,
            total: order.amount_total,
            localidad: desglose || order.localidad_breakdown?.nombre || 'General'
          }).catch(err => console.error('Error al enviar WhatsApp Webhook:', err));
        } else {
          captureMarketingContact({
            full_name: order.customer_name,
            email: order.customer_email || '',
            phone: '',
            source_action: 'ticket_purchase',
            segment_tag: event.title,
            metadata: { orden: order.order_num, total: order.amount_total }
          }).catch(() => {});
        }
      }
    }

    res.json({
      status: 'OK',
      message: `Orden actualizada a ${payment_status}.`,
      order: updatedOrder,
      tickets
    });

  } catch (err) {
    await client.query('ROLLBACK');
    client.release();
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al actualizar el estado de la orden',
      error: err.message
    });
  }
};

// Actualizar detalles de facturación/datos de comprador
exports.updateOrder = async (req, res) => {
  const { id } = req.params;
  const {
    customer_name,
    customer_email,
    customer_whatsapp,
    is_final_consumer,
    billing_id_number,
    billing_name,
    billing_address,
    billing_email
  } = req.body;

  try {
    const updateRes = await query(
      `UPDATE orders SET 
        customer_name = COALESCE($1, customer_name),
        customer_email = COALESCE($2, customer_email),
        customer_whatsapp = COALESCE($3, customer_whatsapp),
        is_final_consumer = COALESCE($4, is_final_consumer),
        billing_id_number = COALESCE($5, billing_id_number),
        billing_name = COALESCE($6, billing_name),
        billing_address = COALESCE($7, billing_address),
        billing_email = COALESCE($8, billing_email),
        updated_at = NOW()
       WHERE id = $9 RETURNING *`,
      [
        customer_name, customer_email, customer_whatsapp, 
        is_final_consumer, billing_id_number, billing_name, billing_address, billing_email,
        id
      ]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }

    res.json({
      status: 'OK',
      message: 'Orden actualizada correctamente.',
      order: updateRes.rows[0]
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al actualizar la orden',
      error: err.message
    });
  }
};

// Subir comprobante a una orden existente
exports.uploadReceipt = async (req, res) => {
  const { id } = req.params;
  const { comprobanteBase64 } = req.body;

  if (!comprobanteBase64) {
    return res.status(400).json({ status: 'ERROR', message: 'No se envió un comprobante válido.' });
  }

  try {
    const comprobanteUrl = saveReceiptFile(comprobanteBase64);
    if (!comprobanteUrl) {
      return res.status(500).json({ status: 'ERROR', message: 'Error al procesar el archivo del comprobante.' });
    }

    const updateRes = await query(
      "UPDATE orders SET comprobante_url = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
      [comprobanteUrl, id]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden no encontrada.' });
    }

    res.json({
      status: 'OK',
      message: 'Comprobante subido exitosamente.',
      order: updateRes.rows[0]
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al subir el comprobante',
      error: err.message
    });
  }
};

// Aprobación protegida de orden desde KAI tras verificación humana
exports.kaiApproveOrder = async (req, res) => {
  const expectedSecret = String(process.env.KAI_TICKET_SECRET || process.env.KAI_BROADCAST_KEY || '').trim();
  if (!expectedSecret) {
    return res.status(503).json({
      status: 'ERROR',
      message: 'KAI_TICKET_SECRET o KAI_BROADCAST_KEY no está configurado en el servidor.'
    });
  }
  const provided = String(req.headers['x-kai-secret'] || req.headers['x-kai-broadcast-key'] || '').trim();
  if (provided !== expectedSecret) {
    return res.status(401).json({ status: 'ERROR', message: 'No autorizado.' });
  }

  const { order_num, id, whatsapp, customer_name } = req.body || {};
  const cleanNum = order_num ? String(order_num).replace(/^#/, '').trim() : '';
  const cleanPhone = whatsapp ? String(whatsapp).replace(/\D/g, '') : '';
  const cleanName = customer_name ? String(customer_name).trim() : '';

  if (!id && !cleanNum && cleanPhone.length < 8 && !cleanName) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Se requiere id, order_num, whatsapp o customer_name para ubicar la orden.'
    });
  }

  try {
    let foundRes = { rows: [] };
    if (id) {
      foundRes = await query('SELECT * FROM orders WHERE id = $1 LIMIT 1', [id]);
    } else if (cleanNum) {
      foundRes = await query('SELECT * FROM orders WHERE UPPER(order_num) = UPPER($1) LIMIT 1', [cleanNum]);
    }
    if (foundRes.rows.length === 0 && cleanPhone.length >= 8) {
      foundRes = await query(
        `SELECT * FROM orders
         WHERE payment_status = 'Pendiente'
           AND RIGHT(REGEXP_REPLACE(COALESCE(customer_whatsapp, ''), '[^0-9]', '', 'g'), 9) = RIGHT($1, 9)
         ORDER BY created_at DESC LIMIT 1`,
        [cleanPhone]
      );
    }
    if (foundRes.rows.length === 0 && cleanName) {
      foundRes = await query(
        `SELECT * FROM orders
         WHERE payment_status = 'Pendiente'
           AND customer_name ILIKE $1
         ORDER BY created_at DESC LIMIT 1`,
        [`%${cleanName}%`]
      );
    }

    if (foundRes.rows.length === 0) {
      return res.status(404).json({ status: 'ERROR', message: 'Orden pendiente no encontrada.' });
    }

    const found = foundRes.rows[0];
    if (found.payment_status === 'Pagado') {
      const { regenerate_only, force_resend } = req.body || {};
      if (!regenerate_only && !force_resend) {
        return res.json({
          status: 'OK',
          alreadyPaid: true,
          message: `La orden ${found.order_num} ya estaba aprobada y pagada.`,
          order: found
        });
      }

      const ticketsRes = await query('SELECT * FROM tickets WHERE order_id = $1', [found.id]);
      const ticketImage = await dispatchPaidOrderTicket(found, ticketsRes.rows, {
        notify: Boolean(force_resend),
        captureEmailOnly: false
      });

      return res.json({
        status: 'OK',
        alreadyPaid: true,
        regenerated: Boolean(ticketImage),
        resent: Boolean(force_resend),
        publicUrl: ticketImage?.publicUrl || null,
        message: force_resend
          ? `Boleto ${found.order_num} regenerado y reenviado.`
          : `Boleto ${found.order_num} regenerado correctamente.`,
        order: found
      });
    }

    req.params = { ...(req.params || {}), id: found.id };
    req.body = { ...(req.body || {}), payment_status: 'Pagado' };
    return exports.updateOrderStatus(req, res);
  } catch (err) {
    return res.status(500).json({
      status: 'ERROR',
      message: 'Error al aprobar la orden desde KAI',
      error: err.message
    });
  }
};
