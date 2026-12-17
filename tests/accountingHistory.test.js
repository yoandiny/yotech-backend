import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

let container;
let pool;
let AccountingModel;
let accountingHistory;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  AccountingModel = (await import('../src/models/accountingModel.js')).AccountingModel;
  accountingHistory = await import('../src/services/accountingHistory.js');
  await AccountingModel.ensure();
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

const accountsByCode = async () => {
  const accounts = await AccountingModel.listAccounts({ postable: true });
  return Object.fromEntries(accounts.map((account) => [account.code, account]));
};

const journalByCode = async (code) => {
  const journals = await AccountingModel.listJournals();
  return journals.find((journal) => journal.code === code);
};

test('écriture de trésorerie : transaction d’historique créée une seule fois', async () => {
  const byCode = await accountsByCode();
  const journal = await journalByCode('CAI');

  const draft = await AccountingModel.saveDraft({
    journal_id: journal.id,
    entry_date: '2026-11-29',
    label: 'Achat de fournitures payé en espèces',
    source_type: 'ai_assistant',
    lines: [
      { account_id: byCode['606'].id, debit: 100000, credit: 0, label: 'Fournitures' },
      { account_id: byCode['531'].id, debit: 0, credit: 100000, label: 'Règlement espèces' }
    ],
    history: {
      required: true,
      impact: 'cash',
      reason: 'Paiement réel en espèces.',
      transaction: {
        type: 'dépense',
        category: 'Fournitures',
        description: 'Achat de fournitures de bureau',
        amount: 100000,
        tax_amount: 0,
        total_amount: 100000,
        payment_method: 'cash',
        cash_account_code: '531'
      }
    }
  }, null);

  assert.equal(draft.history_required, true);
  assert.equal(draft.history_impact, 'cash');
  assert.equal(draft.history_status, 'pending');

  const posted = await AccountingModel.postEntry(draft.id, null);
  assert.equal(posted.status, 'posted');

  const synced = await accountingHistory.syncEntryHistory(posted, { actorId: null });
  assert.ok(synced.transaction, synced.history_error);
  assert.equal(synced.transaction.type_transaction, 'dépense');
  assert.equal(synced.transaction.category, 'Fournitures');
  assert.equal(Number(synced.transaction.total_amount), 100000);
  assert.equal(Number(synced.transaction.accounting_entry_id), Number(posted.id));
  assert.equal(synced.transaction.accounting_source, 'accounting-entry');
  assert.equal(synced.transaction.auto_post, false);
  assert.equal(synced.entry.history_status, 'created');
  assert.equal(String(synced.entry.history_transaction_id), String(synced.transaction.id));

  // Idempotence : un second passage ne duplique pas la transaction.
  const again = await accountingHistory.syncEntryHistory(posted, { actorId: null });
  assert.equal(again.transaction.id, synced.transaction.id);
  const count = await pool.query(
    'SELECT COUNT(*)::int AS n FROM finances WHERE accounting_entry_id = $1',
    [posted.id]
  );
  assert.equal(count.rows[0].n, 1);

  // Contre-passation : la transaction d'historique est archivée.
  const archived = await accountingHistory.archiveEntryHistory(posted);
  assert.equal(archived.archived, true);
  assert.equal(archived.accounting_status, 'reversed');
});

test('l’identifiant de transaction est stocké en texte (compatible UUID)', async () => {
  const column = await pool.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'accounting_entries' AND column_name = 'history_transaction_id'`
  );
  assert.equal(column.rows[0]?.data_type, 'character varying');
});

test('écriture sans flux de trésorerie : aucune transaction d’historique', async () => {
  const byCode = await accountsByCode();
  const journal = await journalByCode('VTE');

  const invoice = await AccountingModel.saveDraft({
    journal_id: journal.id,
    entry_date: '2026-11-29',
    label: 'Facture client F-001',
    source_type: 'ai_assistant',
    lines: [
      { account_id: byCode['411'].id, debit: 120000, credit: 0, label: 'Client' },
      { account_id: byCode['706'].id, debit: 0, credit: 100000, label: 'Prestations' },
      { account_id: byCode['4457'].id, debit: 0, credit: 20000, label: 'TVA collectée' }
    ],
    history: {
      required: false,
      impact: 'none',
      reason: 'Facture émise, sans encaissement.',
      transaction: null
    }
  }, null);

  assert.equal(invoice.history_required, false);
  assert.equal(invoice.history_status, 'none');

  const posted = await AccountingModel.postEntry(invoice.id, null);
  const synced = await accountingHistory.syncEntryHistory(posted, { actorId: null });
  assert.equal(synced.transaction, null);

  const count = await pool.query(
    'SELECT COUNT(*)::int AS n FROM finances WHERE accounting_entry_id = $1',
    [posted.id]
  );
  assert.equal(count.rows[0].n, 0);
});

test('écriture de trésorerie sans payload : la transaction est déduite des lignes', async () => {
  const byCode = await accountsByCode();
  const journal = await journalByCode('BQ');

  const draft = await AccountingModel.saveDraft({
    journal_id: journal.id,
    entry_date: '2026-11-29',
    label: 'Encaissement client',
    source_type: 'ai_assistant',
    lines: [
      { account_id: byCode['512'].id, debit: 80000, credit: 0, label: 'Banque' },
      { account_id: byCode['706'].id, debit: 0, credit: 80000, label: 'Prestations' }
    ],
    history: {
      required: true,
      impact: 'cash',
      reason: 'Encaissement réel sur le compte bancaire.'
    }
  }, null);

  const posted = await AccountingModel.postEntry(draft.id, null);
  const synced = await accountingHistory.syncEntryHistory(posted, { actorId: null });
  assert.ok(synced.transaction, synced.history_error);
  assert.equal(synced.transaction.type_transaction, 'revenu');
  assert.equal(Number(synced.transaction.total_amount), 80000);
  assert.equal(synced.transaction.payment_method, 'transfer');
});
