import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cleanItem, cleanList } from '../gifts/api/access.js';

const list = (over) => ({ owner_id: 1, recipient_user_id: 2, visibility: 'household', viewer_ids: [], ...over });

test('public list: whole household sees it, recipient sees it without statuses', () => {
  assert.deepEqual(access(list(), 3), { statuses: true });
  assert.deepEqual(access(list(), 2), { statuses: false });
});

test('private list: only owner and chosen viewers see it', () => {
  const l = list({ visibility: 'private', viewer_ids: [3] });
  assert.deepEqual(access(l, 1), { statuses: true });
  assert.deepEqual(access(l, 3), { statuses: true });
  assert.equal(access(l, 4), null);
  assert.equal(access(l, 2), null); // destinataire non désigné : ne voit pas la liste
});

test('owner who is the recipient of their own list does not see statuses', () => {
  assert.deepEqual(access(list({ recipient_user_id: 1 }), 1), { statuses: false });
});

test('external recipient: everyone who sees the list sees statuses', () => {
  assert.deepEqual(access(list({ recipient_user_id: null }), 2), { statuses: true });
});

test('cleanList refuses people outside the household and keeps viewers only when private', () => {
  const members = new Set([1, 2, 3]);
  assert.throws(() => cleanList({ title: 'x', visibility: 'household', recipient_user_id: 9 }, members), /unknown_member/);
  assert.throws(() => cleanList({ title: 'x', visibility: 'private', recipient_user_id: 2, viewer_ids: [9] }, members), /unknown_member/);
  const pub = cleanList({ title: 'x', visibility: 'household', recipient_user_id: 2, viewer_ids: [3] }, members);
  assert.deepEqual(pub.viewer_ids, []);
});

test('cleanItem stores price in cents and refuses non-http links', () => {
  assert.equal(cleanItem({ name: 'Livre', price: 12.345 }).price_cents, 1235);
  assert.equal(cleanItem({ name: 'Livre', price: null }).price_cents, null);
  assert.throws(() => cleanItem({ name: 'x', url: 'javascript:alert(1)' }), /invalid_url/);
  assert.throws(() => cleanItem({ name: 'x', status: 'stolen' }), /invalid_status/);
});
