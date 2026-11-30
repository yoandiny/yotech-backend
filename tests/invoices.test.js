import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

test('factures : création autonome, paiement lié et statuts', async () => {
  await setupTestDb();
  const pool = (await import('../src/config/db.js')).default;
  await pool.query('ALTER TABLE finances ADD COLUMN IF NOT EXISTS client_id INTEGER');
  await pool.query('ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE');

  const { InvoiceModel } = await import('../src/models/invoiceModel.js');
  const { FinanceModel } = await import('../src/models/financeModel.js');

  const number = await FinanceModel.generateInvoiceNumber();
  const invoice = await InvoiceModel.create({
    invoice_number: number,
    description: 'Prestation test',
    amount: 1000,
    tax_rate: 20,
    client_name: 'Client Test',
    invoice_date: '2026-11-30'
  });

  assert.equal(Number(invoice.total_amount), 1200);
  assert.equal(invoice.status, 'draft');

  const nextNumber = await FinanceModel.generateInvoiceNumber();
  assert.notEqual(nextNumber, number);

  const transaction = await FinanceModel.addTransaction({
    description: 'Paiement facture',
    amount: 1200,
    type: 'revenu',
    date: '2026-11-30',
    invoice_id: invoice.id,
    client_name: 'Client Test'
  });
  assert.equal(Number(transaction.invoice_id), invoice.id);

  let refreshed = await InvoiceModel.refreshPaymentStatus(invoice.id);
  assert.equal(refreshed.status, 'paid');
  assert.equal(Number(refreshed.paid_amount), 1200);

  await pool.query('UPDATE finances SET invoice_id = NULL WHERE id = $1', [transaction.id]);
  refreshed = await InvoiceModel.refreshPaymentStatus(invoice.id);
  assert.equal(refreshed.status, 'sent');
  assert.equal(Number(refreshed.paid_amount), 0);

  const cancelled = await InvoiceModel.setStatus(invoice.id, 'cancelled');
  assert.equal(cancelled.status, 'cancelled');

  const quote = await FinanceModel.createQuote({
    description: 'Devis lié',
    amount: 500,
    tax_rate: 20,
    client_name: 'Client Devis',
    client_email: 'devis@example.com',
    quote_number: 'DEV-TEST-LINK',
    quote_status: 'accepted'
  });

  const invoiceFromQuote = await InvoiceModel.create({
    invoice_number: await FinanceModel.generateInvoiceNumber(),
    quote_id: quote.id
  });

  assert.equal(invoiceFromQuote.description, 'Devis lié');
  assert.equal(Number(invoiceFromQuote.amount), 500);
  assert.equal(Number(invoiceFromQuote.total_amount), 600);
  assert.equal(invoiceFromQuote.client_name, 'Client Devis');
  assert.equal(invoiceFromQuote.quote_number, 'DEV-TEST-LINK');
  assert.equal(Number(invoiceFromQuote.quote_id), Number(quote.id));
});
