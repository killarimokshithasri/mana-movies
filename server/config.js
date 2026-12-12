/**
 * Upload/storage limits and provider configuration.
 *
 * The 30 GB ceiling is a single constant used by the TUS endpoint, the admin
 * API, the dashboard and the client uploader, so no layer imposes a smaller
 * limit than another.
 */

const GB = 1024 ** 3;

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Largest single video the admin may upload (30 GB by default). */
export const MAX_VIDEO_BYTES = num(process.env.MAX_VIDEO_BYTES, 30 * GB);

/** Bytes per chunk. Big enough to saturate a fast link, small enough to retry cheaply. */
export const MAX_CHUNK_BYTES = Math.min(num(process.env.MAX_CHUNK_BYTES, 32 * 1024 * 1024), 128 * 1024 * 1024);

/** How many chunks the client may send at once. */
export const PARALLEL_CHUNKS = Math.min(Math.max(num(process.env.UPLOAD_PARALLEL_CHUNKS, 4), 1), 8);

/** Files bigger than this are verified by per-chunk checksums + full coverage
 * instead of one whole-file hash, so completing a 30 GB upload stays fast. */
export const WHOLE_FILE_HASH_LIMIT = num(process.env.WHOLE_FILE_HASH_LIMIT, 2 * GB);

/** Part size used for S3 multipart uploads (S3 requires >= 5 MB). */
export const S3_PART_BYTES = Math.max(8 * 1024 * 1024, MAX_CHUNK_BYTES);

export const VIDEO_FORMATS = [
  { label: 'MP4', mime: 'video/mp4', ext: '.mp4' },
  { label: 'MKV', mime: 'video/x-matroska', ext: '.mkv' },
  { label: 'MOV', mime: 'video/quicktime', ext: '.mov' },
  { label: 'AVI', mime: 'video/x-msvideo', ext: '.avi' },
  { label: 'WebM', mime: 'video/webm', ext: '.webm' }
];

/** Value for the file picker's accept attribute. */
export const VIDEO_ACCEPT = VIDEO_FORMATS.map((format) => format.mime).join(',');

export const S3_CONFIG = {
  bucket: process.env.S3_BUCKET || '',
  region: process.env.S3_REGION || 'us-east-1',
  endpoint: (process.env.S3_ENDPOINT || '').replace(/\/+$/, ''),
  accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
  publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  forcePathStyle:
    String(process.env.S3_FORCE_PATH_STYLE || '').toLowerCase() === 'true' ||
    Boolean(process.env.S3_ENDPOINT)
};

/** True when a bucket and credentials are present, i.e. cloud storage is usable. */
export function isCloudStorageConfigured() {
  const { bucket, accessKeyId, secretAccessKey } = S3_CONFIG;
  return Boolean(bucket && accessKeyId && secretAccessKey);
}

export function storageProvider() {
  return isCloudStorageConfigured() ? 's3' : 'local';
}

/**
 * What the dashboard shows: real limits plus whether cloud storage is active.
 * Secrets are never included, only the bucket name and region.
 */
export function storageInfo() {
  return {
    provider: storageProvider(),
    cloudConfigured: isCloudStorageConfigured(),
    maxVideoBytes: MAX_VIDEO_BYTES,
    chunkBytes: MAX_CHUNK_BYTES,
    parallelChunks: PARALLEL_CHUNKS,
    formats: VIDEO_FORMATS.map((format) => format.label),
    accept: VIDEO_ACCEPT,
    bucket: isCloudStorageConfigured() ? S3_CONFIG.bucket : null,
    region: isCloudStorageConfigured() ? S3_CONFIG.region : null,
    endpoint: isCloudStorageConfigured() ? S3_CONFIG.endpoint || null : null,
    publicBaseUrl: isCloudStorageConfigured() ? S3_CONFIG.publicBaseUrl || null : null,
    hashLimitBytes: WHOLE_FILE_HASH_LIMIT
  };
}
