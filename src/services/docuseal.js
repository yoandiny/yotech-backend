const DEFAULT_POSITIONS = {
  client: { x: 0.10, y: 0.80, w: 0.32, h: 0.08 },
  yotech: { x: 0.55, y: 0.80, w: 0.32, h: 0.08 }
};

const erpPublicUrl = () => {
  const configured = String(process.env.ERP_PUBLIC_URL || process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');
  if (!configured || /erp\.yotech\.mg/i.test(configured)) return 'https://yotech.mg';
  return configured;
};

export const docusealConfig = () => ({
  url: String(process.env.DOCUSEAL_URL || 'https://docuseal.yotech.mg').replace(/\/$/, ''),
  token: String(process.env.DOCUSEAL_API_TOKEN || '').trim(),
  yotechEmail: String(process.env.DOCUSEAL_YOTECH_EMAIL || '').trim(),
  webhookSecret: String(process.env.DOCUSEAL_WEBHOOK_SECRET || '').trim(),
  publicAppUrl: erpPublicUrl()
});

export const isDocusealConfigured = () => Boolean(docusealConfig().token);

const clampArea = (area = {}, fallback) => {
  const x = Number(area.x);
  const y = Number(area.y);
  const w = Number(area.w);
  const h = Number(area.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
    return { ...fallback };
  }
  if ([x, y, w, h].some((value) => value > 1.5)) {
    return { x, y, w, h };
  }
  return {
    x: Math.min(Math.max(x, 0), 1),
    y: Math.min(Math.max(y, 0), 1),
    w: Math.min(w, 1),
    h: Math.min(h, 1)
  };
};

const normalizeDocumentFields = (fields = [], fallbackPage = 1) => {
  if (!Array.isArray(fields)) return [];
  const seen = new Set();
  const result = [];
  fields.forEach((item) => {
    const key = String(item?.key || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const pageNumber = Math.max(1, Number(item?.page) || fallbackPage);
    const area = clampArea(item, { x: 0.08, y: 0.08, w: 0.2, h: 0.02 });
    result.push({
      key,
      role: String(item?.role || '') === 'yotech' ? 'yotech' : 'client',
      type: ['text', 'date', 'number'].includes(item?.type) ? item.type : 'text',
      required: item?.required === true,
      label: String(item?.label || key).trim(),
      ...area,
      page: pageNumber
    });
  });
  return result;
};

export const normalizeSignaturePositions = (positions = {}, page = 1) => {
  const fallbackPage = Math.max(1, Number(page) || 1);
  const clientPage = Math.max(1, Number(positions.client?.page) || fallbackPage);
  const yotechPage = Math.max(1, Number(positions.yotech?.page) || fallbackPage);
  const client = clampArea(positions.client, DEFAULT_POSITIONS.client);
  const yotech = clampArea(positions.yotech, DEFAULT_POSITIONS.yotech);
  return {
    page: fallbackPage,
    client: { ...client, page: clientPage },
    yotech: { ...yotech, page: yotechPage },
    documentFields: normalizeDocumentFields(positions.documentFields, fallbackPage)
  };
};

export const stripPdfBase64 = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const comma = raw.indexOf(',');
  if (raw.startsWith('data:') && comma !== -1) return raw.slice(comma + 1).replace(/\s/g, '');
  return raw.replace(/\s/g, '');
};

// Les numéros malgaches sont souvent saisis au format 03X XX XXX XX.
// DocuSeal attend un format international pour l'envoi des SMS.
export const normalizePhone = (value) => {
  const raw = String(value || '').replace(/[^\d+]/g, '');
  if (!raw) return '';
  if (raw.startsWith('+')) return raw;
  if (raw.startsWith('00')) return `+${raw.slice(2)}`;
  if (raw.startsWith('0') && raw.length >= 9) return `+261${raw.slice(1)}`;
  return raw;
};

const requestJson = async (path, { method = 'GET', body } = {}) => {
  const config = docusealConfig();
  if (!config.token) {
    const error = new Error('DOCUSEAL_API_TOKEN manquant.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(`${config.url}${path}`, {
    method,
    headers: {
      'X-Auth-Token': config.token,
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { error: text.slice(0, 300) };
  }
  if (!response.ok) {
    const message = payload?.error || payload?.message || `YoSign ${response.status}`;
    const error = new Error(message);
    error.status = response.status >= 500 ? 502 : 400;
    throw error;
  }
  return payload;
};

export const resolveYotechSigner = ({ actor, fallbackEmail } = {}) => {
  const email = String(actor?.email || fallbackEmail || docusealConfig().yotechEmail || '').trim();
  const name = String(actor?.display_name || actor?.username || 'YoTech').trim();
  return { email, name };
};

export const createPdfSubmission = async ({
  name,
  pdfBase64,
  client,
  yotechEmail,
  yotechName,
  actor,
  positions,
  page,
  completedRedirectUrl,
  clientRole = 'Client',
  yotechRole = 'YoTech',
  clientPhone,
  yotechPhone,
  sendSms = false,
  sendEmail = false
}) => {
  const layout = normalizeSignaturePositions(positions, page);
  const signer = resolveYotechSigner({ actor, fallbackEmail: yotechEmail });
  const companyEmail = String(yotechEmail || signer.email || '').trim();
  const clientEmail = String(client?.email || '').trim();
  if (!clientEmail) {
    const error = new Error('L’e-mail du client est obligatoire pour envoyer le document à signer.');
    error.status = 400;
    throw error;
  }
  if (!companyEmail) {
    const error = new Error('Connectez-vous avec un compte qui a un e-mail, ou renseignez DOCUSEAL_YOTECH_EMAIL.');
    error.status = 400;
    throw error;
  }
  const file = stripPdfBase64(pdfBase64);
  if (!file) {
    const error = new Error('Le PDF à signer est vide.');
    error.status = 400;
    throw error;
  }

  const clientSubmitter = {
    role: clientRole,
    email: clientEmail,
    name: client?.name || undefined,
    ...(normalizePhone(clientPhone) ? { phone: normalizePhone(clientPhone) } : {})
  };
  const yotechSubmitter = {
    role: yotechRole,
    email: companyEmail,
    name: yotechName || signer.name,
    ...(normalizePhone(yotechPhone) ? { phone: normalizePhone(yotechPhone) } : {})
  };

  // Champs texte pré-positionnés dans le PDF : NIF, STAT, RCS, représentant…
  // Ils sont remplis par la partie concernée directement dans DocuSeal, comme
  // les zones de signature, et restent dans le PDF final.
  const documentFields = (layout.documentFields || []).map((field) => ({
    name: field.key,
    type: field.type,
    role: field.role === 'yotech' ? yotechRole : clientRole,
    required: field.required,
    title: field.label,
    areas: [{ x: field.x, y: field.y, w: field.w, h: field.h, page: field.page }]
  }));

  const submitters = await requestJson('/api/submissions/pdf', {
    method: 'POST',
    body: {
      name,
      send_email: Boolean(sendEmail),
      send_sms: Boolean(sendSms),
      order: 'random',
      completed_redirect_url: completedRedirectUrl || undefined,
      submitters: [clientSubmitter, yotechSubmitter],
      documents: [{
        name,
        file,
        fields: [
          {
            name: `Signature ${clientRole}`,
            type: 'signature',
            role: clientRole,
            required: true,
            areas: [{ x: layout.client.x, y: layout.client.y, w: layout.client.w, h: layout.client.h, page: layout.client.page }]
          },
          {
            name: `Signature ${yotechRole}`,
            type: 'signature',
            role: yotechRole,
            required: true,
            areas: [{ x: layout.yotech.x, y: layout.yotech.y, w: layout.yotech.w, h: layout.yotech.h, page: layout.yotech.page }]
          },
          ...documentFields
        ]
      }]
    }
  });

  const list = Array.isArray(submitters) ? submitters : [];
  const byRole = (role) => list.find((item) => String(item.role || '').toLowerCase() === role.toLowerCase());
  const clientResult = byRole(clientRole) || list[0];
  const yotechResult = byRole(yotechRole) || list[1];
  if (!clientResult?.embed_src || !yotechResult?.embed_src) {
    const error = new Error('YoSign n’a pas renvoyé les liens d’embed des signataires.');
    error.status = 502;
    throw error;
  }

  return {
    submissionId: clientResult.submission_id || yotechResult.submission_id,
    positions: layout,
    client: {
      email: clientResult.email,
      slug: clientResult.slug,
      embed_src: clientResult.embed_src,
      status: clientResult.status,
      phone: normalizePhone(clientPhone) || null
    },
    yotech: {
      email: yotechResult.email,
      slug: yotechResult.slug,
      embed_src: yotechResult.embed_src,
      status: yotechResult.status,
      phone: normalizePhone(yotechPhone) || null
    }
  };
};

/**
 * Envoie un document à plusieurs signataires (ex. les associés lors d'une AG).
 * Chaque signataire possède sa propre zone de signature sur le PDF et reçoit,
 * si un téléphone est renseigné, un SMS de demande de signature via YoSign.
 */
export const createMultiSignerSubmission = async ({
  name,
  pdfBase64,
  signers = [],
  positions = {},
  page,
  completedRedirectUrl,
  sendSms = false,
  sendEmail = false
}) => {
  const fallbackPage = Math.max(1, Number(page) || 1);
  const prepared = [];
  const usedRoles = new Set();

  signers.forEach((item, index) => {
    const email = String(item?.email || '').trim();
    if (!email) return;
    const baseRole = String(item?.role || item?.name || `Associé ${index + 1}`).trim() || `Associé ${index + 1}`;
    let role = baseRole;
    let suffix = 2;
    while (usedRoles.has(role.toLowerCase())) {
      role = `${baseRole} ${suffix}`;
      suffix += 1;
    }
    usedRoles.add(role.toLowerCase());
    const fallbackArea = {
      x: 0.08 + (index % 2) * 0.46,
      y: 0.82,
      w: 0.38,
      h: 0.07,
      page: fallbackPage
    };
    const rawArea = positions?.areas?.[item.key] || positions?.[item.key] || fallbackArea;
    const area = clampArea(rawArea, fallbackArea);
    prepared.push({
      key: String(item.key || role),
      name: String(item.name || '').trim() || role,
      role,
      email,
      phone: normalizePhone(item.phone),
      area: { ...area, page: Math.max(1, Number(rawArea?.page) || fallbackPage) }
    });
  });

  if (!prepared.length) {
    const error = new Error('Aucun signataire avec e-mail n’a été fourni.');
    error.status = 400;
    throw error;
  }

  const file = stripPdfBase64(pdfBase64);
  if (!file) {
    const error = new Error('Le PDF à signer est vide.');
    error.status = 400;
    throw error;
  }

  const submitters = prepared.map((signer) => ({
    role: signer.role,
    email: signer.email,
    name: signer.name,
    ...(signer.phone ? { phone: signer.phone } : {})
  }));

  const fields = prepared.map((signer) => ({
    name: `Signature ${signer.role}`,
    type: 'signature',
    role: signer.role,
    required: true,
    areas: [signer.area]
  }));

  const response = await requestJson('/api/submissions/pdf', {
    method: 'POST',
    body: {
      name,
      send_email: Boolean(sendEmail),
      send_sms: Boolean(sendSms),
      order: 'random',
      completed_redirect_url: completedRedirectUrl || undefined,
      submitters,
      documents: [{ name, file, fields }]
    }
  });

  const list = Array.isArray(response) ? response : [];
  const byEmail = (email) => list.find((item) => String(item.email || '').toLowerCase() === email.toLowerCase());
  const byRole = (role) => list.find((item) => String(item.role || '').toLowerCase() === role.toLowerCase());

  return {
    submissionId: list[0]?.submission_id || null,
    signers: prepared.map((signer, index) => {
      const result = byEmail(signer.email) || byRole(signer.role) || list[index] || {};
      return {
        key: signer.key,
        name: signer.name,
        role: signer.role,
        email: signer.email,
        phone: signer.phone || null,
        slug: result.slug || null,
        embed_src: result.embed_src || null,
        status: result.status || 'sent'
      };
    })
  };
};

/** Archive une ancienne demande pour couper ses relances SMS/email. */
export const archiveSubmission = async (submissionId) => {
  if (!submissionId) return null;
  return requestJson(`/api/submissions/${submissionId}`, { method: 'DELETE' });
};

export const fetchSubmission = async (submissionId) => {
  if (!submissionId) return null;
  return requestJson(`/api/submissions/${submissionId}`);
};

export const DEFAULT_SIGNATURE_POSITIONS = DEFAULT_POSITIONS;
