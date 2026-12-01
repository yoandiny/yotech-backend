import pool, { query } from '../config/db.js';

let ready = false;

export const EXPENSE_REPORT_TYPES = [
  'mission',
  'deplacement',
  'representation',
  'formation',
  'achats',
  'sante',
  'divers'
];

export const EXPENSE_REPORT_STATUSES = [
  'draft',
  'submitted',
  'approved',
  'reimbursed',
  'rejected'
];

export const EXPENSE_REPORT_COVERAGES = [
  'reimbursement',
  'company',
  'advance',
  'none'
];

const asNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const asText = (value, max = 255) => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
};

const sanitizeReceipt = (value) => {
  if (!value || !value.key) return null;
  return {
    key: String(value.key).slice(0, 512),
    name: value.name ? String(value.name).slice(0, 255) : null,
    mime: value.mime ? String(value.mime).slice(0, 100) : null,
    size: Number(value.size) || 0
  };
};

const normalizeItems = (items) => {
  if (!Array.isArray(items)) return [];
  return items
    .map((item, index) => ({
      expense_date: item?.expense_date || null,
      category: asText(item?.category, 50) || 'divers',
      description: asText(item?.description, 2000) || '',
      amount: Math.max(0, asNumber(item?.amount)),
      receipt: sanitizeReceipt(item?.receipt),
      position: index
    }))
    .filter((item) => item.description);
};

const normalizeReport = (data = {}) => {
  const items = normalizeItems(data.items);
  const reportType = EXPENSE_REPORT_TYPES.includes(data.report_type) ? data.report_type : 'mission';
  const status = EXPENSE_REPORT_STATUSES.includes(data.status) ? data.status : 'draft';
  const currency = ['MGA', 'USD', 'EUR'].includes(data.currency) ? data.currency : 'MGA';
  const coverage = EXPENSE_REPORT_COVERAGES.includes(data.coverage) ? data.coverage : 'reimbursement';

  return {
    employee_name: asText(data.employee_name),
    job_title: asText(data.job_title),
    department: asText(data.department),
    employee_email: asText(data.employee_email),
    employee_phone: asText(data.employee_phone, 30),
    report_type: reportType,
    mission_object: asText(data.mission_object, 2000),
    destination: asText(data.destination),
    period_start: data.period_start || null,
    period_end: data.period_end || null,
    report_date: data.report_date || new Date(),
    currency,
    coverage,
    advance_amount: asNumber(data.advance_amount),
    status,
    manager_name: asText(data.manager_name),
    manager_email: asText(data.manager_email),
    manager_phone: asText(data.manager_phone, 30),
    notes: asText(data.notes, 5000),
    total_amount: items.reduce((sum, item) => sum + item.amount, 0),
    items
  };
};

const badRequest = (message) => {
  const error = new Error(message);
  error.status = 400;
  return error;
};

const validateReport = (report) => {
  if (!report.employee_name) throw badRequest('Le nom du collaborateur est obligatoire.');
  if (!report.items.length) throw badRequest('Ajoutez au moins une ligne de dépense.');
  if (!report.items.some((item) => item.amount > 0)) {
    throw badRequest('Au moins une ligne de dépense doit avoir un montant supérieur à zéro.');
  }
};

const generateReference = async (client = pool) => {
  const year = new Date().getFullYear();
  const prefix = `NF-${year}-`;
  const result = await client.query(
    `SELECT reference FROM expense_reports WHERE reference LIKE $1 ORDER BY reference DESC LIMIT 1`,
    [`${prefix}%`]
  );
  const last = result.rows[0]?.reference || '';
  const match = last.match(/(\d+)$/);
  const next = (match ? Number(match[1]) : 0) + 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
};

