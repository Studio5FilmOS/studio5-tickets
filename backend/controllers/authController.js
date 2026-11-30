const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../config/db');
const { sendVerificationOtpEmail } = require('../services/emailService');
const { sendWhatsAppOtpWebhook, captureMarketingContact } = require('../services/whatsappService');

// Helper para generar código OTP de 6 dígitos numéricos
const generateOtpCode = () => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

// Helper para resolver los módulos y marca efectivos de un usuario
// Si es Staff con workgroup_organizer_id, hereda tema y restringe módulos según el organizador padre
const resolveEffectiveModules = async (user) => {
  let tenant_slug = user.tenant_slug;
  let theme_config = user.theme_config;
  let module_cartelera = Boolean(user.module_cartelera);
  let module_logistics = Boolean(user.module_logistics);

  if (user.role === 'staff' && user.workgroup_organizer_id) {
    const orgRes = await query(
      'SELECT tenant_slug, theme_config, module_cartelera, module_logistics FROM users WHERE id = $1',
      [user.workgroup_organizer_id]
    );
    if (orgRes.rows.length > 0) {
      const org = orgRes.rows[0];
      tenant_slug = org.tenant_slug;
      theme_config = org.theme_config;
      // El staff no puede acceder a módulos que el organizador padre no tenga contratados
      module_cartelera = Boolean(user.module_cartelera && org.module_cartelera);
      module_logistics = Boolean(user.module_logistics && org.module_logistics);
    }
  }

  return { tenant_slug, theme_config, module_cartelera, module_logistics };
};

// Helper para obtener todos los equipos de Staff activos de un usuario
const getUserStaffTeams = async (userId) => {
  const res = await query(
    `SELECT m.organizer_id,
            org.name AS organizer_name,
            org.email AS organizer_email,
            org.tenant_slug,
            org.theme_config,
            (m.module_cartelera AND COALESCE(org.module_cartelera, TRUE)) AS module_cartelera,
            (m.module_logistics AND COALESCE(org.module_logistics, FALSE)) AS module_logistics,
            (COALESCE(m.can_edit_logistics_records, FALSE) AND m.module_logistics AND COALESCE(org.module_logistics, FALSE)) AS can_edit_logistics_records
     FROM staff_memberships m
     JOIN users org ON m.organizer_id = org.id
     WHERE m.staff_user_id = $1 AND m.status = 'active'
     ORDER BY org.name ASC`,
    [userId]
  );
  return res.rows;
};

// 1. Registro de usuarios con envío de OTP
exports.register = async (req, res) => {
  const { name, email, phone, password, role, workgroup_organizer_id } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Nombre, correo y contraseña son campos obligatorios.'
    });
  }

  const cleanEmail = email.trim().toLowerCase();
  const cleanName = name.trim();

  try {
    // Verificar si el correo ya existe
    const userExistRes = await query('SELECT * FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    const otpCode = generateOtpCode();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutos

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    const userRole = role && ['staff', 'buyer', 'organizer'].includes(role) ? role : 'buyer';

    let user;

    if (userExistRes.rows.length > 0) {
      const existingUser = userExistRes.rows[0];

      // Si ya está verificado, no permitir re-registro
      if (existingUser.is_verified) {
        return res.status(400).json({
          status: 'ERROR',
          message: 'Este correo electrónico ya se encuentra registrado y verificado. Por favor inicia sesión.'
        });
      }

      // Si existía pero no estaba verificado, actualizamos datos y reenviamos OTP
      const updateRes = await query(
        `UPDATE users 
         SET name = $1, phone = $2, password_hash = $3, role = $4, verification_code = $5, verification_code_expires_at = $6, workgroup_organizer_id = $7, updated_at = NOW()
         WHERE id = $8
         RETURNING id, name, email, phone, role, is_verified`,
        [cleanName, phone || null, passwordHash, userRole, otpCode, expiresAt, workgroup_organizer_id || null, existingUser.id]
      );
      user = updateRes.rows[0];
    } else {
      // Nuevo registro
      const insertRes = await query(
        `INSERT INTO users 
         (name, email, phone, password_hash, role, is_verified, verification_code, verification_code_expires_at, workgroup_organizer_id)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7, $8)
         RETURNING id, name, email, phone, role, is_verified, created_at`,
        [cleanName, cleanEmail, phone || null, passwordHash, userRole, otpCode, expiresAt, workgroup_organizer_id || null]
      );
      user = insertRes.rows[0];
    }

    // Enviar código OTP por correo y por WhatsApp (si proporcionó teléfono válido)
    const otpTasks = [
      sendVerificationOtpEmail({
        email: cleanEmail,
        name: cleanName,
        code: otpCode
      })
    ];
    let waOtpSent = false;
    if (phone && String(phone).replace(/\D/g, '').length >= 9) {
      otpTasks.push(
        sendWhatsAppOtpWebhook({ phone, code: otpCode, name: cleanName, email: cleanEmail })
          .then((r) => { waOtpSent = Boolean(r?.success); })
          .catch(() => {})
      );
    }
    await Promise.all(otpTasks);

    captureMarketingContact({
      full_name: cleanName,
      email: cleanEmail,
      phone: phone || '',
      source_action: 'register_pending',
      provider: 'manual',
      segment_tag: userRole
    }).catch(() => {});

    res.status(201).json({
      status: 'PENDING_VERIFICATION',
      message: waOtpSent
        ? 'Te hemos enviado un código de 6 dígitos a tu correo y WhatsApp para activar tu cuenta.'
        : 'Te hemos enviado un código de 6 dígitos a tu correo para activar tu cuenta.',
      whatsappSent: waOtpSent,
      email: cleanEmail,
      user
    });
  } catch (err) {
    console.error('Error en registro:', err);
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al procesar el registro.',
      error: err.message
    });
  }
};

