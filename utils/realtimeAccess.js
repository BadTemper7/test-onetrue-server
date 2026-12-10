"use strict";
const { normalizePermissions } = require("./permissions.js");
const canViewModule = (user, module) => Boolean(user?.userType === "admin" && user.status === "active" && (["admin", "super_admin"].includes(user.role) || normalizePermissions(user.permissions || {})[module]?.view));
const canViewBookings = (user) => ["operations", "yard", "billing", "reports", "dashboard"].some((module) => canViewModule(user, module));
const notificationScope = (user) => {
    const scope = { recipient: user._id };
    if (user.userType !== "admin") return scope;
    // Respect present-day permissions when a staff member's access changes.
    const modules = ["operations", "billing"].filter((module) => canViewModule(user, module));
    return { ...scope, $or: [{ type: { $ne: "admin_booking" } }, { type: "admin_booking", "metadata.permissionModule": { $in: modules } }] };
};
async function scopedNotificationQuery(user) {
    const base = notificationScope(user);
    if (user.userType !== "admin") return base;
    const { constrained, yardFilter } = require("../services/yardAccess.js");
    if (!constrained()) return base;
    const Notification = require("../models/Notification.js").default;
    const Booking = require("../models/Booking.js").default;
    const ids = await Notification.distinct("booking", { recipient: user._id, type: "admin_booking", booking: { $ne: null } });
    const visible = await Booking.distinct("_id", { _id: { $in: ids }, ...yardFilter() });
    return { $and: [base, { $or: [{ type: { $ne: "admin_booking" } }, { type: "admin_booking", booking: { $in: visible } }] }] };
}
module.exports = { canViewModule, canViewBookings, notificationScope, scopedNotificationQuery };
