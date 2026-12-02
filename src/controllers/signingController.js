import { FinanceModel } from '../models/financeModel.js';
import { ContractModel } from '../models/contractModel.js';
import { SigningModel } from '../models/signingModel.js';
import { ExpenseReportModel } from '../models/expenseReportModel.js';
import {
  archiveSubmission,
  createPdfSubmission,
  docusealConfig,
  fetchSubmission,
  isDocusealConfigured,
  resolveYotechSigner,
  DEFAULT_SIGNATURE_POSITIONS
} from '../services/docuseal.js';

const withPublicLink = (row) => {
  if (!row) return row;
  const { publicAppUrl, url } = docusealConfig();
  const signers = Array.isArray(row.signers)
    ? row.signers.map((signer) => ({
      ...signer,
      sign_url: signer.token ? `${publicAppUrl}/sign/${signer.token}` : null
    }))
    : [];
  return {
    ...row,
    signers,
    client_sign_url: `${publicAppUrl}/sign/${row.client_token}`,
    yotech_sign_url: row.yotech_token ? `${publicAppUrl}/sign/${row.yotech_token}` : null,
    script_src: `${url}/js/form.js`
  };
};

const publicView = (row) => {
  if (!row) return null;
  const { url } = docusealConfig();
  const isManager = row.token_role === 'yotech';
  const signer = row.token_role === 'signer' ? row.signer : null;
  return {
    id: row.id,
    title: row.title,
    client_name: signer?.name || row.client_name,
    status: row.status,
    role: signer ? signer.key : (row.token_role || 'client'),
    embed_src: signer ? signer.embed_src : (isManager ? row.yotech_embed_src : row.client_embed_src),
    script_src: `${url}/js/form.js`,
    completed: signer
      ? Boolean(signer.completed_at) || signer.status === 'completed'
      : (isManager ? Boolean(row.yotech_completed_at) : Boolean(row.client_completed_at))
  };
};

const loadSource = async (sourceType, sourceId) => {
  if (sourceType === 'quote') {
    let quote = await FinanceModel.getQuoteById(sourceId);
    if (!quote) {
      quote = await FinanceModel.getTransactionById(sourceId);
      if (!quote?.is_quote) quote = null;
    }
    if (!quote) return null;
    if (quote.quote_status !== 'accepted') {
      const error = new Error('Seuls les devis acceptés peuvent être envoyés en signature.');
      error.status = 400;
      throw error;
    }
    return {
      source_type: 'quote',
      source_id: String(quote.id),
      title: quote.quote_number || quote.description || 'Devis',
      client_name: quote.client_name,
      client_email: quote.client_email
    };
  }
  if (sourceType === 'contract') {
    const contract = await ContractModel.getById(sourceId);
    if (!contract) return null;
    if (contract.status !== 'accepted') {
      const error = new Error('Seuls les contrats acceptés par le client peuvent être envoyés en signature.');
      error.status = 400;
      throw error;
    }
    return {
      source_type: 'contract',
      source_id: String(contract.id),
      title: contract.contract_number || contract.title || 'Contrat',
      client_name: contract.client_name,
      client_email: contract.client_email
    };
  }
  const error = new Error('Type de document inconnu.');
  error.status = 400;
  throw error;
};

const pendingDocuments = async () => {
  const [quotesResult, contracts, signings] = await Promise.all([
    FinanceModel.getHistory(),
    ContractModel.getAll({ status: 'accepted' }),
    SigningModel.list()
  ]);
  const signedKeys = new Set(
    signings
      .filter((item) => item.status === 'completed' || item.status === 'sent' || item.status === 'awaiting_client' || item.status === 'awaiting_yotech')
      .map((item) => `${item.source_type}:${item.source_id}`)
  );
  const quotes = (quotesResult || [])
    .filter((row) => row.is_quote && row.quote_status === 'accepted')
    .filter((row) => !signedKeys.has(`quote:${row.id}`))
    .map((row) => ({
      source_type: 'quote',
      source_id: String(row.id),
      title: row.quote_number || row.description,
      client_name: row.client_name,
      client_email: row.client_email,
      amount: row.total_amount || row.amount,
      currency: row.currency,
      date: row.date_transaction
    }));
  const docs = (contracts || [])
    .filter((row) => !signedKeys.has(`contract:${row.id}`))
    .map((row) => ({
      source_type: 'contract',
      source_id: String(row.id),
      title: row.contract_number || row.title,
      client_name: row.client_name,
      client_email: row.client_email,
      amount: row.total_amount || row.amount,
      currency: row.currency,
      date: row.start_date || row.created_at
    }));
  return [...quotes, ...docs];
};

