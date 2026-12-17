import { query } from '../config/db.js';
import { AccountingModel } from '../models/accountingModel.js';
import { AccountingError, money } from './accountingEngine.js';

// Marque les transactions créées depuis une écriture comptable, pour les
// distinguer de celles saisies dans le module Finances (qui génèrent l'écriture).
const ACCOUNTING_SOURCE = 'accounting-entry';
const HISTORY_TYPES = ['revenu', 'dépense', 'apport'];

let financeColumnsReady = false;

// Certaines bases anciennes (et la base de test) n'ont pas encore toutes les
// colonnes de la table finances. On les garantit avant l'insertion.
const ensureFinanceColumns = async () => {
  if (financeColumnsReady) return;
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS client_id INTEGER`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS cash_account_id INTEGER`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS accounting_status VARCHAR(20) DEFAULT 'unposted'`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS accounting_entry_id INTEGER`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS accounting_source VARCHAR(20)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS accounting_rationale TEXT`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS auto_post BOOLEAN DEFAULT TRUE`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS external_source VARCHAR(40)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS external_id VARCHAR(120)`);
  financeColumnsReady = true;
};

const dateString = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
};

const paymentMethodForCash = (cash) => {
  if (!cash) return null;
  if (cash.kind === 'cash') return 'cash';
  if (cash.kind === 'bank') return 'transfer';
  const name = String(cash.name || '').toLowerCase();
  if (name.includes('orange')) return 'orange_money';
  if (name.includes('mvola') || name.includes('m-vola')) return 'mvola';
  return null;
};

const linkedTransaction = async (entry) => {
  const result = await query(
    `SELECT * FROM finances
     WHERE accounting_entry_id = $1
       AND COALESCE(is_quote, FALSE) = FALSE
     ORDER BY id DESC
     LIMIT 1`,
    [entry.id]
  );
  return result.rows[0] || null;
};

const buildValues = (entry, cashAccounts) => {
  const payload = entry.history_payload && typeof entry.history_payload === 'object'
    ? entry.history_payload
    : {};
  const lines = Array.isArray(entry.lines) ? entry.lines : [];
  const cashIds = new Set(cashAccounts.map((cash) => Number(cash.account_id)));

  let debit = 0;
  let credit = 0;
  lines.forEach((line) => {
    if (!cashIds.has(Number(line.account_id))) return;
    debit = money(debit + Number(line.debit || 0));
    credit = money(credit + Number(line.credit || 0));
  });
  const net = money(debit - credit);
  const cashTotal = money(Math.abs(net));

  const signedLine = lines.find((line) => {
    if (!cashIds.has(Number(line.account_id))) return false;
    return net >= 0 ? Number(line.debit) > 0 : Number(line.credit) > 0;
  }) || lines.find((line) => cashIds.has(Number(line.account_id)));

  const cash = cashAccounts.find((item) => Number(item.id) === Number(payload.cash_account_id))
    || cashAccounts.find((item) => payload.cash_account_code
      && String(item.account_code) === String(payload.cash_account_code))
    || cashAccounts.find((item) => Number(item.account_id) === Number(signedLine?.account_id))
    || null;

  // Le flux de trésorerie des lignes est la référence ; le payload IA sert
  // seulement à préciser le HT, la TVA et la catégorie.
  let totalAmount = cashTotal > 0 ? cashTotal : money(payload.total_amount || payload.amount);
  if (!(totalAmount > 0)) {
    throw new AccountingError(
      'Impossible de déterminer le montant de la transaction : aucune ligne de trésorerie ni montant fourni.'
    );
  }

  let amount = money(payload.amount);
  if (!(amount > 0) || amount > totalAmount) amount = totalAmount;
  let taxAmount = money(payload.tax_amount);
  if (!(taxAmount >= 0) || money(amount + taxAmount) !== totalAmount) {
    taxAmount = money(totalAmount - amount);
  }

  const capitalLine = lines.find(
    (line) => String(line.account_code) === '101' && Number(line.credit) > 0
  );
  let type = HISTORY_TYPES.includes(payload.type) ? payload.type : null;
  if (!type) {
    if (capitalLine) type = 'apport';
    else type = net > 0 ? 'revenu' : 'dépense';
  }

  const clientLine = lines.find(
    (line) => line.party_type === 'client' && Number(line.party_id) > 0
  );

  return {
    description: String(payload.description || entry.label || 'Transaction').slice(0, 500),
    amount,
    totalAmount,
    taxAmount,
    type,
    date: dateString(entry.entry_date),
    category: payload.category ? String(payload.category).slice(0, 100) : null,
    paymentMethod: payload.payment_method || paymentMethodForCash(cash),
    cashAccountId: cash?.id || null,
    clientId: clientLine ? Number(clientLine.party_id) : null,
    rationale: entry.history_reason || payload.reason || null
  };
};

const markEntry = async (entryId, { status, transactionId, error }) => {
  await query(
    `UPDATE accounting_entries SET
       history_status = $1,
       history_transaction_id = COALESCE($2, history_transaction_id),
       history_error = $3
     WHERE id = $4`,
    [status, transactionId || null, error || null, entryId]
  );
  return AccountingModel.getEntry(entryId);
};

export const recordEntryTransaction = async (entry, actorId = null) => {
  if (!entry) return { entry: null, transaction: null };
  if (!entry.history_required) {
    if (entry.history_status && entry.history_status !== 'none') {
      await markEntry(entry.id, { status: 'none' });
      return { entry: await AccountingModel.getEntry(entry.id), transaction: null };
    }
    return { entry, transaction: null };
  }
  if (entry.status !== 'posted' && entry.status !== 'locked') {
    throw new AccountingError(
      'L’écriture doit être comptabilisée avant d’être reprise dans l’historique des transactions.',
      409
    );
  }

  await AccountingModel.ensure();
  await ensureFinanceColumns();
  const existing = await linkedTransaction(entry);
  if (existing) {
    // `finances.id` peut être un entier ou un UUID selon la base : on compare
    // les identifiants sous forme de texte.
    const sameTransaction = entry.history_transaction_id != null
      && String(entry.history_transaction_id) === String(existing.id);
    const refreshed = entry.history_status === 'created' && sameTransaction
      ? entry
      : await markEntry(entry.id, { status: 'created', transactionId: existing.id });
    return { entry: refreshed, transaction: existing };
  }

  const cashAccounts = await AccountingModel.listCashAccounts();
  const values = buildValues(entry, cashAccounts);
  if (!values.date) {
    throw new AccountingError('La date de l’écriture est invalide.');
  }

  const inserted = await query(
    `INSERT INTO finances (
       description, amount, total_amount, type_transaction, date_transaction,
       category, is_invoice, currency, client_id, cash_account_id,
       accounting_status, accounting_entry_id, auto_post, archived,
       accounting_source, accounting_rationale, payment_method,
       tax_rate, tax_amount, is_quote, external_source, external_id
     )
     VALUES (
       $1, $2, $3, $4, $5::date,
       $6, FALSE, 'MGA', $7, $8,
       'posted', $9, FALSE, FALSE,
       $10, $11, $12,
       0, $13, FALSE, $14, $15
     )
     RETURNING *`,
    [
      values.description,
      values.amount,
      values.totalAmount,
      values.type,
      values.date,
      values.category,
      values.clientId,
      values.cashAccountId,
      entry.id,
      ACCOUNTING_SOURCE,
      values.rationale,
      values.paymentMethod,
      values.taxAmount,
      ACCOUNTING_SOURCE,
      String(entry.id)
    ]
  );

  const transaction = inserted.rows[0];
  const refreshed = await markEntry(entry.id, { status: 'created', transactionId: transaction.id });
  return { entry: refreshed, transaction };
};

/**
 * Crée la transaction d'historique si l'écriture le requiert. Ne fait jamais
 * échouer la comptabilisation : l'erreur est stockée sur l'écriture et renvoyée
 * à l'appelant pour affichage.
 */
export const syncEntryHistory = async (entry, { actorId = null } = {}) => {
  if (!entry) return { entry: null, transaction: null };
  try {
    return await recordEntryTransaction(entry, actorId);
  } catch (error) {
    const message = error.message || 'Impossible de créer la transaction dans l’historique.';
    let refreshed = entry;
    try {
      refreshed = await markEntry(entry.id, {
        status: error.status === 409 ? (entry.history_status || 'pending') : 'error',
        error: message
      });
    } catch {
      // L'écriture reste utilisable même si la mise à jour du statut échoue.
    }
    return {
      entry: refreshed,
      transaction: null,
      history_error: message,
      history_failed: true
    };
  }
};

/**
 * Lorsqu'une écriture est contre-passée, la transaction qu'elle avait créée
 * dans l'historique est archivée (elle ne doit plus compter dans les totaux).
 */
export const archiveEntryHistory = async (entry) => {
  if (!entry?.history_required) return null;
  const transaction = await linkedTransaction(entry);
  if (!transaction) {
    await markEntry(entry.id, { status: 'none' });
    return null;
  }
  const updated = await query(
    `UPDATE finances SET
       archived = TRUE,
       accounting_status = 'reversed',
       description = CASE
         WHEN description LIKE '[Contre-passation]%' THEN description
         ELSE '[Contre-passation] ' || description
       END
     WHERE id = $1
     RETURNING *`,
    [transaction.id]
  );
  await markEntry(entry.id, { status: 'reversed', transactionId: transaction.id });
  return updated.rows[0] || transaction;
};
