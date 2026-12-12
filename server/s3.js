/**
 * Minimal S3-compatible storage client (AWS Signature V4).
 *
 * Only what a resumable video pipeline needs: multipart create / presign part /
 * list parts / complete / abort, object HEAD, presigned GET and delete. No SDK,
 * so the container stays small and no credentials ever reach the browser.
 *
 * Enabled by setting S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY
 * (plus S3_REGION and optionally S3_ENDPOINT for R2/B2/Wasabi/MinIO).
 * Works with AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and Supabase.
 */

import crypto from 'node:crypto';
import { S3_CONFIG, isCloudStorageConfigured } from './config.js';

const SERVICE = 's3';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** RFC 3986 encoding, as required by SigV4. */
function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeKey(key) {
  return String(key)
    .split('/')
    .map((segment) => rfc3986(segment))
    .join('/');
}

function amzDates(date = new Date()) {
  const long = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { long, short: long.slice(0, 8) };
}

function signingKey(short) {
  const kDate = hmac(`AWS4${S3_CONFIG.secretAccessKey}`, short);
  const kRegion = hmac(kDate, S3_CONFIG.region);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, 'aws4_request');
}

/** Base URL + host for an object, honouring path-style endpoints (R2/MinIO). */
function locate(key) {
  const host = S3_CONFIG.endpoint
    ? S3_CONFIG.endpoint.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
    : `${S3_CONFIG.bucket}.s3.${S3_CONFIG.region}.amazonaws.com`;
  const protocol = S3_CONFIG.endpoint ? S3_CONFIG.endpoint.split('://')[0] || 'https' : 'https';
  const encoded = encodeKey(key);
  const path = S3_CONFIG.forcePathStyle || S3_CONFIG.endpoint
    ? `/${S3_CONFIG.bucket}/${encoded}`
    : `/${encoded}`;
  return { base: `${protocol}://${host}`, host, path, url: `${protocol}://${host}${path}` };
}

function canonicalQuery(params) {
  return Object.keys(params)
    .filter((name) => params[name] !== undefined && params[name] !== null)
    .sort()
    .map((name) => `${rfc3986(name)}=${rfc3986(params[name])}`)
    .join('&');
}

/**
 * Build a presigned URL. The browser uploads/downloads straight to the bucket,
 * so video bytes never pass through the application container.
 */
