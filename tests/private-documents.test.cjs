"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const r2 = require("../config/r2.js");
const keys = require("../utils/documentKeys.js");
const { canAccessDocument } = require("../utils/documentAuthorization.js");
const key = "client-a/registration-id-123.pdf";
const example = { host: "examplebucket.s3.amazonaws.com", bucket: "examplebucket", bucketInHost: true, accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1" };
const now = new Date("2013-05-24T00:00:00Z");
test("S3 presigner matches AWS official example signature", () => {
  const url = new URL(r2.presign(example, "test.txt", { now, expires: 86400 }));
  assert.equal(url.searchParams.get("X-Amz-Signature"), "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  assert.equal(url.pathname, "/test.txt");
});
test("R2 path-style URL includes only short-lived signature, not secret", () => {
  const cfg = r2.config({ R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET_NAME: "onetrue-documents", R2_ACCESS_KEY_ID: "example", R2_SECRET_ACCESS_KEY: "private-example-secret" });
  const url = new URL(r2.presign(cfg, key, { now }));
  assert.equal(url.pathname, `/onetrue-documents/${key}`);
  assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
  assert.match(url.searchParams.get("X-Amz-Credential"), /\/auto\/s3\/aws4_request$/);
  assert.ok(!url.href.includes(cfg.secretAccessKey));
});
test("key validation rejects traversal, foreign hosts and injection", () => {
  assert.equal(keys.keyFromReference(`/documents/${key}`), key);
  assert.equal(keys.keyFromReference(`https://api.onetrue.ph/documents/${key}`), key);
  for (const ref of ["../private", "client-a/../file", "/documents/client-a/%2e%2e", "https://evil.example/documents/" + key, "client-a/file.pdf?x=1", "client-a/file\\name", "client-a/a/b", { $ne: null }]) assert.equal(keys.keyFromReference(ref), null);
});
const fakeModels = (overrides = {}) => Object.fromEntries(["User", "PendingClient", "Booking", "PreAdvice", "PaymentType"].map((name) => [name, { exists: overrides[name] || (async () => false) }]));
const client = { _id: "client-a", userType: "client", status: "verified" };
test("client registration lookup is scoped to exact owning account", async () => {
  const models = fakeModels({ User: async (query) => query._id === "client-a" && query["documents.publicId"] === key });
  assert.equal(await canAccessDocument(client, key, models), true);
  assert.equal(await canAccessDocument({ ...client, _id: "client-b" }, key, models), false);
});
test("pending clients can access own profile documents but not operational attachments", async () => {
  const models = fakeModels({ Booking: async () => true });
  assert.equal(await canAccessDocument({ ...client, status: "pending" }, key, models), false);
  assert.equal(await canAccessDocument(client, key, models), true);
});
test("staff require appropriate module view permissions", async () => {
  const models = fakeModels({ User: async () => true });
  const staff = { userType: "admin", role: "staff", permissions: { operations: { view: true } } };
  assert.equal(await canAccessDocument(staff, key, models), false);
  assert.equal(await canAccessDocument({ ...staff, permissions: { accounts: { view: true } } }, key, models), true);
});
test("payment QR only authorizes system QR key and active payment type for clients", async () => {
  const models = fakeModels({ PaymentType: async (query) => query.status === "active" });
  assert.equal(await canAccessDocument(client, key, models), false);
  assert.equal(await canAccessDocument(client, "system/payment-type-qr-123.png", models), true);
});
test("local storage lifecycle and production fail-closed mode", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "onetrue-documents-"));
  const original = { NODE_ENV: process.env.NODE_ENV, DOCUMENT_STORAGE: process.env.DOCUMENT_STORAGE, DOCUMENTS_DIR: process.env.DOCUMENTS_DIR };
  try {
    process.env.NODE_ENV = "development"; process.env.DOCUMENT_STORAGE = "local"; process.env.DOCUMENTS_DIR = root;
    const storage = require("../utils/localFileStorage.js");
    const result = await storage.saveUploadedFile({ file: { buffer: Buffer.from("example"), originalname: "bad.html", mimetype: "application/pdf" }, clientId: "client-a" });
    assert.match(result.publicId, /\.pdf$/); assert.equal(result.resourceType, "local");
    assert.equal(await fs.readFile(storage.resolveStoredFilePath(result.publicId), "utf8"), "example");
    assert.equal(await storage.deleteLocalFile(result.url), true);
    assert.equal(await storage.deleteLocalFile(result.url), false);
    process.env.NODE_ENV = "production";
    assert.throws(() => storage.storageDriver(), /Production document storage must be R2/);
  } finally {
    for (const [name, value] of Object.entries(original)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await fs.rm(root, { recursive: true, force: true });
  }
});
test("mocked R2 PUT, HEAD, GET and DELETE use signed HTTPS requests", async () => {
  const original = global.fetch;
  const env = { R2_ACCOUNT_ID: "a".repeat(32), R2_BUCKET_NAME: "onetrue-documents", R2_ACCESS_KEY_ID: "example", R2_SECRET_ACCESS_KEY: "example-secret" };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  const calls = [];
  global.fetch = async (url, options) => { calls.push({ url, ...options }); return new Response(options.method === "GET" ? "example" : null, { status: 200, headers: { "content-length": "7" } }); };
  try {
    await r2.putObject(key, Buffer.from("example"), "application/pdf", "inline");
    assert.equal((await r2.headObject(key)).get("content-length"), "7");
    assert.equal(await (await r2.getObject(key)).text(), "example");
    await r2.deleteObject(key); await r2.health();
    assert.deepEqual(calls.map((c) => c.method), ["PUT", "HEAD", "GET", "DELETE", "HEAD"]);
    for (const call of calls) { assert.match(call.headers.authorization, /^AWS4-HMAC-SHA256 Credential=example\//); assert.match(call.url, /^https:\/\/a{32}\.r2\.cloudflarestorage\.com\/onetrue-documents/); }
  } finally { global.fetch = original; for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
});
