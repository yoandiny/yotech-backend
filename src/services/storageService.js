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
let resolvedRegion = '';

// S3 est mondial mais les requêtes doivent viser la région du bucket.
// us-east-1 est la région par défaut ; une région erronée provoque un
// PermanentRedirect (HTTP 301) avec l'endpoint correct dans l'en-tête.
const readConfig = () => ({
  region: process.env.AWS_REGION || 'us-east-1',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
  bucket: process.env.AWS_S3_BUCKET || '',
  endpoint: process.env.AWS_S3_ENDPOINT || '',
  forcePathStyle: String(process.env.AWS_S3_FORCE_PATH_STYLE || 'false') === 'true'
});

const isConfigured = () => {
  const config = readConfig();
  return Boolean(config.accessKeyId && config.secretAccessKey && config.bucket);
};

const currentRegion = (config) => resolvedRegion || config.region;

const getClient = () => {
  if (!isConfigured()) return null;
  const config = readConfig();
  const region = currentRegion(config);
  const signature = JSON.stringify({ ...config, region });
  if (!cachedClient || signature !== cachedSignature) {
    cachedClient = new S3Client({
      region,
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

const regionFromRedirect = (error) => {
  if (!error) return null;
  if (error.name !== 'PermanentRedirect' && error.$metadata?.httpStatusCode !== 301) return null;
  const headers = error.$response?.headers || {};
  const header = headers['x-amz-bucket-region'] || headers['X-Amz-Bucket-Region'];
  if (header) return header;
  const endpoint = String(error.Endpoint || '');
  if (endpoint === 's3.amazonaws.com') return 'us-east-1';
  const match = endpoint.match(/^s3[.-]([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/);
  return match?.[1] || null;
};

const send = async (command) => {
  const config = readConfig();
  try {
    return await getClient().send(command);
  } catch (error) {
    const region = regionFromRedirect(error);
    if (!region || region === currentRegion(config)) throw error;
    resolvedRegion = region;
    cachedClient = null;
    console.warn(`[storage] Région S3 corrigée (${config.region} → ${region}) après une redirection.`);
    return getClient().send(command);
  }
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

    await send(new PutObjectCommand({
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
    await send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
  }
};
