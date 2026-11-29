import multer from 'multer';

const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp'
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 1
  },
  fileFilter: (_req, file, callback) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return callback(new Error('Format non autorisé. Utilisez PDF, JPEG, PNG ou WEBP.'));
    }
    return callback(null, true);
  }
});

export const uploadReceiptMiddleware = (req, res, next) => {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Fichier trop volumineux (maximum 10 Mo).' });
    }
    return res.status(400).json({ error: error.message || 'Fichier invalide.' });
  });
};
