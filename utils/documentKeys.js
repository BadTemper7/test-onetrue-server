"use strict";
const path = require("node:path");
const mimeExtensions = Object.freeze({
  "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
  "application/msword": ".doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
});
const validKey = (key) => typeof key === "string" && /^[a-z0-9][a-z0-9-]{0,79}\/[a-z0-9][a-z0-9.-]{0,254}$/.test(key) && !key.includes("..");
const urlForKey = (key) => `/documents/${key.split("/").map(encodeURIComponent).join("/")}`;
const keyFromReference = (value) => {
  if (typeof value !== "string") return null;
  let candidate = value.trim();
  // Accept historical absolute API URLs, not arbitrary external references.
  try {
    if (/^https?:\/\//i.test(candidate)) {
      const url = new URL(candidate);
      const hosts = new Set(["api.onetrue.ph", "localhost", "127.0.0.1"]);
      if (!hosts.has(url.hostname) || url.username || url.password || url.search || url.hash || !url.pathname.startsWith("/documents/")) return null;
      candidate = url.pathname;
    }
    candidate = decodeURIComponent(candidate.replace(/^\/documents\//, ""));
  } catch { return null; }
  return validKey(candidate) ? candidate : null;
};
const contentTypeForKey = (key) => {
  const ext = path.extname(key).toLowerCase();
  if (ext === ".jpeg") return "image/jpeg";
  return Object.keys(mimeExtensions).find((mime) => mimeExtensions[mime] === ext) || "application/octet-stream";
};
const dispositionForKey = (key, mime = contentTypeForKey(key)) => `${["application/pdf", "image/jpeg", "image/png", "image/webp"].includes(mime) ? "inline" : "attachment"}; filename="${key.split("/").pop()}"`;
module.exports = { validKey, keyFromReference, urlForKey, mimeExtensions, contentTypeForKey, dispositionForKey };
