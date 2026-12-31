import { query } from '../config/db.js';
import { ClientModel, ensureClientsTable } from './clientModel.js';

let ready = false;

const asNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const migrateLegacyInvoices = async () => {
  try {
    // Reprend une seule fois les factures historiques stockées dans `finances`.
    await query(`
      INSERT INTO invoices (
        invoice_number, description, amount, tax_rate, tax_amount, total_amount, currency,
        status, invoice_date, due_date, client_id, client_name, client_type, client_address,
        client_nif, client_stat, client_email, client_phone, category, paid_amount, legacy_finance_id
      )
      SELECT
        f.invoice_number,
        COALESCE(NULLIF(TRIM(f.description), ''), 'Facture'),
        COALESCE(f.amount, 0),
        COALESCE(f.tax_rate, 0),
        COALESCE(f.tax_amount, 0),
        COALESCE(f.total_amount, f.amount, 0),
        COALESCE(f.currency, 'MGA'),
        'paid',
        COALESCE(f.date_transaction, CURRENT_DATE),
        f.due_date,
        NULLIF(to_jsonb(f)->>'client_id', '')::int,
        f.client_name,
        'particulier',
        f.client_address,
        f.client_nif,
        f.client_stat,
        f.client_email,
        f.client_phone,
        to_jsonb(f)->>'category',
        COALESCE(f.total_amount, f.amount, 0),
        f.id
      FROM finances f
      WHERE f.is_invoice = TRUE
        AND TRIM(COALESCE(f.invoice_number, '')) <> ''
        AND NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.legacy_finance_id = f.id OR i.invoice_number = f.invoice_number
        )
      ON CONFLICT (invoice_number) DO NOTHING
    `);
  } catch (error) {
    console.warn('Migration des factures existantes ignorée :', error.message);
  }

  try {
    await query(`
      UPDATE finances f
      SET invoice_id = i.id
      FROM invoices i
      WHERE i.legacy_finance_id = f.id AND f.invoice_id IS NULL
    `);
  } catch (error) {
    console.warn('Liaison des factures historiques ignorée :', error.message);
  }
};

