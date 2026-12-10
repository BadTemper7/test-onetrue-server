"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { membershipFilter } = require("../services/storageMembership.js");
const A = "507f1f77bcf86cd799439012", B = "507f1f77bcf86cd799439013";
function loadScope() {
  const mod = {exports:{}};
  const Yard = {find(q){return {select(){return this},async lean(){return [A,B].filter(id=>!q._id||q._id.$in.includes(id)).map(_id=>({_id}))}}}};
  vm.runInNewContext(fs.readFileSync(require.resolve("../services/yardAccess.js"),"utf8"),{module:mod,require(n){if(n==="mongoose")return {Types:{ObjectId:class{constructor(id){this.id=id}toString(){return this.id}}}};if(n==="../models/Yard.js")return {default:Yard};if(n==="./yardScope.js")return require("../services/yardScope.js");return require(n)}});
  return mod.exports;
}
function run(scope, user, yard, fn){return new Promise((resolve,reject)=>scope.yardAccess({user,method:"GET",path:"/bookings",query:{},get:()=>yard}, {}, err=>err?reject(err):Promise.resolve().then(fn).then(resolve,reject)));}
test("global scope intersects selected yard with assignments and guards destinations", async()=>{
  const scope=loadScope(), user={userType:"admin",role:"staff",assignedYards:[A]};
  await assert.rejects(run(scope,user,B,()=>{}),{statusCode:403});
  await run(scope,user,A,()=>{assert.equal(String(scope.yardFilter().yard),A);assert.doesNotThrow(()=>scope.assertYard(A));assert.throws(()=>scope.assertYard(B),{statusCode:403});});
});
test("All Yards never expands staff access and unassigned staff have an empty scope",async()=>{
  const scope=loadScope();
  await run(scope,{userType:"admin",role:"admin",assignedYards:[A,B]},"",()=>assert.equal(scope.yardFilter().yard.$in.map(String).join(","),`${A},${B}`));
  await run(scope,{userType:"admin",role:"staff",assignedYards:[]},"",()=>assert.equal(scope.yardFilter().yard.$in.length,0));
  await run(scope,{userType:"admin",role:"super_admin"},"",()=>assert.equal(Object.keys(scope.yardFilter()).length,0));
});
test("query middleware scopes direct record reads as well as lists",async()=>{
  const scope=loadScope(), hooks={};scope.applyYardAccess({pre(names,fn){for(const name of [].concat(names))hooks[name]=fn}});
  await run(scope,{userType:"admin",role:"staff",assignedYards:[A]},A,async()=>{
    let filter;await hooks.findOne.call({getFilter:()=>({_id:B}),setQuery:q=>filter=q});
    assert.equal(filter.$and[0]._id,B);assert.equal(String(filter.$and[1].yard),A);
    await assert.rejects(hooks.updateOne.call({getFilter:()=>({_id:A}),setQuery(){},getUpdate:()=>({$set:{yard:B}})}),{statusCode:403});
  });
});
test("storage membership filters keep preexisting stored records, allow explicit re-add, exclude releases",()=>{
  for(const source of ["booking","legacy"]){const active=membershipFilter(source), available=membershipFilter(source,true);assert.equal(active.$or[0].storageMonitoringAssigned.$ne,false);assert.equal(available.$or[0].storageMonitoringAssigned,false);assert.equal(active.$or[1].storageMonitoringAssigned,true);assert.equal(available.$or[1].storageMonitoringAssigned.$ne,true);assert.ok(!active.$or.flatMap(q=>q.status.$in).includes("released"));}
});
