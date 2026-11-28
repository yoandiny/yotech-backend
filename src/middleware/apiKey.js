export const requireApiKey = (envName = 'YOPACK_API_KEY') => (req, res, next) => {
  const expected = process.env[envName];
  if (!expected) return next();

  const provided = req.headers['x-api-key'] || req.headers['x-yopack-key'];
  if (String(provided || '') !== String(expected)) {
    return res.status(401).json({ error: 'Clé API invalide.' });
  }
  return next();
};
