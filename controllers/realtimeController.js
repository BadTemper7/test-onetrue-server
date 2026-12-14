"use strict";
const { createHash } = require("node:crypto");
const Booking = require("../models/Booking.js").default;
const Yard = require("../models/Yard.js").default;
const Notification = require("../models/Notification.js").default;
const { canViewBookings, scopedNotificationQuery } = require("../utils/realtimeAccess.js");

const revision = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function bookingScope(user) {
    if (user?.userType === "admin" && canViewBookings(user)) return {};
    if (user?.userType === "client" && ["active", "verified"].includes(user.status)) return { client: user._id };
    return null;
}
const marker = (doc) => doc ? [String(doc._id), doc.updatedAt || doc.createdAt || null] : null;
// A small authenticated polling response, shared across Node processes by MongoDB.
// Include count to detect deletions even if the newest record is unchanged.
async function getRealtimeRevision(req, res) {
    const scope = bookingScope(req.user);
    const recipient = await scopedNotificationQuery(req.user);
    const [latestBooking, bookingCount, latestNotice, unreadCount, latestYard] = await Promise.all([
        scope === null ? null : Booking.findOne(scope).sort({ updatedAt: -1, _id: -1 }).select("_id updatedAt").lean(),
        scope === null ? 0 : Booking.countDocuments(scope),
        Notification.findOne(recipient).sort({ updatedAt: -1, _id: -1 }).select("_id updatedAt").lean(),
        Notification.countDocuments({ ...recipient, readAt: null }),
        Yard.findOne({}).sort({ updatedAt: -1, _id: -1 }).select("_id updatedAt").lean(),
    ]);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    return res.json({ success: true, bookingRevision: revision(marker(latestBooking), bookingCount, marker(latestYard)), notificationRevision: revision(marker(latestNotice), unreadCount) });
}
module.exports = { getRealtimeRevision, bookingScope, revision };
