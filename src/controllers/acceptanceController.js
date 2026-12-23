import { AcceptanceModel } from '../models/acceptanceModel.js';
import { FinanceModel } from '../models/financeModel.js';
import { ContractModel } from '../models/contractModel.js';
import { SigningModel } from '../models/signingModel.js';
import {
  createPdfSubmission,
  docusealConfig,
  isDocusealConfigured
} from '../services/docuseal.js';

const httpError = (message, status = 400) => {
  const error = new Error(message);
  error.status = status;
  return error;
};

const buildLink = (token) => `${docusealConfig().publicAppUrl}/accept/${token}`;

const publicLink = (acceptance) => {
  if (!acceptance) return null;
  return {
    token: acceptance.token,
    url: buildLink(acceptance.token),
    status: acceptance.status,
    source_type: acceptance.source_type,
    source_id: acceptance.source_id,
    accepted_at: acceptance.accepted_at,
    refused_at: acceptance.refused_at,
    refusal_reason: acceptance.refusal_reason,
    created_at: acceptance.created_at,
    updated_at: acceptance.updated_at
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
    return {
      source_type: 'quote',
      source_id: String(quote.id),
      status: quote.quote_status || 'final',
      title: quote.quote_number || quote.description || 'Devis',
      client_name: quote.client_name,
      client_email: quote.client_email,
      amount: quote.total_amount || quote.amount,
      currency: quote.currency,
      date: quote.date_transaction
    };
  }

  if (sourceType === 'contract') {
    const contract = await ContractModel.getById(sourceId);
    if (!contract) return null;
    return {
      source_type: 'contract',
      source_id: String(contract.id),
      status: contract.status,
      title: contract.contract_number || contract.title || 'Contrat',
      client_name: contract.client_name,
      client_email: contract.client_email,
      amount: contract.total_amount || contract.amount,
      currency: contract.currency,
      date: contract.start_date || contract.created_at
    };
  }

  return null;
};

const loadDocument = async (sourceType, sourceId) => {
  const settings = await FinanceModel.getSettings().catch(() => ({}));

  if (sourceType === 'quote') {
    let transaction = await FinanceModel.getQuoteById(sourceId);
    if (!transaction) {
      transaction = await FinanceModel.getTransactionById(sourceId);
      if (!transaction?.is_quote) return null;
    }
    return {
      transaction: {
        ...transaction,
        id_transaction: transaction.id,
        client_type: transaction.client_type || 'particulier'
      },
      settings
    };
  }

  if (sourceType === 'contract') {
    const contract = await ContractModel.getById(sourceId);
    if (!contract) return null;
    return { contract, settings };
  }

  return null;
};

const signingUrlForSource = async (sourceType, sourceId) => {
  const signing = await SigningModel.getBySource(sourceType, sourceId);
  if (!signing?.client_token) return null;
  return `${docusealConfig().publicAppUrl}/sign/${signing.client_token}`;
};

const ensureSigningForAcceptance = async (acceptance) => {
  if (!isDocusealConfigured()) {
    throw httpError('La signature électronique n’est pas configurée (DOCUSEAL_API_TOKEN).', 503);
  }

  const existing = await SigningModel.getBySource(acceptance.source_type, acceptance.source_id);
  if (existing?.client_token) return existing;

  if (!acceptance.pdf_base64) {
    throw httpError('Le PDF du document n’est pas prêt pour la signature.', 409);
  }

  const source = await loadSource(acceptance.source_type, acceptance.source_id);
  if (!source) throw httpError('Document introuvable.', 404);

  const email = String(source.client_email || '').trim();
  if (!email) throw httpError('L’e-mail du client est obligatoire pour lancer la signature.', 400);

  const settings = await FinanceModel.getSettings().catch(() => ({}));
  const yotechEmail = String(process.env.DOCUSEAL_YOTECH_EMAIL || settings?.company_email || '').trim();
  if (!yotechEmail) throw httpError('L’e-mail YoTech (signataire interne) est introuvable.', 400);

  const created = await createPdfSubmission({
    name: source.title,
    pdfBase64: acceptance.pdf_base64,
    client: { email, name: source.client_name },
    yotechEmail,
    yotechName: 'YoTech',
    positions: acceptance.positions,
    page: acceptance.page_count,
    page_count: acceptance.page_count
  });

  const signing = await SigningModel.upsertSent({
    ...source,
    client_email: email,
    yotech_email: yotechEmail,
    status: 'sent',
    positions: created.positions,
    page_count: acceptance.page_count || created.positions.page,
    docuseal_submission_id: created.submissionId,
    yotech_embed_src: created.yotech.embed_src,
    client_embed_src: created.client.embed_src,
    yotech_slug: created.yotech.slug,
    client_slug: created.client.slug
  });

  await AcceptanceModel.attachSigning(acceptance.id, signing.id);
  return signing;
};

const applySourceStatus = async (acceptance, status) => {
  if (acceptance.source_type === 'quote') {
    if (status === 'accepted') await FinanceModel.markQuoteAcceptedByClient(acceptance.source_id);
    else await FinanceModel.markQuoteRefused(acceptance.source_id);
    return;
  }
  if (acceptance.source_type === 'contract') {
    if (status === 'accepted') await ContractModel.markAccepted(acceptance.source_id);
    else await ContractModel.markRefused(acceptance.source_id);
  }
};

