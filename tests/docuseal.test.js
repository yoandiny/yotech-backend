import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMultiSignerSubmission,
  createPdfSubmission,
  docusealConfig,
  normalizePhone,
  normalizeSignaturePositions,
  resolveYotechSigner,
  stripPdfBase64
} from '../src/services/docuseal.js';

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

test('conserve les champs texte pré-positionnés (NIF, STAT, RCS, représentants)', () => {
  const layout = normalizeSignaturePositions({
    client: { x: 0.1, y: 0.8, w: 0.3, h: 0.07, page: 1 },
    yotech: { x: 0.55, y: 0.8, w: 0.3, h: 0.07, page: 1 },
    documentFields: [
      { key: 'client_nif', role: 'client', x: 0.1, y: 0.2, w: 0.15, h: 0.02, page: 1 },
      { key: 'yotech_representative_name', role: 'yotech', type: 'text', required: true, x: 0.55, y: 0.3, w: 0.2, h: 0.02, page: 1 }
    ]
  }, 1);
  assert.equal(layout.documentFields.length, 2);
  assert.equal(layout.documentFields[0].key, 'client_nif');
  assert.equal(layout.documentFields[0].role, 'client');
  assert.equal(layout.documentFields[1].role, 'yotech');
  assert.equal(layout.documentFields[1].required, true);
});

test('ajoute les champs texte à la soumission DocuSeal', async () => {
  const previousToken = process.env.DOCUSEAL_API_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.DOCUSEAL_API_TOKEN = 'test-token';
  let captured = null;
  globalThis.fetch = async (_url, options) => {
    captured = JSON.parse(options.body);
    return new Response(JSON.stringify([
      { role: 'Client', email: 'client@test.mg', slug: 'c1', embed_src: 'ec', submission_id: 9 },
      { role: 'YoTech', email: 'contact@yotech.mg', slug: 'y1', embed_src: 'ey', submission_id: 9 }
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await createPdfSubmission({
      name: 'Contrat de partenariat',
      pdfBase64: 'data:application/pdf;base64,QUJD',
      client: { email: 'client@test.mg', name: 'Partenaire' },
      yotechEmail: 'contact@yotech.mg',
      positions: {
        client: { x: 0.1, y: 0.8, w: 0.3, h: 0.07, page: 1 },
        yotech: { x: 0.55, y: 0.8, w: 0.3, h: 0.07, page: 1 },
        documentFields: [
          { key: 'client_rcs', role: 'client', x: 0.2, y: 0.3, w: 0.2, h: 0.02, page: 1 },
          { key: 'client_representative_name', role: 'client', required: true, x: 0.2, y: 0.35, w: 0.2, h: 0.02, page: 1 }
        ]
      },
      page: 1
    });
    const fields = captured.documents[0].fields;
    assert.equal(fields.length, 4);
    const rcs = fields.find((field) => field.name === 'client_rcs');
    assert.equal(rcs.type, 'text');
    assert.equal(rcs.role, 'Client');
    assert.equal(rcs.areas[0].page, 1);
    const representative = fields.find((field) => field.name === 'client_representative_name');
    assert.equal(representative.required, true);
    assert.equal(result.submissionId, 9);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken == null) delete process.env.DOCUSEAL_API_TOKEN;
    else process.env.DOCUSEAL_API_TOKEN = previousToken;
  }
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

test('normalise un numéro malgache pour les SMS', () => {
  assert.equal(normalizePhone('034 12 345 67'), '+261341234567');
  assert.equal(normalizePhone('0034 12 345 67'), '+341234567');
  assert.equal(normalizePhone('+261 34 12 345 67'), '+261341234567');
});

test('envoie un PV d’AG à plusieurs signataires avec SMS', async () => {
  const previousToken = process.env.DOCUSEAL_API_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.DOCUSEAL_API_TOKEN = 'test-token';
  let captured = null;
  globalThis.fetch = async (_url, options) => {
    captured = JSON.parse(options.body);
    return new Response(JSON.stringify([
      { role: 'Associé 1', email: 'a@test.mg', slug: 's1', embed_src: 'e1', submission_id: 12 },
      { role: 'Associé 2', email: 'b@test.mg', slug: 's2', embed_src: 'e2', submission_id: 12 }
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await createMultiSignerSubmission({
      name: 'PV AG',
      pdfBase64: 'data:application/pdf;base64,QUJD',
      signers: [
        { key: 'associate_1', name: 'Alice', role: 'Associé 1', email: 'a@test.mg', phone: '034 12 345 67' },
        { key: 'associate_2', name: 'Bob', role: 'Associé 2', email: 'b@test.mg', phone: '' }
      ],
      positions: { areas: { associate_1: { x: 0.1, y: 0.8, w: 0.3, h: 0.07, page: 1 } } },
      page: 1,
      sendSms: true,
      sendEmail: true
    });
    assert.equal(result.submissionId, 12);
    assert.equal(result.signers.length, 2);
    assert.equal(result.signers[0].phone, '+261341234567');
    assert.equal(captured.send_sms, true);
    assert.equal(captured.send_email, true);
    assert.equal(captured.submitters.length, 2);
    assert.equal(captured.submitters[0].phone, '+261341234567');
    assert.equal(captured.documents[0].fields.length, 2);
    assert.equal(captured.documents[0].fields[1].areas[0].page, 1);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken == null) delete process.env.DOCUSEAL_API_TOKEN;
    else process.env.DOCUSEAL_API_TOKEN = previousToken;
  }
});
