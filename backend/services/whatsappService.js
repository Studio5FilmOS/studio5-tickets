const https = require('https');
const http = require('http');

function postJsonWebhook(webhookUrl, payloadObj, userAgent = 'Studio5-Tickets-Webhook', timeoutMs = 10000) {
  return new Promise((resolve) => {
    try {
      const urlObj = new URL(webhookUrl);
      const isHttps = urlObj.protocol === 'https:';
      const client = isHttps ? https : http;
      const body = JSON.stringify(payloadObj);

      const req = client.request({
        hostname: urlObj.hostname,
        port: urlObj.port || (isHttps ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': userAgent
        },
        timeout: timeoutMs
      }, (res) => {
        let respData = '';
        res.on('data', chunk => { respData += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(respData); } catch (_) {}
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ success: true, status: res.statusCode, data: parsed, raw: respData });
          } else {
            resolve({ success: false, status: res.statusCode, data: parsed, raw: respData });
          }
        });
      });

      req.on('error', (err) => resolve({ success: false, error: err.message }));
      req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'timeout' }); });
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ success: false, error: err.message });
    }
  });
}

/**
 * Despacha un webhook hacia n8n para la entrega del ticket por WhatsApp
 */
exports.sendWhatsAppTicketWebhook = async (payload) => {
  const webhookUrl = process.env.N8N_WHATSAPP_WEBHOOK_URL || 'https://studio5-n8n.twoxnx.easypanel.host/webhook/ticket-dispatch';
  const ticketImg = payload.ticket_image_url || payload.url_del_ticket_pdf_o_qr;
  const locText = payload.localidad || 'General';
  const res = await postJsonWebhook(webhookUrl, {
    numero_whatsapp_cliente: payload.numero_whatsapp_cliente,
    nombre_cliente: payload.nombre_cliente,
    email_cliente: payload.email_cliente || '',
    nombre_evento: payload.nombre_evento,
    lugar_evento: payload.lugar_evento || 'La Bota',
    ticket_image_url: ticketImg,
    orden_numero: payload.orden_numero,
    total: payload.total,
    localidad: locText,
    meta_direct: true,
    meta_template_name: process.env.META_TICKET_TEMPLATE_NAME || 'studio5_boleto_qr',
    meta_template_language: 'es',
    meta_header_image_url: ticketImg,
    meta_body_params: [
      payload.nombre_cliente || 'Espectador',
      payload.nombre_evento || 'Evento Studio 5',
      locText,
      payload.orden_numero || ''
    ],
    timestamp: new Date().toISOString()
  }, 'Studio5-Tickets-V2-Webhook', 10000);

  if (res.success) {
    console.log(`✅ [WhatsApp Webhook] Boleto enviado a n8n para ${payload.numero_whatsapp_cliente}`);
  } else {
    console.warn(`⚠️ [WhatsApp Webhook] Falló envío para ${payload.numero_whatsapp_cliente}:`, res.error || res.status);
  }
  return res;
};

/**
 * Envía código OTP de 6 dígitos vía WhatsApp usando el Gateway central KAI (plantilla oficial Meta AUTHENTICATION)
 */
exports.sendWhatsAppOtpWebhook = async ({ phone, code, name, email }) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits || digits.length < 9 || !code) {
    return { success: false, skipped: true };
  }
  const otpUrl = process.env.N8N_WHATSAPP_OTP_WEBHOOK_URL || 'https://studio5-n8n.twoxnx.easypanel.host/webhook/send-otp-whatsapp';
  const res = await postJsonWebhook(otpUrl, {
    phone: digits,
    code: String(code),
    platform: 'studio5-tickets',
    name: name || 'Cliente',
    email: email || '',
    segment_tag: 'Registro Studio 5 Tickets'
  }, 'Studio5-Tickets-OTP', 10000);

  return {
    success: Boolean(res.success && (res.data?.whatsappSent || res.data?.ok)),
    data: res.data || null,
    error: res.error || null
  };
};

/**
 * Sincroniza un contacto/lead/comprador de Studio 5 Tickets con la base centralizada de Marketing
 */
exports.captureMarketingContact = async ({ platform, full_name, email, phone, source_action, provider, segment_tag, tags, metadata }) => {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!cleanEmail && cleanPhone.length < 8) {
    return { success: false, skipped: true };
  }
  const captureUrl = process.env.N8N_CAPTURE_CONTACT_URL || 'https://studio5-n8n.twoxnx.easypanel.host/webhook/capture-contact';
  return postJsonWebhook(captureUrl, {
    platform: platform || 'studio5-tickets',
    full_name: full_name || '',
    email: cleanEmail,
    phone: cleanPhone,
    source_action: source_action || 'tickets_sync',
    provider: provider || '',
    segment_tag: segment_tag || 'Studio 5 Tickets',
    tags: Array.isArray(tags) && tags.length ? tags : ['teatro', 'eventos', 'espectaculos', 'boletos'],
    metadata: metadata || {}
  }, 'Studio5-Tickets-CRM', 5000);
};

/**
 * Sincroniza todos los usuarios y compradores históricos de Studio 5 Tickets hacia el CRM central de KAI
 */
exports.syncHistoricalContactsToCrm = async () => {
  const { query } = require('../config/db');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let synced = 0;

  try {
    const usersRes = await query(
      `SELECT name, email, phone, role
       FROM users
       WHERE (email IS NOT NULL AND email <> '') OR (phone IS NOT NULL AND phone <> '')`
    );
    for (const u of usersRes.rows) {
      await exports.captureMarketingContact({
        full_name: u.name,
        email: u.email,
        phone: u.phone,
        source_action: 'backfill_tickets_user',
        segment_tag: u.role || 'buyer',
        tags: ['teatro', 'eventos', 'espectaculos', 'boletos']
      });
      synced++;
      await sleep(60);
    }

    const ordersRes = await query(
      `SELECT o.customer_name, o.customer_email, o.customer_whatsapp, o.order_num, o.amount_total,
              e.title AS event_title
       FROM orders o
       LEFT JOIN events e ON e.id = o.event_id
       WHERE o.payment_status <> 'Anulado'
         AND ((o.customer_email IS NOT NULL AND o.customer_email <> '') OR (o.customer_whatsapp IS NOT NULL AND o.customer_whatsapp <> ''))`
    );
    for (const o of ordersRes.rows) {
      await exports.captureMarketingContact({
        full_name: o.customer_name,
        email: o.customer_email,
        phone: o.customer_whatsapp,
        source_action: 'backfill_tickets_order',
        segment_tag: o.event_title || 'Comprador Boletos',
        tags: ['teatro', 'eventos', 'espectaculos', 'boletos'],
        metadata: { orden: o.order_num, total: o.amount_total }
      });
      synced++;
      await sleep(60);
    }

    console.log(`✅ [CRM Sync] Sincronizados ${synced} registros históricos de Tickets hacia KAI CRM.`);
  } catch (err) {
    console.warn('⚠️ [CRM Sync] Aviso durante sincronización histórica:', err.message);
  }
  return synced;
};
