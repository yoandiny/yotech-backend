/* Correction ponctuelle — apport en capital reçu en espèces + frais de constitution.
 * Aucune modification du code applicatif. Par défaut : dry-run. Utiliser --apply pour exécuter.
 */
import fs from 'node:fs';
import { query, default as pool } from '/media/yoan/Disque/Project/Web/YoTech web/yotech-back/src/config/db.js';
import { AccountingModel } from '/media/yoan/Disque/Project/Web/YoTech web/yotech-back/src/models/accountingModel.js';
import { FinanceModel } from '/media/yoan/Disque/Project/Web/YoTech web/yotech-back/src/models/financeModel.js';

const APPLY = process.argv.includes('--apply');
const actorArg = process.argv.find((arg) => arg.startsWith('--actor-id='));
const ACTOR_ID = actorArg ? Number(actorArg.split('=')[1]) : null;

const round = (value) => Math.round((Number(value) || 0) * 100) / 100;

// Dates modifiables ici (YYYY-MM-DD). La date du poste « enregistrement » est provisoire.
const FEES = [
  { key: 'impot', account: '444', amount: 150000, date: '2026-11-10', label: 'Acompte sur l’impôt synthétique', finance: false },
  { key: 'carte', account: '635', amount: 40000, date: '2026-11-13', label: 'Obtention de la carte statistique', finance: true },
  { key: 'rcs', account: '635', amount: 30000, date: '2026-11-26', label: 'Immatriculation au RCS', finance: true },
  { key: 'enregistrement', account: '635', amount: 22000, date: '2026-11-10', label: 'Enregistrement des statuts et PV de nomination', finance: true, provisionalDate: true }
];

const log = (...args) => console.log(...args);
const fail = (message) => {
  console.error(`\nERREUR : ${message}`);
  process.exitCode = 1;
  throw new Error(message);
};

