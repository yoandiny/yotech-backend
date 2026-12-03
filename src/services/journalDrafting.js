import { AccountingModel } from '../models/accountingModel.js';
import { AccountingError, money, validateLines } from './accountingEngine.js';
import { completeJson, isDeepSeekConfigured, deepSeekConfig } from './deepseek.js';
import { PAYMENT_METHODS, normalizePaymentMethod } from './paymentMethods.js';

const SYSTEM_PROMPT = `Tu es un expert-comptable du Plan Comptable Général Madagascar 2005 (PCG 2005).
À partir d'une description libre d'une opération, tu proposes une ou plusieurs écritures comptables en partie double.
N'utilise pas le SYSCOHADA : à Madagascar, 604 = Achats d'études et de prestations de services, 606 = fournitures non stockées, 512 = banques, 531 = caisse.

Règles :
- Réponds UNIQUEMENT par un objet JSON, sans markdown.
- Utilise EXCLUSIVEMENT les account_code postables et les journal_code fournis. N'invente aucun compte ni journal.
- La date de chaque écriture doit être comprise dans l'une des périodes ouvertes fournies.
- Chaque écriture doit être équilibrée : somme(debit) = somme(credit).
- Une ligne a soit un débit, soit un crédit, jamais les deux.
- Retourne une ou plusieurs écritures : par exemple une facture et son règlement, un achat et sa TVA, etc.
- Chaque écriture a sa propre date (celle fournie si l'opération ne précise pas d'autre date), un libellé et des lignes.
- Les montants sont en MGA, sans séparateurs de milliers.
- Si une proposition précédente et une demande de modification sont fournies, corrige la proposition et renvoie la version complète.
- Ne renvoie aucun texte hors du JSON.

DÉCISION « HISTORIQUE DES TRANSACTIONS »
Pour CHAQUE écriture, renseigne "transaction_history" : l'écriture doit-elle aussi apparaître dans l'historique des transactions de la société (module Finances, table finances) ?
- required = true : l'écriture traduit un flux de trésorerie réel vers l'extérieur ou depuis l'extérieur : encaissement client, paiement fournisseur, achat réglé, salaire/loyer/impôt payé, apport en capital reçu, emprunt reçu ou remboursé. impact = "cash".
- required = false, impact = "none" : aucun compte de trésorerie n'est mouvementé : facture émise (411/706), avoir, dotation aux amortissements, provision, régularisation, inventaire, écriture de clôture.
- required = false, impact = "balance" : la trésorerie est seulement déplacée entre deux comptes de l'entreprise (virement banque → caisse, retrait, dépôt). Le solde global de trésorerie ne change pas : ne pas dupliquer dans l'historique.
- required = false, impact = "result" : l'écriture impacte un produit ou une charge sans mouvement de trésorerie (charge à payer, produit à recevoir, charges constatées d'avance).
- En cas de doute, ou si l'écriture ne contient aucune ligne de trésorerie (512, 531, 5171, 5172 ou compte de trésorerie fourni), mets required = false.

Quand required = true :
- type = "revenu" (encaissement), "dépense" (décaissement) ou "apport" (apport en capital / compte courant d'associé).
- amount = montant HT si l'écriture contient de la TVA, sinon montant TTC ; tax_amount = TVA ; total_amount = montant TTC réellement encaissé ou décaissé (égal au mouvement de trésorerie).
- payment_method = cash | transfer | orange_money | mvola, déduit du compte de trésorerie mouvementé.
- cash_account_code = code du compte de trésorerie mouvementé.
- category = catégorie courte et lisible (ex. "Prestation", "Fournitures", "Salaires", "Loyer", "Capital social").
- description = libellé clair de la transaction pour l'historique.
- reason = une phrase expliquant la décision (utile pour l'utilisateur).

Schéma JSON :
{
  "entries": [
    {
      "journal_code": "OD",
      "entry_date": "2026-11-29",
      "label": "Libellé de l'écriture",
      "reference": "Référence éventuelle",
      "lines": [
        { "account_code": "606", "debit": 100000, "credit": 0, "label": "Achat fournitures" },
        { "account_code": "531", "debit": 0, "credit": 100000, "label": "Règlement espèces" }
      ],
      "transaction_history": {
        "required": true,
        "impact": "cash",
        "reason": "Paiement réel en espèces : à reprendre dans l'historique.",
        "type": "dépense",
        "category": "Fournitures",
        "description": "Achat de fournitures de bureau",
        "amount": 100000,
        "tax_amount": 0,
        "total_amount": 100000,
        "payment_method": "cash",
        "cash_account_code": "531"
      }
    }
  ],
  "rationale": "explication courte en français"
}`;

