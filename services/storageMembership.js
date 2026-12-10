"use strict";
// Monitoring membership is not a physical relocation, gate-in, release, or
// billing operation. Preserve legacy defaults for already-stored containers.
const { STORED_BOOKING_STATUSES, STORED_LEGACY_STATUSES } = require("../utils/storageOccupancy.js");
const statusSets = {
  booking: { stored: STORED_BOOKING_STATUSES, waiting: ["gate_in_approved"] },
  legacy: { stored: STORED_LEGACY_STATUSES, waiting: ["awaiting_yard_assignment"] },
};
function membershipFilter(source, available = false) {
  const { stored, waiting } = statusSets[source];
  return { $or: available ? [
    { status: { $in: stored }, storageMonitoringAssigned: false },
    { status: { $in: waiting }, storageMonitoringAssigned: { $ne: true } },
  ] : [
    { status: { $in: stored }, storageMonitoringAssigned: { $ne: false } },
    { status: { $in: waiting }, storageMonitoringAssigned: true },
  ] };
}
module.exports = { statusSets, membershipFilter };
