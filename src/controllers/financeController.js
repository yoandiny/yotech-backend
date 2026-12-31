import { FinanceModel } from '../models/financeModel.js';
import { InvoiceModel } from '../models/invoiceModel.js';
import { ClientModel } from '../models/clientModel.js';
import { storageService, StorageError } from '../services/storageService.js';
import { MissionModel } from '../models/missionModel.js';
import { handleFinanceDelete, postFinanceTransaction, postMissionBalance, postQuoteReceipt, syncFinanceAccounting } from '../services/transactionPosting.js';
import { suggestPrestationsList } from '../services/quoteDrafting.js';
import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';

const validateJustificatif = (body) => {
  if (!body?.justificatif) return;
  if (body.type !== 'dépense') {
    const error = new Error('Un justificatif ne peut être joint qu’à une dépense.');
    error.status = 400;
    throw error;
  }
  if (!body.justificatif.key) {
    const error = new Error('Justificatif invalide.');
    error.status = 400;
    throw error;
  }
};

const refreshInvoices = async (...invoiceIds) => {
  for (const invoiceId of new Set(invoiceIds.filter(Boolean))) {
    try {
      await InvoiceModel.refreshPaymentStatus(invoiceId);
    } catch (error) {
      console.warn(`Impossible de recalculer la facture ${invoiceId}:`, error.message);
    }
  }
};

// Une transaction marquée "facture" reste synchronisée avec l'espace Factures.
const syncInvoiceFromFinance = async (transaction) => {
  if (!transaction?.is_invoice) return transaction;
  try {
    const invoice = await InvoiceModel.syncFromFinance(transaction);
    if (invoice?.id) return { ...transaction, invoice_id: invoice.id };
  } catch (error) {
    console.warn('Impossible de synchroniser la facture historique:', error.message);
  }
  return transaction;
};