const todayString = () => localDateString(new Date());

const asDate = (value, fallback) => {
  const text = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : fallback;
};

// Les colonnes DATE de PostgreSQL sont converties en Date à minuit local.
// toISOString() décalerait d'un jour en heure de Madagascar (UTC+3).
const localDateString = (value) => {
  if (!value) return null;
  if (typeof value === 'string') return asDate(value, null);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
};

const parseJson = (text) => {
  if (!text || typeof text !== 'string') {
    throw new AccountingError('La proposition IA est vide.');
  }
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1].trim() : trimmed;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AccountingError('La proposition IA n’est pas un JSON valide.');
  }
  const rawEntries = Array.isArray(parsed?.entries)
    ? parsed.entries
    : (parsed?.lines ? [parsed] : null);
  if (!rawEntries || rawEntries.length === 0) {
    throw new AccountingError('La proposition IA ne contient aucune écriture.');
  }
  if (rawEntries.length > 20) {
    throw new AccountingError('La proposition IA contient trop d’écritures (maximum 20).');
  }
  return { entries: rawEntries, rationale: parsed?.rationale || '' };
};

const loadCatalogs = async () => {
  const [accounts, journals, periods, cashAccounts] = await Promise.all([
    AccountingModel.listAccounts({ postable: true }),
    AccountingModel.listJournals(),
    AccountingModel.listPeriods(),
    AccountingModel.listCashAccounts()
  ]);
  return { accounts, journals, periods, cashAccounts };
};

const HISTORY_IMPACTS = ['none', 'cash', 'balance', 'result'];
const HISTORY_TYPES = ['revenu', 'dépense', 'apport'];

const cashTotalsOf = (lines, cashAccountIds) => {
  let debit = 0;
  let credit = 0;
  lines.forEach((line) => {
    if (!cashAccountIds.has(Number(line.account_id))) return;
    debit = money(debit + Number(line.debit || 0));
    credit = money(credit + Number(line.credit || 0));
  });
  return { debit, credit, net: money(debit - credit) };
};

// Compte de trésorerie réellement mouvementé dans le sens du flux net.
const cashAccountForNet = (lines, cashAccounts, net) => {
  const wantDebit = net > 0;
  for (const line of lines) {
    const cash = cashAccounts.find((item) => Number(item.account_id) === Number(line.account_id));
    if (!cash) continue;
    if (wantDebit ? Number(line.debit) > 0 : Number(line.credit) > 0) return cash;
  }
  return null;
};

const paymentMethodOfCash = (cash) => {
  if (!cash) return null;
  if (cash.kind === 'cash') return 'cash';
  if (cash.kind === 'bank') return 'transfer';
  const name = String(cash.name || '').toLowerCase();
  if (name.includes('orange')) return 'orange_money';
  if (name.includes('mvola') || name.includes('m-vola')) return 'mvola';
  return null;
};

