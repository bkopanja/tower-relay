// Tower Relay: watches an Unraid server and forwards events to the Tower app as push notifications.
// No npm dependencies, runs on plain Node 20+. Stack upgrades also need the docker CLI.
import { timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { createStacks } from './stacks.mjs';
import { createUnraidClient } from './unraid.mjs';

const VERSION = '0.3.3';
const env = process.env;
const ADDRESS = (env.UNRAID_URL ?? '').trim().replace(/\/+$/, '').replace(/\/graphql$/, '');
const UNRAID_URL = !ADDRESS || /^https?:\/\//i.test(ADDRESS) ? ADDRESS : `http://${ADDRESS}`;
const API_KEY = (env.UNRAID_API_KEY ?? '').trim();
const SECRET = (env.RELAY_SECRET ?? '').trim();
const PORT = Number(env.PORT ?? 8787);
const POLL_MS = Math.max(10, Number(env.POLL_SECONDS ?? 30)) * 1000;
const DATA_DIR = env.DATA_DIR ?? '/data';
const STATE_FILE = join(DATA_DIR, 'state.json');
const EXPO_PUSH_URL = env.EXPO_PUSH_URL ?? 'https://exp.host/--/api/v2/push/send';
const API_DOWN_AFTER = 3;
const MAX_PUSHES_PER_CHECK = 5;

const DEFAULT_PREFS = { alert: true, warning: true, normal: false, containers: true, server: true };

if (!UNRAID_URL || !API_KEY || !SECRET) {
  console.error('Missing configuration: UNRAID_URL, UNRAID_API_KEY and RELAY_SECRET are required.');
  process.exit(1);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);
const gql = createUnraidClient({ url: UNRAID_URL, apiKey: API_KEY, fingerprint: env.UNRAID_CERT_FINGERPRINT });
const stacks = createStacks({
  enabled: env.STACK_UPGRADES === 'true',
  root: env.COMPOSE_PROJECTS_DIR || '/boot/config/plugins/compose.manager/projects',
  log,
});

// devices: { [expoPushToken]: { name, platform, prefs, serverId, addedAt } }
let state = { devices: {}, seenNotifications: [], notificationsSeeded: false, containers: {} };
let serverName = 'Unraid';
let apiFailures = 0;
let apiDownNotified = false;
let lastError = null;
let lastCheckAt = null;
let dockerErrorLogged = false;

async function loadState() {
  try {
    state = { ...state, ...JSON.parse(await readFile(STATE_FILE, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') log('Could not read state, starting fresh:', e.message);
  }
}

let saving = Promise.resolve();
function saveState() {
  saving = saving
    .then(async () => {
      await mkdir(DATA_DIR, { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2));
      await rename(tmp, STATE_FILE);
    })
    .catch((e) => log('Saving state failed:', e.message));
  return saving;
}

// ---------- Expo push ----------

async function sendExpo(messages) {
  const tickets = [];
  let pruned = false;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = body.errors?.[0]?.message ?? `HTTP ${res.status}`;
        log('Expo push failed:', message);
        tickets.push(...chunk.map(() => ({ status: 'error', message })));
        continue;
      }
      (body.data ?? []).forEach((ticket, j) => {
        tickets.push(ticket);
        if (ticket.status !== 'error') return;
        log('Push rejected:', ticket.message);
        if (ticket.details?.error === 'DeviceNotRegistered') {
          delete state.devices[chunk[j].to];
          pruned = true;
        }
      });
    } catch (e) {
      log('Expo push failed:', e.message);
      tickets.push(...chunk.map(() => ({ status: 'error', message: e.message })));
    }
  }
  if (pruned) saveState();
  return tickets;
}

/** Adds the ID the app uses for this server, so a tapped push opens on the right one. */
function withServerId(token, data) {
  const serverId = state.devices[token]?.serverId;
  return serverId ? { ...data, serverId } : data;
}

function push(category, message) {
  const tokens = Object.entries(state.devices)
    .filter(([, d]) => d.prefs?.[category] ?? DEFAULT_PREFS[category])
    .map(([token]) => token);
  if (!tokens.length) return Promise.resolve([]);
  log(`Push [${category}] ${message.title}`);
  return sendExpo(
    tokens.map((to) => ({
      to,
      sound: 'default',
      priority: category === 'alert' || category === 'server' ? 'high' : 'default',
      channelId: 'alerts',
      subtitle: serverName,
      ...message,
      data: withServerId(to, message.data),
    })),
  );
}

// ---------- Watchers ----------

const NOTIFICATIONS_QUERY = `query RelayNotifications {
  vars { name }
  notifications { list(filter: { type: UNREAD, offset: 0, limit: 50 }) { id title subject description importance timestamp } }
}`;

const CONTAINERS_QUERY = `query RelayContainers { docker { containers { id names state status } } }`;

const importanceCategory = (importance) => (importance === 'ALERT' ? 'alert' : importance === 'WARNING' ? 'warning' : 'normal');

async function checkNotifications() {
  const data = await gql(NOTIFICATIONS_QUERY);
  if (data.vars?.name) serverName = data.vars.name;
  const list = data.notifications?.list ?? [];
  const seen = new Set(state.seenNotifications);
  const fresh = list.filter((n) => !seen.has(n.id)).sort((a, b) => Date.parse(a.timestamp ?? '') - Date.parse(b.timestamp ?? ''));

  // The first run only records what already exists, so a new device is not flooded with old alerts.
  if (state.notificationsSeeded) {
    for (const n of fresh.slice(-MAX_PUSHES_PER_CHECK)) {
      await push(importanceCategory(n.importance), {
        title: n.subject || n.title,
        body: n.description || n.title,
        data: { url: '/more', kind: 'notification', id: n.id },
      });
    }
    if (fresh.length > MAX_PUSHES_PER_CHECK) {
      await push('warning', { title: `${fresh.length - MAX_PUSHES_PER_CHECK} more alerts`, body: 'Open Tower to see all unread alerts.', data: { url: '/more' } });
    }
  }

  if (fresh.length || !state.notificationsSeeded) {
    state.seenNotifications = [...new Set([...list.map((n) => n.id), ...state.seenNotifications])].slice(0, 500);
    state.notificationsSeeded = true;
    saveState();
  }
}

async function checkContainers() {
  let data;
  try {
    data = await gql(CONTAINERS_QUERY);
    dockerErrorLogged = false;
  } catch (e) {
    // Docker can be disabled on purpose; log once instead of every poll.
    if (!dockerErrorLogged) log('Container check failed:', e.message);
    dockerErrorLogged = true;
    return;
  }
  const previous = state.containers;
  const next = {};
  let changed = false;
  for (const c of data.docker?.containers ?? []) {
    const name = (c.names?.[0] ?? c.id).replace(/^\//, '');
    next[c.id] = { name, state: c.state };
    const was = previous[c.id]?.state;
    if (was !== c.state) changed = true;
    if (was === 'RUNNING' && c.state === 'EXITED') {
      await push('containers', {
        title: `${name} stopped`,
        body: c.status ? `Status: ${c.status}` : 'The container is no longer running.',
        data: { url: `/docker/${encodeURIComponent(c.id)}`, kind: 'container', id: c.id },
      });
    }
  }
  if (changed || Object.keys(previous).length !== Object.keys(next).length) {
    state.containers = next;
    saveState();
  }
}

async function tick() {
  try {
    await checkNotifications();
    if (apiDownNotified) {
      await push('server', { title: 'Unraid API is back', body: 'Tower Relay can reach the server again.', data: { url: '/overview' } });
    }
    apiFailures = 0;
    apiDownNotified = false;
    lastError = null;
  } catch (e) {
    apiFailures += 1;
    lastError = e.message;
    log(`Unraid API check failed (${apiFailures}):`, e.message);
    if (apiFailures >= API_DOWN_AFTER && !apiDownNotified) {
      apiDownNotified = true;
      await push('server', { title: 'Unraid API not responding', body: `${apiFailures} checks in a row failed: ${e.message}`, data: { url: '/overview' } });
    }
    return;
  } finally {
    lastCheckAt = new Date().toISOString();
  }
  await checkContainers();
}

async function loop() {
  await tick().catch((e) => log('Check crashed:', e.message));
  setTimeout(loop, POLL_MS);
}

// ---------- HTTP API for the app ----------

const PUSH_TOKEN = /^Expo(nent)?PushToken\[[^\]]+\]$/;

function authorized(req) {
  const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(SECRET);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_384) throw new Error('Body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function cleanPrefs(prefs) {
  const out = { ...DEFAULT_PREFS };
  for (const key of Object.keys(DEFAULT_PREFS)) if (typeof prefs?.[key] === 'boolean') out[key] = prefs[key];
  return out;
}

const routes = {
  'GET /health': () => [200, { ok: true, version: VERSION }],

  'GET /status': () => [
    200,
    {
      ok: true,
      version: VERSION,
      serverName,
      apiReachable: apiFailures === 0 && lastCheckAt !== null,
      lastError,
      lastCheckAt,
      devices: Object.keys(state.devices).length,
      pollSeconds: POLL_MS / 1000,
    },
  ],

  'PUT /devices': (body) => {
    if (!PUSH_TOKEN.test(body.token ?? '')) return [400, { ok: false, error: 'Invalid Expo push token' }];
    const existing = state.devices[body.token];
    state.devices[body.token] = {
      name: String(body.name ?? 'Device').slice(0, 80),
      platform: String(body.platform ?? '').slice(0, 20),
      prefs: cleanPrefs(body.prefs),
      serverId: typeof body.serverId === 'string' ? body.serverId.slice(0, 80) : existing?.serverId,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    };
    saveState();
    log(`${existing ? 'Updated' : 'Registered'} device "${state.devices[body.token].name}"`);
    return [200, { ok: true, prefs: state.devices[body.token].prefs }];
  },

  'DELETE /devices': (body) => {
    const existed = !!state.devices[body.token];
    delete state.devices[body.token];
    if (existed) {
      saveState();
      log('Removed a device');
    }
    return [200, { ok: true }];
  },

  'GET /stacks': async () => [200, await stacks.list()],

  'POST /stacks/upgrade': (body) => stacks.start(String(body.id ?? '')),

  'POST /test': async (body) => {
    if (!state.devices[body.token]) return [404, { ok: false, error: 'This device is not registered' }];
    const [ticket] = await sendExpo([
      { to: body.token, sound: 'default', channelId: 'alerts', title: 'Tower Relay is connected', subtitle: serverName, body: `You will get alerts from ${serverName} here.`, data: withServerId(body.token, { url: '/more' }) },
    ]);
    return ticket?.status === 'ok' ? [200, { ok: true }] : [502, { ok: false, error: ticket?.message ?? 'Push failed' }];
  },
};

const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://relay').pathname.replace(/\/+$/, '') || '/';
  const handler = routes[`${req.method} ${path}`];
  if (!handler) return send(res, 404, { ok: false, error: 'Not found' });
  if (path !== '/health' && !authorized(req)) return send(res, 401, { ok: false, error: 'Wrong pairing secret' });
  try {
    const body = req.method === 'GET' ? {} : await readJson(req);
    const [status, payload] = await handler(body);
    send(res, status, payload);
  } catch (e) {
    send(res, 400, { ok: false, error: e.message });
  }
});

async function shutdown() {
  log('Shutting down');
  server.close();
  await saveState();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await loadState();
server.listen(PORT, () => {
  log(`Tower Relay ${VERSION} listening on :${PORT}, watching ${UNRAID_URL} every ${POLL_MS / 1000}s`);
  loop();
});
