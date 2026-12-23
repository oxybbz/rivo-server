'use strict';

/**
 * Minimal S3-compatible object storage client (AWS Signature V4,
 * path-style addressing), enough for Rivo media: PUT / GET (with
 * Range) / DELETE of single objects. No SDK dependency.
 *
 * Configured purely from the environment — never hard-code keys:
 *   S3_ENDPOINT          e.g. https://s3.sin.coritan.com:7337
 *   S3_REGION            e.g. sin
 *   S3_BUCKET            e.g. u1044-rivo-media
 *   S3_ACCESS_KEY_ID
 *   S3_SECRET_ACCESS_KEY
 * If endpoint/bucket/keys are missing, createS3Client returns null
 * and the server keeps storing media bytes in Postgres (BYTEA) as
 * before, so existing deployments are unaffected.
 */

const crypto = require('crypto');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/** RFC 3986 encode one path segment (S3 canonical URI rules). */
function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function createS3Client(env = process.env, fetchImpl = globalThis.fetch) {
  const endpointRaw = String(env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const region = String(env.S3_REGION || '').trim() || 'us-east-1';
  const bucket = String(env.S3_BUCKET || '').trim();
  const accessKeyId = String(env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(env.S3_SECRET_ACCESS_KEY || '');
  if (!endpointRaw || !bucket || !accessKeyId || !secretAccessKey) return null;
  if (typeof fetchImpl !== 'function') return null;

  let endpoint;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    return null;
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') return null;

  /**
   * One signed request. `body` is a Buffer for PUT, undefined else.
   * Returns the fetch Response; callers check status. Throws only on
   * network-level failure.
   */
  async function request(method, key, { body, contentType, range } = {}) {
    const payload = body || Buffer.alloc(0);
    const payloadHash = sha256Hex(payload);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    // Path-style: <endpoint>/<bucket>/<key>
    const canonicalUri = `/${encodeSegment(bucket)}/${String(key).split('/').map(encodeSegment).join('/')}`;
    const headers = {
      host: endpoint.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) headers['content-type'] = contentType;
    if (range) headers.range = range;
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${String(headers[name]).trim()}\n`)
      .join('');
    const signedHeaders = signedHeaderNames.join(';');
    const canonicalRequest = [
      method,
      canonicalUri,
      '', // no query string
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    let signingKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
    signingKey = hmac(signingKey, region);
    signingKey = hmac(signingKey, 's3');
    signingKey = hmac(signingKey, 'aws4_request');
    const signature = crypto
      .createHmac('sha256', signingKey)
      .update(stringToSign)
      .digest('hex');
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return fetchImpl(`${endpoint.origin}${canonicalUri}`, {
      method,
      headers,
      body: method === 'PUT' ? payload : undefined,
      redirect: 'manual',
    });
  }

  async function expectOk(response, action) {
    if (response.ok) return response;
    // Drain/cancel the body so the connection can be reused; never
    // surface upstream bodies (or anything secret) to callers/logs.
    try {
      if (response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel();
      }
    } catch { /* ignore */ }
    throw new Error(`S3 ${action} failed with status ${response.status}`);
  }

  return {
    bucket,
    region,
    endpoint: endpoint.origin,
    async putObject(key, buffer, contentType) {
      const response = await request('PUT', key, { body: buffer, contentType });
      await expectOk(response, 'PUT');
      try {
        if (response.body && typeof response.body.cancel === 'function') {
          await response.body.cancel();
        }
      } catch { /* ignore */ }
    },
    /** Returns the raw Response (200/206/404/416/...) for proxying. */
    async getObject(key, range) {
      return request('GET', key, { range: range || undefined });
    },
    async deleteObject(key) {
      const response = await request('DELETE', key);
      // S3 DELETE is idempotent; 404 (already gone) is fine too.
      if (response.status === 404) {
        try {
          if (response.body && typeof response.body.cancel === 'function') {
            await response.body.cancel();
          }
        } catch { /* ignore */ }
        return;
      }
      await expectOk(response, 'DELETE');
      try {
        if (response.body && typeof response.body.cancel === 'function') {
          await response.body.cancel();
        }
      } catch { /* ignore */ }
    },
  };
}

module.exports = { createS3Client };
