"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const flush = () => new Promise(resolve => setImmediate(resolve));
function harness(portal) {
  const dispatched = [], requests = [], handlers = new Map(), states = [], timers = new Map();
  let cleanup, listener, disconnected = false, sequence = 0;
  let revision = { bookingRevision: "b1", notificationRevision: "n1" };
  const socket = {
    on(type, fn) { handlers.set(type, fn); }, off(type) { handlers.delete(type); },
    onAny(fn) { listener = fn; }, offAny(fn) { if (listener === fn) listener = null; },
    connect() { handlers.get("connect")?.(); }, disconnect() { disconnected = true; },
  };
  const window = {
    dispatchEvent(event) { dispatched.push(event); },
    addEventListener(type, fn) { handlers.set(`window:${type}`, fn); },
    removeEventListener(type) { handlers.delete(`window:${type}`); },
    setInterval(fn, ms) { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  };
  const document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
  const source = fs.readFileSync(path.join(root, portal, "src/hooks/useSocket.js"), "utf8").replace(/^import .*$/gm, "").replace("export const useSocket", "const useSocket");
  const run = vm.runInNewContext(source + "\nuseSocket", {
    useState(value) { const i = states.push(value) - 1; return [value, next => { states[i] = typeof next === "function" ? next(states[i]) : next; }]; },
    useEffect(fn) { cleanup = fn(); }, io(url, options) { assert.equal(options.auth.token, "test-token"); assert.equal(options.tryAllTransports, true); assert.equal(options.autoConnect, false); return socket; },
    api: { async get(url) { requests.push(url); return { data: revision }; } }, SOCKET_URL: "https://example.invalid", window, document, AbortController, Date,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
  });
  run({ token: "test-token" });
  return { dispatched, requests, handlers, timers, states, emit: (...args) => listener?.(...args), change: (next) => { revision = next; }, stop: () => cleanup(), disconnected: () => disconnected };
}
for (const portal of ["admin", "client"]) test(`${portal} forwards new booking events, catches up after missed events and cleans up`, async () => {
  const h = harness(portal);
  await flush();
  assert.ok(h.requests.includes(`/${portal}/realtime/revision`));
  assert.ok(h.dispatched.some(event => event.detail.type === "booking:sync"));
  assert.equal(h.states[0], true);
  h.dispatched.length = 0;
  h.emit("booking:payment_amount_updated", {});
  h.emit("booking:future_status", {});
  h.emit("notification:created", { id: "123" });
  assert.deepEqual(h.dispatched.map(e => [e.type, e.detail.type]), [["otli:realtime", "booking:payment_amount_updated"], ["otli:realtime", "booking:future_status"], ["otli:notification", "notification:created"]]);
  h.dispatched.length = 0;
  const interval = Array.from(h.timers.values())[0];
  assert.equal(interval.ms, 15000);
  interval.fn(); await flush(); assert.equal(h.dispatched.length, 0);
  h.change({ bookingRevision: "b2", notificationRevision: "n2" });
  interval.fn(); await flush();
  assert.deepEqual(h.dispatched.map(e => e.detail.type), ["booking:sync", "notification:sync"]);
  h.handlers.get("disconnect")(); await flush(); assert.equal(h.states[0], false);
  h.stop(); assert.equal(h.timers.size, 0); assert.equal(h.disconnected(), true);
  h.dispatched.length = 0; h.emit("booking:submitted", {}); assert.equal(h.dispatched.length, 0);
});
