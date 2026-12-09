"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
(async () => {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI required");
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, autoIndex: false });
  try {
    const Booking = require("../models/Booking.js").default;
    const Notification = require("../models/Notification.js").default;
    for (const [model, keys] of [[Booking, { updatedAt: -1, _id: -1 }], [Booking, { client: 1, updatedAt: -1, _id: -1 }], [Notification, { recipient: 1, updatedAt: -1, _id: -1 }]]) {
      const index = await model.collection.createIndex(keys);
      console.log(`[realtime-index] ${model.modelName}: ${index} ready`);
    }
  } finally { await mongoose.disconnect(); }
})().catch(error => { console.error(`[realtime-index] ${error.name}`); process.exitCode = 1; });
