const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Loads routes.js with a stub database and fetch, and returns the warnings handler.
function loadWarningsRoute({ equipment, fetchImpl }) {
  const config = new Map(Object.entries({ token: 'fixture-token', armouryId: 'armoury-1' }));
  const database = {
    getConfig: key => config.get(key) || '',
    setConfig: (key, value) => config.set(key, value),
    getEquipmentById: id => (equipment && equipment.id === id ? equipment : null),
  };
  const handlers = {};
  const app = {
    get: (route, ...fns) => { handlers[`GET ${route}`] = fns; },
    post: (route, ...fns) => { handlers[`POST ${route}`] = fns; },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../local-server/routes.js'), 'utf8'), {
    module,
    require: name => {
      if (name === './db') return database;
      if (name === './organisation-pairing') return { createOrganisationPairing: () => ({ organisation() {}, pair() {} }) };
      return { v4: () => 'fixture' };
    },
    fetch: fetchImpl,
    AbortSignal,
  });
  module.exports(app, { apiBaseUrl: 'https://org.example.org' });
  const [auth, handler] = handlers['GET /api/portal/equipment/:id/checkout-warnings'];
  return async (id, query = {}) => {
    let status = 200;
    let body;
    const res = { status(code) { status = code; return res; }, json(value) { body = value; return res; } };
    const req = { params: { id }, query, headers: { authorization: 'Bearer fixture-token' } };
    let passed = false;
    auth(req, res, () => { passed = true; });
    if (passed) await handler(req, res);
    return { status, body };
  };
}

test('passes on the organisation site\'s booking and fault warnings', async () => {
  let calledUrl;
  const route = loadWarningsRoute({
    equipment: { id: 'asset-1', status: 'available' },
    fetchImpl: async (url) => {
      calledUrl = url;
      return { ok: true, json: async () => ({ status: 'available', outOfService: false, booking: { id: 'b1', operationName: 'Op Kauri' }, openFaults: [{ id: 'f1' }], serviceAlerts: [] }) };
    },
  });
  const { status, body } = await route('asset-1', { userId: 'user-1' });
  assert.equal(status, 200);
  assert.equal(calledUrl, 'https://org.example.org/api/portal/equipment/asset-1/checkout-warnings?userId=user-1');
  assert.equal(body.offline, false);
  assert.equal(body.booking.operationName, 'Op Kauri');
  assert.equal(body.openFaults.length, 1);
});

test('falls back to the saved status when the organisation site is unreachable', async () => {
  const route = loadWarningsRoute({
    equipment: { id: 'asset-1', status: 'maintenance' },
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  const { body } = await route('asset-1');
  assert.equal(body.offline, true);
  assert.equal(body.outOfService, true);
  assert.equal(body.booking, null);
  assert.equal(body.openFaults.length, 0);
});

test('answers 404 for an asset the kiosk does not know', async () => {
  const route = loadWarningsRoute({ equipment: null, fetchImpl: async () => { throw new Error('not called'); } });
  const { status } = await route('missing');
  assert.equal(status, 404);
});
