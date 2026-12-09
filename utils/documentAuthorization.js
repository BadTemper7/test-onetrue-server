"use strict";
const { normalizePermissions, resolvePermissionModule } = require("./permissions.js");
const { validKey, urlForKey } = require("./documentKeys.js");
const hasView = (user, modules) => user.userType === "admin" && (["super_admin", "admin"].includes(user.role) || modules.some((name) => normalizePermissions(user.permissions || {})[resolvePermissionModule(name)]?.view));
// Authorize against persisted records, never against a caller-supplied owner or folder alone.
const canAccessDocument = async (user, key, models) => {
  if (!user || !validKey(key)) return false;
  const { User, PendingClient, Booking, PreAdvice, PaymentType } = models;
  const client = user.userType === "client";
  const admin = user.userType === "admin";
  if (!client && !admin) return false;
  const id = user._id;
  if (client || hasView(user, ["clientVerification"])) {
    if (await User.exists({ ...(client ? { _id: id } : {}), "documents.publicId": key })) return true;
    if (admin && await PendingClient.exists({ "documents.publicId": key })) return true;
  }
  const verified = client && ["active", "verified"].includes(user.status);
  if (verified || hasView(user, ["preAdvice", "inventory", "billing"])) {
    const owner = client ? { client: id } : {};
    if (await Booking.exists({ ...owner, $or: [
      { "documents.publicId": key }, { "paymentProofs.publicId": key }, { "paymentTransactions.proofs.publicId": key },
    ] })) return true;
    if (await PreAdvice.exists({ ...owner, "documents.publicId": key })) return true;
  }
  // Payment QR is available to clients allowed to list active payment types.
  // Restrict to system-generated QR keys, preventing an arbitrary URL from
  // being used to authorize access to a different document category.
  if (key.startsWith("system/payment-type-")) {
    if (client || hasView(user, ["paymentTypes"])) {
      if (await PaymentType.exists({ qrPublicId: key, ...(client ? { status: "active" } : {}) })) return true;
    }
    if (verified || hasView(user, ["billing", "operations", "inventory"])) {
      const urls = [urlForKey(key), `https://api.onetrue.ph${urlForKey(key)}`];
      if (await Booking.exists({ ...(client ? { client: id } : {}), $or: [
        { "paymentTypeSnapshot.qrUrl": { $in: urls } }, { "paymentTransactions.paymentTypeSnapshot.qrUrl": { $in: urls } },
      ] })) return true;
    }
  }
  return false;
};
module.exports = { canAccessDocument, hasView };
