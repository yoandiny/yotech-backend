import { ExpenseReportModel } from '../models/expenseReportModel.js';
import { storageService } from '../services/storageService.js';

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
