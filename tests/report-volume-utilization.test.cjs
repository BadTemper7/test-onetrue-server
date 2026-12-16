"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { monthRange, calculateVolumeUtilization } = require("../utils/volumeUtilization.js");
const now = new Date("2026-12-03T04:00:00Z");
const range = monthRange("2026-12", now);
const blocks = [{ teuSlots: 100, containerSize: 20, status: "active" }, { teuSlots: 50, containerSize: 40, status: "full" }, { teuSlots: 100, containerSize: 40, status: "maintenance" }];
const booking = (extra = {}) => ({ _id: "b", status: "stored_in_assigned_area", containerSize: 40, storedAt: "2026-11-30T16:00:00Z", gateInApprovedAt: "2026-11-30T16:00:00Z", ...extra });

test("month range uses Philippine dates, leap years and excludes future days", () => {
  assert.equal(range.start.toISOString(), "2026-11-30T16:00:00.000Z");
  assert.equal(range.end.toISOString(), now.toISOString());
  assert.equal(range.partialDay, true);
  const feb = monthRange("2024-02", now);
  assert.equal(feb.end.toISOString(), "2024-02-29T15:59:59.999Z");
  assert.equal(calculateVolumeUtilization({range:feb}).daily.length, 29);
  for (const invalid of ["2026-13", "2027-01", "2026-1", "0000-01", { $ne: null }]) assert.throws(() => monthRange(invalid, now), {statusCode:400});
});
test("capacity and occupancy use TEUs, not 20/40-foot block slot counts", () => {
  const result = calculateVolumeUtilization({ range, blocks, bookings: [booking(), booking({_id:"b2", containerSize:20})] });
  assert.equal(result.targetCapacityTeu, 200);
  assert.equal(result.averageStoredTeu, 3);
  assert.equal(result.availableCapacityTeu, 197);
  assert.equal(result.monthlyUtilization, 1.5);
  assert.deepEqual(result.daily.map(d=>d.actualTeu), [3,3,3]);
});
test("entry/release boundaries and monthly mean use daily end snapshots", () => {
  const result = calculateVolumeUtilization({ range, blocks, bookings: [booking({status:"completed_gate_out_done", releasedAt:"2026-12-01T16:00:00Z"}), booking({_id:"b2", containerSize:20, storedAt:"2026-12-02T02:00:00Z"})] });
  assert.deepEqual(result.daily.map(d=>d.actualTeu), [2,1,1]);
  assert.equal(result.averageStoredTeu, 1);
  assert.equal(result.monthlyUtilization, 0.67);
  assert.equal(result.availableCapacityTeu, 199);
  assert.equal(result.daily.at(-1).asOf.toISOString(), now.toISOString());
});
test("Gate-In alone and explicitly unassigned storage are not counted", () => {
  const result = calculateVolumeUtilization({ range, blocks, bookings: [booking({storageMonitoringAssigned:false}), booking({_id:"r", status:"gate_in_approved"}), booking({_id:"future", status:"pending_admin_approval",storedAt:null})] });
  assert.deepEqual(result.daily.map(d=>d.actualTeu), [0,0,0]);
});
test("release reports alone do not prove storage; missing historical dates are flagged", () => {
  const result = calculateVolumeUtilization({range, blocks, bookings:[booking({status:"completed_gate_out_done",storedAt:null}), booking({_id:"missing",status:"completed_gate_out_done"}), booking({_id:"entry",storedAt:null})], releases:[{booking:"b",containerSize:40,gateInAt:"2026-11-30T16:00:00Z",releasedAt:"2026-12-01T16:00:00Z"}], inventory:[{status:"released",containerSize:20,storageStartDate:"2026-11-01"}]});
  assert.deepEqual(result.daily.map(d=>d.actualTeu), [0,0,2]);
  assert.equal(result.quality.missingReleaseDates,1);
  assert.equal(result.quality.missingEntryDates,2);
  assert.equal(result.quality.legacyReleaseHistoryUnavailable,1);
});
test("legacy entries are identified as estimated, and no-capacity rate is null", () => {
  const result = calculateVolumeUtilization({range,inventory:[{status:"in_yard",containerSize:40,assignedAt:"2026-12-01T00:00:00Z"}]});
  assert.equal(result.averageStoredTeu,2);
  assert.equal(result.monthlyUtilization,null);
  assert.equal(result.quality.estimatedEntries,1);
  assert.ok(result.daily.every(d=>d.utilizationRate===null));
});
test("over-capacity is not capped at 100 percent, available never becomes negative", () => {
  const result = calculateVolumeUtilization({range,blocks:[{teuSlots:1,containerSize:20}],bookings:[booking()]});
  assert.equal(result.monthlyUtilization,200);
  assert.equal(result.availableCapacityTeu,0);
});