export const ensureInvoicesTable = async () => {
  if (ready) return;

  await ensureClientsTable();

  await query(`
    CREATE TABLE IF NOT EXISTS invoices (
      id VARCHAR(64) PRIMARY KEY DEFAULT gen_random_uuid()::text,
      invoice_number VARCHAR(50) UNIQUE NOT NULL,
      description TEXT NOT NULL,
      amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      tax_rate DECIMAL(5, 2) NOT NULL DEFAULT 0,
      tax_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      currency VARCHAR(3) DEFAULT 'MGA',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      invoice_date DATE DEFAULT CURRENT_DATE,
      due_date DATE,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      client_name VARCHAR(255),
      client_type VARCHAR(20) DEFAULT 'particulier',
      client_address TEXT,
      client_nif VARCHAR(20),
      client_stat VARCHAR(20),
      client_rcs VARCHAR(100),
      client_email VARCHAR(100),
      client_phone VARCHAR(20),
      category VARCHAR(100),
      notes TEXT,
      paid_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      legacy_finance_id VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS notes TEXT`);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_rcs VARCHAR(100)`);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_amount DECIMAL(15, 2) NOT NULL DEFAULT 0`);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS legacy_finance_id VARCHAR(64)`);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS quote_id INTEGER`);
  await query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS quote_number VARCHAR(50)`);
  const legacyType = await query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'invoices' AND column_name = 'legacy_finance_id'`
  );
  if (legacyType.rows[0]?.data_type === 'integer') {
    await query(
      `ALTER TABLE invoices
       ALTER COLUMN legacy_finance_id TYPE VARCHAR(64)
       USING legacy_finance_id::text`
    );
  }
  await query(`ALTER TABLE invoices ALTER COLUMN id SET DEFAULT gen_random_uuid()::text`).catch(() => {});
  await query(`CREATE INDEX IF NOT EXISTS invoices_quote_idx ON invoices (quote_id)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS invoices_legacy_finance_idx ON invoices (legacy_finance_id)`);
  await query(`CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status)`);

  // Colonne de liaison sur les transactions. L'id de facture est un UUID.
  await query(`ALTER TABLE finances ADD COLUMN IF NOT EXISTS invoice_id VARCHAR(64)`).catch(() => {});
  const invoiceLink = await query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_name = 'finances' AND column_name = 'invoice_id'`
  );
  if (invoiceLink.rows[0]?.data_type === 'integer') {
    await query(
      `ALTER TABLE finances
       ALTER COLUMN invoice_id TYPE VARCHAR(64)
       USING invoice_id::text`
    );
  }
  await query(`CREATE INDEX IF NOT EXISTS finances_invoice_idx ON finances (invoice_id)`).catch(() => {});

  await migrateLegacyInvoices();

  // Complète les factures existantes avec les informations légales du client lié.
  await query(`
    UPDATE invoices i
    SET
      client_type = CASE WHEN c.client_type = 'entreprise' THEN 'entreprise' ELSE i.client_type END,
      client_nif = COALESCE(NULLIF(TRIM(i.client_nif), ''), NULLIF(TRIM(c.nif), '')),
      client_stat = COALESCE(NULLIF(TRIM(i.client_stat), ''), NULLIF(TRIM(c.stat), '')),
      client_rcs = COALESCE(NULLIF(TRIM(i.client_rcs), ''), NULLIF(TRIM(c.rcs), ''))
    FROM clients c
    WHERE i.client_id = c.id
      AND (
        (c.client_type = 'entreprise' AND COALESCE(i.client_type, '') <> 'entreprise')
        OR (COALESCE(TRIM(i.client_nif), '') = '' AND COALESCE(TRIM(c.nif), '') <> '')
        OR (COALESCE(TRIM(i.client_stat), '') = '' AND COALESCE(TRIM(c.stat), '') <> '')
        OR (COALESCE(TRIM(i.client_rcs), '') = '' AND COALESCE(TRIM(c.rcs), '') <> '')
      )
  `).catch((error) => console.warn('Synchronisation des informations client des factures ignorée :', error.message));

  ready = true;
};

const loadQuote = async (quoteId) => {
  if (!quoteId) return null;
  try {
    const byId = await query('SELECT * FROM quotes WHERE id = $1', [quoteId]);
    if (byId.rows[0]) return byId.rows[0];
  } catch {
    // La table quotes n'existe pas encore.
  }
  try {
    const legacy = await query('SELECT * FROM finances WHERE id = $1 AND is_quote = TRUE', [quoteId]);
    return legacy.rows[0] || null;
  } catch {
    return null;
  }
};

// Les champs explicitement fournis priment ; sinon on reprend ceux du devis.
const mergeQuoteDefaults = (data, quote) => {
  if (!quote) return data;
  const provided = Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined && value !== null && value !== '')
  );
  return { ...quote, ...provided };
};

const normalizePayload = async (data = {}) => {
  const quote = await loadQuote(data.quote_id);
  const source = mergeQuoteDefaults(data, quote);

  const amount = asNumber(source.amount);
  const taxRate = asNumber(source.tax_rate);
  const taxAmount = amount * taxRate / 100;
  const totalAmount = amount + taxAmount;

  const linkedClient = await ClientModel.findOrCreateFromPayload({
    client_id: source.client_id,
    client_name: source.client_name,
    client_type: source.client_type,
    client_email: source.client_email,
    client_phone: source.client_phone,
    client_address: source.client_address,
    client_nif: source.client_nif,
    client_stat: source.client_stat,
    client_rcs: source.client_rcs
  });

  return {
    description: String(source.description || 'Facture').trim(),
    amount,
    tax_rate: taxRate,
    tax_amount: taxAmount,
    total_amount: totalAmount,
    currency: source.currency || 'MGA',
    invoice_date: data.invoice_date || new Date(),
    due_date: source.due_date || null,
    client_id: linkedClient?.id || null,
    client_name: source.client_name || linkedClient?.name || null,
    client_type: source.client_type || linkedClient?.client_type || 'particulier',
    client_address: source.client_address || linkedClient?.address || null,
    client_nif: source.client_nif || linkedClient?.nif || null,
    client_stat: source.client_stat || linkedClient?.stat || null,
    client_rcs: source.client_rcs || linkedClient?.rcs || null,
    client_email: source.client_email || linkedClient?.email || null,
    client_phone: source.client_phone || linkedClient?.phone || null,
    category: source.category || null,
    notes: data.notes || null,
    quote_id: data.quote_id || quote?.id || null,
    quote_number: data.quote_number || quote?.quote_number || null
  };
};

export const InvoiceModel = {
  ensure: ensureInvoicesTable,

  getAll: async ({ status, search } = {}) => {
    await ensureInvoicesTable();
    const params = [];
    const clauses = [];

    if (status === 'open') {
      clauses.push(`status NOT IN ('paid', 'cancelled')`);
    } else if (status) {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }

    if (search) {
      params.push(`%${String(search).trim()}%`);
      const i = params.length;
      clauses.push(`(invoice_number ILIKE $${i} OR description ILIKE $${i} OR client_name ILIKE $${i})`);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await query(
      `SELECT * FROM invoices ${where} ORDER BY invoice_date DESC, created_at DESC`,
      params
    );
    return result.rows;
  },

  getById: async (id) => {
    await ensureInvoicesTable();
    const result = await query('SELECT * FROM invoices WHERE id = $1', [id]);
    return result.rows[0] || null;
  },

  create: async (data = {}) => {
    await ensureInvoicesTable();
    const payload = await normalizePayload(data);
    const invoiceNumber = String(data.invoice_number || '').trim();
    if (!invoiceNumber) {
      const error = new Error('Numéro de facture requis');
      error.status = 400;
      throw error;
    }
    const status = ['draft', 'sent'].includes(data.status) ? data.status : 'draft';

    const result = await query(
      `INSERT INTO invoices (
        id, invoice_number, description, amount, tax_rate, tax_amount, total_amount, currency, status,
        invoice_date, due_date, client_id, client_name, client_type, client_address, client_nif,
        client_stat, client_rcs, client_email, client_phone, category, notes, quote_id, quote_number
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
      ) RETURNING *`,
      [
        crypto.randomUUID(),
        invoiceNumber,
        payload.description,
        payload.amount,
        payload.tax_rate,
        payload.tax_amount,
        payload.total_amount,
        payload.currency,
        status,
        payload.invoice_date,
        payload.due_date,
        payload.client_id,
        payload.client_name,
        payload.client_type,
        payload.client_address,
        payload.client_nif,
        payload.client_stat,
        payload.client_rcs,
        payload.client_email,
        payload.client_phone,
        payload.category,
        payload.notes,
        payload.quote_id,
        payload.quote_number
      ]
    );
    return result.rows[0];
  },

  update: async (id, data = {}) => {
    await ensureInvoicesTable();
    const existing = await InvoiceModel.getById(id);
    if (!existing) return null;
    if (!['draft', 'sent'].includes(existing.status)) {
      const error = new Error('Une facture payée, partiellement payée ou annulée ne peut plus être modifiée.');
      error.status = 403;
      throw error;
    }

    const payload = await normalizePayload({
      ...existing,
      ...data,
      client_id: data.client_id ?? existing.client_id
    });
    const invoiceNumber = String(data.invoice_number || existing.invoice_number).trim();
    const status = ['draft', 'sent'].includes(data.status) ? data.status : existing.status;

    const result = await query(
      `UPDATE invoices SET
        invoice_number = $2,
        description = $3,
        amount = $4,
        tax_rate = $5,
        tax_amount = $6,
        total_amount = $7,
        currency = $8,
        status = $9,
        invoice_date = $10,
        due_date = $11,
        client_id = $12,
        client_name = $13,
        client_type = $14,
        client_address = $15,
        client_nif = $16,
        client_stat = $17,
        client_rcs = $18,
        client_email = $19,
        client_phone = $20,
        category = $21,
        notes = $22,
        quote_id = $23,
        quote_number = $24,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [
        id,
        invoiceNumber,
        payload.description,
        payload.amount,
        payload.tax_rate,
        payload.tax_amount,
        payload.total_amount,
        payload.currency,
        status,
        payload.invoice_date,
        payload.due_date,
        payload.client_id,
        payload.client_name,
        payload.client_type,
        payload.client_address,
        payload.client_nif,
        payload.client_stat,
        payload.client_rcs,
        payload.client_email,
        payload.client_phone,
        payload.category,
        payload.notes,
        payload.quote_id,
        payload.quote_number
      ]
    );
    return result.rows[0];
  },

  setStatus: async (id, status) => {
    await ensureInvoicesTable();
    const existing = await InvoiceModel.getById(id);
    if (!existing) return null;
    if (!['draft', 'sent', 'cancelled'].includes(status)) {
      const error = new Error('Statut de facture invalide.');
      error.status = 400;
      throw error;
    }
    if (['paid', 'partial'].includes(existing.status)) {
      const error = new Error('Une facture payée ou partiellement payée ne peut pas changer de statut manuellement.');
      error.status = 403;
      throw error;
    }
    const result = await query(
      `UPDATE invoices SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
      [id, status]
    );
    return result.rows[0];
  },

  deleteDraft: async (id) => {
    await ensureInvoicesTable();
    const result = await query(
      `DELETE FROM invoices WHERE id = $1 AND status = 'draft' RETURNING *`,
      [id]
    );
    const deleted = result.rows[0] || null;
    if (deleted) {
      await query(`UPDATE finances SET invoice_id = NULL WHERE invoice_id = $1`, [id]);
    }
    return deleted;
  },

  refreshPaymentStatus: async (invoiceId) => {
    if (!invoiceId) return null;
    await ensureInvoicesTable();
    const invoice = await InvoiceModel.getById(invoiceId);
    if (!invoice) return null;
    if (invoice.status === 'cancelled') return invoice;

    const paidResult = await query(
      `SELECT COALESCE(SUM(COALESCE(total_amount, amount)), 0) AS paid
       FROM finances
       WHERE invoice_id = $1 AND type_transaction = 'revenu' AND is_quote = FALSE`,
      [invoiceId]
    );
    const paid = asNumber(paidResult.rows[0]?.paid);
    const total = asNumber(invoice.total_amount);

    let status = invoice.status;
    if (paid <= 0) {
      if (['paid', 'partial'].includes(status)) status = 'sent';
    } else if (total > 0 && paid + 0.005 >= total) {
      status = 'paid';
    } else {
      status = 'partial';
    }

    const result = await query(
      `UPDATE invoices SET paid_amount = $2, status = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 RETURNING *`,
      [invoiceId, paid, status]
    );
    return result.rows[0];
  },

  // Aligne une facture historique (créée depuis une transaction) sur le nouveau modèle.
  syncFromFinance: async (finance) => {
    await ensureInvoicesTable();
    if (!finance?.id || !finance.invoice_number) return null;

    const amount = asNumber(finance.amount);
    const taxRate = asNumber(finance.tax_rate);
    const taxAmount = asNumber(finance.tax_amount) || (amount * taxRate / 100);
    const totalAmount = asNumber(finance.total_amount) || (amount + taxAmount);
    const paidAmount = totalAmount;
    const description = String(finance.description || 'Facture').trim();
    const invoiceDate = finance.date_transaction || new Date();

    const linkedClient = finance.client_id
      ? await ClientModel.getById(finance.client_id).catch(() => null)
      : null;
    const clientType = linkedClient?.client_type || finance.client_type || 'particulier';
    const clientNif = finance.client_nif || linkedClient?.nif || null;
    const clientStat = finance.client_stat || linkedClient?.stat || null;
    const clientRcs = finance.client_rcs || linkedClient?.rcs || null;

    const existing = await query(
      'SELECT * FROM invoices WHERE legacy_finance_id = $1',
      [finance.id]
    );

    let invoice = existing.rows[0] || null;

    if (invoice) {
      const result = await query(
        `UPDATE invoices SET
          invoice_number = $2,
          description = $3,
          amount = $4,
          tax_rate = $5,
          tax_amount = $6,
          total_amount = $7,
          currency = $8,
          status = CASE WHEN status = 'cancelled' THEN status ELSE 'paid' END,
          invoice_date = $9,
          due_date = $10,
          client_id = $11,
          client_name = $12,
          client_type = $13,
          client_address = $14,
          client_nif = $15,
          client_stat = $16,
          client_rcs = $17,
          client_email = $18,
          client_phone = $19,
          category = $20,
          paid_amount = $21,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *`,
        [
          invoice.id,
          finance.invoice_number,
          description,
          amount,
          taxRate,
          taxAmount,
          totalAmount,
          finance.currency || 'MGA',
          invoiceDate,
          finance.due_date || null,
          finance.client_id || null,
          finance.client_name || null,
          clientType,
          finance.client_address || null,
          clientNif,
          clientStat,
          clientRcs,
          finance.client_email || null,
          finance.client_phone || null,
          finance.category || null,
          paidAmount
        ]
      );
      invoice = result.rows[0];
    } else {
      const result = await query(
        `INSERT INTO invoices (
          id, invoice_number, description, amount, tax_rate, tax_amount, total_amount, currency, status,
          invoice_date, due_date, client_id, client_name, client_type, client_address, client_nif,
          client_stat, client_rcs, client_email, client_phone, category, paid_amount, legacy_finance_id
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,'paid',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22
        )
        ON CONFLICT (invoice_number) DO NOTHING
        RETURNING *`,
        [
          crypto.randomUUID(),
          finance.invoice_number,
          description,
          amount,
          taxRate,
          taxAmount,
          totalAmount,
          finance.currency || 'MGA',
          invoiceDate,
          finance.due_date || null,
          finance.client_id || null,
          finance.client_name || null,
          clientType,
          finance.client_address || null,
          clientNif,
          clientStat,
          clientRcs,
          finance.client_email || null,
          finance.client_phone || null,
          finance.category || null,
          paidAmount,
          finance.id
        ]
      );
      invoice = result.rows[0] || null;
      if (!invoice) {
        const fallback = await query('SELECT * FROM invoices WHERE invoice_number = $1', [finance.invoice_number]);
        invoice = fallback.rows[0] || null;
        if (invoice && !invoice.legacy_finance_id) {
          const adopted = await query(
            'UPDATE invoices SET legacy_finance_id = $2 WHERE id = $1 RETURNING *',
            [invoice.id, finance.id]
          );
          invoice = adopted.rows[0];
        }
      }
    }

    if (invoice) {
      await query('UPDATE finances SET invoice_id = $2 WHERE id = $1', [finance.id, invoice.id]);
    }
    return invoice;
  }
};
