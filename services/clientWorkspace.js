"use strict";
const { yardScope } = require("./yardScope.js");
// The yard filter is always intersected with the authenticated client identity.
function clientBookingScope(clientId, rawYard, ObjectId) {
  if (!clientId) throw Object.assign(new Error("Authentication required."), { statusCode: 401 });
  return { client: clientId, ...yardScope(rawYard, ObjectId) };
}
const IN_YARD = new Set(["gate_in_approved", "stored_in_assigned_area", "gate_out_requested", "gate_out_approved", "gate_out_reversal_requested"]);
const STORED = new Set(["stored_in_assigned_area", "gate_out_requested", "gate_out_approved", "gate_out_reversal_requested"]);
function summarizeClientBookings(groups) {
  const summary = { total: 0, pending: 0, inYard: 0, stored: 0, completed: 0, unassigned: 0, byStatus: {} };
  for (const row of groups || []) {
    const count = Number(row.count) || 0;
    const status = row._id?.status || "unknown";
    summary.total += count;
    if (row._id?.yard == null) summary.unassigned += count;
    if (status === "pending_admin_approval") summary.pending += count;
    if (IN_YARD.has(status)) summary.inYard += count;
    if (STORED.has(status)) summary.stored += count;
    if (status === "completed_gate_out_done") summary.completed += count;
    summary.byStatus[status] = (summary.byStatus[status] || 0) + count;
  }
  return summary;
}
module.exports = { clientBookingScope, summarizeClientBookings };