const buildHistoryTransaction = (raw, { entryLabel, lines, cash, net, description }) => {
  const total = money(Math.abs(net));
  const capitalLine = lines.find((line) => String(line.account_code) === '101' && Number(line.credit) > 0);
  let type = HISTORY_TYPES.includes(raw?.type) ? raw.type : null;
  if (!type) {
    if (capitalLine) type = 'apport';
    else type = net > 0 ? 'revenu' : 'dépense';
  }

  const rawAmount = raw?.amount != null ? money(raw.amount) : null;
  const amount = rawAmount != null && rawAmount > 0 && rawAmount <= total ? rawAmount : total;
  const rawTax = raw?.tax_amount != null ? money(raw.tax_amount) : null;
  const tax = rawTax != null && rawTax >= 0 && money(amount + rawTax) === total
    ? rawTax
    : money(total - amount);

  return {
    type,
    category: raw?.category ? String(raw.category).slice(0, 100) : null,
    description: String(raw?.description || description || entryLabel || 'Transaction').slice(0, 500),
    amount,
    tax_amount: tax,
    total_amount: total,
    payment_method: normalizePaymentMethod(raw?.payment_method) || paymentMethodOfCash(cash),
    cash_account_id: cash?.id || null,
    cash_account_code: cash?.account_code || null
  };
};

const normalizeHistory = (raw, { entryLabel, lines, cashAccounts, description }) => {
  const provided = raw && typeof raw === 'object' ? raw : null;
  const cashIds = new Set(cashAccounts.map((cash) => Number(cash.account_id)));
  const totals = cashTotalsOf(lines, cashIds);
  const cash = cashAccountForNet(lines, cashAccounts, totals.net || 1) || cashAccountForNet(lines, cashAccounts, totals.net);
  const hasCashMovement = totals.net !== 0;

  let required = provided ? Boolean(provided.required) : hasCashMovement;
  let impact = HISTORY_IMPACTS.includes(String(provided?.impact || ''))
    ? String(provided.impact)
    : (required ? 'cash' : 'none');
  let reason = String(provided?.reason || '').slice(0, 1000);

  // Une transaction dans l'historique n'a de sens qu'avec un flux net réel.
  if (required && !cash) {
    required = false;
    impact = 'none';
    reason = reason || 'Aucun mouvement de trésorerie : rien à reprendre dans l’historique.';
  } else if (required && !hasCashMovement) {
    required = false;
    impact = 'balance';
    reason = reason || 'Mouvement interne de trésorerie : le solde global ne change pas.';
  }
  if (required) impact = 'cash';
  else if (impact === 'cash') impact = 'none';

  const transaction = required
    ? buildHistoryTransaction(provided, { entryLabel, lines, cash, net: totals.net, description })
    : null;

  return {
    required,
    impact,
    reason: reason || null,
    transaction
  };
};

const normalizeEntries = (rawEntries, { description, defaultDate, accounts, journals, periods, cashAccounts }) => {
  const accountsByCode = new Map(accounts.map((account) => [String(account.code), account]));
  const journalsByCode = new Map(journals.map((journal) => [String(journal.code), journal]));
  const treasuryAccounts = cashAccounts || [];

  return rawEntries.map((entry, entryIndex) => {
    const journalCode = String(entry.journal_code || entry.journal || '').trim().toUpperCase();
    const journal = journalsByCode.get(journalCode);
    if (!journal) {
      throw new AccountingError(`Écriture ${entryIndex + 1} : journal « ${journalCode || '?'} » inconnu.`);
    }

    const entryDate = asDate(entry.entry_date || entry.date, defaultDate);
    const covered = periods.some((period) => {
      const start = localDateString(period.start_date);
      const end = localDateString(period.end_date);
      return start && end && entryDate >= start && entryDate <= end;
    });
    if (!covered) {
      throw new AccountingError(
        `Écriture ${entryIndex + 1} : la date ${entryDate} ne correspond à aucun exercice ouvert.`
      );
    }
    const rawLines = Array.isArray(entry.lines) ? entry.lines : [];
    if (rawLines.length < 2) {
      throw new AccountingError(`Écriture ${entryIndex + 1} : au moins deux lignes sont nécessaires.`);
    }

    const lines = rawLines.map((line, lineIndex) => {
      const code = String(line.account_code || line.account || line.code || '').trim();
      const account = accountsByCode.get(code);
      if (!account) {
        throw new AccountingError(
          `Écriture ${entryIndex + 1}, ligne ${lineIndex + 1} : compte « ${code || '?'} » inconnu ou non saisissable.`
        );
      }
      return {
        account_id: account.id,
        account_code: account.code,
        account_name: account.name,
        auxiliary_type: account.auxiliary_type || null,
        debit: money(line.debit),
        credit: money(line.credit),
        label: String(line.label || entry.label || description || 'Écriture').slice(0, 500)
      };
    });

    const totals = validateLines(lines);
    const entryLabel = String(entry.label || description || 'Écriture').slice(0, 500);
    const history = normalizeHistory(entry.transaction_history || entry.history, {
      entryLabel,
      lines,
      cashAccounts: treasuryAccounts,
      description
    });
    return {
      journal_id: journal.id,
      journal_code: journal.code,
      journal_name: journal.name,
      entry_date: entryDate,
      label: entryLabel,
      reference: entry.reference ? String(entry.reference).slice(0, 80) : null,
      lines: lines.map((line) => ({
        account_id: line.account_id,
        account_code: line.account_code,
        account_name: line.account_name,
        auxiliary_type: line.auxiliary_type,
        debit: line.debit,
        credit: line.credit,
        label: line.label
      })),
      totals: { debit: money(totals.debit), credit: money(totals.credit) },
      history_required: history.required,
      history_impact: history.impact,
      history_reason: history.reason,
      history
    };
  });
};