// 2. Verificación de Código OTP
exports.verifyOtp = async (req, res) => {
  const { email, code } = req.body;

  if (!email || !code) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'El correo y el código de verificación son obligatorios.'
    });
  }

  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.trim();

  try {
    const userRes = await query('SELECT * FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({
        status: 'ERROR',
        message: 'No se encontró ninguna cuenta asociada a este correo.'
      });
    }

    const user = userRes.rows[0];

    // Verificar si ya estaba verificado
    if (user.is_verified) {
      const resolved = await resolveEffectiveModules(user);

      const token = jwt.sign(
        { id: user.id, name: user.name, email: user.email, role: user.role, workgroup_organizer_id: user.workgroup_organizer_id },
        process.env.JWT_SECRET || 'super_secreto_studio5_2026',
        { expiresIn: '30d' }
      );
      return res.json({
        status: 'OK',
        message: 'Tu cuenta ya se encuentra verificada.',
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          role: user.role,
          token_tarjeta: user.token_tarjeta,
          debt_balance: user.debt_balance,
          module_cartelera: resolved.module_cartelera,
          module_logistics: resolved.module_logistics,
          tenant_slug: resolved.tenant_slug,
          theme_config: resolved.theme_config,
          workgroup_organizer_id: user.workgroup_organizer_id
        }
      });
    }

    // Validar código OTP y vigencia
    if (!user.verification_code || user.verification_code !== cleanCode) {
      return res.status(400).json({
        status: 'ERROR',
        message: 'El código de verificación ingresado es incorrecto.'
      });
    }

    if (new Date() > new Date(user.verification_code_expires_at)) {
      return res.status(400).json({
        status: 'ERROR',
        message: 'El código de verificación ha expirado. Solicita uno nuevo.'
      });
    }

    // Activar cuenta y limpiar código
    await query(
      `UPDATE users 
       SET is_verified = TRUE, verification_code = NULL, verification_code_expires_at = NULL, updated_at = NOW()
       WHERE id = $1`,
      [user.id]
    );

    captureMarketingContact({
      full_name: user.name,
      email: user.email,
      phone: user.phone || '',
      source_action: 'otp_verified',
      provider: 'manual',
      segment_tag: user.role || 'buyer'
    }).catch(() => {});

    const resolved = await resolveEffectiveModules(user);
    const staffTeams = await getUserStaffTeams(user.id);

    // Emitir Token JWT
    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role, workgroup_organizer_id: user.workgroup_organizer_id },
      process.env.JWT_SECRET || 'super_secreto_studio5_2026',
      { expiresIn: '30d' }
    );

    res.json({
      status: 'OK',
      message: '¡Cuenta verificada con éxito!',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        base_role: user.role,
        token_tarjeta: user.token_tarjeta,
        debt_balance: user.debt_balance,
        module_cartelera: resolved.module_cartelera,
        module_logistics: resolved.module_logistics,
        tenant_slug: resolved.tenant_slug,
        theme_config: resolved.theme_config,
        workgroup_organizer_id: user.workgroup_organizer_id,
        staff_teams: staffTeams
      }
    });
  } catch (err) {
    console.error('Error al verificar OTP:', err);
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al verificar el código.',
      error: err.message
    });
  }
};

