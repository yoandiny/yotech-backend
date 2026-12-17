import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSig, buildCashFlow, buildNotes } from '../src/services/financialStatements.js';

const pnlRows = [
  { code: '706', name: 'Prestations de services', debit: 0, credit: 20000000 },
  { code: '607', name: 'Achats de marchandises', debit: 4000000, credit: 0 },
  { code: '613', name: 'Locations', debit: 1500000, credit: 0 },
  { code: '622', name: 'Honoraires', debit: 500000, credit: 0 },
  { code: '641', name: 'Rémunérations du personnel', debit: 6000000, credit: 0 },
  { code: '645', name: 'Charges sociales', debit: 1200000, credit: 0 },
  { code: '635', name: 'Autres impôts et taxes', debit: 300000, credit: 0 },
  { code: '681', name: 'Dotations', debit: 900000, credit: 0 },
  { code: '661', name: 'Charges financières', debit: 200000, credit: 0 },
  { code: '695', name: 'Impôts sur les bénéfices', debit: 700000, credit: 0 },
];

test('SIG : le résultat net est cohérent avec produits − charges', () => {
  const sig = buildSig(pnlRows, null);
  const byCode = Object.fromEntries(sig.map((line) => [line.code, line.amount]));
  const income = 20000000;
  const expense = pnlRows.filter((row) => row.code !== '706').reduce((sum, row) => sum + row.debit - row.credit, 0);
  assert.equal(byCode.RN, income - expense); // 4 700 000
  assert.equal(byCode.VA, 14000000);
  assert.equal(byCode.RAO, 5400000);
  assert.equal(sig.find((line) => line.code === 'RN').previous, null);
});

test('SIG : colonnes N-1 et variation', () => {
  const previousRows = pnlRows.map((row) => ({ ...row, debit: row.debit / 2, credit: row.credit / 2 }));
  const sig = buildSig(pnlRows, previousRows);
  const rn = sig.find((line) => line.code === 'RN');
  assert.equal(rn.previous, 2350000);
  assert.equal(rn.variation, 2350000);
});

test('TAFIRE : contrôle d’équilibre sur un cas équilibré', () => {
  const openingRows = [
    { mapping_key: 'ASSET_CASH', code: '512', name: 'Banque', debit: 5000000, credit: 0 },
    { mapping_key: 'ASSET_FIXED', code: '2183', name: 'Matériel', debit: 8000000, credit: 0 },
    { mapping_key: 'EQUITY', code: '101', name: 'Capital', debit: 0, credit: 10000000 },
    { mapping_key: 'LIABILITY_FINANCIAL', code: '164', name: 'Emprunts', debit: 0, credit: 3000000 }
  ];
  const closingRows = [
    { mapping_key: 'ASSET_CASH', code: '512', name: 'Banque', debit: 6000000, credit: 0 },
    { mapping_key: 'ASSET_FIXED', code: '2183', name: 'Matériel', debit: 10000000, credit: 0 },
    { mapping_key: 'EQUITY', code: '101', name: 'Capital', debit: 0, credit: 10000000 },
    { mapping_key: 'LIABILITY_FINANCIAL', code: '164', name: 'Emprunts', debit: 0, credit: 5000000 }
  ];
  const tafire = buildCashFlow({ openingRows, closingRows, result: 1000000, dotationsNettes: 0 });
  assert.equal(tafire.equilibre, true);
  assert.equal(tafire.tresorerie.ecart, 0);
  assert.equal(tafire.tresorerie.ouverture, 5000000);
  assert.equal(tafire.tresorerie.cloture, 6000000);
  assert.equal(tafire.lignes.find((line) => line.code === 'FA_INV').amount, -2000000);
  assert.equal(tafire.lignes.find((line) => line.code === 'FA_FIN').amount, 2000000);
});

test('Notes annexes : les 6 notes sont générées avec des montants', () => {
  const rows = [
    { mapping_key: 'ASSET_CASH', code: '512', name: 'Banque', debit: 9000000, credit: 0 },
    { mapping_key: 'EQUITY', code: '101', name: 'Capital', debit: 0, credit: 10000000 }
  ];
  const notes = buildNotes({ closingRows: rows, openingRows: rows, result: 4700000 });
  assert.equal(notes.length, 6);
  assert.equal(notes[0].code, 'NOTE 1');
  const tresorerie = notes.find((note) => note.code === 'NOTE 5');
  assert.equal(tresorerie.rows[0].values[0], 9000000);
});

test('Notes annexes : un acompte sur IS débiteur (444) n’est pas déduit des dettes', () => {
  const rows = [
    { mapping_key: 'ASSET_CASH', code: '531', name: 'Caisse', debit: 850000, credit: 0 },
    { mapping_key: 'EQUITY', code: '101', name: 'Capital', debit: 0, credit: 1000000 },
    { mapping_key: 'LIABILITY_CURRENT', code: '444', name: 'État — impôts sur les bénéfices', debit: 150000, credit: 0 }
  ];
  const notes = buildNotes({ closingRows: rows, openingRows: [], result: 0 });
  const creancesDettes = notes.find((note) => note.code === 'NOTE 4');
  const byLabel = Object.fromEntries(creancesDettes.rows.map((row) => [row.label, row.values[0]]));
  assert.equal(byLabel['Dettes d’exploitation (40, 42, 43, 44)'], 0);
  assert.equal(byLabel['Acomptes sur IS et créances fiscales (444, 447)'], 150000);
});
