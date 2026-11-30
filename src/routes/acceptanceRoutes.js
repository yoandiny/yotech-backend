import express from 'express';
import { AcceptanceController } from '../controllers/acceptanceController.js';

const router = express.Router();

// Routes publiques (client) — accessibles sans authentification.
router.get('/public/:token', AcceptanceController.publicShow);
router.post('/public/:token/accept', AcceptanceController.publicAccept);
router.post('/public/:token/refuse', AcceptanceController.publicRefuse);
router.post('/public/:token/sign', AcceptanceController.publicSign);

// Routes internes (ERP).
router.post('/', AcceptanceController.createLink);
router.get('/source/:sourceType/:sourceId', AcceptanceController.getBySource);

export default router;
