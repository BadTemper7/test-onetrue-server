"use strict";
require("dotenv").config();
const mongoose = require("mongoose");
const Yard = require("../models/Yard.js").default;
const { unassignedYardQuery, provisionalYardQuery } = require("../services/yardScope.js");
const NAMES = ["YardArea", "Booking", "PreAdvice", "GateInRecord", "InventoryContainer", "ReleaseReport"];
const apply = process.argv.includes("--apply");
const value = (key, fallback) => { const arg = process.argv.find((x) => x.startsWith(key + "=")); return arg ? arg.slice(key.length + 1).trim() : fallback; };
(async () => {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000, autoIndex: false, autoCreate: false });
  try {
    const models = NAMES.map((name) => require(`../models/${name}.js`).default);
    const allYards = await Yard.find().lean();
    if (allYards.some(y => y.removedAt)) throw new Error("Initial migration is not valid after yard removal. Use Yard Setup reassignment instead.");
    const yards = allYards;
    const counts = await Promise.all(models.map((m) => m.countDocuments(unassignedYardQuery(m.modelName))));
    const provisionalCounts = await Promise.all(models.map((m) => { const query = provisionalYardQuery(m.modelName); return query ? m.countDocuments(query) : 0; }));
    console.log(`[yards] ${apply ? "APPLY" : "DRY RUN"}; existing yards=${yards.length}`);
    for (let i = 0; i < models.length; i++) console.log(`[yards] ${NAMES[i]}: historical_unassigned=${counts[i]} provisional_pending=${provisionalCounts[i]}`);
    if (yards.length > 1 && counts.some(Boolean)) throw new Error("Multiple yards exist. Unassigned records require manual reconciliation; no changes made.");
    const knownYardIds = yards.map((yard) => yard._id);
    const invalidReferences = await Promise.all(models.map((m) => m.countDocuments({ yard: { $ne: null, $nin: knownYardIds } })));
    if (invalidReferences.some(Boolean)) throw new Error("Existing yard references point to missing yard masters. Reconcile manually.");
    if (!apply) { console.log("[yards] No changes made. Review the counts and rerun with --apply while writes are paused."); return; }
    await Yard.collection.createIndex({ code: 1 }, { unique: true });
    let yard = yards[0];
    if (!yard) yard = await Yard.create({ name: value("--name", "Main Yard"), code: value("--code", "MAIN").toUpperCase(), address: value("--address", ""), status: "active" });
    if (yards.length <= 1) {
      for (const m of models) {
        const bad = await m.countDocuments({ yard: { $ne: null, $nin: [yard._id] } });
        if (bad) throw new Error(`${m.modelName}: unexpected yard references; reconcile manually.`);
      }
      for (const m of models) {
        // Native collection update intentionally bypasses immutable field protection for initial backfill only.
        const result = await m.collection.updateMany(unassignedYardQuery(m.modelName), { $set: { yard: yard._id } });
        console.log(`[yards] ${m.modelName}: assigned=${result.modifiedCount}`);
      }
    }
    for (const m of models) {
      await m.collection.createIndex({ yard: 1 });
      const provisional = provisionalYardQuery(m.modelName);
      if (provisional) {
        const result = await m.collection.updateMany(provisional, { $set: { yard: null } });
        console.log(`[yards] ${m.modelName}: provisional pending assignments cleared=${result.modifiedCount}`);
      }
      const remaining = await m.countDocuments(unassignedYardQuery(m.modelName));
      if (remaining) throw new Error(`${m.modelName}: ${remaining} unassigned records remain.`);
    }
    const Booking = models[1], ReleaseReport = models[5];
    await Booking.collection.createIndex({ yard: 1, status: 1, createdAt: -1 });
    await ReleaseReport.collection.createIndex({ yard: 1, releasedAt: -1 });
    console.log("[yards] Migration complete; no historical unassigned records remain. New requests may await admin yard assignment. Original IDs, files, statuses, and financial amounts retained.");
  } finally { await mongoose.disconnect(); }
})().catch((error) => { console.error(`[yards] ${error.message}`); process.exitCode = 1; });
