import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPhoneOverrides,
  buildConvocationMessage,
  convocationRecipients,
  formatConvocationDate,
  phoneOverridesFromBody
} from '../src/services/assemblyConvocation.js';

test('formate la date de convocation en JJ/MM/AAAA', () => {
  assert.equal(formatConvocationDate('2027-01-15'), '15/01/2027');
  assert.equal(formatConvocationDate(new Date(2026, 11, 2)), '02/12/2026');
  assert.equal(formatConvocationDate(null), '');
});

test('garde le jour civil quand PostgreSQL sérialise une DATE en UTC', () => {
  const serialized = new Date(2026, 11, 2).toISOString();
  assert.equal(formatConvocationDate(serialized), '02/12/2026');
});

test('construit le SMS de convocation présentiel', () => {
  const message = buildConvocationMessage({
    assembly: {
      assembly_number: 'AG-YT-202612-001',
      assembly_type: 'ago',
      held_on: '2027-01-15'
    },
    answers: {
      held_on: '2027-01-15',
      held_at_time: '09:00',
      meeting_mode: 'in_person',
      location: 'Siège social, Antalaha'
    },
    settings: { company_name: 'YoTech' }
  });
  assert.equal(
    message,
    'Convocation YoTech : Assemblée générale ordinaire du 15/01/2027 à 09:00, Siège social, Antalaha. Réf AG-YT-202612-001. Merci de confirmer votre présence.'
  );
});

test('utilise le moyen de visioconférence pour une assemblée à distance', () => {
  const message = buildConvocationMessage({
    assembly: { assembly_type: 'age', held_on: '2027-02-01' },
    answers: {
      held_at_time: '14:30',
      meeting_mode: 'remote',
      visio_means: 'visioconférence'
    },
    settings: { company_name: 'YoTech' }
  });
  assert.ok(message.includes('Assemblée générale extraordinaire du 01/02/2027 à 14:30, visioconférence.'));
});

test('liste les associés destinataires avec ou sans téléphone', () => {
  const recipients = convocationRecipients([
    { registry_id: 1, name: 'Rabe Jean', phone: '034 00 000 01' },
    { id: 'a2', name: 'Rakoto Marie', phone: '' }
  ]);
  assert.equal(recipients.length, 2);
  assert.equal(recipients[0].key, 'registry_1');
  assert.equal(recipients[0].has_phone, true);
  assert.equal(recipients[1].has_phone, false);
});

test('applique les numéros saisis avant l’envoi', () => {
  const phones = phoneOverridesFromBody({
    phones: { registry_1: ' 034 11 111 11 ', registry_2: '' }
  });
  const associates = applyPhoneOverrides([
    { registry_id: 1, name: 'Rabe Jean', phone: '' },
    { registry_id: 2, name: 'Rakoto Marie', phone: '0340000000' }
  ], phones);
  const recipients = convocationRecipients(associates);
  assert.equal(recipients[0].phone, '034 11 111 11');
  assert.equal(recipients[0].has_phone, true);
  assert.equal(recipients[1].has_phone, false);
});
