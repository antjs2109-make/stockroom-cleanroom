// Stockroom UI — no framework, no build step. The list, its URL state and the
// keyboard model are the three things this screen is judged on.
import { fromSearchParams, toSearchParams } from './src/engine/query.js';
import { dateTime, money, count, delta } from './src/engine/format.js';

const ROW_H = 44;
const OVERSCAN = 6;

const $ = (id) => document.getElementById(id);
const el = {
  q: $('q'), low: $('low'), category: $('category'), sort: $('sort'), reset: $('reset'),
  count: $('count'), rows: $('rows'), spacer: $('spacer'), viewport: $('viewport'),
  tablebox: $('tablebox'), role: $('role'),
  bulkbar: $('bulkbar'), selCount: $('sel-count'), bulkQty: $('bulk-qty'), bulkReason: $('bulk-reason'),
  bulkApply: $('bulk-apply'), bulkClear: $('bulk-clear'),
  drawer: $('drawer'), drawerBody: $('drawer-body'), drawerClose: $('drawer-close'),
  auditBtn: $('audit-btn'), auditPanel: $('auditpanel'), auditBody: $('audit-body'), auditClose: $('audit-close'),
  toast: $('toast'), toastText: $('toast-text'), toastUndo: $('toast-undo'), toastLeft: $('toast-left'), toastClose: $('toast-close'),
  dialog: $('conflicts'), conflictLead: $('conflict-lead'), conflictBody: $('conflict-body'),
  conflictRetry: $('conflict-retry'), conflictClose: $('conflict-close'),
};

let state = fromSearchParams(location.search);
let rows = [];
let total = 0;
let page = 1;
let pages = 1;
// sku -> the version the row had when it was selected. Stored so a bulk edit
// still carries an expectedVersion for a row picked on another page or filter.
const selected = new Map();
let activeIndex = -1;
let lastBatch = null;
let lastRejected = [];
let lastAttempt = null;
let toastTimer = null;
let undoDeadline = 0;
let firstRender = true;

