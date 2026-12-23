import { randomBytes } from 'node:crypto';
import { query } from '../config/db.js';
import { ClientModel, ensureClientsTable } from './clientModel.js';

// Les anciennes versions inséraient une ligne `settings` par défaut à chaque
// démarrage. On cible donc explicitement la ligne société réelle (non vide, la
// plus récente) au lieu d'un LIMIT 1 non déterministe.
const SETTINGS_ROW = `(
  SELECT id FROM settings
  ORDER BY
    CASE WHEN COALESCE(company_name, '') IN ('', 'Votre Entreprise') THEN 1 ELSE 0 END,
    updated_at DESC NULLS LAST,
    id DESC
  LIMIT 1
)`;

const asQuote = (row) => (row ? { ...row, is_quote: true, id_transaction: row.id } : row);

const sanitizeJustificatif = (value) => {
  if (!value || !value.key) return null;
  return {
    key: String(value.key).slice(0, 512),
    name: value.name ? String(value.name).slice(0, 255) : null,
    mime: value.mime ? String(value.mime).slice(0, 100) : null,
    size: Number(value.size) || 0
  };
};

const buildNextInvoiceNumber = (invoiceNumber) => {
  const raw = String(invoiceNumber || '');

  // Série normale : FAC-YT-AAAAMM-001 (l'ancien suffixe « C01 » est normalisé).
  const seriesMatch = raw.match(/^(FAC-YT-\d{6}-)C?(\d+)$/i);
  if (seriesMatch) {
    const next = Number(seriesMatch[2]) + 1;
    return `${seriesMatch[1]}${String(next).padStart(3, '0')}`;
  }

  const match = raw.match(/^(.*?)(\d+)$/);
  if (!match) return null;
  return `${match[1]}${String(Number(match[2]) + 1).padStart(match[2].length, '0')}`;
};

