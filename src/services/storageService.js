import dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

dotenv.config();

export class StorageError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'StorageError';
    this.status = status;
  }
}

const MAX_SIZE = 10 * 1024 * 1024;
const ALLOWED_MIME = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

let cachedClient = null;
let cachedSignature = '';

const readConfig = () => ({
  region: process.env.AWS_REGION || '',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
  bucket: process.env.AWS_S3_BUCKET || '',
  endpoint: process.env.AWS_S3_ENDPOINT || '',
  forcePathStyle: String(process.env.AWS_S3_FORCE_PATH_STYLE || 'false') === 'true'
});

const isConfigured = () => {
  const config = readConfig();
  return Boolean(config.region && config.accessKeyId && config.secretAccessKey && config.bucket);
};

const getClient = () => {
  if (!isConfigured()) return null;
  const config = readConfig();
  const signature = JSON.stringify(config);
  if (!cachedClient || signature !== cachedSignature) {
    cachedClient = new S3Client({
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
      },
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.forcePathStyle ? { forcePathStyle: true } : {})
    });
    cachedSignature = signature;
  }
  return cachedClient;
};

const assertConfigured = () => {
  if (!isConfigured()) {
    throw new StorageError('Le stockage S3 n’est pas configuré sur le serveur.', 503);
  }
};

const sanitizeFileName = (name) => String(name || 'justificatif')
  .replace(/[\r\n"]/g, '')
  .replace(/[\\/]/g, '_')
  .slice(0, 180);

export const validateReceiptFile = (file) => {
  if (!file) throw new StorageError('Aucun fichier reçu.');
  if (!ALLOWED_MIME[file.mimetype]) {
    throw new StorageError('Format non autorisé. Utilisez PDF, JPEG, PNG ou WEBP.');
  }
  if (!file.size || file.size > MAX_SIZE) {
    throw new StorageError('Fichier trop volumineux (maximum 10 Mo).');
  }
};

export const storageService = {
  isConfigured,

  async uploadReceipt(file) {
    validateReceiptFile(file);
    assertConfigured();

    const config = readConfig();
    const now = new Date();
    const extension = ALLOWED_MIME[file.mimetype];
    const key = `expenses/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${randomUUID()}.${extension}`;
    const name = sanitizeFileName(file.originalname);

    await getClient().send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      ContentDisposition: `inline; filename="${name}"`
    }));

    return {
      key,
      name,
      mime: file.mimetype,
      size: file.size
    };
  },

  async getReceiptUrl(key) {
    if (!key) throw new StorageError('Aucun justificatif associé.', 404);
    assertConfigured();
    const config = readConfig();
    return getSignedUrl(
      getClient(),
      new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      { expiresIn: 3600 }
    );
  },

  async deleteReceipt(key) {
    if (!key || !isConfigured()) return;
    const config = readConfig();
    await getClient().send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
  }
};
