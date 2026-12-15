const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const QRCode = require('qrcode');
const opentype = require('opentype.js');

// Carga segura y tolerante a fallos de sharp (para evitar caídas si el runtime de Node difiere)
let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('⚠️ [ticketImageService] Sharp no está disponible en este entorno Node:', err.message);
}

// Cargamos fuentes TTF estáticas con opentype.js para convertir cada texto en rutas SVG (<path>),
// eliminando por completo la dependencia de Fontconfig/librsvg en Linux/Docker (adiós "▯▯▯").
const FONTS_DIR = path.join(__dirname, '..', 'assets', 'fonts');

function loadTtfFont(fileName) {
  try {
    const fontPath = path.join(FONTS_DIR, fileName);
    if (!fs.existsSync(fontPath)) return null;
    const buf = fs.readFileSync(fontPath);
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return opentype.parse(arrayBuffer);
  } catch (err) {
    console.warn(`⚠️ [ticketImageService] No se pudo cargar ${fileName}:`, err.message);
    return null;
  }
}

const FONTS = {
  medium: loadTtfFont('Inter-Medium.ttf'),
  bold: loadTtfFont('Inter-Bold.ttf'),
  extrabold: loadTtfFont('Inter-ExtraBold.ttf')
};

function getFontByWeight(weight = 'bold') {
  return FONTS[weight] || FONTS.bold || FONTS.extrabold || FONTS.medium || null;
}