export const getStats = async (req, res) => {
  try {
    const { year, startDate, endDate } = req.query;
    const currentYear = year || new Date().getFullYear();
    
    const [stats, overallStats, recentTransactions] = await Promise.all([
      FinanceModel.getStats(currentYear, startDate, endDate),
      FinanceModel.getOverallStats(),
      FinanceModel.getRecentTransactions(10, currentYear)
    ]);

    res.json({
      stats: {
        totalIncome: parseFloat(stats.total_income || 0),
        totalExpenses: parseFloat(stats.total_expenses || 0),
        netProfit: parseFloat(stats.net_profit || 0)
      },
      overallStats: {
        totalIncome: parseFloat(overallStats.total_income || 0),
        totalExpenses: parseFloat(overallStats.total_expenses || 0),
        netProfit: parseFloat(overallStats.net_profit || 0)
      },
      recentTransactions
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getChartData = async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30;
    const data = await FinanceModel.getChartData(days);
    const formattedData = data.map(row => ({
      date: new Date(row.date).toISOString().split('T')[0],
      income: parseFloat(row.income),
      expense: parseFloat(row.expense)
    }));
    res.json(formattedData);
  } catch (error) {
    console.error('Error fetching chart data:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getExpensesByCategory = async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = req.query.month;
    const data = await FinanceModel.getExpensesByCategory(year, month);
    res.json(data);
  } catch (error) {
    console.error('Error fetching expenses by category:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getIncomeByCategory = async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const month = req.query.month;
    const data = await FinanceModel.getIncomeByCategory(year, month);
    res.json(data);
  } catch (error) {
    console.error('Error fetching income by category:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};



const isQuotePayload = (transaction, body) =>
  Boolean(transaction?.is_quote || body?.is_quote);

export const createTransaction = async (req, res) => {
  try {
    validateJustificatif(req.body);
    const transaction = await FinanceModel.addTransaction(req.body);
    if (isQuotePayload(transaction, req.body)) {
      return res.status(201).json(transaction);
    }
    const withInvoice = await syncInvoiceFromFinance(transaction);
    const synced = await syncFinanceAccounting(
      { ...withInvoice, cash_account_id: req.body.cash_account_id || withInvoice.cash_account_id },
      { autoPost: req.body.auto_post !== false && req.body.auto_post !== 'false', actorId: req.actor?.id }
    );
    await refreshInvoices(req.body.invoice_id, withInvoice.invoice_id);
    res.status(201).json({ ...synced, invoice_id: withInvoice.invoice_id ?? synced.invoice_id ?? null });
  } catch (error) {
    console.error('Error creating transaction:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getHistory = async (req, res) => {
  try {
    const { month, year, include_archived } = req.query;
    const includeArchived = include_archived !== 'false' && include_archived !== '0';
    const history = await FinanceModel.getHistory(month, year, { includeArchived });
    res.json(history);
  } catch (error) {
    console.error('Error fetching history:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const updateTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const isQuote = Boolean(req.body?.is_quote);
    let existing = null;

    if (!isQuote) {
      existing = await FinanceModel.getTransactionById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Transaction introuvable' });
      }
      if (req.body.justificatif === undefined && existing.justificatif) {
        req.body.justificatif = existing.justificatif;
      }
    }

    const previousInvoiceId = existing?.invoice_id || null;

    validateJustificatif(req.body);
    const transaction = await FinanceModel.updateTransaction(id, req.body);
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction introuvable' });
    }
    if (existing?.justificatif?.key && existing.justificatif.key !== transaction.justificatif?.key) {
      storageService.deleteReceipt(existing.justificatif.key).catch((error) => {
        console.warn('Impossible de supprimer l’ancien justificatif S3:', error.message);
      });
    }
    if (isQuotePayload(transaction, req.body)) return res.json(transaction);
    const withInvoice = await syncInvoiceFromFinance(transaction);
    const synced = await syncFinanceAccounting(
      { ...withInvoice, cash_account_id: req.body.cash_account_id || withInvoice.cash_account_id },
      { autoPost: req.body.auto_post !== false && req.body.auto_post !== 'false', actorId: req.actor?.id }
    );
    await refreshInvoices(previousInvoiceId, withInvoice.invoice_id);
    res.json({ ...synced, invoice_id: withInvoice.invoice_id ?? synced.invoice_id ?? null });
  } catch (error) {
    console.error('Error updating transaction:', error);
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const deleteTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await FinanceModel.getTransactionById(id);
    if (!existing) {
      return res.status(404).json({ error: 'Transaction introuvable' });
    }
    await handleFinanceDelete(existing, req.actor?.id);
    const deleted = await FinanceModel.delete(id);
    if (existing.justificatif?.key) {
      storageService.deleteReceipt(existing.justificatif.key).catch((error) => {
        console.warn('Impossible de supprimer le justificatif S3:', error.message);
      });
    }
    await refreshInvoices(existing.invoice_id);
    res.json({ message: 'Transaction deleted successfully', deleted });
  } catch (error) {
    console.error('Error deleting transaction:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const postTransactionAccounting = async (req, res) => {
  try {
    const transaction = await FinanceModel.getTransactionById(req.params.id);
    if (!transaction) return res.status(404).json({ error: 'Transaction introuvable' });
    const posted = await postFinanceTransaction(
      { ...transaction, cash_account_id: req.body?.cash_account_id || transaction.cash_account_id },
      { actorId: req.actor?.id }
    );
    res.json(posted);
  } catch (error) {
    console.error('Error posting transaction accounting:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

export const deleteQuote = async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await FinanceModel.deleteDraftQuote(id);
    if (!deleted) {
      return res.status(404).json({ error: 'Devis introuvable' });
    }
    res.json({ message: 'Devis supprimé', deleted });
  } catch (error) {
    console.error('Error deleting quote:', error);
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const finalizeQuote = async (req, res) => {
  try {
    const finalized = await FinanceModel.finalizeQuote(req.params.id);
    if (!finalized) {
      return res.status(404).json({ error: 'Devis introuvable' });
    }
    res.json(finalized);
  } catch (error) {
    console.error('Error finalizing quote:', error);
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const duplicateQuote = async (req, res) => {
  try {
    const { id } = req.params;
    const duplicated = await FinanceModel.duplicateQuote(id);
    if (!duplicated) {
      return res.status(404).json({ error: 'Devis introuvable' });
    }
    res.status(201).json({
      ...duplicated,
      is_quote: true,
      id_transaction: duplicated.id
    });
  } catch (error) {
    console.error('Error duplicating quote:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

export const acceptQuote = async (req, res) => {
  try {
    const { id } = req.params;
    const quote = await FinanceModel.getQuoteById(id);
    if (!quote) {
      return res.status(404).json({ error: 'Devis introuvable' });
    }
    if (quote.quote_status === 'draft') {
      return res.status(400).json({ error: 'Finalisez le devis avant d\'enregistrer le paiement' });
    }
    if (quote.quote_status === 'provisional') {
      return res.status(400).json({ error: 'Convertissez le devis provisoire en devis final avant d\'enregistrer le paiement' });
    }
    if (quote.quote_status === 'refused') {
      return res.status(400).json({ error: 'Ce devis a été refusé par le client.' });
    }
    if (quote.mission_id) {
      return res.status(409).json({ error: 'Ce devis a déjà été validé' });
    }

    const percent = Number(req.body?.percent);
    const cashAccountId = req.body?.cash_account_id;
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return res.status(400).json({ error: 'Indiquez le pourcentage dû sur la prestation (entre 0 et 100, exclu 0).' });
    }
    if (!cashAccountId) {
      return res.status(400).json({ error: 'Indiquez le moyen de paiement.' });
    }

    const quoteHt = Number(quote.amount) || 0;
    const quoteTax = Number(quote.tax_amount) || 0;
    const quoteTtc = Number(quote.total_amount) || (quoteHt + quoteTax);
    const paidHt = Math.round((quoteHt * percent / 100) * 100) / 100;
    const today = req.body?.date || new Date().toISOString().split('T')[0];

    const transaction = await FinanceModel.addTransaction({
      description: `Acompte ${percent}% devis ${quote.quote_number} — ${quote.description}`,
      amount: paidHt,
      type: 'revenu',
      date: today,
      category: quote.category || 'Prestation',
      currency: quote.currency || 'MGA',
      client_name: quote.client_name,
      client_type: quote.client_type,
      client_email: quote.client_email,
      client_phone: quote.client_phone,
      client_address: quote.client_address,
      client_nif: quote.client_nif,
      client_stat: quote.client_stat,
      client_id: quote.client_id,
      tax_rate: quote.tax_rate || 0,
      apply_tax: Number(quote.tax_rate) > 0,
      quote_number: quote.quote_number,
      cash_account_id: cashAccountId
    });

    const fullyPaid = percent >= 100;
    let posted = transaction;
    try {
      posted = fullyPaid
        ? await postMissionBalance(transaction, {
          actorId: req.actor?.id,
          cashAccountId,
          missionTtc: quoteTtc,
          taxRate: quote.tax_rate,
          advancesTtc: 0
        })
        : await postQuoteReceipt(transaction, {
          actorId: req.actor?.id,
          cashAccountId
        });
    } catch (error) {
      posted = { ...transaction, accounting_status: 'error', accounting_error: error.message, accounting_failed: true };
    }
    const mission = await MissionModel.create({
      title: quote.description,
      description: quote.prestations_details || null,
      client_name: quote.client_name || 'Client',
      client_email: quote.client_email,
      client_phone: quote.client_phone,
      status: 'en_cours',
      progress: 0,
      priority: 'normale',
      start_date: today,
      deadline: quote.due_date || null,
      budget: quoteTtc,
      currency: quote.currency || 'MGA',
      category: quote.category || null,
      notes: `Mission créée automatiquement depuis le devis ${quote.quote_number} — acompte ${percent}%`,
      quote_id: quote.id,
      finance_id: transaction.id,
      client_id: quote.client_id,
      tax_rate: quote.tax_rate || 0,
      acompte_percent: percent,
      acompte_paid: true,
      acompte_date: today,
      acompte_finance_id: transaction.id,
      final_paid: fullyPaid,
      final_date: fullyPaid ? today : null,
      final_finance_id: fullyPaid ? transaction.id : null,
    });

    const paidTtc = Number(posted.total_amount || posted.amount) || (paidHt * (1 + Number(quote.tax_rate || 0) / 100));
    await MissionModel.addPayment({
      mission_id: mission.id,
      amount: paidTtc,
      date: today,
      cash_account_id: cashAccountId,
      kind: fullyPaid ? 'balance' : 'installment',
      finance_id: transaction.id,
      accounting_entry_id: posted.accounting_entry_id,
      label: transaction.description
    });

    await MissionModel.addUpdate({
      mission_id: mission.id,
      author: 'Système',
      title: 'Mission créée',
      content: `Acompte de ${percent}% reçu pour le devis ${quote.quote_number} (${posted.total_amount || posted.amount} ${quote.currency || 'MGA'}). La mission démarre.`,
      progress_snapshot: 0,
    });

    const updatedQuote = await FinanceModel.markQuoteAccepted(quote.id, {
      mission_id: mission.id,
      finance_id: transaction.id,
      paid_percent: percent,
      cash_account_id: cashAccountId,
      accounting_entry_id: posted.accounting_entry_id
    });

    res.json({
      quote: { ...updatedQuote, is_quote: true, id_transaction: updatedQuote.id },
      transaction: posted,
      mission
    });
  } catch (error) {
    console.error('Error accepting quote:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

export const getTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const transaction = await FinanceModel.getTransactionById(id);
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction introuvable' });
    }
    res.json(transaction);
  } catch (error) {
    console.error('Error fetching transaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getGoal = async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const goal = await FinanceModel.getGoal(year);
    res.json(goal || { year, goal_amount: 0 });
  } catch (error) {
    console.error('Error fetching goal:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const setGoal = async (req, res) => {
  try {
    const { year, goal_amount } = req.body;
    const goal = await FinanceModel.setGoal(year, goal_amount);
    res.json(goal);
  } catch (error) {
    console.error('Error setting goal:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getSettings = async (req, res) => {
  try {
    const settings = await FinanceModel.getSettings();
    res.json(settings);
  } catch (error) {
    console.error('Error fetching settings:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const updateSettings = async (req, res) => {
  try {
    const settings = await FinanceModel.updateSettings(req.body);
    res.json(settings);
  } catch (error) {
    console.error('Error updating settings:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const uploadExpenseReceipt = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier reçu.' });
    }
    const uploaded = await storageService.uploadReceipt(req.file);
    const url = await storageService.getReceiptUrl(uploaded.key);
    return res.status(201).json({ ...uploaded, url });
  } catch (error) {
    if (error instanceof StorageError || error.status) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    console.error('Error uploading expense receipt:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getExpenseReceiptUrl = async (req, res) => {
  try {
    const transaction = await FinanceModel.getTransactionById(req.params.id);
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction introuvable' });
    }
    const justificatif = transaction.justificatif;
    if (!justificatif?.key) {
      return res.status(404).json({ error: 'Aucun justificatif pour cette transaction.' });
    }
    const url = await storageService.getReceiptUrl(justificatif.key);
    return res.json({
      url,
      name: justificatif.name || null,
      mime: justificatif.mime || null,
      size: justificatif.size || 0
    });
  } catch (error) {
    if (error instanceof StorageError || error.status) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    console.error('Error fetching expense receipt:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

const maskApiKey = (key) => {
  const text = String(key || '');
  if (text.length <= 12) return `${text.slice(0, 4)}••••`;
  return `${text.slice(0, 8)}${'•'.repeat(Math.min(16, text.length - 12))}${text.slice(-4)}`;
};

export const getYopackApiKey = async (req, res) => {
  try {
    await FinanceModel.ensureSettingsColumns();
    const stored = await FinanceModel.getYopackApiKey();
    const envKey = process.env.YOPACK_API_KEY || '';
    if (stored.key) {
      return res.json({
        configured: true,
        required: true,
        source: 'settings',
        api_key: stored.key,
        masked: maskApiKey(stored.key),
        created_at: stored.created_at
      });
    }
    if (envKey) {
      return res.json({
        configured: true,
        required: stored.required,
        source: 'env',
        api_key: null,
        masked: maskApiKey(envKey),
        created_at: null
      });
    }
    return res.json({
      configured: false,
      required: stored.required,
      source: 'none',
      api_key: null,
      masked: null,
      created_at: null
    });
  } catch (error) {
    console.error('Error fetching YoPack API key:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const generateYopackApiKey = async (req, res) => {
  try {
    const generated = await FinanceModel.generateYopackApiKey();
    res.status(201).json({
      configured: true,
      required: true,
      source: 'settings',
      api_key: generated.api_key,
      masked: maskApiKey(generated.api_key),
      created_at: generated.created_at
    });
  } catch (error) {
    console.error('Error generating YoPack API key:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const revokeYopackApiKey = async (req, res) => {
  try {
    await FinanceModel.revokeYopackApiKey();
    const envKey = process.env.YOPACK_API_KEY || '';
    res.json({
      configured: Boolean(envKey),
      required: true,
      source: envKey ? 'env' : 'none',
      api_key: null,
      masked: envKey ? maskApiKey(envKey) : null,
      created_at: null
    });
  } catch (error) {
    console.error('Error revoking YoPack API key:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const generateInvoiceNumber = async (req, res) => {
  try {
    const invoiceNumber = await FinanceModel.generateInvoiceNumber();
    res.json({ invoice_number: invoiceNumber });
  } catch (error) {
    console.error('Error generating invoice number:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const suggestQuotePrestations = async (req, res) => {
  try {
    const result = await suggestPrestationsList(req.body || {});
    res.json(result);
  } catch (error) {
    console.error('Error suggesting quote prestations:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

export const generateQuoteNumber = async (req, res) => {
  try {
    const quoteNumber = await FinanceModel.generateQuoteNumber();
    res.json({ quote_number: quoteNumber });
  } catch (error) {
    console.error('Error generating quote number:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const invoiceTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const invoiceData = req.body;
    
    const transaction = await FinanceModel.getTransactionById(id);
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction introuvable' });
    }
    if (transaction.type_transaction !== 'revenu') {
      return res.status(400).json({ error: 'Seules les transactions de type revenu peuvent être facturées' });
    }

    const settings = await FinanceModel.getSettings();
    if (invoiceData.tax_rate == null) {
      invoiceData.tax_rate = settings.tax_rate || 0;
    }
    if (!invoiceData.invoice_number) {
      invoiceData.invoice_number = await FinanceModel.generateInvoiceNumber();
    }

    const invoice = await FinanceModel.invoiceTransaction(id, invoiceData);
    const syncedInvoice = await InvoiceModel.syncFromFinance(invoice);
    if (syncedInvoice?.id) await refreshInvoices(syncedInvoice.id);
    res.json({ ...invoice, invoice_id: syncedInvoice?.id || invoice.invoice_id || null });
  } catch (error) {
    console.error('Error creating invoice from transaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const generateInvoicePDF = async (req, res) => {
  try {
    const { id } = req.params;

    const transactionResult = await FinanceModel.getTransactionById(id);
    if (!transactionResult || !transactionResult.is_invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const transaction = { ...transactionResult };
    if (transaction.client_id) {
      try {
        const client = await ClientModel.getById(transaction.client_id);
        if (client) {
          transaction.client_type = client.client_type || transaction.client_type;
          transaction.client_nif = transaction.client_nif || client.nif;
          transaction.client_stat = transaction.client_stat || client.stat;
          transaction.client_rcs = transaction.client_rcs || client.rcs;
        }
      } catch (error) {
        console.warn('Informations client non chargées pour la facture:', error.message);
      }
    }
    const settings = await FinanceModel.getSettings();

    const doc = new PDFDocument({
      size: 'A4',
      margin: 40,
      bufferPages: true
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=facture-${transaction.invoice_number}.pdf`);

    doc.pipe(res);

    const companyName = settings.company_name || 'YoTech Compute';
    const companyAddress = settings.company_address || '101 Antananarivo, Madagascar';
    const companyNIF = settings.company_nif || '1000000000';
    const companySTAT = settings.company_stat || '1000000000';
    const companyRCS = (settings.company_rcs || '').trim();
    const companyEmail = settings.company_email || 'contact@yotech-compute.com';
    const companyPhone = settings.company_phone || '';

    const formatMGA = (amount) => {
      const formatted = new Intl.NumberFormat('fr-FR', {
        maximumFractionDigits: 0,
        minimumFractionDigits: 0
      }).format(parseFloat(amount || 0));
      return formatted.replace(/[\u202f\u00a0]/g, ' ');
    };

    const invoiceDate = new Date(transaction.date_transaction).toLocaleDateString('fr-FR');
    const dueDate = transaction.due_date ? new Date(transaction.due_date).toLocaleDateString('fr-FR') : '';
    const description = transaction.description || 'Service facturé';
    const amountHT = parseFloat(transaction.amount || 0);
    const taxAmount = parseFloat(transaction.tax_amount || 0);
    const totalAmount = parseFloat(transaction.total_amount || amountHT + taxAmount);
    const taxRate = parseFloat(transaction.tax_rate || 0);

    const amountFontSize = (value) => {
      const length = formatMGA(value).length;
      return length > 14 ? 9 : length > 12 ? 10 : 11;
    };

    // --- Header ---
    const logoPath = path.join(process.cwd(), 'src', 'assets', 'logo.png');
    if (fs.existsSync(logoPath)) {
      doc.image(logoPath, 40, 35, { width: 100 });
    } else {
      doc.fillColor('#4f46e5').font('Helvetica-Bold').fontSize(24).text('YoTech', 40, 40);
      doc.fontSize(10).text('Compute', 40, 65);
    }

    doc.fillColor('#1e1b4b').font('Helvetica-Bold').fontSize(28).text('FACTURE', 0, 40, { align: 'right' });
    doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(10).text(`N° ${transaction.invoice_number}`, 0, 75, { align: 'right' });
    
    doc.moveDown(2);

    // --- Info Grid ---
    const gridY = 130;
    
    // De:
    doc.fillColor('#4f46e5').font('Helvetica-Bold').fontSize(9).text('ÉMETTEUR', 40, gridY);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(companyName, 40, gridY + 15);
    doc.fillColor('#475569').font('Helvetica').fontSize(9);
    doc.text(companyAddress, 40, gridY + 30, { width: 200 });
    doc.text(`NIF: ${companyNIF} | STAT: ${companySTAT}`, 40, doc.y + 2);
    if (companyRCS) doc.text(`RCS: ${companyRCS}`, 40, doc.y + 2);
    if (companyEmail) doc.text(companyEmail, 40, doc.y + 2);

    // À:
    const clientX = 320;
    doc.fillColor('#4f46e5').font('Helvetica-Bold').fontSize(9).text('DESTINATAIRE', clientX, gridY);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(11).text(transaction.client_name || 'Client', clientX, gridY + 15);
    doc.fillColor('#475569').font('Helvetica').fontSize(9);
    if (transaction.client_address) doc.text(transaction.client_address, clientX, doc.y + 2, { width: 220 });
    const clientNif = (transaction.client_nif || '').trim();
    const clientStat = (transaction.client_stat || '').trim();
    const clientRcs = (transaction.client_rcs || '').trim();
    if (transaction.client_type === 'entreprise' || clientNif || clientStat || clientRcs) {
      doc.text(`NIF: ${clientNif || '-'} | STAT: ${clientStat || '-'}`, clientX, doc.y + 2, { width: 220 });
      if (clientRcs) doc.text(`RCS: ${clientRcs}`, clientX, doc.y + 2, { width: 220 });
    }
    if (transaction.client_email) doc.text(`Email: ${transaction.client_email}`, clientX, doc.y + 2);
    if (transaction.client_phone) doc.text(`Tél: ${transaction.client_phone}`, clientX, doc.y + 2);

    // Dates:
    const datesY = gridY + 100;
    doc.rect(40, datesY, 515, 40).fill('#f8fafc');
    doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(8).text('DATE D\'ÉMISSION', 60, datesY + 10);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text(invoiceDate, 60, datesY + 22);

    if (dueDate) {
      doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(8).text('DATE D\'ÉCHÉANCE', 220, datesY + 10);
      doc.fillColor('#4f46e5').font('Helvetica-Bold').fontSize(10).text(dueDate, 220, datesY + 22);
    }

    doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(8).text('DEVISE', 450, datesY + 10);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text('Ariary (MGA)', 450, datesY + 22);

    doc.moveDown(4);

    // --- Table ---
    const tableTop = 290;
    doc.rect(40, tableTop, 515, 30).fill('#1e1b4b');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9);
    doc.text('DESCRIPTION', 55, tableTop + 10);
    doc.text('QTÉ', 280, tableTop + 10, { width: 40, align: 'center' });
    doc.text('PRIX UNITAIRE HT', 320, tableTop + 10, { width: 105, align: 'right' });
    doc.text('TVA', 425, tableTop + 10, { width: 40, align: 'center' });
    doc.text('MONTANT HT', 465, tableTop + 10, { width: 90, align: 'right' });

    const rowY = tableTop + 40;
    const rowLabelWidth = 220;
    const rowHeight = doc.heightOfString(description, { width: rowLabelWidth });
    const amountFont = amountFontSize(amountHT);
    const totalFont = amountFontSize(totalAmount) + 2;

    doc.fillColor('#0f172a').font('Helvetica').fontSize(10);
    doc.text(description, 55, rowY, { width: rowLabelWidth });
    doc.text('1', 280, rowY, { width: 40, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(amountFont).text(`${formatMGA(amountHT)}`, 320, rowY, { width: 105, align: 'right' });
    doc.font('Helvetica').fontSize(9).text(`${taxRate}%`, 425, rowY, { width: 40, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(amountFont).text(`${formatMGA(amountHT)}`, 465, rowY, { width: 90, align: 'right' });

    // Border below row
    doc.moveTo(40, rowY + rowHeight + 15).lineTo(555, rowY + rowHeight + 15).strokeColor('#f1f5f9').stroke();

    // --- Summary ---
    const summaryY = rowY + rowHeight + 35;
    const summaryLabelX = 350;
    const summaryValueX = 465;

    doc.fillColor('#64748b').font('Helvetica').fontSize(10).text('Sous-total HT', summaryLabelX, summaryY);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text(`${formatMGA(amountHT)} Ar`, summaryValueX, summaryY, { align: 'right', width: 90 });

    doc.fillColor('#64748b').font('Helvetica').fontSize(10).text(`TVA (${taxRate}%)`, summaryLabelX, summaryY + 20);
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text(`${formatMGA(taxAmount)} Ar`, summaryValueX, summaryY + 20, { align: 'right', width: 90 });

    doc.rect(340, summaryY + 40, 215, 50).fill('#4f46e5');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(10).text('TOTAL TTC', summaryLabelX, summaryY + 52);
    doc.fontSize(totalFont).text(`${formatMGA(totalAmount)} Ar`, summaryValueX, summaryY + 58, { align: 'right', width: 90 });

    // --- Footer ---
    const footerY = 750;
    doc.moveTo(40, footerY).lineTo(555, footerY).strokeColor('#e2e8f0').stroke();
    doc.fillColor('#94a3b8').font('Helvetica').fontSize(8);
    doc.text('Merci de votre confiance. YoTech Compute vous accompagne dans votre transformation digitale.', 40, footerY + 15, { align: 'center', width: 515 });
    doc.text('Facture générée numériquement — YoTech ERP v2.0', 40, footerY + 30, { align: 'center', width: 515 });

    doc.end();
  } catch (error) {
    console.error('Error generating invoice PDF:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getInvoiceFormData = async (req, res) => {
  try {
    const { id } = req.params;

    const transactionResult = await FinanceModel.getTransactionById(id);
    if (!transactionResult || !transactionResult.is_invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    let transaction = { ...transactionResult };
    if (transaction.client_id) {
      try {
        const client = await ClientModel.getById(transaction.client_id);
        if (client) {
          transaction = {
            ...transaction,
            client_type: client.client_type || transaction.client_type,
            client_nif: transaction.client_nif || client.nif,
            client_stat: transaction.client_stat || client.stat,
            client_rcs: transaction.client_rcs || client.rcs
          };
        }
      } catch (error) {
        console.warn('Informations client non chargées pour la facture:', error.message);
      }
    }

    const settings = await FinanceModel.getSettings();

    res.json({
      transaction,
      settings: settings
    });
  } catch (error) {
    console.error('Error fetching invoice data:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const getQuoteFormData = async (req, res) => {
  try {
    const { id } = req.params;

    let transactionResult = await FinanceModel.getQuoteById(id);
    if (!transactionResult) {
      transactionResult = await FinanceModel.getTransactionById(id);
      if (!transactionResult || !transactionResult.is_quote) {
        return res.status(404).json({ error: 'Quote not found' });
      }
    }

    const settings = await FinanceModel.getSettings();

    res.json({
      transaction: {
        ...transactionResult,
        id_transaction: transactionResult.id,
        client_type: transactionResult.client_type || 'particulier'
      },
      settings: settings
    });
  } catch (error) {
    console.error('Error fetching quote data:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

