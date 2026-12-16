"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listPaymentHistory = void 0;
const {paymentHistoryRange,emptySummary}=require("../utils/paymentHistoryRange.js");
const {yardFilter}=require("../services/yardAccess.js");
const {csvLine}=require("../utils/reportCsv.js");
const Booking_js_1 = require("../models/Booking.js");

const normalizeRateType = (value) => String(value || "").trim().toLowerCase() === "international" ? "international" : "local";

const buildTransaction = (booking, payment = null, index = 0) => ({
    id: payment?._id ? `${booking._id}-${payment._id}` : String(booking._id),
    paymentStage: payment?.paymentStage || (booking.loloPaymentStage === "gate_in" ? "gate_in" : "gate_out"),
    bookingId: String(booking._id),
    bookingReference: booking.bookingReference,
    recordSource: booking.recordSource || "client_booking",
    legacyRegistrationNumber: booking.legacyRegistrationNumber || "",
    containerNumber: booking.containerNumber,
    containerSize: Number(booking.containerSize) || 20,
    containerType: booking.containerType || "",
    containerLoadStatus: booking.containerLoadStatus || "empty",
    rateType: normalizeRateType(booking.rateType),
    clientName: booking.client?.companyName || booking.client?.name || booking.client?.email || "Unknown Client",
    clientEmail: booking.client?.email || "",
    status: booking.status,
    billingStatus: booking.billingStatus,
    subtotal: Number(payment?.subtotal ?? booking.billingSubtotal) || 0,
    isVatApplicable: payment?.isVatApplicable ?? booking.isVatApplicable ?? true,
    vatRate: Number(payment?.vatRate ?? booking.vatRate) || 0,
    vatAmount: Number(payment?.vatAmount ?? booking.vatAmount) || 0,
    total: Number(payment?.amount ?? (Number(booking.approvedPaymentAmount)>0?booking.approvedPaymentAmount:Number(booking.paymentAmount)>0?booking.paymentAmount:booking.billingTotal)) || 0,
    grossBillingTotal: Number(payment?.grossTotal ?? booking.billingTotal) || 0,
    approvedPaymentAmount: Number(booking.approvedPaymentAmount) || 0,
    paymentCreditAmount: Number(booking.paymentCreditAmount) || 0,
    paymentBalanceDue: Number(booking.paymentBalanceDue) || 0,
    paymentApplicationStatus: booking.paymentApplicationStatus || "none",
    paymentType: payment?.paymentTypeSnapshot?.name || payment?.paymentTypeSnapshot?.type || booking.paymentTypeSnapshot?.name || booking.paymentTypeSnapshot?.type || "Unknown",
    paymentTypeCategory: payment?.paymentTypeSnapshot?.type || booking.paymentTypeSnapshot?.type || "",
    paymentReferenceNumber: payment?.referenceNumber || booking.paymentReferenceNumber || "",
    paymentDate: payment?.paymentDate || payment?.approvedAt || booking.paymentDate || booking.paymentReviewedAt || booking.updatedAt,
    receiptNumber: payment?.receiptNumber || booking.receiptNumber || "",
    receiptType: payment?.receiptType || booking.receiptType || (booking.isVatApplicable === false ? "acknowledgement_receipt" : "official_receipt"),
    receiptGeneratedAt: payment?.approvedAt || booking.receiptGeneratedAt || null,
    cashReceived: Number(payment?.cashReceived ?? booking.cashReceived) || 0,
    changeAmount: Number(payment?.changeAmount ?? booking.changeAmount) || 0,
    source: payment?.source || (booking.paymentTypeSnapshot?.type === "cash" ? "cash" : "legacy"),
    sequence: index + 1,
    lineItems: payment?.lineItems?.length ? payment.lineItems : (booking.billingLineItems || []),
});

const buildBaseMatch = (query) => {
    const match = {
        $or: [
            { billingStatus: "paid_approved" },
            { status: "completed_gate_out_done" },
            { approvedPaymentAmount: { $gt: 0 } },
            { "paymentTransactions.0": { $exists: true } },
        ],
    };
    const loadStatus = String(query.loadStatus || "").toLowerCase();
    const rateType = String(query.rateType || "").toLowerCase();
    if (["empty", "laden"].includes(loadStatus)) match.containerLoadStatus = loadStatus;
    if (["local", "international"].includes(rateType)) match.rateType = rateType;
    return match;
};

