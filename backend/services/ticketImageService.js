const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const QRCode = require('qrcode');

// Carga segura y tolerante a fallos de sharp (para evitar caídas si el runtime de Node difiere)
let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('⚠️ [ticketImageService] Sharp no está disponible en este entorno Node:', err.message);
}

// Fuente embebida en base64 para que Linux/Docker/EasyPanel renderice texto nítido sin cuadros "▯▯▯"
const FONT_PATH = path.join(__dirname, '..', 'assets', 'fonts', 'Inter.woff2');
let EMBEDDED_FONT_B64 = '';
try {
  if (fs.existsSync(FONT_PATH)) {
    EMBEDDED_FONT_B64 = fs.readFileSync(FONT_PATH).toString('base64');
  }
} catch (err) {
  console.warn('⚠️ [ticketImageService] No se pudo cargar Inter.woff2:', err.message);
}

function escapeXml(unsafe) {
  if (!unsafe) return '';
  return String(unsafe).replace(/[<>&'"]/g, c => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '"': return '&quot;';
      case "'": return '&apos;';
      default: return c;
    }
  });
}

async function fetchRemoteBuffer(url) {
  return new Promise((resolve) => {
    try {
      const client = url.startsWith('https') ? https : http;
      client.get(url, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return resolve(null);
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }).on('error', () => resolve(null));
    } catch (_) {
      resolve(null);
    }
  });
}

