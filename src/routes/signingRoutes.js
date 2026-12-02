import express from 'express';
import { SigningController } from '../controllers/signingController.js';

const router = express.Router();

router.get('/config', SigningController.config);
router.get('/inbox', SigningController.inbox);
router.post('/', SigningController.create);
router.post('/webhook', SigningController.webhook);
router.get('/public/:token', SigningController.publicShow);
router.post('/public/:token/completed', SigningController.publicCompleted);
router.get('/source/:sourceType/:sourceId', SigningController.getBySource);
router.get('/:id', SigningController.getById);
router.post('/:id/refresh', SigningController.refresh);
router.post('/:id/completed', SigningController.markCompleted);

export default router;
