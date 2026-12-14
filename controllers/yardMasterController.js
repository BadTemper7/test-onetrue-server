"use strict";
const mongoose = require("mongoose");
const Yard = require("../models/Yard.js").default;
const User = require("../models/User.js").default;
const { invalid, parseYardId, unassignedYardQuery } = require("../services/yardScope.js");
const { assertYard, operationalModels } = require("../services/yardAccess.js");
const { emitToAdmins } = require("../socket/socket.js");
const safe = yard => ({ id: String(yard._id), name: yard.name, code: yard.code, address: yard.address || "", status: yard.status, removedAt: yard.removedAt || null });
const input = (body = {}) => {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const address = typeof body.address === "string" ? body.address.trim() : "";
  if (!name || name.length > 120 || !/^[A-Z0-9][A-Z0-9-]{0,19}$/.test(code) || address.length > 500) throw invalid("Enter a yard name, valid unique code (1-20 letters, digits or hyphens), and optional address.");
  return { name, code, address };
};
const listYards = async (req, res) => {
  const superAdmin = req.user.role === "super_admin";
  const yards = await Yard.find({ removedAt: null, status: "active", ...(superAdmin ? {} : { _id: { $in: req.user.assignedYards || [] } }) }).sort({ name: 1 }).lean();
  const removed = superAdmin ? await Yard.find({ removedAt: { $ne: null } }).sort({ removedAt: -1 }).lean() : [];
  return res.json({ success: true, yards: yards.map(safe), removedYards: removed.map(safe) });
};
const createYard = async (req, res) => {
  const data = input(req.body);
  for (const name of operationalModels) {
    if (await require(`../models/${name}.js`).default.exists(unassignedYardQuery(name))) throw invalid("Complete the initial legacy yard migration before creating another yard.", 409);
  }
  let yard;
  try { yard = await Yard.create({ ...data, status: "active" }); }
  catch (error) { if (error.code === 11000) throw invalid("Yard code already exists (including removed yards).", 409); throw error; }
  emitToAdmins("yard:created", {});
  return res.status(201).json({ success: true, yard: safe(yard) });
};
const updateYard = async (req, res) => {
  const id = parseYardId(req.params.id);
  if (!id) throw invalid("Select a yard.");
  assertYard(id);
  const data = input(req.body);
  let yard;
  try { yard = await Yard.findOneAndUpdate({ _id: id, removedAt: null }, { $set: data }, { new: true, runValidators: true }); }
  catch (error) { if (error.code === 11000) throw invalid("Yard code already exists.", 409); throw error; }
  if (!yard) throw invalid("Yard not found.", 404);
  emitToAdmins("yard:updated", {});
  // Names are referenced by ID; notify clients to reload their own authorized directory.
  require("../socket/socket.js").getIO()?.to("clients").emit("yard:updated", {});
  return res.json({ success: true, yard: safe(yard) });
};
// Preserve a tombstone so detached records can be identified and reassigned as a
// coherent group, including their original area/block links and historical records.
const removeYard = async (req, res) => {
  const id = parseYardId(req.params.id);
  if (!id || req.body?.confirm !== true) throw invalid("Confirm that you want to unassign this yard's records and users.");
  assertYard(id);
  const yardId = new mongoose.Types.ObjectId(id);
  const session = await mongoose.startSession();
  let counts;
  try {
    await session.withTransaction(async () => {
      const yard = await Yard.findOneAndUpdate({ _id: yardId, removedAt: null }, { $set: { status: "inactive", removedAt: new Date() } }, { session, new: true });
      if (!yard) throw invalid("Yard has already been removed or does not exist.", 404);
      counts = {};
      // Native collection writes intentionally bypass immutable-yard schema guards.
      // All writes are in one transaction; no original record is deleted.
      for (const name of [...operationalModels, "AuditLog"]) {
        const Model = require(`../models/${name}.js`).default;
        const result = await Model.collection.updateMany({ yard: yardId }, { $set: { yard: null, unassignedFromYard: yardId, updatedAt: new Date() } }, { session });
        counts[name] = result.modifiedCount;
      }
      const users = await User.updateMany({ assignedYards: yardId }, { $pull: { assignedYards: yardId } }, { session });
      counts.users = users.modifiedCount;
    });
  } finally { await session.endSession(); }
  emitToAdmins("yard:removed", {});
  return res.json({ success: true, message: "Yard removed. Records were preserved and unassigned.", counts });
};
const reassignYardRecords = async (req, res) => {
  const oldId = parseYardId(req.params.id), newId = parseYardId(req.body?.yardId);
  if (!oldId || !newId || oldId === newId || req.body?.confirm !== true) throw invalid("Select a destination yard and confirm reassignment.");
  assertYard(newId);
  const source = new mongoose.Types.ObjectId(oldId), destination = new mongoose.Types.ObjectId(newId);
  const session = await mongoose.startSession();
  let counts;
  try {
    await session.withTransaction(async () => {
      if (!await Yard.exists({ _id: source, removedAt: { $ne: null } }).session(session)) throw invalid("Removed yard not found.", 404);
      if (!await Yard.exists({ _id: destination, status: "active", removedAt: null }).session(session)) throw invalid("Destination yard is unavailable.", 409);
      counts = {};
      for (const name of [...operationalModels, "AuditLog"]) {
        const result = await require(`../models/${name}.js`).default.collection.updateMany({ yard: null, unassignedFromYard: source }, { $set: { yard: destination, unassignedFromYard: null, updatedAt: new Date() } }, { session });
        counts[name] = result.modifiedCount;
      }
    });
  } finally { await session.endSession(); }
  emitToAdmins("yard:reassigned", {});
  return res.json({ success: true, message: "Detached records reassigned. Assign users separately in User Management.", counts });
};
module.exports = { listYards, createYard, updateYard, removeYard, reassignYardRecords };
