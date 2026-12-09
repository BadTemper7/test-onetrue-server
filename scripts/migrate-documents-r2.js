"use strict";
// Dry-run by default. The source filesystem and MongoDB are never modified.
// Freeze writes on the old deployment before --apply, then --verify-db.
require("dotenv").config();
const fs = require("node:fs/promises");
const path = require("node:path");
const r2 = require("../config/r2.js");
const { DOCUMENTS_ROOT } = require("../utils/localFileStorage.js");
const { validKey, keyFromReference, contentTypeForKey, dispositionForKey } = require("../utils/documentKeys.js");
const apply = process.argv.includes("--apply");
const verifyDb = process.argv.includes("--verify-db");
const known = new Set(["--apply", "--verify-db"]);
if (process.argv.slice(2).some((arg) => !known.has(arg))) throw new Error("Usage: npm run migrate:documents -- [--apply] [--verify-db]");
async function* walk(dir) {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isSymbolicLink()) throw new Error("Refusing symbolic link in migration source.");
    if (item.isDirectory()) yield* walk(file);
    else if (item.isFile()) yield file;
  }
}
async function existing(key) {
  try { return await r2.headObject(key); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
async function verifyBytes(key, bytes) {
  const response = await r2.getObject(key);
  const actual = Buffer.from(await response.arrayBuffer());
  if (actual.length !== bytes.length || r2.sha256(actual) !== r2.sha256(bytes)) throw new Error("Remote file differs from local file; refusing overwrite.");
}
async function verifyReferences() {
  const mongoose = require("mongoose");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI required for verification.");
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  let checked = 0, missing = 0, external = 0;
  const keys = new Set();
  const add = (ref) => { if (!ref) return; const key = keyFromReference(ref); if (key) keys.add(key); else external++; };
  const docs = (list) => (list || []).forEach((doc) => add(doc.publicId || doc.secureUrl || doc.url));
  try {
    for (const name of ["User", "PendingClient", "PreAdvice", "Booking", "PaymentType"]) {
      const Model = require(`../models/${name}.js`).default;
      for await (const record of Model.find({}).select("documents paymentProofs paymentTransactions.proofs paymentTransactions.paymentTypeSnapshot.qrUrl paymentTypeSnapshot.qrUrl qrPublicId qrSecureUrl qrUrl").lean().cursor()) {
        docs(record.documents); docs(record.paymentProofs);
        for (const transaction of record.paymentTransactions || []) { docs(transaction.proofs); add(transaction.paymentTypeSnapshot?.qrUrl); }
        add(record.paymentTypeSnapshot?.qrUrl);
        add(record.qrPublicId || record.qrSecureUrl || record.qrUrl);
      }
    }
    for (const key of keys) { checked++; if (!await existing(key)) { missing++; console.error(`[verify] Missing object: ${key}`); } }
    console.log(`[verify] checked=${checked} missing=${missing} external_or_unrecognized=${external}`);
    if (missing) process.exitCode = 1;
    if (external) console.warn("Review external/unrecognized references separately before cutover.");
  } finally { await mongoose.disconnect(); }
}
async function main() {
  if (apply || verifyDb) { r2.config(); await r2.health(); }
  let scanned = 0, copied = 0, skipped = 0, failed = 0;
  // Verification-only is useful on the new host, where no local source exists.
  if (!verifyDb || apply) {
    console.log(`[migration] ${apply ? "APPLY" : "DRY RUN"}; source=${DOCUMENTS_ROOT}`);
    for await (const file of walk(DOCUMENTS_ROOT)) {
      const key = path.relative(DOCUMENTS_ROOT, file).split(path.sep).join("/");
      scanned++;
      if (!validKey(key)) { console.error(`[migration] Unsupported path: ${key}`); failed++; continue; }
      if (!apply) continue;
      try {
        const bytes = await fs.readFile(file);
        if (await existing(key)) { await verifyBytes(key, bytes); skipped++; continue; }
        const mime = contentTypeForKey(key);
        await r2.putObject(key, bytes, mime, dispositionForKey(key, mime));
        await verifyBytes(key, bytes); copied++;
      } catch (error) { failed++; console.error(`[migration] Failed: ${key}; ${error.name}; status=${error.status || "unknown"}`); }
    }
  }
  console.log(`[migration] scanned=${scanned} copied=${copied} already_verified=${skipped} failed=${failed}`);
  if (failed) process.exitCode = 1;
  if (verifyDb) await verifyReferences();
}
main().catch((error) => { console.error(`[migration] Stopped: ${error.name}; status=${error.status || "unknown"}. Check storage configuration and source directory.`); process.exitCode = 1; });
