import { randomUUID } from 'node:crypto';

const DEFAULT_BEFIANA_URL = 'https://api.befiana.cloud/api/sms/v2/messages/';
const V2_MAX_TEXT_BYTES = 320;
const V1_MAX_TEXT_BYTES = 120;
const MADAGASCAR_COUNTRY_CODE = '261';

const resetError = (message, status) => {
  const error = new Error(message);
  error.status = status;
  return error;
};

// L’API Befiana v2 n’expose que la collection /api/sms/v2/messages/ sur son
// hôte officiel. Une URL avec un autre chemin répond 404 et aucun SMS n’est
// envoyé : on force donc l’URL canonique dès qu’il s’agit de api.befiana.cloud.
const normalizeEndpoint = (value) => {
  const url = String(value || '').trim();
  if (!url || url.includes('api.befiana.cloud')) return DEFAULT_BEFIANA_URL;
  return url;
};

export const smsConfig = () => {
  const url = normalizeEndpoint(process.env.BEFIANA_SMS_URL);
  return {
    url,
    apiKey: String(process.env.BEFIANA_SMS_API_KEY || process.env.SMS_API_KEY || '').trim(),
    v2: url.includes('/sms/v2')
  };
};

export const isSmsConfigured = () => Boolean(smsConfig().apiKey);

// Accepte les numéros internationaux (+261…, 00261…, 261…) et locaux malgaches
// (0XXXXXXXXX) et renvoie la forme E.164 attendue par l’API Befiana v2.
export const normalizeSmsPhone = (value) => {
  let digits = String(value || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return `+${digits.replace(/^\+/, '')}`;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith(MADAGASCAR_COUNTRY_CODE) && digits.length >= 11) return `+${digits}`;
  if (digits.length === 10 && digits.startsWith('0')) {
    return `+${MADAGASCAR_COUNTRY_CODE}${digits.slice(1)}`;
  }
  if (digits.length === 9) return `+${MADAGASCAR_COUNTRY_CODE}${digits}`;
  return `+${digits}`;
};

export const truncateSmsMessage = (message, limit = V2_MAX_TEXT_BYTES) => {
  const text = String(message || '');
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  return Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8').replace(/\uFFFD+$/g, '');
};

const parseBody = (text) => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
};

const providerErrorMessage = (body) => {
  if (body && typeof body === 'object' && body.error) {
    if (typeof body.error === 'string') return body.error;
    if (typeof body.error === 'object') {
      return [
        body.error.code,
        body.error.message,
        body.error.details ? JSON.stringify(body.error.details) : ''
      ].filter(Boolean).join(' — ');
    }
  }
  return body?.message || (body?.raw ? String(body.raw) : '');
};

/**
 * Envoie un SMS via l’API Befiana.
 * v2 : POST https://api.befiana.cloud/api/sms/v2/messages/
 *      Authorization: Bearer <clé>, Idempotency-Key, { to, text }
 */
export const sendSms = async ({ phone, message, idempotencyKey } = {}) => {
  const config = smsConfig();
  if (!config.apiKey) {
    throw resetError('Service SMS non configuré : renseignez BEFIANA_SMS_API_KEY dans le serveur.', 503);
  }

  const to = normalizeSmsPhone(phone);
  if (!to) throw resetError('Numéro de téléphone invalide.', 400);

  const text = String(message || '').trim();
  if (!text) throw resetError('Message SMS vide.', 400);

  const limit = config.v2 ? V2_MAX_TEXT_BYTES : V1_MAX_TEXT_BYTES;
  const body = truncateSmsMessage(text, limit);
  const key = config.apiKey.startsWith('Bearer ') ? config.apiKey : `Bearer ${config.apiKey}`;

  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.v2
          ? {
              Authorization: key,
              'Idempotency-Key': idempotencyKey || randomUUID()
            }
          : { Authorization: config.apiKey })
      },
      body: JSON.stringify(config.v2
        ? { to, text: body }
        : { phone_number: to.replace(/^\+261/, ''), message: body }),
      signal: AbortSignal.timeout(20000)
    });
  } catch (cause) {
    throw resetError(`Service SMS injoignable (${cause.message})`, 502);
  }

  const payload = parseBody(await response.text());
  if (!response.ok) {
    const detail = providerErrorMessage(payload);
    const message = response.status === 402
      ? 'Crédit SMS insuffisant.'
      : response.status === 400 || response.status === 422
        ? `Envoi SMS refusé${detail ? ` : ${detail}` : ''}`
        : `Échec de l’envoi SMS (${response.status})${detail ? ` : ${detail}` : ''}`;
    throw resetError(message, response.status === 402 ? 402 : response.status >= 500 ? 502 : 400);
  }

  const data = payload && typeof payload === 'object' ? payload : {};
  return {
    status: data.status || 'sent',
    message_id: data.id || null,
    segments: data.segments ?? null,
    sender_name: data.sender_name || null,
    to: data.to || to
  };
};
