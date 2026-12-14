"use strict";
// A stored container is monitored; waiting containers belong in the assignment
// queue, even if an older version set their membership flag to true.
const { STORED_BOOKING_STATUSES, STORED_LEGACY_STATUSES } = require("../utils/storageOccupancy.js");
const statusSets = {
  booking: { stored: STORED_BOOKING_STATUSES, waiting: ["gate_in_approved"] },
  legacy: { stored: STORED_LEGACY_STATUSES, waiting: ["awaiting_yard_assignment"] },
};
function membershipFilter(source, available = false) {
  const { stored, waiting } = statusSets[source];
  return { $or: available ? [
    { status: { $in: stored }, storageMonitoringAssigned: false },
    { status: { $in: waiting } },
  ] : [
    { status: { $in: stored }, storageMonitoringAssigned: { $ne: false } },
  ] };
}
module.exports = { statusSets, membershipFilter };