export const draftJournalEntries = async (payload = {}) => {
  const description = String(payload.description || '').trim();
  if (description.length < 3) {
    throw new AccountingError('Décrivez l’opération à comptabiliser (au moins 3 caractères).');
  }
  if (description.length > 4000) {
    throw new AccountingError('La description est trop longue (maximum 4000 caractères).');
  }
  if (!isDeepSeekConfigured()) {
    throw new AccountingError('L’IA DeepSeek n’est pas configurée.', 503);
  }

  const defaultDate = asDate(payload.date, todayString());
  const catalogs = await loadCatalogs();
  const previous = payload.previous && typeof payload.previous === 'object'
    ? payload.previous
    : null;
  const instruction = payload.instruction
    ? String(payload.instruction).slice(0, 2000)
    : null;
  const writablePeriods = catalogs.periods.filter(
    (period) => !period.is_legacy && period.status === 'open'
  );
  if (writablePeriods.length === 0) {
    throw new AccountingError('Aucun exercice comptable ouvert pour générer une écriture.', 409);
  }
  const activeJournals = catalogs.journals.filter((journal) => journal.is_active !== false);
  if (activeJournals.length === 0) {
    throw new AccountingError('Aucun journal comptable actif.', 409);
  }

  const user = JSON.stringify({
    date: defaultDate,
    description,
    journals: activeJournals.map((journal) => ({
      code: journal.code,
      name: journal.name,
      journal_type: journal.journal_type
    })),
    periods: writablePeriods.map((period) => ({
      name: period.name,
      start_date: localDateString(period.start_date),
      end_date: localDateString(period.end_date),
      status: period.status
    })),
    postable_accounts: catalogs.accounts.map((account) => ({
      code: account.code,
      name: account.name,
      mapping_key: account.mapping_key,
      treasury_kind: account.treasury_kind || null
    })),
    cash_accounts: catalogs.cashAccounts
      .filter((cash) => cash.is_active !== false)
      .map((cash) => ({
        id: cash.id,
        name: cash.name,
        kind: cash.kind,
        account_code: cash.account_code
      })),
    payment_methods: PAYMENT_METHODS,
    previous,
    instruction
  });

  let content;
  try {
    content = await completeJson({ system: SYSTEM_PROMPT, user });
  } catch (error) {
    throw new AccountingError(`IA indisponible : ${error.message}`, 502);
  }

  let parsed;
  try {
    parsed = parseJson(content);
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError('La proposition IA est invalide.', 422);
  }

  let entries;
  try {
    entries = normalizeEntries(parsed.entries, {
      description,
      defaultDate,
      accounts: catalogs.accounts,
      journals: activeJournals,
      periods: writablePeriods,
      cashAccounts: catalogs.cashAccounts
    });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError('La proposition IA est invalide.', 422);
  }

  return {
    entries,
    rationale: parsed.rationale || '',
    model: deepSeekConfig().model
  };
};