const loadContext = async () => {
  const version = (await query(
    `SELECT id FROM accounting_standard_versions WHERE is_active = TRUE ORDER BY id DESC LIMIT 1`
  )).rows[0];
  if (!version) fail('Aucune version comptable active.');

  const codes = ['101', '512', '531', '635', '444'];
  const accountRows = (await query(
    `SELECT a.id, a.code, a.name, a.is_postable
     FROM accounting_accounts a
     WHERE a.version_id = $1 AND a.code = ANY($2::text[])
     ORDER BY a.code`,
    [version.id, codes]
  )).rows;
  const byCode = {};
  for (const row of accountRows) {
    if (byCode[row.code]) fail(`Compte ${row.code} en double dans le plan comptable.`);
    byCode[row.code] = row;
  }
  for (const code of codes) {
    if (!byCode[code]) fail(`Compte ${code} absent du plan comptable.`);
  }
  for (const code of ['531', '635', '444']) {
    if (!byCode[code].is_postable) fail(`Compte ${code} non saisissable.`);
  }

  const cash = (await query(
    `SELECT c.id AS cash_account_id, c.name, c.kind, c.account_id, a.code
     FROM accounting_cash_accounts c
     JOIN accounting_accounts a ON a.id = c.account_id
     WHERE c.kind = 'cash' AND c.is_active = TRUE AND a.code = '531'
     ORDER BY c.id LIMIT 1`
  )).rows[0];
  if (!cash) fail('Compte de trésorerie « Caisse » (531) introuvable.');

  const journal = (await query(
    `SELECT id, code FROM accounting_journals WHERE code = 'CAI' AND is_active = TRUE LIMIT 1`
  )).rows[0] || (await query(
    `SELECT id, code FROM accounting_journals WHERE code = 'OD' LIMIT 1`
  )).rows[0];
  if (!journal) fail('Aucun journal CAI/OD configuré.');

  const capitals = (await query(
    `SELECT e.*, j.code AS journal_code, p.status AS period_status, COALESCE(p.is_legacy, FALSE) AS is_legacy
     FROM accounting_entries e
     JOIN accounting_journals j ON j.id = e.journal_id
     JOIN accounting_periods p ON p.id = e.period_id
     WHERE e.source_type = 'capital' AND e.status IN ('posted', 'locked')
     ORDER BY e.id DESC`
  )).rows;
  if (capitals.length !== 1) fail(`Écriture de capital : 1 attendue, ${capitals.length} trouvée(s).`);
  const capital = capitals[0];

  const lines = (await query(
    `SELECT l.*, a.code AS account_code, a.name AS account_name
     FROM accounting_entry_lines l
     JOIN accounting_accounts a ON a.id = l.account_id
     WHERE l.entry_id = $1
     ORDER BY l.line_no`,
    [capital.id]
  )).rows;
  const debitLine = lines.find((line) => Number(line.debit) > 0);
  const creditLine = lines.find((line) => Number(line.credit) > 0);
  if (!debitLine || !creditLine) fail('Écriture de capital sans ligne débit/crédit.');
  if (creditLine.account_code !== '101') fail(`Le crédit du capital n’est pas sur 101 (${creditLine.account_code}).`);
  if (!['512', '531'].includes(debitLine.account_code)) {
    fail(`Le débit du capital est sur ${debitLine.account_code}, attendu 512 ou 531.`);
  }
  if (round(debitLine.debit) !== 1000000) fail(`Montant du capital inattendu : ${debitLine.debit}.`);

  let apport = (await query(
    `SELECT * FROM finances
     WHERE accounting_entry_id = $1 AND type_transaction = 'apport'
     ORDER BY id DESC LIMIT 1`,
    [capital.id]
  )).rows[0];
  if (!apport) {
    apport = (await query(
      `SELECT * FROM finances
       WHERE type_transaction = 'apport' AND COALESCE(archived, FALSE) = FALSE
       ORDER BY id DESC LIMIT 1`
    )).rows[0];
  }
  if (apport && round(apport.amount) !== 1000000) fail(`Transaction apport inattendue : ${apport.amount}.`);

  const financeCols = new Set(
    (await query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'finances'`
    )).rows.map((row) => row.column_name)
  );

  for (const fee of FEES) {
    const period = (await query(
      `SELECT * FROM accounting_periods
       WHERE $1::date BETWEEN start_date AND end_date
         AND COALESCE(is_legacy, FALSE) = FALSE
       ORDER BY start_date DESC LIMIT 1`,
      [fee.date]
    )).rows[0];
    if (!period) fail(`Aucun exercice non historique pour la date ${fee.date} (${fee.label}).`);
    if (period.status !== 'open') fail(`Exercice ${period.id} non ouvert pour ${fee.date} (${fee.label}).`);
    fee.period_id = period.id;
    fee.source_id = `frais-constitution-${fee.key}-2026-11`;
    const existing = (await query(
      `SELECT * FROM accounting_entries
       WHERE source_type = 'company_formation' AND source_id = $1
       ORDER BY id DESC LIMIT 1`,
      [fee.source_id]
    )).rows[0];
    fee.entry = existing || null;
  }

  return { version, byCode, cash, journal, capital, lines, debitLine, creditLine, apport, financeCols };
};

const describe = (ctx) => {
  log('\n=== CONTEXTE ===');
  log(`Mode              : ${APPLY ? 'APPLY' : 'DRY-RUN'}`);
  log(`Acteur            : ${ACTOR_ID ?? 'null'}`);
  log(`Comptes           : ${Object.values(ctx.byCode).map((a) => `${a.code}(${a.id})`).join(', ')}`);
  log(`Caisse trésorerie : id=${ctx.cash.cash_account_id} ${ctx.cash.name} → compte ${ctx.cash.code}(${ctx.cash.account_id})`);
  log(`Journal frais     : ${ctx.journal.code} (id=${ctx.journal.id})`);
  log(`Écriture capital  : ${ctx.capital.entry_number} (id=${ctx.capital.id}), statut ${ctx.capital.status}`);
  log(`  débit actuel    : ${ctx.debitLine.account_code} ${round(ctx.debitLine.debit)} (ligne ${ctx.debitLine.id})`);
  log(`  crédit          : ${ctx.creditLine.account_code} ${round(ctx.creditLine.credit)}`);
  log(`Transaction apport: ${ctx.apport ? `${ctx.apport.id} — cash_account_id=${ctx.apport.cash_account_id}` : 'ABSENTE'}`);
  log('\n=== FRAIS ===');
  for (const fee of FEES) {
    const state = fee.entry ? `${fee.entry.status} ${fee.entry.entry_number || ''}` : 'à créer';
    log(`- ${fee.date}${fee.provisionalDate ? ' (provisoire)' : ''} | ${fee.account} | ${fee.amount} | ${fee.label} | finance=${fee.finance} | écriture: ${state}`);
  }
};

const backupTables = async () => {
  const tables = ['accounting_entries', 'accounting_entry_lines', 'finances', 'accounting_audit_log'];
  const dump = {};
  for (const table of tables) {
    dump[table] = (await query(`SELECT * FROM ${table}`)).rows;
  }
  const file = `/tmp/yotech-backup-constitution-${Date.now()}.json`;
  fs.writeFileSync(file, JSON.stringify(dump, null, 2));
  log(`\nSauvegarde JSON : ${file}`);
};

const correctCapital = async (ctx) => {
  const mustFixLine = ctx.debitLine.account_code === '512';
  const mustFixApport = ctx.apport && Number(ctx.apport.cash_account_id) !== Number(ctx.cash.cash_account_id);
  if (!mustFixLine && !mustFixApport) {
    log('\nCapital et apport déjà corrigés : aucune modification.');
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('yotech:capital-cash-fix:2026-11-10'))`);

    if (mustFixLine) {
      const updated = await client.query(
        `UPDATE accounting_entry_lines
         SET account_id = $1, label = $2
         WHERE id = $3 AND account_id = $4`,
        [ctx.byCode['531'].id, 'Apport en capital social — versement en espèces (caisse)', ctx.debitLine.id, ctx.byCode['512'].id]
      );
      if (updated.rowCount !== 1) fail(`Mise à jour de la ligne de capital : rowCount=${updated.rowCount}.`);
      await client.query(`UPDATE accounting_entries SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [ctx.capital.id]);
      await client.query(
        `INSERT INTO accounting_audit_log (entity_type, entity_id, action, actor_id, details)
         VALUES ('entry', $1, $2, $3, $4::jsonb)`,
        [
          ctx.capital.id,
          'manual_update_line_account',
          ACTOR_ID,
          JSON.stringify({
            script: 'fix-capital-constitution-2026-11',
            executed_at: new Date().toISOString(),
            reason: 'Capital versé en espèces, société sans compte bancaire',
            before: { line_id: ctx.debitLine.id, account_code: '512', account_id: ctx.byCode['512'].id, label: ctx.debitLine.label },
            after: { account_code: '531', account_id: ctx.byCode['531'].id, label: 'Apport en capital social — versement en espèces (caisse)' }
          })
        ]
      );
      log(`\nLigne de capital corrigée : 512 → 531 (ligne ${ctx.debitLine.id}).`);
    }

    if (mustFixApport) {
      const sets = ['cash_account_id = $1'];
      const values = [ctx.cash.cash_account_id];
      if (ctx.financeCols.has('accounting_rationale')) {
        values.push('Correction : apport reçu en espèces (caisse)');
        sets.push(`accounting_rationale = $${values.length}`);
      }
      values.push(ctx.apport.id);
      const idIndex = values.length;
      values.push(ctx.capital.id);
      const entryIndex = values.length;
      const updated = await client.query(
        `UPDATE finances SET ${sets.join(', ')}
         WHERE id = $${idIndex} AND accounting_entry_id = $${entryIndex}`,
        values
      );
      if (updated.rowCount !== 1) fail(`Mise à jour de la transaction apport : rowCount=${updated.rowCount}.`);
      await client.query(
        `INSERT INTO accounting_audit_log (entity_type, entity_id, action, actor_id, details)
         VALUES ('finance', NULL, $1, $2, $3::jsonb)`,
        [
          'manual_update_cash_account',
          ACTOR_ID,
          JSON.stringify({
            script: 'fix-capital-constitution-2026-11',
            finance_id: ctx.apport.id,
            reason: 'L’apport a été versé en espèces : rattachement à la Caisse (531)',
            before: { cash_account_id: ctx.apport.cash_account_id },
            after: { cash_account_id: ctx.cash.cash_account_id }
          })
        ]
      );
      log(`Transaction apport corrigée : cash_account_id ${ctx.apport.cash_account_id} → ${ctx.cash.cash_account_id}.`);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const postFeesEntries = async (ctx) => {
  for (const fee of FEES) {
    const existing = fee.entry;
    if (existing && (existing.status === 'posted' || existing.status === 'locked')) {
      const lines = (await query(
        `SELECT l.*, a.code AS account_code
         FROM accounting_entry_lines l
         JOIN accounting_accounts a ON a.id = l.account_id
         WHERE l.entry_id = $1 ORDER BY l.line_no`,
        [existing.id]
      )).rows;
      const debit = lines.find((line) => Number(line.debit) > 0);
      const credit = lines.find((line) => Number(line.credit) > 0);
      const ok = debit
        && credit
        && debit.account_code === fee.account
        && round(debit.debit) === fee.amount
        && credit.account_code === '531'
        && round(credit.credit) === fee.amount;
      if (!ok) fail(`Écriture existante incohérente pour ${fee.key} (${existing.entry_number}).`);
      log(`Déjà comptabilisée : ${fee.label} → ${existing.entry_number}`);
      continue;
    }

    const payload = {
      id: existing?.status === 'draft' ? existing.id : undefined,
      journal_id: ctx.journal.id,
      period_id: fee.period_id,
      entry_date: fee.date,
      label: fee.label,
      reference: 'FRAIS-CONSTITUTION-2026',
      source_type: 'company_formation',
      source_id: fee.source_id,
      source_reference: 'Frais de constitution',
      lines: [
        { account_id: ctx.byCode[fee.account].id, debit: fee.amount, credit: 0, label: fee.label },
        { account_id: ctx.byCode['531'].id, debit: 0, credit: fee.amount, label: 'Règlement en espèces' }
      ]
    };

    const draft = await AccountingModel.saveDraft(payload, ACTOR_ID);
    const posted = await AccountingModel.postEntry(draft.id, ACTOR_ID);
    fee.entry = posted;
    log(`Comptabilisée : ${fee.label} → ${posted.entry_number} (${fee.date})`);
  }
};

const insertFinanceRows = async (ctx) => {
  for (const fee of FEES.filter((item) => item.finance)) {
    if (!fee.entry) fail(`Écriture manquante pour ${fee.key}.`);
    const columns = [
      'description', 'amount', 'total_amount', 'type_transaction', 'date_transaction',
      'category', 'is_quote', 'currency', 'cash_account_id', 'accounting_status',
      'accounting_entry_id', 'auto_post', 'archived'
    ];
    const values = [
      fee.label, fee.amount, fee.amount, 'dépense', fee.date,
      'Impôts & Taxes', false, 'MGA', ctx.cash.cash_account_id, 'posted',
      fee.entry.id, false, false
    ];
    if (ctx.financeCols.has('accounting_source')) {
      columns.push('accounting_source');
      values.push('company_formation');
    }
    if (ctx.financeCols.has('accounting_rationale')) {
      columns.push('accounting_rationale');
      values.push('Frais de constitution réglé en espèces');
    }

    const placeholders = values.map((_, index) => `$${index + 1}`);
    const entryIndex = values.length + 1;
    const descriptionIndex = values.length + 2;
    const sql = `
      INSERT INTO finances (${columns.join(', ')})
      SELECT ${placeholders.join(', ')}
      WHERE NOT EXISTS (
        SELECT 1 FROM finances
        WHERE accounting_entry_id = $${entryIndex}
          AND description = $${descriptionIndex}
          AND type_transaction = 'dépense'
      )
    `;
    const result = await query(sql, [...values, fee.entry.id, fee.label]);
    log(result.rowCount ? `Transaction dépense créée : ${fee.label}` : `Transaction dépense déjà présente : ${fee.label}`);
  }
};

const verify = async (ctx) => {
  const periodId = FEES[0].period_id;
  const tb = await AccountingModel.trialBalance({ period_id: periodId });
  const statements = await AccountingModel.statements({ period_id: periodId });
  const treasury = await AccountingModel.treasury({ period_id: periodId });
  const stats = await FinanceModel.getStats(2026);

  const rowOf = (code) => tb.rows.find((row) => row.code === code);
  const debitOf = (code) => round(rowOf(code)?.debit || 0);
  const creditOf = (code) => round(rowOf(code)?.credit || 0);
  const netOf = (code) => round(debitOf(code) - creditOf(code));

  const treasuryTotal = treasury.reduce((sum, item) => sum + Number(item.balance || 0), 0);
  const caisse = treasury.find((item) => item.account_code === '531');
  const banque = treasury.find((item) => item.account_code === '512');

  const summary = {
    balance_debit: round(tb.totals.debit),
    balance_credit: round(tb.totals.credit),
    capital_credit: creditOf('101'),
    caisse_net: netOf('531'),
    banque_net: netOf('512'),
    avance_444: debitOf('444'),
    charges_635: debitOf('635'),
    pnl_income: round(statements.pnl.income),
    pnl_expense: round(statements.pnl.expense),
    pnl_result: round(statements.pnl.result),
    bilan_actif: round(statements.balance.assets),
    bilan_passif: round(statements.balance.liabilities),
    bilan_ecart: round(statements.balance.difference),
    tresorerie_total: round(treasuryTotal),
    caisse_solde: round(caisse?.balance || 0),
    banque_solde: round(banque?.balance || 0),
    finance_ca: round(stats.total_income),
    finance_charges: round(stats.total_expenses),
    finance_resultat: round(stats.net_profit)
  };

  log('\n=== VÉRIFICATION ===');
  for (const [key, value] of Object.entries(summary)) log(`${key.padEnd(18)} ${value}`);

  const checks = [
    ['Balance équilibrée', summary.balance_debit === summary.balance_credit],
    ['Capital 1 000 000', summary.capital_credit === 1000000],
    ['Caisse nette 758 000', summary.caisse_net === 758000],
    ['Banque 0', summary.banque_net === 0],
    ['Avance 444 = 150 000', summary.avance_444 === 150000],
    ['Charges 635 = 92 000', summary.charges_635 === 92000],
    ['Résultat = -92 000', summary.pnl_result === -92000],
    ['Bilan équilibré', summary.bilan_ecart === 0 && summary.bilan_actif === 758000 && summary.bilan_passif === 758000],
    ['Trésorerie 758 000', summary.tresorerie_total === 758000],
    ['Caisse 758 000', summary.caisse_solde === 758000],
    ['Banque 0 (trésorerie)', summary.banque_solde === 0],
    ['Finances charges 92 000', summary.finance_charges === 92000],
    ['Finances CA 0', summary.finance_ca === 0]
  ];

  const failures = checks.filter(([, ok]) => !ok);
  log('\n=== CONTRÔLES ===');
  for (const [label, ok] of checks) log(`${ok ? 'OK  ' : 'FAIL'} ${label}`);

  if (failures.length > 0) {
    process.exitCode = 1;
    console.error(`\n${failures.length} contrôle(s) en échec.`);
  } else {
    log('\nTous les contrôles sont passés.');
  }
};

const main = async () => {
  try {
    const ctx = await loadContext();
    describe(ctx);

    if (!APPLY) {
      log('\nDRY-RUN : aucune modification effectuée. Relancer avec --apply pour exécuter.');
      return;
    }

    await backupTables();
    await correctCapital(ctx);
    await postFeesEntries(ctx);
    await insertFinanceRows(ctx);
    await verify(ctx);
  } catch (error) {
    if (!process.exitCode) process.exitCode = 1;
    if (!String(error.message).startsWith('ERREUR')) console.error(error);
  } finally {
    await pool.end();
  }
};

main();
