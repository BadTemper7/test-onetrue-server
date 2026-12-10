"use strict";
const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { protect } = require("../middleware/authMiddleware.js");
const asyncHandler = require("../utils/asyncHandler.js").default;
const { storageDriver, DOCUMENTS_ROOT, resolveStoredFilePath } = require("../utils/localFileStorage.js");
const { validKey, contentTypeForKey, dispositionForKey } = require("../utils/documentKeys.js");
const { canAccessDocument } = require("../utils/documentAuthorization.js");
const r2 = require("../config/r2.js");
const models = Object.fromEntries(["User", "PendingClient", "Booking", "PreAdvice", "PaymentType"].map((name) => [name, require(`../models/${name}.js`).default]));
const router = express.Router();
const notFound = (res) => res.status(404).json({ success: false, message: "Document not found or access denied." });
const localSecret = () => crypto.createHmac("sha256", process.env.JWT_SECRET).update("onetrue-local-document-v1").digest();
const resolveLocalFile = async (key) => {
  try {
    const root = await fs.realpath(DOCUMENTS_ROOT);
    const file = await fs.realpath(resolveStoredFilePath(key));
    return file.startsWith(root + path.sep) && (await fs.stat(file)).isFile() ? file : null;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
};
router.use((_req, res, next) => {
  res.set({ "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow, noarchive", "X-Content-Type-Options": "nosniff" });
  next();
});
router.post("/access", protect, require("../services/yardAccess.js").yardAccess, asyncHandler(async (req, res) => {
  const key = req.body?.key;
  if (!validKey(key)) return res.status(400).json({ success: false, message: "Invalid document key." });
  if (!await canAccessDocument(req.user, key, models)) return notFound(res);
  if (storageDriver() === "r2") {
    const cfg = r2.config();
    try { await r2.headObject(key); } catch (error) { if (error.status === 404) return notFound(res); throw error; }
    return res.json({ success: true, url: r2.presign(cfg, key), expiresIn: cfg.expires });
  }
  if (!await resolveLocalFile(key)) return notFound(res);
  const ticket = jwt.sign({ key, purpose: "document-download" }, localSecret(), { algorithm: "HS256", expiresIn: 300 });
  return res.json({ success: true, url: `/api/documents/download?ticket=${encodeURIComponent(ticket)}`, expiresIn: 300 });
}));
// Development-only local downloads; short-lived capability is NOT a login JWT.
router.get("/download", asyncHandler(async (req, res) => {
  if (storageDriver() !== "local") return notFound(res);
  let claim;
  try { claim = jwt.verify(String(req.query.ticket || ""), localSecret(), { algorithms: ["HS256"] }); }
  catch { return notFound(res); }
  if (claim.purpose !== "document-download" || !validKey(claim.key)) return notFound(res);
  const file = await resolveLocalFile(claim.key);
  if (!file) return notFound(res);
  res.set({ "Content-Type": contentTypeForKey(claim.key), "Content-Disposition": dispositionForKey(claim.key), "Content-Security-Policy": "sandbox; default-src 'none'" });
  return res.sendFile(file, { cacheControl: false, dotfiles: "deny" });
}));
module.exports = router;
