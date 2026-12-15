require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { query } = require('./config/db');

const app = express();
const PORT = process.env.PORT || 5000;

// Auto-Migration para añadir columnas y tablas V2 de forma segura
const runMigrations = async () => {
  try {
    await query('ALTER TABLE events ADD COLUMN IF NOT EXISTS require_billing BOOLEAN NOT NULL DEFAULT FALSE;');
    await query('ALTER TABLE events ADD COLUMN IF NOT EXISTS is_archived BOOLEAN DEFAULT FALSE;');
    await query('ALTER TABLE events ADD COLUMN IF NOT EXISTS qr_scanning_enabled BOOLEAN NOT NULL DEFAULT TRUE;');
    await query('ALTER TABLE events ADD COLUMN IF NOT EXISTS theme_config JSONB DEFAULT \'{"primaryColor": "#DEB841", "secondaryColor": "#b08d2b", "logoUrl": "https://i.imgur.com/0z5756T.png", "tenantName": "Studio 5"}\'::jsonb;');
    console.log('Migration: Events columns updated (require_billing, is_archived, qr_scanning_enabled, theme_config)');
  } catch (err) {
    console.log('Migration events error/already exists:', err.message);
  }

  try {
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_tarjeta VARCHAR(255);');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS debt_balance NUMERIC(10, 2) NOT NULL DEFAULT 0.00;');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_verified BOOLEAN DEFAULT FALSE;');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_code VARCHAR(10);');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_code_expires_at TIMESTAMPTZ;');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS workgroup_organizer_id UUID REFERENCES users(id) ON DELETE SET NULL;');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS module_cartelera BOOLEAN DEFAULT TRUE;');
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS module_logistics BOOLEAN DEFAULT FALSE;');
    await query("UPDATE users SET is_verified = TRUE WHERE role = 'admin' OR is_verified IS NULL;");
    
  try {
    const reviewerEmail = 'meta_reviewer@studio5film.com';
    const reviewerHash = '$2a$10$bf8W38HU.k7VS5JlNW8tmelYJQpLgzoA7G2ni4nVNFHnihdwlLDyG';
    await query(`
      INSERT INTO users (name, email, phone, password_hash, role, is_verified, module_cartelera, module_logistics, token_tarjeta, debt_balance, created_at, updated_at)
      VALUES ('Meta App Reviewer (Auditoría Oficial)', $1, '+593990089200', $2, 'admin', TRUE, TRUE, TRUE, 'tok_guarantee_reviewer_verified', 0.00, NOW(), NOW())
      ON CONFLICT (email) DO UPDATE SET password_hash = $2, role = 'admin', is_verified = TRUE, module_cartelera = TRUE, module_logistics = TRUE, updated_at = NOW();
    `, [reviewerEmail, reviewerHash]);
    console.log('Migration: Meta reviewer account ready (meta_reviewer@studio5film.com)');
  } catch (err) {
    console.log('Migration reviewer account notice:', err.message);
  }

    console.log('Migration: Users columns updated (modules, token_tarjeta, debt_balance, is_verified...)');
  } catch (err) {
    console.log('Migration users error/already exists:', err.message);
  }

  try {
    await query('ALTER TABLE events ADD COLUMN IF NOT EXISTS organizer_id UUID REFERENCES users(id) ON DELETE SET NULL;');
    console.log('Migration: Added organizer_id to events');
  } catch (err) {
    console.log('Migration organizer_id error/already exists:', err.message);
  }

  try {
    await query(`CREATE TABLE IF NOT EXISTS localidades (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      event_id UUID REFERENCES events(id) ON DELETE CASCADE,
      nombre VARCHAR(255) NOT NULL,
      precio NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
      aforo_total INTEGER NOT NULL DEFAULT 0,
      aforo_disponible INTEGER NOT NULL DEFAULT 0,
      color VARCHAR(50) DEFAULT '#DEB841',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );`);
    await query('CREATE INDEX IF NOT EXISTS idx_localidades_event ON localidades(event_id);');
    console.log('Migration: localidades table ready');
  } catch (err) {
    console.error('Migration localidades error:', err.message);
  }

  try {
    await query('ALTER TABLE tickets ADD COLUMN IF NOT EXISTS localidad_id UUID REFERENCES localidades(id) ON DELETE SET NULL;');
    await query('CREATE INDEX IF NOT EXISTS idx_tickets_localidad ON tickets(localidad_id);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS ticket_count_senior INTEGER NOT NULL DEFAULT 0;');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_type VARCHAR(60);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_number VARCHAR(80);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_name VARCHAR(255);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_url TEXT;');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS localidad_breakdown JSONB;');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_final_consumer BOOLEAN NOT NULL DEFAULT TRUE;');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_id_number VARCHAR(50);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_address VARCHAR(255);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_email VARCHAR(255);');
    await query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS amount_net NUMERIC(10, 2) NOT NULL DEFAULT 0.00;');
    await query('UPDATE orders SET amount_net = amount_total WHERE amount_net = 0.00 AND amount_total > 0.00;');
    await query("UPDATE orders SET payment_status = 'Pendiente' WHERE LOWER(TRIM(payment_status)) IN ('pending', 'reserva');");
    await query("UPDATE orders SET payment_status = 'Pagado' WHERE LOWER(TRIM(payment_status)) IN ('paid', 'approved', 'completado');");
    await query("UPDATE orders SET payment_status = 'Anulado' WHERE LOWER(TRIM(payment_status)) IN ('cancelled', 'canceled', 'anulada');");
    await query("UPDATE orders SET payment_status = 'Cortesía' WHERE LOWER(TRIM(payment_status)) IN ('cortesia', 'courtesy');");
    console.log('Migration: Tickets and Orders V2 fields and normalized payment statuses updated');
  } catch (err) {
    console.log('Migration tickets/orders error/already exists:', err.message);
  }

  try {
    await query(`CREATE TABLE IF NOT EXISTS promotions (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      title VARCHAR(255) NOT NULL,
      subtitle VARCHAR(255),
      image_url TEXT,
      link_url TEXT,
      active BOOLEAN NOT NULL DEFAULT FALSE,
      start_date DATE,
      end_date DATE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );`);
    console.log('Migration: promotions table ready');
  } catch (err) {
    console.error('Migration promotions error:', err.message);
  }

  try {
    await query(`CREATE TABLE IF NOT EXISTS app_migrations (key VARCHAR(120) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW());`);
    const migCheck = await query(`SELECT 1 FROM app_migrations WHERE key = 'otra_vez_navidad_2xninos_10'`);
    if (migCheck.rows.length === 0) {
      await query(`UPDATE events SET promo_type = '2xNinos', price_promo = 10.00, updated_at = NOW() WHERE id = '8acee737-55ad-4fa6-808e-62bf50734583'`);
      await query(`INSERT INTO app_migrations (key) VALUES ('otra_vez_navidad_2xninos_10') ON CONFLICT DO NOTHING`);
      console.log('Migration: Promo 2xNinos ($10) activada una sola vez para Otra vez Navidad');
    }

    await query(`ALTER TABLE logistics_campaigns ADD COLUMN IF NOT EXISTS message_config JSONB DEFAULT '{}'::jsonb;`);
    await query(`
      CREATE TABLE IF NOT EXISTS logistics_message_logs (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        campaign_id UUID REFERENCES logistics_campaigns(id) ON DELETE CASCADE,
        organizer_id UUID REFERENCES users(id) ON DELETE SET NULL,
        sent_by UUID REFERENCES users(id) ON DELETE SET NULL,
        sent_by_name VARCHAR(255),
        target_group VARCHAR(30) NOT NULL,
        template_name VARCHAR(100) NOT NULL DEFAULT 'mensaje_directo_studio5',
        sender_brand VARCHAR(255),
        message_text TEXT NOT NULL,
        total_targeted INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        unit_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0.0740,
        estimated_cost_usd NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
        sent_phones JSONB DEFAULT '[]'::jsonb,
        details JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_logistics_msg_logs_campaign ON logistics_message_logs(campaign_id, created_at DESC);`);

    const canastaMsgKey = 'canastas_diciembre_default_messages_v1';
    const canastaMsgCheck = await query(`SELECT 1 FROM app_migrations WHERE key = $1`, [canastaMsgKey]);
    if (canastaMsgCheck.rows.length === 0) {
      const defaultMsgCfg = {
        template_name: 'mensaje_directo_studio5',
        sender_brand: '',
        pending_message: 'Este es un mensaje automático de la campaña de canastas navideñas de la Parroquia Santa Teresita del Niño Jesús 🤍 Si te llevaste un cartón, te recordamos traerlo lleno de víveres a la parroquia. Tu generosidad nos ayudará a llegar a más familias damnificadas por el fenómeno de El Niño y compartir la esperanza de esta Navidad 🎁. Si ya entregaste tu canasta, ¡muchas gracias! Puedes omitir este recordatorio.',
        delivered_message: 'Este es un mensaje automático de la campaña de canastas navideñas de la Parroquia Santa Teresita del Niño Jesús. ¡Tu canasta ya llegó a una familia damnificada por el fenómeno de El Niño! 🎁🤍 Gracias por llenarla de víveres y, sobre todo, de amor. Tu generosidad llevó alimento y esperanza a su hogar en esta Navidad. ¡Que Dios bendiga tu vida y la de tu familia! ✨'
      };
      await query(
        `UPDATE logistics_campaigns
         SET message_config = $1::jsonb, updated_at = NOW()
         WHERE id = 'd4600d79-8004-4584-b8e8-3ad9becbf3c9'
           AND (message_config IS NULL OR message_config = '{}'::jsonb)`,
        [JSON.stringify(defaultMsgCfg)]
      );
      await query(`INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING`, [canastaMsgKey]);
      console.log('Migration: Default message drafts seeded for Canastas Diciembre');
    }
  } catch (err) {
    console.log('Migration promo / logistics messaging notice:', err.message);
  }
};

