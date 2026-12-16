"use strict";

const { STORED_BOOKING_STATUSES, STORED_LEGACY_STATUSES } = require("./storageOccupancy.js");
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

// Only documented storage intervals count, never Gate-In custody alone.
function storageIntervals(record, exit, yardIds, quality, legacy=false) {
  const permitted=yardIds?new Set(yardIds.map(id)):null;
  const history=(record.storageLocationHistory||[]).filter(e=>["add","remove","move"].includes(e.action)&&date(e.changedAt)).sort((a,b)=>+date(a.changedAt)-+date(b.changedAt));
  const stored=(legacy?STORED_LEGACY_STATUSES:STORED_BOOKING_STATUSES).includes(record.status)&&record.storageMonitoringAssigned!==false;
  const fallback=legacy?date(record.assignedAt):date(record.storedAt);
  let entry=null,yard=id(record.yard);
  const intervals=[];
  const emit=(end)=>{if(entry&&(!permitted||permitted.has(yard))&&(!end||+end>+entry))intervals.push([entry,end]);entry=null;};
  if(history.length){
    const first=history[0];
    if(first.action!=="add"){
      yard=id(first.fromYard)||yard;
      const documented=date(first.fromStoredAt)||fallback;
      if(documented&&+documented<+date(first.changedAt)){entry=documented;quality.estimatedEntries++;}
      else quality.missingEntryDates++;
    }
    for(const e of history){
      const time=date(e.changedAt);
      if(exit&&+time>=+exit)break;
      emit(time);
      if(e.action!=="remove"){entry=time;yard=id(e.toYard)||yard;}
    }
    if(exit)emit(exit);
    else if(stored)emit(null);
    else if(entry)quality.missingReleaseDates++;
  }else if(stored||exit){
    if(fallback){entry=fallback;quality.estimatedEntries++;emit(exit);}
    else quality.missingEntryDates++;
  }else if(legacy&&record.status==="released")quality.legacyReleaseHistoryUnavailable++;
  return intervals;
}
function capacityForAreas(blocks,areas){
  const blockCapacity=b=>["active","full"].includes(b.status||"active")?Math.floor(Math.max(0,Number(b.teuSlots)||0)*(teu(b.containerSize)||1)):0;
  if(!areas)return blocks.reduce((sum,b)=>sum+blockCapacity(b),0);
  return areas.reduce((sum,a)=>sum+(Number.isSafeInteger(a.utilizationCapacityTeu)&&a.utilizationCapacityTeu>0?a.utilizationCapacityTeu:blocks.filter(b=>id(b.area)===id(a)).reduce((n,b)=>n+blockCapacity(b),0)),0);
}
function calculateVolumeUtilization({ range, blocks = [], areas = null, bookings = [], inventory = [], releases = [], yardIds = null }) {
  const capacity=capacityForAreas(blocks,areas);
  const quality = { capacityBasis: "current_area_limits_or_active_blocks", yardBasis: "documented_storage_movements", method: "mean_daily_end_snapshots", recordsUsed: 0, estimatedEntries: 0, missingEntryDates: 0, missingReleaseDates: 0, legacyReleaseHistoryUnavailable: 0, invalidContainerSizes: 0, orphanReleaseRecords: 0, invalidIntervals: 0 };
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
    const report=releaseMap.get(id(b)); releaseMap.delete(id(b));
    const exit=date(b.releasedAt)||date(report?.releasedAt);
    if(terminal.has(b.status)&&!exit){quality.missingReleaseDates++;continue;}
    for(const [from,to] of storageIntervals(b,exit,yardIds,quality))add(from,to,b.containerSize||report?.containerSize);
  }
  // Release-only reports prove custody, not the time a storage slot was occupied.
  quality.orphanReleaseRecords=releaseMap.size;
  for(const item of inventory){
    const exit=date(item.releasedAt);
    for(const [from,to] of storageIntervals(item,exit,yardIds,quality,true))add(from,to,item.containerSize);
  }
  // For the current day, canonical live membership is authoritative even for
  // imported records with missing dates. Never extrapolate it into prior days.
  const permitted=yardIds?new Set(yardIds.map(id)):null;
  const liveTeu=(rows,statuses)=>rows.filter(r=>statuses.includes(r.status)&&r.storageMonitoringAssigned!==false&&!r.releasedAt&&(!permitted||permitted.has(id(r.yard)))).reduce((sum,r)=>sum+(teu(r.containerSize)||0),0);
  const currentActual=liveTeu(bookings,STORED_BOOKING_STATUSES)+liveTeu(inventory,STORED_LEGACY_STATUSES);
  let total = 0, occupied = 0;
  for (const [index, point] of points.entries()) {
    occupied += delta[index];
    point.actualTeu = range.partialDay&&index===points.length-1?currentActual:occupied; total += point.actualTeu;
    point.targetCapacityTeu = capacity;
    point.availableCapacityTeu = Math.max(capacity - point.actualTeu, 0);
    point.utilizationRate = capacity > 0 ? round(point.actualTeu / capacity * 100) : null;
  }
  const average = points.length ? total / points.length : 0;
  return { targetCapacityTeu: capacity, averageStoredTeu: Math.round(average), availableCapacityTeu: Math.round(Math.max(capacity-average,0)), monthlyUtilization: capacity > 0 ? round(average/capacity*100) : null, daysReported: points.length, daily: points, quality };
}
module.exports = { monthRange, calculateVolumeUtilization, bookingStatuses, localDay, yardIntervals, storageIntervals, capacityForAreas };
