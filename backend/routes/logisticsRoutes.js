const express = require('express');
const router = express.Router();
const logisticsController = require('../controllers/logisticsController');
const authMiddleware = require('../middleware/authMiddleware');
const roleMiddleware = require('../middleware/roleMiddleware');

// Endpoints protegidos para KAI (consulta en tiempo real de campañas y contactos por estado)
router.get('/kai-campaigns', logisticsController.kaiGetCampaigns);
router.get('/kai-contacts', logisticsController.kaiGetContacts);

// Rutas de Campañas (Admin, Organizador y Staff)
router.get('/campaigns', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.getCampaigns);
router.post('/campaigns', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.createCampaign);
router.get('/campaigns/:id', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.getCampaignById);
router.delete('/campaigns/:id', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.deleteCampaign);

// Items para impresión de stickers / exportación / edición y limpieza de registros
router.get('/campaigns/:campaign_id/items', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.getCampaignItems);
router.put('/items/:id', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.updateItemRecord);
router.delete('/items/:id', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.deleteItemRecord);

// Asignación de Staff a campañas
router.post('/campaigns/:campaign_id/assign-staff', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.assignStaff);

// Centro de Mensajes Masivos KAI (exclusivo Admin y Organizador — nunca Staff)
router.get('/campaigns/:campaign_id/messaging', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.getCampaignMessaging);
router.put('/campaigns/:campaign_id/messaging', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.saveCampaignMessaging);
router.post('/campaigns/:campaign_id/messaging/send', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.sendCampaignMessaging);

// Campañas disponibles para el Staff logueado
router.get('/staff/campaigns', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.getStaffCampaigns);

// Rutas de Operación (Escáner y Registro)
router.get('/item/lookup', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.lookupItem);
router.post('/dispatch', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.dispatchItems);
router.post('/receive', authMiddleware, roleMiddleware(['admin', 'organizer', 'staff']), logisticsController.receiveItem);

// Ruta de Métricas, Reporte de Cuadre y Campaña Pública (Dashboard / Pantalla en Vivo)
router.get('/campaigns/:campaign_id/reconciliation-report', authMiddleware, roleMiddleware(['admin', 'organizer']), logisticsController.getReconciliationReport);
router.get('/metrics/:campaign_id', logisticsController.getMetrics);
router.get('/public/campaign/:id', logisticsController.getPublicCampaign);

module.exports = router;
