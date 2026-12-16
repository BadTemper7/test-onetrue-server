"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {allocate,slotKeys,assertActionRecord}=require("../services/storageLocationPlan.js");
const block={code:"ALPHA",containerSize:20,bayCount:6,rowCount:1,tierCount:1,teuSlots:6};
test("batch allocation reserves separate slots, including adjacent bays for a 40ft container",()=>{
 const {plan,used}=allocate(block,[{bay:1,row:1,tier:1,containerSize:20}],[{_id:"a",containerSize:20},{_id:"b",containerSize:40},{_id:"c",containerSize:20}]);
 assert.equal(used,5);const slots=plan.flatMap(p=>slotKeys(p,block));assert.equal(new Set(slots).size,4);assert.ok(!slots.includes("1-1-1"));assert.ok(plan.every(p=>p.slotNumber.startsWith("ALPHA-")));
});
test("batch overflow and fragmented capacity reject before writes",()=>{
 assert.throws(()=>allocate(block,[],Array.from({length:4},()=>({containerSize:40}))),{statusCode:409});
 assert.throws(()=>allocate(block,[1,3,5].map(bay=>({bay,row:1,tier:1,containerSize:20})),[{containerSize:40}]),{statusCode:409});
});
test("add needs receiving yard, transfer needs exact source block and different destination",()=>{
 const waiting={yard:"A",status:"gate_in_approved"};const stored={yard:"A",status:"stored_in_assigned_area",assignedBlock:"ALPHA"};
 assert.doesNotThrow(()=>assertActionRecord(waiting,"booking","add",null,{yard:"A",block:"ALPHA"}));
 assert.throws(()=>assertActionRecord(waiting,"booking","add",null,{yard:"B",block:"BRAVO"}),{statusCode:409});
 assert.doesNotThrow(()=>assertActionRecord(stored,"booking","move","ALPHA",{yard:"B",block:"BRAVO"}));
 assert.throws(()=>assertActionRecord(stored,"booking","move","BRAVO",{yard:"A",block:"ALPHA"}),{statusCode:409});
 assert.throws(()=>assertActionRecord(stored,"booking","move","ALPHA",{yard:"A",block:"ALPHA"}),{statusCode:400});
 assert.doesNotThrow(()=>assertActionRecord(stored,"booking","remove","ALPHA",null));
});
test("billing review, release workflow, duplicate addition and legacy invalid state are blocked",()=>{
 const stored={yard:"A",status:"stored_in_assigned_area",assignedBlock:"ALPHA"};
 assert.throws(()=>assertActionRecord(stored,"booking","add",null,{yard:"A"}),{statusCode:409});
 for(const r of [{...stored,billingStatus:"payment_under_review"},{...stored,status:"gate_out_approved"},{...stored,storageMonitoringAssigned:false}])assert.throws(()=>assertActionRecord(r,"booking","remove","ALPHA",null),{statusCode:409});
 assert.doesNotThrow(()=>assertActionRecord({yard:"A",status:"awaiting_yard_assignment"},"legacy","add",null,{yard:"A"}));
 assert.throws(()=>assertActionRecord({yard:"A",status:"for_billing",block:"ALPHA"},"legacy","remove","ALPHA",null),{statusCode:409});
});
test("manual location uses exact coordinates and rejects bounds, overlap and invalid quantities",()=>{
 const r={_id:"one",containerSize:40};
 const chosen={bay:4,row:1,tier:1};
 assert.equal(allocate(block,[],[r],chosen).plan[0].slotNumber,"ALPHA-B4-R1-T1");
 assert.throws(()=>allocate(block,[{bay:5,row:1,tier:1,containerSize:20}],[r],chosen),{statusCode:409});
 for(const c of [{bay:6,row:1,tier:1},{bay:1.5,row:1,tier:1},{bay:1,row:0,tier:1},{bay:1,row:1,tier:2},{bay:"1",row:1,tier:1}])assert.throws(()=>allocate(block,[],[r],c),{statusCode:400});
 assert.throws(()=>allocate(block,[],[r,r],chosen),{statusCode:400});
});
