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
  await insertInvoice({ invoiceNumber: 'FAC-YT-202610-001', date: '2026-10-19', createdAt: '2026-10-21 11:35:28', archived: true });
  await insertInvoice({ invoiceNumber: 'FAC-YT-202610-002', date: '2026-10-16', createdAt: '2026-10-24 15:59:54', archived: true });
  await insertInvoice({ invoiceNumber: 'FAC-YT-202611-001', date: '2026-11-10', createdAt: '2026-11-10 10:00:00', archived: false });
  await insertInvoice({ invoiceNumber: 'FAC-YT-202609-C01', date: '2026-09-05', createdAt: '2026-09-05 09:00:00', archived: false });
  await insertInvoice({ invoiceNumber: 'YP-INV-0001', date: '2026-11-28', createdAt: '2026-11-28 12:00:00', isInvoice: false });

  const last = await FinanceModel.getLastInvoiceNumber();
  assert.equal(last.invoice_number, 'FAC-YT-202611-001');
  assert.equal(last.next_invoice_number, 'FAC-YT-202611-002');
  assert.equal(last.archived, false);
  assert.equal(String(last.invoice_date).slice(0, 10), '2026-11-10');

  const october = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 10 });
  assert.equal(october.invoice_number, 'FAC-YT-202610-002');
  assert.equal(october.next_invoice_number, 'FAC-YT-202610-003');
  assert.equal(october.archived, true);

  const octoberActive = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 10, includeArchived: false });
  assert.equal(octoberActive, null);

  const november = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 11, includeArchived: false });
  assert.equal(november.invoice_number, 'FAC-YT-202611-001');

  const september = await FinanceModel.getLastInvoiceNumber({ year: 2026, month: 9, includeArchived: false });
  assert.equal(september.invoice_number, 'FAC-YT-202609-C01');
  assert.equal(september.next_invoice_number, 'FAC-YT-202609-002');

  // Nouvelle série : FAC-YT-AAAAMM-001 (sans « C », trois chiffres).
  const now = new Date();
  const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  assert.equal(await FinanceModel.generateInvoiceNumber(), `FAC-YT-${yearMonth}-001`);

  // Une facture de l'ancienne série (C01) est reprise sans conserver le « C ».
  await insertInvoice({
    invoiceNumber: `FAC-YT-${yearMonth}-C01`,
    date: now.toISOString().slice(0, 10),
    createdAt: now.toISOString()
  });
  assert.equal(await FinanceModel.generateInvoiceNumber(), `FAC-YT-${yearMonth}-002`);
});
