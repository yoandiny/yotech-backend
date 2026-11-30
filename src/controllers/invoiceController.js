import { InvoiceModel } from '../models/invoiceModel.js';
import { FinanceModel } from '../models/financeModel.js';

const sendError = (res, error, fallback = 'Internal Server Error') => {
  if (error?.status) return res.status(error.status).json({ error: error.message });
  console.error(fallback, error);
  res.status(500).json({ error: fallback });
};

export const InvoiceController = {
  getAll: async (req, res) => {
    try {
      const { status, search } = req.query;
      res.json(await InvoiceModel.getAll({ status, search }));
    } catch (error) {
      sendError(res, error, 'Impossible de lister les factures');
    }
  },

  getNumber: async (_req, res) => {
    try {
      res.json({ invoice_number: await FinanceModel.generateInvoiceNumber() });
    } catch (error) {
      sendError(res, error, 'Impossible de générer un numéro de facture');
    }
  },

  getById: async (req, res) => {
    try {
      const invoice = await InvoiceModel.getById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Facture introuvable' });
      res.json(invoice);
    } catch (error) {
      sendError(res, error);
    }
  },

  create: async (req, res) => {
    try {
      const data = { ...(req.body || {}) };
      if (!String(data.invoice_number || '').trim()) {
        data.invoice_number = await FinanceModel.generateInvoiceNumber();
      }
      const invoice = await InvoiceModel.create(data);
      res.status(201).json(invoice);
    } catch (error) {
      sendError(res, error, 'Impossible de créer la facture');
    }
  },

  update: async (req, res) => {
    try {
      const invoice = await InvoiceModel.update(req.params.id, req.body || {});
      if (!invoice) return res.status(404).json({ error: 'Facture introuvable' });
      res.json(invoice);
    } catch (error) {
      sendError(res, error, 'Impossible de modifier la facture');
    }
  },

  setStatus: async (req, res) => {
    try {
      const invoice = await InvoiceModel.setStatus(req.params.id, req.body?.status);
      if (!invoice) return res.status(404).json({ error: 'Facture introuvable' });
      res.json(invoice);
    } catch (error) {
      sendError(res, error, 'Impossible de changer le statut de la facture');
    }
  },

  remove: async (req, res) => {
    try {
      const deleted = await InvoiceModel.deleteDraft(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: 'Facture brouillon introuvable' });
      }
      res.json({ message: 'Facture brouillon supprimée', deleted });
    } catch (error) {
      sendError(res, error, 'Impossible de supprimer la facture');
    }
  },

  getPdfData: async (req, res) => {
    try {
      const invoice = await InvoiceModel.getById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Facture introuvable' });
      const settings = await FinanceModel.getSettings();
      res.json({ invoice, settings });
    } catch (error) {
      sendError(res, error, 'Impossible de charger la facture');
    }
  }
};
