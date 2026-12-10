"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {parseYardId, yardScope, bookingYardScope, yardIdOf, assertSameYard, resolveNewYard, resolveApprovalYard, unassignedYardQuery, provisionalYardQuery} = require("../services/yardScope.js");
const A = "507f1f77bcf86cd799439012", B = "507f1f77bcf86cd799439013";
const model = rows => ({findOne: async ({_id,status}) => rows.find(y=>y._id===_id && y.status===status), find:({status})=>({limit:async n=>rows.filter(y=>y.status===status).slice(0,n)})});
const yard = (_id,status="active")=>({_id,status});
test("yard filter validates scalar IDs, never accepts Mongo operators",()=>{
 for(const value of [undefined,null,"","all"]) assert.deepEqual(yardScope(value),{});
 assert.equal(parseYardId(A.toUpperCase()),A);
 for(const value of ["bad",[A],{$ne:null},1]) assert.throws(()=>parseYardId(value),{statusCode:400});
 const scope=yardScope(A,class {constructor(id){this.id=id}}); assert.equal(scope.yard.id,A);
});
test("yard setup requires an explicit active yard when multiple sites exist",async()=>{
 assert.equal((await resolveNewYard(undefined,model([yard(A),yard(B,"inactive")])))._id,A);
 await assert.rejects(()=>resolveNewYard(undefined,model([yard(A),yard(B)])),{statusCode:400});
 await assert.rejects(()=>resolveNewYard(undefined,model([])),{statusCode:409});
 assert.equal((await resolveNewYard(B,model([yard(A),yard(B)])))._id,B);
 await assert.rejects(()=>resolveNewYard(B,model([yard(A),yard(B,"inactive")])),{statusCode:400});
});
test("slot assignment accepts own yard, rejects other yards and missing legacy assignments",()=>{
 assert.doesNotThrow(()=>assertSameYard({_id:A},A));
 assert.throws(()=>assertSameYard(A,B),{statusCode:409});
 assert.throws(()=>assertSameYard(null,A),{statusCode:409});
 assert.equal(yardIdOf({_id:A}),A);
});
function loadMaster({unassigned=false,duplicate=false}={}){
 let created, updated, queried, emitted=[];
 const Yard={find(q){queried=q;return {sort(){return this},lean:async()=>[{_id:A,name:"Main",code:"MAIN",status:"active"}]}},create:async data=>{if(duplicate)throw Object.assign(new Error("duplicate"),{code:11000});created=data;return {_id:B,...data}},findOneAndUpdate:async(filter,patch)=>{updated=patch;return {_id:filter._id,status:"active",...patch.$set}}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../controllers/yardMasterController.js"),"utf8"),{module,exports:module.exports,require(name){if(name==="mongoose")return {};if(name==="../services/yardAccess.js")return {assertYard(){},operationalModels:["YardArea","Booking","PreAdvice","InventoryContainer","GateInRecord","ReleaseReport"]};if(name==="../models/Yard.js")return {default:Yard}; if(name==="../services/yardScope.js")return require("../services/yardScope.js");if(name==="../socket/socket.js")return {emitToAdmins:(...args)=>emitted.push(args)};if(name.startsWith("../models/"))return {default:{exists:async()=>unassigned}};throw new Error(name)}});
 return {api:module.exports,get created(){return created},get updated(){return updated},get queried(){return queried},emitted};
}
const res=()=>({code:200,status(code){this.code=code;return this},json(data){this.data=data;return data}});
test("yard directory for assigned staff exposes only active assigned sites",async()=>{
 const master=loadMaster(), response=res(); await master.api.listYards({user:{userType:"admin",role:"staff",assignedYards:[A]}},response);
 assert.equal(master.queried.status,"active");assert.equal(master.queried._id.$in[0],A);assert.equal(response.data.yards[0].id,A);
});
test("yard creation requires legacy backfill and rejects duplicate codes",async()=>{
 const body={name:"North Yard",code:"north",address:"Manila"};
 const blocked=loadMaster({unassigned:true});await assert.rejects(()=>blocked.api.createYard({body},res()),{statusCode:409});assert.equal(blocked.created,undefined);
 await assert.rejects(()=>loadMaster({duplicate:true}).api.createYard({body},res()),{statusCode:409});
 const master=loadMaster(), response=res();await master.api.createYard({body},response);assert.equal(response.code,201);assert.equal(master.created.code,"NORTH");assert.equal(master.emitted[0][0],"yard:created");
});
test("yard update changes only descriptive details",async()=>{
 const master=loadMaster(), response=res();await master.api.updateYard({params:{id:A},body:{name:"New Main",code:"MAIN",status:"inactive",address:""}},response);
 assert.equal(master.updated.$set.name,"New Main");assert.equal(master.updated.$set.status,undefined);assert.equal(master.emitted[0][0],"yard:updated");
});

async function runMigration({apply=false,yards=[],unassigned=2,dangling=false,provisional=0}={}) {
 const writes=[], logs=[], knownNames=["YardArea","Booking","PreAdvice","GateInRecord","InventoryContainer","ReleaseReport"];
 let created=0;
 const models=Object.fromEntries(knownNames.map(name=>{
   let remaining=unassigned, pending=provisionalYardQuery(name)?provisional:0;
   return [name,{modelName:name,countDocuments:async query=>query.yard===null?remaining:(query.yard.$nin?(dangling?1:0):pending),collection:{createIndex:async()=>{},updateMany:async(query,patch)=>{writes.push({name,query,patch});if(patch.$set.yard===null){const modifiedCount=pending;pending=0;return {modifiedCount}}const modifiedCount=remaining;remaining=0;return {modifiedCount}}}}];
 }));
 const Yard={find:()=>({lean:async()=>yards}),collection:{createIndex:async()=>{}},create:async data=>{created++;return {_id:A,...data}}};
 const proc={argv:["node","migrate-yards.cjs",...(apply?["--apply"]:[])],env:{MONGODB_URI:"mock"},exitCode:0};
 await vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../scripts/migrate-yards.cjs"),"utf8"),{process:proc,console:{log:msg=>logs.push(msg),error:msg=>logs.push(msg)},require(name){if(name==="dotenv")return {config(){}};if(name==="mongoose")return {connect:async()=>{},disconnect:async()=>{}};if(name==="../models/Yard.js")return {default:Yard};if(name==="../services/yardScope.js")return require("../services/yardScope.js");const modelName=name.split("/").pop().replace(".js","");return {default:models[modelName]}}});
 return {writes,logs,created,exitCode:proc.exitCode};
}
test("migration dry run performs no writes; apply backfills six collections without modifying other fields",async()=>{
 const dry=await runMigration();assert.equal(dry.exitCode,0);assert.equal(dry.created,0);assert.equal(dry.writes.length,0);
 const applied=await runMigration({apply:true});assert.equal(applied.exitCode,0);assert.equal(applied.created,1);assert.equal(applied.writes.filter(w=>w.patch.$set.yard===A).length,6);
 for(const w of applied.writes){assert.equal(Object.keys(w.patch.$set).length,1); if(w.patch.$set.yard===A){assert.equal(w.query.yard,null);if(["Booking","PreAdvice"].includes(w.name))assert.ok(w.query.$nor);}else{assert.equal(w.patch.$set.yard,null);assert.ok(["Booking","PreAdvice"].includes(w.name));assert.ok(w.query.status);}}
});
test("migration refuses ambiguous multi-yard history or dangling references",async()=>{
 const ambiguous=await runMigration({apply:true,yards:[yard(A),yard(B)]});assert.equal(ambiguous.exitCode,1);assert.equal(ambiguous.writes.length,0);
 const dangling=await runMigration({apply:true,dangling:true});assert.equal(dangling.exitCode,1);assert.equal(dangling.created,0);assert.equal(dangling.writes.length,0);
});

test("initial admin approval derives the yard from the selected area and validates active status",async()=>{
 const yards=model([yard(A),yard(B)]);
 assert.equal((await resolveApprovalYard({areaYard:B,requestedYardId:B},yards))._id,B);
 assert.equal((await resolveApprovalYard({areaYard:A},yards))._id,A);
 await assert.rejects(()=>resolveApprovalYard({areaYard:B,requestedYardId:A},yards),{statusCode:409});
 await assert.rejects(()=>resolveApprovalYard({areaYard:B,lockedYard:A},yards),{statusCode:409});
 await assert.rejects(()=>resolveApprovalYard({areaYard:null},yards),{statusCode:409});
 await assert.rejects(()=>resolveApprovalYard({areaYard:B},model([yard(B,"inactive")])),{statusCode:400});
});
test("unassigned operations filter does not affect yard/report scope",()=>{
 assert.deepEqual(bookingYardScope("unassigned"),{yard:null});
 assert.throws(()=>yardScope("unassigned"),{statusCode:400});
 assert.deepEqual(require("../services/adminListFilters.js").buildAdminBookingQuery({yardId:"unassigned",status:"pending_admin_approval"}),{yard:null,status:"pending_admin_approval"});
});
test("migration can clear only provisional pending choices even after a second yard exists",async()=>{
 const m=await runMigration({apply:true,yards:[yard(A),yard(B)],unassigned:0,provisional:3});
 assert.equal(m.exitCode,0);assert.equal(m.created,0);assert.equal(m.writes.length,2);
 for(const w of m.writes){assert.equal(w.patch.$set.yard,null);assert.deepEqual(w.query,provisionalYardQuery(w.name));}
 assert.ok(unassignedYardQuery("Booking").$nor[0].status.$in.includes("pending_admin_approval"));
 assert.equal(unassignedYardQuery("Booking").$nor[0].assignedArea,null);
 assert.equal(unassignedYardQuery("Booking").$nor[0].assignedBlock,null);
 assert.deepEqual(unassignedYardQuery("ReleaseReport"),{yard:null,unassignedFromYard:null});
});
