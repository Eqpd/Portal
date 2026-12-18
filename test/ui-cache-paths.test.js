const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { safeCachePath } = require('../local-server/ui-cache');

const dir = path.resolve('/tmp/equip-ui-cache');

test('normal asset files stay in the cache folder', () => {
  assert.equal(safeCachePath(dir, 'assets/index-abc.js'), path.join(dir, 'assets/index-abc.js'));
  assert.equal(safeCachePath(dir, 'electron-portal/assets/app.css'), path.join(dir, 'electron-portal/assets/app.css'));
});

test('paths that climb out of the cache folder are refused', () => {
  assert.equal(safeCachePath(dir, '../main.js'), null);
  assert.equal(safeCachePath(dir, 'assets/../../main.js'), null);
  assert.equal(safeCachePath(dir, '%2e%2e/main.js'), null);
  assert.equal(safeCachePath(dir, '..\\main.js'), null);
  assert.equal(safeCachePath(dir, 'C:/Windows/evil.js'), null);
  assert.equal(safeCachePath(dir, '/etc/evil.js'), null);
  assert.equal(safeCachePath(dir, ''), null);
});
