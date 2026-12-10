"use strict";
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const yardIdOf = (value) => value == null ? "" : String(value._id || value);
function parseYardId(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === "all") return "";
  if (typeof raw !== "string" || !/^[a-f0-9]{24}$/i.test(raw)) throw invalid("Invalid yard ID.");
  return raw.toLowerCase();
}
// Aggregations do not cast query values, so use an actual ObjectId.
function yardScope(raw, ObjectId) {
  const id = parseYardId(raw);
  return id ? { yard: new (ObjectId || require("mongoose").Types.ObjectId)(id) } : {};
}
function assertSameYard(recordYard, areaYard) {
  const left = yardIdOf(recordYard), right = yardIdOf(areaYard);
  if (!left || !right) throw invalid("Yard assignment is missing. Complete the yard migration first.", 409);
  if (left !== right) throw invalid("The selected area belongs to a different yard.", 409);
}
async function resolveNewYard(raw, Yard = require("../models/Yard.js").default) {
  const id = parseYardId(raw);
  if (id) {
    require("./yardAccess.js").assertYard(id);
    const found = await Yard.findOne({ _id: id, status: "active", removedAt: null });
    if (!found) throw invalid("Select an active yard.");
    return found;
  }
  const scope = require("./yardAccess.js").yardFilter();
  const active = await Yard.find({ status: "active", removedAt: null, ...(scope.yard ? { _id: scope.yard } : {}) }).limit(2);
  if (active.length !== 1) throw invalid(active.length ? "Select a destination yard." : "No active yard is configured. Contact the administrator.", active.length ? 400 : 409);
  return active[0];
}
// The admin selects a physical area. Derive its yard on the server; never trust
// a client-supplied destination. A supplied admin yard must match the area.
async function resolveApprovalYard({ requestedYardId, areaYard, lockedYard = null }, Yard) {
  const areaId = yardIdOf(areaYard);
  if (!areaId) throw invalid("The selected area has no yard. Complete the yard migration first.", 409);
  const requested = parseYardId(requestedYardId);
  if (requested) assertSameYard(requested, areaId);
  if (lockedYard) assertSameYard(lockedYard, areaId);
  return resolveNewYard(areaId, Yard);
}
// This filter is for operational bookings only, not for yard reports or areas.
function bookingYardScope(raw, ObjectId) {
  return raw === "unassigned" ? { yard: null } : yardScope(raw, ObjectId);
}
// No physical assignment is expected for requests awaiting an admin decision.
// Historical operational records and every other collection must have a yard.
function unassignedYardQuery(name) {
  const conditions = name === "Booking"
    ? { status: { $in: ["pending_admin_approval", "rejected", "cancelled"] }, assignedArea: null, assignedBlock: null }
    : name === "PreAdvice"
      ? { status: { $in: ["draft", "submitted", "pending_admin_confirmation", "rejected", "cancelled"] }, plannedArea: null, plannedBlock: null }
      : null;
  return conditions ? { yard: null, unassignedFromYard: null, $nor: [conditions] } : { yard: null, unassignedFromYard: null };
}
// The previous multi-yard patch allowed a provisional client-selected yard.
// Remove only those provisional assignments during explicit migration; leave
// historical approved/cancelled/rejected records and their yard references intact.
function provisionalYardQuery(name) {
  if (name === "Booking") return { yard: { $ne: null }, status: "pending_admin_approval", assignedArea: null, assignedBlock: null };
  if (name === "PreAdvice") return { yard: { $ne: null }, status: { $in: ["draft", "submitted", "pending_admin_confirmation"] }, plannedArea: null, plannedBlock: null };
  return null;
}
module.exports = { invalid, yardIdOf, parseYardId, yardScope, bookingYardScope, assertSameYard, resolveNewYard, resolveApprovalYard, unassignedYardQuery, provisionalYardQuery };
