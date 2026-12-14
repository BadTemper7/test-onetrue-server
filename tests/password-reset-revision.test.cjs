"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm");
const src=fs.readFileSync(require.resolve("../services/clientPasswordReset.js"),"utf8");
function harness({exists=true,allowed=true,reject=false,configured=true}={}) {
 const calls=[],events=[],updates=[];const module={exports:{}};
 vm.runInNewContext(src,{module,process:{env:{JWT_SECRET:"test-secret"}},console:{warn(){}},require(n){
 if(n==="node:crypto")return require(n);
 if(n==="bcryptjs")return {};
 if(n==="../models/User.js")return {default:{exists:async()=>{calls.push("lookup");return exists},updateOne:async(q,u)=>{updates.push(u.$set);return {matchedCount:1}}}};
 if(n==="../config/mailer.js")return {getTransporter(){if(!configured)throw Error("missing config")},async sendPasswordResetOtpEmail(data){calls.push(data);if(reject)throw Object.assign(Error("rejected"),{code:"SMTP_REJECTED"})}};
 if(n==="../utils/registrationEmailLimit.js")return {getRegistrationEmailStatus:async()=>({allowed}),reserveRegistrationEmailSlot:async()=>"slot",startRegistrationEmailSend:async()=>{},finishRegistrationEmailSend:async d=>calls.push(d.outcome),releaseUnstartedRegistrationEmailSlot:async()=>{}};
 if(n==="../utils/registrationEmailHistory.js")return {classifySmtpFailure:()=>"smtp_rejected",recordEmailEventSafely:d=>events.push(d)};
 throw Error(n);
 }});
 const response={code:200,set(){},status(code){this.code=code;return this},json(body){this.body=body;return this}};
 return {calls,events,updates,response,run:()=>module.exports.forgotPassword({body:{email:"Registered@Example.com"}},response)};
}
test("registered client receives an eight digit code; only hash persists and SMTP acceptance is monitored",async()=>{const h=harness();await h.run();const message=h.calls.find(c=>c.to);assert.equal(message.to,"registered@example.com");assert.match(message.code,/^\d{8}$/);assert.equal(h.updates[0].passwordResetOtpHash.length,64);assert.notEqual(h.updates[0].passwordResetOtpHash,message.code);assert.ok(h.events.some(e=>e.flow==="password_reset"&&e.eventType==="smtp_accepted"));assert.equal(h.response.code,200);});
test("missing account has same public reply; definite SMTP rejection invalidates code",async()=>{const missing=harness({exists:false}),bad=harness({reject:true}),ok=harness();await Promise.all([missing.run(),bad.run(),ok.run()]);assert.equal(missing.response.body.message,ok.response.body.message);assert.equal(bad.response.body.message,ok.response.body.message);assert.equal(bad.updates.at(-1).passwordResetOtpHash,"");assert.ok(bad.events.some(e=>e.eventType==="smtp_rejected"));});
test("global SMTP config and quota errors are reported before any account lookup",async()=>{for(const [opts,code] of [[{configured:false},503],[{allowed:false},429]]){const h=harness(opts);await h.run();assert.equal(h.response.code,code);assert.ok(!h.calls.includes("lookup"));}});
