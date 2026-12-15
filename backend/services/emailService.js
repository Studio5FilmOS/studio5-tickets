const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

// Configurar transportador de correo
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.hostinger.com',
  port: parseInt(process.env.SMTP_PORT || '465'),
  secure: process.env.SMTP_SECURE === 'true' || process.env.SMTP_PORT === '465' || !process.env.SMTP_PORT,
  auth: {
    user: process.env.SMTP_USER || 'ventas@studio5film.com',
    pass: process.env.SMTP_PASS || '@Ventas2026'
  }
});

// Función para enviar e-ticket por correo (con imagen real adjunta y embebida)
exports.sendTicketEmail = async ({
  email,
  customerName,
  orderNum,
  eventTitle,
  eventVenue,
  scheduleTime,
  ticketCount,
  ticketDesglose,
  tickets = [],
  ticketImages = []
}) => {
  if (!email || !email.includes('@')) {
    console.log('Correo omitido o inválido:', email);
    return false;
  }

  const fromName = process.env.SMTP_FROM_NAME || 'Studio 5 Film & Art';

  const formattedDate = new Date(scheduleTime).toLocaleString('es-EC', {
    timeZone: 'America/Guayaquil',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

  // Preparar adjuntos y CID para visualización inline directa
  const attachments = [];
  (ticketImages || []).forEach((t, idx) => {
    if (t.filePath && fs.existsSync(t.filePath)) {
      attachments.push({
        filename: `Boleto_${t.ticket_code || (idx + 1)}.jpg`,
        path: t.filePath,
        cid: `ticket_image_${idx}`
      });
    }
  });

  // Bloque visual de boletos
  let ticketsVisualHtml = '';
  if (ticketImages && ticketImages.length > 0) {
    ticketsVisualHtml = ticketImages.map((t, idx) => `
      <div style="margin: 20px auto 35px auto; max-width: 340px; text-align: center; background: #000; padding: 16px; border-radius: 14px; border: 1px solid #333;">
        <img src="cid:ticket_image_${idx}" alt="Boleto ${t.ticket_code}" style="width: 100%; max-width: 320px; height: auto; border-radius: 8px; box-shadow: 0 8px 30px rgba(0,0,0,0.8); display: block; margin: 0 auto;" />
        <div style="margin-top: 12px; color: #F1A51C; font-weight: 800; font-size: 14px; letter-spacing: 1px; font-family: sans-serif;">
          BOLETO: ${t.ticket_code}
        </div>
      </div>
    `).join('');
  } else {
    const orderQrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(orderNum)}&color=000000&bgcolor=ffffff`;
    ticketsVisualHtml = `
      <div style="background-color: #1a1a1a; padding: 20px; border-radius: 16px; max-width: 400px; margin: 15px auto; border: 1px solid #333; color: white; font-family: sans-serif;">
        <h4 style="color: #F1A51C; margin: 0 0 10px 0; text-transform: uppercase; letter-spacing: 1px;">ACCESO AL EVENTO</h4>
        <div style="font-size: 16px; font-weight: bold; margin-bottom: 5px;">Orden #${orderNum}</div>
        <img src="${orderQrUrl}" style="width: 180px; height: 180px; margin: 10px 0; border: 8px solid white; border-radius: 8px;" alt="QR Code">
        <div style="color: #F1A51C; font-weight: bold; font-size: 16px; letter-spacing: 1px; margin-bottom: 10px;">${ticketCount} Entrada(s)</div>
      </div>
    `;
  }

  const htmlBody = `
    <div style="background-color: #050505; padding: 40px 20px; text-align: center; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: white;">
      <h2 style="color: #F1A51C; margin-bottom: 5px; font-size: 24px;">¡Aquí tienes tus entradas, ${customerName}!</h2>
      <p style="color: #ccc; margin-top: 0; margin-bottom: 25px; font-size: 15px;">Gracias por tu compra en Studio 5. Tu orden confirmada es la <b>#${orderNum}</b></p>
      
      <div style="background-color: #111; padding: 20px; border-radius: 16px; max-width: 450px; margin: 0 auto 30px auto; border: 1px solid #222; text-align: left;">
        <h3 style="color: #fff; margin-top: 0; border-bottom: 1px solid #333; padding-bottom: 10px; text-transform: uppercase; font-size: 18px;">${eventTitle}</h3>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">📅 <b>Función:</b> ${formattedDate}</p>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">📍 <b>Lugar:</b> ${eventVenue}</p>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">🎟️ <b>Cantidad:</b> ${ticketCount} (${ticketDesglose})</p>
      </div>

      <h3 style="color: #F1A51C; margin-bottom: 6px; font-size: 20px; text-transform: uppercase; letter-spacing: 1px;">Tus Boletos de Acceso</h3>
      <p style="color: #aaa; font-size: 14px; margin-bottom: 25px; max-width: 450px; margin-left: auto; margin-right: auto; line-height: 1.5;">
        Presenta estos boletos con su código QR directamente en puerta desde tu celular. También los hemos adjuntado en este correo en formato JPG para que los guardes en tu galería.
      </p>
      
      ${ticketsVisualHtml}

      <div style="margin-top: 40px; color: #666; font-size: 12px; border-top: 1px solid #222; padding-top: 20px;">
        Este es un correo automático de entrega de entradas.<br>
        &copy; 2026 ${fromName} · Todos los derechos reservados.
      </div>
    </div>
  `;

  try {
    const smtpUser = process.env.SMTP_USER || 'ventas@studio5film.com';
    const smtpPass = process.env.SMTP_PASS || '@Ventas2026';

    if (!smtpUser || !smtpPass) {
      console.log('----- EMAIL SIMULATION -----');
      console.log('To:', email);
      console.log('Subject:', `Tus entradas para ${eventTitle}`);
      console.log('Attachments count:', attachments.length);
      console.log('----------------------------');
      return true;
    }

    await transporter.sendMail({
      from: `"${fromName}" <${smtpUser}>`,
      to: email,
      subject: `🎟️ Tus entradas para ${eventTitle} (Orden #${orderNum})`,
      html: htmlBody,
      attachments
    });

    console.log(`✅ Correo con boletos JPG adjuntos enviado con éxito a ${email}`);
    return true;
  } catch (err) {
    console.error('❌ Error al enviar el correo electrónico de los tickets:', err);
    return false;
  }
};

