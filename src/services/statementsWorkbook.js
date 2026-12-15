import * as XLSX from 'xlsx';

/**
 * Classeur Excel des états financiers annuels (PCG 2005 / SYSCOHADA) :
 * garde, bilan, compte de résultat, SIG, TAFIRE, notes annexes.
 * Les données proviennent de AccountingModel.statements().
 */

const N = (value) => (value == null ? null : Number(value) || 0);

const flattenSection = (section) => {
  const rows = [];
  (section.groups || []).forEach((group) => {
    rows.push([' ', group.mapping_key, group.label, N(group.amount)]);
    (group.accounts || []).forEach((account) => {
      rows.push([' ', account.code, account.name, N(account.amount)]);
    });
  });
  return rows;
};

const previousGroupAmount = (previous, sectionCode, mappingKey) => {
  const section = (previous?.sections || []).find((item) => item.code === sectionCode);
  const group = (section?.groups || []).find((item) => item.mapping_key === mappingKey);
  return group ? N(group.amount) : null;
};

const groupAmountInSection = (section, mappingKey) => {
  const group = (section?.groups || []).find((item) => item.mapping_key === mappingKey);
  return group ? N(group.amount) : null;
};

const previousSectionTotal = (previous, sectionCode) =>
  N((previous?.sections || []).find((item) => item.code === sectionCode)?.total ?? 0);

const addSheet = (workbook, name, rows, widths) => {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  if (widths) sheet['!cols'] = widths.map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(workbook, sheet, name);
};

