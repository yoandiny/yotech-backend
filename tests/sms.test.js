import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSmsConfigured,
  normalizeSmsPhone,
  sendSms,
  smsConfig,
  truncateSmsMessage
} from '../src/services/sms.js';

const withEnv = async (overrides, fn) => {
  const previous = {};
  for (const key of Object.keys(overrides)) {
    previous[key] = process.env[key];
    if (overrides[key] == null) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test('normalise les numéros malgaches en E.164', () => {
  assert.equal(normalizeSmsPhone('034 12 345 67'), '+261341234567');
  assert.equal(normalizeSmsPhone('+261 34 12 345 67'), '+261341234567');
  assert.equal(normalizeSmsPhone('261341234567'), '+261341234567');
  assert.equal(normalizeSmsPhone(''), '');
});

test('force l’URL canonique Befiana v2 sur l’hôte officiel', () => {
  return withEnv({ BEFIANA_SMS_URL: 'https://api.befiana.cloud/api/sms/v2' }, () => {
    assert.equal(smsConfig().url, 'https://api.befiana.cloud/api/sms/v2/messages/');
    assert.equal(smsConfig().v2, true);
  });
});

test('tronque un message au-delà de 320 octets', () => {
  const long = 'é'.repeat(200);
  const truncated = truncateSmsMessage(long, 320);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 320);
});

test('envoie un SMS via Befiana v2', async () => {
  const previousFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ id: 'sms-1', status: 'accepted', segments: 1, sender_name: 'BEFIANA' }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    await withEnv({ BEFIANA_SMS_API_KEY: 'bf_sms_test.secret' }, async () => {
      const result = await sendSms({
        phone: '034 12 345 67',
        message: 'Convocation AG',
        idempotencyKey: 'key-1'
      });
      assert.equal(captured.url, 'https://api.befiana.cloud/api/sms/v2/messages/');
      assert.equal(captured.options.headers.Authorization, 'Bearer bf_sms_test.secret');
      assert.equal(captured.options.headers['Idempotency-Key'], 'key-1');
      assert.deepEqual(captured.body, { to: '+261341234567', text: 'Convocation AG' });
      assert.equal(result.message_id, 'sms-1');
      assert.equal(result.status, 'accepted');
      assert.equal(result.to, '+261341234567');
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('échoue proprement sans clé API', async () => {
  await withEnv({ BEFIANA_SMS_API_KEY: null, SMS_API_KEY: null }, async () => {
    assert.equal(isSmsConfigured(), false);
    await assert.rejects(
      sendSms({ phone: '0341234567', message: 'Test' }),
      (error) => error.status === 503 && /non configuré/i.test(error.message)
    );
  });
});
