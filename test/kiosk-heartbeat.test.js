const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const values = new Map(Object.entries({ token: 'fixture-token', armouryId: 'fixture', lastSyncAt: 'old-sync' }));
  const calls = [];
  const module = { exports: {} };
  const db = {
    getConfig: key => values.get(key) || '',
    setConfig: (key, value) => values.set(key, value),
    getPendingCount: () => 2, getPendingQueue: () => [],
    upsertEquipment() {}, upsertUser() {}, upsertCategory() {}, upsertCachedMovement() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../sync/sync.js'), 'utf8'), {
    module, require: name => name === '../local-server/db' ? db : { v4: () => 'fixture-device-id' },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      if (url.endsWith('/health')) return { ok: true, status: 200 };
      if (url.endsWith('/heartbeat')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify([]), { status: 200 });
    },
    AbortSignal, setInterval: () => 0, clearInterval() {},
    console: { error() {} },
  });
  module.exports.init({ apiBaseUrl: 'https://fixture.example.org' }, () => {});
  return { sync: module.exports, values, calls };
}

test('a successful sync checks the kiosk in with its waiting scans', async () => {
  const { sync, values, calls } = fixture();
  await sync.syncNow();
  await new Promise(resolve => setImmediate(resolve));
  const beat = calls.find(call => call.url.endsWith('/api/portal/heartbeat'));
  assert.ok(beat, 'heartbeat was sent');
  assert.equal(beat.options.headers.Authorization, 'Bearer fixture-token');
  const body = JSON.parse(beat.options.body);
  assert.equal(body.client, 'desktop');
  assert.equal(body.deviceId, 'fixture-device-id');
  assert.equal(body.pendingCount, 2);
  assert.equal(values.get('deviceId'), 'fixture-device-id');
  sync.stop();
});
