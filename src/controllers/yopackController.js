import { FinanceModel } from '../models/financeModel.js';
import { postYopackEvent } from '../services/yopackIntegration.js';
import { AccountingError } from '../services/accountingEngine.js';

const asPositiveInt = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

/**
 * GET /api/integrations/yopack/invoice-number/last
 * Renvoie le dernier numéro de facture (par date de création), avec son prolongement.
 * Filtres optionnels : ?year=2026&month=11&include_archived=false
 */
export const getLastInvoiceNumber = async (req, res) => {
  try {
    const yearParam = req.query.year;
    const monthParam = req.query.month;
    const year = yearParam != null && yearParam !== '' ? asPositiveInt(yearParam) : undefined;
    const month = monthParam != null && monthParam !== '' ? asPositiveInt(monthParam) : undefined;

    if (yearParam != null && yearParam !== '' && !year) {
      return res.status(400).json({ error: 'Paramètre year invalide.' });
    }
    if (monthParam != null && monthParam !== '' && (!month || month > 12)) {
      return res.status(400).json({ error: 'Paramètre month invalide (1-12).' });
    }

    const includeArchived = !['false', '0'].includes(String(req.query.include_archived ?? 'true').toLowerCase());
    const invoice = await FinanceModel.getLastInvoiceNumber({ year, month, includeArchived });

    if (!invoice) {
      return res.json({
        found: false,
        invoice_number: null,
        next_invoice_number: null,
        source: 'yotech'
      });
    }

    const invoiceDate = invoice.invoice_date ? String(invoice.invoice_date).slice(0, 10) : null;
    return res.json({
      found: true,
      invoice_number: invoice.invoice_number,
      next_invoice_number: invoice.next_invoice_number,
      invoice_date: invoiceDate,
      created_at: invoice.created_at,
      client_name: invoice.client_name || null,
      amount: Number(invoice.amount) || 0,
      total_amount: Number(invoice.total_amount) || 0,
      currency: invoice.currency || 'MGA',
      archived: Boolean(invoice.archived),
      is_invoice: Boolean(invoice.is_invoice),
      period: invoiceDate ? invoiceDate.slice(0, 7) : null,
      source: 'yotech'
    });
  } catch (error) {
    console.error('Error fetching last invoice number:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * POST /api/integrations/yopack/transactions
 * Enregistre un paiement YoPack (encaissement ou paiement agent) dans la trésorerie
 * et la comptabilité YoTech, avec idempotence sur event_id.
 */
export const postYopackTransaction = async (req, res) => {
  try {
    const result = await postYopackEvent(req.body || {});
    return res.json({
      ok: true,
      duplicate: result.duplicate,
      transaction_id: result.transaction?.id || null,
      accounting_entry_id: result.entry?.id || null,
      entry_number: result.entry?.entry_number || null,
      invoice_number: result.transaction?.invoice_number || null,
      cash_account: result.cash_account
        ? { id: result.cash_account.id, name: result.cash_account.name, kind: result.cash_account.kind }
        : null
    });
  } catch (error) {
    if (error instanceof AccountingError || error.status) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    console.error('Error posting YoPack transaction:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};
