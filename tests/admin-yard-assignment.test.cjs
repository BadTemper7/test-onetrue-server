"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const scope = require("../services/yardScope.js");
const A = "507f1f77bcf86cd799439012", B = "507f1f77bcf86cd799439013";
const yard = id => ({_id:id, name:id===A?"Main Yard":"Second Yard", code:id===A?"MAIN":"SECOND",status:"active"});
const response = () => ({code:200,status(code){this.code=code;return this},json(body){this.body=body;return this}});
const payload = {containerNumber:"CONT1234567",containerSize:20,containerType:"dry",containerLoadStatus:"laden",rateType:"local",shippingLine:"Sample",truckPlateNumber:"SAMPLE",driverName:"Sample",weight:20,inDate:"2026-12-10T00:00:00.000Z"};
const chain = value => ({select:async()=>value,then(resolve,reject){return Promise.resolve(value).then(resolve,reject)}});
function harness(){
 let booking, saved, created; const alerts=[],events=[],notices=[];
 const areas={a:{_id:"a",yard:A,status:"active",name:"Alpha"},b:{_id:"b",yard:B,status:"active",name:"Bravo"}};
 const blocks={a1:{_id:"a1",area:"a",status:"active",code:"A1",bayCount:4,rowCount:2,tierCount:2,containerSize:20,teuSlots:16},b1:{_id:"b1",area:"b",status:"active",code:"B1",bayCount:4,rowCount:2,tierCount:2,containerSize:20,teuSlots:16}};
 const Yard={findOne:async q=>[A,B].includes(q._id)?yard(q._id):null};
 const Booking={countDocuments:async()=>0,findOne:async q=>typeof q._id==="string"&&q._id===booking?._id?booking:null,findById:async()=>booking,find:()=>chain([]),create:async data=>{created={...data};booking={_id:"booking",additionalBillingCharges:[],...data,async save(){saved={yard:scope.yardIdOf(this.yard),status:this.status,assignedArea:this.assignedArea,assignedBlock:this.assignedBlock}},async populate(field){if(field==="yard"&&typeof this.yard==="string")this.yard=yard(this.yard);return this}};return booking}};
 const mocks={
  "../models/Booking.js":Booking,
  "../models/InventoryContainer.js":{findOne:async()=>null,find:()=>chain([])},
  "../models/PreAdvice.js":{find:()=>chain([])},
  "../models/YardArea.js":{findById:async id=>areas[id]},
  "../models/YardBlock.js":{findById:id=>chain(blocks[id]),findByIdAndUpdate:async()=>{}},
  "../utils/localFileStorage.js":{saveUploadedFile:async()=>({url:"/documents/test.pdf",publicId:"test.pdf"})},
  "../socket/socket.js":{emitToAdmins:(...args)=>events.push(args),emitToUser:(...args)=>events.push(args)},
  "../utils/bookingNumber.js":{buildBookingNumber:async()=>"OTLI-1"},
  "../utils/notificationService.js":{createClientNotification:async n=>notices.push(n)},
  "../utils/bookingRealtime.js":{persistBookingRequestAlerts:async (event)=>alerts.push(event)},
  "../services/yardScope.js":{...scope,resolveNewYard:raw=>scope.resolveNewYard(raw,Yard),resolveApprovalYard:input=>scope.resolveApprovalYard(input,Yard)},
 };
 const filename=path.resolve(__dirname,"../controllers/bookingController.js");
 const mod=new Module(filename,module);mod.filename=filename;mod.paths=module.paths;
 const original=mod.require.bind(mod);
 mod.require=name=>Object.hasOwn(mocks,name)?mocks[name]:name.startsWith("../models/")?{}:original(name);
 mod._compile(fs.readFileSync(filename,"utf8"),filename);
 mod.exports.computeBookingBilling=async()=>({total:0,hasMatchedRates:true});
 return {api:mod.exports,alerts,events,notices,get booking(){return booking},get created(){return created},get saved(){return saved}};
}
async function submit(h,extra={}){const r=response();await h.api.createClientBooking({user:{_id:"client"},body:{...payload,...extra},files:{deliveryOrder:[{originalname:"test.pdf",mimetype:"application/pdf",size:1}]}},r);return r}
function approve(h,body){return h.api.approveBooking({params:{id:"booking"},user:{_id:"admin"},body:{bay:1,row:1,tier:1,...body}},response())}
test("clients can submit without yard and cannot override it in the request",async()=>{
 for(const extra of [{},{yardId:B},{yardId:{$ne:null}}]){const h=harness();const r=await submit(h,extra);assert.equal(r.code,201);assert.equal(h.created.yard,null);assert.equal(r.body.booking.yardId,"");assert.deepEqual(h.alerts,["booking:submitted"]);}
});
test("admin chooses a yard at approval; cross-yard areas or blocks and later cross-yard changes are rejected",async()=>{
 const h=harness();await submit(h);
 let r=await approve(h,{yardId:A,areaId:"b",blockId:"b1"});assert.equal(r.code,409);assert.equal(h.saved,undefined);
 r=await approve(h,{yardId:B,areaId:"b",blockId:"a1"});assert.equal(r.code,404);assert.equal(h.saved,undefined);
 r=await approve(h,{yardId:B,areaId:"b",blockId:"b1"});assert.equal(r.code,200);assert.equal(h.saved.yard,B);assert.equal(h.saved.assignedArea,"b");assert.equal(r.body.booking.yardName,"Second Yard");assert.ok(h.notices.at(-1).message.includes("Second Yard"));assert.ok(h.events.some(e=>e[0]==="client"&&e[1]==="booking:approved"));
 r=await approve(h,{yardId:A,areaId:"a",blockId:"a1"});assert.equal(r.code,409);assert.equal(h.saved.yard,B);
});
test("old admin callers can derive the destination from a selected area; resubmission clears the previous provisional yard",async()=>{
 const h=harness();await submit(h);const approved=await approve(h,{areaId:"a",blockId:"a1"});assert.equal(approved.code,200);assert.equal(h.saved.yard,A);
 h.booking.status="rejected";h.booking.assignedArea=null;h.booking.assignedBlock=null;
 const r=response();await h.api.resubmitClientBooking({params:{id:"booking"},user:{_id:"client"},body:{...payload,yardId:B}},r);assert.equal(r.code,200);assert.equal(h.saved.yard,"");assert.equal(h.booking.yard,null);assert.equal(h.booking.status,"pending_admin_approval");assert.ok(h.alerts.includes("booking:resubmitted"));
});