async function getBannerBuffer(bannerUrl) {
  if (!bannerUrl) return null;

  try {
    if (bannerUrl.startsWith('/uploads/') || bannerUrl.startsWith('uploads/')) {
      const cleanPath = bannerUrl.replace(/^\//, '');
      const localPath = path.join(__dirname, '..', 'public', cleanPath);
      if (fs.existsSync(localPath)) {
        return fs.readFileSync(localPath);
      }
    }

    if (bannerUrl.startsWith('http://') || bannerUrl.startsWith('https://')) {
      return await fetchRemoteBuffer(bannerUrl);
    }

    const fallbackPath = path.join(__dirname, '..', 'public', bannerUrl);
    if (fs.existsSync(fallbackPath)) {
      return fs.readFileSync(fallbackPath);
    }
  } catch (err) {
    console.warn('⚠️ No se pudo cargar el banner del ticket:', err.message);
  }

  return null;
}

/**
 * Renderiza el boleto gráfico idéntico a BoletoView.jsx
 * Un solo QR para la orden completa con todas sus entradas/butacas
 */
async function generateTicketImage({
  ticket_code,
  customer_name,
  event_title,
  event_venue,
  schedule_time,
  ticket_type,
  ticket_desglose,
  seat_label,
  banner_url,
  operation_type
}) {
  const safeCode = ticket_code || ('ORD-' + Date.now().toString(36).toUpperCase());
  const safeName = (customer_name || 'Espectador').trim();
  const safeTitle = event_title || 'Evento Studio 5';
  const safeVenue = event_venue || 'Teatro';

  try {
    // 1. QR Code local (contiene el código de orden/ticket para validación completa en puerta)
    const qrDataUrl = await QRCode.toDataURL(safeCode, {
      width: 240,
      margin: 1,
      color: { dark: '#000000', light: '#ffffff' }
    });

    // 2. Banner (normalizado a JPEG 640x360 para soportar PNG/WebP/JPG)
    const bannerBuffer = await getBannerBuffer(banner_url);
    let bannerBase64 = '';
    if (bannerBuffer) {
      if (sharp) {
        try {
          const normBanner = await sharp(bannerBuffer)
            .resize(640, 360, { fit: 'cover', position: 'center' })
            .jpeg({ quality: 88 })
            .toBuffer();
          bannerBase64 = `data:image/jpeg;base64,${normBanner.toString('base64')}`;
        } catch (_) {
          bannerBase64 = `data:image/jpeg;base64,${bannerBuffer.toString('base64')}`;
        }
      } else {
        bannerBase64 = `data:image/jpeg;base64,${bannerBuffer.toString('base64')}`;
      }
    }

    // 3. Fecha Formateada (Ecuador)
    let dateFormatted = '';
    try {
      const d = new Date(schedule_time);
      if (!isNaN(d.getTime())) {
        dateFormatted = d.toLocaleDateString('es-EC', {
          weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
      } else {
        dateFormatted = String(schedule_time || '');
      }
    } catch (_) {
      dateFormatted = String(schedule_time || '');
    }

    // 4. Formatear etiqueta de entrada / desglose de butacas
    let badgeText = '';
    if (ticket_desglose) {
      badgeText = ticket_desglose;
    } else {
      const seatText = seat_label ? ` [Butaca: ${seat_label}]` : '';
      badgeText = `Entrada ${ticket_type || 'General'}${seatText}`;
    }

    const badgeWidth = Math.min(590, Math.max(260, badgeText.length * 12 + 36));
    const badgeX = Math.round((640 - badgeWidth) / 2);
    const fontFamily = EMBEDDED_FONT_B64 ? "'StudioTicketSans', sans-serif" : "DejaVu Sans, Arial, sans-serif";
    const fontStyleBlock = EMBEDDED_FONT_B64
      ? `<style>@font-face { font-family: 'StudioTicketSans'; src: url('data:font/woff2;base64,${EMBEDDED_FONT_B64}') format('woff2'); font-weight: 100 900; font-style: normal; }</style>`
      : '';

    // 5. SVG 640x920
    const svg = `
    <svg width="640" height="920" viewBox="0 0 640 920" xmlns="http://www.w3.org/2000/svg">
      <defs>
        ${fontStyleBlock}
        <clipPath id="banner-clip">
          <rect x="0" y="0" width="640" height="360" />
        </clipPath>
      </defs>

      <!-- Tarjeta blanca con borde -->
      <rect width="640" height="920" fill="#ffffff" stroke="#dddddd" stroke-width="2" />

      <!-- Banner Superior -->
      ${bannerBase64 
        ? `<image href="${bannerBase64}" x="0" y="0" width="640" height="360" preserveAspectRatio="xMidYMid slice" clip-path="url(#banner-clip)" />` 
        : `<rect x="0" y="0" width="640" height="360" fill="#181824" clip-path="url(#banner-clip)" />`
      }

      <!-- Píldora del Banner -->
      <rect x="20" y="270" width="600" height="74" rx="12" fill="rgba(0,0,0,0.72)" />
      <text x="36" y="306" fill="#ffffff" font-family="${fontFamily}" font-size="24" font-weight="700">${escapeXml(safeTitle)}</text>
      <path d="M43 317c-3.3 0-6 2.6-6 5.9 0 4.4 6 10.6 6 10.6s6-6.2 6-10.6c0-3.3-2.7-5.9-6-5.9zm0 8a2.1 2.1 0 1 1 0-4.2 2.1 2.1 0 0 1 0 4.2z" fill="#f59e0b" />
      <text x="55" y="331" fill="#e5e7eb" font-family="${fontFamily}" font-size="16" font-weight="500">${escapeXml(safeVenue)}</text>

      <!-- Badge Cortesía si aplica -->
      ${operation_type === 'Cortesia' ? `
        <rect x="20" y="20" width="130" height="34" rx="8" fill="#e50914" />
        <text x="85" y="43" text-anchor="middle" fill="#ffffff" font-family="${fontFamily}" font-size="16" font-weight="800" letter-spacing="1">CORTESÍA</text>
      ` : ''}

      <!-- Línea perforada con muescas circulares -->
      <circle cx="0" cy="370" r="16" fill="#111111" />
      <circle cx="640" cy="370" r="16" fill="#111111" />
      <line x1="22" y1="370" x2="618" y2="370" stroke="#dddddd" stroke-width="4" stroke-dasharray="10,10" />

      <!-- Sección Espectador -->
      <text x="320" y="420" text-anchor="middle" fill="#888888" font-family="${fontFamily}" font-size="18" font-weight="600" letter-spacing="2">ESPECTADOR</text>
      <text x="320" y="458" text-anchor="middle" fill="#111111" font-family="${fontFamily}" font-size="26" font-weight="800">${escapeXml(safeName).toUpperCase()}</text>

      <!-- QR Code y Código de Orden -->
      <image href="${qrDataUrl}" x="200" y="485" width="240" height="240" />
      <text x="320" y="755" text-anchor="middle" fill="#555555" font-family="${fontFamily}" font-size="17" font-weight="700" letter-spacing="1">${escapeXml(safeCode)}</text>

      <!-- Fecha y Hora -->
      <text x="320" y="805" text-anchor="middle" fill="#555555" font-family="${fontFamily}" font-size="16" font-weight="600">${escapeXml(dateFormatted)}</text>

      <!-- Píldora de Entradas / Butacas -->
      <rect x="${badgeX}" y="835" width="${badgeWidth}" height="44" rx="10" fill="#ffebeb" />
      <text x="320" y="863" text-anchor="middle" fill="#d32f2f" font-family="${fontFamily}" font-size="17" font-weight="800">${escapeXml(badgeText)}</text>
    </svg>
    `;

    const ticketsDir = path.join(__dirname, '..', 'public', 'tickets');
    if (!fs.existsSync(ticketsDir)) {
      fs.mkdirSync(ticketsDir, { recursive: true });
    }

    const frontendUrl = (process.env.FRONTEND_URL || 'https://ticket.studio5film.com').replace(/\/$/, '');

    // 6. Si sharp está disponible, generar JPG de alta resolución
    if (sharp) {
      const jpgBuffer = await sharp(Buffer.from(svg))
        .jpeg({ quality: 95 })
        .toBuffer();

      const fileName = `ticket_${safeCode}.jpg`;
      const filePath = path.join(ticketsDir, fileName);
      fs.writeFileSync(filePath, jpgBuffer);

      return {
        ticket_code: safeCode,
        filePath,
        publicUrl: `${frontendUrl}/tickets/${fileName}`,
        buffer: jpgBuffer
      };
    } else {
      // Fallback si sharp no está en el servidor: guardar el SVG vectorial directamente
      const fileName = `ticket_${safeCode}.svg`;
      const filePath = path.join(ticketsDir, fileName);
      fs.writeFileSync(filePath, svg);

      return {
        ticket_code: safeCode,
        filePath,
        publicUrl: `${frontendUrl}/tickets/${fileName}`,
        buffer: Buffer.from(svg)
      };
    }
  } catch (error) {
    console.error('⚠️ [ticketImageService] Error generando boleto visual:', error.message);
    return null;
  }
}

module.exports = {
  generateTicketImage
};
