import { money } from './accountingEngine.js';

/**
 * Compléments « états financiers annuels » (référentiel PCG 2005 / SYSCOHADA) :
 *  - Soldes intermédiaires de gestion (SIG)
 *  - Tableau des flux de trésorerie (TAFIRE simplifié)
 *  - Notes annexes (règles comptables, immobilisations, capitaux propres, créances/dettes)
 *
 * Les calculs s’appuient sur les codes de comptes du plan comptable de l’exercice
 * (classes 6 et 7) et sur les mapping_key des états (bilan).
 */

const num = (value) => Number(value) || 0;

const sumByPrefixes = (rows, prefixes, side) =>
  rows.reduce((total, row) => {
    const code = String(row.code || '');
    if (!prefixes.some((prefix) => code.startsWith(prefix))) return total;
    const debit = num(row.debit);
    const credit = num(row.credit);
    return money(total + (side === 'income' ? credit - debit : debit - credit));
  }, 0);

const SIG_DEFS = [
  {
    code: 'MC',
    label: 'Marge commerciale',
    hint: 'Ventes de marchandises − coût d’achat des marchandises vendues',
    compute: (r) => money(
      sumByPrefixes(r, ['707'], 'income')
      - sumByPrefixes(r, ['607', '608'], 'expense')
      + sumByPrefixes(r, ['609'], 'income')
    ),
  },
  {
    code: 'PROD',
    label: 'Production de l’exercice',
    hint: 'Ventes de biens et services produits (hors marchandises)',
    compute: (r) => money(sumByPrefixes(r, ['701', '704', '705', '706', '708', '709'], 'income')),
  },
  {
    code: 'CI',
    label: 'Consommations intermédiaires',
    hint: 'Achats et charges externes (classes 60, 61, 62) hors marchandises',
    compute: (r) => money(
      sumByPrefixes(r, ['60', '61', '62'], 'expense')
      - sumByPrefixes(r, ['607', '608'], 'expense')
      + sumByPrefixes(r, ['609'], 'income')
    ),
  },
  {
    code: 'VA',
    label: 'Valeur ajoutée',
    hint: 'Marge commerciale + production − consommations intermédiaires',
    compute: (r, prev) => money(prev.MC + prev.PROD - prev.CI),
  },
  {
    code: 'EBE',
    label: 'Excédent brut d’exploitation',
    hint: 'Valeur ajoutée + subventions d’exploitation − impôts et taxes − charges de personnel',
    compute: (r, prev) =>
      money(
        prev.VA + sumByPrefixes(r, ['74'], 'income') - sumByPrefixes(r, ['63'], 'expense') - sumByPrefixes(r, ['64'], 'expense')
      ),
  },
  {
    code: 'RE',
    label: 'Résultat d’exploitation',
    hint: 'EBE − dotations d’exploitation + reprises + autres produits − autres charges de gestion',
    compute: (r, prev) =>
      money(
        prev.EBE -
          sumByPrefixes(r, ['681'], 'expense') +
          sumByPrefixes(r, ['78', '79'], 'income') +
          sumByPrefixes(r, ['75'], 'income') -
          sumByPrefixes(r, ['65'], 'expense')
      ),
  },
  {
    code: 'RF',
    label: 'Résultat financier',
    hint: 'Produits financiers − charges financières',
    compute: (r) => money(sumByPrefixes(r, ['76'], 'income') - sumByPrefixes(r, ['66'], 'expense')),
  },
  {
    code: 'RAO',
    label: 'Résultat des activités ordinaires',
    hint: 'Résultat d’exploitation + résultat financier',
    compute: (r, prev) => money(prev.RE + prev.RF),
  },
  {
    code: 'REX',
    label: 'Résultat exceptionnel',
    hint: 'Produits exceptionnels − charges exceptionnelles',
    compute: (r) => money(sumByPrefixes(r, ['77'], 'income') - sumByPrefixes(r, ['67'], 'expense')),
  },
  {
    code: 'RN',
    label: 'Résultat net de l’exercice',
    hint: 'RAO + résultat exceptionnel − impôts sur les bénéfices',
    compute: (r, prev) => money(prev.RAO + prev.REX - sumByPrefixes(r, ['69'], 'expense')),
  },
];

const computeSigValues = (rows) =>
  SIG_DEFS.reduce((acc, def) => {
    acc[def.code] = def.compute(rows, acc);
    return acc;
  }, {});

export const buildSig = (rows = [], previousRows = null) => {
  const current = computeSigValues(rows);
  const previous = previousRows ? computeSigValues(previousRows) : null;
  return SIG_DEFS.map((def) => ({
    code: def.code,
    label: def.label,
    hint: def.hint,
    amount: current[def.code],
    previous: previous ? previous[def.code] : null,
    variation: previous ? money(current[def.code] - previous[def.code]) : null,
  }));
};