const loadPaymentHistory = async (req, res, exporting=false) => {
    const page = Math.max(Math.floor(Number(req.query.page) || 1), 1);
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit || req.query.pageSize) || 10), 1), 100);
    const skip = (page - 1) * limit;
    const match = buildBaseMatch(req.query);
    const paymentType = String(req.query.paymentType || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim();
    const postMatch = {};
    const dateRange=paymentHistoryRange(req.query);
    if(dateRange)postMatch.effectivePaymentDate=dateRange;

    if (paymentType && paymentType !== "all") postMatch.effectivePaymentType = paymentType;
    if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(escaped, "i");
        postMatch.$or = [
            { bookingReference: pattern },
            { containerNumber: pattern },
            { paymentReferenceNumber: pattern },
            { "transactionEntry.referenceNumber": pattern },
            { "transactionEntry.receiptNumber": pattern },
            { "client.name": pattern },
            { "client.companyName": pattern },
            { "client.email": pattern },
        ];
    }

    let scope=yardFilter();
    // Super-admin All Yards is the active directory; detached records remain
    // accessible using the existing explicit unassigned scope.
    if(req.user && !Object.hasOwn(scope,"yard")){
      const yards=await require("../models/Yard.js").default.find({status:"active",removedAt:null}).select("_id").lean();
      scope={yard:{$in:yards.map(y=>y._id)}};
    }
    const pipeline = [
            { $match: { $and:[match,scope] } },
            { $unwind: { path: "$paymentTransactions", preserveNullAndEmptyArrays: true } },
            { $set: { transactionEntry: { $ifNull: ["$paymentTransactions", null] } } },
            { $lookup: { from: "users", localField: "client", foreignField: "_id", as: "clientDoc" } },
            { $set: {
                client: { $arrayElemAt: ["$clientDoc", 0] },
                effectivePaymentType: {
                    $toLower: { $ifNull: ["$paymentTransactions.paymentTypeSnapshot.type", { $ifNull: ["$paymentTypeSnapshot.type", "unknown"] }] },
                },
                effectivePaymentDate: {
                    $ifNull: ["$paymentTransactions.paymentDate", {
                        $ifNull: ["$paymentTransactions.approvedAt", {
                            $ifNull: ["$paymentDate", { $ifNull: ["$paymentReviewedAt", "$updatedAt"] }],
                        }],
                    }],
                },
            } },
            ...(Object.keys(postMatch).length ? [{ $match: postMatch }] : []),
            { $sort: { effectivePaymentDate: -1, _id: -1, "transactionEntry._id": -1 } },
            { $set: {
              effectiveAmount: {$convert:{input:{$ifNull:["$transactionEntry.amount",{$cond:[{$gt:[{$ifNull:["$approvedPaymentAmount",0]},0]},"$approvedPaymentAmount",{$cond:[{$gt:[{$ifNull:["$paymentAmount",0]},0]},"$paymentAmount","$billingTotal"]}]}]},to:"double",onError:0,onNull:0}},
              effectiveStage: {$ifNull:["$transactionEntry.paymentStage",{$cond:[{$eq:["$loloPaymentStage","gate_in"]},"gate_in","gate_out"]}]}
            }},

        ];

    res.setHeader("Cache-Control","private, no-store");
    if(exporting){
      // Use the identical scoped, transaction-level query; stream rather than
      // returning just the current page or silently truncating a large export.
      const cursor=Booking_js_1.default.aggregate(pipeline).allowDiskUse(true).cursor({batchSize:200});
      const totals=emptySummary();
      try{
        res.setHeader("Content-Type","text/csv; charset=utf-8");
        res.setHeader("Content-Disposition",'attachment; filename="payment-history.csv"');
        res.setHeader("X-Content-Type-Options","nosniff");
        const write=async line=>{if(res.destroyed)throw new Error("Export disconnected");if(!res.write(line))await new Promise((resolve,reject)=>{const done=()=>{res.off("close",closed);resolve();};const closed=()=>{res.off("drain",done);reject(new Error("Export disconnected"));};res.once("drain",done);res.once("close",closed);});};
        await write("\uFEFF"+csvLine(["Booking","Container","Client","Payment date (UTC)","Stage","Payment type","Reference","Receipt","Amount (PHP)"]));
        for await(const row of cursor){
          const item=buildTransaction(row,row.transactionEntry||null);
          const amount=row.effectiveAmount;
          totals.totalRevenue+=amount;
          totals[row.effectiveStage==="gate_in"?"gateInRevenue":"gateOutRevenue"]+=amount;
          await write(csvLine([item.bookingReference,item.containerNumber,item.clientName,item.paymentDate?new Date(item.paymentDate).toISOString():"",item.paymentStage,item.paymentType,item.paymentReferenceNumber,item.receiptNumber,amount]));
        }
        await write(csvLine([])+csvLine(["Total Revenue",totals.totalRevenue.toFixed(2)])+csvLine(["Gate-In Revenue",totals.gateInRevenue.toFixed(2)])+csvLine(["Gate-Out Revenue",totals.gateOutRevenue.toFixed(2)]));
        return res.end();
      }finally{await cursor.close();}
    }
    pipeline.push({$facet:{
      data:[{$skip:skip},{$limit:limit}],
      meta:[{$count:"total"}],
      summary:[{$group:{_id:null,totalRevenue:{$sum:"$effectiveAmount"},gateInRevenue:{$sum:{$cond:[{$eq:["$effectiveStage","gate_in"]},"$effectiveAmount",0]}},gateOutRevenue:{$sum:{$cond:[{$ne:["$effectiveStage","gate_in"]},"$effectiveAmount",0]}}}}]
    }});
    const [result={data:[],meta:[],summary:[]}]=await Booking_js_1.default.aggregate(pipeline).allowDiskUse(true);
    const total=Number(result.meta?.[0]?.total)||0;
    const summary=emptySummary();
    for(const key of Object.keys(summary))summary[key]=Math.round(Number(result.summary?.[0]?.[key]||0)*100)/100;
    return res.json({success:true,transactions:(result.data||[]).map(row=>buildTransaction(row,row.transactionEntry||null)),summary,pagination:{page,currentPage:page,limit,perPage:limit,total,totalPages:Math.max(Math.ceil(total/limit),1)}});
};
exports.listPaymentHistory=(req,res)=>loadPaymentHistory(req,res);
exports.exportPaymentHistory=(req,res)=>loadPaymentHistory(req,res,true);
