"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const root = path.join(__dirname, "..");
const { canViewModule, canViewBookings, notificationScope } = require("../utils/realtimeAccess.js");
const staff = { _id: "staff", status: "active", userType: "admin", role: "staff", permissions: { preAdvice: { view: true } } };
const admin = { _id: "admin", status: "active", userType: "admin", role: "admin" };
const billing = { ...staff, _id: "billing", permissions: { billing: { edit: true } } };
const client = { _id: "client", status: "active", userType: "client" };
const inactive = { ...admin, _id: "inactive", status: "suspended" };
const noAccess = { ...staff, _id: "no-access", permissions: {} };
function load(relative, mocks) {
    const filename = path.join(root, relative);
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = module.paths;
    const original = mod.require.bind(mod);
    mod.require = (name) => Object.hasOwn(mocks, name) ? mocks[name] : original(name);
    mod._compile(fs.readFileSync(filename, "utf8"), filename);
    return mod.exports;
}
function response() { return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, json(data) { this.body = data; return data; } }; }
test("booking roles use the same permission aliases as the API", () => {
    assert.equal(canViewModule(staff, "operations"), true);
    assert.equal(canViewModule(staff, "billing"), false);
    assert.equal(canViewModule(billing, "billing"), true);
    assert.equal(canViewBookings(admin), true);
    assert.equal(canViewBookings(noAccess), false);
    assert.equal(canViewBookings(inactive), false);
    assert.equal(canViewBookings(client), false);
});
test("notification reads and mutations are scoped to owner and current permissions", () => {
    assert.deepEqual(notificationScope(client), { recipient: "client" });
    assert.equal(notificationScope(staff).recipient, "staff");
    assert.deepEqual(notificationScope(staff).$or[1]["metadata.permissionModule"].$in, ["operations"]);
    assert.deepEqual(notificationScope(noAccess).$or[1]["metadata.permissionModule"].$in, []);
});
test("new booking persists notices only for eligible active administrators", async () => {
    const delivered = [];
    const service = load("utils/bookingRealtime.js", {
        "../models/User.js": { default: { find(filter) { assert.deepEqual(filter, { userType: "admin", status: "active" }); return { select() { return { lean: async () => [admin, staff, billing, client, inactive, noAccess] }; } }; } } },
        "./notificationService.js": { createClientNotification: async (data) => delivered.push(data) },
    });
    await service.persistBookingRequestAlerts("booking:submitted", { _id: "booking", bookingReference: "BK-1", containerNumber: "ABCD1234567" });
    assert.deepEqual(delivered.map(n => n.recipient), ["admin", "staff"]);
    assert.ok(delivered.every(n => n.type === "admin_booking" && n.booking === "booking" && n.actionPath === "/operations/pre-advice"));
    delivered.length = 0;
    await service.persistBookingRequestAlerts("booking:payment_submitted", { _id: "booking" });
    assert.deepEqual(delivered.map(n => n.recipient), ["admin", "billing"]);
});
test("notification failure cannot reject an already committed booking", async () => {
    const service = load("utils/bookingRealtime.js", {
        "../models/User.js": { default: { find() { return { select() { return { lean: async () => [admin] }; } }; } } },
        "./notificationService.js": { createClientNotification: async () => { throw Error("unavailable"); } },
    });
    await assert.doesNotReject(service.persistBookingRequestAlerts("booking:submitted", { _id: "booking" }));
});
test("revision query only reads the authenticated client's bookings and notices", async () => {
    const calls = [];
    let count = 1;
    let noticeCount = 1;
    const model = (name) => ({ findOne(filter) { calls.push([name, "find", filter]); return { sort() { return this; }, select() { return this; }, lean: async () => ({ _id: name, updatedAt: new Date(0) }) }; }, countDocuments(filter) { calls.push([name, "count", filter]); return name === "booking" ? count : noticeCount; } });
    const controller = load("controllers/realtimeController.js", { "../models/Booking.js": { default: model("booking") }, "../models/Notification.js": { default: model("notice") }, "../models/Yard.js": { default: model("yard") } });
    const r1 = response(); await controller.getRealtimeRevision({ user: client }, r1);
    assert.deepEqual(calls[0], ["booking", "find", { client: "client" }]);
    assert.deepEqual(calls[2], ["notice", "find", { recipient: "client" }]);
    assert.equal(r1.headers["Cache-Control"], "private, no-store, max-age=0");
    const r2 = response(); count = 0; await controller.getRealtimeRevision({ user: client }, r2);
    assert.notEqual(r1.body.bookingRevision, r2.body.bookingRevision);
    assert.equal(r1.body.notificationRevision, r2.body.notificationRevision);
    const r3 = response(); noticeCount = 2; await controller.getRealtimeRevision({ user: client }, r3);
    assert.notEqual(r2.body.notificationRevision, r3.body.notificationRevision);
    calls.length = 0; await controller.getRealtimeRevision({ user: noAccess }, response());
    assert.equal(calls.some(c => c[0] === "booking"), false);
});
test("Socket.IO authenticates private rooms and never broadcasts full booking records", async () => {
    let io; const emissions = [];
    class MockIO { constructor() { io = this; this.engine = { on() {} }; } use(fn) { this.auth = fn; } on(name, fn) { if (name === "connection") this.connection = fn; } to(room) { return { emit: (event, data) => emissions.push({ room, event, data }) }; } }
    const users = { admin, client, "no-access": noAccess, inactive };
    const service = load("socket/socket.js", { "socket.io": { Server: MockIO }, jsonwebtoken: { verify: (token) => ({ id: token }) }, "../models/User.js": { __esModule: true, default: { findById: async id => users[id] } } });
    service.initSocket({}, ["https://testadmin.onetrue.ph"]);
    const make = async token => { const rooms = []; const socket = { handshake: { auth: { token } }, join: name => rooms.push(name), emit() {}, on() {} }; const error = await new Promise(resolve => io.auth(socket, resolve)); if (!error) io.connection(socket); return { rooms, error }; };
    assert.deepEqual((await make("admin")).rooms, ["user:admin", "admins", "booking-admins"]);
    assert.deepEqual((await make("client")).rooms, ["user:client", "clients"]);
    assert.deepEqual((await make("no-access")).rooms, ["user:no-access", "admins"]);
    assert.ok((await make("inactive")).error);
    service.emitToAdmins("booking:submitted", { privateDocument: "secret" });
    service.emitToUser("client", "booking:approved", { privateDocument: "secret" });
    assert.deepEqual(emissions, [{ room: "booking-admins", event: "booking:submitted", data: {} }, { room: "user:client", event: "booking:approved", data: {} }]);
});
test("admin notifications and revisions are registered behind authentication", () => {
    for (const portal of ["admin", "client"]) {
        const source = fs.readFileSync(path.join(root, `routes/${portal}Routes.js`), "utf8");
        const guard = source.indexOf(`router.use(authMiddleware_js_1.protect, authMiddleware_js_1.${portal}Only)`);
        assert.ok(guard >= 0);
        assert.ok(source.indexOf('router.get("/realtime/revision"') > guard);
        assert.ok(source.indexOf('"/notifications"') > guard);
    }
});
test("client-originated booking changes persist admin alerts; missing client alerts are covered", () => {
    const source = fs.readFileSync(path.join(root, "controllers/bookingController.js"), "utf8");
    for (const event of ["submitted", "resubmitted", "payment_submitted", "gate_out_requested", "gate_out_reversal_requested"]) assert.ok(source.includes(`await persistBookingRequestAlerts("booking:${event}", booking)`));
    assert.ok(source.includes('await notifyClient(booking, "Payment amount updated"'));
    assert.ok(source.includes('await notifyClient(booking, "Booking cancelled"'));
    assert.ok(source.includes('title: "Booking removed"'));
});
