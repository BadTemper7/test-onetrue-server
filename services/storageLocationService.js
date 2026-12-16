"use strict";
const mongoose = require("mongoose");
const { invalid, parseYardId } = require("./yardScope.js");
const { activeAssignments, yardFilter } = require("./yardAccess.js");
const { rules,id,units,allocate,assertActionRecord } = require("./storageLocationPlan.js");
const Model = name => require(`../models/${name}.js`).default;
const O = value => new mongoose.Types.ObjectId(value);
const terminal = ["rejected","cancelled","completed_gate_out_done"];
const allowedIds = async user => (await activeAssignments(user)).map(O);
const locations = async (req,res) => {
  const ids = await allowedIds(req.user);
  const areas = await Model("YardArea").collection.find({yard:{$in:ids}},{projection:{name:1,code:1,yard:1,status:1,isCongestionArea:1}}).toArray();
  const blocks = await Model("YardBlock").collection.find({area:{$in:areas.map(a=>a._id)}},{projection:{name:1,code:1,area:1,status:1,containerSize:1,bayCount:1,rowCount:1,tierCount:1}}).toArray();
  return res.json({success:true,areas:areas.map(a=>({id:id(a),yardId:id(a.yard),name:a.name,code:a.code,status:a.status,isCongestionArea:Boolean(a.isCongestionArea)})),blocks:blocks.map(b=>({id:id(b),areaId:id(b.area),name:b.name,code:b.code,status:b.status,containerSize:b.containerSize,bayCount:b.bayCount,rowCount:b.rowCount,tierCount:b.tierCount}))});
};
async function blockOccupants(block,session,excluded = new Set()) {
  // Use exact block IDs; no cross-yard scope bypass except for blocks already
  // verified against authorized yard IDs. Include reservations from old workflows.
  const bookings=await Model("Booking").collection.find({assignedBlock:block._id,status:{$nin:terminal}},{session,projection:{containerSize:1,assignedBay:1,assignedRow:1,assignedTier:1}}).toArray();
  const legacy=await Model("InventoryContainer").collection.find({block:block._id,status:{$ne:"released"}},{session,projection:{containerSize:1,bay:1,row:1,tier:1}}).toArray();
  const pre=await Model("PreAdvice").collection.find({plannedBlock:block._id,status:"confirmed"},{session,projection:{containerSize:1,plannedBay:1,plannedRow:1,plannedTier:1}}).toArray();
  return [...bookings.filter(r=>!excluded.has(`booking:${id(r)}`)).map(r=>({...r,bay:r.assignedBay,row:r.assignedRow,tier:r.assignedTier})),...legacy.filter(r=>!excluded.has(`legacy:${id(r)}`)),...pre.map(r=>({...r,bay:r.plannedBay,row:r.plannedRow,tier:r.plannedTier}))];
}
const readBlock = async (raw,allowed,session) => {
  const key=parseYardId(raw); if(!key)throw invalid("Select a block.");
  const block=await Model("YardBlock").collection.findOne({_id:O(key)},{session});
  const area=block&&await Model("YardArea").collection.findOne({_id:block.area,yard:{$in:allowed}},{session});
  if(!block||!area||!await Model("Yard").collection.findOne({_id:area.yard,status:"active",removedAt:null},{session}))throw invalid("Block is outside your authorized yards or no longer exists.",403);
  return {block,area,yard:area.yard};
};
async function bulk(req,res) {
  const {action,containers,confirm,sourceBlockId,sourceAreaId,sourceYardId,destinationBlockId,coordinates}=req.body||{};
  if(!["add","remove","move"].includes(action)||confirm!==true||!Array.isArray(containers)||!containers.length||containers.length>500) throw invalid("Confirm a bulk action with 1–500 selected containers.");
  if (coordinates != null && (action !== "add" || containers.length !== 1 || typeof coordinates !== "object" || Array.isArray(coordinates))) throw invalid("Manual coordinates require one container being added.");
  const sourceYard = parseYardId(sourceYardId), sourceArea = parseYardId(sourceAreaId);
  const seen=new Set(), selection=[];
  for(const entry of containers){
    const source=entry?.source==="pre_advice"?"legacy":entry?.source;
    if(!["booking","legacy"].includes(source)||!entry?.id||!parseYardId(entry.id))throw invalid("Invalid container selection.");
    const key=`${source}:${entry.id.toLowerCase()}`; if(seen.has(key))throw invalid("Duplicate container selection."); seen.add(key); selection.push({source,_id:O(entry.id)});
  }
  const allowed=await allowedIds(req.user);
  const sourceScope=yardFilter();
  const session=await mongoose.startSession();
  let affected=[];
  try {
    await session.withTransaction(async()=>{
      affected=[];
      const source=action==="add"||!sourceBlockId?null:await readBlock(sourceBlockId,allowed,session);
      if(action!=="add"&&!source&&!sourceYard) throw invalid("Select a source yard.");
      const destination=action==="remove"?null:await readBlock(destinationBlockId,allowed,session);
      if(destination&&(destination.block.status!=="active"||destination.area.status!=="active"))throw invalid("Choose an active destination block.",409);
      // Source queries enforce both the request's global yard and active assignments.
      const records=[];
      for(const group of ["booking","legacy"]){
        const ids=selection.filter(r=>r.source===group).map(r=>r._id); if(!ids.length)continue;
        const model=Model(group==="booking"?"Booking":"InventoryContainer");
        const rows=await model.collection.find({$and:[{_id:{$in:ids},yard:{$in:allowed}},sourceScope]},{session}).toArray();
        if(rows.length!==ids.length)throw invalid("A selected container is not accessible in the current yard.",403);
        for(const row of rows){
          if(sourceYard && id(row.yard)!==sourceYard) throw invalid("Container is outside the selected source yard.",403);
          if(sourceArea && id(row[rules[group].area])!==sourceArea) throw invalid("Container is outside the selected source area.",409);
          const actualSource = action==="add"?null:await readBlock(id(row[rules[group].block]),allowed,session);
          if(actualSource && (id(actualSource.yard)!==id(row.yard) || (sourceArea && id(actualSource.area)!==sourceArea))) throw invalid("Source location changed.",409);
          assertActionRecord(row,group,action,source?.block._id||actualSource?.block._id,destination&&{yard:destination.yard,block:destination.block._id});
          records.push({...row,source:group});
        }
      }
      // Serialize batches that touch the same block and detect concurrent layout changes.
      const touched=new Map();
      for(const r of records){const b=id(r[rules[r.source].block]); if(b&&!touched.has(b)){const x=await readBlock(b,allowed,session); if(id(x.yard)!==id(r.yard))throw invalid("Existing block and yard do not match; reconcile the record before moving it.",409); touched.set(b,x);}}
      if(destination)touched.set(id(destination.block),destination);
      for(const {block,area,yard} of [...touched.values()].sort((a,b)=>id(a.block).localeCompare(id(b.block)))){
        for(const [name,filter] of [["Yard",{_id:yard,status:"active",removedAt:null}],["YardArea",{_id:area._id,yard}],["YardBlock",{_id:block._id,area:area._id}]]){
          const locked=await Model(name).collection.updateOne(filter,{$inc:{storageAssignmentRevision:1}},{session});
          if(locked.matchedCount!==1)throw invalid("The selected yard or block changed. Refresh and retry.",409);
        }
      }
      const exclude=new Set(records.map(r=>`${r.source}:${id(r)}`));
      let plan=[];
      if(destination){
        const occupants=await blockOccupants(destination.block,session,exclude);
        plan=allocate(destination.block,occupants,records,coordinates).plan;
        const areaUsedTeu=async area=>{
          const {STORED_BOOKING_STATUSES,STORED_LEGACY_STATUSES}=require("../utils/storageOccupancy.js");
          const bookings=await Model("Booking").collection.find({assignedArea:area._id,status:{$in:STORED_BOOKING_STATUSES},storageMonitoringAssigned:{$ne:false}},{session,projection:{containerSize:1}}).toArray();
          const legacy=await Model("InventoryContainer").collection.find({area:area._id,status:{$in:STORED_LEGACY_STATUSES},storageMonitoringAssigned:{$ne:false}},{session,projection:{containerSize:1}}).toArray();
          return [...bookings.filter(r=>!exclude.has("booking:"+id(r))),...legacy.filter(r=>!exclude.has("legacy:"+id(r)))].reduce((sum,r)=>sum+Number(r.containerSize)/20,0);
        };
        if (destination.area.utilizationCapacityTeu != null) {
          const used=await areaUsedTeu(destination.area)+records.reduce((sum,r)=>sum+Number(r.containerSize)/20,0);
          if(!Number.isFinite(used)||used>destination.area.utilizationCapacityTeu) throw invalid("The selected area would exceed its configured TEU capacity limit.",409);
        }
        // Congestion charging belongs to the physical assignment. Do not silently
        // create a charge in a regular area or remove a previously incurred charge.
        if(destination.area.isCongestionArea){
          const regularAreas=await Model("YardArea").collection.find({yard:destination.yard,status:"active",isCongestionArea:{$ne:true}},{session,projection:{_id:1,utilizationCapacityTeu:1}}).toArray();
          const regularBlocks=await Model("YardBlock").collection.find({area:{$in:regularAreas.map(a=>a._id)},status:"active"},{session}).toArray();
          const freeTeu=new Map();
          for(const area of regularAreas)if(area.utilizationCapacityTeu!=null)freeTeu.set(id(area),area.utilizationCapacityTeu-await areaUsedTeu(area));
          for(const b of regularBlocks){
            const occ=await blockOccupants(b,session,exclude);
            for(const r of records){if(freeTeu.has(id(b.area))&&freeTeu.get(id(b.area))<Number(r.containerSize)/20)continue;let fits=false;try{allocate(b,occ,[r]);fits=true;}catch(e){if(e.statusCode!==409)throw e;}if(fits)throw invalid("Regular yard capacity is available. Select a regular block before using congestion storage.",409);}
          }
        }
      }
      const slots=new Map(plan.map(p=>[`${p.record.source}:${id(p.record)}`,p]));
      const now=new Date();
      for(const record of records){
        const r=rules[record.source], p=slots.get(`${record.source}:${id(record)}`), booking=record.source==="booking";
        const model=Model(booking?"Booking":"InventoryContainer");
        const set={storageMonitoringAssigned:action!=="remove",[r.area]:p?destination.area._id:null,[r.block]:p?destination.block._id:null,[r.bay]:p?.bay||1,[r.row]:p?.row||1,[r.tier]:p?.tier||1,[r.slot]:p?.slotNumber||"",assignedAt:p?now:null,assignedBy:p?req.user._id:null,status:p?r.stored:r.waiting,updatedAt:now};
        if(p)set.yard=destination.yard;
        if(booking&&p){set.storedAt=record.storedAt||now;set.storedBy=record.storedBy||req.user._id;set.storageStartDate=record.storageStartDate||record.inDate||now;}
        if(booking&&p&&destination.area.isCongestionArea&&!(record.additionalBillingCharges||[]).some(c=>c.source==="congestion_surcharge")){
          const rate=await Model("BillingRate").findOne({status:"active",rateType:record.rateType==="international"?"international":"local",effectiveDate:{$lte:now},billingScope:"display_only",containerSize:String(record.containerSize),$or:[{chargeCode:`CONGESTION_${record.containerSize}`},{description:{$regex:"congestion",$options:"i"}}]}).sort({effectiveDate:-1}).session(session).lean();
          if(!rate)throw invalid("Configure an active congestion surcharge rate before assigning to this block.",409);
          set.additionalBillingCharges=[...(record.additionalBillingCharges||[]),{_id:new mongoose.Types.ObjectId(),rate:rate._id,chargeCode:rate.chargeCode,source:"congestion_surcharge",description:rate.description||"Congestion Surcharge",quantity:1,rateAmount:rate.rateAmount,amount:rate.rateAmount,notes:"Applied during Storage Monitoring assignment.",addedBy:req.user._id,addedAt:now}];
        }
        const event={action,changedAt:now,changedBy:req.user._id,fromStoredAt:action==="add"?null:(booking?record.storedAt:record.assignedAt)||null,fromYard:record.yard,toYard:set.yard||record.yard,fromBlock:record[r.block]||null,toBlock:set[r.block],fromSlot:record[r.slot]||"",toSlot:set[r.slot]};
        const push={storageLocationHistory:event};
        if(booking)push.statusHistory={_id:new mongoose.Types.ObjectId(),status:set.status,billingStatus:record.billingStatus,remarks:p?`Storage ${action}: ${p.slotNumber} (${id(destination.yard)}).`:`Storage location unassigned; container remains in yard custody.`,changedBy:req.user._id,changedAt:now};
        // Native write is deliberate: yard is normally immutable. Authorization,
        // source selection, active destination, and status are validated above.
        const result=await model.collection.updateOne({_id:record._id,yard:record.yard,status:record.status},{$set:set,$push:push},{session});
        if(result.matchedCount!==1)throw invalid("A container changed during this operation. Refresh and retry.",409);
        affected.push({client:record.client,source:record.source});
      }
      for(const {block:b} of touched.values()){
        const occupancy=await blockOccupants(b,session);
        const occupiedSlots=occupancy.reduce((sum,r)=>sum+units(r.containerSize,b.containerSize),0);
        await Model("YardBlock").collection.updateOne({_id:b._id},{$set:{occupiedSlots}},{session});
      }
    });
  }finally{await session.endSession();}
  const socket=require("../socket/socket.js");
  for(const event of ["storage:membership_changed","inventory:updated","yard:storage_changed","booking:storage_changed"])socket.emitToAdmins(event,{});
  for(const client of new Set(affected.map(r=>id(r.client)).filter(Boolean)))socket.emitToUser(client,"booking:storage_changed",{});
  return res.json({success:true,changed:affected.length,message:`${affected.length} container(s) ${action==="add"?"assigned to storage":action==="remove"?"unassigned from storage":"moved to the selected block"}.`});
}
module.exports={locations,bulk};
