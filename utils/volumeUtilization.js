"use strict";
const { actualBookingEntry } = require("./dashboardOccupancy.js");
const { STORED_LEGACY_STATUSES } = require("./storageOccupancy.js");
const DAY = 86400000;
const OFFSET = 8 * 3600000;
const id = v => String(v?._id || v || "");
const round = n => Math.round(n * 100) / 100;
const date = v => { if (!v) return null; const d = new Date(v); return Number.isFinite(+d) ? d : null; };
const teu = size => Number(size) === 40 ? 2 : Number(size) === 20 ? 1 : null;
const localDay = d => new Date(+d + OFFSET).toISOString().slice(0, 10);
const monthRange = (raw, now = new Date()) => {
  const month = raw === undefined || raw === "" ? localDay(now).slice(0, 7) : raw;
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number(month.slice(0,4)) < 1970 || month > localDay(now).slice(0,7)) {
    throw Object.assign(new Error("Select a valid month no later than the current Philippine month."), { statusCode: 400 });
  }
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m-1, 1) - OFFSET);
  const end = new Date(Math.min(Date.UTC(y, m, 1) - OFFSET - 1, +now));
  return { month, start, end, partialDay: localDay(end) === localDay(now) };
};
const bookingStatuses = ["gate_in_approved", "stored_in_assigned_area", "gate_out_requested", "gate_out_approved", "gate_out_reversal_requested", "completed_gate_out_done", "cancelled", "rejected"];
const terminal = new Set(["completed_gate_out_done", "cancelled", "rejected"]);

// The first recorded cross-yard move provides the origin; later events split
// the physical custody interval. Missing older movements cannot be inferred.
function yardIntervals(record, entry, exit, yardIds) {
  if (!yardIds || !entry) return [[entry, exit]];
  const permitted = new Set(yardIds.map(id));
  const moves = (record.storageLocationHistory || []).filter(m => m.action === "move" && id(m.fromYard) && id(m.toYard) && id(m.fromYard) !== id(m.toYard) && date(m.changedAt)).sort((a,b)=>+date(a.changedAt)-+date(b.changedAt));
  let current = moves.length ? id(moves[0].fromYard) : id(record.yard);
  let start = entry; const intervals=[];
  for (const move of moves) {
    const when=date(move.changedAt);
    if (+when <= +entry) { current=id(move.toYard); continue; }
    if (exit && +when >= +exit) break;
    if (permitted.has(current)) intervals.push([start,when]);
    start=when; current=id(move.toYard);
  }
  if (permitted.has(current)) intervals.push([start,exit]);
  return intervals;
}

// End-of-day physical TEUs, not reserved slots or storage-monitor membership.
// Historical capacity and yard movement snapshots are not stored by this system.
function calculateVolumeUtilization({ range, blocks = [], bookings = [], inventory = [], releases = [], yardIds = null }) {
  const capacity = round(blocks.filter(b => ["active", "full"].includes(b.status || "active"))
    .reduce((sum,b) => sum + Math.max(0, Number(b.teuSlots) || 0) * (teu(b.containerSize) || 1), 0));
  const quality = { capacityBasis: "current_configured_active_blocks", yardBasis: "recorded_cross_yard_transfers_current_assignment_fallback", method: "mean_daily_end_snapshots", recordsUsed: 0, estimatedEntries: 0, missingEntryDates: 0, missingReleaseDates: 0, legacyReleaseHistoryUnavailable: 0, invalidContainerSizes: 0, orphanReleaseRecords: 0, invalidIntervals: 0 };
  const points = [];
  for (let t = +range.start; t <= +range.end; t += DAY) points.push({ date: localDay(t), asOf: new Date(Math.min(t + DAY - 1, +range.end)), actualTeu: 0 });
  const snapshots = points.map(p => +p.asOf);
  // Difference array: two binary searches per record, rather than scanning every day.
  const delta = Array(points.length + 1).fill(0);
  const lowerBound = value => { let lo = 0, hi = snapshots.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (snapshots[mid] < value) lo = mid + 1; else hi = mid; } return lo; };
  const add = (entry, exit, size, estimated = false) => {
    if (!entry) { quality.missingEntryDates++; return; }
    if (+entry > +range.end || (exit && +exit <= +range.start)) return;
    if (exit && +exit <= +entry) { quality.invalidIntervals++; return; }
    const amount = teu(size);
    if (amount === null) { quality.invalidContainerSizes++; return; }
    quality.recordsUsed++;
    if (estimated) quality.estimatedEntries++;
    const first = lowerBound(+entry), last = exit ? lowerBound(+exit) : points.length;
    if (first < last) { delta[first] += amount; delta[last] -= amount; }
  };
  const releaseMap = new Map(releases.filter(r => r.booking).map(r => [id(r.booking), r]));
  for (const b of bookings) {
    const report = releaseMap.get(id(b));
    releaseMap.delete(id(b));
    if (!bookingStatuses.includes(b.status) && !report) continue;
    const exit = date(b.releasedAt) || date(report?.releasedAt);
    if (exit && +exit <= +range.start) continue;
    const { date: entry, estimated } = actualBookingEntry(b, report);
    if (!entry && !report && ["cancelled", "rejected"].includes(b.status)) continue;
    if (entry && +entry > +range.end) continue;
    if (!exit && terminal.has(b.status)) { quality.missingReleaseDates++; continue; }
    for (const [from,to] of yardIntervals(b,entry,exit,yardIds)) add(from,to,b.containerSize || report?.containerSize,estimated);
  }
  for (const r of releaseMap.values()) {
    const exit = date(r.releasedAt);
    if (!exit) { quality.missingReleaseDates++; continue; }
    if (+exit <= +range.start || (date(r.gateInAt) && +date(r.gateInAt) > +range.end)) continue;
    quality.orphanReleaseRecords++;
    add(date(r.gateInAt), exit, r.containerSize);
  }
  for (const item of inventory) {
    const entry = date(item.storageStartDate) || date(item.createdAt);
    if (entry && +entry > +range.end) continue;
    if (item.status === "released") { quality.legacyReleaseHistoryUnavailable++; continue; }
    if (![...STORED_LEGACY_STATUSES, "awaiting_yard_assignment"].includes(item.status)) continue;
    // Legacy inventory is created on Gate-In; no historical exit dates exist.
    for (const [from,to] of yardIntervals(item,entry,null,yardIds)) add(from,to,item.containerSize,true);
  }
  let total = 0, occupied = 0;
  for (const [index, point] of points.entries()) {
    occupied += delta[index];
    point.actualTeu = occupied; total += occupied;
    point.targetCapacityTeu = capacity;
    point.availableCapacityTeu = Math.max(capacity - occupied, 0);
    point.utilizationRate = capacity > 0 ? round(occupied / capacity * 100) : null;
  }
  const average = points.length ? total / points.length : 0;
  return { targetCapacityTeu: capacity, averageStoredTeu: round(average), availableCapacityTeu: round(Math.max(capacity-average,0)), monthlyUtilization: capacity > 0 ? round(average/capacity*100) : null, daysReported: points.length, daily: points, quality };
}
module.exports = { monthRange, calculateVolumeUtilization, bookingStatuses, localDay, yardIntervals };
