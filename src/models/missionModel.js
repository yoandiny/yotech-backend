import { query } from '../config/db.js';

const DEFAULT_STAGES = [
  'Cahier des charges',
  'Conception',
  'Développement',
  'Recette',
  'Livraison',
];

let missionsReady = false;

export const ensureMissionsSchema = async () => {
  if (missionsReady) return;

  await query(`
    CREATE TABLE IF NOT EXISTS missions (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      description TEXT,
      client_name VARCHAR(255) NOT NULL,
      client_contact VARCHAR(255),
      client_email VARCHAR(100),
      client_phone VARCHAR(30),
      status VARCHAR(30) NOT NULL DEFAULT 'prospect',
      progress INTEGER NOT NULL DEFAULT 0,
      priority VARCHAR(20) NOT NULL DEFAULT 'normale',
      start_date DATE,
      end_date DATE,
      deadline DATE,
      budget DECIMAL(15, 2) DEFAULT 0,
      currency VARCHAR(3) DEFAULT 'MGA',
      acompte_percent DECIMAL(5, 2) DEFAULT 30,
      acompte_amount DECIMAL(15, 2) DEFAULT 0,
      acompte_paid BOOLEAN DEFAULT FALSE,
      acompte_date DATE,
      acompte_finance_id VARCHAR(64),
      final_amount DECIMAL(15, 2) DEFAULT 0,
      final_paid BOOLEAN DEFAULT FALSE,
      final_date DATE,
      final_finance_id VARCHAR(64),
      category VARCHAR(100),
      tags TEXT[],
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`ALTER TABLE missions ADD COLUMN IF NOT EXISTS quote_id VARCHAR(64)`);
  await query(`ALTER TABLE missions ADD COLUMN IF NOT EXISTS finance_id VARCHAR(64)`);
  await query(`ALTER TABLE missions ADD COLUMN IF NOT EXISTS client_id INTEGER`);
  await query(`ALTER TABLE missions ADD COLUMN IF NOT EXISTS tax_rate DECIMAL(5, 2) DEFAULT 0`);
  await query(`ALTER TABLE missions ALTER COLUMN quote_id TYPE VARCHAR(64) USING quote_id::text`);
  await query(`ALTER TABLE missions ALTER COLUMN finance_id TYPE VARCHAR(64) USING finance_id::text`);
  await query(`ALTER TABLE missions ALTER COLUMN acompte_finance_id TYPE VARCHAR(64) USING acompte_finance_id::text`);
  await query(`ALTER TABLE missions ALTER COLUMN final_finance_id TYPE VARCHAR(64) USING final_finance_id::text`);

  await query(`
    CREATE TABLE IF NOT EXISTS mission_payments (
      id SERIAL PRIMARY KEY,
      mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      amount DECIMAL(15, 2) NOT NULL,
      payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
      cash_account_id INTEGER,
      kind VARCHAR(20) NOT NULL DEFAULT 'installment',
      finance_id VARCHAR(64),
      accounting_entry_id INTEGER,
      label TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS mission_updates (
      id SERIAL PRIMARY KEY,
      mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      author VARCHAR(100) DEFAULT 'Admin',
      title VARCHAR(255) NOT NULL,
      content TEXT,
      progress_snapshot INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS mission_stages (
      id SERIAL PRIMARY KEY,
      mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      done BOOLEAN NOT NULL DEFAULT FALSE,
      done_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  missionsReady = true;
};

const money = (value) => Math.round((Number(value) || 0) * 100) / 100;

const paymentTotalsSql = `
  SELECT m.*,
         COALESCE(p.paid_total, 0)::numeric AS paid_total,
         GREATEST(COALESCE(m.budget, 0) - COALESCE(p.paid_total, 0), 0)::numeric AS remaining
  FROM missions m
  LEFT JOIN (
    SELECT mission_id, SUM(amount)::numeric AS paid_total
    FROM mission_payments
    GROUP BY mission_id
  ) p ON p.mission_id = m.id
`;

const syncProgressFromStages = async (missionId) => {
  const stages = await query(
    'SELECT done FROM mission_stages WHERE mission_id = $1',
    [missionId]
  );
  if (stages.rows.length === 0) return null;

  const doneCount = stages.rows.filter((row) => row.done).length;
  const progress = Math.round((doneCount / stages.rows.length) * 100);
  const mission = await query('SELECT status FROM missions WHERE id = $1', [missionId]);
  const currentStatus = mission.rows[0]?.status || 'en_cours';
  let nextStatus = currentStatus;

  if (progress === 100 && ['prospect', 'en_cours'].includes(currentStatus)) {
    nextStatus = 'terminee';
  } else if (progress < 100 && currentStatus === 'terminee') {
    nextStatus = 'en_cours';
  }

  const result = await query(
    'UPDATE missions SET progress = $2, status = $3 WHERE id = $1 RETURNING *',
    [missionId, progress, nextStatus]
  );
  return result.rows[0];
};

export const MissionModel = {
  // ─── Liste / Filtres ──────────────────────────────────────────

  getAll: async ({ status, priority, search } = {}) => {
    await ensureMissionsSchema();
    let sql = `${paymentTotalsSql} WHERE 1=1`;
    const params = [];
    let idx = 1;

    if (status) { sql += ` AND m.status = $${idx++}`; params.push(status); }
    if (priority) { sql += ` AND m.priority = $${idx++}`; params.push(priority); }
    if (search) {
      sql += ` AND (m.title ILIKE $${idx} OR m.client_name ILIKE $${idx} OR m.description ILIKE $${idx})`;
      params.push(`%${search}%`); idx++;
    }

    sql += ' ORDER BY m.created_at DESC';
    const result = await query(sql, params);
    return result.rows;
  },

  getById: async (id) => {
    await ensureMissionsSchema();
    const result = await query(`${paymentTotalsSql} WHERE m.id = $1`, [id]);
    return result.rows[0];
  },

  // ─── Création ─────────────────────────────────────────────────

  create: async (data) => {
    await ensureMissionsSchema();
    const {
      title, description, client_name, client_contact,
      client_email, client_phone,
      status, progress, priority,
      start_date, end_date, deadline,
      budget, currency,
      acompte_percent,
      category, tags, notes,
      quote_id, finance_id, client_id, tax_rate,
      acompte_paid, acompte_date, acompte_finance_id,
      final_paid, final_date, final_finance_id,
    } = data;

    const fromQuote = Boolean(quote_id);
    const pct   = parseFloat(acompte_percent ?? (fromQuote ? 100 : 30));
    const total = parseFloat(budget ?? 0);
    const ac    = parseFloat(((pct / 100) * total).toFixed(2));
    const fin   = parseFloat((total - ac).toFixed(2));

    const sql = `
      INSERT INTO missions (
        title, description, client_name, client_contact,
        client_email, client_phone,
        status, progress, priority,
        start_date, end_date, deadline,
        budget, currency,
        acompte_percent, acompte_amount, final_amount,
        acompte_paid, acompte_date, acompte_finance_id,
        final_paid, final_date, final_finance_id,
        category, tags, notes,
        quote_id, finance_id, client_id, tax_rate
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
      RETURNING *
    `;

    const result = await query(sql, [
      title, description || null, client_name,
      client_contact || null, client_email || null, client_phone || null,
      status || (fromQuote ? 'en_cours' : 'prospect'),
      progress ?? 0,
      priority || 'normale',
      start_date || null, end_date || null, deadline || null,
      total, currency || 'MGA',
      pct, ac, fin,
      acompte_paid ?? (fromQuote && pct > 0), fromQuote ? (acompte_date || new Date()) : (acompte_date || null),
      acompte_finance_id || finance_id || null,
      final_paid ?? (fromQuote && pct >= 100), fromQuote && pct >= 100 ? (final_date || new Date()) : (final_date || null),
      pct >= 100 ? (final_finance_id || finance_id || null) : (final_finance_id || null),
      category || null,
      tags && tags.length > 0 ? tags : null,
      notes || null,
      quote_id || null, finance_id || null, client_id || null,
      parseFloat(tax_rate ?? 0) || 0,
    ]);

    const mission = result.rows[0];
    await MissionModel.seedDefaultStages(mission.id);
    return MissionModel.getById(mission.id);
  },

  // ─── Mise à jour générale ──────────────────────────────────────

  update: async (id, data) => {
    await ensureMissionsSchema();
    const existing = await MissionModel.getById(id);
    const sanitized = { ...data };
    delete sanitized.id;
    delete sanitized.created_at;
    delete sanitized.updated_at;
    delete sanitized.stages;

    const fromQuote = Boolean(existing?.quote_id || sanitized.quote_id);
    if (!fromQuote) {
      const total = parseFloat(sanitized.budget ?? existing?.budget ?? 0);
      const pct   = parseFloat(sanitized.acompte_percent ?? existing?.acompte_percent ?? 30);
      if (!isNaN(total) && !isNaN(pct)) {
        sanitized.acompte_amount = parseFloat(((pct / 100) * total).toFixed(2));
        sanitized.final_amount   = parseFloat((total - sanitized.acompte_amount).toFixed(2));
      }
    }

    if (sanitized.start_date === '') sanitized.start_date = null;
    if (sanitized.end_date   === '') sanitized.end_date   = null;
    if (sanitized.deadline   === '') sanitized.deadline   = null;

    const fields   = Object.keys(sanitized);
    const values   = Object.values(sanitized);
    const setClause = fields.map((f, i) => `${f} = $${i + 2}`).join(', ');

    const result = await query(`UPDATE missions SET ${setClause} WHERE id = $1 RETURNING *`, [id, ...values]);
    if (!result.rows[0]) return null;
    return MissionModel.getById(id);
  },

  // ─── Progression rapide ───────────────────────────────────────

  updateProgress: async (id, progress, status) => {
    const result = await query(
      'UPDATE missions SET progress = $2, status = $3 WHERE id = $1 RETURNING *',
      [id, progress, status]
    );
    return result.rows[0];
  },

  // ─── Enregistrement d'un paiement (acompte ou final) ──────────
  // type: 'acompte' | 'final'

  recordPayment: async (id, type, { finance_id, date }) => {
    let sql;
    if (type === 'acompte') {
      sql = `UPDATE missions
             SET acompte_paid = TRUE, acompte_date = $2, acompte_finance_id = $3
             WHERE id = $1 RETURNING *`;
    } else {
      sql = `UPDATE missions
             SET final_paid = TRUE, final_date = $2, final_finance_id = $3
             WHERE id = $1 RETURNING *`;
    }
    await query(sql, [id, date || new Date(), finance_id || null]);
    return MissionModel.getById(id);
  },

  listPayments: async (missionId) => {
    await ensureMissionsSchema();
    const result = await query(
      `SELECT p.*, c.name AS cash_account_name, c.kind AS cash_kind, a.code AS account_code
       FROM mission_payments p
       LEFT JOIN accounting_cash_accounts c ON c.id = p.cash_account_id
       LEFT JOIN accounting_accounts a ON a.id = c.account_id
       WHERE p.mission_id = $1
       ORDER BY p.payment_date ASC, p.id ASC`,
      [missionId]
    );
    return result.rows;
  },

  findPaymentByFinanceId: async (financeId) => {
    await ensureMissionsSchema();
    if (!financeId) return null;
    const result = await query(
      `SELECT * FROM mission_payments WHERE finance_id IS NOT NULL AND finance_id::text = $1 LIMIT 1`,
      [String(financeId)]
    );
    return result.rows[0] || null;
  },

  listUnassignedIncome: async () => {
    await ensureMissionsSchema();
    const result = await query(`
      SELECT f.id, f.description, f.amount, f.total_amount, f.date_transaction,
             f.client_name, f.currency, f.accounting_status, f.cash_account_id,
             f.type_transaction
      FROM finances f
      WHERE COALESCE(f.is_quote, FALSE) = FALSE
        AND COALESCE(f.archived, FALSE) = FALSE
        AND f.type_transaction = 'revenu'
        AND NOT EXISTS (
          SELECT 1 FROM mission_payments p
          WHERE p.finance_id IS NOT NULL AND p.finance_id::text = f.id::text
        )
      ORDER BY f.date_transaction DESC
      LIMIT 80
    `);
    return result.rows;
  },

  addPayment: async (data) => {
    await ensureMissionsSchema();
    const result = await query(
      `INSERT INTO mission_payments
        (mission_id, amount, payment_date, cash_account_id, kind, finance_id, accounting_entry_id, label)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        data.mission_id,
        data.amount,
        data.date || data.payment_date || new Date(),
        data.cash_account_id || null,
        data.kind || 'installment',
        data.finance_id || null,
        data.accounting_entry_id || null,
        data.label || null
      ]
    );
    return result.rows[0];
  },

  paidTotal: (mission) => money(mission?.paid_total),
  remainingOf: (mission) => money(mission?.remaining ?? (Number(mission?.budget || 0) - Number(mission?.paid_total || 0))),

  // ─── Suppression ──────────────────────────────────────────────

  delete: async (id) => {
    const result = await query('DELETE FROM missions WHERE id = $1 RETURNING *', [id]);
    return result.rows[0];
  },

  // ─── Stats ─────────────────────────────────────────────────────

  getStats: async () => {
    const result = await query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'prospect')   AS prospect,
        COUNT(*) FILTER (WHERE status = 'en_cours')   AS en_cours,
        COUNT(*) FILTER (WHERE status = 'en_pause')   AS en_pause,
        COUNT(*) FILTER (WHERE status = 'terminee')   AS terminee,
        COUNT(*) FILTER (WHERE status = 'annulee')    AS annulee,
        COUNT(*)                                        AS total,
        COALESCE(SUM(budget),0)                         AS total_budget,
        COALESCE(SUM(acompte_amount) FILTER (WHERE acompte_paid), 0) AS total_acompte_paid,
        COALESCE(SUM(final_amount)   FILTER (WHERE final_paid),   0) AS total_final_paid,
        COALESCE(AVG(progress),0)                       AS avg_progress
      FROM missions
    `);
    return result.rows[0];
  },

  // ─── Jalons / journal ──────────────────────────────────────────

  getUpdates: async (mission_id) => {
    await ensureMissionsSchema();
    const result = await query(
      'SELECT * FROM mission_updates WHERE mission_id = $1 ORDER BY created_at DESC',
      [mission_id]
    );
    return result.rows;
  },

  addUpdate: async (data) => {
    const { mission_id, author, title, content, progress_snapshot } = data;
    const result = await query(
      `INSERT INTO mission_updates (mission_id, author, title, content, progress_snapshot)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [mission_id, author || 'Admin', title, content || null, progress_snapshot ?? null]
    );
    return result.rows[0];
  },

  getStages: async (mission_id) => {
    await ensureMissionsSchema();
    const result = await query(
      'SELECT * FROM mission_stages WHERE mission_id = $1 ORDER BY position ASC, id ASC',
      [mission_id]
    );
    return result.rows;
  },

  seedDefaultStages: async (mission_id) => {
    await ensureMissionsSchema();
    const existing = await MissionModel.getStages(mission_id);
    if (existing.length > 0) return existing;

    for (const [index, title] of DEFAULT_STAGES.entries()) {
      await query(
        `INSERT INTO mission_stages (mission_id, title, position)
         VALUES ($1, $2, $3)`,
        [mission_id, title, index]
      );
    }
    return MissionModel.getStages(mission_id);
  },

  addStage: async (mission_id, title) => {
    await ensureMissionsSchema();
    const last = await query(
      'SELECT COALESCE(MAX(position), -1) AS max_pos FROM mission_stages WHERE mission_id = $1',
      [mission_id]
    );
    const result = await query(
      `INSERT INTO mission_stages (mission_id, title, position)
       VALUES ($1, $2, $3) RETURNING *`,
      [mission_id, title.trim(), Number(last.rows[0].max_pos) + 1]
    );
    const mission = await syncProgressFromStages(mission_id);
    return { stage: result.rows[0], mission };
  },

  updateStage: async (mission_id, stage_id, { title, done } = {}) => {
    await ensureMissionsSchema();
    const existing = await query(
      'SELECT * FROM mission_stages WHERE id = $2 AND mission_id = $1',
      [mission_id, stage_id]
    );
    if (!existing.rows[0]) return null;
    const nextTitle = title != null ? String(title).trim() : existing.rows[0].title;
    const nextDone = typeof done === 'boolean' ? done : existing.rows[0].done;
    const result = await query(
      `UPDATE mission_stages
       SET title = $3,
           done = $4,
           done_at = CASE
             WHEN $4 AND NOT done THEN CURRENT_TIMESTAMP
             WHEN $4 THEN done_at
             ELSE NULL
           END
       WHERE id = $2 AND mission_id = $1
       RETURNING *`,
      [mission_id, stage_id, nextTitle, nextDone]
    );
    const mission = typeof done === 'boolean'
      ? await syncProgressFromStages(mission_id)
      : await MissionModel.getById(mission_id);
    return { stage: result.rows[0], mission };
  },

  reorderStages: async (mission_id, ids) => {
    await ensureMissionsSchema();
    const current = await MissionModel.getStages(mission_id);
    const currentIds = current.map((stage) => stage.id);
    const unique = new Set(ids);
    if (
      ids.length !== currentIds.length
      || unique.size !== ids.length
      || ids.some((id) => !currentIds.includes(id))
    ) {
      const error = new Error('Liste d\'étapes invalide');
      error.status = 400;
      throw error;
    }
    for (const [position, id] of ids.entries()) {
      await query(
        'UPDATE mission_stages SET position = $1 WHERE id = $2 AND mission_id = $3',
        [position, id, mission_id]
      );
    }
    return MissionModel.getStages(mission_id);
  },

  deleteStage: async (mission_id, stage_id) => {
    await ensureMissionsSchema();
    const result = await query(
      'DELETE FROM mission_stages WHERE id = $2 AND mission_id = $1 RETURNING *',
      [mission_id, stage_id]
    );
    if (!result.rows[0]) return null;
    const mission = await syncProgressFromStages(mission_id);
    return { stage: result.rows[0], mission };
  },
};
