"use strict";
const {invalid}=require("../services/yardScope.js");
const DAY=86400000, OFFSET=8*3600000;
function parseDay(raw) {
  if(typeof raw!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(raw)||raw<"1970-01-01")throw invalid("Select a valid Philippine date.");
  const t=Date.parse(raw+"T00:00:00Z");
  if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,10)!==raw)throw invalid("Select a valid Philippine date.");
  return t;
}
function paymentHistoryRange(query,now=new Date()){
  const period=query.period??"all";
  if(!["all","daily","weekly","monthly","yearly","custom"].includes(period))throw invalid("Invalid payment history period.");
  if(period==="all")return null;
  let start,end;
  if(period==="custom"){start=parseDay(query.startDate);end=parseDay(query.endDate)+DAY;}
  else {
    start=parseDay(query.date??new Date(+now+OFFSET).toISOString().slice(0,10));
    const d=new Date(start),y=d.getUTCFullYear(),m=d.getUTCMonth();
    if(period==="daily")end=start+DAY;
    if(period==="weekly"){start-=((d.getUTCDay()+6)%7)*DAY;end=start+7*DAY;}
    if(period==="monthly"){start=Date.UTC(y,m,1);end=Date.UTC(y,m+1,1);}
    if(period==="yearly"){start=Date.UTC(y,0,1);end=Date.UTC(y+1,0,1);}
  }
  if(end<=start)throw invalid("End date must be on or after start date.");
  return {$gte:new Date(start-OFFSET),$lt:new Date(end-OFFSET)};
}
const emptySummary=()=>({totalRevenue:0,gateInRevenue:0,gateOutRevenue:0});
module.exports={paymentHistoryRange,emptySummary};
