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
module.exports = { canViewModule, canViewBookings, notificationScope };
