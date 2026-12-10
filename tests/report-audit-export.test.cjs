"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm"), path = require("node:path");
test("audit export uses the same scoped query as list, streams all matching rows and escapes formulas",async()=>{
  const captured=[];let closed=false;
  const records=Array.from({length:125},(_,i)=>({createdAt:new Date("2026-12-01T00:00:00Z"),userName:"Ops",userEmail:"test@example.test",module:"yard",action:"edit",recordId:`record-${i}`,description:i===0?"=1+1":"updated"}));
  const model={find(q){captured.push(q);const chain={select:()=>chain,sort:()=>chain,skip:()=>chain,limit:()=>chain,lean:()=>chain,then:(r,j)=>Promise.resolve(records.slice(0,25)).then(r,j),cursor:()=>({async *[Symbol.asyncIterator](){yield* records;},close:async()=>{closed=true;}})};return chain;},countDocuments:async()=>125,distinct:async()=>["yard"]};
  const exported={};vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../controllers/auditController.js"),"utf8"),{exports:exported,require(name){if(name==="../models/AuditLog.js")return {default:model};if(name==="../services/yardAccess.js")return {yardFilter:()=>({yard:"yard-a"})};return require(path.resolve(__dirname,name));}});
  const req={query:{module:"yard",action:"edit",search:"a.b",page:2,limit:25}};let body="";let ended=false;
  await exported.listAuditLogs(req,{json(){}});
  await exported.exportAuditLogs(req,{setHeader(){},write(v){body+=v;return true;},end(){ended=true;}});
  assert.equal(captured.length,2);assert.equal(captured[0].yard,"yard-a");assert.equal(captured[1].yard,"yard-a");assert.equal(captured[0].$or[0].userName.source,captured[1].$or[0].userName.source);assert.equal(captured[1].module,"yard");assert.equal(captured[1].action,"edit");assert.equal((body.match(/record-\d+/g)||[]).length,125);assert.ok(body.includes("\"'=1+1\""));assert.ok(closed&&ended);
});
