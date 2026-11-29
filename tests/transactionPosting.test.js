import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';
import { AccountingError } from '../src/services/accountingEngine.js';
import { setDeepSeekTransport } from '../src/services/deepseek.js';

let container;
let pool;
let AccountingModel;
let FinanceModel;
let posting;

const insertFinance = async ({ description, amount, type, category, paymentMethod = null }) => {
  const result = await pool.query(
    `INSERT INTO finances (
       description, amount, type_transaction, date_transaction, category, total_amount, payment_method
     )
     VALUES ($1,$2,$3,CURRENT_DATE,$4,$2,$5) RETURNING *`,
    [description, amount, type, category, paymentMethod]
  );
  return result.rows[0];
};

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  AccountingModel = (await import('../src/models/accountingModel.js')).AccountingModel;
  FinanceModel = (await import('../src/models/financeModel.js')).FinanceModel;
  posting = await import('../src/services/transactionPosting.js');
  await AccountingModel.ensure();
  await pool.query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

test('recette et dépense auto-comptabilisées, manuel, doublon et config incomplète', async () => {
  const income = await insertFinance({
    description: 'Prestation web',
    amount: 100000,
    type: 'revenu',
    category: 'Développement Web'
  });
  const postedIncome = await posting.syncFinanceAccounting(income, { autoPost: true });
  assert.equal(postedIncome.accounting_status, 'posted');
  assert.ok(postedIncome.accounting_entry_id);
  const entry = await AccountingModel.getEntry(postedIncome.accounting_entry_id);
  assert.equal(entry.status, 'posted');
  assert.equal(Number(entry.totals.debit), Number(entry.totals.credit));

  await assert.rejects(
    () => posting.postFinanceTransaction(postedIncome, {}),
    AccountingError
  );

  const expense = await insertFinance({
    description: 'Achat fournitures',
    amount: 50000,
    type: 'dépense',
    category: 'Fournitures & Consommables'
  });
  const postedExpense = await posting.syncFinanceAccounting(expense, { autoPost: true });
  assert.equal(postedExpense.accounting_status, 'posted');

  const manual = await insertFinance({
    description: 'À saisir plus tard',
    amount: 1000,
    type: 'revenu',
    category: 'Autre'
  });
  const unposted = await posting.syncFinanceAccounting(manual, { autoPost: false });
  assert.equal(unposted.accounting_status, 'unposted');
  assert.equal(unposted.auto_post, false);

  const broken = await insertFinance({
    description: 'Montant invalide',
    amount: 0,
    type: 'revenu',
    category: 'Autre'
  });
  const failed = await posting.syncFinanceAccounting(broken, { autoPost: true });
  assert.equal(failed.accounting_status, 'error');
  assert.ok(failed.accounting_error);
});

const mockDeepSeek = (payload) => {
  process.env.DEEPSEEK_API_KEY = 'test-key';
  process.env.ACCOUNTING_AI = 'true';
  setDeepSeekTransport(async () => ({
    ok: true,
    async json() {
      return { choices: [{ message: { content: JSON.stringify(payload) } }] };
    }
  }));
};

test('DeepSeek propose les comptes, sinon repli sur la règle', async () => {
  mockDeepSeek({
    journal_code: 'BQ',
    rationale: 'Vente de services informatiques',
    lines: [
      { account_code: '512', debit: 77000, credit: 0, label: 'Banque' },
      { account_code: '706', debit: 0, credit: 77000, label: 'Prestations de services' }
    ]
  });
  const income = await insertFinance({
    description: 'Audit applicatif',
    amount: 77000,
    type: 'revenu',
    category: 'Développement Web'
  });
  const posted = await posting.syncFinanceAccounting(income, { autoPost: true });
  assert.equal(posted.accounting_status, 'posted');
  assert.equal(posted.accounting_source, 'ai');
  const entry = await AccountingModel.getEntry(posted.accounting_entry_id);
  const codes = entry.lines.map((line) => line.account_code).sort();
  assert.deepEqual(codes, ['512', '706']);

  mockDeepSeek({ lines: [{ account_code: '999', debit: 25000, credit: 0 }] });
  const fallback = await insertFinance({
    description: 'Prestation web',
    amount: 25000,
    type: 'revenu',
    category: 'Développement Web'
  });
  const postedFallback = await posting.syncFinanceAccounting(fallback, { autoPost: true });
  assert.equal(postedFallback.accounting_status, 'posted');
  assert.equal(postedFallback.accounting_source, 'rule');

  setDeepSeekTransport(null);
  delete process.env.DEEPSEEK_API_KEY;
});