export const AcceptanceController = {
  createLink: async (req, res) => {
    try {
      const { source_type, source_id, pdf_base64, positions, page_count } = req.body || {};
      if (source_type !== 'quote' && source_type !== 'contract') {
        return res.status(400).json({ error: 'Type de document inconnu.' });
      }
      if (!source_id) return res.status(400).json({ error: 'Document manquant.' });

      const source = await loadSource(source_type, source_id);
      if (!source) return res.status(404).json({ error: 'Document introuvable.' });

      const existing = await AcceptanceModel.getBySource(source_type, source_id);
      if (existing?.status === 'accepted') return res.json(publicLink(existing));
      if (!['final', 'accepted', 'refused'].includes(source.status)) {
        const message = source.status === 'provisional'
          ? 'Convertissez le devis provisoire en devis final avant de générer le lien d’acceptation.'
          : 'Finalisez le document avant de générer le lien d’acceptation.';
        return res.status(400).json({ error: message });
      }

      const acceptance = await AcceptanceModel.upsert({
        source_type,
        source_id: source.source_id,
        pdf_base64,
        positions,
        page_count
      });
      res.status(201).json(publicLink(acceptance));
    } catch (error) {
      console.error('Error creating acceptance link:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  getBySource: async (req, res) => {
    try {
      const { sourceType, sourceId } = req.params;
      const acceptance = await AcceptanceModel.getBySource(sourceType, sourceId);
      if (!acceptance) return res.status(404).json({ error: 'Aucun lien d’acceptation pour ce document.' });
      res.json(publicLink(acceptance));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicShow: async (req, res) => {
    try {
      const acceptance = await AcceptanceModel.getByToken(req.params.token);
      if (!acceptance) return res.status(404).json({ error: 'Lien d’acceptation invalide ou expiré.' });

      const source = await loadSource(acceptance.source_type, acceptance.source_id);
      if (!source) return res.status(404).json({ error: 'Document introuvable.' });

      const document = await loadDocument(acceptance.source_type, acceptance.source_id);
      if (!document) return res.status(404).json({ error: 'Document introuvable.' });

      res.json({
        acceptance: publicLink(acceptance),
        source,
        document,
        signing_url: await signingUrlForSource(acceptance.source_type, acceptance.source_id)
      });
    } catch (error) {
      console.error('Error showing acceptance:', error);
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicAccept: async (req, res) => {
    try {
      const acceptance = await AcceptanceModel.getByToken(req.params.token);
      if (!acceptance) return res.status(404).json({ error: 'Lien d’acceptation invalide ou expiré.' });
      if (acceptance.status === 'refused') {
        return res.status(409).json({ error: 'Ce document a déjà été refusé.' });
      }

      const acceptedByName = String(req.body?.name || '').trim();
      const updated = acceptance.status === 'accepted'
        ? acceptance
        : await AcceptanceModel.markAccepted(acceptance.id, { acceptedByName });

      if (acceptance.status !== 'accepted') {
        await applySourceStatus(updated, 'accepted');
      }

      let signingUrl = await signingUrlForSource(updated.source_type, updated.source_id);
      let signingError = null;
      if (!signingUrl) {
        try {
          const signing = await ensureSigningForAcceptance({ ...updated, pdf_base64: updated.pdf_base64 });
          signingUrl = `${docusealConfig().publicAppUrl}/sign/${signing.client_token}`;
        } catch (error) {
          signingError = error.message || 'Signature indisponible pour le moment.';
          console.error('Error preparing signing after acceptance:', error);
        }
      }

      res.json({
        acceptance: publicLink(updated),
        status: 'accepted',
        signing_url: signingUrl,
        signing_error: signingError
      });
    } catch (error) {
      console.error('Error accepting document:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicRefuse: async (req, res) => {
    try {
      const acceptance = await AcceptanceModel.getByToken(req.params.token);
      if (!acceptance) return res.status(404).json({ error: 'Lien d’acceptation invalide ou expiré.' });
      if (acceptance.status === 'accepted') {
        return res.status(409).json({ error: 'Ce document a déjà été accepté.' });
      }

      const reason = String(req.body?.reason || '').trim();
      const updated = await AcceptanceModel.markRefused(acceptance.id, reason);
      await applySourceStatus(updated, 'refused');

      res.json({ acceptance: publicLink(updated), status: 'refused' });
    } catch (error) {
      console.error('Error refusing document:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  publicSign: async (req, res) => {
    try {
      const acceptance = await AcceptanceModel.getByToken(req.params.token);
      if (!acceptance) return res.status(404).json({ error: 'Lien d’acceptation invalide ou expiré.' });
      if (acceptance.status !== 'accepted') {
        return res.status(409).json({ error: 'Le document doit d’abord être accepté.' });
      }

      const existingUrl = await signingUrlForSource(acceptance.source_type, acceptance.source_id);
      if (existingUrl) return res.json({ signing_url: existingUrl });

      const signing = await ensureSigningForAcceptance(acceptance);
      res.json({ signing_url: `${docusealConfig().publicAppUrl}/sign/${signing.client_token}` });
    } catch (error) {
      console.error('Error preparing signature:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  }
};
