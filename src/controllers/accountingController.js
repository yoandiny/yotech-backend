import { AccountingModel } from '../models/accountingModel.js';
import { AccountingError } from '../services/accountingEngine.js';
import { accountingAiStatus, previewPostingSuggestion } from '../services/accountSuggestion.js';
import { draftJournalEntries } from '../services/journalDrafting.js';
import { migrateToCompany } from '../services/companyMigration.js';
import { archiveEntryHistory, syncEntryHistory } from '../services/accountingHistory.js';
import { buildStatementsWorkbook } from '../services/statementsWorkbook.js';

const handle = (fn) => async (req, res) => {
  try {
    const data = await fn(req);
    res.json(data);
  } catch (error) {
    if (error instanceof AccountingError || error.status) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    console.error('Accounting error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const actorId = (req) => req.actor?.id || null;

export const AccountingController = {
  bootstrap: handle((req) => AccountingModel.bootstrap()),
  dashboard: handle(() => AccountingModel.dashboard()),

  listAccounts: handle((req) => AccountingModel.listAccounts(req.query)),
  createAccount: handle((req) => AccountingModel.createAccount(req.body)),
  updateAccount: handle((req) => AccountingModel.updateAccount(req.params.id, req.body)),

  listJournals: handle(() => AccountingModel.listJournals()),
  upsertJournal: handle((req) => AccountingModel.upsertJournal(req.body)),

  listPeriods: handle(() => AccountingModel.listPeriods()),
  createPeriod: handle((req) => AccountingModel.createPeriod(req.body)),
  updatePeriodStatus: handle((req) => AccountingModel.updatePeriodStatus(req.params.id, req.body.status, actorId(req))),

  listParties: handle(() => AccountingModel.listParties()),
  createSupplier: handle((req) => AccountingModel.createSupplier(req.body)),

  listCashAccounts: handle(() => AccountingModel.listCashAccounts()),
  upsertCashAccount: handle((req) => AccountingModel.upsertCashAccount(req.body)),

  listEntries: handle((req) => AccountingModel.listEntries(req.query)),
  listEntryLines: handle((req) => AccountingModel.listEntryLines(req.query)),
  getEntry: handle(async (req) => {
    const entry = await AccountingModel.getEntry(req.params.id);
    if (!entry) {
      const error = new AccountingError('Écriture introuvable.', 404);
      throw error;
    }
    return entry;
  }),
  saveDraft: handle((req) => AccountingModel.saveDraft({ ...req.body, id: req.body.id || req.params.id }, actorId(req))),
  postEntry: handle(async (req) => {
    const entry = await AccountingModel.postEntry(req.params.id, actorId(req));
    const synced = await syncEntryHistory(entry, { actorId: actorId(req) });
    return { ...synced.entry, history_transaction: synced.transaction, history_error: synced.history_error || null };
  }),
  recordEntryHistory: handle(async (req) => {
    const entry = await AccountingModel.getEntry(req.params.id);
    if (!entry) throw new AccountingError('Écriture introuvable.', 404);
    const synced = await syncEntryHistory(entry, { actorId: actorId(req) });
    if (synced.history_failed) throw new AccountingError(synced.history_error, 422);
    return { ...synced.entry, history_transaction: synced.transaction };
  }),
  reverseEntry: handle(async (req) => {
    const original = await AccountingModel.getEntry(req.params.id);
    const reversal = await AccountingModel.reverseEntry(req.params.id, actorId(req), req.body || {});
    if (original) await archiveEntryHistory(original);
    return reversal;
  }),
  deleteDraft: handle(async (req) => {
    await AccountingModel.deleteDraft(req.params.id);
    return { ok: true };
  }),

  journalBook: handle((req) => AccountingModel.journalBook(req.query)),
  ledger: handle((req) => AccountingModel.ledger(req.query)),
  trialBalance: handle((req) => AccountingModel.trialBalance(req.query)),
  statements: handle((req) => AccountingModel.statements(req.query)),
  statementsExport: async (req, res) => {
    try {
      const statements = await AccountingModel.statements(req.query);
      const buffer = buildStatementsWorkbook(statements);
      const from = statements?.period?.from || 'debut';
      const to = statements?.period?.to || 'fin';
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="etats-financiers-${from}_${to}.xlsx"`
      );
      res.setHeader('Content-Length', buffer.length);
      res.send(buffer);
    } catch (error) {
      if (error instanceof AccountingError || error.status) {
        return res.status(error.status || 400).json({ error: error.message });
      }
      console.error('Statements export error:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },
  auxiliary: handle((req) => AccountingModel.auxiliaryBalance(req.query)),
  treasury: handle((req) => AccountingModel.treasury(req.query)),
  listPostingRules: handle(() => AccountingModel.listPostingRules()),
  upsertPostingRule: handle((req) => AccountingModel.upsertPostingRule(req.body)),
  pendingTransactions: handle(() => AccountingModel.pendingFinanceTransactions()),
  aiStatus: handle(() => accountingAiStatus()),
  suggestPosting: handle((req) => previewPostingSuggestion(req.body || {})),
  draftEntries: handle((req) => draftJournalEntries(req.body || {})),
  migrateToCompany: handle((req) => migrateToCompany({ ...req.body, actorId: actorId(req) }))
};
