import { FinanceModel } from '../models/financeModel.js';

const asPositiveInt = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};

const isApiKeyValid = (req) => {
  const expected = process.env.YOPACK_API_KEY;
  if (!expected) return true;
  const provided = req.headers['x-api-key'] || req.headers['x-yopack-key'];
  return String(provided || '') === String(expected);
};

/**
 * GET /api/integrations/yopack/invoice-number/last
 * Renvoie le dernier numéro de facture (par date de création), avec son prolongement.
 * Filtres optionnels : ?year=2026&month=11&include_archived=false
 * Auth optionnelle : en-tête X-API-Key si YOPACK_API_KEY est défini.
 */
export const getLastInvoiceNumber = async (req, res) => {
  try {
    if (!isApiKeyValid(req)) {
      return res.status(401).json({ error: 'Clé API invalide.' });
    }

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
