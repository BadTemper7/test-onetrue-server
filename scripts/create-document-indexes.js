"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
(async () => {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI required.");
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    const specs = { User: ["documents.publicId"], PendingClient: ["documents.publicId"], PreAdvice: ["documents.publicId"], Booking: ["documents.publicId", "paymentProofs.publicId", "paymentTransactions.proofs.publicId", "paymentTypeSnapshot.qrUrl", "paymentTransactions.paymentTypeSnapshot.qrUrl"], PaymentType: ["qrPublicId"] };
    for (const [name, fields] of Object.entries(specs)) {
      const Model = require(`../models/${name}.js`).default;
      for (const field of fields) await Model.collection.createIndex({ [field]: 1 }, { sparse: true });
      console.log(`[index] ${name}: ${fields.length} ready`);
    }
  } finally { await mongoose.disconnect(); }
})().catch((error) => { console.error(`[index] ${error.name}`); process.exitCode = 1; });
