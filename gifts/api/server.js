// Sidecar du module Cadeaux. Node 24, aucune dépendance : node:http + node:sqlite.
// Identité et rôle viennent toujours de Yuvomi (/api/v1/auth/me), jamais du corps de la requête.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { access, cleanItem, cleanList, Invalid } from './access.js';

const PORT = Number(process.env.PORT ?? 3001);
const DB_PATH = process.env.GIFTS_DB_PATH ?? '/data/gifts.db';
const YUVOMI = process.env.YUVOMI_INTERNAL_URL ?? 'http://yuvomi:3000';
const BASE = '/api/extensions/gifts';
const BODY_MAX = 5 * 1024 * 1024;
const PHOTO_MAX = 3 * 1024 * 1024;
const PHOTO_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
// shortcut: cache de session de 5 s, une déconnexion peut prendre 5 s à être prise en compte, passer à 0 si besoin
const SESSION_TTL_MS = 5000;
// shortcut: 120 recherches de session par minute (cache manqué), soit 240 appels à Yuvomi sous sa limite de 300 req/min par IP ; au-delà, refus sans appel
const LOOKUPS_PER_MIN = 120;
let lookups = { at: 0, n: 0 };

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS lists (
    id INTEGER PRIMARY KEY,
    owner_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    recipient_user_id INTEGER,
    recipient_name TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('household', 'private')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS list_viewers (
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (list_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    price_cents INTEGER,
    status TEXT NOT NULL DEFAULT 'to_give' CHECK (status IN ('to_give', 'bought', 'given')),
    comment TEXT,
    url TEXT,
    photo BLOB,
    photo_type TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ---- Identité -------------------------------------------------------------

const sessions = new Map();

async function yuvomiGet(path, req) {
  const headers = { 'x-forwarded-for': req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '' };
  if (req.headers.cookie) headers.cookie = req.headers.cookie;
  if (req.headers.authorization) headers.authorization = req.headers.authorization;
  try {
    const r = await fetch(YUVOMI + path, { headers, signal: AbortSignal.timeout(5000) });
    return r.ok ? r.json() : null;
  } catch {
    return null; // Yuvomi muet : refus, pas de plantage
  }
}

async function session(req) {
  const key = `${req.headers.cookie ?? ''}|${req.headers.authorization ?? ''}`;
  if (key === '|') return null;
  const hit = sessions.get(key);
  if (hit && Date.now() - hit.at < SESSION_TTL_MS) return hit.s;
  // Compté avant l'appel : une rafale ne peut pas dépasser le plafond.
  if (Date.now() - lookups.at >= 60_000) lookups = { at: Date.now(), n: 0 };
  if (lookups.n >= LOOKUPS_PER_MIN) return null;
  lookups.n++;

  const [me, fam] = await Promise.all([
    yuvomiGet('/api/v1/auth/me', req),
    yuvomiGet('/api/v1/family/members', req),
  ]);
  if (!me?.user || !fam?.data) return null;
  const members = fam.data;
  const s = {
    uid: me.user.id,
    csrf: me.csrfToken ?? null,
    // Droit du module : 'none' refuse, 'read' lecture seule. Absent = refus (défaut sûr).
    perm: me.permissions?.modules?.['ext:gifts'] ?? 'none',
    apiToken: Boolean(req.headers.authorization),
    names: new Map(members.map((m) => [m.id, m.display_name])),
    memberIds: new Set(members.map((m) => m.id)),
  };
  if (sessions.size > 200) sessions.clear();
  sessions.set(key, { at: Date.now(), s });
  return s;
}

// Requête écrite depuis le navigateur : même origine et jeton CSRF de la session.
function csrfOk(req, s) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (origin !== `https://${host}` && origin !== `http://${host}`) return false;
  return Boolean(s.csrf) && req.headers['x-csrf-token'] === s.csrf;
}

// ---- Données --------------------------------------------------------------

function loadList(row) {
  row.viewer_ids = db.prepare('SELECT user_id FROM list_viewers WHERE list_id = ? ORDER BY user_id')
    .all(row.id).map((r) => r.user_id);
  return row;
}

function presentList(l, s) {
  const a = access(l, s.uid);
  if (!a) return null;
  const recipient = l.recipient_user_id != null
    ? { type: 'user', id: l.recipient_user_id, name: s.names.get(l.recipient_user_id) ?? '—' }
    : { type: 'name', name: l.recipient_name };
  const mine = l.owner_id === s.uid;
  return {
    id: l.id,
    title: l.title,
    visibility: l.visibility,
    owner: { id: l.owner_id, name: s.names.get(l.owner_id) ?? '—' },
    recipient,
    viewer_ids: mine ? l.viewer_ids : undefined,
    can_edit: mine,
    statuses_visible: a.statuses,
    created_at: l.created_at,
    updated_at: l.updated_at,
  };
}

function presentItem(i, statuses) {
  return {
    id: i.id,
    name: i.name,
    price: i.price_cents == null ? null : i.price_cents / 100,
    comment: i.comment,
    url: i.url,
    photo_url: i.photo_type ? `${BASE}/items/${i.id}/photo` : null,
    // updated_at trahirait un changement de statut : seulement pour ceux qui voient les statuts.
    ...(statuses ? { status: i.status, updated_at: i.updated_at } : {}),
  };
}

// Renvoie { list, row } si l'utilisateur voit la liste, sinon null (même réponse que « inexistante »).
function visibleList(id, s) {
  const row = db.prepare('SELECT * FROM lists WHERE id = ?').get(id);
  if (!row) return null;
  loadList(row);
  const list = presentList(row, s);
  return list ? { list, row } : null;
}

// Écriture : la liste doit être visible ET appartenir à l'utilisateur.
function ownedList(id, s) {
  const found = visibleList(id, s);
  if (!found) return { error: 404, body: { error: 'not_found' } };
  if (!found.list.can_edit) return { error: 403, body: { error: 'owner_only' } };
  return found;
}

function tx(fn) {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function setViewers(listId, ids) {
  db.prepare('DELETE FROM list_viewers WHERE list_id = ?').run(listId);
  const add = db.prepare('INSERT INTO list_viewers (list_id, user_id) VALUES (?, ?)');
  for (const id of ids) add.run(listId, id);
}

// Vérifie le contenu réel (signature du fichier), pas seulement le type déclaré par le navigateur.
const MAGIC = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/webp': (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP',
};

function photoOf(v) {
  if (v == null) return null;
  const m = typeof v === 'string' ? PHOTO_RE.exec(v) : null;
  if (!m) throw new Invalid('invalid_photo');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > PHOTO_MAX) throw new Invalid('photo_too_large');
  if (!MAGIC[m[1]](buf)) throw new Invalid('invalid_photo');
  return { type: m[1], buf };
}

// ---- HTTP -----------------------------------------------------------------

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > BODY_MAX) throw new Invalid('body_too_large');
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Invalid('invalid_json'); }
}