function sanitizeTextForFont(text, font) {
  const raw = String(text || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!font) return raw;
  return Array.from(raw)
    .filter((ch) => ch === ' ' || font.charToGlyph(ch).index !== 0)
    .join('')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function measureFitText(text, weight, baseSize, letterSpacing = 0, maxWidth = 0) {
  const font = getFontByWeight(weight);
  const clean = sanitizeTextForFont(text, font);
  if (!font || !clean) {
    return { font, clean, effectiveSize: baseSize, trackingEm: 0, width: clean.length * baseSize * 0.55 };
  }
  let effectiveSize = baseSize;
  const minSize = Math.max(10, Math.round(baseSize * 0.52));
  const measure = (sz) => font.getAdvanceWidth(clean, sz, { kerning: true, letterSpacing: letterSpacing / sz });
  let width = measure(effectiveSize);
  while (maxWidth > 0 && width > maxWidth && effectiveSize > minSize) {
    effectiveSize = Math.max(minSize, Number((effectiveSize - 0.5).toFixed(1)));
    width = measure(effectiveSize);
  }
  return { font, clean, effectiveSize, trackingEm: letterSpacing / effectiveSize, width };
}

function renderSvgTextPath({ text, weight = 'bold', fontSize = 18, x = 0, y = 0, fill = '#111111', align = 'left', letterSpacing = 0, maxWidth = 0 }) {
  const { font, clean, effectiveSize, trackingEm, width } = measureFitText(text, weight, fontSize, letterSpacing, maxWidth);
  if (!clean) return '';

  if (font) {
    let startX = x;
    if (align === 'center') startX = x - width / 2;
    else if (align === 'right') startX = x - width;
    const svgPath = font.getPath(clean, startX, y, effectiveSize, { kerning: true, letterSpacing: trackingEm });
    const d = svgPath.toPathData(2);
    return `<path d="${d}" fill="${fill}" />`;
  }

  const anchor = align === 'center' ? 'middle' : (align === 'right' ? 'end' : 'start');
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${fill}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${effectiveSize}" font-weight="700">${escapeXml(clean)}</text>`;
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
  ticket_count,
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
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'America/Guayaquil'
        });
      } else {
        dateFormatted = String(schedule_time || '');
      }
    } catch (_) {
      dateFormatted = String(schedule_time || '');
    }

    // 4. Formatear etiqueta con cantidad y número de ingresos (el desglose detallado vive en la app)
    let resolvedQty = parseInt(ticket_count || 0, 10) || 0;
    const rawDesglose = String(ticket_desglose || '').trim();
    const seatsMatch = rawDesglose.match(/\[(?:Asientos?|Butacas?):\s*([^\]]+)\]/i);
    const extractedSeats = seat_label || (seatsMatch ? seatsMatch[1].trim() : '');
    if (resolvedQty <= 0 && rawDesglose) {
      const cleaned = rawDesglose.replace(/\[[^\]]*\]/g, '').trim();
      const xMatch = cleaned.match(/^(\d+)\s*x\b/i) || cleaned.match(/^(\d+)\s+Entradas?\b/i);
      if (xMatch) {
        resolvedQty = parseInt(xMatch[1], 10) || 0;
      } else {
        const parts = cleaned.match(/\b(\d+)\s*(?:Ad|Ni|3ra|Gen|Adult|Niñ)/gi) || [];
        resolvedQty = parts.reduce((acc, p) => acc + (parseInt(p, 10) || 0), 0);
      }
    }
    if (resolvedQty <= 0) resolvedQty = 1;
    const ingresosLabel = resolvedQty === 1 ? '1 Ingreso' : `${resolvedQty} Ingresos`;
    const baseBadge = `Cantidad: ${resolvedQty} (${ingresosLabel})`;
    const badgeText = extractedSeats ? `${baseBadge} · Asientos: ${extractedSeats}` : baseBadge;

    const badgeMetrics = measureFitText(badgeText, 'extrabold', 17, 0, 540);
    const badgeWidth = Math.min(590, Math.max(240, Math.ceil(badgeMetrics.width) + 46));
    const badgeX = Math.round((640 - badgeWidth) / 2);

    // 5. SVG 640x920 (todo el texto convertido a trazos vectoriales <path> para compatibilidad universal)
    const svg = `
    <svg width="640" height="920" viewBox="0 0 640 920" xmlns="http://www.w3.org/2000/svg">
      <defs>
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
      <rect x="20" y="270" width="600" height="74" rx="12" fill="rgba(0,0,0,0.74)" />
      ${renderSvgTextPath({ text: safeTitle, weight: 'bold', fontSize: 24, x: 36, y: 306, fill: '#ffffff', align: 'left', maxWidth: 568 })}
      <path d="M43 317c-3.3 0-6 2.6-6 5.9 0 4.4 6 10.6 6 10.6s6-6.2 6-10.6c0-3.3-2.7-5.9-6-5.9zm0 8a2.1 2.1 0 1 1 0-4.2 2.1 2.1 0 0 1 0 4.2z" fill="#f59e0b" />
      ${renderSvgTextPath({ text: safeVenue, weight: 'medium', fontSize: 16, x: 56, y: 331, fill: '#e5e7eb', align: 'left', maxWidth: 548 })}

      <!-- Badge Cortesía si aplica -->
      ${operation_type === 'Cortesia' ? `
        <rect x="20" y="20" width="130" height="34" rx="8" fill="#e50914" />
        ${renderSvgTextPath({ text: 'CORTESÍA', weight: 'extrabold', fontSize: 16, x: 85, y: 43, fill: '#ffffff', align: 'center', letterSpacing: 1, maxWidth: 114 })}
      ` : ''}

      <!-- Línea perforada con muescas circulares -->
      <circle cx="0" cy="370" r="16" fill="#111111" />
      <circle cx="640" cy="370" r="16" fill="#111111" />
      <line x1="22" y1="370" x2="618" y2="370" stroke="#dddddd" stroke-width="4" stroke-dasharray="10,10" />

      <!-- Sección Espectador -->
      ${renderSvgTextPath({ text: 'ESPECTADOR', weight: 'bold', fontSize: 16, x: 320, y: 418, fill: '#888888', align: 'center', letterSpacing: 2 })}
      ${renderSvgTextPath({ text: safeName.toUpperCase(), weight: 'extrabold', fontSize: 26, x: 320, y: 458, fill: '#111111', align: 'center', maxWidth: 576 })}

      <!-- QR Code y Código de Orden -->
      <image href="${qrDataUrl}" x="200" y="485" width="240" height="240" />
      ${renderSvgTextPath({ text: safeCode, weight: 'bold', fontSize: 17, x: 320, y: 755, fill: '#555555', align: 'center', letterSpacing: 0.8, maxWidth: 580 })}

      <!-- Fecha y Hora -->
      ${renderSvgTextPath({ text: dateFormatted, weight: 'bold', fontSize: 16, x: 320, y: 805, fill: '#555555', align: 'center', maxWidth: 580 })}

      <!-- Píldora de Entradas / Butacas -->
      <rect x="${badgeX}" y="835" width="${badgeWidth}" height="44" rx="10" fill="#ffebeb" />
      ${renderSvgTextPath({ text: badgeText, weight: 'extrabold', fontSize: 17, x: 320, y: 863, fill: '#d32f2f', align: 'center', maxWidth: 540 })}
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

      const stamp = Date.now().toString(36);
      const versionedFileName = `ticket_${safeCode}_${stamp}.jpg`;
      const legacyFileName = `ticket_${safeCode}.jpg`;
      const versionedPath = path.join(ticketsDir, versionedFileName);
      const legacyPath = path.join(ticketsDir, legacyFileName);
      fs.writeFileSync(versionedPath, jpgBuffer);
      fs.writeFileSync(legacyPath, jpgBuffer);

      return {
        ticket_code: safeCode,
        filePath: versionedPath,
        publicUrl: `${frontendUrl}/tickets/${versionedFileName}`,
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
