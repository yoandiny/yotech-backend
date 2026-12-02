import { randomBytes } from 'node:crypto';
import { query } from '../config/db.js';

let ready = false;

export const ensureSigningsTable = async () => {
  if (ready) return;
  await query(`
    CREATE TABLE IF NOT EXISTS document_signings (
      id SERIAL PRIMARY KEY,
      source_type VARCHAR(20) NOT NULL,
      source_id VARCHAR(64) NOT NULL,
      title VARCHAR(255) NOT NULL,
      client_name VARCHAR(255),
      client_email VARCHAR(100),
      yotech_email VARCHAR(100),
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      positions JSONB NOT NULL DEFAULT '{}'::jsonb,
      signers JSONB NOT NULL DEFAULT '[]'::jsonb,
      page_count INTEGER,
      docuseal_submission_id INTEGER,
      yotech_embed_src TEXT,
      client_embed_src TEXT,
      yotech_slug VARCHAR(80),
      client_slug VARCHAR(80),
      client_token VARCHAR(64) UNIQUE NOT NULL,
      yotech_token VARCHAR(64) UNIQUE,
      yotech_completed_at TIMESTAMP,
      client_completed_at TIMESTAMP,
      completed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS yotech_email VARCHAR(100)`);
  await query(`ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS yotech_token VARCHAR(64)`);
  await query(`ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS signers JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS document_signings_yotech_token_idx ON document_signings (yotech_token)`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS document_signings_source_idx ON document_signings (source_type, source_id)`);
  ready = true;
};

const newToken = () => randomBytes(24).toString('hex');

const mapRow = (row) => {
  if (!row) return null;
  return {
    ...row,
    positions: typeof row.positions === 'string' ? JSON.parse(row.positions) : row.positions,
    signers: typeof row.signers === 'string' ? JSON.parse(row.signers) : (row.signers || [])
  };
};

const isCompleted = (signer) => Boolean(signer?.completed_at) || signer?.status === 'completed';

const finalizeSignerList = (signers = []) => {
  const list = signers.map((signer) => ({
    ...signer,
    completed_at: signer.completed_at || null,
    status: isCompleted(signer) ? 'completed' : (signer.status || 'sent')
  }));
  const done = list.length > 0 && list.every(isCompleted);
  return { list, done };
};

export const SigningModel = {
  ensure: ensureSigningsTable,

  list: async ({ status } = {}) => {
    await ensureSigningsTable();
    const params = [];
    let sql = 'SELECT * FROM document_signings WHERE 1=1';
    if (status) {
      params.push(status);
      sql += ` AND status = $${params.length}`;
    }
    sql += ' ORDER BY updated_at DESC';
    const result = await query(sql, params);
    return result.rows.map(mapRow);
  },

  getById: async (id) => {
    await ensureSigningsTable();
    const result = await query('SELECT * FROM document_signings WHERE id = $1', [id]);
    return mapRow(result.rows[0]);
  },

  getByToken: async (token) => {
    await ensureSigningsTable();
    const result = await query(
      'SELECT * FROM document_signings WHERE client_token = $1 OR yotech_token = $1 LIMIT 1',
      [token]
    );
    const row = mapRow(result.rows[0]);
    if (row) {
      row.token_role = row.client_token === token ? 'client' : 'yotech';
      return row;
    }

    const signerResult = await query(
      `SELECT * FROM document_signings WHERE signers @> $1::jsonb LIMIT 1`,
      [JSON.stringify([{ token }])]
    );
    const signerRow = mapRow(signerResult.rows[0]);
    if (!signerRow) return null;
    const signer = (signerRow.signers || []).find((item) => item.token === token) || null;
    if (!signer) return null;
    signerRow.token_role = 'signer';
    signerRow.signer = signer;
    return signerRow;
  },

  getBySource: async (sourceType, sourceId) => {
    await ensureSigningsTable();
    const result = await query(
      'SELECT * FROM document_signings WHERE source_type = $1 AND source_id = $2',
      [sourceType, String(sourceId)]
    );
    return mapRow(result.rows[0]);
  },

  getBySubmissionId: async (submissionId) => {
    await ensureSigningsTable();
    const result = await query(
      'SELECT * FROM document_signings WHERE docuseal_submission_id = $1',
      [submissionId]
    );
    return mapRow(result.rows[0]);
  },

  upsertSent: async (data) => {
    await ensureSigningsTable();
    const existing = await SigningModel.getBySource(data.source_type, data.source_id);
    const token = existing?.client_token || newToken();
    const yotechToken = existing?.yotech_token || newToken();
    if (existing) {
      const result = await query(
        `UPDATE document_signings SET
          title = $2,
          client_name = $3,
          client_email = $4,
          yotech_email = $5,
          status = $6,
          positions = $7,
          page_count = $8,
          docuseal_submission_id = $9,
          yotech_embed_src = $10,
          client_embed_src = $11,
          yotech_slug = $12,
          client_slug = $13,
          yotech_token = $14,
          signers = $15,
          yotech_completed_at = NULL,
          client_completed_at = NULL,
          completed_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING *`,
        [
          existing.id,
          data.title,
          data.client_name || null,
          data.client_email,
          data.yotech_email || null,
          data.status || 'sent',
          JSON.stringify(data.positions || {}),
          data.page_count || null,
          data.docuseal_submission_id || null,
          data.yotech_embed_src,
          data.client_embed_src,
          data.yotech_slug || null,
          data.client_slug || null,
          yotechToken,
          JSON.stringify(data.signers || [])
        ]
      );
      return mapRow(result.rows[0]);
    }

    const result = await query(
      `INSERT INTO document_signings (
        source_type, source_id, title, client_name, client_email, yotech_email, status, positions, signers, page_count,
        docuseal_submission_id, yotech_embed_src, client_embed_src, yotech_slug, client_slug, client_token, yotech_token
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      RETURNING *`,
      [
        data.source_type,
        String(data.source_id),
        data.title,
        data.client_name || null,
        data.client_email,
        data.yotech_email || null,
        data.status || 'sent',
        JSON.stringify(data.positions || {}),
        JSON.stringify(data.signers || []),
        data.page_count || null,
        data.docuseal_submission_id || null,
        data.yotech_embed_src,
        data.client_embed_src,
        data.yotech_slug || null,
        data.client_slug || null,
        token,
        yotechToken
      ]
    );
    return mapRow(result.rows[0]);
  },

  applyProgress: async (id, { yotechCompleted, clientCompleted }) => {
    await ensureSigningsTable();
    const row = await SigningModel.getById(id);
    if (!row) return null;
    const yotechAt = yotechCompleted ? (row.yotech_completed_at || new Date()) : row.yotech_completed_at;
    const clientAt = clientCompleted ? (row.client_completed_at || new Date()) : row.client_completed_at;
    const both = Boolean(yotechAt && clientAt);
    const status = both ? 'completed' : (yotechAt && !clientAt ? 'awaiting_client' : (!yotechAt && clientAt ? 'awaiting_yotech' : 'sent'));
    const result = await query(
      `UPDATE document_signings SET
        yotech_completed_at = $2,
        client_completed_at = $3,
        completed_at = $4,
        status = $5,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [id, yotechAt || null, clientAt || null, both ? (row.completed_at || new Date()) : null, status]
    );
    return mapRow(result.rows[0]);
  },

  replaceSigners: async (id, signers = []) => {
    await ensureSigningsTable();
    const { list, done } = finalizeSignerList(signers);
    const result = await query(
      `UPDATE document_signings SET
        signers = $2,
        status = $3,
        completed_at = $4,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $1
      RETURNING *`,
      [id, JSON.stringify(list), done ? 'completed' : 'sent', done ? new Date() : null]
    );
    return mapRow(result.rows[0]);
  },

  applySignerProgress: async (id, signerKey, completed) => {
    await ensureSigningsTable();
    const row = await SigningModel.getById(id);
    if (!row) return null;
    const signers = (row.signers || []).map((signer) => (
      signer.key === signerKey
        ? {
          ...signer,
          status: completed ? 'completed' : 'sent',
          completed_at: completed ? (signer.completed_at || new Date().toISOString()) : signer.completed_at
        }
        : signer
    ));
    return SigningModel.replaceSigners(id, signers);
  }
};