export const buildStatementsWorkbook = (statements, { companyName = 'YoTech' } = {}) => {
  const workbook = XLSX.utils.book_new();
  const period = statements?.period || {};
  const periodLabel =
    period.from && period.to ? `du ${period.from} au ${period.to}` : 'tous exercices';
  const previousLabel = period.previous?.from && period.previous?.to
    ? `du ${period.previous.from} au ${period.previous.to}`
    : 'n/d';

  /* ----------------------------- Garde ------------------------------ */
  addSheet(workbook, 'Garde', [
    ['États financiers annuels', companyName],
    [],
    ['Exercice', periodLabel],
    ['Exercice de comparaison (N-1)', previousLabel],
    ['Référentiel', `${statements?.standard?.name || 'PCG 2005'} (${statements?.standard?.version || 'PCG-MG-2005'})`],
    ['Devise', 'Ariary (MGA)'],
    [],
    ['États inclus'],
    ...(statements?.documents || []).map((doc) => [`  • ${doc}`]),
    [],
    ['Résultat net de l’exercice', N(statements?.pnl?.result)],
    ['Total bilan (actif)', N(statements?.balance?.assets)],
    ['Écart actif / passif', N(statements?.balance?.difference)],
    [],
    ['Généré le', new Date().toISOString().slice(0, 10)],
  ], [42, 46]);

  /* ----------------------------- Bilan ------------------------------ */
  const balance = statements?.balance || {};
  const balancePrevious = balance.previous || null;
  const bilanRows = [
    ['Bilan', periodLabel],
    ['Actif', 'Compte', 'Rubrique', 'Exercice', 'N-1'],
  ];
  (balance.actif?.sections || []).forEach((section) => {
    flattenSection(section).forEach((row) => {
      const [side, code, label, amount] = row;
      bilanRows.push([side, code, label, amount, previousGroupAmount(balancePrevious, 'ASSET', code)]);
    });
    bilanRows.push(['', '', `TOTAL ${section.label.toUpperCase()}`, N(section.total), previousSectionTotal(balancePrevious, 'ASSET')]);
  });
  bilanRows.push(['', '', 'TOTAL ACTIF', N(balance.actif?.total ?? balance.assets), N(balancePrevious?.actif?.total ?? balancePrevious?.assets)]);
  bilanRows.push([]);
  bilanRows.push(['Passif', 'Compte', 'Rubrique', 'Exercice', 'N-1']);
  (balance.passif?.sections || []).forEach((section) => {
    flattenSection(section).forEach((row) => {
      const [side, code, label, amount] = row;
      bilanRows.push([side, code, label, amount, previousGroupAmount(balancePrevious, section.code, code)]);
    });
    bilanRows.push(['', '', `TOTAL ${section.label.toUpperCase()}`, N(section.total), previousSectionTotal(balancePrevious, section.code)]);
  });
  bilanRows.push(['', '', 'TOTAL PASSIF', N(balance.passif?.total ?? balance.liabilities), N(balancePrevious?.passif?.total ?? balancePrevious?.liabilities)]);
  bilanRows.push([]);
  bilanRows.push(['', '', 'ÉCART ACTIF / PASSIF', N(balance.difference)]);
  addSheet(workbook, 'Bilan', bilanRows, [6, 10, 48, 18, 18]);

  /* ---------------------- Compte de résultat ------------------------ */
  const pnl = statements?.pnl || {};
  const pnlPrevious = pnl.previous || null;
  const pnlRows = [
    ['Compte de résultat', periodLabel],
    ['Nature', 'Compte', 'Rubrique', 'Exercice', 'N-1'],
  ];
  ['INCOME', 'EXPENSE'].forEach((code) => {
    const sections = (pnl.sections || []).filter((section) => section.code === code);
    const previousSections = (pnlPrevious?.sections || []).filter((section) => section.code === code);
    sections.forEach((section, index) => {
      flattenSection(section).forEach((row) => {
        const [side, account, label, amount] = row;
        pnlRows.push([
          section.code === 'INCOME' ? 'Produit' : 'Charge',
          account,
          label,
          amount,
          groupAmountInSection(previousSections[index], account),
        ]);
      });
      pnlRows.push(['', '', `TOTAL ${section.label.toUpperCase()}`, N(section.total), previousSectionTotal(previousSections[index], section.code)]);
    });
  });
  pnlRows.push([]);
  pnlRows.push(['', '', 'TOTAL PRODUITS', N(pnl.income), N(pnlPrevious?.income)]);
  pnlRows.push(['', '', 'TOTAL CHARGES', N(pnl.expense), N(pnlPrevious?.expense)]);
  pnlRows.push(['', '', 'RÉSULTAT DE L’EXERCICE', N(pnl.result), N(pnlPrevious?.result)]);
  addSheet(workbook, 'Compte de resultat', pnlRows, [12, 10, 48, 18, 18]);

  /* ------------------------------ SIG ------------------------------- */
  const sigRows = [
    ['Soldes intermédiaires de gestion', periodLabel],
    ['Code', 'Libellé', 'Exercice', 'N-1', 'Variation'],
    ...(statements?.sig || []).map((line) => [
      line.code,
      line.label,
      N(line.amount),
      N(line.previous),
      N(line.variation),
    ]),
  ];
  addSheet(workbook, 'SIG', sigRows, [8, 52, 18, 18, 18]);

  /* ----------------------------- TAFIRE ----------------------------- */
  if (statements?.tafire) {
    const tafire = statements.tafire;
    const tafireRows = [
      ['Tableau des flux de trésorerie (TAFIRE)', periodLabel],
      [],
      ['Trésorerie ouverture', N(tafire.tresorerie.ouverture)],
      ['Trésorerie clôture', N(tafire.tresorerie.cloture)],
      ['Variation constatée', N(tafire.tresorerie.variationConstatee)],
      ['Variation calculée', N(tafire.tresorerie.variationCalculee)],
      ['Écart de contrôle', N(tafire.tresorerie.ecart)],
      [],
      ['Rubrique', 'Montant'],
      ...tafire.lignes.map((line) => [line.label, N(line.amount)]),
      ...tafire.details.map((line) => [`   ${line.label}`, N(line.amount)]),
      [],
      ['Contrôle', tafire.equilibre ? 'OK' : `Écart : ${N(tafire.tresorerie.ecart)}`],
    ];
    addSheet(workbook, 'TAFIRE', tafireRows, [58, 20]);
  }

  /* -------------------------- Notes annexes ------------------------- */
  if (statements?.notes?.length) {
    const notesRows = [['Notes annexes', periodLabel], []];
    statements.notes.forEach((note) => {
      notesRows.push([`${note.code} — ${note.title}`]);
      if (note.type === 'text') {
        (note.paragraphs || []).forEach((paragraph) => notesRows.push([paragraph]));
      } else {
        notesRows.push([...(note.columns || [])]);
        (note.rows || []).forEach((row) => {
          notesRows.push([row.label, ...row.values.map((value) => N(value))]);
        });
      }
      notesRows.push([]);
    });
    addSheet(workbook, 'Notes annexes', notesRows, [58, 18, 18, 18]);
  }

  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};