// Función para enviar correo de orden pendiente por transferencia bancaria
exports.sendPendingTransferEmail = async ({ email, customerName, orderNum, eventTitle, eventVenue, scheduleTime, ticketCount, ticketDesglose, amountTotal }) => {
  if (!email || !email.includes('@')) {
    console.log('Correo omitido o inválido:', email);
    return false;
  }

  const { query } = require('../config/db');
  let bankAccounts = [];
  try {
    const result = await query('SELECT * FROM bank_accounts WHERE is_active = true ORDER BY bank_name ASC');
    bankAccounts = result.rows;
  } catch (err) {
    console.error('Error fetching bank accounts for email:', err);
  }

  let bankAccountsHtml = '';
  if (bankAccounts.length > 0) {
    bankAccountsHtml = `
      <div style="background-color: #111; padding: 20px; border-radius: 16px; max-width: 450px; margin: 20px auto; border: 1px solid #222; text-align: left;">
        <h4 style="color: #F1A51C; margin: 0 0 15px 0; text-transform: uppercase; letter-spacing: 1px; border-bottom: 1px solid #333; padding-bottom: 5px; font-family: sans-serif;">Datos de Transferencia Bancaria</h4>
    `;
    for (let acc of bankAccounts) {
      bankAccountsHtml += `
        <div style="margin-bottom: 15px; font-size: 14px; color: #ccc; font-family: sans-serif; border-bottom: 1px solid rgba(255,255,255,0.05); padding-bottom: 10px;">
          <p style="margin: 3px 0;">🏦 <b>Banco:</b> ${acc.bank_name}</p>
          <p style="margin: 3px 0;">📂 <b>Tipo:</b> ${acc.account_type}</p>
          <p style="margin: 3px 0;">🔢 <b>Número de Cuenta:</b> ${acc.account_number}</p>
          <p style="margin: 3px 0;">👤 <b>Beneficiario:</b> ${acc.owner_name}</p>
          <p style="margin: 3px 0;">🆔 <b>Cédula/RUC:</b> ${acc.owner_id}</p>
          ${acc.owner_email ? `<p style="margin: 3px 0;">📧 <b>Correo:</b> ${acc.owner_email}</p>` : ''}
        </div>
      `;
    }
    bankAccountsHtml += `</div>`;
  }

  const fromName = process.env.SMTP_FROM_NAME || 'Studio 5 Film & Art';

  const formattedDate = new Date(scheduleTime).toLocaleString('es-EC', {
    timeZone: 'America/Guayaquil',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

  const htmlBody = `
    <div style="background-color: #050505; padding: 40px 20px; text-align: center; font-family: sans-serif; color: white;">
      <h2 style="color: #F1A51C; margin-bottom: 5px;">¡Reserva registrada con éxito, ${customerName}!</h2>
      <p style="color: #ccc; margin-top: 0; margin-bottom: 25px;">Tu orden <b>#${orderNum}</b> ha sido recibida y está <b>pendiente de comprobación de pago</b>.</p>
      
      <div style="background-color: #111; padding: 20px; border-radius: 16px; max-width: 450px; margin: 0 auto 30px auto; border: 1px solid #222; text-align: left;">
        <h3 style="color: #fff; margin-top: 0; border-bottom: 1px solid #333; padding-bottom: 10px; text-transform: uppercase;">${eventTitle}</h3>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">📅 <b>Función:</b> ${formattedDate}</p>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">📍 <b>Lugar:</b> ${eventVenue}</p>
        <p style="color: #aaa; font-size: 15px; margin: 10px 0;">🎟️ <b>Cantidad:</b> ${ticketCount} (${ticketDesglose})</p>
        <p style="color: #F1A51C; font-size: 16px; margin: 15px 0 0 0; font-weight: bold; border-top: 1px solid #222; padding-top: 10px;">💰 Total a Pagar: $${parseFloat(amountTotal || 0).toFixed(2)}</p>
      </div>

      <div style="max-width: 450px; margin: 0 auto; text-align: left; font-size: 14px; line-height: 1.6; color: #ccc; font-family: sans-serif;">
        <p>⚠️ <b>Nota Importante:</b> Tu e-ticket premium con los códigos de acceso QR se generará y enviará a tu correo una vez que nuestro departamento de administración valide la transferencia bancaria.</p>
      </div>

      ${bankAccountsHtml}

      <div style="margin-top: 40px; color: #555; font-size: 12px; border-top: 1px solid #222; padding-top: 20px;">
        Este es un correo automático. Por favor no respondas a este mensaje.<br>
        &copy; 2026 ${fromName}
      </div>
    </div>
  `;

  try {
    const smtpUser = process.env.SMTP_USER || 'ventas@studio5film.com';
    const smtpPass = process.env.SMTP_PASS || '@Ventas2026';

    if (!smtpUser || !smtpPass) {
      console.log('----- EMAIL SIMULATION (PENDING) -----');
      console.log('To:', email);
      console.log('Subject:', `Reserva pendiente de confirmación para ${eventTitle}`);
      console.log('Content size:', htmlBody.length, 'bytes');
      console.log('--------------------------------------');
      return true;
    }

    await transporter.sendMail({
      from: `"${fromName}" <${smtpUser}>`,
      to: email,
      subject: `Tu reserva para ${eventTitle} (Orden #${orderNum} - Pendiente de Pago)`,
      html: htmlBody
    });

    console.log(`Correo de reserva pendiente enviado con éxito a ${email}`);
    return true;
  } catch (err) {
    console.error('Error al enviar el correo electrónico de reserva pendiente:', err);
    return false;
  }
};

// Función para enviar código de verificación OTP de 6 dígitos
exports.sendVerificationOtpEmail = async ({ email, name, code }) => {
  if (!email || !email.includes('@')) {
    console.log('Correo omitido o inválido:', email);
    return false;
  }

  const fromName = process.env.SMTP_FROM_NAME || 'Studio 5 Tickets';

  const htmlBody = `
    <div style="background-color: #0c0d14; padding: 40px 20px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #ffffff; text-align: center;">
      <div style="max-width: 460px; margin: 0 auto; background: #161822; border: 1px solid rgba(222,184,65,0.25); border-radius: 20px; padding: 36px 28px; box-shadow: 0 10px 40px rgba(0,0,0,0.6);">
        <div style="display: inline-block; width: 52px; height: 52px; line-height: 52px; border-radius: 50%; background: rgba(222,184,65,0.15); border: 1px solid #DEB841; font-size: 24px; margin-bottom: 16px;">
          🔐
        </div>
        <h2 style="color: #ffffff; font-size: 22px; font-weight: 800; margin: 0 0 10px 0; letter-spacing: -0.5px;">Verifica tu Cuenta</h2>
        <p style="color: #9ca3af; font-size: 14px; line-height: 1.5; margin: 0 0 24px 0;">
          Hola <strong style="color: #ffffff;">${name || 'Usuario'}</strong>, utiliza el siguiente código de seguridad de 6 dígitos para confirmar tu correo y activar tu cuenta:
        </p>

        <div style="background: linear-gradient(135deg, rgba(222,184,65,0.12), rgba(176,141,43,0.08)); border: 2px dashed #DEB841; border-radius: 14px; padding: 18px 24px; margin: 20px 0;">
          <span style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 900; letter-spacing: 10px; color: #DEB841; display: inline-block; text-shadow: 0 0 15px rgba(222,184,65,0.4);">
            ${code}
          </span>
        </div>

        <p style="color: #6b7280; font-size: 12px; margin: 16px 0 0 0;">
          ⏱️ Este código expira en <b>15 minutos</b>. Si no creaste esta cuenta, puedes ignorar este mensaje con total seguridad.
        </p>
      </div>

      <div style="margin-top: 30px; color: #4b5563; font-size: 11px; text-align: center;">
        &copy; 2026 ${fromName} · Seguridad y Autenticación Unificada
      </div>
    </div>
  `;

  try {
    const smtpUser = process.env.SMTP_USER || 'ventas@studio5film.com';
    const smtpPass = process.env.SMTP_PASS || '@Ventas2026';

    if (!smtpUser || !smtpPass) {
      console.log('----- EMAIL SIMULATION (OTP CODE) -----');
      console.log('To:', email);
      console.log('OTP Code:', code);
      console.log('---------------------------------------');
      return true;
    }

    await transporter.sendMail({
      from: `"${fromName}" <${smtpUser}>`,
      to: email,
      subject: `${code} es tu código de verificación - ${fromName}`,
      html: htmlBody
    });

    console.log(`✅ [Email Service] Código OTP enviado con éxito a ${email}`);
    return true;
  } catch (err) {
    console.error('❌ [Email Service] Error al enviar código OTP:', err.message);
    return false;
  }
};

// Función para enviar correos de difusión segmentada desde KAI
exports.sendMarketingBroadcastEmail = async ({ email, name, subject, message, campaignName, mediaUrl, linkUrl }) => {
  if (!email || !email.includes('@')) return false;
  const fromName = process.env.SMTP_FROM_NAME || 'Studio 5 Film & Art';
  const smtpUser = process.env.SMTP_USER || 'ventas@studio5film.com';
  const firstName = String(name || 'Amigo(a)').trim().split(' ')[0] || 'Amigo(a)';
  const safeMsg = String(message || '').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>');
  const cleanMediaUrl = /^https?:\/\//i.test(String(mediaUrl || '').trim()) ? String(mediaUrl).trim() : '';
  const cleanLinkUrl = /^https?:\/\//i.test(String(linkUrl || '').trim()) ? String(linkUrl).trim() : 'https://ticket.studio5film.com';

  const htmlBody = `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #0a0c10; color: #f3f4f6; padding: 28px; border-radius: 14px; border: 1px solid #d4af37;">
      <div style="text-align: center; border-bottom: 1px solid #262936; padding-bottom: 16px; margin-bottom: 20px;">
        <h2 style="color: #DEB841; margin: 0; font-size: 20px; letter-spacing: 1px;">STUDIO 5 FILM &amp; ART</h2>
        <p style="color: #9ca3af; font-size: 12px; margin: 6px 0 0 0;">${campaignName || 'Novedades y Cartelera'}</p>
      </div>
      ${cleanMediaUrl ? `<div style="margin-bottom: 18px; text-align: center;"><a href="${cleanLinkUrl}" target="_blank" style="text-decoration: none;"><img src="${cleanMediaUrl}" alt="${campaignName || 'Studio 5'}" style="width: 100%; max-width: 540px; height: auto; border-radius: 12px; border: 1px solid #262936; display: block; margin: 0 auto;" /></a></div>` : ''}
      <p style="font-size: 15px; line-height: 1.6;">Hola <b>${firstName}</b>,</p>
      <div style="background: #141821; border: 1px solid #262936; border-radius: 10px; padding: 18px; margin: 16px 0; font-size: 15px; line-height: 1.65; color: #e5e7eb;">
        ${safeMsg}
      </div>
      <div style="text-align: center; margin: 22px 0 10px 0;">
        <a href="${cleanLinkUrl}" target="_blank" style="display: inline-block; background: linear-gradient(90deg, #f59e0b, #d4af37); color: #000000; font-weight: 800; font-size: 13px; text-decoration: none; padding: 12px 24px; border-radius: 999px; letter-spacing: 0.5px;">VER MÁS / RESERVAR AQUÍ</a>
      </div>
      <p style="font-size: 12px; color: #9ca3af; margin-top: 14px; text-align: center;">
        Cartelera y novedades en <a href="${cleanLinkUrl}" style="color: #DEB841;">${cleanLinkUrl.replace(/^https?:\/\//i, '')}</a>
      </p>
      <div style="margin-top: 24px; color: #6b7280; font-size: 11px; text-align: center;">
        &copy; 2026 ${fromName}
      </div>
    </div>
  `;

  try {
    await transporter.sendMail({
      from: `"${fromName}" <${smtpUser}>`,
      to: email.trim(),
      subject: subject || campaignName || `Novedades de ${fromName}`,
      html: htmlBody
    });
    return true;
  } catch (err) {
    console.error('❌ [Broadcast Email Error]', email, err.message);
    return false;
  }
};
