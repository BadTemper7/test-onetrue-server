"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.emitToUser = exports.emitToAdmins = exports.getIO = exports.initSocket = void 0;
const socket_io_1 = require("socket.io");
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const User_js_1 = __importDefault(require("../models/User.js"));
const { canViewBookings } = require("../utils/realtimeAccess.js");
let ioInstance = null;
const initSocket = (httpServer, allowedOrigins = []) => {
    // Backward compatible with callers passing an origin array, while the
    // Express server now supplies its shared credential-aware CORS options.
    const corsOptions = Array.isArray(allowedOrigins)
        ? { origin: allowedOrigins.length ? allowedOrigins : true, credentials: true }
        : allowedOrigins;
    const io = new socket_io_1.Server(httpServer, {
        path: "/socket.io",
        serveClient: false,
        transports: ["websocket", "polling"],
        allowUpgrades: true,
        cors: corsOptions,
        // CORS alone does not protect the WebSocket upgrade handshake.
        allowRequest: (req, callback) => {
            if (typeof corsOptions.origin === "function") return corsOptions.origin(req.headers.origin, (error, allowed) => callback(error?.message || null, Boolean(allowed)));
            const origin = req.headers.origin;
            callback(null, !origin || corsOptions.origin === true || (Array.isArray(corsOptions.origin) && corsOptions.origin.includes(origin)));
        },
    });
    // Socket handshakes and transport responses must never be cached by a
    // browser service worker, CDN, or reverse proxy.
    io.engine.on("headers", (headers) => {
        headers["Cache-Control"] = "no-store, no-cache, must-revalidate, proxy-revalidate";
        headers.Pragma = "no-cache";
        headers.Expires = "0";
        headers["Surrogate-Control"] = "no-store";
    });
    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token;
            if (!token)
                return next(new Error("Socket token is missing."));
            const decoded = jsonwebtoken_1.default.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
            const user = await User_js_1.default.findById(decoded.id).select("+tokenVersion");
            const canUseSocket = user
                ? user.userType === "admin"
                    ? user.status === "active"
                    : user.userType === "client" && ["active", "verified", "pending", "resubmitted", "rejected"].includes(user.status)
                : false;
            if (!canUseSocket || (decoded.tokenVersion || 0) !== (user.tokenVersion || 0)) {
                return next(new Error("Socket user is not authorized."));
            }
            socket.user = {
                id: String(user._id),
                email: user.email,
                role: user.role,
                userType: user.userType,
                canViewBookings: canViewBookings(user),
            };
            next();
        }
        catch (error) {
            next(new Error("Invalid socket token."));
        }
    });
    io.on("connection", (socket) => {
        socket.join(`user:${socket.user.id}`);
        if (socket.user.userType === "admin") {
            socket.join("admins");
            if (socket.user.canViewBookings) socket.join("booking-admins");
        }
        if (socket.user.userType === "client")
            socket.join("clients");
        socket.emit("socket:connected", {
            message: "Real-time connection established.",
            user: socket.user,
        });
        socket.on("disconnect", () => { });
    });
    ioInstance = io;
    return io;
};
exports.initSocket = initSocket;
const getIO = () => ioInstance;
exports.getIO = getIO;
const emitToAdmins = (event, payload) => {
    if (!ioInstance)
        return;
    // Booking events are invalidation hints; never broadcast full private booking records.
    if (event.startsWith("booking:")) return ioInstance.to("booking-admins").emit(event, {});
    // Invalidation only: an admin room may contain users assigned to different yards.
    ioInstance.to("admins").emit(event, {});
};
exports.emitToAdmins = emitToAdmins;
const emitToUser = (userId, event, payload) => {
    if (!ioInstance || !userId)
        return;
    const target = userId?._id || userId;
    ioInstance.to(`user:${target}`).emit(event, event.startsWith("booking:") ? {} : payload);
};
exports.emitToUser = emitToUser;
