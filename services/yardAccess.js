"use strict";
// Request-local enforcement shared by operational queries, aggregations and writes.
const { AsyncLocalStorage } = require("node:async_hooks");
const { invalid, parseYardId } = require("./yardScope.js");
const context = new AsyncLocalStorage();
const idOf = value => String(value?._id || value || "");
const current = () => context.getStore();
const operationalModels = ["YardArea", "Booking", "PreAdvice", "InventoryContainer", "GateInRecord", "ReleaseReport"];
const objectId = id => new (require("mongoose").Types.ObjectId)(id);
const allowed = (user, id) => user.role === "super_admin" || (user.assignedYards || []).some(y => idOf(y) === idOf(id));
const yardFilter = () => current()?.filter || {};
const constrained = () => Object.hasOwn(yardFilter(), "yard");
const assertYard = value => {
  const ctx = current();
  if (!ctx || !ctx.filter || !Object.hasOwn(ctx.filter, "yard")) return;
  const id = idOf(value);
  if (!ctx.ids.some(v => v === id)) throw invalid("This yard is outside your current yard access.", 403);
};
const activeAssignments = async user => {
  const Yard = require("../models/Yard.js").default;
  const filter = { status: "active", removedAt: null };
  if (user.role !== "super_admin") filter._id = { $in: user.assignedYards || [] };
  return (await Yard.find(filter).select("_id").lean()).map(y => idOf(y._id));
};
async function yardAccess(req, res, next) {
  if (req.user?.userType !== "admin") return next();
  try {
    const user = req.user;
    // Directory must remain usable when the previous selection is removed or revoked.
    const directory = req.method === "GET" && req.path === "/yards";
    const header = directory ? "" : parseYardId(req.get("X-Yard-Id"));
    const queryRaw = directory ? "" : req.query?.yardId;
    const query = queryRaw === "unassigned" ? "unassigned" : parseYardId(queryRaw);
    const selected = header || query;
    if (header && query && header !== query) throw invalid("The requested yard does not match the global yard selection.", 403);
    const ids = user.role === "super_admin" && !selected ? [] : await activeAssignments(user);
    let filter = {}, visible = ids;
    if (selected === "unassigned") {
      if (user.role !== "super_admin") throw invalid("Only a super administrator can manage unassigned records.", 403);
      filter = { yard: null }; visible = [""];
    } else if (selected) {
      if (!ids.includes(selected)) throw invalid("The selected yard is unavailable or not assigned to your account.", 403);
      filter = { yard: objectId(selected) }; visible = [selected];
    } else if (user.role !== "super_admin") filter = { yard: { $in: ids.map(objectId) } };
    // Preserve the explicit yard query for existing report labels and filters.
    if (header && req.query && !query) req.query.yardId = header;
    req.yardSelection = selected || "";
    return context.run({ filter, ids: visible, selected: selected || "", user }, next);
  } catch (err) { return next(err); }
}
async function validateAssignments(raw) {
  if (!Array.isArray(raw) || raw.length > 100 || raw.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) throw invalid("Select valid yards.");
  const ids = [...new Set(raw.map(id => id.toLowerCase()))];
  const count = await require("../models/Yard.js").default.countDocuments({ _id: { $in: ids }, status: "active", removedAt: null });
  if (count !== ids.length) throw invalid("One or more selected yards no longer exist or are inactive.");
  return ids;
}
async function blockFilter() {
  if (!constrained()) return {};
  // A block belongs to a yard through its area, not a duplicate yard field.
  const Area = require("../models/YardArea.js").default;
  return { area: { $in: await Area.collection.distinct("_id", yardFilter()) } };
}
function hasKeys(obj) { return Object.keys(obj).length > 0; }
function scopePipeline(pipeline, filter) {
  if (!hasKeys(filter)) return;
  pipeline.unshift({ $match: filter });
  // Aggregations run outside Mongoose query middleware for joined collections.
  const collections = new Set(["bookings", "inventorycontainers", "preadvices", "gateinrecords", "releasereports", "yardareas"]);
  for (const stage of pipeline) {
    if (stage.$unionWith && collections.has(stage.$unionWith.coll)) {
      stage.$unionWith.pipeline ||= [];
      scopePipeline(stage.$unionWith.pipeline, yardFilter());
    }
    if (stage.$lookup && collections.has(stage.$lookup.from)) {
      stage.$lookup.pipeline ||= [];
      scopePipeline(stage.$lookup.pipeline, yardFilter());
    }
  }
}
function applyYardAccess(schema, indirect = false) {
  const filterFor = () => indirect ? blockFilter() : yardFilter();
  // Includes findById (findOne), counts, updates, deletes and distinct where supported.
  schema.pre(["find", "findOne", "countDocuments", "distinct", "updateOne", "updateMany", "findOneAndUpdate", "findOneAndDelete", "deleteOne", "deleteMany", "replaceOne", "findOneAndReplace"], async function () {
    const filter = await filterFor();
    if (hasKeys(filter)) this.setQuery({ $and: [this.getFilter(), filter] });
    const update = this.getUpdate?.();
    if (!update || !constrained()) return;
    if (Array.isArray(update)) throw invalid("Pipeline updates are not permitted in a scoped yard request.", 403);
    const field = indirect ? "area" : "yard";
    const nextValue = update.$set?.[field] ?? update.$setOnInsert?.[field] ?? update[field];
    if (nextValue !== undefined) {
      if (indirect) {
        if (!(await require("../models/YardArea.js").default.exists({ _id: nextValue }))) throw invalid("Area is outside your yard access.", 403);
      } else assertYard(nextValue);
    }
    if (Object.hasOwn(update.$unset || {}, field)) throw invalid("Use the yard reassignment workflow.", 403);
  });
  schema.pre("aggregate", async function () { scopePipeline(this.pipeline(), await filterFor()); });
  schema.pre("save", async function () {
    if (!constrained()) return;
    const field = indirect ? "area" : "yard";
    if (!this.isNew && !this.isModified(field)) return;
    if (indirect) {
      if (!await require("../models/YardArea.js").default.exists({ _id: this.area })) throw invalid("Area is outside your yard access.", 403);
    } else assertYard(this.yard);
  });
}
module.exports = { yardAccess, yardFilter, constrained, assertYard, validateAssignments, applyYardAccess, activeAssignments, allowed, operationalModels, current };
