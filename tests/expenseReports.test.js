import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

test('notes de frais : création, totaux, statuts, filtres et suppression', async () => {
  await setupTestDb();
  const { ExpenseReportModel } = await import('../src/models/expenseReportModel.js');

  const created = await ExpenseReportModel.create({
    employee_name: 'Rakoto Jean',
    job_title: 'Développeur',
    department: 'Technique',
    report_type: 'mission',
    mission_object: 'Mission de prospection à Toamasina',
    destination: 'Toamasina',
    period_start: '2026-11-01',
    period_end: '2026-11-03',
    report_date: '2026-11-04',
    currency: 'MGA',
    coverage: 'company',
    advance_amount: 50000,
    manager_name: 'Directeur général',
    notes: 'Mission client',
    items: [
      {
        expense_date: '2026-11-01',
        category: 'transport',
        description: 'Billet d’avion Antananarivo – Toamasina',
        amount: 120000
      },
      {
        expense_date: '2026-11-02',
        category: 'hebergement',
        description: 'Hôtel 2 nuits',
        amount: 80000,
        receipt: { key: 'receipts/hotel.pdf', name: 'hotel.pdf', mime: 'application/pdf', size: 1234 }
      }
    ]
  });

  assert.match(created.reference, /^NF-\d{4}-0001$/);
  assert.equal(created.status, 'draft');
  assert.equal(created.coverage, 'company');
  assert.equal(Number(created.total_amount), 200000);
  assert.equal(created.items.length, 2);
  assert.equal(created.items[0].receipt, null);
  assert.equal(created.items[1].receipt.key, 'receipts/hotel.pdf');

  const stats = await ExpenseReportModel.getStats();
  assert.equal(stats.total_reports, 1);
  assert.equal(stats.drafts, 1);
  assert.equal(Number(stats.pending_amount), 0);

  const listed = await ExpenseReportModel.getAll({ search: 'toamasina', type: 'mission' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].items_count, 2);

  const updated = await ExpenseReportModel.update(created.id, {
    employee_name: 'Rakoto Jean',
    report_type: 'mission',
    coverage: 'reimbursement',
    advance_amount: 100000,
    items: [
      {
        expense_date: '2026-11-01',
        category: 'transport',
        description: 'Billet d’avion Antananarivo – Toamasina',
        amount: 150000
      },
      {
        expense_date: '2026-11-02',
        category: 'restauration',
        description: 'Repas de mission',
        amount: 30000
      }
    ]
  });
  assert.equal(Number(updated.total_amount), 180000);
  assert.equal(updated.coverage, 'reimbursement');
  assert.equal(updated.items.length, 2);
  assert.equal(updated.items[0].receipt, null);

  const submitted = await ExpenseReportModel.setStatus(created.id, 'submitted');
  assert.equal(submitted.status, 'submitted');

  const statsAfterSubmit = await ExpenseReportModel.getStats();
  assert.equal(statsAfterSubmit.submitted, 1);
  assert.equal(Number(statsAfterSubmit.pending_amount), 180000);

  const approved = await ExpenseReportModel.setStatus(created.id, 'approved');
  assert.equal(approved.status, 'approved');

  const reimbursed = await ExpenseReportModel.setStatus(created.id, 'reimbursed');
  assert.equal(reimbursed.status, 'reimbursed');

  const statsFinal = await ExpenseReportModel.getStats();
  assert.equal(Number(statsFinal.reimbursed_amount), 180000);
  assert.equal(Number(statsFinal.pending_amount), 0);

  await assert.rejects(
    () => ExpenseReportModel.update(created.id, { employee_name: 'Autre' }),
    (error) => error.status === 403
  );
  assert.equal(await ExpenseReportModel.delete(created.id), null);

  const second = await ExpenseReportModel.create({
    employee_name: 'Rasoa Marie',
    report_type: 'deplacement',
    advance_amount: 0,
    items: [{ category: 'carburant', description: 'Carburant', amount: 25000 }]
  });
  assert.match(second.reference, /^NF-\d{4}-0002$/);
  assert.equal(second.coverage, 'reimbursement');

  const deleted = await ExpenseReportModel.delete(second.id);
  assert.equal(deleted.id, second.id);
  assert.equal(await ExpenseReportModel.getById(second.id), null);

  await assert.rejects(
    () => ExpenseReportModel.create({ employee_name: '', items: [] }),
    (error) => error.status === 400
  );
});