const ensureQuotesTableExists = async () => {
  await query(`
    CREATE TABLE IF NOT EXISTS quotes (
      id SERIAL PRIMARY KEY,
      description TEXT NOT NULL,
      amount DECIMAL(15, 2) NOT NULL,
      type_transaction VARCHAR(20) NOT NULL DEFAULT 'revenu',
      date_transaction DATE DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      client_name VARCHAR(255),
      client_type VARCHAR(20) DEFAULT 'particulier',
      client_address TEXT,
      client_nif VARCHAR(20),
      client_stat VARCHAR(20),
      client_email VARCHAR(100),
      client_phone VARCHAR(20),
      due_date DATE,
      tax_rate DECIMAL(5, 2) DEFAULT 0,
      tax_amount DECIMAL(15, 2) DEFAULT 0,
      total_amount DECIMAL(15, 2) DEFAULT 0,
      quote_number VARCHAR(50) UNIQUE,
      quote_status VARCHAR(20) DEFAULT 'final',
      prestations_details TEXT,
      general_conditions TEXT,
      currency VARCHAR(3) DEFAULT 'MGA'
    )
  `);

  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_type VARCHAR(20) DEFAULT 'particulier'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_nif VARCHAR(20)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS client_stat VARCHAR(20)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS quote_status VARCHAR(20) DEFAULT 'final'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS quote_number VARCHAR(50) UNIQUE`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS prestations_details TEXT`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS general_conditions TEXT`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS currency VARCHAR(3) DEFAULT 'MGA'`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS mission_id INTEGER`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS finance_id VARCHAR(64)`);
  await query(`ALTER TABLE quotes ALTER COLUMN finance_id TYPE VARCHAR(64) USING finance_id::text`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS paid_percent DECIMAL(5, 2)`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS cash_account_id INTEGER`);
  await query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS accounting_entry_id INTEGER`);
  await ensureClientsTable();
};

export const FinanceModel = {
  getStats: async (year, startDate, endDate) => {
    let sql = `
      SELECT 
        SUM(CASE WHEN type_transaction = 'revenu' AND is_quote = FALSE THEN amount ELSE 0 END) as total_income,
        SUM(CASE WHEN type_transaction = 'dépense' AND is_quote = FALSE THEN amount ELSE 0 END) as total_expenses,
        SUM(CASE WHEN type_transaction = 'revenu' AND is_quote = FALSE THEN amount WHEN type_transaction = 'dépense' AND is_quote = FALSE THEN -amount ELSE 0 END) as net_profit
      FROM finances
    `;
    const params = [];
    let whereClause = ['COALESCE(archived, FALSE) = FALSE'];

    if (year) {
      params.push(year);
      whereClause.push(`EXTRACT(YEAR FROM date_transaction) = $${params.length}`);
    }
    if (startDate) {
      params.push(startDate);
      whereClause.push(`date_transaction >= $${params.length}`);
    }
    if (endDate) {
      params.push(endDate);
      whereClause.push(`date_transaction <= $${params.length}`);
    }

    if (whereClause.length > 0) {
      sql += ` WHERE ` + whereClause.join(' AND ');
    }

    const result = await query(sql, params);
    return result.rows[0];
  },

  getOverallStats: async () => {
    const sql = `
      SELECT 
        SUM(CASE WHEN type_transaction = 'revenu' AND is_quote = FALSE THEN amount ELSE 0 END) as total_income,
        SUM(CASE WHEN type_transaction = 'dépense' AND is_quote = FALSE THEN amount ELSE 0 END) as total_expenses,
        SUM(CASE WHEN type_transaction = 'revenu' AND is_quote = FALSE THEN amount WHEN type_transaction = 'dépense' AND is_quote = FALSE THEN -amount ELSE 0 END) as net_profit
      FROM finances
      WHERE COALESCE(archived, FALSE) = FALSE
    `;
    const result = await query(sql);
    return result.rows[0];
  },

  getChartData: async (days = 30) => {
    const sql = `
      SELECT 
        date_trunc('day', date_transaction) as date,
        SUM(CASE WHEN type_transaction = 'revenu' THEN amount ELSE 0 END) as income,
        SUM(CASE WHEN type_transaction = 'dépense' THEN amount ELSE 0 END) as expense
      FROM finances
      WHERE is_quote = FALSE AND COALESCE(archived, FALSE) = FALSE AND date_transaction >= NOW() - INTERVAL '${days} days'
      GROUP BY date
      ORDER BY date ASC
    `;
    const result = await query(sql);
    return result.rows;
  },

  getRecentTransactions: async (limit = 10, year) => {
    let sql = `SELECT * FROM finances WHERE is_quote = FALSE AND COALESCE(archived, FALSE) = FALSE`;
    const params = [limit];
    
    if (year) {
      sql += ` AND EXTRACT(YEAR FROM date_transaction) = $2`;
      params.push(year);
    }
    
    sql += ` ORDER BY date_transaction DESC LIMIT $1`;
    const result = await query(sql, params);
    return result.rows;
  },

  getTransactionsByCategory: async (type, year, month) => {
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);

    const currentYear = parseInt(year, 10) || new Date().getFullYear();
    const parsedMonth = parseInt(month, 10);
    const hasMonth = Number.isInteger(parsedMonth) && parsedMonth >= 1 && parsedMonth <= 12;

    const params = [type, currentYear];
    let monthClause = '';
    if (hasMonth) {
      params.push(parsedMonth);
      monthClause = ` AND EXTRACT(MONTH FROM date_transaction) = $${params.length}`;
    }

    const sql = `
      SELECT
        COALESCE(NULLIF(TRIM(category), ''), 'Autre') AS category,
        SUM(amount) AS total,
        COUNT(*) AS count
      FROM finances
      WHERE type_transaction = $1
        AND is_quote = FALSE
        AND COALESCE(archived, FALSE) = FALSE
        AND EXTRACT(YEAR FROM date_transaction) = $2
        ${monthClause}
      GROUP BY COALESCE(NULLIF(TRIM(category), ''), 'Autre')
      ORDER BY total DESC
    `;
    const result = await query(sql, params);
    return result.rows.map(row => ({
      category: row.category,
      total: parseFloat(row.total),
      count: parseInt(row.count, 10)
    }));
  },

  getExpensesByCategory: async (year, month) => {
    return FinanceModel.getTransactionsByCategory('dépense', year, month);
  },

  getIncomeByCategory: async (year, month) => {
    return FinanceModel.getTransactionsByCategory('revenu', year, month);
  },

  addTransaction: async (data) => {
    if (data?.is_quote) {
      return FinanceModel.createQuote(data);
    }

    // Ensure the category column exists
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20)`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS justificatif JSONB`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS invoice_id VARCHAR(64)`);

    const {
      description,
      amount,
      type,
      date,
      category,
      payment_method,
      justificatif,
      invoice_id,
      is_invoice = false,
      invoice_number,
      client_name,
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate = 0,
      is_quote = false,
      quote_number,
      quote_status = 'final',
      prestations_details,
      general_conditions,
      currency = 'MGA',
      client_id
    } = data;

    const linkedClient = await ClientModel.findOrCreateFromPayload({
      client_id,
      client_name,
      client_type: data.client_type,
      client_email,
      client_phone,
      client_address,
      client_nif,
      client_stat
    });

    const justificatifData = sanitizeJustificatif(justificatif);
    const applyTax = Boolean(is_invoice || is_quote || data.apply_tax);
    const tax_amount = applyTax ? (Number(amount) * Number(tax_rate) / 100) : 0;
    const total_amount = applyTax ? (Number(amount) + tax_amount) : amount;
    
    const sql = `
      INSERT INTO finances (
        description, amount, type_transaction, date_transaction,
        category,
        is_invoice, invoice_number, client_name, client_address,
        client_nif, client_stat, client_email, client_phone,
        due_date, tax_rate, tax_amount, total_amount,
        is_quote, quote_number, quote_status, prestations_details, general_conditions, currency,
        client_id, payment_method, justificatif, invoice_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26::jsonb, $27)
      RETURNING *
    `;
    const result = await query(sql, [
      description, amount, type, date || new Date(),
      category || null,
      is_invoice, invoice_number, client_name, client_address,
      client_nif, client_stat, client_email, client_phone,
      due_date || null, tax_rate, tax_amount, total_amount,
      is_quote, quote_number, quote_status, prestations_details, general_conditions, currency,
      linkedClient?.id || null,
      payment_method ? String(payment_method).slice(0, 20) : null,
      justificatifData ? JSON.stringify(justificatifData) : null,
      invoice_id ? String(invoice_id) : null
    ]);
    return result.rows[0];
  },

  updateTransaction: async (id, data) => {
    if (data?.is_quote) {
      return FinanceModel.updateQuote(id, data);
    }

    // Ensure the category column exists
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20)`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS justificatif JSONB`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS invoice_id VARCHAR(64)`);

    const {
      description,
      amount,
      type,
      date,
      category,
      payment_method,
      justificatif,
      invoice_id,
      is_invoice = false,
      invoice_number,
      client_name,
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate = 0,
      is_quote = false,
      quote_number,
      quote_status = 'final',
      prestations_details,
      general_conditions,
      currency = 'MGA',
      client_id
    } = data;

    const linkedClient = await ClientModel.findOrCreateFromPayload({
      client_id,
      client_name,
      client_type: data.client_type,
      client_email,
      client_phone,
      client_address,
      client_nif,
      client_stat
    });

    const justificatifData = sanitizeJustificatif(justificatif);
    const parsedAmount = parseFloat(amount) || 0;
    const parsedTaxRate = parseFloat(tax_rate) || 0;
    const tax_amount = (is_invoice || is_quote) ? (parsedAmount * parsedTaxRate / 100) : 0;
    const total_amount = (is_invoice || is_quote) ? (parsedAmount + tax_amount) : parsedAmount;

    const sql = `
      UPDATE finances SET
        description = $1,
        amount = $2,
        type_transaction = $3,
        date_transaction = $4,
        category = $5,
        is_invoice = $6,
        invoice_number = $7,
        client_name = $8,
        client_address = $9,
        client_nif = $10,
        client_stat = $11,
        client_email = $12,
        client_phone = $13,
        due_date = $14,
        tax_rate = $15,
        tax_amount = $16,
        total_amount = $17,
        is_quote = $18,
        quote_number = $19,
        quote_status = $20,
        prestations_details = $21,
        general_conditions = $22,
        currency = $23,
        client_id = $24,
        payment_method = $25,
        justificatif = $26::jsonb,
        invoice_id = $27
      WHERE id = $28
      RETURNING *
    `;
    const result = await query(sql, [
      description, parsedAmount, type, date || new Date(),
      category || null,
      is_invoice, invoice_number, client_name, client_address,
      client_nif, client_stat, client_email, client_phone,
      due_date || null, parsedTaxRate, tax_amount, total_amount,
      is_quote, quote_number, quote_status, prestations_details, general_conditions, currency,
      linkedClient?.id || null,
      payment_method ? String(payment_method).slice(0, 20) : null,
      justificatifData ? JSON.stringify(justificatifData) : null,
      invoice_id ? String(invoice_id) : null,
      id
    ]);
    return result.rows[0];
  },

  delete: async (id) => {
    const result = await query('DELETE FROM finances WHERE id = $1 RETURNING *', [id]);
    return result.rows[0];
  },

  archiveBefore: async (date) => {
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`);
    const result = await query(
      `UPDATE finances
       SET archived = TRUE
       WHERE is_quote = FALSE
         AND date_transaction < $1::date
         AND COALESCE(archived, FALSE) = FALSE
       RETURNING id`,
      [date]
    );
    return result.rowCount ?? result.rows.length;
  },

  addCapitalTransaction: async ({ description, amount, date, cashAccountId, accountingEntryId }) => {
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`);
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS category VARCHAR(100)`);
    const result = await query(`
      INSERT INTO finances (
        description, amount, total_amount, type_transaction, date_transaction,
        category, is_quote, currency, cash_account_id, accounting_status,
        accounting_entry_id, auto_post, archived
      )
      VALUES ($1, $2, $2, 'apport', $3, 'Capital social', FALSE, 'MGA', $4, 'posted', $5, FALSE, FALSE)
      RETURNING *
    `, [description, amount, date || new Date(), cashAccountId, accountingEntryId]);
    return result.rows[0];
  },

  deleteDraftQuote: async (id) => {
    await ensureQuotesTableExists();
    const deletableStatuses = ['draft', 'provisional'];

    const quote = await query('SELECT * FROM quotes WHERE id = $1', [id]);
    if (quote.rows[0]) {
      if (!deletableStatuses.includes(quote.rows[0].quote_status)) {
        const error = new Error('Seuls les devis en brouillon ou provisoires peuvent être supprimés');
        error.status = 403;
        throw error;
      }
      const result = await query(
        "DELETE FROM quotes WHERE id = $1 AND quote_status IN ('draft', 'provisional') RETURNING *",
        [id]
      );
      return result.rows[0];
    }

    const financeQuote = await query('SELECT * FROM finances WHERE id = $1 AND is_quote = TRUE', [id]);
    if (!financeQuote.rows[0]) {
      return null;
    }
    if (!deletableStatuses.includes(financeQuote.rows[0].quote_status || 'final')) {
      const error = new Error('Seuls les devis en brouillon ou provisoires peuvent être supprimés');
      error.status = 403;
      throw error;
    }
    const result = await query(
      "DELETE FROM finances WHERE id = $1 AND is_quote = TRUE AND quote_status IN ('draft', 'provisional') RETURNING *",
      [id]
    );
    return result.rows[0];
  },

  getGoal: async (year) => {
    const result = await query('SELECT * FROM financial_goals WHERE year = $1', [year]);
    return result.rows[0];
  },

  setGoal: async (year, goal_amount) => {
    const sql = `
      INSERT INTO financial_goals (year, goal_amount)
      VALUES ($1, $2)
      ON CONFLICT (year) DO UPDATE SET goal_amount = EXCLUDED.goal_amount
      RETURNING *
    `;
    const result = await query(sql, [year, goal_amount]);
    return result.rows[0];
  },

  getHistory: async (month, year, { includeArchived = true } = {}) => {
    await ensureQuotesTableExists();

    const params = [];
    const dateWhere = [];

    if (month) {
      params.push(month);
      dateWhere.push(`EXTRACT(MONTH FROM date_transaction) = $${params.length}`);
    }
    if (year) {
      params.push(year);
      dateWhere.push(`EXTRACT(YEAR FROM date_transaction) = $${params.length}`);
    }

    const financeWhere = [...dateWhere];
    if (!includeArchived) {
      financeWhere.push(`COALESCE(archived, FALSE) = FALSE`);
    }

    const financeSql = `SELECT * FROM finances WHERE is_quote = FALSE${financeWhere.length > 0 ? ` AND ${financeWhere.join(' AND ')}` : ''} ORDER BY date_transaction DESC`;

    const [financeResult, quoteResult] = await Promise.all([
      query(financeSql, params),
      query(`SELECT * FROM quotes ${dateWhere.length > 0 ? `WHERE ${dateWhere.join(' AND ')}` : ''} ORDER BY date_transaction DESC`, params)
    ]);

    const quotes = quoteResult.rows.map((row) => ({ ...row, is_quote: true, id_transaction: row.id }));
    const transactions = financeResult.rows.map((row) => ({ ...row, is_quote: false, id_transaction: row.id }));

    return [...transactions, ...quotes].sort((a, b) => new Date(b.date_transaction) - new Date(a.date_transaction));
  },

  ensureSettingsColumns: async () => {
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_rcs VARCHAR(100)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_legal_form VARCHAR(50)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_capital VARCHAR(100)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_share_count INTEGER`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key VARCHAR(128)`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key_created_at TIMESTAMPTZ`);
    await query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS yopack_api_key_required BOOLEAN DEFAULT FALSE`);
    // Une seule ligne de paramètres société. Sur une base historique contenant
    // encore des doublons, l'index est créé dès que la table est nettoyée.
    await query(`
      DO $$
      BEGIN
        IF (SELECT COUNT(*) FROM settings) <= 1 THEN
          CREATE UNIQUE INDEX IF NOT EXISTS settings_singleton_one_row ON settings ((true));
        END IF;
      END $$;
    `);
  },

  getSettings: async () => {
    await FinanceModel.ensureSettingsColumns();
    const result = await query(`SELECT * FROM settings WHERE id = ${SETTINGS_ROW}`);
    const row = result.rows[0];
    if (!row) return row;
    const { yopack_api_key, yopack_api_key_created_at, yopack_api_key_required, ...settings } = row;
    return settings;
  },

  updateSettings: async (data) => {
    await FinanceModel.ensureSettingsColumns();

    const { 
      company_name, 
      company_address, 
      company_nif, 
      company_stat,
      company_rcs,
      company_email, 
      company_phone, 
      tax_rate,
      company_legal_form,
      company_capital,
      company_share_count
    } = data;
    
    const shareCount = company_share_count === '' || company_share_count == null
      ? null
      : Number(company_share_count);
    const values = [
      company_name, company_address, company_nif, company_stat, company_rcs || null,
      company_email, company_phone, tax_rate,
      company_legal_form || null, company_capital || null,
      Number.isFinite(shareCount) ? shareCount : null
    ];
    const existing = await query(`SELECT id FROM settings WHERE id = ${SETTINGS_ROW}`);
    const result = existing.rows[0]
      ? await query(
          `UPDATE settings SET
             company_name = $1,
             company_address = $2,
             company_nif = $3,
             company_stat = $4,
             company_rcs = $5,
             company_email = $6,
             company_phone = $7,
             tax_rate = $8,
             company_legal_form = $9,
             company_capital = $10,
             company_share_count = $11,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = $12
           RETURNING *`,
          [...values, existing.rows[0].id]
        )
      : await query(
          `INSERT INTO settings
             (company_name, company_address, company_nif, company_stat, company_rcs,
              company_email, company_phone, tax_rate, company_legal_form, company_capital,
              company_share_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           RETURNING *`,
          values
        );
    const row = result.rows[0];
    if (!row) return row;
    const { yopack_api_key, yopack_api_key_created_at, yopack_api_key_required, ...settings } = row;
    return settings;
  },

  getYopackApiKey: async () => {
    const result = await query(
      `SELECT yopack_api_key, yopack_api_key_created_at, yopack_api_key_required
       FROM settings WHERE id = ${SETTINGS_ROW}`
    );
    const row = result.rows[0];
    return {
      key: row?.yopack_api_key || null,
      created_at: row?.yopack_api_key_created_at || null,
      required: Boolean(row?.yopack_api_key_required)
    };
  },

  generateYopackApiKey: async () => {
    await FinanceModel.ensureSettingsColumns();
    const apiKey = `ypk_${randomBytes(32).toString('base64url')}`;
    const existing = await query(`SELECT id FROM settings WHERE id = ${SETTINGS_ROW}`);
    const result = existing.rows[0]
      ? await query(
          `UPDATE settings SET
             yopack_api_key = $1,
             yopack_api_key_created_at = CURRENT_TIMESTAMP,
             yopack_api_key_required = TRUE,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = $2
           RETURNING yopack_api_key_created_at`,
          [apiKey, existing.rows[0].id]
        )
      : await query(
          `INSERT INTO settings (company_name, yopack_api_key, yopack_api_key_created_at, yopack_api_key_required)
           VALUES ('YoTech', $1, CURRENT_TIMESTAMP, TRUE)
           RETURNING yopack_api_key_created_at`,
          [apiKey]
        );
    return { api_key: apiKey, created_at: result.rows[0].yopack_api_key_created_at };
  },

  revokeYopackApiKey: async () => {
    await FinanceModel.ensureSettingsColumns();
    await query(
      `UPDATE settings SET
         yopack_api_key = NULL,
         yopack_api_key_created_at = NULL,
         yopack_api_key_required = TRUE,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ${SETTINGS_ROW}`
    );
  },

  generateInvoiceNumber: async () => {
    const now = new Date();
    const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const prefix = `FAC-YT-${yearMonth}-`;

    // La numérotation tient compte des factures historiques (finances) et du
    // nouvel espace factures (table invoices) pour éviter les doublons.
    let unionInvoices = '';
    try {
      const table = await query(`SELECT to_regclass('public.invoices') AS reg`);
      if (table.rows[0]?.reg) {
        unionInvoices = 'UNION SELECT invoice_number FROM invoices WHERE invoice_number LIKE $1';
      }
    } catch {
      unionInvoices = '';
    }

    const result = await query(`
      SELECT invoice_number FROM finances
      WHERE is_invoice = true
        AND invoice_number LIKE $1
      ${unionInvoices}
    `, [`${prefix}%`]);

    let maxSeq = 0;
    for (const row of result.rows) {
      const match = String(row.invoice_number || '').match(/-C?(\d+)$/i);
      if (match) {
        maxSeq = Math.max(maxSeq, parseInt(match[1], 10));
      }
    }

    const next = maxSeq + 1;
    return `${prefix}${String(next).padStart(3, '0')}`;
  },

  getLastInvoiceNumber: async ({ year, month, includeArchived = true } = {}) => {
    await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`);

    const params = [];
    const clauses = [
      `invoice_number IS NOT NULL`,
      `TRIM(invoice_number) <> ''`,
      `(is_invoice = TRUE OR invoice_number ILIKE 'FAC-YT-%')`
    ];
    if (!includeArchived) {
      clauses.push(`COALESCE(archived, FALSE) = FALSE`);
    }
    if (year) {
      params.push(year);
      clauses.push(`EXTRACT(YEAR FROM date_transaction) = $${params.length}`);
    }
    if (month) {
      params.push(month);
      clauses.push(`EXTRACT(MONTH FROM date_transaction) = $${params.length}`);
    }

    const result = await query(`
      SELECT invoice_number,
             date_transaction::text AS invoice_date,
             created_at::text AS created_at,
             client_name,
             amount,
             total_amount,
             currency,
             is_invoice,
             COALESCE(archived, FALSE) AS archived
      FROM finances
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC NULLS LAST, date_transaction DESC, invoice_number DESC
      LIMIT 1
    `, params);

    if (!result.rows[0]) return null;
    const invoice = result.rows[0];
    return {
      ...invoice,
      next_invoice_number: buildNextInvoiceNumber(invoice.invoice_number)
    };
  },

  generateQuoteNumber: async () => {
    await ensureQuotesTableExists();
    const now = new Date();
    const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const prefix = `DEV-YT-${yearMonth}-`;

    const result = await query(`
      SELECT quote_number FROM quotes
      WHERE quote_number LIKE $1
    `, [`${prefix}%`]);

    let maxSeq = 0;
    for (const row of result.rows) {
      const match = String(row.quote_number || '').match(/-(\d+)$/);
      if (match) {
        maxSeq = Math.max(maxSeq, parseInt(match[1], 10));
      }
    }

    const next = maxSeq + 1;
    return `${prefix}${String(next).padStart(3, '0')}`;
  },

  getTransactionById: async (id) => {
    const result = await query('SELECT * FROM finances WHERE id = $1', [id]);
    return result.rows[0];
  },

  getQuoteById: async (id) => {
    await ensureQuotesTableExists();
    const result = await query('SELECT * FROM quotes WHERE id = $1', [id]);
    return asQuote(result.rows[0]);
  },

  getQuoteByNumber: async (quoteNumber) => {
    await ensureQuotesTableExists();
    const result = await query('SELECT * FROM quotes WHERE quote_number = $1', [quoteNumber]);
    return result.rows[0];
  },

  createQuote: async (data) => {
    await ensureQuotesTableExists();

    const { 
      description,
      amount,
      type = 'revenu',
      date,
      client_name,
      client_type = 'particulier',
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate = 0,
      quote_number,
      quote_status = 'final',
      prestations_details,
      general_conditions,
      currency = 'MGA',
      category,
      client_id
    } = data;

    const linkedClient = await ClientModel.findOrCreateFromPayload({
      client_id,
      client_name,
      client_type,
      client_email,
      client_phone,
      client_address,
      client_nif,
      client_stat
    });

    const parsedAmount = parseFloat(amount) || 0;
    const parsedTaxRate = parseFloat(tax_rate) || 0;
    const tax_amount = parsedAmount * parsedTaxRate / 100;
    const total_amount = parsedAmount + tax_amount;

    const sql = `
      INSERT INTO quotes (
        description, amount, type_transaction, date_transaction,
        client_name, client_type, client_address, client_nif, client_stat,
        client_email, client_phone, due_date, tax_rate, tax_amount, total_amount,
        quote_number, quote_status, prestations_details, general_conditions, currency,
        category, client_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
      RETURNING *
    `;

    const result = await query(sql, [
      description, parsedAmount, type, date || new Date(),
      client_name, client_type, client_address, client_nif || null, client_stat || null,
      client_email, client_phone, due_date || null, parsedTaxRate, tax_amount, total_amount,
      quote_number, quote_status, prestations_details, general_conditions, currency,
      category || null, linkedClient?.id || null
    ]);
    return asQuote(result.rows[0]);
  },

  updateQuote: async (id, data) => {
    await ensureQuotesTableExists();

    const existing = await query('SELECT * FROM quotes WHERE id = $1', [id]);
    if (existing.rows[0]?.quote_status === 'accepted') {
      const error = new Error('Un devis validé ne peut plus être modifié');
      error.status = 403;
      throw error;
    }

    const { 
      description,
      amount,
      type = 'revenu',
      date,
      client_name,
      client_type = 'particulier',
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate = 0,
      quote_number,
      quote_status = 'final',
      prestations_details,
      general_conditions,
      currency = 'MGA',
      category,
      client_id
    } = data;

    const linkedClient = await ClientModel.findOrCreateFromPayload({
      client_id,
      client_name,
      client_type,
      client_email,
      client_phone,
      client_address,
      client_nif,
      client_stat
    });

    const parsedAmount = parseFloat(amount) || 0;
    const parsedTaxRate = parseFloat(tax_rate) || 0;
    const tax_amount = parsedAmount * parsedTaxRate / 100;
    const total_amount = parsedAmount + tax_amount;

    const sql = `
      UPDATE quotes SET
        description = $1,
        amount = $2,
        type_transaction = $3,
        date_transaction = $4,
        client_name = $5,
        client_type = $6,
        client_address = $7,
        client_nif = $8,
        client_stat = $9,
        client_email = $10,
        client_phone = $11,
        due_date = $12,
        tax_rate = $13,
        tax_amount = $14,
        total_amount = $15,
        quote_number = $16,
        quote_status = $17,
        prestations_details = $18,
        general_conditions = $19,
        currency = $20,
        category = $21,
        client_id = $22
      WHERE id = $23
      RETURNING *
    `;

    const result = await query(sql, [
      description, parsedAmount, type, date || new Date(),
      client_name, client_type, client_address, client_nif || null, client_stat || null,
      client_email, client_phone, due_date || null, parsedTaxRate, tax_amount, total_amount,
      quote_number, quote_status, prestations_details, general_conditions, currency,
      category || null, linkedClient?.id || null, id
    ]);
    return asQuote(result.rows[0]);
  },

  migrateQuotesFromFinances: async () => {
    await ensureQuotesTableExists();

    await query(`
      INSERT INTO quotes (
        description, amount, type_transaction, date_transaction, created_at,
        client_name, client_type, client_address, client_nif, client_stat,
        client_email, client_phone, due_date, tax_rate, tax_amount, total_amount,
        quote_number, quote_status, prestations_details, general_conditions, currency
      )
      SELECT
        description, amount, type_transaction, date_transaction, created_at,
        client_name,
        CASE
          WHEN COALESCE(client_nif, '') <> '' OR COALESCE(client_stat, '') <> '' THEN 'entreprise'
          ELSE 'particulier'
        END,
        client_address, client_nif, client_stat,
        client_email, client_phone, due_date, tax_rate, tax_amount, total_amount,
        quote_number, quote_status, prestations_details, general_conditions, currency
      FROM finances
      WHERE is_quote = TRUE
        AND (
          quote_number IS NULL OR NOT EXISTS (
            SELECT 1 FROM quotes q WHERE q.quote_number = finances.quote_number
          )
        )
    `);

    await query(`DELETE FROM finances WHERE is_quote = TRUE`);

    return true;
  },

  invoiceTransaction: async (id, data) => {
    const {
      invoice_number,
      client_name,
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate = 0,
      client_id
    } = data;

    const transaction = await FinanceModel.getTransactionById(id).catch(() => null);
    if (!transaction) {
      return null;
    }

    const linkedClient = await ClientModel.findOrCreateFromPayload({
      client_id,
      client_name,
      client_type: data.client_type,
      client_email,
      client_phone,
      client_address,
      client_nif,
      client_stat
    });

    const tax_amount = parseFloat(transaction.amount) * parseFloat(tax_rate) / 100;
    const total_amount = parseFloat(transaction.amount) + tax_amount;

    const sql = `
      UPDATE finances SET
        is_invoice = TRUE,
        invoice_number = $1,
        client_name = $2,
        client_address = $3,
        client_nif = $4,
        client_stat = $5,
        client_email = $6,
        client_phone = $7,
        due_date = $8,
        tax_rate = $9,
        tax_amount = $10,
        total_amount = $11,
        client_id = $12
      WHERE id = $13
      RETURNING *
    `;
    const result = await query(sql, [
      invoice_number,
      client_name,
      client_address,
      client_nif,
      client_stat,
      client_email,
      client_phone,
      due_date,
      tax_rate,
      tax_amount,
      total_amount,
      linkedClient?.id || null,
      id
    ]);
    return result.rows[0];
  },

  finalizeQuote: async (id) => {
    await ensureQuotesTableExists();
    const existing = await query('SELECT * FROM quotes WHERE id = $1', [id]);
    const quote = existing.rows[0];
    if (!quote) return null;
    if (quote.quote_status !== 'provisional') {
      const error = new Error('Seuls les devis provisoires peuvent être convertis en devis final');
      error.status = 400;
      throw error;
    }
    const result = await query(
      `UPDATE quotes SET quote_status = 'final' WHERE id = $1 RETURNING *`,
      [id]
    );
    return asQuote(result.rows[0]);
  },

  markQuoteAccepted: async (id, { mission_id, finance_id, paid_percent, cash_account_id, accounting_entry_id }) => {
    await ensureQuotesTableExists();
    const result = await query(
      `UPDATE quotes
       SET quote_status = 'accepted',
           mission_id = $2,
           finance_id = $3,
           paid_percent = $4,
           cash_account_id = $5,
           accounting_entry_id = $6
       WHERE id = $1
       RETURNING *`,
      [id, mission_id, finance_id, paid_percent ?? null, cash_account_id || null, accounting_entry_id || null]
    );
    return result.rows[0];
  },

  // Acceptation par le client via le lien public : elle ne crée ni paiement ni mission.
  markQuoteAcceptedByClient: async (id) => {
    await ensureQuotesTableExists();
    const result = await query(
      `UPDATE quotes SET quote_status = 'accepted' WHERE id = $1 RETURNING *`,
      [id]
    );
    return asQuote(result.rows[0]);
  },

  markQuoteRefused: async (id) => {
    await ensureQuotesTableExists();
    const result = await query(
      `UPDATE quotes SET quote_status = 'refused' WHERE id = $1 RETURNING *`,
      [id]
    );
    return asQuote(result.rows[0]);
  },

  duplicateQuote: async (id) => {
    await ensureQuotesTableExists();
    const quote = await FinanceModel.getQuoteById(id);
    if (!quote) return null;

    const quote_number = await FinanceModel.generateQuoteNumber();
    return FinanceModel.createQuote({
      description: quote.description,
      amount: quote.amount,
      type: quote.type_transaction || 'revenu',
      date: new Date(),
      client_name: quote.client_name,
      client_type: quote.client_type || 'particulier',
      client_address: quote.client_address,
      client_nif: quote.client_nif,
      client_stat: quote.client_stat,
      client_email: quote.client_email,
      client_phone: quote.client_phone,
      due_date: quote.due_date,
      tax_rate: quote.tax_rate || 0,
      quote_number,
      quote_status: 'draft',
      prestations_details: quote.prestations_details,
      general_conditions: quote.general_conditions,
      currency: quote.currency || 'MGA',
      category: quote.category,
      client_id: quote.client_id
    });
  }
};
