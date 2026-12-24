import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createServer } from '../server/server.js';
import { BASE_ITEMS } from '../scripts/seed.js';

function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'stockroom-'));
  const itemsPath = join(dir, 'items.json');
  const auditPath = join(dir, 'audit.jsonl');
  const items = BASE_ITEMS.map((item, i) => ({
    ...item,
    version: 1,
    updatedAt: '2026-12-10T09:00:00.000Z',
    updatedBy: '김정산',
    name: i === 0 ? '볼트 M8' : item.name,
  }));
  writeFileSync(itemsPath, JSON.stringify({ generatedAt: '2026-12-11T00:00:00.000Z', items }));

  let clock = 1_800_000_000_000;
  const { server, store } = createServer({ itemsPath, auditPath, now: () => clock });
  return new Promise((resolve) => {
    server.listen(0, () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        store,
        auditPath,
        itemsPath,
        advance: (ms) => { clock += ms; },
        close: () => new Promise((done) => server.close(done)),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      });
    });
  });
}

async function req(base, path, { role = 'editor', method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'x-role': role, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const bulk = (changes, extra = {}) => ({ changes, actor: '테스트', ...extra });

test('the API hides cost from a viewer server-side, not in CSS', async () => {
  const app = await boot();
  try {
    const list = await req(app.base, '/api/items', { role: 'viewer' });
    assert.equal(list.status, 200);
    assert.ok(list.body.rows.length > 0);
    assert.ok(list.body.rows.every((r) => r.unitCost === null && r.value === null));
    assert.ok(list.body.rows.every((r) => r.supplier === undefined));

    const admin = await req(app.base, '/api/items', { role: 'admin' });
    assert.ok(admin.body.rows.every((r) => typeof r.unitCost === 'number'));
  } finally { await app.close(); app.cleanup(); }
});

test('a bulk edit bumps the version and appends hash-chained audit rows', async () => {
  const app = await boot();
  try {
    const before = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    const res = await req(app.base, '/api/items/bulk', {
      method: 'POST',
      body: bulk([{ sku: 'BRK-0001', qty: 300, expectedVersion: 1, reason: '12월 재고조사' }]),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.applied.length, 1);
    assert.equal(res.body.batch.count, 1);

    const after = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    assert.equal(after.body.item.qty, 300);
    assert.equal(after.body.item.version, before.body.item.version + 1);

    const log = await req(app.base, '/api/audit', { role: 'admin' });
    assert.equal(log.body.entries[0].action, 'qty.set');
    assert.equal(log.body.entries[0].from, 420);
    assert.equal(log.body.entries[0].to, 300);

    const lines = readFileSync(app.auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (let i = 1; i < lines.length; i += 1) assert.equal(lines[i].prevHash, lines[i - 1].hash);
  } finally { await app.close(); app.cleanup(); }
});

test('a replayed idempotency key returns the first result and does not apply twice', async () => {
  const app = await boot();
  try {
    const body = bulk([{ sku: 'BRK-0002', qty: 200, reason: '재고조사' }], { idempotencyKey: 'k-1' });
    const first = await req(app.base, '/api/items/bulk', { method: 'POST', body });
    const second = await req(app.base, '/api/items/bulk', { method: 'POST', body });
    assert.equal(first.status, 200);
    assert.equal(second.body.replayed, true);
    const item = await req(app.base, '/api/items/BRK-0002', { role: 'admin' });
    assert.equal(item.body.item.qty, 200);
    assert.equal(item.body.item.version, 2);
  } finally { await app.close(); app.cleanup(); }
});

test('a stale expectedVersion is refused with 409 and the current value attached', async () => {
  const app = await boot();
  try {
    const res = await req(app.base, '/api/items/bulk', {
      method: 'POST',
      body: bulk([{ sku: 'BRK-0002', qty: 1, expectedVersion: 9, reason: '재고조사' }]),
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.applied.length, 0);
    assert.equal(res.body.rejected[0].code, 'conflict');
    assert.equal(res.body.rejected[0].current.qty, 96);
    const item = await req(app.base, '/api/items/BRK-0002', { role: 'admin' });
    assert.equal(item.body.item.qty, 96);
  } finally { await app.close(); app.cleanup(); }
});

test('undo restores the exact previous quantities, once', async () => {
  const app = await boot();
  try {
    const res = await req(app.base, '/api/items/bulk', {
      method: 'POST',
      body: bulk([
        { sku: 'BRK-0001', qty: 10, reason: '조사' },
        { sku: 'BRG-0100', qty: 11, reason: '조사' },
      ]),
    });
    const id = res.body.batch.id;
    const undo = await req(app.base, `/api/batches/${id}/undo`, { method: 'POST' });
    assert.equal(undo.status, 200);
    assert.equal(undo.body.status, 'ok');
    const a = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    const b = await req(app.base, '/api/items/BRG-0100', { role: 'admin' });
    assert.equal(a.body.item.qty, 420);
    assert.equal(b.body.item.qty, 38);

    const again = await req(app.base, `/api/batches/${id}/undo`, { method: 'POST' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'already_undone');
  } finally { await app.close(); app.cleanup(); }
});

test('undo after the 30-second window is refused with 410', async () => {
  const app = await boot();
  try {
    const res = await req(app.base, '/api/items/bulk', { method: 'POST', body: bulk([{ sku: 'BRK-0001', qty: 10, reason: '조사' }]) });
    app.advance(30_001);
    const undo = await req(app.base, `/api/batches/${res.body.batch.id}/undo`, { method: 'POST' });
    assert.equal(undo.status, 410);
    assert.equal(undo.body.error, 'undo_expired');
    const item = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    assert.equal(item.body.item.qty, 10);
  } finally { await app.close(); app.cleanup(); }
});

test('undo refuses to throw away a later edit to the same row', async () => {
  const app = await boot();
  try {
    const first = await req(app.base, '/api/items/bulk', { method: 'POST', body: bulk([{ sku: 'BRK-0001', qty: 10, reason: '조사' }]) });
    await req(app.base, '/api/items/bulk', { method: 'POST', body: bulk([{ sku: 'BRK-0001', qty: 12, reason: '추가' }]) });
    const undo = await req(app.base, `/api/batches/${first.body.batch.id}/undo`, { method: 'POST' });
    assert.equal(undo.status, 409);
    assert.equal(undo.body.conflicts[0].current, 12);
    const item = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    assert.equal(item.body.item.qty, 12);
  } finally { await app.close(); app.cleanup(); }
});

test('a viewer cannot write at all', async () => {
  const app = await boot();
  try {
    const res = await req(app.base, '/api/items/bulk', {
      role: 'viewer',
      method: 'POST',
      body: bulk([{ sku: 'BRK-0001', qty: 1, reason: '조사' }]),
    });
    assert.equal(res.status, 403);
    const item = await req(app.base, '/api/items/BRK-0001', { role: 'admin' });
    assert.equal(item.body.item.qty, 420);
  } finally { await app.close(); app.cleanup(); }
});

test('non-integer, out-of-range and reasonless rows are refused individually', async () => {
  const app = await boot();
  try {
    const res = await req(app.base, '/api/items/bulk', {
      method: 'POST',
      body: bulk([
        { sku: 'BRK-0001', qty: 2.5, reason: '조사' },
        { sku: 'BRK-0002', qty: -1, reason: '조사' },
        { sku: 'BRG-0100', qty: 5, reason: '' },
      ]),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.applied.length, 0);
    assert.deepEqual(res.body.rejected.map((r) => r.code), ['not_integer', 'out_of_range', 'reason_required']);
  } finally { await app.close(); app.cleanup(); }
});

test('static serving refuses a traversal attempt and unknown assets', async () => {
  const app = await boot();
  try {
    const traversal = await fetch(`${app.base}/..%2Fpackage.json`);
    assert.ok([403, 404].includes(traversal.status));
    const missing = await fetch(`${app.base}/nope.css`);
    assert.equal(missing.status, 404);
    const index = await fetch(`${app.base}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /Stockroom/);
  } finally { await app.close(); app.cleanup(); }
});

test('list pagination and low-stock filter agree with the query engine', async () => {
  const app = await boot();
  try {
    const page = await req(app.base, '/api/items?size=25&page=1&sort=qty_asc');
    assert.equal(page.body.size, 25);
    assert.equal(page.body.pages, 1);
    assert.equal(page.body.rows[0].qty, 0);
    const low = await req(app.base, '/api/items?low=1&size=200');
    const all = await req(app.base, '/api/items?size=200');
    assert.ok(low.body.total > 0);
    assert.equal(low.body.total, all.body.facets.low);
    assert.ok(low.body.rows.every((r) => r.qty <= r.reorderPoint));
  } finally { await app.close(); app.cleanup(); }
});
