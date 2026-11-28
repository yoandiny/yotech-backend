import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

let container;
let pool;
let AccountingModel;
let postYopackEvent;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  AccountingModel = (await import('../src/models/accountingModel.js')).AccountingModel;
  postYopackEvent = (await import('../src/services/yopackIntegration.js')).postYopackEvent;
  await AccountingModel.ensure();
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

test('intégration YoPack : encaissement et paiement agent comptabilisés, idempotents', async () => {
  const paymentEvent = {
    event_id: 'payment:test-0001',
    event_type: 'PAYMENT_RECEIVED',
    occurred_at: new Date().toISOString(),
    amount: 150000,
    currency: 'MGA',
    reference: 'PAY-TEST-0001',
    invoice_number: 'YP-INV-0001',
    payment_method: 'ORANGE_MONEY',
    client_name: 'Client YoPack',
    client_email: 'client@yopack.test',
    client_phone: '0340000000'
  };

  const payment = await postYopackEvent(paymentEvent);
  assert.equal(payment.duplicate, false);
  assert.equal(payment.transaction.type_transaction, 'revenu');
  assert.equal(payment.transaction.category, 'YoPack');
  assert.equal(payment.transaction.external_source, 'yopack');
  assert.equal(payment.transaction.external_id, 'payment:test-0001');
  assert.equal(payment.entry.status, 'posted');
  assert.deepEqual(payment.entry.lines.map((line) => line.account_code).sort(), ['5172', '706']);

  const duplicate = await postYopackEvent(paymentEvent);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.entry.id, payment.entry.id);

  const mvolaPayment = await postYopackEvent({
    event_id: 'payment:test-0002',
    event_type: 'PAYMENT_RECEIVED',
    occurred_at: new Date().toISOString(),
    amount: 25000,
    currency: 'MGA',
    reference: 'PAY-TEST-0002',
    payment_method: 'MVOLA',
    client_name: 'Client Mvola'
  });
  assert.equal(mvolaPayment.duplicate, false);
  assert.deepEqual(mvolaPayment.entry.lines.map((line) => line.account_code).sort(), ['5171', '706']);

  const payout = await postYopackEvent({
    event_id: 'payout:test-0001',
    event_type: 'AGENT_PAYOUT',
    occurred_at: new Date().toISOString(),
    amount: 50000,
    currency: 'MGA',
    reference: 'PAYOUT-TEST-0001',
    agent_name: 'Agent Test',
    original_amount: 100,
    original_currency: 'CNY',
    fx_rate: 500
  });
  assert.equal(payout.duplicate, false);
  assert.equal(payout.transaction.type_transaction, 'dépense');
  assert.equal(payout.transaction.category, 'Agents YoPack');
  assert.deepEqual(payout.entry.lines.map((line) => line.account_code).sort(), ['517', '622']);

  const bankPayout = await postYopackEvent({
    event_id: 'payout:test-0002',
    event_type: 'AGENT_PAYOUT',
    occurred_at: new Date().toISOString(),
    amount: 30000,
    currency: 'MGA',
    reference: 'PAYOUT-TEST-0002',
    agent_name: 'Agent Banque',
    payment_method: 'transfer'
  });
  assert.equal(bankPayout.duplicate, false);
  assert.deepEqual(bankPayout.entry.lines.map((line) => line.account_code).sort(), ['512', '622']);

  const cashAccounts = await AccountingModel.listCashAccounts();
  const providerCash = cashAccounts.find((account) => account.account_code === '517');
  assert.ok(providerCash);
  assert.equal(providerCash.name, 'Autres organismes financiers');
  assert.equal(providerCash.kind, 'other');

  const mvolaCash = cashAccounts.find((account) => account.account_code === '5171');
  assert.ok(mvolaCash);
  assert.equal(mvolaCash.name, 'Mvola');
  assert.equal(mvolaCash.kind, 'mobile');

  const orangeCash = cashAccounts.find((account) => account.account_code === '5172');
  assert.ok(orangeCash);
  assert.equal(orangeCash.name, 'Orange Money');
  assert.equal(orangeCash.kind, 'mobile');

  const count = await pool.query(
    `SELECT COUNT(*)::int AS n FROM finances WHERE external_source = 'yopack'`
  );
  assert.equal(count.rows[0].n, 4);
});
