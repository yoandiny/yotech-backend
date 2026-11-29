import { AccountingModel } from '../models/accountingModel.js';
import { AccountingError, money, validateLines } from './accountingEngine.js';
import { completeJson, isDeepSeekConfigured, deepSeekConfig } from './deepseek.js';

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
      ]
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
  const [accounts, journals, periods] = await Promise.all([
    AccountingModel.listAccounts({ postable: true }),
    AccountingModel.listJournals(),
    AccountingModel.listPeriods()
  ]);
  return { accounts, journals, periods };
};

const normalizeEntries = (rawEntries, { description, defaultDate, accounts, journals, periods }) => {
  const accountsByCode = new Map(accounts.map((account) => [String(account.code), account]));
  const journalsByCode = new Map(journals.map((journal) => [String(journal.code), journal]));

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
    return {
      journal_id: journal.id,
      journal_code: journal.code,
      journal_name: journal.name,
      entry_date: entryDate,
      label: String(entry.label || description || 'Écriture').slice(0, 500),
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
      totals: { debit: money(totals.debit), credit: money(totals.credit) }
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
      periods: writablePeriods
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