const syncExpenseReportStatus = async (signing) => {
  if (!signing || signing.source_type !== 'expense_report' || signing.status !== 'completed') return;
  try {
    await ExpenseReportModel.setStatus(signing.source_id, 'approved');
  } catch (error) {
    console.warn('Impossible de valider la note de frais après signature :', error.message);
  }
};

const applySubmissionStatus = async (signing, submission) => {
  const submitters = Array.isArray(submission?.submitters) ? submission.submitters : [];
  const completed = (item) => Boolean(item?.completed_at);
  const normalizeRole = (value) =>
    String(value || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  const roleMatches = (item, aliases) =>
    aliases.map(normalizeRole).includes(normalizeRole(item.role || item.name));

  if (signing.source_type === 'assembly' && Array.isArray(signing.signers)) {
    const updatedSigners = signing.signers.map((signer) => {
      const match =
        submitters.find((item) => String(item.email || '').toLowerCase() === String(signer.email || '').toLowerCase())
        || submitters.find((item) => roleMatches(item, [String(signer.role || '').toLowerCase()]));
      const completedAt = match?.completed_at || signer.completed_at || null;
      return {
        ...signer,
        completed_at: completedAt,
        status: completedAt ? 'completed' : (signer.status || 'sent')
      };
    });
    return SigningModel.replaceSigners(signing.id, updatedSigners);
  }

  const client =
    submitters.find((item) => signing.client_email && item.email === signing.client_email) ||
    submitters.find((item) => roleMatches(item, ['client', 'collaborateur']));
  const yotech =
    submitters.find((item) => signing.yotech_email && item.email === signing.yotech_email) ||
    submitters.find((item) => roleMatches(item, ['yotech', 'gerant', 'gérant']));
  const updated = await SigningModel.applyProgress(signing.id, {
    clientCompleted: completed(client) || Boolean(signing.client_completed_at),
    yotechCompleted: completed(yotech) || Boolean(signing.yotech_completed_at)
  });
  await syncExpenseReportStatus(updated);
  return updated;
};

export const SigningController = {
  config: async (_req, res) => {
    const config = docusealConfig();
    res.json({
      enabled: isDocusealConfigured(),
      script_src: `${config.url}/js/form.js`,
      default_positions: DEFAULT_SIGNATURE_POSITIONS
    });
  },

  inbox: async (_req, res) => {
    try {
      const [pending, signings] = await Promise.all([
        pendingDocuments(),
        SigningModel.list()
      ]);
      res.json({
        pending,
        signings: signings.map(withPublicLink),
        enabled: isDocusealConfigured(),
        script_src: `${docusealConfig().url}/js/form.js`,
        default_positions: DEFAULT_SIGNATURE_POSITIONS
      });
    } catch (error) {
      console.error('Error listing signings:', error);
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  create: async (req, res) => {
    try {
      if (!isDocusealConfigured()) {
        return res.status(503).json({ error: 'YoSign n’est pas configuré (DOCUSEAL_API_TOKEN = jeton d’intégration du compte).' });
      }
      const { source_type, source_id, pdf_base64, positions, page, page_count, client_email } = req.body || {};
      const source = await loadSource(source_type, source_id);
      if (!source) return res.status(404).json({ error: 'Document introuvable.' });
      const email = String(client_email || source.client_email || '').trim();
      source.client_email = email;
      const settings = await FinanceModel.getSettings().catch(() => ({}));
      const signer = resolveYotechSigner({
        actor: req.actor,
        fallbackEmail: settings?.company_email
      });

      const existingSigning = await SigningModel.getBySource(source.source_type, source.source_id);

      const created = await createPdfSubmission({
        name: source.title,
        pdfBase64: pdf_base64,
        client: { email, name: source.client_name },
        actor: req.actor,
        yotechEmail: signer.email,
        yotechName: signer.name,
        positions,
        page: page || page_count,
        completedRedirectUrl: undefined
      });

      // Un renvoi crée une nouvelle soumission : on archive l'ancienne pour
      // couper ses jobs SMS/email en attente et éviter les relances en boucle.
      if (existingSigning?.docuseal_submission_id) {
        await archiveSubmission(existingSigning.docuseal_submission_id).catch((error) => {
          console.warn('Impossible d’archiver l’ancienne demande de signature :', error.message);
        });
      }

      const signing = await SigningModel.upsertSent({
        ...source,
        client_email: email,
        yotech_email: signer.email,
        status: 'sent',
        positions: created.positions,
        page_count: page_count || created.positions.page,
        docuseal_submission_id: created.submissionId,
        yotech_embed_src: created.yotech.embed_src,
        client_embed_src: created.client.embed_src,
        yotech_slug: created.yotech.slug,
        client_slug: created.client.slug
      });
      res.status(201).json(withPublicLink(signing));
    } catch (error) {
      console.error('Error creating signing:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  getById: async (req, res) => {
    try {
      const signing = await SigningModel.getById(req.params.id);
      if (!signing) return res.status(404).json({ error: 'Demande de signature introuvable.' });
      res.json(withPublicLink(signing));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  getBySource: async (req, res) => {
    try {
      const signing = await SigningModel.getBySource(req.params.sourceType, req.params.sourceId);
      res.json(signing ? withPublicLink(signing) : null);
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  refresh: async (req, res) => {
    try {
      const signing = await SigningModel.getById(req.params.id);
      if (!signing) return res.status(404).json({ error: 'Demande de signature introuvable.' });
      if (!signing.docuseal_submission_id) return res.json(withPublicLink(signing));
      const submission = await fetchSubmission(signing.docuseal_submission_id);
      const updated = await applySubmissionStatus(signing, submission);
      res.json(withPublicLink(updated || signing));
    } catch (error) {
      console.error('Error refreshing signing:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  markCompleted: async (req, res) => {
    try {
      const signing = await SigningModel.getById(req.params.id);
      if (!signing) return res.status(404).json({ error: 'Demande de signature introuvable.' });
      const role = String(req.body?.role || '').toLowerCase();
      const updated = await SigningModel.applyProgress(signing.id, {
        yotechCompleted: role === 'yotech' || role === 'both',
        clientCompleted: role === 'client' || role === 'both'
      });
      await syncExpenseReportStatus(updated);
      res.json(withPublicLink(updated));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicShow: async (req, res) => {
    try {
      const signing = await SigningModel.getByToken(req.params.token);
      if (!signing) return res.status(404).json({ error: 'Lien de signature invalide ou expiré.' });
      res.json(publicView(signing));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicCompleted: async (req, res) => {
    try {
      const signing = await SigningModel.getByToken(req.params.token);
      if (!signing) return res.status(404).json({ error: 'Lien de signature invalide ou expiré.' });
      if (signing.token_role === 'signer' && signing.signer?.key) {
        const updated = await SigningModel.applySignerProgress(signing.id, signing.signer.key, true);
        return res.json(publicView({ ...updated, token_role: 'signer', signer: updated?.signers?.find((item) => item.key === signing.signer.key) }));
      }
      const updated = await SigningModel.applyProgress(
        signing.id,
        signing.token_role === 'yotech' ? { yotechCompleted: true } : { clientCompleted: true }
      );
      await syncExpenseReportStatus(updated);
      res.json(publicView({ ...updated, token_role: signing.token_role }));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  webhook: async (req, res) => {
    try {
      const secret = docusealConfig().webhookSecret;
      if (secret) {
        const provided = req.get('x-webhook-secret') || req.get('x-secret-header') || req.query.secret;
        if (provided !== secret) return res.status(401).json({ error: 'Webhook non autorisé.' });
      }
      const eventType = req.body?.event_type;
      const data = req.body?.data || {};
      const submissionId = data.id || data.submission_id;
      if (!submissionId) return res.json({ ok: true });
      const signing = await SigningModel.getBySubmissionId(submissionId);
      if (!signing) return res.json({ ok: true });
      if (eventType === 'submission.completed') {
        if (signing.source_type === 'assembly' && Array.isArray(signing.signers)) {
          const completedAt = new Date().toISOString();
          await SigningModel.replaceSigners(
            signing.id,
            signing.signers.map((signer) => ({
              ...signer,
              status: 'completed',
              completed_at: signer.completed_at || completedAt
            }))
          );
        } else {
          const updated = await SigningModel.applyProgress(signing.id, { yotechCompleted: true, clientCompleted: true });
          await syncExpenseReportStatus(updated);
        }
      } else {
        await applySubmissionStatus(signing, data);
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('Error handling signing webhook:', error);
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  }
};
