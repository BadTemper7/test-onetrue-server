const test = require('node:test');
const assert = require('node:assert/strict');
const { clientBookingScope, summarizeClientBookings } = require('../services/clientWorkspace.js');
class ObjectId { constructor(value) { this.value = value; } }
const yard = '64be51a33333333333333333';
test('client All Yards is constrained to the authenticated client', () => {
  assert.deepEqual(clientBookingScope('client-1', 'all', ObjectId), { client: 'client-1' });
  assert.throws(() => clientBookingScope(null, 'all', ObjectId), { statusCode: 401 });
});
test('specific yard intersects client ownership', () => {
  assert.deepEqual(clientBookingScope('client-1', yard, ObjectId), { client: 'client-1', yard: new ObjectId(yard) });
});
test('non-scalar and malformed yard selectors cannot override ownership', () => {
  for (const value of [{ $ne: null }, [yard], 'invalid', 'unassigned']) assert.throws(() => clientBookingScope('client-1', value, ObjectId), { statusCode: 400 });
});
test('dashboard status and yard totals use all aggregate groups, not limited record rows', () => {
  const result = summarizeClientBookings([
    { _id: { status: 'pending_admin_approval', yard: null }, count: 6 },
    { _id: { status: 'stored_in_assigned_area', yard }, count: 302 },
    { _id: { status: 'stored_in_assigned_area', yard: 'second' }, count: 4 },
    { _id: { status: 'gate_out_requested', yard }, count: 2 },
    { _id: { status: 'gate_in_approved', yard }, count: 1 },
    { _id: { status: 'completed_gate_out_done', yard }, count: 3 },
  ]);
  assert.deepEqual(result, { total: 318, pending: 6, inYard: 309, stored: 308, completed: 3, unassigned: 6, byStatus: { pending_admin_approval: 6, stored_in_assigned_area: 306, gate_out_requested: 2, gate_in_approved: 1, completed_gate_out_done: 3 } });
});
test('empty aggregation produces zero metrics', () => {
  assert.deepEqual(summarizeClientBookings([]), { total: 0, pending: 0, inYard: 0, stored: 0, completed: 0, unassigned: 0, byStatus: {} });
});
