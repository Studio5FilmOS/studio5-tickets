const fs = require('fs');
const path = require('path');
const { query } = require('./db');

// Hash bcrypt de 'password123' — contraseña por defecto de admin/staff
const DEFAULT_HASH = '$2a$10$35QT8095H557PUDT0G.ipehs5K.kJ9aePeofBqtghPRIrXNJXd0Wa';

/**
 * Ejecuta un archivo SQL dividiendo por punto y coma,
 * ignorando comentarios. Necesario porque el driver `pg`
 * no soporta múltiples sentencias en un solo query().
 */
const runSqlFile = async (filePath) => {
  const sql = fs.readFileSync(filePath, 'utf8');
  const cleanSql = sql
    .replace(/--.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const statements = cleanSql.split(';').map(s => s.trim()).filter(s => s.length > 5);
  for (const stmt of statements) {
    try {
      await query(stmt);
    } catch (err) {
      if (!err.message.includes('already exists')) {
        console.warn(`⚠️ SQL warning: ${err.message}`);
      }
    }
  }
};

/**
 * Aplica migraciones seguras (ADD COLUMN IF NOT EXISTS) en cada deploy.
 */
const applyMigrations = async () => {
  const safe = async (sql) => { try { await query(sql); } catch (e) { /* already exists */ } };
  await safe("ALTER TABLE events ALTER COLUMN banner_url TYPE TEXT;");
  await safe("ALTER TABLE events ALTER COLUMN ticket_template_url TYPE TEXT;");
  await safe("ALTER TABLE event_clues ALTER COLUMN image_url TYPE TEXT;");
  await safe("ALTER TABLE events ADD COLUMN IF NOT EXISTS require_billing BOOLEAN NOT NULL DEFAULT FALSE;");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_final_consumer BOOLEAN NOT NULL DEFAULT TRUE;");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_id_number VARCHAR(50);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_address VARCHAR(255);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_email VARCHAR(255);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS comprobante_url TEXT;");
  
  await safe(`
    CREATE TABLE IF NOT EXISTS bank_accounts (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      bank_name VARCHAR(255) NOT NULL,
      account_type VARCHAR(100) NOT NULL,
      account_number VARCHAR(100) NOT NULL,
      owner_name VARCHAR(255) NOT NULL,
      owner_id VARCHAR(50) NOT NULL,
      owner_email VARCHAR(255),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  try {
    const bankCheck = await query("SELECT COUNT(*)::integer FROM bank_accounts;");
    if (bankCheck.rows[0].count === 0) {
      await query(`
        INSERT INTO bank_accounts (bank_name, account_type, account_number, owner_name, owner_id, owner_email, is_active)
        VALUES ('Banco Pichincha', 'Ahorros', '2200888333', 'Studio 5 Film', '1722883344', 'ventas@studio5film.com', true);
      `);
      console.log('✅ Cuenta bancaria semilla insertada.');
    }
  } catch (err) {
    console.error('Error seeding bank_accounts table:', err.message);
  }

  // Tabla de suscripciones push (notificaciones web)
  await safe(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Columna comprobante_url, ticket_count_child y verificación Adulto Mayor/Discapacidad en orders
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS comprobante_url TEXT;");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS ticket_count_child INTEGER NOT NULL DEFAULT 0;");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS ticket_count_senior INTEGER NOT NULL DEFAULT 0;");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_type VARCHAR(60);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_number VARCHAR(80);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_name VARCHAR(255);");
  await safe("ALTER TABLE orders ADD COLUMN IF NOT EXISTS senior_doc_url TEXT;");

  // Permisos de módulos para usuarios (Cartelera y Logística)
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS module_cartelera BOOLEAN DEFAULT TRUE;");
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS module_logistics BOOLEAN DEFAULT FALSE;");

  // Tabla de configuración general de la plataforma (ej: WhatsApp del Admin para ventas/soporte)
  await safe(`
    CREATE TABLE IF NOT EXISTS platform_settings (
      key VARCHAR(100) PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await safe(`
    INSERT INTO platform_settings (key, value) VALUES 
      ('contact_whatsapp', '593963162788'),
      ('cartelera_contact_message', 'Hola, deseo contratar el módulo de Cartelera de Eventos en mi cuenta.'),
      ('logistics_contact_message', 'Hola, deseo contratar el módulo de Logística en mi cuenta.')
    ON CONFLICT (key) DO NOTHING;
  `);

  // Tablas del Espacio de Trabajo: Logística
  await safe(`
    CREATE TABLE IF NOT EXISTS logistics_campaigns (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      organizer_id UUID REFERENCES users(id) ON DELETE SET NULL,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      total_items INTEGER NOT NULL DEFAULT 0,
      items_breakdown JSONB DEFAULT '[]'::jsonb,
      form_schema JSONB DEFAULT '[]'::jsonb,
      theme_config JSONB DEFAULT '{"primaryColor": "#DEB841", "logoUrl": "", "tenantName": ""}'::jsonb,
      status VARCHAR(50) NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await safe("ALTER TABLE logistics_campaigns ADD COLUMN IF NOT EXISTS items_breakdown JSONB DEFAULT '[]'::jsonb;");

  await safe(`
    CREATE TABLE IF NOT EXISTS logistics_items (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      campaign_id UUID REFERENCES logistics_campaigns(id) ON DELETE CASCADE,
      item_code VARCHAR(100) NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'AVAILABLE',
      assigned_data JSONB,
      dispatched_at TIMESTAMPTZ,
      dispatched_by UUID REFERENCES users(id) ON DELETE SET NULL,
      received_at TIMESTAMPTZ,
      received_by UUID REFERENCES users(id) ON DELETE SET NULL,
      allocated_staff_id UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT unique_item_code_per_campaign UNIQUE (campaign_id, item_code)
    );
  `);

  await safe(`
    CREATE TABLE IF NOT EXISTS logistics_staff_assignments (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      campaign_id UUID REFERENCES logistics_campaigns(id) ON DELETE CASCADE,
      staff_id UUID REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT unique_staff_campaign UNIQUE (campaign_id, staff_id)
    );
  `);

  await safe("ALTER TABLE logistics_staff_assignments ADD COLUMN IF NOT EXISTS batch_start_code VARCHAR(50);");
  await safe("ALTER TABLE logistics_staff_assignments ADD COLUMN IF NOT EXISTS batch_end_code VARCHAR(50);");
  await safe("ALTER TABLE logistics_staff_assignments ADD COLUMN IF NOT EXISTS quantity_assigned INTEGER DEFAULT 0;");
  await safe("ALTER TABLE logistics_items ADD COLUMN IF NOT EXISTS delivered_quantity INTEGER DEFAULT 0;");
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS workgroup_organizer_id UUID REFERENCES users(id) ON DELETE SET NULL;");
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS theme_config JSONB DEFAULT '{\"primaryColor\": \"#DEB841\", \"tenantName\": \"\"}'::jsonb;");
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_slug VARCHAR(100);");

  // Multi-equipo: Membresías de Staff (un usuario puede ser staff de varios organizadores)
  await safe(`
    CREATE TABLE IF NOT EXISTS staff_memberships (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      organizer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      staff_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      module_cartelera BOOLEAN NOT NULL DEFAULT TRUE,
      module_logistics BOOLEAN NOT NULL DEFAULT FALSE,
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT unique_staff_membership UNIQUE (organizer_id, staff_user_id)
    );
  `);

  // Invitaciones / Solicitudes de Staff tipo red social
  await safe(`
    CREATE TABLE IF NOT EXISTS staff_invitations (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      organizer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      invitee_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      module_cartelera BOOLEAN NOT NULL DEFAULT TRUE,
      module_logistics BOOLEAN NOT NULL DEFAULT FALSE,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      responded_at TIMESTAMPTZ
    );
  `);

  // Backfill de staff heredados en users.workgroup_organizer_id hacia staff_memberships
  await safe(`
    INSERT INTO staff_memberships (organizer_id, staff_user_id, module_cartelera, module_logistics, status)
    SELECT workgroup_organizer_id, id, COALESCE(module_cartelera, TRUE), COALESCE(module_logistics, FALSE), 'active'
    FROM users
    WHERE role = 'staff' AND workgroup_organizer_id IS NOT NULL
    ON CONFLICT (organizer_id, staff_user_id) DO NOTHING;
  `);

  // Recuperar código 0001 si fue eliminado accidentalmente en alguna campaña (ej. Navidad)
  await safe(`
    INSERT INTO logistics_items (campaign_id, item_code, status)
    SELECT c.id, '0001', 'AVAILABLE'
    FROM logistics_campaigns c
    WHERE NOT EXISTS (
      SELECT 1 FROM logistics_items i WHERE i.campaign_id = c.id AND i.item_code IN ('0001', '001')
    )
    AND EXISTS (
      SELECT 1 FROM logistics_items i WHERE i.campaign_id = c.id
    );
  `);
  await safe(`
    UPDATE logistics_campaigns c
    SET total_items = (SELECT COUNT(*) FROM logistics_items i WHERE i.campaign_id = c.id)
    WHERE total_items < (SELECT COUNT(*) FROM logistics_items i WHERE i.campaign_id = c.id);
  `);

  // Permiso granular de edición de registros logísticos para Staff (bajo autorización del organizador)
  await safe("ALTER TABLE staff_memberships ADD COLUMN IF NOT EXISTS can_edit_logistics_records BOOLEAN NOT NULL DEFAULT FALSE;");
  await safe("ALTER TABLE staff_invitations ADD COLUMN IF NOT EXISTS can_edit_logistics_records BOOLEAN NOT NULL DEFAULT FALSE;");
  await safe("ALTER TABLE users ADD COLUMN IF NOT EXISTS can_edit_logistics_records BOOLEAN NOT NULL DEFAULT FALSE;");

  // Mensajería masiva KAI por campaña logística y bitácora de costos Meta
  await safe("ALTER TABLE logistics_campaigns ADD COLUMN IF NOT EXISTS message_config JSONB DEFAULT '{}'::jsonb;");
  await safe(`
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
  await safe("CREATE INDEX IF NOT EXISTS idx_logistics_msg_logs_campaign ON logistics_message_logs(campaign_id, created_at DESC);");

  // Migraciones de datos ejecutadas una sola vez
  await safe(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      key VARCHAR(120) PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  try {
    const migKey = 'fix_canasta_diciembre_2026_11_21';
    const migExists = await query('SELECT 1 FROM app_migrations WHERE key = $1', [migKey]);
    if (migExists.rows.length === 0) {
      // 1. Revertir ítems marcados como RECEIVED por el visto automático a DISPATCHED (Asignados) en "canasta de diciembre"
      await query(`
        UPDATE logistics_items i
        SET status = 'DISPATCHED',
            delivered_quantity = 0,
            received_at = NULL,
            received_by = NULL
        FROM logistics_campaigns c
        WHERE i.campaign_id = c.id
          AND c.status = 'active'
          AND LOWER(c.name) LIKE '%canasta de diciembre%'
          AND i.status = 'RECEIVED'
      `);

      // 2. Limpiar códigos 0036 al 0042 en "canasta de diciembre" si quedaron sin nombre asignado
      await query(`
        UPDATE logistics_items i
        SET status = 'AVAILABLE',
            assigned_data = NULL,
            delivered_quantity = 0,
            dispatched_at = NULL,
            dispatched_by = NULL,
            received_at = NULL,
            received_by = NULL
        FROM logistics_campaigns c
        WHERE i.campaign_id = c.id
          AND c.status = 'active'
          AND LOWER(c.name) LIKE '%canasta de diciembre%'
          AND i.item_code IN ('0036','0037','0038','0039','0040','0041','0042','36','37','38','39','40','41','42')
          AND (i.assigned_data IS NULL OR COALESCE(TRIM(i.assigned_data->>'nombre'), '') = '')
      `);

      await query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [migKey]);
      console.log('✅ Corrección única aplicada en campaña "canasta de diciembre".');
    }

    // Corrección global solicitada: revertir TODOS los registros marcados como RECEIVED (Entregados) a DISPATCHED (Asignados)
    const migAllKey = 'fix_all_received_to_dispatched_2026_11_21';
    const migAllExists = await query('SELECT 1 FROM app_migrations WHERE key = $1', [migAllKey]);
    if (migAllExists.rows.length === 0) {
      await query(`
        UPDATE logistics_items i
        SET status = 'DISPATCHED',
            delivered_quantity = 0,
            received_at = NULL,
            received_by = NULL
        FROM logistics_campaigns c
        WHERE i.campaign_id = c.id
          AND c.status = 'active'
          AND i.status = 'RECEIVED'
      `);
      await query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [migAllKey]);
      console.log('✅ Todos los registros RECEIVED revertidos a DISPATCHED (Asignados).');
    }

    // Reconciliación matemática única: 1 sticker = 1 unidad física (Disponibles + Asignados + Entregados = Total)
    const { runReconciliationMigration } = require('../services/logisticsReconciliationService');
    await runReconciliationMigration();

    // Otorgar acceso tipo admin y módulos completos a ladycarrillo_201@hotmail.com
    const ladyAdminKey = 'grant_admin_ladycarrillo_2026_12_09';
    const ladyAdminExists = await query('SELECT 1 FROM app_migrations WHERE key = $1', [ladyAdminKey]);
    if (ladyAdminExists.rows.length === 0) {
      const targetEmail = 'ladycarrillo_201@hotmail.com';
      const updatedLady = await query(
        `UPDATE users
         SET role = 'admin',
             is_verified = TRUE,
             module_cartelera = TRUE,
             module_logistics = TRUE,
             can_edit_logistics_records = TRUE,
             updated_at = NOW()
         WHERE LOWER(TRIM(email)) = $1
         RETURNING id`,
        [targetEmail]
      );
      if (updatedLady.rows.length === 0) {
        await query(
          `INSERT INTO users (name, email, phone, password_hash, role, is_verified, module_cartelera, module_logistics, can_edit_logistics_records)
           VALUES ('Lady Carrillo', $1, NULL, $2, 'admin', TRUE, TRUE, TRUE, TRUE)`,
          [targetEmail, DEFAULT_HASH]
        );
      }
      await query('INSERT INTO app_migrations (key) VALUES ($1) ON CONFLICT DO NOTHING', [ladyAdminKey]);
      console.log(`✅ Acceso admin otorgado a ${targetEmail}.`);
    }
  } catch (migErr) {
    console.warn('⚠️ Aviso en migración canasta de diciembre:', migErr.message);
  }

  console.log('✅ Migraciones de columnas y tablas aplicadas correctamente.');
};

/**
 * UPSERT de usuarios admin/staff — corre siempre en cada deploy
 * para garantizar que las credenciales funcionen sin importar el estado de la BD.
 */
const upsertAdminUsers = async () => {
  await query(`
    INSERT INTO users (name, email, phone, password_hash, role) VALUES
    ('Administrador Studio 5', 'admin@studio5.com', '0999999999', '${DEFAULT_HASH}', 'admin'),
    ('Staff Puerta 1', 'staff@studio5.com', '0888888888', '${DEFAULT_HASH}', 'staff')
    ON CONFLICT (email) DO UPDATE SET
      password_hash = EXCLUDED.password_hash,
      role = EXCLUDED.role,
      name = EXCLUDED.name;
  `);
  console.log('✅ Usuarios admin/staff creados o verificados (contraseña: password123).');
};

const initDatabase = async () => {
  try {
    // PASO 1: Verificar qué tablas existen
    const check = async (table) => {
      const r = await query(`SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='${table}')`);
      return r.rows[0].exists;
    };

    const usersExists = await check('users');
    const eventsExists = await check('events');
    const ordersExists = await check('orders');

    console.log(`📊 Tablas: users=${usersExists}, events=${eventsExists}, orders=${ordersExists}`);

    // Si alguna tabla crítica falta, crear todas las tablas
    if (!usersExists || !eventsExists || !ordersExists) {
      console.log('⚠️ Tablas faltantes. Inicializando esquema...');
      const schemaPath = path.join(__dirname, '..', 'database', 'schema.sql');
      await runSqlFile(schemaPath);
      console.log('✅ Esquema creado correctamente.');
    } else {
      console.log('✅ Base de datos ya inicializada.');
    }

    // PASO 2: SIEMPRE actualizar/crear usuarios admin y staff
    await upsertAdminUsers();

    // PASO 3: SIEMPRE aplicar migraciones de columnas
    await applyMigrations();

  } catch (err) {
    console.error('❌ Error al inicializar base de datos:', err.message);
    console.error(err.stack);
  }
};

module.exports = initDatabase;