const api = async (path, options = {}) => {
  const res = await fetch(path, {
    ...options,
    headers: { 'x-role': el.role.value, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { res, body };
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function loadMeta() {
  return api('/api/meta').then(({ body }) => {
    const current = el.category.value || state.category || 'all';
    el.category.innerHTML = ['<option value="all">전체</option>']
      .concat((body.categories ?? []).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`))
      .join('');
    el.category.value = current;
  });
}

async function load() {
  const params = toSearchParams(state);
  let res, body;
  try {
    ({ res, body } = await api(`/api/items?${params.toString()}`));
  } catch {
    el.count.textContent = '불러오지 못했습니다';
    return;
  }
  if (!res.ok) {
    el.count.textContent = '불러오지 못했습니다';
    return;
  }
  rows = body.rows;
  total = body.total;
  page = body.page;
  pages = body.pages;
  state.page = page;
  el.count.textContent = `${count(total)}개 · ${page}/${pages}쪽`;
  el.spacer.style.height = `${total * ROW_H}px`;
  activeIndex = rows.length ? Math.min(Math.max(activeIndex, 0), rows.length - 1) : -1;
  render();
  if (firstRender) {
    firstRender = false;
    el.tablebox.focus({ preventScroll: true });
  }
}

function rowHtml(item, index) {
  const sel = selected.has(item.sku);
  const low = item.qty <= item.reorderPoint;
  return `<div class="row${index === activeIndex ? ' active' : ''}${sel ? ' selected' : ''}" data-sku="${esc(item.sku)}" data-i="${index}" role="row">
    <span class="c-check"><input type="checkbox" ${sel ? 'checked' : ''} tabindex="-1" aria-label="${esc(item.sku)} 선택" /></span>
    <span class="c-sku">${esc(item.sku)}</span>
    <span class="c-name" title="${esc(item.name)}">${esc(item.name)}${low ? '<span class="badge">부족</span>' : ''}</span>
    <span class="c-cat">${esc(item.category)}</span>
    <span class="c-loc">${esc(item.location)}</span>
    <span class="c-qty num ${low ? 'qty-low' : ''}">${count(item.qty)}</span>
    <span class="c-cost num">${item.unitCost === null ? '—' : money(item.unitCost)}</span>
    <span class="c-val num">${item.valueLabel}</span>
    <span class="c-upd">${dateTime(item.updatedAt)}</span>
  </div>`;
}

function render() {
  if (total === 0) {
    el.rows.style.transform = 'translateY(0)';
    el.rows.innerHTML = `<div class="empty"><strong>조건에 맞는 품목이 없습니다</strong>검색어를 줄이거나 필터를 초기화해 보세요. <button class="link" data-action="reset">필터 초기화</button></div>`;
    return;
  }
  const top = el.viewport.scrollTop;
  const start = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const visible = Math.ceil(el.viewport.clientHeight / ROW_H) + OVERSCAN * 2;
  const end = Math.min(rows.length, start + visible);
  el.rows.style.transform = `translateY(${start * ROW_H}px)`;
  el.rows.innerHTML = rows.slice(start, end).map((item, i) => rowHtml(item, start + i)).join('');
}

function syncUrl() {
  const params = toSearchParams(state).toString();
  history.replaceState(null, '', params ? `/?${params}` : '/');
}

function refreshSelectionBar() {
  el.selCount.textContent = String(selected.size);
  el.bulkbar.hidden = selected.size === 0;
}

function openDrawer(sku) {
  api(`/api/items/${encodeURIComponent(sku)}`).then(({ res, body }) => {
    if (!res.ok) return;
    const { item, audit } = body;
    el.drawerBody.innerHTML = `
      <h2>${esc(item.name)}</h2>
      <p class="muted">${esc(item.sku)} · ${esc(item.category)} · ${esc(item.location)}</p>
      <dl class="kv">
        <dt>수량</dt><dd class="${item.low ? 'qty-low' : ''}">${count(item.qty)}${item.low ? ' (재주문점 이하)' : ''}</dd>
        <dt>재주문점</dt><dd>${count(item.reorderPoint)}</dd>
        <dt>단가</dt><dd>${item.unitCost === null ? '권한 없음' : money(item.unitCost)}</dd>
        <dt>금액</dt><dd>${item.valueLabel}</dd>
        <dt>공급사</dt><dd>${esc(item.supplier ?? '권한 없음')}</dd>
        <dt>버전</dt><dd>v${item.version}</dd>
        <dt>최근 수정</dt><dd>${dateTime(item.updatedAt)} · ${esc(item.updatedBy)}</dd>
      </dl>
      <h3 style="font-size:13px;margin:18px 0 6px">이 품목의 이력</h3>
      ${audit.length ? audit.map((a) => `<div class="audit-item"><strong>${esc(a.action)}</strong> ${esc(a.from)} → ${esc(a.to)}
        <div class="muted">${dateTime(a.at)} · ${esc(a.actor)} · <code>${esc(a.hash)}</code></div></div>`).join('') : '<p class="muted">이력이 없습니다.</p>'}
    `;
    el.drawer.hidden = false;
  });
}

function showToast(batch) {
  if (!batch) return;
  lastBatch = batch;
  undoDeadline = Date.now() + batch.undoRemainingMs;
  el.toastText.textContent = `${batch.count}개 품목을 저장했습니다`;
  el.toast.hidden = false;
  clearInterval(toastTimer);
  const tick = () => {
    const left = undoDeadline - Date.now();
    if (left <= 0) {
      clearInterval(toastTimer);
      el.toastUndo.hidden = true;
      el.toastLeft.textContent = '';
      el.toastText.textContent = `${batch.count}개 품목을 저장했습니다 · 되돌릴 수 없음`;
      return;
    }
    el.toastUndo.hidden = false;
    el.toastLeft.textContent = `${Math.ceil(left / 1000)}초`;
  };
  tick();
  toastTimer = setInterval(tick, 250);
}

async function applyBulk() {
  const qty = Number(el.bulkQty.value);
  const reason = el.bulkReason.value.trim();
  if (!Number.isInteger(qty) || qty < 0) {
    el.bulkQty.focus();
    return;
  }
  if (reason.length < 2) {
    el.bulkReason.focus();
    return;
  }
  el.bulkApply.disabled = true;
  lastAttempt = { qty, reason };
  const changes = [...selected].map(([sku, selectedVersion]) => {
    const row = rows.find((r) => r.sku === sku);
    return { sku, qty, expectedVersion: row?.version ?? selectedVersion, reason };
  });
  let res, body;
  try {
    ({ res, body } = await api('/api/items/bulk', {
      method: 'POST',
      body: JSON.stringify({ changes, actor: 'ui', idempotencyKey: `${Date.now()}-${selected.size}` }),
    }));
  } catch {
    el.bulkApply.disabled = false;
    alert('저장하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요.');
    return;
  }
  el.bulkApply.disabled = false;

  if (!res.ok && res.status !== 409) {
    alert(body.rejected?.[0]?.message ?? '저장하지 못했습니다.');
    await load();
    return;
  }
  if (body.applied?.length) showToast(body.batch);
  if (body.rejected?.length) {
    lastRejected = body.rejected;
    const stale = body.rejected.filter((r) => r.code === 'conflict').length;
    el.conflictLead.textContent = stale
      ? `${body.rejected.length}건이 다른 사람의 수정과 겹쳐 저장되지 않았습니다. 최신 값은 아래와 같습니다.`
      : `${body.rejected.length}건이 저장되지 않았습니다.`;
    el.conflictBody.innerHTML = body.rejected
      .map((r) => `<div class="conflict-row"><span>${esc(r.sku ?? '—')}</span><span>${esc(r.message)}</span>
        <span class="now">${r.current ? `지금 ${count(r.current.qty)} (v${r.current.version})` : ''}</span></div>`)
      .join('');
    el.dialog.showModal();
  }
  if (body.applied?.length || body.rejected?.length) {
    // Saved rows leave the selection; rejected rows stay selected so the
    // dialog's retry (or a second look at the bar) still has them.
    for (const a of body.applied ?? []) selected.delete(a.sku);
    refreshSelectionBar();
    if (!body.rejected?.length) {
      el.bulkQty.value = '';
      el.bulkReason.value = '';
    }
  }
  await load();
}

async function undo(batchId) {
  let res, body;
  try {
    ({ res, body } = await api(`/api/batches/${batchId}/undo`, { method: 'POST' }));
  } catch {
    alert('되돌리지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요.');
    return;
  }
  el.toast.hidden = true;
  clearInterval(toastTimer);
  if (!res.ok) {
    alert(body.error === 'undo_expired' ? '되돌릴 수 있는 시간(30초)이 지났습니다.' : '되돌리지 못했습니다.');
  }
  await load();
}

function bind() {
  // Search: never search mid-composition. A Korean syllable is only a syllable
  // after compositionend; querying on every keyup would fire on 'ㅇ', '아', '안'.
  el.q.addEventListener('compositionstart', () => { el.q.dataset.composing = '1'; });
  el.q.addEventListener('compositionend', () => {
    delete el.q.dataset.composing;
    state.q = el.q.value;
    state.page = 1;
    syncUrl();
    load();
  });
  el.q.addEventListener('input', () => {
    if (el.q.dataset.composing) return;
    state.q = el.q.value;
    state.page = 1;
    syncUrl();
    clearTimeout(el.q._t);
    el.q._t = setTimeout(load, 120);
  });

  el.low.addEventListener('change', () => { state.onlyLow = el.low.checked; state.page = 1; syncUrl(); load(); });
  el.category.addEventListener('change', () => { state.category = el.category.value; state.page = 1; syncUrl(); load(); });
  el.sort.addEventListener('change', () => { state.sort = el.sort.value; state.page = 1; syncUrl(); load(); });
  el.reset.addEventListener('click', resetFilters);
  el.role.addEventListener('change', load);

  el.viewport.addEventListener('scroll', () => requestAnimationFrame(render), { passive: true });
  el.rows.addEventListener('click', (event) => {
    const row = event.target.closest('.row');
    if (event.target.matches('[data-action="reset"]')) return resetFilters();
    if (!row) return;
    const index = Number(row.dataset.i);
    const item = rows[index];
    if (event.target.matches('input[type="checkbox"]') || event.shiftKey) {
      toggleSelect(item.sku, index, event.shiftKey);
    } else {
      activeIndex = index;
      render();
      openDrawer(item.sku);
    }
  });

  el.bulkApply.addEventListener('click', applyBulk);
  el.bulkClear.addEventListener('click', () => { selected.clear(); refreshSelectionBar(); render(); });
  el.bulkQty.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyBulk(); });
  el.bulkReason.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyBulk(); });

  el.drawerClose.addEventListener('click', () => { el.drawer.hidden = true; });
  el.auditBtn.addEventListener('click', async () => {
    const params = state.q ? `?sku=${encodeURIComponent(state.q)}` : '';
    const { body } = await api(`/api/audit${params}`);
    el.auditBody.innerHTML = (body.entries ?? []).length
      ? body.entries.map((e) => `<div class="audit-item"><strong>${esc(e.action)}</strong> ${esc(e.sku)} · ${esc(e.from)} → ${esc(e.to)}
          <div class="muted">${dateTime(e.at)} · ${esc(e.actor)} · <code>prev ${esc(e.prevHash)} → ${esc(e.hash)}</code></div></div>`).join('')
      : '<p class="muted">아직 기록이 없습니다.</p>';
    el.auditPanel.hidden = false;
  });
  el.auditClose.addEventListener('click', () => { el.auditPanel.hidden = true; });

  el.toastUndo.addEventListener('click', () => lastBatch && undo(lastBatch.id));
  el.toastClose.addEventListener('click', () => { el.toast.hidden = true; clearInterval(toastTimer); });

  el.conflictRetry.addEventListener('click', () => {
    const fresh = lastRejected
      .filter((r) => r.code === 'conflict' || r.code === 'not_found')
      .map((r) => ({
        sku: r.sku,
        qty: lastAttempt?.qty ?? Number(el.bulkQty.value),
        expectedVersion: r.current?.version,
        reason: lastAttempt?.reason ?? (el.bulkReason.value || '재시도'),
      }))
      .filter((c) => Number.isInteger(c.qty));
    el.dialog.close();
    if (!fresh.length) return;
    api('/api/items/bulk', { method: 'POST', body: JSON.stringify({ changes: fresh, actor: 'ui' }) }).then(load);
  });
  el.conflictClose.addEventListener('click', () => el.dialog.close());

  document.addEventListener('keydown', (event) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '');
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      if (lastBatch && Date.now() < undoDeadline) {
        event.preventDefault();
        undo(lastBatch.id);
      }
      return;
    }
    if (typing || el.dialog.open) return;
    if (event.key === '/') { event.preventDefault(); el.q.focus(); return; }
    if (event.key === 'Escape') { el.drawer.hidden = true; el.auditPanel.hidden = true; return; }
    if (!rows.length) return;
    if (event.key === 'j' || event.key === 'ArrowDown') {
      event.preventDefault();
      activeIndex = Math.min(rows.length - 1, activeIndex + 1);
      scrollActiveIntoView();
      render();
    } else if (event.key === 'k' || event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = Math.max(0, activeIndex - 1);
      scrollActiveIntoView();
      render();
    } else if (event.key === 'x') {
      event.preventDefault();
      toggleSelect(rows[activeIndex]?.sku, activeIndex, false);
    } else if (event.key === 'e') {
      event.preventDefault();
      el.bulkQty.focus();
    } else if (event.key === 'Enter' && rows[activeIndex]) {
      openDrawer(rows[activeIndex].sku);
    }
  });
}

function scrollActiveIntoView() {
  const top = activeIndex * ROW_H;
  const viewTop = el.viewport.scrollTop;
  const viewBottom = viewTop + el.viewport.clientHeight;
  if (top < viewTop) el.viewport.scrollTop = top;
  else if (top + ROW_H > viewBottom) el.viewport.scrollTop = top + ROW_H - el.viewport.clientHeight;
}

function toggleSelect(sku, index, range) {
  if (!sku) return;
  if (range && activeIndex >= 0) {
    const [a, b] = [Math.min(activeIndex, index), Math.max(activeIndex, index)];
    for (let i = a; i <= b; i += 1) selected.set(rows[i].sku, rows[i].version);
  } else if (selected.has(sku)) selected.delete(sku);
  else selected.set(sku, rows[index]?.version);
  refreshSelectionBar();
  render();
}

function resetFilters() {
  state = { q: '', category: 'all', onlyLow: false, sort: 'sku', page: 1, size: state.size };
  el.q.value = '';
  el.low.checked = false;
  el.category.value = 'all';
  el.sort.value = 'sku';
  syncUrl();
  load();
}

function init() {
  el.role.value = 'editor';
  el.q.value = state.q ?? '';
  el.low.checked = Boolean(state.onlyLow);
  el.sort.value = state.sort ?? 'sku';
  bind();
  loadMeta().then(load);
  refreshSelectionBar();
}

init();