test("JSON and CSV share calculation and intersect permitted active yards", async () => {
  const vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
  const captured = [];
  const datasets = { Yard: [{_id:"yard-a", name:"Yard A", code:"CY1"}], YardArea:[{_id:"area-a"}], YardBlock:blocks.map(b=>({...b,area:"area-a"})), Booking:[booking({yard:"yard-a"})], InventoryContainer:[], ReleaseReport:[] };
  const fake = name => ({find(query){captured.push({name,query});const chain={select:()=>chain,sort:()=>chain,lean:async()=>datasets[name]};return chain;},collection:{find(query){captured.push({name,query});return {toArray:async()=>datasets[name]};}}});
  const exported = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../controllers/volumeUtilizationController.js"),"utf8"), { exports:exported, Date:class extends Date { constructor(...args){super(...(args.length?args:[now]));} }, require(name){ if(name.startsWith("../models/"))return {default:fake(path.basename(name,".js"))};if(name==="../services/yardAccess.js")return {yardFilter:()=>({yard:{$in:["yard-a"]}})};return require(path.resolve(__dirname,name)); }});
  const req = {query:{month:"2026-12",page:2,pageSize:1}};
  let data, csv; const headers={};
  await exported.getVolumeUtilization(req,{setHeader(){},json(v){data=v;}});
  await exported.exportVolumeUtilization(req,{setHeader(k,v){headers[k]=v;},send(v){csv=v;}});
  assert.equal(data.monthlyUtilization,1);
  assert.equal(data.daily.length,3);
  assert.ok(csv.includes('"Monthly Utilization (%)","1"'));
  assert.ok(csv.includes('"2026-12-03"'));
  assert.match(headers["Content-Type"],/csv/);
  for(const q of captured.filter(q=>["ReleaseReport","YardArea"].includes(q.name))) assert.equal(JSON.stringify(q.query.yard),'{"$in":["yard-a"]}');
  for(const q of captured.filter(q=>q.name==="Yard"))assert.equal(JSON.stringify(q.query._id),'{"$in":["yard-a"]}');
});

test("cross-yard transfer splits daily occupancy, combined report does not double count",()=>{
 const moved=booking({yard:"yard-b",storageLocationHistory:[{action:"move",fromYard:"yard-a",toYard:"yard-b",changedAt:"2026-12-01T16:00:00Z"}]});
 for(const [yardIds,expected] of [[["yard-a"],[2,0,0]],[["yard-b"],[0,2,2]],[["yard-a","yard-b"],[2,2,2]],[["other"],[0,0,0]]]) {
  assert.deepEqual(calculateVolumeUtilization({range,blocks,bookings:[moved],yardIds}).daily.map(d=>d.actualTeu),expected);
 }
});

test("storage add, remove and re-add affect daily occupancy without gate-out",()=>{
 const events=[{action:"add",toYard:"yard-a",changedAt:"2026-11-30T17:00:00Z"},{action:"remove",fromYard:"yard-a",toYard:"yard-a",changedAt:"2026-12-01T17:00:00Z"},{action:"add",toYard:"yard-a",changedAt:"2026-12-02T17:00:00Z"}];
 const b=booking({yard:"yard-a",storageLocationHistory:events});
 const x=calculateVolumeUtilization({range,blocks,bookings:[b],yardIds:["yard-a"]});
 assert.deepEqual(x.daily.map(d=>d.actualTeu),[2,0,2]);assert.equal(x.averageStoredTeu,1);assert.equal(x.monthlyUtilization,0.67);
 const y=calculateVolumeUtilization({range,blocks,bookings:[{...b,status:"gate_in_approved",storageMonitoringAssigned:false,storageLocationHistory:events.slice(0,2)}],yardIds:["yard-a"]});
 assert.deepEqual(y.daily.map(d=>d.actualTeu),[2,0,0]);
});
test("area TEU limits are consolidated with fallback blocks and weighted utilization",()=>{
 const x=calculateVolumeUtilization({range,areas:[{_id:"a",utilizationCapacityTeu:1350},{_id:"b"}],blocks:[{area:"a",teuSlots:10,containerSize:40},{area:"b",teuSlots:50,containerSize:40}],bookings:[booking()]});
 assert.equal(x.targetCapacityTeu,1450);assert.equal(x.monthlyUtilization,0.14);assert.equal(x.availableCapacityTeu,1448);
});
