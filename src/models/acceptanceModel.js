import { randomBytes } from 'node:crypto';
import { query } from '../config/db.js';

let ready = false;

export const ensureAcceptancesTable = async () => {
  if (ready) return;
  await query(`
    CREATE TABLE IF NOT EXISTS document_acceptances (
      id SERIAL PRIMARY KEY,
      source_type VARCHAR(20) NOT NULL,
      source_id VARCHAR(64) NOT NULL,
      token VARCHAR(64) UNIQUE NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      pdf_base64 TEXT,
      positions JSONB NOT NULL DEFAULT '{}'::jsonb,
      page_count INTEGER,
      signing_id INTEGER,
      accepted_at TIMESTAMP,
      refused_at TIMESTAMP,
      refusal_reason TEXT,
      accepted_by_name VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`ALTER TABLE document_acceptances ADD COLUMN IF NOT EXISTS signing_id INTEGER`);
  await query(`ALTER TABLE document_acceptances ADD COLUMN IF NOT EXISTS accepted_by_name VARCHAR(255)`);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS document_acceptances_source_idx
    ON document_acceptances (source_type, source_id)
  `);
  ready = true;
};

const newToken = () => randomBytes(24).toString('hex');

const mapRow = (row) => {
  if (!row) return null;
  return {
    ...row,
    positions: typeof row.positions === 'string' ? JSON.parse(row.positions) : (row.positions || {})
  };
};

export const AcceptanceModel = {
  ensure: ensureAcceptancesTable,

  getByToken: async (token) => {
    await ensureAcceptancesTable();
    const result = await query('SELECT * FROM document_acceptances WHERE token = $1', [token]);
    return mapRow(result.rows[0]);
  },

  getBySource: async (sourceType, sourceId) => {
    await ensureAcceptancesTable();
    const result = await query(
      'SELECT * FROM document_acceptances WHERE source_type = $1 AND source_id = $2',
      [sourceType, String(sourceId)]
    );
    return mapRow(result.rows[0]);
  },

  upsert: async ({ source_type, source_id, pdf_base64, positions, page_count }) => {
    await ensureAcceptancesTable();
    const existing = await AcceptanceModel.getBySource(source_type, source_id);

    if (existing) {
      // Une acceptation déjà validée ne doit pas être réinitialisée.
      if (existing.status === 'accepted') return existing;
      const result = await query(
        `UPDATE document_acceptances SET
          pdf_base64 = $2,
          positions = $3,
          page_count = $4,
          status = 'pending',
          accepted_at = NULL,
          refused_at = NULL,
          refusal_reason = NULL,
          signing_id = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *`,
        [
          existing.id,
          pdf_base64 || existing.pdf_base64 || null,
          JSON.stringify(positions || {}),
          page_count || null
        ]
      );
      return mapRow(result.rows[0]);
    }

    const token = newToken();
    const result = await query(
      `INSERT INTO document_acceptances (
        source_type, source_id, token, status, pdf_base64, positions, page_count
      ) VALUES ($1,$2,$3,'pending',$4,$5,$6)
      RETURNING *`,
      [
        source_type,
        String(source_id),
        token,
        pdf_base64 || null,
        JSON.stringify(positions || {}),
        page_count || null
      ]
    );
    return mapRow(result.rows[0]);
  },

  markAccepted: async (id, { acceptedByName } = {}) => {
    await ensureAcceptancesTable();
    const result = await query(
      `UPDATE document_acceptances SET
        status = 'accepted',
        accepted_at = COALESCE(accepted_at, CURRENT_TIMESTAMP),
        accepted_by_name = COALESCE($2, accepted_by_name),
        refused_at = NULL,
        refusal_reason = NULL,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [id, acceptedByName || null]
    );
    return mapRow(result.rows[0]);
  },

  markRefused: async (id, reason) => {
    await ensureAcceptancesTable();
    const result = await query(
      `UPDATE document_acceptances SET
        status = 'refused',
        refused_at = COALESCE(refused_at, CURRENT_TIMESTAMP),
        refusal_reason = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [id, reason || null]
    );
    return mapRow(result.rows[0]);
  },

  attachSigning: async (id, signingId) => {
    await ensureAcceptancesTable();
    const result = await query(
      `UPDATE document_acceptances SET
        signing_id = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [id, signingId || null]
    );
    return mapRow(result.rows[0]);
  }
};
