import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

let container;
let pool;
let AssemblyModel;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  AssemblyModel = (await import('../src/models/assemblyModel.js')).AssemblyModel;
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

test('recordConvocation enregistre la date et les résultats de la convocation', async () => {
  const created = await AssemblyModel.create({
    assembly_type: 'ago',
    title: 'AGO 2027',
    held_on: '2027-01-15',
    answers: {
      assembly_type: 'ago',
      title: 'AGO 2027',
      held_on: '2027-01-15',
      held_at_time: '09:00',
      meeting_mode: 'in_person',
      location: 'Siège social'
    }
  });

  const results = [{
    key: 'registry_1',
    name: 'Rabe Jean',
    phone: '+261341234567',
    has_phone: true,
    status: 'sent',
    message_id: 'sms-1'
  }];

  const updated = await AssemblyModel.recordConvocation(created.id, {
    sentAt: '2026-12-27T10:00:00.000Z',
    results,
    answersPatch: { convening_date: '2026-12-27', convening_mode: 'SMS' }
  });

  assert.ok(updated.convocation_sent_at);
  assert.equal(updated.convocation_results.length, 1);
  assert.equal(updated.convocation_results[0].status, 'sent');
  assert.equal(updated.answers.convening_mode, 'SMS');
  assert.equal(updated.answers.convening_date, '2026-12-27');
  assert.equal(updated.answers.held_at_time, '09:00');

  const fetched = await AssemblyModel.getById(created.id);
  assert.equal(fetched.convocation_results[0].message_id, 'sms-1');
});

test('saveAssociatePhones met à jour les numéros même sur un PV finalisé', async () => {
  const created = await AssemblyModel.create({
    assembly_type: 'ago',
    title: 'AGO finalisée',
    status: 'final',
    held_on: '2027-01-15',
    answers: {
      assembly_type: 'ago',
      title: 'AGO finalisée',
      held_on: '2027-01-15',
      associates: [
        { id: 'a1', registry_id: 3, name: 'Yoan', phone: '' },
        { id: 'a2', registry_id: 4, name: 'Giovanni', phone: '' }
      ]
    }
  });

  const updated = await AssemblyModel.saveAssociatePhones(created.id, {
    registry_3: '034 00 000 01',
    registry_4: '034 00 000 02'
  });

  assert.equal(updated.status, 'final');
  assert.equal(updated.answers.associates[0].phone, '034 00 000 01');
  assert.equal(updated.answers.associates[1].phone, '034 00 000 02');
});
