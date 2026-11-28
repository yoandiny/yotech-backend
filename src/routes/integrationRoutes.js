import express from 'express';
import { getLastInvoiceNumber, postYopackTransaction } from '../controllers/yopackController.js';
import { requireApiKey } from '../middleware/apiKey.js';

const router = express.Router();
const requireYopackKey = requireApiKey('YOPACK_API_KEY');

// Intégration YoPack — dernier numéro de facture et écritures de trésorerie.
router.get('/yopack/invoice-number/last', requireYopackKey, getLastInvoiceNumber);
router.post('/yopack/transactions', requireYopackKey, postYopackTransaction);

export default router;