// 3. Reenvío de Código OTP
exports.resendOtp = async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'El correo electrónico es obligatorio.'
    });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    const userRes = await query('SELECT * FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({
        status: 'ERROR',
        message: 'No existe una cuenta registrada con este correo.'
      });
    }

    const user = userRes.rows[0];

    if (user.is_verified) {
      return res.status(400).json({
        status: 'ERROR',
        message: 'Esta cuenta ya está verificada. Puedes iniciar sesión directamente.'
      });
    }

    const otpCode = generateOtpCode();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await query(
      `UPDATE users 
       SET verification_code = $1, verification_code_expires_at = $2, updated_at = NOW() 
       WHERE id = $3`,
      [otpCode, expiresAt, user.id]
    );

    const resendTasks = [
      sendVerificationOtpEmail({
        email: cleanEmail,
        name: user.name,
        code: otpCode
      })
    ];
    let waOtpSent = false;
    if (user.phone && String(user.phone).replace(/\D/g, '').length >= 9) {
      resendTasks.push(
        sendWhatsAppOtpWebhook({ phone: user.phone, code: otpCode, name: user.name, email: cleanEmail })
          .then((r) => { waOtpSent = Boolean(r?.success); })
          .catch(() => {})
      );
    }
    await Promise.all(resendTasks);

    res.json({
      status: 'OK',
      message: waOtpSent
        ? 'Se ha reenviado un nuevo código de 6 dígitos a tu correo y WhatsApp.'
        : 'Se ha reenviado un nuevo código de 6 dígitos a tu correo electrónico.',
      whatsappSent: waOtpSent
    });
  } catch (err) {
    console.error('Error al reenviar OTP:', err);
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al reenviar el código.',
      error: err.message
    });
  }
};

// 4. Login de usuarios con compuerta de verificación
exports.login = async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Correo y contraseña son campos obligatorios.'
    });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    // Buscar usuario en la BD
    const userRes = await query('SELECT * FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (userRes.rows.length === 0) {
      return res.status(401).json({
        status: 'ERROR',
        message: 'Credenciales inválidas. Correo o contraseña incorrectos.'
      });
    }

    const user = userRes.rows[0];

    // Verificar si tiene contraseña
    if (!user.password_hash) {
      return res.status(401).json({
        status: 'ERROR',
        message: 'Esta cuenta no tiene una contraseña asignada. Regístrate para crearla.'
      });
    }

    // Comparar contraseñas
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({
        status: 'ERROR',
        message: 'Credenciales inválidas. Correo o contraseña incorrectos.'
      });
    }

    // Si la cuenta no está verificada, reenviar código OTP y avisar al frontend
    if (!user.is_verified && user.role !== 'admin') {
      const otpCode = generateOtpCode();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

      await query(
        `UPDATE users 
         SET verification_code = $1, verification_code_expires_at = $2, updated_at = NOW() 
         WHERE id = $3`,
        [otpCode, expiresAt, user.id]
      );

      const loginOtpTasks = [
        sendVerificationOtpEmail({
          email: cleanEmail,
          name: user.name,
          code: otpCode
        })
      ];
      let waOtpSent = false;
      if (user.phone && String(user.phone).replace(/\D/g, '').length >= 9) {
        loginOtpTasks.push(
          sendWhatsAppOtpWebhook({ phone: user.phone, code: otpCode, name: user.name, email: cleanEmail })
            .then((r) => { waOtpSent = Boolean(r?.success); })
            .catch(() => {})
        );
      }
      await Promise.all(loginOtpTasks);

      return res.status(403).json({
        status: 'UNVERIFIED',
        message: waOtpSent
          ? 'Tu cuenta aún no ha sido verificada. Hemos enviado un nuevo código de 6 dígitos a tu correo y WhatsApp.'
          : 'Tu cuenta aún no ha sido verificada. Hemos enviado un nuevo código de 6 dígitos a tu correo.',
        whatsappSent: waOtpSent,
        email: cleanEmail
      });
    }

    const resolved = await resolveEffectiveModules(user);
    const staffTeams = await getUserStaffTeams(user.id);

    // Firmar JWT
    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role, workgroup_organizer_id: user.workgroup_organizer_id },
      process.env.JWT_SECRET || 'super_secreto_studio5_2026',
      { expiresIn: '30d' }
    );

    res.json({
      status: 'OK',
      message: 'Autenticación exitosa',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        base_role: user.role,
        token_tarjeta: user.token_tarjeta,
        debt_balance: user.debt_balance,
        module_cartelera: resolved.module_cartelera,
        module_logistics: resolved.module_logistics,
        tenant_slug: resolved.tenant_slug,
        theme_config: resolved.theme_config,
        workgroup_organizer_id: user.workgroup_organizer_id,
        staff_teams: staffTeams
      }
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al iniciar sesión',
      error: err.message
    });
  }
};

