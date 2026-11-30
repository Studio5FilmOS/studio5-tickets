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
  const res = await postJsonWebhook(webhookUrl, {
    numero_whatsapp_cliente: payload.numero_whatsapp_cliente,
    nombre_cliente: payload.nombre_cliente,
    email_cliente: payload.email_cliente || '',
    nombre_evento: payload.nombre_evento,
    lugar_evento: payload.lugar_evento || 'La Bota',
    ticket_image_url: payload.ticket_image_url || payload.url_del_ticket_pdf_o_qr,
    orden_numero: payload.orden_numero,
    total: payload.total,
    localidad: payload.localidad || 'General',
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
exports.captureMarketingContact = async ({ full_name, email, phone, source_action, provider, segment_tag, metadata }) => {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!cleanEmail && cleanPhone.length < 8) {
    return { success: false, skipped: true };
  }
  const captureUrl = process.env.N8N_CAPTURE_CONTACT_URL || 'https://studio5-n8n.twoxnx.easypanel.host/webhook/capture-contact';
  return postJsonWebhook(captureUrl, {
    platform: 'studio5-tickets',
    full_name: full_name || '',
    email: cleanEmail,
    phone: cleanPhone,
    source_action: source_action || 'tickets_sync',
    provider: provider || '',
    segment_tag: segment_tag || 'Studio 5 Tickets',
    metadata: metadata || {}
  }, 'Studio5-Tickets-CRM', 5000);
};
