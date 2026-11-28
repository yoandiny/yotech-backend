import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb } from './setup.js';

let container;
let pool;
let FinanceModel;

before(async () => {
  const setup = await setupTestDb();
  container = setup.container;
  pool = setup.pool;
  FinanceModel = (await import('../src/models/financeModel.js')).FinanceModel;
  await FinanceModel.ensureSettingsColumns();
});

after(async () => {
  if (pool) await pool.end();
  if (container) await container.stop();
});

test('clé API YoPack : génération, lecture masquée et révocation', async () => {
  const generated = await FinanceModel.generateYopackApiKey();
  assert.match(generated.api_key, /^ypk_[A-Za-z0-9_-]{40,}$/);

  const stored = await FinanceModel.getYopackApiKey();
  assert.equal(stored.key, generated.api_key);
  assert.equal(stored.required, true);
  assert.ok(stored.created_at);

  const settings = await FinanceModel.getSettings();
  assert.equal(settings.yopack_api_key, undefined);
  assert.equal(settings.yopack_api_key_created_at, undefined);

  const regenerated = await FinanceModel.generateYopackApiKey();
  assert.notEqual(regenerated.api_key, generated.api_key);
  assert.equal((await FinanceModel.getYopackApiKey()).key, regenerated.api_key);

  await FinanceModel.revokeYopackApiKey();
  const revoked = await FinanceModel.getYopackApiKey();
  assert.equal(revoked.key, null);
  assert.equal(revoked.required, true);
});
