import { query } from '../config/db.js';
import { AccountingModel } from '../models/accountingModel.js';
import { ClientModel, ensureClientsTable } from '../models/clientModel.js';
import { AccountingError, money } from './accountingEngine.js';
import { normalizePaymentMethod, pickCashAccountByMethod } from './paymentMethods.js';

const EXTERNAL_SOURCE = 'yopack';
const CASH_ACCOUNT_CODE = '517';
const MVOLA_ACCOUNT_CODE = '5171';
const ORANGE_ACCOUNT_CODE = '5172';
const BANK_ACCOUNT_CODE = '512';
const PETTY_CASH_ACCOUNT_CODE = '531';
const REVENUE_ACCOUNT_CODE = '706';
const EXPENSE_ACCOUNT_CODE = '622';
const JOURNAL_CODE = 'BQ';

const ensureYopackSetup = async () => {
  await AccountingModel.ensure();
  await ensureClientsTable();

  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS external_source VARCHAR(40)`);
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS external_id VARCHAR(120)`);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS finances_external_unique
    ON finances (external_source, external_id)
    WHERE external_source IS NOT NULL AND external_id IS NOT NULL
  `);

  const version = (await query(
    `SELECT id FROM accounting_standard_versions WHERE is_active = TRUE ORDER BY id DESC LIMIT 1`
  )).rows[0];
  if (!version) throw new AccountingError('Aucune version comptable active.');

  const codes = [
    BANK_ACCOUNT_CODE,
    PETTY_CASH_ACCOUNT_CODE,
    CASH_ACCOUNT_CODE,
    MVOLA_ACCOUNT_CODE,
    ORANGE_ACCOUNT_CODE,
    REVENUE_ACCOUNT_CODE,
    EXPENSE_ACCOUNT_CODE
  ];
  const accounts = (await query(
    `SELECT * FROM accounting_accounts WHERE version_id = $1 AND code = ANY($2::text[])`,
    [version.id, codes]
  )).rows;
  const byCode = Object.fromEntries(accounts.map((account) => [account.code, account]));
  for (const code of codes) {
    if (!byCode[code]) throw new AccountingError(`Compte ${code} introuvable dans le plan comptable.`);
    if (!byCode[code].is_postable) throw new AccountingError(`Compte ${code} non saisissable.`);
  }

  const decorate = (row, account) => ({
    ...row,
    account_code: account.code,
    account_name: account.name
  });

  const ensureCashAccount = async (account, kind) => {
    const existing = (await query(
      `SELECT * FROM accounting_cash_accounts WHERE account_id = $1 ORDER BY id LIMIT 1`,
      [account.id]
    )).rows[0];
    if (!existing) {
      const inserted = (await query(
        `INSERT INTO accounting_cash_accounts (name, kind, account_id) VALUES ($1, $2, $3) RETURNING *`,
        [account.name, kind, account.id]
      )).rows[0];
      return decorate(inserted, account);
    }
    if (existing.name !== account.name || existing.kind !== kind) {
      const updated = (await query(
        `UPDATE accounting_cash_accounts SET name = $1, kind = $2 WHERE id = $3 RETURNING *`,
        [account.name, kind, existing.id]
      )).rows[0];
      return decorate(updated, account);
    }
    return decorate(existing, account);
  };

  const findOrCreateRegister = async (account, kind, preferredName) => {
    const existing = (await query(
      `SELECT * FROM accounting_cash_accounts WHERE account_id = $1 ORDER BY id LIMIT 1`,
      [account.id]
    )).rows[0];
    if (existing) return decorate(existing, account);
    const inserted = (await query(
      `INSERT INTO accounting_cash_accounts (name, kind, account_id) VALUES ($1, $2, $3) RETURNING *`,
      [preferredName || account.name, kind, account.id]
    )).rows[0];
    return decorate(inserted, account);
  };

  const bankCash = await findOrCreateRegister(byCode[BANK_ACCOUNT_CODE], 'bank', 'Banque principale');
  const pettyCash = await findOrCreateRegister(byCode[PETTY_CASH_ACCOUNT_CODE], 'cash', 'Caisse');
  const otherCash = await ensureCashAccount(byCode[CASH_ACCOUNT_CODE], 'other');
  const mvolaCash = await ensureCashAccount(byCode[MVOLA_ACCOUNT_CODE], 'mobile');
  const orangeCash = await ensureCashAccount(byCode[ORANGE_ACCOUNT_CODE], 'mobile');

  const journal = (await query(
    `SELECT * FROM accounting_journals WHERE code = $1 LIMIT 1`,
    [JOURNAL_CODE]
  )).rows[0] || (await query(
    `SELECT * FROM accounting_journals WHERE code = 'OD' LIMIT 1`
  )).rows[0];
  if (!journal) throw new AccountingError('Aucun journal BQ/OD configuré.');

  return {
    cashAccounts: {
      bank: bankCash,
      cash: pettyCash,
      other: otherCash,
      mvola: mvolaCash,
      orange: orangeCash
    },
    revenueAccount: byCode[REVENUE_ACCOUNT_CODE],
    expenseAccount: byCode[EXPENSE_ACCOUNT_CODE],
    journal
  };
};

export const postYopackEvent = async (event = {}, actorId = null) => {
  const eventType = String(event.event_type || '').toUpperCase();
  if (!['PAYMENT_RECEIVED', 'AGENT_PAYOUT'].includes(eventType)) {
    throw new AccountingError('event_type invalide (PAYMENT_RECEIVED ou AGENT_PAYOUT).');
  }

  const externalId = String(event.event_id || '').trim();
  if (!externalId) throw new AccountingError('event_id obligatoire.');
  if (externalId.length > 64) throw new AccountingError('event_id trop long (max 64 caractères).');

  const amount = money(event.amount);
  if (!(amount > 0)) throw new AccountingError('Le montant doit être supérieur à zéro.');

  const currency = String(event.currency || 'MGA').toUpperCase();
  if (currency !== 'MGA') {
    throw new AccountingError('Seule la devise MGA est acceptée pour le moment.');
  }

  await AccountingModel.ensure();
  const existing = (await query(
    `SELECT * FROM finances WHERE external_source = $1 AND external_id = $2 ORDER BY id LIMIT 1`,
    [EXTERNAL_SOURCE, externalId]
  )).rows[0];
  if (existing?.accounting_entry_id) {
    return {
      duplicate: true,
      transaction: existing,
      entry: await AccountingModel.getEntry(existing.accounting_entry_id)
    };
  }

  const setup = await ensureYopackSetup();
  const isPayment = eventType === 'PAYMENT_RECEIVED';
  const sourceType = isPayment ? 'yopack_payment' : 'yopack_payout';
  const selectedCash = pickCashAccountByMethod(
    Object.values(setup.cashAccounts),
    event.payment_method
  ) || setup.cashAccounts.other;
  const normalizedMethod = normalizePaymentMethod(event.payment_method);

  const occurredAt = event.occurred_at ? new Date(event.occurred_at) : new Date();
  if (Number.isNaN(occurredAt.getTime())) throw new AccountingError('occurred_at invalide.');
  const entryDate = occurredAt.toISOString().slice(0, 10);

  const reference = String(event.reference || externalId).slice(0, 80);
  const invoiceNumber = event.invoice_number ? String(event.invoice_number).slice(0, 50) : null;
  const originalAmount = event.original_amount != null ? money(event.original_amount) : null;
  const originalCurrency = event.original_currency ? String(event.original_currency).toUpperCase() : null;
  const label = isPayment
    ? (event.description || `Paiement YoPack ${reference}${invoiceNumber ? ` — ${invoiceNumber}` : ''}`)
    : (event.description || `Paiement agent YoPack${event.agent_name ? ` — ${event.agent_name}` : ''}${reference ? ` — ${reference}` : ''}${originalAmount != null && originalCurrency ? ` (${originalAmount} ${originalCurrency})` : ''}`);

  let entry = await AccountingModel.findEntryBySource(sourceType, externalId);
  if (!entry || entry.status === 'draft') {
    const lines = isPayment
      ? [
          { account_id: selectedCash.account_id, debit: amount, credit: 0, label: 'Encaissement YoPack' },
          { account_id: setup.revenueAccount.id, debit: 0, credit: amount, label: 'Produits YoPack' }
        ]
      : [
          { account_id: setup.expenseAccount.id, debit: amount, credit: 0, label: 'Commissions agents YoPack' },
          { account_id: selectedCash.account_id, debit: 0, credit: amount, label: 'Paiement agent YoPack' }
        ];

    const draft = await AccountingModel.saveDraft({
      id: entry?.status === 'draft' ? entry.id : undefined,
      journal_id: setup.journal.id,
      entry_date: entryDate,
      label,
      reference,
      source_type: sourceType,
      source_id: externalId,
      source_reference: reference,
      lines
    }, actorId);

    try {
      entry = await AccountingModel.postEntry(draft.id, actorId);
    } catch (error) {
      if (error.status === 409) {
        entry = await AccountingModel.findEntryBySource(sourceType, externalId);
        if (!entry) throw error;
        if (draft?.id && Number(entry.id) !== Number(draft.id)) {
          await AccountingModel.deleteDraft(draft.id).catch(() => {});
        }
      } else {
        throw error;
      }
    }
  }

  let clientId = null;
  if (isPayment && event.client_name) {
    const client = await ClientModel.findOrCreateFromPayload({
      client_name: String(event.client_name).slice(0, 255),
      client_email: event.client_email ? String(event.client_email).slice(0, 100) : null,
      client_phone: event.client_phone ? String(event.client_phone).slice(0, 20) : null
    });
    clientId = client?.id || null;
  }

  const financeValues = isPayment
    ? {
        type: 'revenu',
        category: 'YoPack',
        clientName: event.client_name ? String(event.client_name).slice(0, 255) : null,
        clientEmail: event.client_email ? String(event.client_email).slice(0, 100) : null,
        clientPhone: event.client_phone ? String(event.client_phone).slice(0, 20) : null,
        invoiceNumber,
        clientId
      }
    : {
        type: 'dépense',
        category: 'Agents YoPack',
        clientName: null,
        clientEmail: null,
        clientPhone: null,
        invoiceNumber: null,
        clientId: null
      };

  let transaction = existing;
  if (transaction) {
    transaction = (await query(
      `UPDATE finances SET
         accounting_status = 'posted',
         accounting_entry_id = $1,
         description = $2,
         amount = $3,
         total_amount = $3,
         date_transaction = $4,
         category = $5,
         payment_method = $6
       WHERE id = $7
       RETURNING *`,
      [entry.id, label, amount, entryDate, financeValues.category, normalizedMethod, transaction.id]
    )).rows[0];
  } else {
    try {
      transaction = (await query(`
        INSERT INTO finances (
          description, amount, total_amount, type_transaction, date_transaction,
          category, is_invoice, currency, client_name, client_email, client_phone,
          invoice_number, cash_account_id, accounting_status, accounting_entry_id,
          auto_post, archived, external_source, external_id, client_id,
          payment_method, tax_rate, tax_amount, is_quote
        )
        VALUES (
          $1, $2, $2, $3, $4, $5, FALSE, 'MGA', $6, $7, $8,
          $9, $10, 'posted', $11, FALSE, FALSE, $12, $13, $14,
          $15, 0, 0, FALSE
        )
        RETURNING *
      `, [
        label, amount, financeValues.type, entryDate, financeValues.category,
        financeValues.clientName, financeValues.clientEmail, financeValues.clientPhone,
        financeValues.invoiceNumber, selectedCash.id, entry.id,
        EXTERNAL_SOURCE, externalId, financeValues.clientId, normalizedMethod
      ])).rows[0];
    } catch (error) {
      if (error.code === '23505') {
        transaction = (await query(
          `SELECT * FROM finances WHERE external_source = $1 AND external_id = $2 ORDER BY id LIMIT 1`,
          [EXTERNAL_SOURCE, externalId]
        )).rows[0];
        if (transaction && !transaction.accounting_entry_id) {
          transaction = (await query(
            `UPDATE finances SET accounting_status = 'posted', accounting_entry_id = $1 WHERE id = $2 RETURNING *`,
            [entry.id, transaction.id]
          )).rows[0];
        }
      } else {
        throw error;
      }
    }
  }

  return { duplicate: false, transaction, entry, cash_account: selectedCash };
};