/** Cumul des soldes par mapping_key jusqu’à une date (bornes incluses). */
export const balanceSnapshot = async (date) => {
  if (!date) return null;
  const { query } = await import('../config/db.js');
  const { rows } = await query(
    `
    SELECT a.mapping_key, a.code, a.name,
           COALESCE(SUM(l.debit), 0)::numeric AS debit,
           COALESCE(SUM(l.credit), 0)::numeric AS credit
    FROM accounting_entry_lines l
    JOIN accounting_entries e ON e.id = l.entry_id
    JOIN accounting_periods p ON p.id = e.period_id
    JOIN accounting_accounts a ON a.id = l.account_id
    WHERE e.status IN ('posted', 'locked', 'reversed')
      AND COALESCE(p.is_legacy, FALSE) = FALSE
      AND e.entry_date <= $1::date
    GROUP BY a.mapping_key, a.code, a.name
    `,
    [date]
  );
  return rows;
};

const netByMapping = (rows, mappingKeys, side) =>
  (rows || []).reduce((total, row) => {
    if (!mappingKeys.includes(row.mapping_key)) return total;
    const debit = num(row.debit);
    const credit = num(row.credit);
    return money(total + (side === 'asset' ? debit - credit : credit - debit));
  }, 0);

/**
 * Tableau des flux de trésorerie (TAFIRE simplifié) :
 *  flux d’exploitation = résultat net + dotations nettes − variation du BFR
 *  flux d’investissement = −(variation des immobilisations nettes + dotations nettes)
 *  flux de financement = variation des capitaux propres (hors résultat) + variation dettes financières
 */
export const buildCashFlow = ({ openingRows, closingRows, result, dotationsNettes }) => {
  const ouverture = netByMapping(openingRows, ['ASSET_CASH'], 'asset');
  const cloture = netByMapping(closingRows, ['ASSET_CASH'], 'asset');

  const bfrOf = (rows) =>
    money(
      netByMapping(rows, ['ASSET_INVENTORY'], 'asset') +
        netByMapping(rows, ['ASSET_RECEIVABLE'], 'asset') -
        netByMapping(rows, ['LIABILITY_CURRENT'], 'liability')
    );
  const variationBfr = money(bfrOf(closingRows) - bfrOf(openingRows));

  const immobilisationsOuverture = netByMapping(openingRows, ['ASSET_FIXED'], 'asset');
  const immobilisationsCloture = netByMapping(closingRows, ['ASSET_FIXED'], 'asset');
  const acquisitions = money(immobilisationsCloture - immobilisationsOuverture + num(dotationsNettes));

  const capitauxOuverture = netByMapping(openingRows, ['EQUITY'], 'liability');
  const capitauxCloture = netByMapping(closingRows, ['EQUITY'], 'liability');
  const variationCapitaux = money(capitauxCloture - capitauxOuverture);
  const variationDettesFinancieres = money(
    netByMapping(closingRows, ['LIABILITY_FINANCIAL'], 'liability') -
      netByMapping(openingRows, ['LIABILITY_FINANCIAL'], 'liability')
  );

  const exploitation = money(num(result) + num(dotationsNettes) - variationBfr);
  const investissement = money(-acquisitions);
  const financement = money(variationCapitaux + variationDettesFinancieres);
  const variationCalculee = money(exploitation + investissement + financement);
  const variationConstatee = money(cloture - ouverture);

  return {
    lignes: [
      { group: 'Exploitation', code: 'FA_EXP', label: 'Flux nets de trésorerie d’exploitation', amount: exploitation },
      { group: 'Investissement', code: 'FA_INV', label: 'Flux nets de trésorerie liés aux investissements', amount: investissement },
      { group: 'Financement', code: 'FA_FIN', label: 'Flux nets de trésorerie liés au financement', amount: financement },
    ],
    details: [
      { code: 'D1', label: 'Résultat net de l’exercice', amount: money(result) },
      { code: 'D2', label: 'Dotations nettes (dotations − reprises)', amount: money(dotationsNettes) },
      { code: 'D3', label: 'Variation du besoin en fonds de roulement', amount: money(-variationBfr) },
      { code: 'D4', label: 'Acquisitions d’immobilisations (estimation)', amount: investissement },
      { code: 'D5', label: 'Augmentations de capital et apports', amount: money(variationCapitaux) },
      { code: 'D6', label: 'Variation des dettes financières', amount: variationDettesFinancieres },
    ],
    tresorerie: {
      ouverture,
      cloture,
      variationCalculee,
      variationConstatee,
      ecart: money(variationCalculee - variationConstatee),
    },
    equilibre: Math.abs(money(variationCalculee - variationConstatee)) < 1,
  };
};

