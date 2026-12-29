const TYPE_LABELS = {
  constitutive: 'Assemblée constitutive',
  ago: 'Assemblée générale ordinaire',
  age: 'Assemblée générale extraordinaire',
  mixte: 'Assemblée générale mixte'
};

const pad = (value) => String(value).padStart(2, '0');

const dateKey = (value) => {
  if (!value) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime()) && /T/.test(text)) {
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
};

export const formatConvocationDate = (value) => {
  const key = dateKey(value);
  if (!key) return '';
  const [year, month, day] = key.split('-');
  return `${day}/${month}/${year}`;
};

export const todayDateKey = (now = new Date()) => (
  `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
);

const MAX_MESSAGE_BYTES = 320;

const truncate = (message) => {
  if (Buffer.byteLength(message, 'utf8') <= MAX_MESSAGE_BYTES) return message;
  return Buffer.from(message, 'utf8').subarray(0, MAX_MESSAGE_BYTES).toString('utf8').replace(/\uFFFD+$/g, '');
};

/**
 * Texte du SMS de convocation envoyé aux associés :
 * « Convocation YoTech : Assemblée générale ordinaire du 15/01/2027 à 09:00,
 *   siège social. Réf AG-YT-202612-001. Merci de confirmer votre présence. »
 */
export const buildConvocationMessage = ({ assembly = {}, answers = {}, settings = {} } = {}) => {
  const company = String(settings.company_name || 'YoTech').trim() || 'YoTech';
  const typeLabel = TYPE_LABELS[assembly.assembly_type || answers.assembly_type] || TYPE_LABELS.ago;
  const date = formatConvocationDate(assembly.held_on || answers.held_on);
  const rawTime = String(answers.held_at_time || '').trim();
  const time = /^\d{2}:\d{2}/.test(rawTime) ? rawTime.slice(0, 5) : '';
  const rawPlace = (answers.meeting_mode || assembly.answers?.meeting_mode) === 'remote'
    ? (answers.visio_means || 'visioconférence')
    : (assembly.location || answers.location || settings.company_address || '');
  const place = String(rawPlace || '').trim().slice(0, 80);

  let message = `Convocation ${company} : ${typeLabel}`;
  if (date) message += ` du ${date}`;
  if (time) message += ` à ${time}`;
  if (place) message += `, ${place}`;
  message += '.';
  if (assembly.assembly_number) message += ` Réf ${assembly.assembly_number}.`;
  message += ' Merci de confirmer votre présence.';
  return truncate(message);
};

export const associateConvocationKey = (associate = {}, index = 0) => (
  associate?.registry_id
    ? `registry_${associate.registry_id}`
    : String(associate?.id || `associate_${index + 1}`)
);

export const phoneOverridesFromBody = (body = {}) => {
  const source = body?.phones;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  return Object.fromEntries(
    Object.entries(source).map(([key, phone]) => [String(key), String(phone || '').trim()])
  );
};

export const applyPhoneOverrides = (associates = [], phones = {}) => (
  (Array.isArray(associates) ? associates : []).map((associate, index) => {
    const key = associateConvocationKey(associate, index);
    if (!Object.prototype.hasOwnProperty.call(phones, key)) return associate;
    return { ...associate, phone: String(phones[key] || '').trim() };
  })
);

export const convocationRecipients = (associates = []) => (
  (Array.isArray(associates) ? associates : [])
    .map((associate, index) => {
      const name = String(associate?.name || associate?.legal_name || '').trim() || `Associé ${index + 1}`;
      const phone = String(associate?.phone || '').trim();
      return {
        key: associateConvocationKey(associate, index),
        name,
        phone,
        has_phone: Boolean(phone)
      };
    })
    .filter((recipient) => Boolean(recipient.name))
);
