"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm"),path=require("node:path");
const key=n=>String(n).padStart(24,"0");
const yard=key(1), other=key(2), a1=key(3), a2=key(4), b1=key(5), b2=key(6), b3=key(7), r1=key(8),r2=key(9);
const block=(id,area)=>({_id:id,area,status:"active",code:id,containerSize:20,bayCount:5,rowCount:1,tierCount:1,teuSlots:5});
const records=[{_id:r1,yard,status:"stored_in_assigned_area",assignedArea:a1,assignedBlock:b1,containerSize:20},{_id:r2,yard,status:"stored_in_assigned_area",assignedArea:a2,assignedBlock:b2,containerSize:40}];
const eq=(a,b)=>String(a)===String(b);
function setup(){
 const updates=[], matches=[];
 class ObjectId{constructor(v){this.v=v;}toString(){return this.v;}}
 const session={async withTransaction(cb){await cb();},async endSession(){}};
 const blocks=[block(b1,a1),block(b2,a2),block(b3,key(11))],areas=[{_id:a1,yard,status:"active"},{_id:a2,yard,status:"active"},{_id:key(11),yard:other,status:"active"}];
 const models={YardBlock:blocks,YardArea:areas,Yard:[{_id:yard,status:"active"}],Booking:records,InventoryContainer:[],PreAdvice:[]};
 const fake=name=>({collection:{
  async findOne(q){return (models[name]||[]).find(row=>eq(row._id,q._id)&&(!q.yard||q.yard.$in.some(v=>eq(v,row.yard))));},
  find(q){matches.push({name,q});return {async toArray(){if(name==="Booking"&&q.$and)return records.filter(row=>q.$and[0]._id.$in.some(v=>eq(v,row._id))&&q.$and[0].yard.$in.some(v=>eq(v,row.yard))&&eq(q.$and[1].yard,row.yard));return [];}};},
  async updateOne(q,update){updates.push({name,q,update});return {matchedCount:1};}
 }});
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../services/storageLocationService.js"),"utf8"),{module,require(n){if(n==="mongoose")return {Types:{ObjectId},startSession:async()=>session};if(n.includes("/models/"))return {default:fake(path.basename(n,".js"))};if(n==="./yardAccess.js")return {activeAssignments:async()=>[yard],yardFilter:()=>({yard:new ObjectId(yard)})};if(n.includes("socket.js"))return {emitToAdmins(){},emitToUser(){}};return require(path.resolve(__dirname,"../services",n));},Date,console});
 const body={action:"remove",confirm:true,sourceYardId:yard,containers:records.map(r=>({id:r._id,source:"booking"}))};
 return {bulk:module.exports.bulk,body,updates,matches};
}
test("All Areas removes containers in two distinct authorized blocks without deleting records",async()=>{
 const {bulk,body,updates,matches}=setup();let response;
 await bulk({body,user:{_id:key(99)}},{json(v){response=v;}});
 assert.equal(response.changed,2);
 const writes=updates.filter(v=>v.name==="Booking"&&v.update.$set);
 assert.equal(writes.length,2);assert.ok(writes.every(v=>v.update.$set.storageMonitoringAssigned===false&&v.update.$set.assignedBlock===null));
 assert.equal(String(matches.find(x=>x.name==="Booking"&&x.q.$and).q.$and[1].yard),yard);
});
test("source area mismatch, unauthorized destination and duplicate rows reject before mutation",async()=>{
 for(const alteration of [{sourceAreaId:a1},{action:"move",destinationBlockId:b3},{containers:[{id:r1,source:"booking"},{id:r1,source:"booking"}]}]){
  const {bulk,body,updates}=setup();
  await assert.rejects(()=>bulk({body:{...body,...alteration},user:{_id:key(99)}},{json(){}}));
  assert.equal(updates.length,0);
 }
});
test("read and write endpoints require appropriate module permissions",()=>{
 const routes=fs.readFileSync(path.join(__dirname,"../routes/adminRoutes.js"),"utf8");
 assert.match(routes,/\/storage-monitoring\/available"[^\n]+"storageMonitoring", "view"/);
 assert.match(routes,/\/storage-monitoring\/bulk"[^\n]+"storageMonitoring", "edit"/);
 assert.match(routes,/\/payments\/history\/export"[^\n]+"billing", "view"/);
});
