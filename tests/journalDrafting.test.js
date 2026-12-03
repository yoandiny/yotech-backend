import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';
import { AccountingError } from '../src/services/accountingEngine.js';
import { setDeepSeekTransport } from '../src/services/deepseek.js';

let container;
let pool;
let AccountingModel;
let draftJournalEntries;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  AccountingModel = (await import('../src/models/accountingModel.js')).AccountingModel;
  draftJournalEntries = (await import('../src/services/journalDrafting.js')).draftJournalEntries;
  await AccountingModel.ensure();
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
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

const validDraft = {
  entries: [
    {
      journal_code: 'CAI',
      entry_date: '2026-11-29',
      label: 'Achat de fournitures payé en espèces',
      reference: 'FOURN-001',
      lines: [
        { account_code: '606', debit: 100000, credit: 0, label: 'Fournitures' },
        { account_code: '531', debit: 0, credit: 100000, label: 'Règlement espèces' }
      ],
      transaction_history: {
        required: true,
        impact: 'cash',
        reason: 'Paiement réel en espèces.',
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
  ],
  rationale: 'Achat de fournitures réglé en caisse.'
};

test('rédaction IA : une ou plusieurs écritures valides et modifiables', async () => {
  mockDeepSeek(validDraft);

  const draft = await draftJournalEntries({
    description: 'Achat de fournitures 100000 Ar payé en espèces',
    date: '2026-11-29'
  });

  assert.equal(draft.entries.length, 1);
  assert.equal(draft.entries[0].journal_code, 'CAI');
  assert.equal(draft.entries[0].entry_date, '2026-11-29');
  assert.ok(draft.entries[0].journal_id);
  assert.deepEqual(
    draft.entries[0].lines.map((line) => line.account_code),
    ['606', '531']
  );
  assert.ok(draft.entries[0].lines.every((line) => line.account_id));
  assert.equal(draft.entries[0].totals.debit, 100000);
  assert.equal(draft.entries[0].totals.credit, 100000);
  assert.equal(draft.entries[0].history.required, true);
  assert.equal(draft.entries[0].history.impact, 'cash');
  assert.equal(draft.entries[0].history.transaction.type, 'dépense');
  assert.equal(draft.entries[0].history.transaction.total_amount, 100000);
  assert.equal(draft.entries[0].history.transaction.payment_method, 'cash');
  assert.equal(draft.model, process.env.DEEPSEEK_MODEL || 'deepseek-chat');

  mockDeepSeek({
    entries: [
      {
        journal_code: 'ACH',
        entry_date: '2026-11-29',
        label: 'Achat de fournitures (compte 604)',
        lines: [
          { account_code: '604', debit: 100000, credit: 0 },
          { account_code: '531', debit: 0, credit: 100000 }
        ]
      }
    ],
    rationale: 'Compte 604 demandé.'
  });

  const modified = await draftJournalEntries({
    description: 'Achat de fournitures 100000 Ar payé en espèces',
    date: '2026-11-29',
    previous: draft.entries,
    instruction: 'Utilise le compte 604 au lieu de 606.'
  });

  assert.equal(modified.entries[0].journal_code, 'ACH');
  assert.equal(modified.entries[0].lines[0].account_code, '604');

  setDeepSeekTransport(null);
  delete process.env.DEEPSEEK_API_KEY;
});

test('rédaction IA : distingue les écritures sans flux de trésorerie', async () => {
  mockDeepSeek({
    entries: [
      {
        journal_code: 'VTE',
        entry_date: '2026-11-29',
        label: 'Facture client n° F-001',
        lines: [
          { account_code: '411', debit: 120000, credit: 0 },
          { account_code: '706', debit: 0, credit: 100000 },
          { account_code: '4457', debit: 0, credit: 20000 }
        ]
      }
    ]
  });

  const invoice = await draftJournalEntries({
    description: 'Facture client 120000 Ar TTC, TVA 20 %',
    date: '2026-11-29'
  });
  // Aucune ligne de trésorerie : pas de transaction d'historique.
  assert.equal(invoice.entries[0].history.required, false);
  assert.equal(invoice.entries[0].history.impact, 'none');
  assert.equal(invoice.entries[0].history.transaction, null);

  mockDeepSeek({
    entries: [
      {
        journal_code: 'OD',
        entry_date: '2026-11-29',
        label: 'Dotation aux amortissements',
        lines: [
          { account_code: '681', debit: 50000, credit: 0 },
          { account_code: '281', debit: 0, credit: 50000 }
        ],
        transaction_history: {
          required: false,
          impact: 'result',
          reason: 'Charge calculée sans mouvement de trésorerie.'
        }
      }
    ]
  });

  const depreciation = await draftJournalEntries({
    description: 'Dotation aux amortissements de 50000 Ar',
    date: '2026-11-29'
  });
  assert.equal(depreciation.entries[0].history.required, false);
  assert.equal(depreciation.entries[0].history.impact, 'result');
  assert.match(depreciation.entries[0].history.reason, /trésorerie/);

  setDeepSeekTransport(null);
  delete process.env.DEEPSEEK_API_KEY;
});

test('rédaction IA : refuse une date hors exercice ouvert', async () => {
  mockDeepSeek({
    entries: [
      {
        journal_code: 'CAI',
        entry_date: '2020-01-15',
        label: 'Date hors exercice',
        lines: [
          { account_code: '606', debit: 1000, credit: 0 },
          { account_code: '531', debit: 0, credit: 1000 }
        ]
      }
    ]
  });

  await assert.rejects(
    () => draftJournalEntries({ description: 'Test date hors exercice', date: '2026-11-29' }),
    (error) => error instanceof AccountingError && /aucun exercice ouvert/.test(error.message)
  );

  setDeepSeekTransport(null);
  delete process.env.DEEPSEEK_API_KEY;
});

test('rédaction IA : refuse un compte inconnu et une écriture déséquilibrée', async () => {
  mockDeepSeek({
    entries: [
      {
        journal_code: 'CAI',
        entry_date: '2026-11-29',
        label: 'Compte inconnu',
        lines: [
          { account_code: '99999', debit: 1000, credit: 0 },
          { account_code: '531', debit: 0, credit: 1000 }
        ]
      }
    ]
  });

  await assert.rejects(
    () => draftJournalEntries({ description: 'Test compte invalide', date: '2026-11-29' }),
    AccountingError
  );

  mockDeepSeek({
    entries: [
      {
        journal_code: 'CAI',
        entry_date: '2026-11-29',
        label: 'Déséquilibrée',
        lines: [
          { account_code: '606', debit: 1000, credit: 0 },
          { account_code: '531', debit: 0, credit: 900 }
        ]
      }
    ]
  });

  await assert.rejects(
    () => draftJournalEntries({ description: 'Test déséquilibre', date: '2026-11-29' }),
    AccountingError
  );

  setDeepSeekTransport(null);
  delete process.env.DEEPSEEK_API_KEY;
});