// Configuración de CORS — permite el mismo dominio y orígenes configurados
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:5000',
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()) : [])
];

const corsOptions = {
  origin: (origin, callback) => {
    // Permitir peticiones sin origen (mismo servidor, Postman, apps móviles)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    // En producción, permitir el mismo host del servidor
    if (process.env.NODE_ENV === 'production') return callback(null, true);
    callback(new Error(`CORS: Origen no permitido: ${origin}`));
  },
  optionsSuccessStatus: 200,
  credentials: true
};
app.use(cors(corsOptions));

// Middleware para procesar JSON (límite aumentado para imágenes en base64)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Ruta de estado general (Health Check)
app.get('/health', async (req, res) => {
  try {
    const dbTest = await query('SELECT NOW()');
    res.json({
      status: 'OK',
      message: 'Servidor y Base de Datos funcionando correctamente',
      timestamp: dbTest.rows[0].now
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al conectar con la base de datos',
      error: err.message
    });
  }
});

// Ruta de diagnóstico de base de datos (temporal)
app.get('/api/debug-events', async (req, res) => {
  try {
    const dbInfo = await query('SELECT current_database(), current_user');
    const tables = await query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
    let events = [];
    let eventsError = null;
    try {
      const evRes = await query('SELECT id, title, status, created_at FROM events ORDER BY created_at DESC');
      events = evRes.rows;
    } catch(e) { eventsError = e.message; }
    res.json({
      db: dbInfo.rows[0],
      tables: tables.rows.map(r => r.tablename),
      events,
      eventsError,
      env: {
        DB_HOST: process.env.DB_HOST,
        DB_DATABASE: process.env.DB_DATABASE,
        DB_USER: process.env.DB_USER,
        NODE_ENV: process.env.NODE_ENV,
        SMTP_HOST: process.env.SMTP_HOST,
        SMTP_PORT: process.env.SMTP_PORT,
        SMTP_SECURE: process.env.SMTP_SECURE,
        SMTP_USER: process.env.SMTP_USER,
        SMTP_PASS: process.env.SMTP_PASS ? (process.env.SMTP_PASS.slice(0, 3) + '...' + process.env.SMTP_PASS.slice(-2)) : undefined
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ruta de diagnóstico de archivos subidos (temporal)
app.get('/api/debug-uploads', (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const uploadsDir = path.join(__dirname, 'public', 'uploads');
    
    const getFiles = (dir) => {
      if (!fs.existsSync(dir)) return { exists: false, files: [] };
      const items = fs.readdirSync(dir);
      const files = [];
      items.forEach(item => {
        const fullPath = path.join(dir, item);
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          files.push({ name: item, isDir: true, contents: getFiles(fullPath) });
        } else {
          files.push({ name: item, size: stat.size, isDir: false });
        }
      });
      return { exists: true, files };
    };

    res.json({
      uploadsDir,
      structure: getFiles(uploadsDir),
      publicDirExists: fs.existsSync(path.join(__dirname, 'public')),
      publicContents: fs.existsSync(path.join(__dirname, 'public')) ? fs.readdirSync(path.join(__dirname, 'public')) : []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ruta para obtener la configuración pública de Payphone
app.get('/api/config/payphone', (req, res) => {
  res.json({
    status: 'OK',
    token: process.env.PAYPHONE_TOKEN || '',
    surcharge_enable: process.env.PAYPHONE_SURCHARGE_ENABLE !== 'false',
    surcharge_rate: parseFloat(process.env.PAYPHONE_SURCHARGE_RATE) || 0.043,
    surcharge_fixed: parseFloat(process.env.PAYPHONE_SURCHARGE_FIXED) || 0.30
  });
});

// Importar Rutas
const authRoutes = require('./routes/authRoutes');
const eventRoutes = require('./routes/eventRoutes');
const orderRoutes = require('./routes/orderRoutes');
const ticketRoutes = require('./routes/ticketRoutes');
const promotionRoutes = require('./routes/promotionRoutes');
const userRoutes = require('./routes/userRoutes');
const bankAccountRoutes = require('./routes/bankAccountRoutes');
const pushRoutes = require('./routes/pushRoutes');
const adminRoutes = require('./routes/adminRoutes');
const logisticsRoutes = require('./routes/logisticsRoutes');

// Vincular Rutas a endpoints de la API
app.use('/api/auth', authRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/promotions', promotionRoutes);
app.use('/api/admin/users', userRoutes);
app.use('/api/users', userRoutes);
app.use('/api/bank-accounts', bankAccountRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/logistics', logisticsRoutes);

// Endpoint para hospedar audios temporales para Alexa Skill (Voz de KAI en ElevenLabs)
app.post('/api/alexa/audio', (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const audioDir = path.join(__dirname, 'public', 'alexa-audio');
    if (!fs.existsSync(audioDir)) {
      fs.mkdirSync(audioDir, { recursive: true });
    }

    // Auto-limpieza de audios con más de 15 minutos para optimizar espacio
    try {
      const now = Date.now();
      fs.readdirSync(audioDir).forEach(f => {
        const fp = path.join(audioDir, f);
        const stats = fs.statSync(fp);
        if (now - stats.mtimeMs > 15 * 60 * 1000) {
          fs.unlinkSync(fp);
        }
      });
    } catch (_) {}

    const { audioBase64 } = req.body || {};
    if (!audioBase64) {
      return res.status(400).json({ error: 'Falta parámetro audioBase64' });
    }

    const buffer = Buffer.from(audioBase64, 'base64');
    const filename = `kai_${Date.now()}_${Math.random().toString(36).substring(2, 6)}.mp3`;
    fs.writeFileSync(path.join(audioDir, filename), buffer);

    const publicUrl = `https://ticket.studio5film.com/alexa-audio/${filename}`;
    res.json({ success: true, url: publicUrl });
  } catch (err) {
    console.error('Error guardando audio para Alexa:', err);
    res.status(500).json({ error: err.message });
  }
});

// Servir archivos estáticos del Frontend compilado
const path = require('path');
app.use(express.static(path.join(__dirname, 'public')));

// Ruta comodín para que React Router maneje las rutas del cliente
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Middleware para manejo de errores generales (Fallback)
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    status: 'ERROR',
    message: 'Ocurrió un error interno en el servidor',
    error: process.env.NODE_ENV === 'development' ? err.message : {}
  });
});

// Inicializar base de datos, ejecutar migraciones e iniciar servidor
const initDatabase = require('./config/initDb');

// ─── Job de monitoreo de almacenamiento (cada hora) ───────────────────────────
const startStorageMonitor = () => {
  const fs = require('fs');
  const uploadsDir = path.join(__dirname, 'public', 'uploads');
  const WARN_THRESHOLD_MB = 800; // Notificar si supera 800 MB (~80% de 1 GB)
  
  const checkStorage = () => {
    try {
      let totalBytes = 0;
      const walkDir = (dir) => {
        if (!fs.existsSync(dir)) return;
        fs.readdirSync(dir).forEach(file => {
          const fullPath = path.join(dir, file);
          try {
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) walkDir(fullPath);
            else totalBytes += stat.size;
          } catch (_) {}
        });
      };
      walkDir(uploadsDir);
      const totalMB = totalBytes / (1024 * 1024);
      console.log(`📁 Almacenamiento uploads: ${totalMB.toFixed(1)} MB`);
      if (totalMB > WARN_THRESHOLD_MB) {
        const { sendPushToAdmins } = require('./services/pushService');
        sendPushToAdmins(
          '⚠️ Almacenamiento casi lleno',
          `El volumen de uploads ocupa ${totalMB.toFixed(0)} MB. Considera limpiar eventos finalizados.`,
          { tag: 'storage-warning', url: 'http://72.62.170.115:3000/projects/studio5/app/studio5-tickets/storage' }
        );
      }
    } catch (err) {
      console.error('Error en monitoreo de almacenamiento:', err.message);
    }
  };

  // Revisar al inicio y luego cada hora
  setTimeout(checkStorage, 30000);
  setInterval(checkStorage, 60 * 60 * 1000);
};

initDatabase()
  .then(() => runMigrations())
  .then(() => {
    app.listen(PORT, () => {
      console.log(`==================================================`);
      console.log(`🔌 CONFIGURACIÓN DE CONEXIÓN A BASE DE DATOS:`);
      console.log(`  - Host: ${process.env.DB_HOST || 'localhost (default)'}`);
      console.log(`  - Database: ${process.env.DB_DATABASE || 'studio5_tickets (default)'}`);
      console.log(`  - User: ${process.env.DB_USER || 'postgres (default)'}`);
      console.log(`  - Port: ${process.env.DB_PORT || '5432 (default)'}`);
      console.log(`==================================================`);
      console.log(`Servidor de Tickets corriendo en el puerto ${PORT}`);
      console.log(`Modo: ${process.env.NODE_ENV || 'development'}`);
      startStorageMonitor();
      const { startBillingCronService } = require('./services/billingCronService');
      startBillingCronService();
      const { syncHistoricalContactsToCrm } = require('./services/whatsappService');
      setTimeout(() => { syncHistoricalContactsToCrm().catch(() => {}); }, 6000);
    });
  })
  .catch(err => {
    console.error('❌ Error durante la inicialización del servidor:', err);
  });

