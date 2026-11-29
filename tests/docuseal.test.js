import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docusealConfig, normalizeSignaturePositions, resolveYotechSigner, stripPdfBase64 } from '../src/services/docuseal.js';

test('normalise les zones de signature relatives', () => {
  const layout = normalizeSignaturePositions({
    client: { x: 0.1, y: 0.8, w: 0.3, h: 0.07, page: 2 },
    yotech: { x: 12, y: 0.8, w: 0.3, h: 0.07, page: 2 }
  }, 3);
  assert.equal(layout.page, 3);
  assert.equal(layout.client.x, 0.1);
  assert.equal(layout.client.page, 2);
  assert.equal(layout.yotech.x, 12);
  assert.equal(layout.yotech.page, 2);
});

test('prend l’e-mail de l’utilisateur ERP comme signataire YoTech', () => {
  const signer = resolveYotechSigner({
    actor: { email: 'marie@yotech.mg', display_name: 'Marie' },
    fallbackEmail: 'contact@yotech.mg'
  });
  assert.equal(signer.email, 'marie@yotech.mg');
  assert.equal(signer.name, 'Marie');
});

test('le lien public reste yotech.mg même si ERP_PUBLIC_URL pointe erp.yotech.mg', () => {
  const previous = process.env.ERP_PUBLIC_URL;
  process.env.ERP_PUBLIC_URL = 'https://erp.yotech.mg';
  try {
    assert.equal(docusealConfig().publicAppUrl, 'https://yotech.mg');
  } finally {
    if (previous == null) delete process.env.ERP_PUBLIC_URL;
    else process.env.ERP_PUBLIC_URL = previous;
  }
});

test('extrait le base64 d’un data URI', () => {
  assert.equal(stripPdfBase64('data:application/pdf;base64,QUJD'), 'QUJD');
  assert.equal(stripPdfBase64(' QU JD '), 'QUJD');
});
