"use strict";
const { canViewModule } = require("./realtimeAccess.js");
const { createClientNotification } = require("./notificationService.js");
const User = require("../models/User.js").default;

const ADMIN_BOOKING_NOTICES = Object.freeze({
    "booking:submitted": { title: "New booking submitted", message: "A client submitted a booking for pre-advice review.", module: "operations", actionPath: "/operations/pre-advice" },
    "booking:resubmitted": { title: "Booking resubmitted", message: "A client resubmitted a booking for review.", module: "operations", actionPath: "/operations/pre-advice" },
    "booking:payment_submitted": { title: "Payment proof submitted", message: "A client submitted a payment for verification.", module: "billing", actionPath: "/billing/payment-verification" },
    "booking:gate_out_requested": { title: "Gate-Out requested", message: "A client requested Gate-Out for a booking.", module: "billing", actionPath: "/billing/gate-out" },
    "booking:gate_out_reversal_requested": { title: "Gate-Out reversal requested", message: "A client requested a Gate-Out reversal for review.", module: "billing", actionPath: "/billing/gate-out" },
});
// Persist per-recipient notifications before responding to a successful mutation.
// Failure to write an alert must not turn a committed booking into a failed API response.
async function persistBookingRequestAlerts(event, booking) {
    const config = ADMIN_BOOKING_NOTICES[event];
    if (!config) return;
    try {
        const candidates = await User.find({ userType: "admin", status: "active" }).select("_id userType status role permissions assignedYards").lean();
        const yard = String(booking.yard?._id || booking.yard || booking.yardId || "");
        const recipients = candidates.filter(user => canViewModule(user, config.module) && (user.role === "super_admin" || (yard && (user.assignedYards || []).some(id => String(id) === yard))));
        const reference = booking.bookingReference || booking.bookingNumber || "";
        // Bounded batches avoid creating unbounded database concurrency.
        for (let offset = 0; offset < recipients.length; offset += 20) {
            await Promise.allSettled(recipients.slice(offset, offset + 20).map((user) => createClientNotification({
                recipient: user._id,
                type: "admin_booking",
                title: config.title,
                message: config.message,
                booking: booking._id || booking.id || null,
                bookingReference: reference,
                containerNumber: booking.containerNumber || "",
                actionPath: config.actionPath,
                metadata: { event, permissionModule: config.module },
            })));
        }
    } catch (error) {
        console.error("[booking-notification] admin delivery failed", { event, type: error?.name || "Error" });
    }
}
module.exports = { ADMIN_BOOKING_NOTICES, persistBookingRequestAlerts };
