import express from 'express';
import { 
  getStats, 
  getChartData,
  getExpensesByCategory,
  getIncomeByCategory,
  createTransaction, 
  getHistory, 
  updateTransaction,
  getGoal, 
  setGoal,
  getSettings,
  updateSettings,
  uploadExpenseReceipt,
  getExpenseReceiptUrl,
  getYopackApiKey,
  generateYopackApiKey,
  revokeYopackApiKey,
  generateInvoiceNumber,
  generateQuoteNumber,
  suggestQuotePrestations,
  invoiceTransaction,
  generateInvoicePDF,
  getInvoiceFormData,
  getQuoteFormData,
  getTransaction,
  deleteTransaction,
  postTransactionAccounting,
  deleteQuote,
  acceptQuote,
  duplicateQuote,
  finalizeQuote
} from '../controllers/financeController.js';
import { uploadReceiptMiddleware } from '../middleware/uploadReceipt.js';

const router = express.Router();

router.get('/stats', getStats);
router.get('/chart', getChartData);
router.get('/expenses-by-category', getExpensesByCategory);
router.get('/income-by-category', getIncomeByCategory);
router.post('/', createTransaction);
router.post('/:id/post-accounting', postTransactionAccounting);
router.get('/history', getHistory);
router.get('/goal', getGoal);
router.post('/goal', setGoal);
router.get('/settings', getSettings);
router.put('/settings', updateSettings);
router.get('/yopack-api-key', getYopackApiKey);
router.post('/yopack-api-key', generateYopackApiKey);
router.delete('/yopack-api-key', revokeYopackApiKey);
router.get('/invoice-number', generateInvoiceNumber);
router.get('/quote-number', generateQuoteNumber);
router.post('/quotes/suggest-prestations', suggestQuotePrestations);
router.post('/quotes/:id/accept', acceptQuote);
router.post('/quotes/:id/duplicate', duplicateQuote);
router.post('/quotes/:id/finalize', finalizeQuote);
router.delete('/quotes/:id', deleteQuote);
router.post('/attachments', uploadReceiptMiddleware, uploadExpenseReceipt);
router.get('/:id/attachment', getExpenseReceiptUrl);
router.post('/:id/invoice', invoiceTransaction);
router.get('/:id/pdf', generateInvoicePDF);
router.get('/:id/invoice-data', getInvoiceFormData);
router.get('/:id/quote-data', getQuoteFormData);
router.put('/:id', updateTransaction);
router.get('/:id', getTransaction);
router.delete('/:id', deleteTransaction);

export default router;
