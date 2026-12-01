import { ExpenseReportModel } from '../models/expenseReportModel.js';
import { SigningModel } from '../models/signingModel.js';
import { storageService } from '../services/storageService.js';
import { createPdfSubmission, docusealConfig, isDocusealConfigured } from '../services/docuseal.js';
import { isSmsConfigured, normalizePhone, sendSms } from '../services/smsService.js';

const sendError = (res, error, fallback = 'Erreur interne du serveur') => {
  if (error?.status) return res.status(error.status).json({ error: error.message });
  console.error(fallback, error);
  res.status(500).json({ error: fallback });
};

export const ExpenseReportController = {
  getAll: async (req, res) => {
    try {
      const { status, type, search } = req.query;
      res.json(await ExpenseReportModel.getAll({ status, type, search }));
    } catch (error) {
      sendError(res, error, 'Impossible de lister les notes de frais');
    }
  },

  getStats: async (_req, res) => {
    try {
      res.json(await ExpenseReportModel.getStats());
    } catch (error) {
      sendError(res, error, 'Impossible de calculer les statistiques des notes de frais');
    }
  },

  getById: async (req, res) => {
    try {
      const report = await ExpenseReportModel.getById(req.params.id);
      if (!report) return res.status(404).json({ error: 'Note de frais introuvable' });
      res.json(report);
    } catch (error) {
      sendError(res, error);
    }
  },

  getReceiptUrl: async (req, res) => {
    try {
      const key = String(req.query.key || '').trim();
      if (!key) return res.status(400).json({ error: 'Justificatif non précisé.' });

      const report = await ExpenseReportModel.getById(req.params.id);
      if (!report) return res.status(404).json({ error: 'Note de frais introuvable' });

      const owned = (report.items || []).some((item) => item.receipt?.key === key);
      if (!owned) return res.status(404).json({ error: 'Justificatif introuvable pour cette note de frais.' });

      const url = await storageService.getReceiptUrl(key);
      res.json({ url });
    } catch (error) {
      sendError(res, error, 'Impossible d’ouvrir le justificatif');
    }
  },

  create: async (req, res) => {
    try {
      const report = await ExpenseReportModel.create(req.body || {});
      res.status(201).json(report);
    } catch (error) {
      sendError(res, error, 'Impossible de créer la note de frais');
    }
  },

  update: async (req, res) => {
    try {
      const report = await ExpenseReportModel.update(req.params.id, req.body || {});
      if (!report) return res.status(404).json({ error: 'Note de frais introuvable' });
      res.json(report);
    } catch (error) {
      sendError(res, error, 'Impossible de modifier la note de frais');
    }
  },

  setStatus: async (req, res) => {
    try {
      const report = await ExpenseReportModel.setStatus(req.params.id, req.body?.status);
      if (!report) return res.status(404).json({ error: 'Note de frais introuvable' });
      res.json(report);
    } catch (error) {
      sendError(res, error, 'Impossible de changer le statut de la note de frais');
    }
  },

  requestSignature: async (req, res) => {
    try {
      if (!isDocusealConfigured()) {
        return res.status(503).json({ error: 'YoSign n’est pas configuré (DOCUSEAL_API_TOKEN).' });
      }

      const report = await ExpenseReportModel.getById(req.params.id);
      if (!report) return res.status(404).json({ error: 'Note de frais introuvable' });
      if (report.status === 'reimbursed') {
        return res.status(409).json({ error: 'Cette note est déjà traitée ; elle ne peut plus être envoyée en signature.' });
      }

      const existingSigning = await SigningModel.getBySource('expense_report', report.id);
      if (existingSigning?.status === 'completed') {
        return res.status(409).json({ error: 'Cette note de frais est déjà entièrement signée.' });
      }

      const body = req.body || {};
      const updated = await ExpenseReportModel.updateSigningContacts(report.id, {
        employee_email: body.employee_email,
        employee_phone: body.employee_phone,
        manager_name: body.manager_name,
        manager_email: body.manager_email,
        manager_phone: body.manager_phone
      });

      const employeeEmail = String(updated.employee_email || '').trim();
      const managerEmail = String(updated.manager_email || '').trim();
      if (!employeeEmail) {
        return res.status(400).json({ error: 'L’e-mail du collaborateur est obligatoire pour envoyer la note en signature.' });
      }
      if (!managerEmail) {
        return res.status(400).json({ error: 'L’e-mail du gérant est obligatoire pour envoyer la note en signature.' });
      }

      const created = await createPdfSubmission({
        name: `Note de frais ${updated.reference}`,
        pdfBase64: body.pdf_base64,
        client: { email: employeeEmail, name: updated.employee_name },
        clientRole: 'Collaborateur',
        clientPhone: normalizePhone(updated.employee_phone) || undefined,
        yotechEmail: managerEmail,
        yotechName: updated.manager_name || 'Gérant',
        yotechRole: 'Gérant',
        yotechPhone: normalizePhone(updated.manager_phone) || undefined,
        positions: body.positions,
        page: body.page_count,
        sendSms: false,
        sendEmail: false
      });

      const signing = await SigningModel.upsertSent({
        source_type: 'expense_report',
        source_id: String(updated.id),
        title: `Note de frais ${updated.reference}`,
        client_name: updated.employee_name,
        client_email: employeeEmail,
        yotech_email: managerEmail,
        status: 'sent',
        positions: created.positions,
        page_count: body.page_count || created.positions.page,
        docuseal_submission_id: created.submissionId,
        yotech_embed_src: created.yotech.embed_src,
        client_embed_src: created.client.embed_src,
        yotech_slug: created.yotech.slug,
        client_slug: created.client.slug
      });

      const { publicAppUrl, url } = docusealConfig();
      const collaboratorUrl = `${publicAppUrl}/sign/${signing.client_token}`;
      const managerUrl = signing.yotech_token ? `${publicAppUrl}/sign/${signing.yotech_token}` : null;

      const sms = { configured: isSmsConfigured(), sent: [], skipped: [], failed: [] };
      const recipients = [
        { role: 'collaborateur', phone: updated.employee_phone, url: collaboratorUrl },
        { role: 'gérant', phone: updated.manager_phone, url: managerUrl }
      ];
      for (const recipient of recipients) {
        if (!recipient.phone) {
          sms.skipped.push({ role: recipient.role, reason: 'Numéro de téléphone manquant' });
          continue;
        }
        if (!recipient.url) {
          sms.skipped.push({ role: recipient.role, reason: 'Lien de signature indisponible' });
          continue;
        }
        if (!sms.configured) {
          sms.skipped.push({ role: recipient.role, reason: 'Service SMS non configuré' });
          continue;
        }
        try {
          const sent = await sendSms({
            to: recipient.phone,
            message: `YoTech — Note de frais ${updated.reference}. Merci de signer : ${recipient.url}`
          });
          sms.sent.push({ role: recipient.role, phone: sent.to });
        } catch (smsError) {
          sms.failed.push({ role: recipient.role, error: smsError.message || 'Envoi SMS impossible' });
        }
      }

      res.status(201).json({
        signing: {
          ...signing,
          client_sign_url: collaboratorUrl,
          yotech_sign_url: managerUrl,
          script_src: `${url}/js/form.js`
        },
        links: { collaborator: collaboratorUrl, manager: managerUrl },
        sms
      });
    } catch (error) {
      sendError(res, error, 'Impossible d’envoyer la note de frais en signature');
    }
  },

  remove: async (req, res) => {
    try {
      const deleted = await ExpenseReportModel.delete(req.params.id);
      if (!deleted) {
        return res.status(404).json({
          error: 'Note de frais introuvable ou non supprimable (seuls les brouillons et notes refusées peuvent être supprimés).'
        });
      }
      res.json({ message: 'Note de frais supprimée', deleted });
    } catch (error) {
      sendError(res, error, 'Impossible de supprimer la note de frais');
    }
  }
};
