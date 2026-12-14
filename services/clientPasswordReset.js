"use strict";
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const User = require("../models/User.js").default;
const mailer = require("../config/mailer.js");
const quota = require("../utils/registrationEmailLimit.js");
const history = require("../utils/registrationEmailHistory.js");
const { classifySmtpFailure } = history;
const log = (eventType, recipient, errorCode) => history.recordEmailEventSafely({eventType, flow:"password_reset", recipient, errorCode});
const statuses = ["active", "verified", "pending", "resubmitted", "rejected"];
const TTL = 10 * 60 * 1000;
const COOLDOWN = 60 * 1000;
const MAX_ATTEMPTS = 5;
const emailOf = raw => typeof raw === "string" && raw.length <= 254 ? raw.trim().toLowerCase() : "";
const validEmail = email => /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(email);
const codeHash = (email, code) => crypto.createHmac("sha256", process.env.JWT_SECRET).update(`otli-password-reset-v1:${email}:${code}`).digest("hex");
const accepted = res => res.json({ success: true, message: "If your email belongs to an eligible client account, a verification code will be sent. Check your inbox and spam folder. If no code arrives, wait a minute before requesting another." });
async function forgotPassword(req, res) {
  res.set("Cache-Control", "no-store");
  const email = emailOf(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ success: false, message: "Enter a valid registered email address." });
  // Check global configuration/quota for everyone, before checking account
  // existence. Never expose an account-specific delivery result publicly.
  try { mailer.getTransporter(); if (!process.env.JWT_SECRET) throw new Error("Missing reset secret"); }
  catch { return res.status(503).json({success:false,message:"Password recovery email is temporarily unavailable. Please contact support."}); }
  const availability = await quota.getRegistrationEmailStatus();
  if (!availability.allowed) {
    log("rate_limited");
    res.set("Retry-After", String(availability.retryAfterSeconds || 60));
    return res.status(429).json({success:false,message:"Email sending is temporarily limited. Please try again later."});
  }
  const now = new Date();
  const account = { email, userType: "client", status: { $in: statuses } };
  const eligible = { ...account, $or: [{ passwordResetLastSentAt: null }, { passwordResetLastSentAt: { $lte: new Date(+now - COOLDOWN) } }] };
  if (!await User.exists(eligible)) return accepted(res);
  let slot;
  try { slot = await quota.reserveRegistrationEmailSlot(); }
  catch (err) {
    // Do not disclose account existence through account-specific quota errors.
    if (err.code === "REGISTRATION_EMAIL_LIMIT") { log("rate_limited"); return accepted(res); }
    throw err;
  }
  const code = String(crypto.randomInt(0, 100000000)).padStart(8, "0");
  const hash = codeHash(email, code);
  let sent = false;
  try {
    const result = await User.updateOne(eligible, { $set: { passwordResetOtpHash: hash, passwordResetExpiresAt: new Date(+now + TTL), passwordResetAttempts: 0, passwordResetLastSentAt: now } });
    if (!result.matchedCount) return accepted(res);
    await quota.startRegistrationEmailSend({ token: slot });
    sent = true;
    log("reserved", email);
    try {
      await mailer.sendPasswordResetOtpEmail({ to: email, code });
      await quota.finishRegistrationEmailSend({ token: slot, outcome: "smtp_accepted" }).catch(() => undefined);
      log("smtp_accepted", email);
    } catch (err) {
      // An ambiguous send may still deliver; retain its single-use code and quota.
      const outcome = classifySmtpFailure(err);
      await quota.finishRegistrationEmailSend({ token: slot, outcome }).catch(() => undefined);
      log(outcome, email, err?.code);
      if (outcome === "smtp_rejected") await User.updateOne({...account,passwordResetOtpHash:hash},{$set:{passwordResetOtpHash:"",passwordResetExpiresAt:null}});
      console.warn("[password-reset] SMTP delivery not confirmed");
    }
    return accepted(res);
  } finally {
    if (!sent) {
      // A code generated before an aborted SMTP attempt is unusable.
      await User.updateOne({...account,passwordResetOtpHash:hash},{$set:{passwordResetOtpHash:"",passwordResetExpiresAt:null,passwordResetLastSentAt:null}}).catch(()=>undefined);
      await quota.releaseUnstartedRegistrationEmailSlot({ token: slot }).catch(() => undefined);
    }
  }
}
async function resetPassword(req, res) {
  res.set("Cache-Control", "no-store");
  const email = emailOf(req.body?.email);
  const code = req.body?.code;
  const password = req.body?.password;
  if (!validEmail(email) || typeof code !== "string" || !/^\d{8}$/.test(code)) return res.status(400).json({ success: false, message: "Enter your registered email and the 8-digit verification code." });
  if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password, "utf8") > 72 || password !== req.body?.confirmPassword) return res.status(400).json({ success: false, message: "Passwords must match, contain at least 8 characters and not exceed 72 UTF-8 bytes." });
  const fail = () => res.status(400).json({ success: false, message: "The verification code is invalid, expired, or has too many attempts. Request a new code." });
  const hash = codeHash(email, code);
  const live = { email, userType: "client", status: { $in: statuses }, passwordResetExpiresAt: { $gt: new Date() }, passwordResetAttempts: { $lt: MAX_ATTEMPTS }, passwordResetOtpHash: { $nin: [null, ""] } };
  // Only incorrect guesses increment the counter. Match-and-consume is atomic.
  const account = await User.findOne({ ...live, passwordResetOtpHash: hash }).select("_id").lean();
  if (!account) {
    await User.updateOne({ ...live, passwordResetOtpHash: { $nin: [null, "", hash] } }, { $inc: { passwordResetAttempts: 1 } });
    return fail();
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const result = await User.updateOne({ ...live, _id: account._id, passwordResetExpiresAt: { $gt: new Date() }, passwordResetOtpHash: hash }, { $set: { password: passwordHash, passwordResetOtpHash: "", passwordResetExpiresAt: null, passwordResetAttempts: 0 }, $inc: { tokenVersion: 1 } });
  if (!result.matchedCount) return fail();
  require("../socket/socket.js").getIO()?.in(`user:${account._id}`).disconnectSockets(true);
  return res.json({ success: true, message: "Password reset successful. Sign in using your new password." });
}
module.exports = { forgotPassword, resetPassword };
