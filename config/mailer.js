"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendRegistrationOtpEmail = exports.verifyMailer = exports.getTransporter = void 0;
const nodemailer_1 = __importDefault(require("nodemailer"));
let transporter;
let verifiedOnce = false;
const parseBool = (value, defaultValue = false) => {
    if (value === undefined || value === null || value === "")
        return defaultValue;
    return ["1", "true", "yes", "on"].includes(String(value).toLowerCase().trim());
};
const getMailFrom = () => {
    return process.env.MAIL_FROM || process.env.SMTP_USER;
};
const getTransporter = () => {
    if (transporter)
        return transporter;
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
        throw new Error("SMTP credentials are missing in .env");
    }
    const port = Number(process.env.SMTP_PORT || 465);
    const secure = parseBool(process.env.SMTP_SECURE, port === 465);
    transporter = nodemailer_1.default.createTransport({
        host: process.env.SMTP_HOST,
        port,
        secure,
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
        },
        requireTLS: parseBool(process.env.SMTP_REQUIRE_TLS, !secure),
        tls: {
            servername: process.env.SMTP_HOST,
            rejectUnauthorized: parseBool(process.env.SMTP_TLS_REJECT_UNAUTHORIZED, true),
        },
        // Fail with a clear HTTP error instead of waiting up to 60 seconds
        // for an unreachable SMTP server. These are network inactivity
        // timeouts, not a guarantee of a maximum overall request duration.
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 12000,
    });
    return transporter;
};
exports.getTransporter = getTransporter;
const verifyMailer = async () => {
    const mailer = (0, exports.getTransporter)();
    await mailer.verify();
    verifiedOnce = true;
    return true;
};
exports.verifyMailer = verifyMailer;
// Registration verification and client password recovery share the same SMTP quota.
// The controller reserves a shared MongoDB sending slot before creating a new OTP.
const sendRegistrationOtpEmail = async ({ to, html, text }) => {
    const recipient = String(to || "").trim().toLowerCase();
    if (!/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(recipient) || !html) {
        throw new Error("A valid recipient and registration OTP template are required.");
    }
    const mailer = (0, exports.getTransporter)();
    // Preserve the existing development-only SMTP connection check.
    if (!verifiedOnce && process.env.NODE_ENV === "development") {
        await (0, exports.verifyMailer)();
    }
    const info = await mailer.sendMail({
        from: getMailFrom(),
        to: recipient,
        subject: "OTLI Client Registration OTP",
        html,
        text,
        replyTo: process.env.MAIL_REPLY_TO || process.env.SMTP_USER,
        envelope: { from: process.env.SMTP_USER, to: recipient },
    });
    const accepted = Array.isArray(info.accepted) ? info.accepted : [];
    if (!accepted.some((address) => String(address).toLowerCase() === recipient)) {
        throw Object.assign(new Error("Registration OTP was not accepted by the SMTP provider."), { code: "SMTP_REJECTED" });
    }
    // Avoid logging client addresses, OTPs, SMTP responses, or message identifiers.
    console.info("[mail] registration OTP accepted by SMTP");
    return { acceptedByProvider: true };
};
exports.sendRegistrationOtpEmail = sendRegistrationOtpEmail;

// Fixed-purpose message; only the recovery controller may call this after reserving quota.
exports.sendPasswordResetOtpEmail = async ({ to, code }) => {
    const recipient = String(to || "").trim().toLowerCase();
    if (!/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(recipient) || !/^\d{8}$/.test(code)) throw new Error("Invalid password reset message.");
    const info = await getTransporter().sendMail({
        from: getMailFrom(), to: recipient, subject: "OTLI Client Password Reset",
        text: `Your OneTrue password reset verification code is ${code}. It expires in 10 minutes. Do not share this code. If you did not request a reset, ignore this email.`,
        replyTo: process.env.MAIL_REPLY_TO || process.env.SMTP_USER,
        envelope: { from: process.env.SMTP_USER, to: recipient },
    });
    if (!(info.accepted || []).some(address => String(address).toLowerCase() === recipient)) throw Object.assign(new Error("Password reset email was not accepted."), { code: "SMTP_REJECTED" });
};
