"use strict";
// Minimal S3 Signature V4 adapter using Node's built-in crypto and fetch.
// R2 uses the S3 service and the region 'auto'. No browser receives credentials.
const crypto = require("node:crypto");
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeKey = (key) => key.split("/").map(encode).join("/");
const queryString = (entries) => entries.map(([k, v]) => [encode(k), encode(v)])
  .sort(([ak, av], [bk, bv]) => ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0)
  .map(([k, v]) => `${k}=${v}`).join("&");
const signingParts = ({ secretAccessKey, region = "auto", now = new Date() }) => {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), "s3"), "aws4_request");
  return { timestamp, scope, sign: (canonical) => hmac(signingKey, `AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonical)}`).toString("hex") };
};
const canonicalHeaders = (headers) => Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const canonicalRequest = (method, uri, query, headers, payloadHash) => {
  const entries = canonicalHeaders(headers);
  const names = entries.map(([k]) => k).join(";");
  return { names, canonical: [method, uri, query, entries.map(([k, v]) => `${k}:${v}\n`).join(""), names, payloadHash].join("\n") };
};
const config = (env = process.env) => {
  const accountId = String(env.R2_ACCOUNT_ID || "").trim();
  const bucket = String(env.R2_BUCKET_NAME || "").trim();
  const accessKeyId = String(env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(env.R2_SECRET_ACCESS_KEY || "").trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !accessKeyId || !secretAccessKey) {
    throw Object.assign(new Error("R2 configuration is incomplete or invalid."), { status: 503 });
  }
  const expires = Number(env.R2_SIGNED_URL_EXPIRY || 300);
  if (!Number.isInteger(expires) || expires < 1 || expires > 900) throw new Error("R2_SIGNED_URL_EXPIRY must be 1-900 seconds.");
  return { host: `${accountId}.r2.cloudflarestorage.com`, bucket, accessKeyId, secretAccessKey, expires, region: "auto" };
};
const objectUri = (cfg, key) => `${cfg.bucketInHost ? "" : `/${encode(cfg.bucket)}`}${key ? `/${encodeKey(key)}` : ""}` || "/";
const presign = (cfg, key, { method = "GET", now = new Date(), expires = cfg.expires || 300 } = {}) => {
  const uri = objectUri(cfg, key);
  const parts = signingParts({ ...cfg, now });
  const query = queryString([
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${cfg.accessKeyId}/${parts.scope}`],
    ["X-Amz-Date", parts.timestamp], ["X-Amz-Expires", String(expires)], ["X-Amz-SignedHeaders", "host"],
  ]);
  const { canonical } = canonicalRequest(method, uri, query, { host: cfg.host }, "UNSIGNED-PAYLOAD");
  return `https://${cfg.host}${uri}?${query}&X-Amz-Signature=${parts.sign(canonical)}`;
};
const signedRequest = (cfg, method, key, { body, headers = {}, now = new Date() } = {}) => {
  const uri = objectUri(cfg, key);
  const parts = signingParts({ ...cfg, now });
  const payloadHash = sha256(body || "");
  const allHeaders = { ...headers, host: cfg.host, "x-amz-date": parts.timestamp, "x-amz-content-sha256": payloadHash };
  const { canonical, names } = canonicalRequest(method, uri, "", allHeaders, payloadHash);
  return { url: `https://${cfg.host}${uri}`, headers: { ...allHeaders, authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${parts.scope}, SignedHeaders=${names}, Signature=${parts.sign(canonical)}` } };
};
const request = async (method, key, { body, headers, timeout = 30000 } = {}) => {
  const cfg = config();
  const signed = signedRequest(cfg, method, key, { body, headers });
  let response;
  try {
    response = await fetch(signed.url, { method, headers: signed.headers, body, redirect: "error", signal: AbortSignal.timeout(timeout) });
  } catch {
    throw Object.assign(new Error("Object storage is temporarily unavailable."), { status: 503 });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const error = Object.assign(new Error(response.status === 404 ? "Document not found." : "Object storage request failed."), { status: response.status === 404 ? 404 : 503, storageStatus: response.status });
    throw error;
  }
  return response;
};
const putObject = async (key, body, mimeType, disposition) => {
  const response = await request("PUT", key, { body, headers: {
    "content-type": mimeType, "content-disposition": disposition,
    "cache-control": "private, no-store, max-age=0", "x-amz-meta-sha256": sha256(body),
  }});
  await response.body?.cancel();
};
const headObject = async (key) => (await request("HEAD", key)).headers;
const getObject = async (key) => request("GET", key);
const deleteObject = async (key) => { const response = await request("DELETE", key); await response.body?.cancel(); };
const health = async () => { await request("HEAD", "", { timeout: 5000 }); };
module.exports = { config, presign, signedRequest, putObject, headObject, getObject, deleteObject, health, sha256 };
