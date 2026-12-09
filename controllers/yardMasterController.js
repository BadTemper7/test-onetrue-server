"use strict";
const Yard = require("../models/Yard.js").default;
const { invalid, parseYardId, unassignedYardQuery } = require("../services/yardScope.js");
const { emitToAdmins } = require("../socket/socket.js");
const safe = (yard) => ({ id: String(yard._id), name: yard.name, code: yard.code, address: yard.address || "", status: yard.status });
const input = (body = {}) => {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const address = typeof body.address === "string" ? body.address.trim() : "";
  if (!name || name.length > 120 || !/^[A-Z0-9][A-Z0-9-]{0,19}$/.test(code) || address.length > 500) throw invalid("Enter a yard name, valid unique code (1-20 letters, digits or hyphens), and optional address.");
  return { name, code, address };
};
const listYards = async (req, res) => {
  const yards = await Yard.find(req.user.userType === "client" ? { status: "active" } : {}).sort({ name: 1 }).lean();
  return res.json({ success: true, yards: yards.map(safe) });
};
const createYard = async (req, res) => {
  const data = input(req.body);
  // Require a successful migration before opening a second site. Never guess
  // which yard unassigned records belong to after multiple sites exist.
  for (const name of ["YardArea", "Booking", "PreAdvice", "InventoryContainer", "GateInRecord", "ReleaseReport"]) {
    const Model = require(`../models/${name}.js`).default;
    if (await Model.exists(unassignedYardQuery(name))) throw invalid("Existing records have no yard. Run the single-yard migration before adding a new yard.", 409);
  }
  let yard;
  try { yard = await Yard.create({ ...data, status: "active" }); }
  catch (error) { if (error.code === 11000) throw invalid("Yard code already exists.", 409); throw error; }
  emitToAdmins("yard:created", safe(yard));
  return res.status(201).json({ success: true, yard: safe(yard) });
};
const updateYard = async (req, res) => {
  const id = parseYardId(req.params.id);
  if (!id) throw invalid("Select a yard.");
  const data = input(req.body);
  let yard;
  try { yard = await Yard.findByIdAndUpdate(id, { $set: data }, { new: true, runValidators: true }); }
  catch (error) { if (error.code === 11000) throw invalid("Yard code already exists.", 409); throw error; }
  if (!yard) throw invalid("Yard not found.", 404);
  emitToAdmins("yard:updated", safe(yard));
  return res.json({ success: true, yard: safe(yard) });
};
module.exports = { listYards, createYard, updateYard };
