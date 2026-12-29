import { randomBytes, randomUUID } from 'node:crypto';
import { AssemblyModel } from '../models/assemblyModel.js';
import { FinanceModel } from '../models/financeModel.js';
import { AssociateModel } from '../models/associateModel.js';
import { SigningModel } from '../models/signingModel.js';
import { applyLegalNamesToAssembly, hydratePeople, listManagers } from '../services/peopleNames.js';
import { suggestAssemblyText } from '../services/assemblyDrafting.js';
import {
  applyPhoneOverrides,
  buildConvocationMessage,
  convocationRecipients,
  formatConvocationDate,
  phoneOverridesFromBody,
  todayDateKey
} from '../services/assemblyConvocation.js';
import { isSmsConfigured, sendSms } from '../services/sms.js';
import {
  archiveSubmission,
  createMultiSignerSubmission,
  docusealConfig,
  isDocusealConfigured
} from '../services/docuseal.js';

const newSignerToken = () => randomBytes(24).toString('hex');

const cleanSigner = (signer = {}, index = 0) => ({
  key: String(signer.key || `signer_${index + 1}`).trim(),
  name: String(signer.name || '').trim(),
  role: String(signer.role || `Associé ${index + 1}`).trim(),
  email: String(signer.email || '').trim(),
  phone: String(signer.phone || '').trim()
});

const withSignerLinks = (signing) => {
  if (!signing) return signing;
  const { publicAppUrl, url } = docusealConfig();
  const signers = (signing.signers || []).map((signer) => ({
    ...signer,
    sign_url: signer.token ? `${publicAppUrl}/sign/${signer.token}` : null
  }));
  return {
    ...signing,
    signers,
    script_src: `${url}/js/form.js`
  };
};

const parseAssemblyAnswers = (assembly) => {
  if (!assembly?.answers) return {};
  if (typeof assembly.answers === 'string') {
    try {
      return JSON.parse(assembly.answers);
    } catch {
      return {};
    }
  }
  return assembly.answers;
};

const syncRegistryPhones = async (associates = []) => {
  for (const associate of associates) {
    const registryId = Number(associate?.registry_id);
    const phone = String(associate?.phone || '').trim();
    if (!Number.isInteger(registryId) || registryId <= 0 || !phone) continue;
    const current = await AssociateModel.getById(registryId);
    if (!current) continue;
    if (String(current.phone || '').trim() === phone) continue;
    await AssociateModel.update(registryId, { phone });
  }
};

const persistConvocationPhones = async (assembly, phones = {}) => {
  if (!phones || !Object.keys(phones).length) return assembly;
  const settingsPeople = await hydratePeople(await AssociateModel.getAll({ statuses: ['active'] }));
  const managers = await listManagers(settingsPeople);
  const hydrated = applyLegalNamesToAssembly(parseAssemblyAnswers(assembly), settingsPeople, managers);
  const associates = applyPhoneOverrides(hydrated.answers.associates || [], phones);
  const updated = await AssemblyModel.saveAssociatePhones(assembly.id, phones, associates);
  await syncRegistryPhones(associates);
  return updated || assembly;
};

const loadConvocationContext = async (id, phones = {}) => {
  const assembly = await AssemblyModel.getById(id);
  if (!assembly) return null;
  const settings = (await FinanceModel.getSettings()) || {};
  const people = await hydratePeople(await AssociateModel.getAll({ statuses: ['active'] }));
  const managers = await listManagers(people);
  const hydrated = applyLegalNamesToAssembly(parseAssemblyAnswers(assembly), people, managers);
  const associates = applyPhoneOverrides(hydrated.answers.associates || [], phones);
  const answers = { ...hydrated.answers, associates };
  const recipients = convocationRecipients(associates);
  const message = buildConvocationMessage({
    assembly,
    answers,
    settings: { ...settings, company_manager: hydrated.company_manager }
  });
  return { assembly, settings, answers, recipients, message };
};

