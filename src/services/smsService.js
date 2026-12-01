import dotenv from 'dotenv';

dotenv.config();

const smsConfig = () => ({
  url: String(process.env.SMS_API_URL || '').trim(),
  token: String(process.env.SMS_API_TOKEN || process.env.SMS_API_KEY || '').trim(),
  sender: String(process.env.SMS_SENDER || 'YoTech').trim(),
  client: String(process.env.SMS_API_CLIENT || '').trim()
});

export const isSmsConfigured = () => {
  const config = smsConfig();
  return Boolean(config.url && config.token);
};

// Les numéros malgaches sont saisis le plus souvent au format 03X XX XXX XX.
// Les passer en E.164 (+261…) évite les rejets de la plupart des passerelles.
export const normalizePhone = (value) => {
  const raw = String(value || '').replace(/[^\d+]/g, '');
  if (!raw) return '';
  if (raw.startsWith('+')) return raw;
  if (raw.startsWith('00')) return `+${raw.slice(2)}`;
  if (raw.startsWith('0') && raw.length >= 9) return `+261${raw.slice(1)}`;
  return raw;
};

export const sendSms = async ({ to, message }) => {
  const config = smsConfig();
  if (!config.url || !config.token) {
    const error = new Error('Le service SMS n’est pas configuré (SMS_API_URL / SMS_API_TOKEN).');
    error.status = 503;
    throw error;
  }

  const phone = normalizePhone(to);
  if (!phone) {
    const error = new Error('Numéro de téléphone manquant.');
    error.status = 400;
    throw error;
  }

  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.token}`
    },
    body: JSON.stringify({
      sender: config.sender,
      to: phone,
      message: String(message || '').slice(0, 480),
      ...(config.client ? { client: config.client } : {})
    })
  });

  const text = await response.text();
  if (!response.ok) {
    const error = new Error((text || `SMS ${response.status}`).slice(0, 300));
    error.status = 502;
    throw error;
  }

  return { to: phone };
};

export const smsPublicConfig = () => ({
  enabled: isSmsConfigured(),
  sender: smsConfig().sender
});
