import express from 'express';
import { ExpenseReportController } from '../controllers/expenseReportController.js';

const router = express.Router();

router.get('/stats', ExpenseReportController.getStats);
router.get('/managers', ExpenseReportController.listManagers);
router.get('/', ExpenseReportController.getAll);
router.post('/', ExpenseReportController.create);
router.post('/:id/sign', ExpenseReportController.requestSignature);
router.get('/:id/receipt-url', ExpenseReportController.getReceiptUrl);
router.get('/:id', ExpenseReportController.getById);
router.put('/:id', ExpenseReportController.update);
router.post('/:id/status', ExpenseReportController.setStatus);
router.delete('/:id', ExpenseReportController.remove);

export default router;
