// Page Cadeaux : listes et cadeaux. Les règles (qui voit quoi) sont côté serveur, dans api/.
import { api } from '/api.js';
import { t, getLocale } from '/i18n.js';
import { esc } from '/utils/html.js';

const BASE = '/api/extensions/gifts';
const L = (key) => t(`extensions.gifts.${key}`);
const STATUS_KEYS = { to_give: 'statusToGive', bought: 'statusBought', given: 'statusGiven' };
const VISIBILITY_KEYS = { household: 'household', private: 'private' };

let root;
let signal;
let me;
let members = [];
let currency = 'EUR';
let state = { list: null, items: [] };
// Photo du cadeau en cours : undefined = inchangée, null = retirée, texte = nouvelle image.
// Pas une propriété de <form> : `form.photo` renvoie l'<input name="photo"> du formulaire.
let pendingPhoto;

// ---- Outils -----------------------------------------------------------------

function csrf() {
  const prefix = 'csrf-token=';
  return document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(prefix))?.slice(prefix.length) ?? '';
}

async function call(method, path, body) {
  const headers = {};
  if (method !== 'GET') headers['X-CSRF-Token'] = csrf();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
    signal,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? String(r.status));
  return data;
}

// Devise du foyer (Paramètres), comme la page Budget ; la locale de l'interface fixe le format.
function money(amount) {
  try {
    return new Intl.NumberFormat(getLocale(), { style: 'currency', currency }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}

function currencySymbol() {
  try {
    const parts = new Intl.NumberFormat(getLocale(), { style: 'currency', currency }).formatToParts(0);
    return parts.find((p) => p.type === 'currency')?.value ?? currency;
  } catch {
    return currency;
  }
}

// Montant pour un champ de saisie : séparateur décimal de la locale, sans séparateur de milliers.
function priceInput(price) {
  if (price == null) return '';
  return new Intl.NumberFormat(getLocale(), { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(price);
}

// Accepte « 12,50 », « 12.50 » et les espaces de milliers.
function readPrice(raw) {
  const v = raw.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
  if (v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error('invalid_price');
  return n;
}

const initials = (name = '') => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase();
const safeColor = (c) => (/^#[0-9A-Fa-f]{6}$/.test(c ?? '') ? c : '#8E8E93');

// Codes du serveur et des contrôles du navigateur, traduits en phrases utiles.
const ERROR_KEYS = {
  invalid_photo: 'photoFormat',
  photo_format: 'photoFormat',
  photo_too_large: 'photoTooLarge',
  invalid_price: 'invalidPrice',
  invalid_url: 'invalidUrl',
};
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;

function showError(err) {
  root.querySelector('.gifts-error')?.remove();
  const p = document.createElement('p');
  p.className = 'gifts-error';
  p.setAttribute('role', 'alert');
  p.textContent = ERROR_KEYS[err.message]
    ? L(ERROR_KEYS[err.message])
    : `${L('errorGeneric')} (${err.message})`;
  root.querySelector('.app-page__body')?.prepend(p);
}

// Cercle du module devant le titre, comme les autres modules (la coque ne l'ajoute qu'aux modules intégrés).
const seal = () => '<span class="module-seal module-seal--head" aria-hidden="true"><i data-lucide="gift"></i></span>';

// La racine `.app-page--reading` est fournie par le routeur : on y met l'en-tête et le corps, sans second conteneur.
function page(toolbarHtml, bodyHtml) {
  root.replaceChildren();
  root.insertAdjacentHTML('beforeend', `
    <div class="page-toolbar page-toolbar--narrow">${toolbarHtml}</div>
    <div class="app-page__body"><section class="page-section page-measure">${bodyHtml}</section></div>`);
  window.lucide?.createIcons({ el: root });
}

function backButton(act, id = '') {
  return `<button type="button" class="btn btn--ghost btn--icon" data-act="${act}" data-id="${id}"
    aria-label="${esc(L('back'))}" title="${esc(L('back'))}"><i data-lucide="arrow-left" class="icon-md" aria-hidden="true"></i></button>`;
}

// Point de couleur (8 px) + libellé neutre : le ton ne va jamais dans une pastille remplie.
function statusLabel(status) {
  return `<span class="gifts-status"><span class="gifts-status__dot gifts-status__dot--${status}" aria-hidden="true"></span>${esc(L(STATUS_KEYS[status]))}</span>`;
}

// Bouton icône sans texte visible : le nom passe par aria-label et le titre.
function iconButton(act, id, icon, label) {
  return `<button type="button" class="btn btn--ghost btn--icon" data-act="${act}" data-id="${id ?? ''}"
    aria-label="${esc(label)}" title="${esc(label)}"><i data-lucide="${icon}" class="icon-md" aria-hidden="true"></i></button>`;
}

function recipientLabel(l) {
  return l.recipient.type === 'user' && l.recipient.id === me.id ? L('forMe') : esc(l.recipient.name);
}

// ---- Listes -----------------------------------------------------------------

async function showLists() {
  const { data } = await call('GET', '/lists');
  const rows = data.map((l) => `
    <div class="list-row gifts-row">
      <div class="list-row__main list-row__main--interactive" role="button" tabindex="0" data-act="open" data-id="${l.id}">
        <i data-lucide="gift" aria-hidden="true"></i>
        <span class="list-row__body">
          <span class="list-row__name">${esc(l.title)}</span>
          <span class="list-row__meta">${esc(L('for'))} ${recipientLabel(l)} · ${esc(L(VISIBILITY_KEYS[l.visibility]))} · ${l.item_count} ${l.item_count === 1 ? L('giftOne') : L('giftMany')}</span>
        </span>
      </div>
    </div>`).join('');
  page(`${seal()}<h1 class="page-toolbar__title">${esc(L('title'))}</h1>
    <div class="page-toolbar__actions"><button type="button" class="btn btn--primary" data-act="new-list"><i data-lucide="plus" aria-hidden="true"></i>${esc(L('newList'))}</button></div>`,
  `<h2 class="gifts-section-title u-section-title">${esc(L('sectionLists'))}</h2>
    ${rows ? `<div class="row-carrier">${rows}</div>` : `<p>${esc(L('empty'))}</p>`}`);
}

function personChips(selected) {
  return members.filter((m) => m.id !== me.id).map((m) => `
    <label class="gifts-person">
      <input type="checkbox" name="viewer" value="${m.id}" ${selected.has(m.id) ? 'checked' : ''}>
      <span class="gifts-person__avatar" style="background-color:${safeColor(m.avatar_color)}" aria-hidden="true">${esc(initials(m.display_name))}</span>
      <span class="gifts-person__name">${esc(m.display_name)}</span>
    </label>`).join('');
}

function listForm(list) {
  const recipient = list?.recipient;
  const isMe = !recipient || (recipient.type === 'user' && recipient.id === me.id);
  const others = members.filter((m) => m.id !== me.id);
  const viewers = new Set(list?.viewer_ids ?? []);
  const visibility = list?.visibility ?? 'household';
  return `
    <form class="gifts-form" data-form="list">
      <div class="form-group">
        <label class="form-label" for="gifts-title">${esc(L('listTitle'))}</label>
        <input id="gifts-title" class="form-input" name="title" required maxlength="120" value="${esc(list?.title ?? '')}">
      </div>
      <div class="form-group">
        <label class="form-label" for="gifts-recipient">${esc(L('recipient'))}</label>
        <select id="gifts-recipient" class="form-input" name="recipient">
          <option value="me" ${isMe ? 'selected' : ''}>${esc(L('forMe'))}</option>
          ${others.map((m) => `<option value="u:${m.id}" ${recipient?.type === 'user' && recipient.id === m.id ? 'selected' : ''}>${esc(m.display_name)}</option>`).join('')}
          <option value="name" ${recipient?.type === 'name' ? 'selected' : ''}>${esc(L('someoneElse'))}</option>
        </select>
      </div>
      <div class="form-group" data-show-when="recipient=name">
        <label class="form-label" for="gifts-recipient-name">${esc(L('recipientName'))}</label>
        <input id="gifts-recipient-name" class="form-input" name="recipient_name" maxlength="120" value="${esc(recipient?.type === 'name' ? recipient.name : '')}">
      </div>
      <div class="form-group">
        <label class="form-label" for="gifts-visibility">${esc(L('visibility'))}</label>
        <select id="gifts-visibility" class="form-input" name="visibility">
          <option value="household" ${visibility === 'household' ? 'selected' : ''}>${esc(L('household'))}</option>
          <option value="private" ${visibility === 'private' ? 'selected' : ''}>${esc(L('private'))}</option>
        </select>
      </div>
      <div class="form-group" data-show-when="visibility=private">
        <span class="form-label">${esc(L('whoCanSee'))}</span>
        <div class="gifts-persons">${personChips(viewers)}</div>
      </div>
      <p class="gifts-hint">${esc(L('recipientHidden'))}</p>
      <div class="gifts-actions">
        <button type="submit" class="btn btn--primary">${esc(L('save'))}</button>
        <button type="button" class="btn btn--secondary" data-act="${list ? 'open' : 'lists'}" data-id="${list?.id ?? ''}">${esc(L('cancel'))}</button>
      </div>
    </form>`;
}

// Affiche les champs qui dépendent d'un autre (destinataire hors foyer, lecteurs d'une liste privée).
function syncConditionals(form) {
  for (const el of form.querySelectorAll('[data-show-when]')) {
    const [field, value] = el.dataset.showWhen.split('=');
    el.hidden = form.elements.namedItem(field)?.value !== value;
  }
}

async function showListForm(list) {
  page(`${backButton(list ? 'open' : 'lists', list?.id ?? '')}${seal()}<h1 class="page-toolbar__title">${esc(list ? L('editList') : L('newList'))}</h1>`, listForm(list));
  const form = root.querySelector('form');
  form.dataset.id = list?.id ?? '';
  syncConditionals(form);
}

// ---- Détail d'une liste -----------------------------------------------------

function itemRow(i, l) {
  const done = l.statuses_visible && (i.status === 'bought' || i.status === 'given');
  const meta = [i.price != null ? esc(money(i.price)) : '', l.statuses_visible && i.status ? statusLabel(i.status) : '']
    .filter(Boolean).join(' · ');
  const media = i.photo_url
    ? `<img class="gifts-thumb" src="${esc(i.photo_url)}" alt="">`
    : '<i data-lucide="gift" aria-hidden="true"></i>';
  // Un éditeur ouvre le cadeau d'un clic ; les autres voient la ligne sans action.
  const open = l.can_edit ? ' list-row__main--interactive' : '';
  const action = l.can_edit ? ` role="button" tabindex="0" data-act="edit-item" data-id="${i.id}"` : '';
  return `
    <div class="list-row gifts-row${done ? ' gifts-row--done' : ''}">
      <div class="list-row__main${open}"${action}>
        ${media}
        <span class="list-row__body">
          <span class="list-row__name">${esc(i.name)}</span>
          ${meta ? `<span class="list-row__meta">${meta}</span>` : ''}
          ${i.comment ? `<span class="list-row__meta">${esc(i.comment)}</span>` : ''}
        </span>
      </div>
      ${i.url ? `<a class="btn btn--ghost btn--icon" href="${esc(i.url)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(L('openLink'))}" title="${esc(L('openLink'))}"><i data-lucide="external-link" class="icon-md" aria-hidden="true"></i></a>` : ''}
    </div>`;
}

async function showList(id) {
  const data = await call('GET', `/lists/${id}`);
  state = { list: data.list, items: data.items };
  const l = data.list;
  const listActions = l.can_edit
    ? iconButton('edit-list', l.id, 'pencil', L('editList')) + iconButton('del-list', l.id, 'trash-2', L('deleteList'))
    : '';
  page(`${backButton('lists')}${seal()}<h1 class="page-toolbar__title">${esc(l.title)}</h1>
    <div class="page-toolbar__actions">${listActions}</div>`,
  `<p class="gifts-hint">${esc(L('for'))} ${recipientLabel(l)} · ${esc(L(VISIBILITY_KEYS[l.visibility]))}${l.statuses_visible ? '' : ` · ${esc(L('statusesHidden'))}`}</p>
    <h2 class="gifts-section-title u-section-title">${esc(L('sectionGifts'))}</h2>
    ${l.can_edit ? `<div class="gifts-actions"><button type="button" class="btn btn--primary" data-act="new-item" data-id="${l.id}"><i data-lucide="plus" aria-hidden="true"></i>${esc(L('newItem'))}</button></div>` : ''}
    ${data.items.length ? `<div class="row-carrier">${data.items.map((i) => itemRow(i, l)).join('')}</div>` : `<p>${esc(L('noItems'))}</p>`}`);
}

// ---- Cadeau -----------------------------------------------------------------

function itemForm(item, statusesVisible) {
  const status = item?.status ?? 'to_give';
  return `
    <form class="gifts-form" data-form="item">
      <div class="form-group">
        <label class="form-label" for="gifts-name">${esc(L('name'))}</label>
        <input id="gifts-name" class="form-input" name="name" required maxlength="200" value="${esc(item?.name ?? '')}">
      </div>
      <div class="form-group">
        <label class="form-label" for="gifts-price">${esc(L('price'))} (${esc(currencySymbol())})</label>
        <input id="gifts-price" class="form-input" name="price" inputmode="decimal" placeholder="0,00" value="${esc(priceInput(item?.price))}">
      </div>
      ${statusesVisible ? `<div class="form-group">
        <label class="form-label" for="gifts-status">${esc(L('status'))}</label>
        <select id="gifts-status" class="form-input" name="status">
          ${Object.entries(STATUS_KEYS).map(([v, k]) => `<option value="${v}" ${v === status ? 'selected' : ''}>${esc(L(k))}</option>`).join('')}
        </select>
      </div>` : ''}
      <div class="form-group">
        <label class="form-label" for="gifts-comment">${esc(L('comment'))}</label>
        <textarea id="gifts-comment" class="form-input" name="comment" maxlength="1000">${esc(item?.comment ?? '')}</textarea>
      </div>
      <div class="form-group">
        <label class="form-label" for="gifts-url">${esc(L('url'))}</label>
        <input id="gifts-url" class="form-input" name="url" type="url" maxlength="2000" value="${esc(item?.url ?? '')}">
      </div>
      <div class="form-group">
        <label class="form-label" for="gifts-photo">${esc(L('photo'))} <span class="gifts-optional">${esc(L('optional'))}</span></label>
        <input id="gifts-photo" class="form-input" name="photo" type="file" accept="image/jpeg,image/png,image/webp">
        ${item?.photo_url ? `<img class="gifts-photo-large" src="${esc(item.photo_url)}" alt="">
        <div><button type="button" class="btn btn--ghost" data-act="remove-photo">${esc(L('removePhoto'))}</button></div>` : ''}
      </div>
      <div class="gifts-actions">
        <button type="submit" class="btn btn--primary">${esc(L('save'))}</button>
        <button type="button" class="btn btn--secondary" data-act="open" data-id="${state.list.id}">${esc(L('cancel'))}</button>
      </div>
      ${item ? `<div class="gifts-danger"><button type="button" class="btn btn--secondary" data-act="del-item" data-id="${item.id}"><i data-lucide="trash-2" class="icon-md" aria-hidden="true"></i>${esc(L('delete'))}</button></div>` : ''}
    </form>`;
}

function showItemForm(item) {
  pendingPhoto = undefined;
  page(`${backButton('open', state.list.id)}${seal()}<h1 class="page-toolbar__title">${esc(item ? L('editItem') : L('newItem'))}</h1>`,
  itemForm(item, state.list.statuses_visible));
  const form = root.querySelector('form');
  form.dataset.id = item?.id ?? '';
  form.dataset.list = state.list.id;
}

function readPhoto(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// ---- Gestionnaires ----------------------------------------------------------

async function onSubmit(e) {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const fd = new FormData(form);
  try {
    if (form.dataset.form === 'list') {
      const recipient = fd.get('recipient');
      const body = {
        title: fd.get('title'),
        visibility: fd.get('visibility'),
        viewer_ids: fd.getAll('viewer').map(Number),
      };
      if (recipient === 'me') body.recipient_user_id = me.id;
      else if (recipient.startsWith('u:')) body.recipient_user_id = Number(recipient.slice(2));
      else body.recipient_name = fd.get('recipient_name');
      const id = form.dataset.id;
      const saved = id
        ? await call('PUT', `/lists/${id}`, body)
        : await call('POST', '/lists', body);
      return await showList(saved.list.id);
    }

    const body = {
      name: fd.get('name'),
      price: readPrice(fd.get('price')),
      comment: fd.get('comment'),
      url: fd.get('url'),
    };
    if (fd.get('status') !== null) body.status = fd.get('status');
    if (pendingPhoto !== undefined) body.photo = pendingPhoto;
    const listId = form.dataset.list;
    if (form.dataset.id) await call('PUT', `/items/${form.dataset.id}`, body);
    else await call('POST', `/lists/${listId}/items`, body);
    return await showList(Number(listId));
  } catch (err) {
    showError(err);
  }
}

async function onChange(e) {
  const form = e.target.closest('form');
  if (form && e.target.closest('[data-form="list"]')) syncConditionals(form);
  if (e.target.name !== 'photo') return;
  const file = e.target.files[0];
  if (!file) return;
  if (!PHOTO_TYPES.includes(file.type)) {
    showError(new Error('photo_format'));
    e.target.value = '';
    return;
  }
  if (file.size > PHOTO_MAX_BYTES) {
    showError(new Error('photo_too_large'));
    e.target.value = '';
    return;
  }
  pendingPhoto = await readPhoto(file);
}

async function onClick(e) {
  if (e.target.closest('a')) return; // le lien du cadeau s'ouvre seul
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const { act, id } = btn.dataset;
  try {
    if (act === 'lists') return await showLists();
    if (act === 'open') return await showList(Number(id));
    if (act === 'new-list') return await showListForm(null);
    if (act === 'edit-list') return await showListForm(state.list);
    if (act === 'del-list' && confirm(L('confirmDeleteList'))) {
      await call('DELETE', `/lists/${id}`);
      return await showLists();
    }
    if (act === 'new-item') return showItemForm(null);
    if (act === 'edit-item') return showItemForm(state.items.find((i) => String(i.id) === id));
    if (act === 'del-item' && confirm(L('confirmDeleteItem'))) {
      await call('DELETE', `/items/${id}`);
      return await showList(state.list.id);
    }
    if (act === 'remove-photo') {
      pendingPhoto = null;
      btn.parentElement.remove();
    }
  } catch (err) {
    showError(err);
  }
}

export async function render(container, context) {
  root = container;
  root.classList.add('gifts-page');
  signal = context.signal;
  me = (await api.get('/auth/me')).user;
  members = (await api.get('/family/members')).data;
  currency = (await api.get('/preferences').catch(() => ({ data: {} }))).data?.currency ?? 'EUR';
  root.addEventListener('click', onClick, { signal });
  root.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"][data-act]')) {
      e.preventDefault();
      e.target.click();
    }
  }, { signal });
  root.addEventListener('submit', onSubmit, { signal });
  root.addEventListener('change', onChange, { signal });
  await showLists();
}
