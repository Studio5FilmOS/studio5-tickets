const express = require('express');
const router = express.Router();
const adminEmailController = require('../controllers/adminEmailController');
const settingsController = require('../controllers/settingsController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');

// Configuración de la plataforma (pública)
router.get('/settings/public', settingsController.getPublicSettings);

// Configuración de la plataforma (privada)
router.get('/settings', authMiddleware, roleMiddleware(['admin', 'organizer']), settingsController.getSettings);
router.put('/settings', authMiddleware, roleMiddleware(['admin']), settingsController.updateSettings);

// Gestión WhatsApp Meta Cloud API (Admin y Organizadores)
router.get('/whatsapp', authMiddleware, roleMiddleware(['admin', 'organizer']), settingsController.getWhatsAppConfig);
router.put('/whatsapp', authMiddleware, roleMiddleware(['admin', 'organizer']), settingsController.updateWhatsAppConfig);
router.get('/whatsapp/templates', authMiddleware, roleMiddleware(['admin', 'organizer']), settingsController.getLiveTemplates);
router.post('/whatsapp/test-send', authMiddleware, roleMiddleware(['admin', 'organizer']), settingsController.testWhatsAppSend);

// Reenviar todos los correos pendientes (solo admin)
router.get('/resend-emails', authMiddleware, roleMiddleware(['admin']), adminEmailController.resendPendingEmails);

// Sincronización CRM y Difusión Email Marketing desde KAI (protegida por clave KAI_TICKET_SECRET / KAI_BROADCAST_KEY o JWT admin)
const allowAdminOrBroadcastKey = (req, res, next) => {
  const configuredKey = String(process.env.KAI_TICKET_SECRET || process.env.KAI_BROADCAST_KEY || '').trim();
  const reqKey = String(req.headers['x-kai-secret'] || req.headers['x-kai-broadcast-key'] || '').trim();
  if (configuredKey && reqKey && reqKey === configuredKey) {
    return next();
  }
  return authMiddleware(req, res, () => roleMiddleware(['admin'])(req, res, next));
};

router.post('/sync-crm', allowAdminOrBroadcastKey, adminEmailController.syncCrmContacts);
router.post('/broadcast-email', allowAdminOrBroadcastKey, adminEmailController.broadcastMarketingEmail);
router.post('/update-contact-name', allowAdminOrBroadcastKey, adminEmailController.updateContactName);

module.exports = router;
