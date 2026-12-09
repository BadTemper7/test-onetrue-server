"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const r2 = require("../config/r2.js");
const { validKey, keyFromReference, urlForKey, mimeExtensions, dispositionForKey, contentTypeForKey } = require("./documentKeys.js");
const storageDriver = () => {
  const mode = process.env.DOCUMENT_STORAGE || (process.env.NODE_ENV === "production" ? "r2" : "local");
  if (!["local", "r2"].includes(mode) || (process.env.NODE_ENV === "production" && mode !== "r2")) throw new Error("Production document storage must be R2.");
  return mode;
};

// Always resolve the default documents directory from the server project root.
// process.cwd() is unreliable in PM2, Hostinger, Passenger, systemd, and panel-based deployments.
const SERVER_ROOT = path.resolve(__dirname, "..");
const configuredDocumentsDir = String(process.env.DOCUMENTS_DIR || "").trim();

const DOCUMENTS_ROOT = configuredDocumentsDir
  ? path.isAbsolute(configuredDocumentsDir)
    ? path.normalize(configuredDocumentsDir)
    : path.resolve(SERVER_ROOT, configuredDocumentsDir)
  : path.join(SERVER_ROOT, "documents");

const sanitizeSegment = (value, fallback = "client") => {
  const cleaned = String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  return cleaned || fallback;
};

const sanitizeExtension = (_name, mimeType) => {
  const ext = mimeExtensions[mimeType];
  if (!ext) throw Object.assign(new Error("Unsupported document type."), { status: 400 });
  return ext;
};

const ensureDocumentsRoot = async () => {
  await fs.promises.mkdir(DOCUMENTS_ROOT, { recursive: true });
  await fs.promises.access(DOCUMENTS_ROOT, fs.constants.R_OK | fs.constants.W_OK);

  const stats = await fs.promises.stat(DOCUMENTS_ROOT);
  if (!stats.isDirectory()) {
    throw new Error(`Configured documents path is not a directory: ${DOCUMENTS_ROOT}`);
  }

  return DOCUMENTS_ROOT;
};

const initializeStorage = async () => storageDriver() === "r2" ? r2.health() : ensureDocumentsRoot();
const getDocumentsStorageStatus = async () => {
  try {
    await initializeStorage();
    return { ready: true, driver: storageDriver() };
  } catch {
    return { ready: false, driver: process.env.NODE_ENV === "production" ? "r2" : (process.env.DOCUMENT_STORAGE || "local") };
  }
};

const getClientFolderName = (client) => {
  if (client && typeof client === "object") {
    const uniqueId = client._id || client.id || client.clientId;
    if (uniqueId) {
      return sanitizeSegment(String(uniqueId), "client");
    }
  }

  if (typeof client === "string" || typeof client === "number") {
    return sanitizeSegment(String(client), "client");
  }

  return "client";
};

const saveUploadedFile = async ({
  file,
  clientId,
  clientName,
  category = "document",
  prefix = "file",
}) => {
  if (!file?.buffer || !Buffer.isBuffer(file.buffer)) {
    throw new Error("Uploaded file buffer is missing.");
  }

  const driver = storageDriver();
  const clientFolder = getClientFolderName(clientId || clientName);
  const extension = sanitizeExtension(file.originalname, file.mimetype);
  const originalBase = sanitizeSegment(
    path.basename(
      String(file.originalname || "file"),
      path.extname(String(file.originalname || "")),
    ),
    "file",
  ).slice(0, 50);
  const safeCategory = sanitizeSegment(category, "document").slice(0, 65);
  const safePrefix = sanitizeSegment(prefix, "file").slice(0, 50);
  const uniqueId = `${Date.now()}-${crypto.randomBytes(12).toString("hex")}`;
  const storedFileName = `${safeCategory}-${safePrefix}-${uniqueId}-${originalBase}${extension}`;
  const publicId = `${clientFolder}/${storedFileName}`;
  if (!validKey(publicId)) throw new Error("Invalid generated object key.");
  const url = urlForKey(publicId);
  let absolutePath;
  if (driver === "r2") {
    await r2.putObject(publicId, file.buffer, file.mimetype, dispositionForKey(publicId, file.mimetype));
  } else {
    await ensureDocumentsRoot();
    const destinationFolder = path.join(DOCUMENTS_ROOT, clientFolder);
    await fs.promises.mkdir(destinationFolder, { recursive: true });
    absolutePath = path.join(destinationFolder, storedFileName);
    await fs.promises.writeFile(absolutePath, file.buffer, { flag: "wx", mode: 0o600 });
    const written = await fs.promises.stat(absolutePath);
    if (!written.isFile() || written.size !== file.buffer.length) {
      await fs.promises.unlink(absolutePath).catch(() => undefined);
      throw new Error("The uploaded document could not be verified after saving.");
    }
  }
  return { url, secureUrl: url, publicId, resourceType: driver, absolutePath, storedFileName, sizeBytes: file.buffer.length };
};

const resolveStoredFilePath = (reference) => {
  const key = keyFromReference(reference);
  return key ? path.join(DOCUMENTS_ROOT, key) : null;
};
const deleteLocalFile = async (reference) => {
  const key = keyFromReference(reference);
  if (!key) return false;
  if (storageDriver() === "r2") { await r2.deleteObject(key); return true; }
  try { await fs.promises.unlink(resolveStoredFilePath(key)); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
};

module.exports = {
  SERVER_ROOT,
  storageDriver,
  initializeStorage,
  DOCUMENTS_ROOT,
  sanitizeSegment,
  ensureDocumentsRoot,
  getDocumentsStorageStatus,
  getClientFolderName,
  saveUploadedFile,
  resolveStoredFilePath,
  deleteLocalFile,
};
