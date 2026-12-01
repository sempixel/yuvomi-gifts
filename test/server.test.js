// Bout en bout : le sidecar face à un faux Yuvomi. Vérifie surtout que le destinataire ne voit pas les statuts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const YUVOMI_PORT = 3916;
const GIFTS_PORT = 3917;
const HOST = `127.0.0.1:${GIFTS_PORT}`;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MEMBERS = [
  { id: 1, display_name: 'Mom' },
  { id: 2, display_name: 'Kid' },
  { id: 3, display_name: 'Dad' },
];

let fake;
let sidecar;
let yuvomiCalls = 0;

before(async () => {
  // Cookie "s=<id>" = session de ce membre. Yuvomi réel répond de la même façon sur ces deux routes.
  fake = createServer((req, res) => {
    yuvomiCalls++;
    const uid = Number(/s=(\d+)/.exec(req.headers.cookie ?? '')?.[1]);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!MEMBERS.some((m) => m.id === uid)) return json(401, { error: 'Not authenticated.' });
    if (req.url === '/api/v1/auth/me') {
      return json(200, { user: { id: uid }, csrfToken: `csrf-${uid}`, permissions: { modules: { 'ext:gifts': 'write' } } });
    }
    if (req.url === '/api/v1/family/members') return json(200, { data: MEMBERS });
    json(404, {});
  }).listen(YUVOMI_PORT);

  sidecar = spawn(process.execPath, [join(ROOT, 'gifts/api/server.js')], {
    env: {
      ...process.env,
      PORT: String(GIFTS_PORT),
      GIFTS_DB_PATH: join(mkdtempSync(join(tmpdir(), 'gifts-')), 'gifts.db'),
      YUVOMI_INTERNAL_URL: `http://127.0.0.1:${YUVOMI_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve) => sidecar.stdout.on('data', (d) => d.toString().includes('gifts sidecar') && resolve()));
});

after(() => {
  sidecar.kill();
  fake.close();
});

// Appel comme le navigateur : cookie de session, même origine, jeton CSRF pour les écritures.
async function as(uid, method, path, body) {
  const headers = { cookie: `s=${uid}`, origin: `http://${HOST}` };
  if (method !== 'GET') headers['x-csrf-token'] = `csrf-${uid}`;
  if (body) headers['content-type'] = 'application/json';
  const r = await fetch(`http://${HOST}/api/extensions/gifts${path}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json() };
}

test('public list: the recipient sees the list and the gift, but not its status', async () => {
  const created = await as(1, 'POST', '/lists', { title: 'Anniversaire Kid', visibility: 'household', recipient_user_id: 2 });
  assert.equal(created.status, 201);
  const listId = created.data.list.id;
  const item = await as(1, 'POST', `/lists/${listId}/items`, { name: 'Vélo', price: 150, status: 'bought' });
  assert.equal(item.status, 201);

  const asKid = await as(2, 'GET', `/lists/${listId}`);
  assert.equal(asKid.status, 200);
  assert.equal(asKid.data.list.statuses_visible, false);
  assert.equal(asKid.data.items[0].name, 'Vélo');
  assert.equal('status' in asKid.data.items[0], false);
  assert.equal('updated_at' in asKid.data.items[0], false);

  const asDad = await as(3, 'GET', `/lists/${listId}`);
  assert.equal(asDad.data.items[0].status, 'bought');
});

test('private list: hidden from people not chosen, and from the recipient when not chosen', async () => {
  const created = await as(1, 'POST', '/lists', { title: 'Secret', visibility: 'private', recipient_user_id: 2, viewer_ids: [3] });
  const listId = created.data.list.id;

  assert.equal((await as(2, 'GET', `/lists/${listId}`)).status, 404);
  const kidIndex = await as(2, 'GET', '/lists');
  assert.equal(kidIndex.data.data.some((l) => l.id === listId), false);

  const dad = await as(3, 'GET', `/lists/${listId}`);
  assert.equal(dad.status, 200);
  assert.equal(dad.data.list.statuses_visible, true);
});

test('only the owner edits; writes need the session CSRF token', async () => {
  const created = await as(1, 'POST', '/lists', { title: 'Noël', visibility: 'household', recipient_user_id: 3 });
  const listId = created.data.list.id;
  assert.equal((await as(3, 'PUT', `/lists/${listId}`, { title: 'x', visibility: 'household', recipient_user_id: 3 })).status, 403);

  const noCsrf = await fetch(`http://${HOST}/api/extensions/gifts/lists`, {
    method: 'POST',
    headers: { cookie: 's=1', origin: `http://${HOST}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'x', visibility: 'household', recipient_user_id: 2 }),
  });
  assert.equal(noCsrf.status, 403);
});

test('no session, invalid input and oversized photo are refused', async () => {
  const anon = await fetch(`http://${HOST}/api/extensions/gifts/lists`);
  assert.equal(anon.status, 401);

  const created = await as(1, 'POST', '/lists', { title: 'Test', visibility: 'household', recipient_user_id: 2 });
  const bad = await as(1, 'POST', `/lists/${created.data.list.id}/items`, { name: 'x', url: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);
  const photo = 'data:image/png;base64,' + Buffer.alloc(3 * 1024 * 1024 + 1).toString('base64');
  const big = await as(1, 'POST', `/lists/${created.data.list.id}/items`, { name: 'x', photo });
  assert.equal(big.status, 400);
});

test('photo: content must match its declared type', async () => {
  const created = await as(1, 'POST', '/lists', { title: 'Faux', visibility: 'household', recipient_name: 'Tonton' });
  const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  const fake = await as(1, 'POST', `/lists/${created.data.list.id}/items`, { name: 'x', photo: `data:image/png;base64,${html}` });
  assert.equal(fake.status, 400);
  assert.equal(fake.data.error, 'invalid_photo');
});

test('unknown sessions cannot flood Yuvomi (it would rate-limit the whole module)', async () => {
  const before = yuvomiCalls;
  await Promise.all(Array.from({ length: 200 }, (_, i) =>
    fetch(`http://${HOST}/api/extensions/gifts/lists`, { headers: { cookie: `s=${900 + i}` } })));
  // 2 appels Yuvomi par recherche, 120 recherches au plus par minute : sans plafond, 400 appels
  assert.ok(yuvomiCalls - before <= 240, `Yuvomi called ${yuvomiCalls - before} times`);
});

test('photo: stored, served with a safe content type, and hidden with the list', async () => {
  const created = await as(1, 'POST', '/lists', { title: 'Photo', visibility: 'private', recipient_user_id: 2, viewer_ids: [3] });
  const listId = created.data.list.id;
  const png = Buffer.concat([PNG_SIGNATURE, Buffer.from('rest-of-png')]);
  const item = await as(1, 'POST', `/lists/${listId}/items`, { name: 'Lampe', photo: 'data:image/png;base64,' + png.toString('base64') });
  const url = item.data.item.photo_url;
  assert.ok(url);

  const ok = await fetch(`http://${HOST}${url}`, { headers: { cookie: 's=3' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await ok.arrayBuffer()).equals(png));

  const svg = await as(1, 'POST', `/lists/${listId}/items`, { name: 'x', photo: 'data:image/svg+xml;base64,PHN2Zz4=' });
  assert.equal(svg.status, 400);

  const hidden = await fetch(`http://${HOST}${url}`, { headers: { cookie: 's=2' } });
  assert.equal(hidden.status, 404);
});
