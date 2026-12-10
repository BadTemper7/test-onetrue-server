"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listAuditLogs = void 0;
const AuditLog_js_1 = require("../models/AuditLog.js");
const { csvLine } = require("../utils/reportCsv.js");
const auditQuery = (req) => {
    const scope = require("../services/yardAccess.js").yardFilter();
    const query = { ...scope };
    if (req.query.module && req.query.module !== "all") query.module = req.query.module;
    if (req.query.action && req.query.action !== "all") query.action = req.query.action;
    if (req.query.search) {
        const pattern = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        query.$or = [{ userName: pattern }, { userEmail: pattern }, { description: pattern }, { recordId: pattern }];
    }
    return { query, scope };
};
const listAuditLogs = async (req, res) => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const { query, scope } = auditQuery(req);
    const [logs, total, modules] = await Promise.all([
        AuditLog_js_1.default.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        AuditLog_js_1.default.countDocuments(query),
        AuditLog_js_1.default.distinct("module", scope),
    ]);
    return res.json({
        success: true,
        logs: logs.map((log) => ({ ...log, id: String(log._id), user: log.user ? String(log.user) : "" })),
        modules: modules.sort(),
        pagination: { page, limit, total, pages: Math.max(Math.ceil(total / limit), 1) },
    });
};
exports.listAuditLogs = listAuditLogs;

// Use the identical authorization scope and filters as the paginated audit table.
exports.exportAuditLogs = async (req, res) => {
    const { query } = auditQuery(req);
    const cursor = AuditLog_js_1.default.find(query).select("createdAt userName userEmail module action recordId description").sort({ createdAt: -1, _id: -1 }).lean().cursor({ batchSize: 100 });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"audit-logs.csv\"");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
        res.write("\uFEFF" + csvLine(["Timestamp (PH)", "User", "Email", "Module", "Action", "Record", "Description"]));
        for await (const log of cursor) {
            if (res.destroyed) break;
            const date = new Intl.DateTimeFormat("en-PH", {timeZone:"Asia/Manila",dateStyle:"medium",timeStyle:"medium"}).format(new Date(log.createdAt));
            if (!res.write(csvLine([date,log.userName,log.userEmail,log.module,log.action,log.recordId,log.description]))) {
                await new Promise(resolve => {
                    const finish = () => {res.off("drain",finish);res.off("close",finish);resolve();};
                    res.once("drain",finish);res.once("close",finish);
                });
            }
        }
        if (!res.destroyed) res.end();
    } catch (err) {
        if (res.headersSent) res.destroy(err); else throw err;
    } finally { await cursor.close(); }
};
