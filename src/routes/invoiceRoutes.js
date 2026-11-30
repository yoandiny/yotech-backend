import express from 'express';
import { InvoiceController } from '../controllers/invoiceController.js';

const router = express.Router();

router.get('/number', InvoiceController.getNumber);
router.get('/', InvoiceController.getAll);
router.post('/', InvoiceController.create);
router.get('/:id/pdf-data', InvoiceController.getPdfData);
router.get('/:id', InvoiceController.getById);
router.put('/:id', InvoiceController.update);
router.post('/:id/status', InvoiceController.setStatus);
router.delete('/:id', InvoiceController.remove);

export default router;
