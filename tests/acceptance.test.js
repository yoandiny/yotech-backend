import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

test('acceptance flow', async () => {
  await setupTestDb();
  const { AcceptanceModel } = await import('../src/models/acceptanceModel.js');
  const { FinanceModel } = await import('../src/models/financeModel.js');

  const quote = await FinanceModel.createQuote({
    description: 'Site vitrine',
    amount: 1000,
    client_name: 'Client Test',
    client_email: 'client@example.com',
    quote_number: 'DEV-TEST-1',
    quote_status: 'final'
  });

  const acceptance = await AcceptanceModel.upsert({
    source_type: 'quote',
    source_id: String(quote.id),
    pdf_base64: 'PDFDATA',
    positions: { client: { x: 0.1, y: 0.8, w: 0.3, h: 0.1 } },
    page_count: 1
  });
  assert.equal(acceptance.status, 'pending');
  assert.ok(acceptance.token);

  const byToken = await AcceptanceModel.getByToken(acceptance.token);
  assert.equal(byToken.source_id, String(quote.id));

  const refused = await AcceptanceModel.markRefused(acceptance.id, 'Trop cher');
  assert.equal(refused.status, 'refused');
  assert.equal(refused.refusal_reason, 'Trop cher');

  const regenerated = await AcceptanceModel.upsert({
    source_type: 'quote',
    source_id: String(quote.id),
    pdf_base64: 'PDFDATA2',
    positions: { client: { x: 0.2, y: 0.7, w: 0.3, h: 0.1 } },
    page_count: 2
  });
  assert.equal(regenerated.status, 'pending');
  assert.equal(regenerated.page_count, 2);

  const accepted = await AcceptanceModel.markAccepted(regenerated.id, { acceptedByName: 'Client Test' });
  assert.equal(accepted.status, 'accepted');
  assert.ok(accepted.accepted_at);

  const kept = await AcceptanceModel.upsert({
    source_type: 'quote',
    source_id: String(quote.id),
    pdf_base64: 'PDFDATA3',
    positions: {},
    page_count: 3
  });
  assert.equal(kept.status, 'accepted');
  assert.equal(kept.page_count, 2);

  await FinanceModel.markQuoteAcceptedByClient(quote.id);
  const stored = await FinanceModel.getQuoteById(quote.id);
  assert.equal(stored.quote_status, 'accepted');

  await FinanceModel.markQuoteRefused(quote.id);
  const storedRefused = await FinanceModel.getQuoteById(quote.id);
  assert.equal(storedRefused.quote_status, 'refused');
});