export const AssemblyController = {
  getAll: async (req, res) => {
    try {
      const { status, type, search } = req.query;
      res.json(await AssemblyModel.getAll({ status, type, search }));
    } catch (error) {
      console.error('Error listing assemblies:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  suggestText: async (req, res) => {
    try {
      const result = await suggestAssemblyText(req.body || {});
      res.json(result);
    } catch (error) {
      console.error('Error suggesting assembly text:', error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  getNumber: async (_req, res) => {
    try {
      res.json({ assembly_number: await AssemblyModel.generateNumber() });
    } catch (error) {
      console.error('Error generating assembly number:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  getById: async (req, res) => {
    try {
      const assembly = await AssemblyModel.getById(req.params.id);
      if (!assembly) return res.status(404).json({ error: 'Assemblée introuvable' });
      res.json(assembly);
    } catch (error) {
      console.error('Error fetching assembly:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  getPdfData: async (req, res) => {
    try {
      const assembly = await AssemblyModel.getById(req.params.id);
      if (!assembly) return res.status(404).json({ error: 'Assemblée introuvable' });
      const settings = await FinanceModel.getSettings();
      const people = await hydratePeople(await AssociateModel.getAll({ statuses: ['active'] }));
      const managers = await listManagers(people);
      const hydrated = applyLegalNamesToAssembly(assembly.answers || {}, people, managers);
      res.json({
        assembly: { ...assembly, answers: hydrated.answers },
        settings: {
          ...settings,
          company_manager: hydrated.company_manager
        }
      });
    } catch (error) {
      console.error('Error fetching assembly PDF data:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  create: async (req, res) => {
    try {
      const assembly = await AssemblyModel.create(req.body);
      await syncRegistryPhones(parseAssemblyAnswers(assembly).associates || []);
      res.status(201).json(assembly);
    } catch (error) {
      console.error('Error creating assembly:', error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  update: async (req, res) => {
    try {
      const assembly = await AssemblyModel.update(req.params.id, req.body);
      if (!assembly) return res.status(404).json({ error: 'Assemblée introuvable' });
      await syncRegistryPhones(parseAssemblyAnswers(assembly).associates || []);
      res.json(assembly);
    } catch (error) {
      console.error('Error updating assembly:', error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  getConvocationPreview: async (req, res) => {
    try {
      const context = await loadConvocationContext(req.params.id);
      if (!context) return res.status(404).json({ error: 'Assemblée introuvable' });
      if (!formatConvocationDate(context.assembly.held_on || context.answers.held_on)) {
        return res.status(400).json({ error: 'Renseignez la date de l’assemblée avant d’envoyer la convocation.' });
      }
      res.json({
        message: context.message,
        message_bytes: Buffer.byteLength(context.message, 'utf8'),
        recipients: context.recipients,
        sent_at: context.assembly.convocation_sent_at || null,
        last_results: context.assembly.convocation_results || [],
        sms_configured: isSmsConfigured()
      });
    } catch (error) {
      console.error('Error building assembly convocation preview:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  sendConvocation: async (req, res) => {
    try {
      const phones = phoneOverridesFromBody(req.body || {});
      let assembly = await AssemblyModel.getById(req.params.id);
      if (!assembly) return res.status(404).json({ error: 'Assemblée introuvable' });
      if (Object.keys(phones).length) {
        assembly = await persistConvocationPhones(assembly, phones);
      }
      if (req.body?.save_only) {
        const context = await loadConvocationContext(assembly.id);
        return res.json({
          message: context.message,
          message_bytes: Buffer.byteLength(context.message, 'utf8'),
          recipients: context.recipients,
          sent_at: context.assembly.convocation_sent_at || null,
          last_results: context.assembly.convocation_results || [],
          sms_configured: isSmsConfigured(),
          assembly: context.assembly
        });
      }

      const context = await loadConvocationContext(assembly.id);
      if (!formatConvocationDate(context.assembly.held_on || context.answers.held_on)) {
        return res.status(400).json({ error: 'Renseignez la date de l’assemblée avant d’envoyer la convocation.' });
      }
      if (!context.recipients.length) {
        return res.status(400).json({ error: 'Aucun associé n’est renseigné pour cette assemblée.' });
      }
      if (!context.recipients.some((recipient) => recipient.has_phone)) {
        return res.status(400).json({ error: 'Aucun associé de cette assemblée ne dispose d’un numéro de téléphone.' });
      }
      if (!isSmsConfigured()) {
        return res.status(503).json({ error: 'Service SMS non configuré : renseignez BEFIANA_SMS_API_KEY dans le serveur.' });
      }

      const results = [];
      for (const recipient of context.recipients) {
        if (!recipient.has_phone) {
          results.push({
            key: recipient.key,
            name: recipient.name,
            phone: null,
            has_phone: false,
            status: 'missing',
            error: 'Numéro de téléphone manquant'
          });
          continue;
        }
        try {
          const sent = await sendSms({
            phone: recipient.phone,
            message: context.message,
            idempotencyKey: randomUUID()
          });
          results.push({
            key: recipient.key,
            name: recipient.name,
            phone: sent.to || recipient.phone,
            has_phone: true,
            status: 'sent',
            message_id: sent.message_id || null
          });
        } catch (error) {
          results.push({
            key: recipient.key,
            name: recipient.name,
            phone: recipient.phone,
            has_phone: true,
            status: 'failed',
            error: error.message
          });
        }
      }

      const sent = results.filter((item) => item.status === 'sent');
      const failed = results.filter((item) => item.status === 'failed');
      const missing = results.filter((item) => item.status === 'missing');

      if (!sent.length) {
        return res.status(502).json({
          error: failed[0]?.error || 'Aucun SMS n’a pu être envoyé.',
          message: context.message,
          sent,
          failed,
          missing,
          results
        });
      }

      const updated = await AssemblyModel.recordConvocation(context.assembly.id, {
        sentAt: new Date().toISOString(),
        results,
        answersPatch: {
          convening_date: context.answers.convening_date || todayDateKey(),
          convening_mode: 'SMS'
        }
      });

      res.json({
        message: context.message,
        sent,
        failed,
        missing,
        results,
        assembly: updated
      });
    } catch (error) {
      console.error('Error sending assembly convocation:', error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  getSigning: async (req, res) => {
    try {
      const signing = await SigningModel.getBySource('assembly', req.params.id);
      res.json(signing ? withSignerLinks(signing) : null);
    } catch (error) {
      console.error('Error fetching assembly signing:', error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  },

  sign: async (req, res) => {
    try {
      if (!isDocusealConfigured()) {
        return res.status(503).json({ error: 'YoSign n’est pas configuré (DOCUSEAL_API_TOKEN).' });
      }
      const assembly = await AssemblyModel.getById(req.params.id);
      if (!assembly) return res.status(404).json({ error: 'Assemblée introuvable' });
      if (assembly.status !== 'final') {
        return res.status(403).json({ error: 'Finalisez le procès-verbal avant de l’envoyer en signature.' });
      }
      if (assembly.answers?.electronic_signature === false) {
        return res.status(403).json({ error: 'Ce procès-verbal est marqué comme non signé électroniquement.' });
      }

      const { pdf_base64, positions, page_count } = req.body || {};
      if (!pdf_base64) return res.status(400).json({ error: 'Le PDF du procès-verbal est obligatoire.' });

      const signers = (Array.isArray(req.body?.signers) ? req.body.signers : [])
        .map(cleanSigner)
        .filter((signer) => signer.email);
      if (!signers.length) {
        return res.status(400).json({ error: 'Sélectionnez au moins un associé disposant d’un e-mail.' });
      }
      const seenEmails = new Set();
      for (const signer of signers) {
        const email = signer.email.toLowerCase();
        if (seenEmails.has(email)) {
          return res.status(400).json({ error: `L’adresse ${signer.email} est utilisée par plusieurs signataires.` });
        }
        seenEmails.add(email);
      }

      const existingSigning = await SigningModel.getBySource('assembly', assembly.id);

      const created = await createMultiSignerSubmission({
        name: `PV ${assembly.assembly_number || assembly.title}`,
        pdfBase64: pdf_base64,
        signers,
        positions,
        page: page_count,
        sendSms: signers.some((signer) => signer.phone),
        sendEmail: signers.some((signer) => !signer.phone)
      });

      // Un renvoi crée une nouvelle soumission : on archive l'ancienne pour
      // couper ses jobs SMS/email en attente et éviter les relances en boucle.
      if (existingSigning?.docuseal_submission_id) {
        await archiveSubmission(existingSigning.docuseal_submission_id).catch((error) => {
          console.warn('Impossible d’archiver l’ancienne demande de signature :', error.message);
        });
      }

      const storedSigners = created.signers.map((signer) => ({
        ...signer,
        token: newSignerToken(),
        completed_at: null,
        status: 'sent'
      }));
      const first = storedSigners[0];

      const signing = await SigningModel.upsertSent({
        source_type: 'assembly',
        source_id: String(assembly.id),
        title: `PV ${assembly.assembly_number || assembly.title}`,
        client_name: first?.name || 'Associés',
        client_email: first?.email || null,
        yotech_email: null,
        status: 'sent',
        positions: positions || {},
        page_count: page_count || null,
        docuseal_submission_id: created.submissionId,
        yotech_embed_src: null,
        client_embed_src: first?.embed_src || null,
        yotech_slug: null,
        client_slug: first?.slug || null,
        signers: storedSigners
      });

      const sms = {
        provider: 'docuseal',
        requested: Boolean(created.signers.some((signer) => signer.phone)),
        sent: created.signers
          .filter((signer) => signer.phone)
          .map((signer) => ({ name: signer.name, role: signer.role, phone: signer.phone })),
        missing: created.signers
          .filter((signer) => !signer.phone)
          .map((signer) => ({ name: signer.name, role: signer.role }))
      };

      res.status(201).json({
        signing: withSignerLinks(signing),
        links: storedSigners.map((signer) => ({
          key: signer.key,
          name: signer.name,
          role: signer.role,
          url: `${docusealConfig().publicAppUrl}/sign/${signer.token}`
        })),
        sms
      });
    } catch (error) {
      console.error('Error sending assembly for signature:', error);
      res.status(error.status || 500).json({ error: error.message || 'Internal Server Error' });
    }
  },

  remove: async (req, res) => {
    try {
      const deleted = await AssemblyModel.deleteDraft(req.params.id);
      if (!deleted) return res.status(404).json({ error: 'Assemblée introuvable' });
      res.json({ message: 'Brouillon supprimé', deleted });
    } catch (error) {
      console.error('Error deleting assembly:', error);
      if (error.status) return res.status(error.status).json({ error: error.message });
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
};
