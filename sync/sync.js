const db = require('../local-server/db');
const { v4: uuidv4 } = require('uuid');

let remoteToken = null;
let armouryId = null;
let apiBaseUrl = null;
let pairingCode = null;
let isOnline = false;
let syncStatusCallback = null;

let networkCheckTimer = null;
let syncTimer = null;
let sessionGeneration = 0;
let syncInFlight = false;
let lastHeartbeatAt = 0;
let lastHeartbeatPending = null;

const HEARTBEAT_EVERY_MS = 60000;

function configureSession(base) {
  sessionGeneration++;
  apiBaseUrl = base;
  remoteToken = db.getConfig('token');
  pairingCode = db.getConfig('pairingCode');
  armouryId = db.getConfig('armouryId');
  isOnline = false;
}

function init(config, onStatus) {
  apiBaseUrl = config.apiBaseUrl;
  pairingCode = config.portalPairingCode || db.getConfig('pairingCode');
  armouryId = db.getConfig('armouryId');
  remoteToken = db.getConfig('token');
  syncStatusCallback = onStatus;

  startNetworkCheck();
  startSyncLoop();
}

function emitStatus() {
  if (!syncStatusCallback) return;
  syncStatusCallback({
    online: isOnline,
    pendingCount: db.getPendingCount(),
    lastSyncAt: db.getConfig('lastSyncAt'),
  });
}

async function ping() {
  if (!apiBaseUrl) return false;
  try {
    const res = await fetch(`${apiBaseUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

function kioskDeviceId() {
  let id = db.getConfig('deviceId');
  if (!id) {
    id = uuidv4();
    db.setConfig('deviceId', id);
  }
  return id;
}

function deviceDetails() {
  let deviceName = null;
  let appVersion = null;
  try { deviceName = String(require('os').hostname() || '').slice(0, 80) || null; } catch { /* not available */ }
  try { appVersion = String(require('../package.json').version || '').slice(0, 40) || null; } catch { /* not available */ }
  return { deviceName, appVersion };
}

// Tells the dashboard's Kiosk status that this kiosk is running and how many
// scans it still has to send. About once a minute, and sooner when the
// waiting count changes. Failures are ignored; the next one catches up.
async function sendHeartbeat(force = false) {
  if (!apiBaseUrl || !remoteToken || !isOnline) return;
  const pendingCount = db.getPendingCount();
  const now = Date.now();
  if (!force && pendingCount === lastHeartbeatPending && now - lastHeartbeatAt < HEARTBEAT_EVERY_MS) return;
  lastHeartbeatAt = now;
  lastHeartbeatPending = pendingCount;
  try {
    const lastSyncAt = db.getConfig('lastSyncAt') || null;
    await fetch(`${apiBaseUrl}/api/portal/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${remoteToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: kioskDeviceId(), client: 'desktop', ...deviceDetails(), pendingCount, lastSyncAt }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Offline or the server is busy.
  }
}

function startNetworkCheck() {
  if (networkCheckTimer) clearInterval(networkCheckTimer);
  networkCheckTimer = setInterval(async () => {
    const wasOnline = isOnline;
    isOnline = await ping();
    if (isOnline && !wasOnline) {
      // Just came online — sync immediately
      runSync().catch(() => {});
    }
    emitStatus();
    sendHeartbeat().catch(() => {});
  }, 10000);
  // Initial check
  ping().then(online => { isOnline = online; emitStatus(); });
}

function startSyncLoop() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    if (isOnline) runSync().catch(() => {});
  }, 30000);
}

