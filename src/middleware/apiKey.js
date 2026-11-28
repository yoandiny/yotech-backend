import { FinanceModel } from '../models/financeModel.js';

export const requireApiKey = (envName = 'YOPACK_API_KEY') => async (req, res, next) => {
  let stored = { key: null, required: false };
  try {
    stored = await FinanceModel.getYopackApiKey();
  } catch {
    stored = { key: null, required: false };
  }

  const expected = stored.key || process.env[envName];
  if (!expected) {
    if (stored.required) {
      return res.status(401).json({ error: 'Aucune clé API active.' });
    }
    return next();
  }

  const provided = req.headers['x-api-key'] || req.headers['x-yopack-key'];
  if (String(provided || '') !== String(expected)) {
    return res.status(401).json({ error: 'Clé API invalide.' });
  }
  return next();
};
