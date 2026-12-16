"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict"), fs=require("node:fs"),vm=require("node:vm"),path=require("node:path");
const {paymentHistoryRange}=require("../utils/paymentHistoryRange.js");
const iso=r=>[r.$gte.toISOString(),r.$lt.toISOString()];
test("payment history filters use inclusive Philippine dates and Monday weeks",()=>{
 assert.deepEqual(iso(paymentHistoryRange({period:"daily",date:"2026-12-16"})),["2026-12-15T16:00:00.000Z","2026-12-16T16:00:00.000Z"]);
 assert.deepEqual(iso(paymentHistoryRange({period:"weekly",date:"2026-12-16"})),["2026-12-13T16:00:00.000Z","2026-12-20T16:00:00.000Z"]);
 assert.deepEqual(iso(paymentHistoryRange({period:"monthly",date:"2024-02-16"})),["2024-01-31T16:00:00.000Z","2024-02-29T16:00:00.000Z"]);
 assert.deepEqual(iso(paymentHistoryRange({period:"yearly",date:"2026-12-16"})),["2025-12-31T16:00:00.000Z","2026-12-31T16:00:00.000Z"]);
 assert.deepEqual(iso(paymentHistoryRange({period:"custom",startDate:"2026-12-15",endDate:"2026-12-16"})),["2026-12-14T16:00:00.000Z","2026-12-16T16:00:00.000Z"]);
 for(const q of [{period:"daily",date:"2026-02-30"},{period:"custom",startDate:"2026-12-16",endDate:"2026-12-15"},{period:{$ne:null}}])assert.throws(()=>paymentHistoryRange(q),{statusCode:400});
 assert.equal(paymentHistoryRange({period:"all"}),null);
});
test("payment history summary facet is unpaginated and export shares the filtered pipeline",async()=>{
 const captured=[], rows=[{_id:"a",bookingReference:"=formula",effectiveAmount:100,effectiveStage:"gate_in",transactionEntry:{amount:100,paymentStage:"gate_in",paymentDate:new Date("2026-12-16")}}];
 const model={aggregate(pipeline){captured.push(pipeline);return {allowDiskUse(){return this;},then(resolve){resolve([{data:rows,meta:[{total:50}],summary:[{totalRevenue:1000,gateInRevenue:250,gateOutRevenue:750}]}]);},cursor(){return {async *[Symbol.asyncIterator](){yield* rows;},async close(){}};}};}};
 const exported={};vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../controllers/transactionController.js"),"utf8"),{exports:exported,require:n=>n.includes("/models/")?{default:model}:n.endsWith("/yardAccess.js")?{yardFilter:()=>({yard:"authorized-yard"})}:require(path.resolve(__dirname,n)),Date,URLSearchParams,console});
 let data,csv="";const query={period:"daily",date:"2026-12-16",page:"2",limit:"1",paymentType:"cash"};
 await exported.listPaymentHistory({query},{setHeader(){},json(v){data=v;}});
 await exported.exportPaymentHistory({query},{setHeader(){},write(v){csv+=v;return true;},end(){}});
 assert.equal(data.summary.totalRevenue,1000);assert.equal(data.pagination.total,50);
 assert.equal(JSON.stringify(captured[0].slice(0,-1)),JSON.stringify(captured[1]));
 assert.match(JSON.stringify(captured[0]),/effectivePaymentDate/);assert.match(JSON.stringify(captured[1][0]),/authorized-yard/);assert.match(csv,/'=formula/);assert.match(csv,/"Gate-In Revenue","100.00"/);
});