async function runSync() {
  if (!apiBaseUrl || syncInFlight || (!remoteToken && !pairingCode)) return;
  syncInFlight = true;
  const generation = sessionGeneration;
  try {
    if (!remoteToken && !await doReauth()) throw new Error('Portal authentication failed. Reconnect the portal to sync.');
    const results = await Promise.allSettled([pushQueue(), pullData()]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (generation === sessionGeneration) {
      db.setConfig('lastSyncAt', new Date().toISOString());
      emitStatus();
      sendHeartbeat(true).catch(() => {});
    }
  } finally { syncInFlight = false; }
}

async function syncNow() {
  if (!remoteToken && !pairingCode) throw new Error('Pair the portal before syncing.');
  if (syncInFlight) throw new Error('A sync is already running. Please try again shortly.');
  const generation = sessionGeneration;
  const online = await ping();
  if (generation !== sessionGeneration) throw new Error('The portal connection changed. Please try again.');
  isOnline = online;
  emitStatus();
  if (!online) throw new Error('The organisation site is offline or unreachable. Pending updates remain saved.');
  await runSync();
  if (generation !== sessionGeneration) throw new Error('The portal connection changed. Please try again.');
  return getStatus();
}

async function doReauth() {
  const generation = sessionGeneration;
  const code = pairingCode || db.getConfig('pairingCode');
  if (!code || !apiBaseUrl) return false;
  try {
    const res = await fetch(`${apiBaseUrl}/api/portal/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portalCode: code, organizationDomain: db.getConfig('organizationDomain') || undefined }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (generation !== sessionGeneration) return false;
    if (data.token) {
      remoteToken = data.token;
      db.setConfig('token', data.token);
      if (data.armoury?.id) {
        armouryId = data.armoury.id;
        db.setConfig('armouryId', data.armoury.id);
        db.setConfig('armouryName', data.armoury.name || '');
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function remoteGet(path) {
  const res = await fetch(`${apiBaseUrl}${path}`, {
    headers: { Authorization: `Bearer ${remoteToken}` },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 401) {
    const ok = await doReauth();
    if (!ok) throw new Error('AUTH_FAILED');
    return remoteGet(path);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function remotePost(path, body) {
  const res = await fetch(`${apiBaseUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${remoteToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 401) {
    const ok = await doReauth();
    if (!ok) throw new Error('AUTH_FAILED');
    return remotePost(path, body);
  }
  return res;
}

async function pullData() {
  const errors = [];
  if (!armouryId || !apiBaseUrl) return;
  const generation = sessionGeneration;
  try {
    const [equipmentList, userList, cardKeyResult] = await Promise.all([
      remoteGet('/api/portal/equipment'),
      remoteGet('/api/portal/users'),
      remoteGet('/api/portal/card-key'),
    ]);

    if (generation !== sessionGeneration) return;
    // Upsert equipment
    if (Array.isArray(equipmentList)) {
      for (const eq of equipmentList) {
        db.upsertEquipment(eq);
        // Extract and upsert category from enriched equipment data
        if (eq.categoryId && eq.categoryName) {
          db.upsertCategory({
            id: eq.categoryId,
            name: eq.category || eq.categoryId,
            displayName: eq.categoryName,
          });
        }
      }
    }

    // Upsert users. Only card hashes are kept, never card numbers.
    if (cardKeyResult && typeof cardKeyResult.cardKey === 'string' && cardKeyResult.cardKey) {
      db.setConfig('cardKey', cardKeyResult.cardKey);
    }
    if (Array.isArray(userList)) {
      for (const u of userList) db.upsertUser(u);
    }
  } catch (e) {
    errors.push(e);
    if (e.message !== 'AUTH_FAILED') console.error('[sync] pull error:', e.message);
  }

  // Pull recent movements from the server so they survive restarts and reflect
  // transactions done on other portals or from the back office.
  try {
    const movements = await remoteGet('/api/portal/recent-movements');
    if (generation !== sessionGeneration) return;
    if (Array.isArray(movements)) {
      for (const m of movements) db.upsertCachedMovement(m);
    }
  } catch (e) {
    errors.push(e);
    if (e.message !== 'AUTH_FAILED') console.error('[sync] pull movements error:', e.message);
  }
  if (errors.length) throw new Error('Could not refresh portal data. Please check the connection and try again.');
}

async function pushQueue() {
  const items = db.getPendingQueue();
  for (const item of items) {
    try {
      let payload;
      try { payload = JSON.parse(item.payload); } catch { db.markQueueItemSynced(item.id); continue; }

      if (item.type === 'checkout') {
        // Pass the local transactionId so the remote uses the same UUID
        const res = await remotePost('/api/portal/checkout', {
          equipmentId: payload.equipmentId,
          userId: payload.userId,
          transactionId: payload.transactionId, // propagate local UUID
        });
        // Clear on success or any 4xx (client errors won't resolve with retries)
        if (res.ok || (res.status >= 400 && res.status < 500)) db.markQueueItemSynced(item.id);
      } else if (item.type === 'checkin') {
        const res = await remotePost('/api/portal/checkin', {
          equipmentId: payload.equipmentId,
        });
        // Clear on success or any 4xx (client errors won't resolve with retries)
        if (res.ok || (res.status >= 400 && res.status < 500)) db.markQueueItemSynced(item.id);
      }
    } catch (e) {
      if (e.message === 'AUTH_FAILED') break;
    }
  }
}

function stop() {
  if (networkCheckTimer) { clearInterval(networkCheckTimer); networkCheckTimer = null; }
  if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
}

function getStatus() {
  return {
    online: isOnline,
    pendingCount: db.getPendingCount(),
    lastSyncAt: db.getConfig('lastSyncAt'),
  };
}

module.exports = { init, stop, runSync, syncNow, getStatus, doReauth, configureSession };
