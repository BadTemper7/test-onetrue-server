"use strict";
const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  code: { type: String, required: true, trim: true, uppercase: true, unique: true, match: /^[A-Z0-9][A-Z0-9-]{0,19}$/ },
  address: { type: String, trim: true, maxlength: 500, default: "" },
  removedAt: { type: Date, default: null },
  status: { type: String, enum: ["active", "inactive"], default: "active" },
}, { timestamps: true });
exports.default = mongoose.model("Yard", schema);