const intId = (v) => (/^\d+$/.test(v) ? Number(v) : NaN);

async function route(req, res, s, parts) {
  const m = req.method;
  const [kind, rawId, sub] = parts;

  if (kind === 'lists' && parts.length === 1 && m === 'GET') {
    const rows = db.prepare('SELECT * FROM lists ORDER BY id DESC').all();
    const data = rows.map((r) => {
      const list = presentList(loadList(r), s);
      if (!list) return null;
      list.item_count = db.prepare('SELECT COUNT(*) AS n FROM items WHERE list_id = ?').get(r.id).n;
      return list;
    }).filter(Boolean);
    return send(res, 200, { data });
  }

  if (kind === 'lists' && parts.length === 1 && m === 'POST') {
    const data = cleanList(await readBody(req), s.memberIds);
    const id = tx(() => {
      const r = db.prepare(`INSERT INTO lists (owner_id, title, recipient_user_id, recipient_name, visibility)
        VALUES (?, ?, ?, ?, ?)`).run(s.uid, data.title, data.recipient_user_id, data.recipient_name, data.visibility);
      setViewers(r.lastInsertRowid, data.viewer_ids);
      return Number(r.lastInsertRowid);
    });
    return send(res, 201, { list: presentList(loadList(db.prepare('SELECT * FROM lists WHERE id = ?').get(id)), s) });
  }

  if (kind === 'lists' && parts.length === 2) {
    const id = intId(rawId);
    if (Number.isNaN(id)) return send(res, 404, { error: 'not_found' });

    if (m === 'GET') {
      const found = visibleList(id, s);
      if (!found) return send(res, 404, { error: 'not_found' });
      const items = db.prepare('SELECT * FROM items WHERE list_id = ? ORDER BY id').all(id)
        .map((i) => presentItem(i, found.list.statuses_visible));
      return send(res, 200, { list: found.list, items });
    }

    if (m === 'PUT') {
      const owned = ownedList(id, s);
      if (owned.error) return send(res, owned.error, owned.body);
      const data = cleanList(await readBody(req), s.memberIds);
      tx(() => {
        db.prepare(`UPDATE lists SET title = ?, recipient_user_id = ?, recipient_name = ?, visibility = ?,
          updated_at = datetime('now') WHERE id = ?`)
          .run(data.title, data.recipient_user_id, data.recipient_name, data.visibility, id);
        setViewers(id, data.viewer_ids);
      });
      return send(res, 200, { list: presentList(loadList(db.prepare('SELECT * FROM lists WHERE id = ?').get(id)), s) });
    }

    if (m === 'DELETE') {
      const owned = ownedList(id, s);
      if (owned.error) return send(res, owned.error, owned.body);
      db.prepare('DELETE FROM lists WHERE id = ?').run(id); // items et lecteurs partent avec (ON DELETE CASCADE)
      return send(res, 200, { ok: true });
    }
  }

  if (kind === 'lists' && sub === 'items' && parts.length === 3 && m === 'POST') {
    const id = intId(rawId);
    const owned = ownedList(id, s);
    if (owned.error) return send(res, owned.error, owned.body);
    const b = await readBody(req);
    const data = cleanItem(b);
    const photo = photoOf(b.photo);
    const r = db.prepare(`INSERT INTO items (list_id, name, price_cents, status, comment, url, photo, photo_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, data.name, data.price_cents, data.status ?? 'to_give', data.comment, data.url,
        photo?.buf ?? null, photo?.type ?? null);
    db.prepare("UPDATE lists SET updated_at = datetime('now') WHERE id = ?").run(id);
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(r.lastInsertRowid);
    return send(res, 201, { item: presentItem(item, owned.list.statuses_visible) });
  }

  if (kind === 'items' && parts.length === 2) {
    const id = intId(rawId);
    const item = Number.isNaN(id) ? null : db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    const owned = item ? ownedList(item.list_id, s) : { error: 404, body: { error: 'not_found' } };
    if (owned.error) return send(res, owned.error, owned.body);

    if (m === 'PUT') {
      const b = await readBody(req);
      const data = cleanItem(b);
      // photo absente = garder ; null = retirer ; chaîne = remplacer
      const photo = b.photo === undefined ? undefined : photoOf(b.photo);
      const status = data.status ?? item.status;
      if (photo === undefined) {
        db.prepare(`UPDATE items SET name = ?, price_cents = ?, status = ?, comment = ?, url = ?,
          updated_at = datetime('now') WHERE id = ?`)
          .run(data.name, data.price_cents, status, data.comment, data.url, id);
      } else {
        db.prepare(`UPDATE items SET name = ?, price_cents = ?, status = ?, comment = ?, url = ?,
          photo = ?, photo_type = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(data.name, data.price_cents, status, data.comment, data.url,
            photo?.buf ?? null, photo?.type ?? null, id);
      }
      const fresh = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
      return send(res, 200, { item: presentItem(fresh, owned.list.statuses_visible) });
    }

    if (m === 'DELETE') {
      db.prepare('DELETE FROM items WHERE id = ?').run(id);
      return send(res, 200, { ok: true });
    }
  }

  if (kind === 'items' && sub === 'photo' && parts.length === 3 && m === 'GET') {
    const id = intId(rawId);
    const item = Number.isNaN(id) ? null : db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    if (!item?.photo || !visibleList(item.list_id, s)) return send(res, 404, { error: 'not_found' });
    res.writeHead(200, {
      'content-type': item.photo_type,
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    });
    return res.end(item.photo);
  }

  return send(res, 404, { error: 'not_found' });
}

async function handle(req, res) {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return send(res, 404, { error: 'not_found' });
  const parts = path.slice(BASE.length + 1).split('/').filter(Boolean);

  const s = await session(req);
  if (!s) return send(res, 401, { error: 'not_authenticated' });
  if (s.perm === 'none') return send(res, 403, { error: 'module_disabled' });

  if (req.method !== 'GET') {
    if (s.perm === 'read') return send(res, 403, { error: 'read_only' });
    // Un jeton d'API n'est pas un cookie : il ne porte pas le risque CSRF.
    if (!s.apiToken && !csrfOk(req, s)) return send(res, 403, { error: 'csrf_invalid' });
  }

  try {
    return await route(req, res, s, parts);
  } catch (e) {
    if (e instanceof Invalid) return send(res, 400, { error: e.message });
    console.error(e);
    return send(res, 500, { error: 'internal_error' });
  }
}

createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'internal_error' });
  });
}).listen(PORT, '0.0.0.0', () => console.log(`gifts sidecar on :${PORT}`));
