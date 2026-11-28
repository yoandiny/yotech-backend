import express from 'express';
import { getLastInvoiceNumber } from '../controllers/yopackController.js';

const router = express.Router();

// Intégration YoPack — dernier numéro de facture YoTech.
router.get('/yopack/invoice-number/last', getLastInvoiceNumber);

export default router;
