import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

let container;
let pool;
let FinanceModel;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  FinanceModel = (await import('../src/models/financeModel.js')).FinanceModel;
  await pool.query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`);
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

const insertInvoice = async ({ invoiceNumber, date, createdAt, archived = false, isInvoice = true }) => {
  await pool.query(
    `INSERT INTO finances (
       description, amount, total_amount, type_transaction, date_transaction,
       invoice_number, is_invoice, created_at, archived
     )
     VALUES ($1, $2, $2, 'revenu', $3, $4, $5, $6, $7)`,
    [`Facture ${invoiceNumber}`, 1000, date, invoiceNumber, isInvoice, createdAt, archived]
  );
};

test('dernier numéro de facture : dernière création, filtres période et archivage', async () => {
  await insertInvoice({ invoiceNumber: 'FAC-YT-202610-C01', date: '2026-10-19', createdAt: '2026-10-21 11:35:28', archived: true });
  await insertInvoice({ invoiceNumber: 'FAC-YT-202610-C02', date: '2026-10-16', createdAt: '2026-10-24 15:59:54', archived: true });
  await insertInvoice({ invoiceNumber: 'FAC-YT-202611-C01', date: '2026-11-10', createdAt: '2026-11-10 10:00:00', archived: false });
  await insertInvoice({ invoiceNumber: 'YP-INV-0001', date: '2026-11-28', createdAt: '2026-11-28 12:00:00', isInvoice: false });

  const last = await FinanceModel.getLastInvoiceNumber();
  assert.equal(last.invoice_number, 'FAC-YT-202611-C01');
  assert.equal(last.next_invoice_number, 'FAC-YT-202611-C02');
  assert.equal(last.archived, false);
  assert.equal(String(last.invoice_date).slice(0, 10), '2026-11-10');

  const october = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 10 });
  assert.equal(october.invoice_number, 'FAC-YT-202610-C02');
  assert.equal(october.next_invoice_number, 'FAC-YT-202610-C03');
  assert.equal(october.archived, true);

  const octoberActive = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 10, includeArchived: false });
  assert.equal(octoberActive, null);

  const november = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 11, includeArchived: false });
  assert.equal(november.invoice_number, 'FAC-YT-202611-C01');
});