const insertItems = async (client, reportId, items) => {
  for (const item of items) {
    await client.query(
      `INSERT INTO expense_report_items (
        report_id, expense_date, category, description, amount, receipt, position
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        reportId,
        item.expense_date,
        item.category,
        item.description,
        item.amount,
        item.receipt ? JSON.stringify(item.receipt) : null,
        item.position
      ]
    );
  }
};

export const ensureExpenseReportsTable = async () => {
  if (ready) return;

  await query(`
    CREATE TABLE IF NOT EXISTS expense_reports (
      id SERIAL PRIMARY KEY,
      reference VARCHAR(50) UNIQUE NOT NULL,
      employee_name VARCHAR(255) NOT NULL,
      job_title VARCHAR(255),
      department VARCHAR(255),
      employee_email VARCHAR(100),
      employee_phone VARCHAR(30),
      report_type VARCHAR(50) NOT NULL DEFAULT 'mission',
      mission_object TEXT,
      destination VARCHAR(255),
      period_start DATE,
      period_end DATE,
      report_date DATE DEFAULT CURRENT_DATE,
      currency VARCHAR(3) DEFAULT 'MGA',
      coverage VARCHAR(30) NOT NULL DEFAULT 'reimbursement',
      advance_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      manager_name VARCHAR(255),
      manager_email VARCHAR(100),
      manager_phone VARCHAR(30),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS expense_report_items (
      id SERIAL PRIMARY KEY,
      report_id INTEGER NOT NULL REFERENCES expense_reports(id) ON DELETE CASCADE,
      expense_date DATE,
      category VARCHAR(50) NOT NULL DEFAULT 'divers',
      description TEXT NOT NULL,
      amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
      receipt JSONB,
      position INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS coverage VARCHAR(30) NOT NULL DEFAULT 'reimbursement'`);
  await query(`ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS employee_email VARCHAR(100)`);
  await query(`ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS employee_phone VARCHAR(30)`);
  await query(`ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS manager_email VARCHAR(100)`);
  await query(`ALTER TABLE expense_reports ADD COLUMN IF NOT EXISTS manager_phone VARCHAR(30)`);
  await query(`CREATE INDEX IF NOT EXISTS expense_reports_status_idx ON expense_reports (status)`);
  await query(`CREATE INDEX IF NOT EXISTS expense_reports_type_idx ON expense_reports (report_type)`);
  await query(`CREATE INDEX IF NOT EXISTS expense_report_items_report_idx ON expense_report_items (report_id)`);

  ready = true;
};

export const ExpenseReportModel = {
  ensure: ensureExpenseReportsTable,

  getAll: async ({ status, type, search } = {}) => {
    await ensureExpenseReportsTable();
    const params = [];
    const clauses = [];

    if (status) {
      params.push(status);
      clauses.push(`r.status = $${params.length}`);
    }
    if (type) {
      params.push(type);
      clauses.push(`r.report_type = $${params.length}`);
    }
    if (search) {
      params.push(`%${String(search).trim()}%`);
      const i = params.length;
      clauses.push(
        `(r.reference ILIKE $${i} OR r.employee_name ILIKE $${i} OR r.mission_object ILIKE $${i} OR r.destination ILIKE $${i})`
      );
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const result = await query(
      `SELECT r.*, COALESCE(COUNT(i.id), 0)::int AS items_count
       FROM expense_reports r
       LEFT JOIN expense_report_items i ON i.report_id = r.id
       ${where}
       GROUP BY r.id
       ORDER BY r.report_date DESC, r.created_at DESC`,
      params
    );
    return result.rows;
  },

  getById: async (id) => {
    await ensureExpenseReportsTable();
    const reportResult = await query('SELECT * FROM expense_reports WHERE id = $1', [id]);
    const report = reportResult.rows[0];
    if (!report) return null;

    const itemsResult = await query(
      'SELECT * FROM expense_report_items WHERE report_id = $1 ORDER BY position ASC, id ASC',
      [id]
    );
    return { ...report, items: itemsResult.rows };
  },

  getStats: async () => {
    await ensureExpenseReportsTable();
    const result = await query(`
      SELECT
        COUNT(*)::int AS total_reports,
        COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts,
        COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted,
        COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
        COALESCE(SUM(total_amount) FILTER (WHERE status IN ('submitted', 'approved')), 0) AS pending_amount,
        COALESCE(SUM(total_amount) FILTER (WHERE status = 'reimbursed'), 0) AS reimbursed_amount
      FROM expense_reports
    `);
    return result.rows[0];
  },

  listManagers: async () => {
    await ensureExpenseReportsTable();
    const managers = [];

    try {
      const result = await query(
        `SELECT id, full_name, email, phone, job_title, 'employee' AS source
         FROM employees
         WHERE COALESCE(status, 'ACTIVE') = 'ACTIVE'
         ORDER BY full_name ASC`
      );
      managers.push(...result.rows);
    } catch (error) {
      console.warn('Impossible de lister les employés responsables :', error.message);
    }

    try {
      // Les comptes ERP/Casdoor (dont le gérant) ne sont pas toujours dupliqués
      // dans les employés. On les ajoute, sans doublonner les e-mails connus.
      const result = await query(
        `SELECT id,
                COALESCE(
                  NULLIF(TRIM(display_name), ''),
                  NULLIF(TRIM(COALESCE(given_names, '') || ' ' || COALESCE(family_name, '')), ''),
                  username
                ) AS full_name,
                email,
                NULL::varchar AS phone,
                CASE role
                  WHEN 'admin' THEN 'Administrateur'
                  WHEN 'associate' THEN 'Associé'
                  ELSE role
                END AS job_title,
                'user' AS source
         FROM users
         ORDER BY full_name ASC`
      );
      const knownEmails = new Set(
        managers.map((manager) => String(manager.email || '').trim().toLowerCase()).filter(Boolean)
      );
      for (const user of result.rows) {
        const email = String(user.email || '').trim().toLowerCase();
        if (email && knownEmails.has(email)) continue;
        managers.push(user);
      }
    } catch (error) {
      console.warn('Impossible de lister les comptes responsables :', error.message);
    }

    return managers.sort((a, b) =>
      String(a.full_name || '').localeCompare(String(b.full_name || ''), 'fr')
    );
  },

  create: async (data = {}) => {
    await ensureExpenseReportsTable();
    const report = normalizeReport(data);
    validateReport(report);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reference = await generateReference(client);
      const inserted = await client.query(
        `INSERT INTO expense_reports (
          reference, employee_name, job_title, department, employee_email, employee_phone,
          report_type, mission_object, destination, period_start, period_end, report_date,
          currency, coverage, advance_amount, total_amount, status,
          manager_name, manager_email, manager_phone, notes
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21
        )
        RETURNING id`,
        [
          reference,
          report.employee_name,
          report.job_title,
          report.department,
          report.employee_email,
          report.employee_phone,
          report.report_type,
          report.mission_object,
          report.destination,
          report.period_start,
          report.period_end,
          report.report_date,
          report.currency,
          report.coverage,
          report.advance_amount,
          report.total_amount,
          report.status,
          report.manager_name,
          report.manager_email,
          report.manager_phone,
          report.notes
        ]
      );
      await insertItems(client, inserted.rows[0].id, report.items);
      await client.query('COMMIT');
      return ExpenseReportModel.getById(inserted.rows[0].id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  update: async (id, data = {}) => {
    await ensureExpenseReportsTable();
    const existing = await ExpenseReportModel.getById(id);
    if (!existing) return null;
    if (!['draft', 'submitted', 'rejected'].includes(existing.status)) {
      const error = new Error('Une note de frais validée ou remboursée ne peut plus être modifiée.');
      error.status = 403;
      throw error;
    }

    const report = normalizeReport({
      ...existing,
      ...data,
      status: data.status && EXPENSE_REPORT_STATUSES.includes(data.status) ? data.status : existing.status,
      items: data.items !== undefined ? data.items : existing.items
    });
    validateReport(report);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE expense_reports SET
          employee_name = $2,
          job_title = $3,
          department = $4,
          employee_email = $5,
          employee_phone = $6,
          report_type = $7,
          mission_object = $8,
          destination = $9,
          period_start = $10,
          period_end = $11,
          report_date = $12,
          currency = $13,
          coverage = $14,
          advance_amount = $15,
          total_amount = $16,
          status = $17,
          manager_name = $18,
          manager_email = $19,
          manager_phone = $20,
          notes = $21,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
        [
          id,
          report.employee_name,
          report.job_title,
          report.department,
          report.employee_email,
          report.employee_phone,
          report.report_type,
          report.mission_object,
          report.destination,
          report.period_start,
          report.period_end,
          report.report_date,
          report.currency,
          report.coverage,
          report.advance_amount,
          report.total_amount,
          report.status,
          report.manager_name,
          report.manager_email,
          report.manager_phone,
          report.notes
        ]
      );
      await client.query('DELETE FROM expense_report_items WHERE report_id = $1', [id]);
      await insertItems(client, id, report.items);
      await client.query('COMMIT');
      return ExpenseReportModel.getById(id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  setStatus: async (id, status) => {
    await ensureExpenseReportsTable();
    if (!EXPENSE_REPORT_STATUSES.includes(status)) {
      throw badRequest('Statut de note de frais invalide.');
    }
    const result = await query(
      `UPDATE expense_reports SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING id`,
      [id, status]
    );
    if (!result.rows[0]) return null;
    return ExpenseReportModel.getById(id);
  },

  updateSigningContacts: async (id, contacts = {}) => {
    await ensureExpenseReportsTable();
    const existing = await ExpenseReportModel.getById(id);
    if (!existing) return null;

    const result = await query(
      `UPDATE expense_reports SET
        employee_email = $2,
        employee_phone = $3,
        manager_name = $4,
        manager_email = $5,
        manager_phone = $6,
        status = CASE WHEN status = 'draft' THEN 'submitted' ELSE status END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING id`,
      [
        id,
        contacts.employee_email !== undefined ? contacts.employee_email || null : existing.employee_email,
        contacts.employee_phone !== undefined ? contacts.employee_phone || null : existing.employee_phone,
        contacts.manager_name !== undefined ? contacts.manager_name || null : existing.manager_name,
        contacts.manager_email !== undefined ? contacts.manager_email || null : existing.manager_email,
        contacts.manager_phone !== undefined ? contacts.manager_phone || null : existing.manager_phone
      ]
    );
    if (!result.rows[0]) return null;
    return ExpenseReportModel.getById(id);
  },

  delete: async (id) => {
    await ensureExpenseReportsTable();
    const result = await query(
      `DELETE FROM expense_reports
       WHERE id = $1 AND status IN ('draft', 'rejected')
       RETURNING *`,
      [id]
    );
    return result.rows[0] || null;
  }
};
