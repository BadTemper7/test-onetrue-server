"use strict";
const { invalid } = require("./yardScope.js");
const id = v => String(v?._id || v || "");
const rules = {
  booking: { waiting: "gate_in_approved", stored: "stored_in_assigned_area", area: "assignedArea", block: "assignedBlock", bay: "assignedBay", row: "assignedRow", tier: "assignedTier", slot: "assignedSlotNumber" },
  legacy: { waiting: "awaiting_yard_assignment", stored: "in_yard", area: "area", block: "block", bay: "bay", row: "row", tier: "tier", slot: "slotNumber" },
};
function width(size, blockSize) { return Number(size) === 40 && Number(blockSize) === 20 ? 2 : 1; }
function units(size, blockSize) { return Number(size) / Number(blockSize); }
function slotKeys({ bay, row, tier, containerSize }, block) {
  return Array.from({ length: width(containerSize, block.containerSize) }, (_,i) => `${Number(bay || 1)+i}-${Number(row || 1)}-${Number(tier || 1)}`);
}
// Allocate distinct slots atomically for the complete batch. Existing reservations
// (including legacy pre-advice) occupy space even when hidden from monitoring.
function allocate(block, occupants, incoming, coordinates = null) {
  if (coordinates && incoming.length !== 1) throw invalid("Manual location requires exactly one container.");
  const size = Number(block.containerSize);
  if (![20,40].includes(size) || ![block.bayCount, block.rowCount, block.tierCount, block.teuSlots].every(v => Number.isFinite(Number(v)) && Number(v) > 0)) throw invalid("The selected block has invalid capacity configuration.",409);
  const occupied = new Set(occupants.flatMap(r => slotKeys(r,block)));
  let used = occupants.reduce((sum,r) => sum + units(r.containerSize, size),0);
  if (!Number.isFinite(used)) throw invalid("The selected block contains an invalid container size.",409);
  const plan = [];
  // Larger boxes first so a 20ft box cannot fragment available 40ft pairs.
  for (const record of [...incoming].sort((a,b) => Number(b.containerSize)-Number(a.containerSize))) {
    const s = Number(record.containerSize);
    if (![20,40].includes(s)) throw invalid("A selected container has an invalid size.",409);
    if (used + units(s,size) > Number(block.teuSlots)) throw invalid("The selected block cannot fit the entire batch. No containers were changed.",409);
    let slot;
    if (coordinates) {
      const {bay,row,tier} = coordinates;
      if (![bay,row,tier].every(v=>Number.isSafeInteger(v)&&v>=1) || bay+width(s,size)-1>block.bayCount || row>block.rowCount || tier>block.tierCount) throw invalid("Bay, row or tier is outside the selected block.");
      const proposed={bay,row,tier,containerSize:s};
      if (!slotKeys(proposed,block).every(k=>!occupied.has(k))) throw invalid("The chosen slot is already occupied.",409);
      slot=proposed;
    }
    for (let tier=1; tier<=block.tierCount && !slot; tier++) for (let row=1; row<=block.rowCount && !slot; row++) for (let bay=1; bay+width(s,size)-1<=block.bayCount; bay++) {
      const proposed={bay,row,tier,containerSize:s};
      if (slotKeys(proposed,block).every(k=>!occupied.has(k))) { slot=proposed; break; }
    }
    if (!slot) throw invalid("Not enough compatible free slots in the selected block. No containers were changed.",409);
    slotKeys(slot,block).forEach(k=>occupied.add(k)); used+=units(s,size);
    plan.push({record,...slot,slotNumber:`${block.code}-B${slot.bay}-R${slot.row}-T${slot.tier}`});
  }
  return {plan,used};
}
function assertActionRecord(record, source, action, sourceBlock, destination) {
  const r=rules[source];
  if (!record || !r || !id(record.yard)) throw invalid("A container is unavailable or has no receiving yard.",409);
  const stored = record.status===r.stored;
  const waiting = record.status===r.waiting;
  if (action === "add") {
    if (!(waiting || (stored && record.storageMonitoringAssigned===false)) || id(record.yard)!==id(destination.yard)) throw invalid("Select eligible containers from the destination yard. Use Change Location for cross-yard transfers.",409);
  } else {
    if (!stored || record.storageMonitoringAssigned===false || id(record[r.block])!==id(sourceBlock) || (source === "booking" && ["payment_submitted","payment_under_review","additional_payment_required"].includes(record.billingStatus))) throw invalid("A container is no longer in the selected source block, or is in a billing / Gate-Out workflow. Refresh and try again.",409);
  }
  if (action==="move" && id(destination.block)===id(sourceBlock)) throw invalid("Choose a different destination block.");
}
module.exports={rules,id,width,units,slotKeys,allocate,assertActionRecord};