// 5. Obtener datos del usuario logueado actualmente
exports.getMe = async (req, res) => {
  try {
    const userRes = await query(
      'SELECT id, name, email, phone, role, is_verified, token_tarjeta, debt_balance, module_cartelera, module_logistics, tenant_slug, theme_config, workgroup_organizer_id, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    if (userRes.rows.length === 0) {
      return res.status(404).json({
        status: 'ERROR',
        message: 'Usuario no encontrado.'
      });
    }

    const userData = userRes.rows[0];
    userData.base_role = userData.role;
    const staffTeams = await getUserStaffTeams(userData.id);
    userData.staff_teams = staffTeams;

    if (req.user.active_team_id) {
      const activeTeam = staffTeams.find(t => t.organizer_id === req.user.active_team_id);
      if (activeTeam) {
        userData.role = 'staff';
        userData.workgroup_organizer_id = activeTeam.organizer_id;
        userData.active_team_id = activeTeam.organizer_id;
        userData.tenant_slug = activeTeam.tenant_slug;
        userData.theme_config = activeTeam.theme_config;
        userData.module_cartelera = activeTeam.module_cartelera;
        userData.module_logistics = activeTeam.module_logistics;
        userData.can_edit_logistics_records = Boolean(activeTeam.can_edit_logistics_records);
      }
    } else {
      const resolved = await resolveEffectiveModules(userData);
      userData.tenant_slug = resolved.tenant_slug;
      userData.theme_config = resolved.theme_config;
      userData.module_cartelera = resolved.module_cartelera;
      userData.module_logistics = resolved.module_logistics;
      if (userData.role === 'staff' && userData.workgroup_organizer_id) {
        const ownTeam = staffTeams.find(t => t.organizer_id === userData.workgroup_organizer_id);
        userData.can_edit_logistics_records = Boolean(ownTeam?.can_edit_logistics_records);
      } else {
        userData.can_edit_logistics_records = userData.role === 'admin' || userData.role === 'organizer';
      }
    }

    res.json({
      status: 'OK',
      user: userData
    });
  } catch (err) {
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al obtener información del usuario',
      error: err.message
    });
  }
};

// 6. Inicio de Sesión Social (Google y Facebook)
exports.socialLogin = async (req, res) => {
  const { provider, email, name, avatar, providerId } = req.body;

  if (!email && !providerId) {
    return res.status(400).json({
      status: 'ERROR',
      message: 'No se recibieron datos de autenticación del proveedor.'
    });
  }

  // Si Facebook no entrega email (privacidad de usuario), generamos fallback seguro
  const cleanEmail = (email || `${providerId}@${provider || 'social'}.com`).trim().toLowerCase();
  const cleanName = (name || cleanEmail.split('@')[0] || 'Usuario').trim();
  const ADMIN_EMAILS = [
    'ventas@studio5film.com',
    'jesseanazco@gmail.com',
    'productorastudio5@gmail.com'
  ];

  try {
    let userRes = await query('SELECT * FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    let user;

    if (userRes.rows.length > 0) {
      user = userRes.rows[0];

      // Si existe, aseguramos que esté verificado (Google/FB validan la identidad)
      const shouldBeAdmin = ADMIN_EMAILS.includes(cleanEmail);
      const targetRole = shouldBeAdmin ? 'admin' : user.role;

      const updateRes = await query(
        `UPDATE users 
         SET is_verified = TRUE,
             name = COALESCE(NULLIF(name, ''), $1),
             role = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [cleanName, targetRole, user.id]
      );
      user = updateRes.rows[0];
    } else {
      // Registro automático para nuevos usuarios mediante Google o Facebook
      const initialRole = ADMIN_EMAILS.includes(cleanEmail) ? 'admin' : 'buyer';
      const insertRes = await query(
        `INSERT INTO users 
         (name, email, role, is_verified)
         VALUES ($1, $2, $3, TRUE)
         RETURNING *`,
        [cleanName, cleanEmail, initialRole]
      );
      user = insertRes.rows[0];
    }

    const resolved = await resolveEffectiveModules(user);
    const staffTeams = await getUserStaffTeams(user.id);

    captureMarketingContact({
      full_name: user.name,
      email: user.email,
      phone: user.phone || '',
      source_action: 'social_login',
      provider: provider || 'social',
      segment_tag: user.role || 'buyer'
    }).catch(() => {});

    // Firmar JWT (30 días de vigencia)
    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role, workgroup_organizer_id: user.workgroup_organizer_id },
      process.env.JWT_SECRET || 'super_secreto_studio5_2026',
      { expiresIn: '30d' }
    );

    res.json({
      status: 'OK',
      message: 'Sesión iniciada con éxito',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        base_role: user.role,
        avatar: avatar || null,
        token_tarjeta: user.token_tarjeta,
        debt_balance: user.debt_balance,
        module_cartelera: resolved.module_cartelera,
        module_logistics: resolved.module_logistics,
        tenant_slug: resolved.tenant_slug,
        theme_config: resolved.theme_config,
        workgroup_organizer_id: user.workgroup_organizer_id,
        staff_teams: staffTeams
      }
    });
  } catch (err) {
    console.error('Error en socialLogin:', err);
    res.status(500).json({
      status: 'ERROR',
      message: 'Error al procesar el inicio de sesión con redes sociales.',
      error: err.message
    });
  }
};
