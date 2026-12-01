// Règles des listes de cadeaux, sans entrées/sorties : testées par access.test.js.

export const STATUSES = ['to_give', 'bought', 'given'];
const VISIBILITIES = ['household', 'private'];

export class Invalid extends Error {}

// null = la liste n'existe pas pour cet utilisateur ; sinon, si les statuts sont visibles.
// Le destinataire ne voit jamais les statuts, en liste publique comme privée.
export function access(list, uid) {
  const allowed = list.owner_id === uid
    || list.visibility === 'household'
    || list.viewer_ids.includes(uid);
  return allowed ? { statuses: list.recipient_user_id !== uid } : null;
}

function str(v, max) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > max) throw new Invalid('invalid_text');
  return v.trim() || null;
}

// memberIds: Set des ids du foyer. Un destinataire ou un lecteur hors foyer est refusé.
export function cleanList(b, memberIds) {
  const title = str(b.title, 120);
  if (!title) throw new Invalid('title_required');
  if (!VISIBILITIES.includes(b.visibility)) throw new Invalid('invalid_visibility');
  let recipient_user_id = null;
  let recipient_name = null;
  if (Number.isInteger(b.recipient_user_id)) {
    if (!memberIds.has(b.recipient_user_id)) throw new Invalid('unknown_member');
    recipient_user_id = b.recipient_user_id;
  } else {
    recipient_name = str(b.recipient_name, 120);
    if (!recipient_name) throw new Invalid('recipient_required');
  }
  if (b.viewer_ids !== undefined && !Array.isArray(b.viewer_ids)) throw new Invalid('invalid_viewers');
  // Les lecteurs n'ont de sens que pour une liste privée ; en publique, la liste est déjà visible du foyer.
  const viewer_ids = b.visibility === 'private' ? [...new Set(b.viewer_ids ?? [])] : [];
  if (!viewer_ids.every((id) => memberIds.has(id))) throw new Invalid('unknown_member');
  return { title, visibility: b.visibility, recipient_user_id, recipient_name, viewer_ids };
}

// status reste undefined si absent : le serveur garde alors la valeur existante.
export function cleanItem(b) {
  const name = str(b.name, 200);
  if (!name) throw new Invalid('name_required');
  let price_cents = null;
  if (b.price != null && b.price !== '') {
    if (typeof b.price !== 'number' || !Number.isFinite(b.price) || b.price < 0 || b.price > 1e7) {
      throw new Invalid('invalid_price');
    }
    price_cents = Math.round(b.price * 100);
  }
  if (b.status !== undefined && !STATUSES.includes(b.status)) throw new Invalid('invalid_status');
  const url = str(b.url, 2000);
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Invalid('invalid_url'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Invalid('invalid_url');
  }
  return { name, price_cents, status: b.status, comment: str(b.comment, 1000), url };
}
