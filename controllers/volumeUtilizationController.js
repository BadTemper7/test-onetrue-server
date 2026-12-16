"use strict";
const Yard = require("../models/Yard.js").default;
const YardArea = require("../models/YardArea.js").default;
const YardBlock = require("../models/YardBlock.js").default;
const Booking = require("../models/Booking.js").default;
const Inventory = require("../models/InventoryContainer.js").default;
const ReleaseReport = require("../models/ReleaseReport.js").default;
const { yardFilter } = require("../services/yardAccess.js");
const { monthRange, calculateVolumeUtilization, bookingStatuses } = require("../utils/volumeUtilization.js");
const { csvLine } = require("../utils/reportCsv.js");
const basis = "Daily end-of-day stored TEUs; today's value uses live storage membership as of generation. Monthly TEU averages are rounded to whole numbers; percentages use the unrounded mean. Capacity uses each active area's configured TEU limit or its active/full block capacity. Storage assignment, removal and transfers define occupancy; Gate-In alone does not. Older undocumented storage dates and historical capacity changes cannot be reconstructed; missing history may understate occupancy.";
async function loadReport(req) {
  const now = new Date();
  const range = monthRange(req.query.month, now);
  // Intersect with active yard directory even for a super admin's All Yards.
  const permitted = yardFilter().yard;
  const yards = await Yard.find({ status: "active", removedAt: null, ...(permitted !== undefined ? { _id: permitted } : {}) }).select("name code").sort({ name: 1 }).lean();
  const scope = { yard: { $in: yards.map(y => y._id) } };
  // Aggregate-only historical view: a transferred container may have occupied
  // this authorized yard before moving elsewhere. Project only calculation fields;
  // never return other-yard record details. Current scope is still enforced for
  // the directory, capacity, and release reports.
  const historicalScope = { $or: [scope, {"storageLocationHistory.fromYard":scope.yard}, {"storageLocationHistory.toYard":scope.yard}] };
  const bookingFields = {yard:1,containerSize:1,status:1,gateInApprovedAt:1,storedAt:1,storageMonitoringAssigned:1,inDate:1,recordSource:1,migrationDate:1,historicalGateInDateType:1,legacyRegisteredAt:1,createdAt:1,releasedAt:1,storageLocationHistory:1};
  const legacyFields = {yard:1,containerSize:1,status:1,storageStartDate:1,assignedAt:1,releasedAt:1,storageMonitoringAssigned:1,createdAt:1,storageLocationHistory:1};
  const [areas, bookings, inventory, releases] = await Promise.all([
    YardArea.find({ ...scope, status: "active" }).select("_id utilizationCapacityTeu").lean(),
    Booking.collection.find({$and:[historicalScope,{status:{$in:bookingStatuses},$or:[{releasedAt:null},{releasedAt:{$gt:range.start}}]}]},{projection:bookingFields}).toArray(),
    Inventory.collection.find(historicalScope,{projection:legacyFields}).toArray(),
    ReleaseReport.find({ ...scope, releasedAt: { $gt: range.start } }).select("booking containerSize gateInAt releasedAt").lean(),
  ]);
  const blocks = await YardBlock.find({ area: { $in: areas.map(a => a._id) }, status: { $in: ["active", "full"] } }).select("area teuSlots containerSize status").lean();
  return { success: true, month: range.month, generatedAt: now, partialDay: range.partialDay, yards: yards.map(y => ({ id: String(y._id), name: y.name, code: y.code })), basis, ...calculateVolumeUtilization({ range, blocks, areas, bookings, inventory, releases, yardIds: yards.map(y=>y._id) }) };
}
exports.getVolumeUtilization = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  return res.json(await loadReport(req));
};
exports.exportVolumeUtilization = async (req, res) => {
  const report = await loadReport(req);
  const rows = [
    ["OneTrue Volume Utilization Report"], ["Month", report.month], ["Yards", report.yards.map(y=>`${y.name} (${y.code})`).join("; ") || "No accessible active yards"], ["Generated (UTC)", report.generatedAt.toISOString()], ["Timezone", "Asia/Manila"], ["Method and limitations", report.basis],
    ["Target Yard Capacity (TEU)", report.targetCapacityTeu], ["Average Actual Stored (TEU)", report.averageStoredTeu], ["Average Available Capacity (TEU)", report.availableCapacityTeu], ["Monthly Utilization (%)", report.monthlyUtilization], ["Days Reported", report.daysReported],
    [], ["Date (PH)", "Actual TEU", "Target Capacity (TEU)", "Available Capacity (TEU)", "Utilization (%)", "Snapshot (UTC)"],
    ...report.daily.map(p => [p.date,p.actualTeu,p.targetCapacityTeu,p.availableCapacityTeu,p.utilizationRate,p.asOf.toISOString()]),
    [], ["Data quality", "Count / basis"], ...Object.entries(report.quality),
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="volume-utilization-${report.month}.csv"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.send("\uFEFF" + rows.map(csvLine).join(""));
};