export function presign({ method = 'GET', key, query = {}, expiresIn = 3600 }) {
  const { host, path } = locate(key);
  const { long, short } = amzDates();
  const scope = `${short}/${S3_CONFIG.region}/${SERVICE}/aws4_request`;
  const params = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${S3_CONFIG.accessKeyId}/${scope}`,
    'X-Amz-Date': long,
    'X-Amz-Expires': String(Math.min(Math.max(expiresIn, 60), 604800)),
    'X-Amz-SignedHeaders': 'host'
  };
  const queryString = canonicalQuery(params);
  const canonicalRequest = [
    method,
    path,
    queryString,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', long, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(short), stringToSign).toString('hex');
  return `${locate(key).base}${path}?${queryString}&X-Amz-Signature=${signature}`;
}

/** Sign and perform a request with the credentials kept server-side. */
async function signedRequest({ method = 'GET', key, query = {}, body = '', headers = {} }) {
  const { base, host, path } = locate(key);
  const { long, short } = amzDates();
  const scope = `${short}/${S3_CONFIG.region}/${SERVICE}/aws4_request`;
  const payloadHash = sha256Hex(body);
  const queryString = canonicalQuery(query);
  const headerMap = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': long,
    ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]))
  };
  const signedHeaderNames = Object.keys(headerMap).sort();
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headerMap[name].trim()}\n`).join('');
  const canonicalRequest = [
    method,
    path,
    queryString,
    canonicalHeaders,
    signedHeaderNames.join(';'),
    payloadHash
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', long, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(short), stringToSign).toString('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${S3_CONFIG.accessKeyId}/${scope}, SignedHeaders=${signedHeaderNames.join(
    ';'
  )}, Signature=${signature}`;

  const url = `${base}${path}${queryString ? `?${queryString}` : ''}`;
  const response = await fetch(url, {
    method,
    headers: { ...headerMap, authorization },
    body: method === 'GET' || method === 'HEAD' ? undefined : body
  });
  const text = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(`Cloud storage rejected ${method} (${response.status}): ${text.slice(0, 300)}`), {
      status: response.status === 404 ? 404 : 502,
      provider: 's3'
    });
  }
  return { response, text };
}

function xmlValue(xml, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return match ? match[1].trim() : null;
}

function xmlBlocks(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi'))].map((match) => match[1]);
}

export function isConfigured() {
  return isCloudStorageConfigured();
}

/** Start a multipart upload and return its upload id. */
export async function createMultipartUpload(key, contentType = 'application/octet-stream') {
  const { text } = await signedRequest({
    method: 'POST',
    key,
    query: { uploads: '' },
    headers: { 'content-type': contentType }
  });
  const uploadId = xmlValue(text, 'UploadId');
  if (!uploadId) {
    throw Object.assign(new Error('Cloud storage did not return a multipart upload id.'), { status: 502, provider: 's3' });
  }
  return uploadId;
}

/** Presigned PUT for one part; the browser sends the bytes directly. */
export function presignPart(key, uploadId, partNumber, expiresIn = 21600) {
  return presign({
    method: 'PUT',
    key,
    query: { partNumber: String(partNumber), uploadId },
    expiresIn
  });
}

/** Which parts the bucket already holds, so an upload resumes without re-sending. */
export async function listParts(key, uploadId) {
  const { text } = await signedRequest({ method: 'GET', key, query: { uploadId } });
  return xmlBlocks(text, 'Part').map((block) => ({
    partNumber: Number(xmlValue(block, 'PartNumber')),
    etag: (xmlValue(block, 'ETag') || '').replace(/&quot;/g, '"'),
    size: Number(xmlValue(block, 'Size')) || 0
  }));
}

export async function completeMultipartUpload(key, uploadId, parts) {
  const body =
    '<CompleteMultipartUpload>' +
    parts
      .slice()
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>';
  const { text } = await signedRequest({
    method: 'POST',
    key,
    query: { uploadId },
    body,
    headers: { 'content-type': 'application/xml' }
  });
  if (/<Error>/i.test(text)) {
    throw Object.assign(new Error(`Cloud storage could not complete the upload: ${text.slice(0, 300)}`), {
      status: 502,
      provider: 's3'
    });
  }
  return text;
}

export async function abortMultipartUpload(key, uploadId) {
  await signedRequest({ method: 'DELETE', key, query: { uploadId } });
}

/** Size and ETag of a stored object, used to prove an upload really landed. */
export async function headObject(key) {
  const { response } = await signedRequest({ method: 'HEAD', key });
  return {
    size: Number(response.headers.get('content-length')) || 0,
    etag: (response.headers.get('etag') || '').replace(/"/g, ''),
    contentType: response.headers.get('content-type') || null
  };
}

export async function deleteObject(key) {
  await signedRequest({ method: 'DELETE', key });
}

/** Public/CDN URL when configured, otherwise a short-lived signed URL. */
export function objectUrl(key, expiresIn = 21600) {
  if (S3_CONFIG.publicBaseUrl) return `${S3_CONFIG.publicBaseUrl}/${encodeKey(key)}`;
  return presign({ method: 'GET', key, expiresIn });
}

export function objectKey(movieId, filename) {
  const safe = String(filename || 'video.mp4')
    .replace(/[^\w.\-]/g, '_')
    .slice(-120);
  return `videos/${movieId}/${crypto.randomBytes(4).toString('hex')}-${safe}`;
}

export { S3_CONFIG };