test('acompte devis : débit du moyen de paiement, crédit 4191', async () => {
  const cashAccounts = await AccountingModel.listCashAccounts();
  const bank = cashAccounts.find((item) => item.kind === 'bank');
  assert.ok(bank);

  const receipt = await insertFinance({
    description: 'Acompte 30% devis DEV-1 — Site vitrine',
    amount: 30000,
    type: 'revenu',
    category: 'Développement Web'
  });
  const posted = await posting.postQuoteReceipt(receipt, { cashAccountId: bank.id });
  assert.equal(posted.accounting_status, 'posted');
  const entry = await AccountingModel.getEntry(posted.accounting_entry_id);
  const codes = entry.lines.map((line) => line.account_code).sort();
  assert.deepEqual(codes, ['4191', '512']);
  const debitLine = entry.lines.find((line) => Number(line.debit) > 0);
  assert.equal(debitLine.account_code, '512');

  await assert.rejects(
    () => posting.resolveQuoteReceiptPlan(receipt, null),
    AccountingError
  );
});

test('méthode de paiement : le compte de trésorerie suit Espèce, Virement, Mvola et Orange Money', async () => {
  const cases = [
    { label: 'Espèce', method: 'cash', code: '531' },
    { label: 'Virement', method: 'transfer', code: '512' },
    { label: 'Mvola', method: 'mvola', code: '5171' },
    { label: 'Orange Money', method: 'orange_money', code: '5172' }
  ];

  for (const item of cases) {
    const transaction = await insertFinance({
      description: `Prestation ${item.label}`,
      amount: 10000,
      type: 'revenu',
      category: 'Développement Web',
      paymentMethod: item.method
    });
    const posted = await posting.syncFinanceAccounting(transaction, { autoPost: true });
    assert.equal(posted.accounting_status, 'posted');
    const entry = await AccountingModel.getEntry(posted.accounting_entry_id);
    const cashLine = entry.lines.find((line) => Number(line.debit) > 0);
    assert.equal(cashLine.account_code, item.code);
  }
});

test('la méthode de paiement est enregistrée lors de la modification d’une transaction', async () => {
  const transaction = await insertFinance({
    description: 'Paiement initial',
    amount: 5000,
    type: 'revenu',
    category: 'Développement Web',
    paymentMethod: 'cash'
  });

  const updated = await FinanceModel.updateTransaction(transaction.id, {
    description: 'Paiement via Mvola',
    amount: 5000,
    type: 'revenu',
    date: new Date().toISOString().slice(0, 10),
    category: 'Développement Web',
    payment_method: 'mvola',
    currency: 'MGA',
    is_invoice: false
  });

  assert.equal(updated.payment_method, 'mvola');
});

test('justificatif de dépense : stockage des métadonnées et suppression logique', async () => {
  const base = {
    description: 'Achat de fournitures',
    amount: 12000,
    type: 'dépense',
    date: new Date().toISOString().slice(0, 10),
    category: 'Fournitures & Consommables',
    payment_method: 'cash',
    currency: 'MGA',
    is_invoice: false
  };

  const created = await FinanceModel.addTransaction({
    ...base,
    justificatif: {
      key: 'expenses/2026/11/facture.pdf',
      name: 'facture.pdf',
      mime: 'application/pdf',
      size: 2048,
      url: 'https://s3.example/expired'
    }
  });
  assert.equal(created.justificatif.key, 'expenses/2026/11/facture.pdf');
  assert.equal(created.justificatif.name, 'facture.pdf');
  assert.equal(created.justificatif.url, undefined);

  const updated = await FinanceModel.updateTransaction(created.id, {
    ...base,
    justificatif: { key: 'expenses/2026/11/facture-2.pdf', name: 'facture-2.pdf', mime: 'application/pdf', size: 4096 }
  });
  assert.equal(updated.justificatif.key, 'expenses/2026/11/facture-2.pdf');

  const cleared = await FinanceModel.updateTransaction(created.id, { ...base, justificatif: null });
  assert.equal(cleared.justificatif, null);
});