/** Notes annexes : informations obligatoires minimales (PCG 2005 / SYSCOHADA). */
export const buildNotes = ({ closingRows = [], openingRows = [], result = 0, closingBalance = null, openingBalance = null }) => {
  const linesOf = (rows, prefixes) =>
    (rows || [])
      .filter((row) => prefixes.some((prefix) => String(row.code || '').startsWith(prefix)))
      .map((row) => {
        const debit = num(row.debit);
        const credit = num(row.credit);
        const isAsset = prefixes.some((prefix) => ['2', '3', '41', '51', '5'].includes(prefix.charAt(0)))
          || prefixes.includes('ASSET');
        const amount = isAsset ? debit - credit : credit - debit;
        return { code: row.code, name: row.name, amount: money(amount) };
      })
      .filter((row) => row.amount !== 0)
      .sort((a, b) => String(a.code).localeCompare(String(b.code), 'fr', { numeric: true }));

  const sumMapping = (rows, keys) =>
    money((rows || []).filter((row) => keys.includes(row.mapping_key)).reduce((total, row) => total + num(row.debit) - num(row.credit), 0));

  const creditBalanceOf = (rows, keys) =>
    money((rows || []).reduce((total, row) => (
      keys.includes(row.mapping_key) ? total + Math.max(num(row.credit) - num(row.debit), 0) : total
    ), 0));

  const debitBalanceOfCodes = (rows, prefixes) =>
    money((rows || []).reduce((total, row) => (
      prefixes.some((prefix) => String(row.code || '').startsWith(prefix))
        ? total + Math.max(num(row.debit) - num(row.credit), 0)
        : total
    ), 0));

  return [
    {
      code: 'NOTE 1',
      title: 'Règles et méthodes comptables',
      type: 'text',
      paragraphs: [
        'Les états financiers sont établis selon le référentiel du Plan Comptable Général (PCG 2005 / SYSCOHADA) applicable à Madagascar.',
        'Conventions retenues : continuité d’exploitation, permanence des méthodes, coût historique, indépendance des exercices et prudence.',
        'Les comptes sont tenus en ariary (MGA). Les états sont présentés en valeurs nettes ; les amortissements sont constatés linéairement sur la durée d’utilité des biens.',
        'Les montants sont arrondis à l’unité.',
      ],
    },
    {
      code: 'NOTE 2',
      title: 'Immobilisations (valeurs nettes)',
      type: 'table',
      columns: ['Rubrique', 'Ouverture', 'Clôture', 'Variation'],
      rows: [
        {
          label: 'Immobilisations nettes (mapping ASSET_FIXED)',
          values: [
            sumMapping(openingRows, ['ASSET_FIXED']),
            sumMapping(closingRows, ['ASSET_FIXED']),
            money(sumMapping(closingRows, ['ASSET_FIXED']) - sumMapping(openingRows, ['ASSET_FIXED'])),
          ],
        },
      ],
    },
    {
      code: 'NOTE 3',
      title: 'Capitaux propres et résultat',
      type: 'table',
      columns: ['Rubrique', 'Montant'],
      rows: [
        { label: 'Capitaux propres (hors résultat)', values: [money(sumMapping(closingRows, ['EQUITY']))] },
        { label: 'Résultat net de l’exercice', values: [money(result)] },
        {
          label: 'Total capitaux propres',
          values: [money(sumMapping(closingRows, ['EQUITY']) + num(result))],
          strong: true,
        },
      ],
    },
    {
      code: 'NOTE 4',
      title: 'Créances et dettes',
      type: 'table',
      columns: ['Rubrique', 'Montant'],
      rows: [
        { label: 'Créances clients et comptes rattachés (41)', values: [money(sumMapping(closingRows, ['ASSET_RECEIVABLE']))] },
        { label: 'Acomptes sur IS et créances fiscales (444, 447)', values: [debitBalanceOfCodes(closingRows, ['444', '447'])] },
        { label: 'Dettes d’exploitation (40, 42, 43, 44)', values: [creditBalanceOf(closingRows, ['LIABILITY_CURRENT'])] },
        { label: 'Dettes financières', values: [creditBalanceOf(closingRows, ['LIABILITY_FINANCIAL'])] },
      ],
    },
    {
      code: 'NOTE 5',
      title: 'Trésorerie',
      type: 'table',
      columns: ['Rubrique', 'Ouverture', 'Clôture'],
      rows: [
        {
          label: 'Trésorerie nette (disponibilités − concours bancaires)',
          values: [
            sumMapping(openingRows, ['ASSET_CASH']),
            sumMapping(closingRows, ['ASSET_CASH']),
          ],
          strong: true,
        },
      ],
    },
    {
      code: 'NOTE 6',
      title: 'Engagements hors bilan et événements postérieurs',
      type: 'text',
      paragraphs: [
        'Aucun engagement hors bilan significatif n’est recensé à la clôture.',
        'Aucun événement postérieur à la clôture nécessitant une information particulière n’est à signaler.',
      ],
    },
  ];
};
