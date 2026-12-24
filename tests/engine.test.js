import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeQuery, tokenize, query, toSearchParams, fromSearchParams, clampSize } from '../src/engine/query.js';
import { planBulk, planUndo, undoRemaining, validateChange, roleOf, MAX_QTY } from '../src/engine/queue.js';
import { money, delta, dateTime, daysUntil } from '../src/engine/format.js';

const items = [
  { sku: 'BRK-0001', name: '육각 볼트 M8 30mm (아연)', category: '체결', location: 'A-01-3', qty: 420, reorderPoint: 150, unitCost: 120, supplier: '대한파스너', version: 1, updatedAt: '2026-12-10T09:00:00Z' },
  { sku: 'BRK-0002', name: '육각 너트 M8 (아연)', category: '체결', location: 'A-01-4', qty: 96, reorderPoint: 150, unitCost: 60, supplier: '대한파스너', version: 2, updatedAt: '2026-12-11T09:00:00Z' },
  { sku: 'BRG-0100', name: '깊은홈 볼베어링 6204', category: '베어링', location: 'B-02-1', qty: 38, reorderPoint: 40, unitCost: 3800, supplier: '한국베어링', version: 1, updatedAt: '2026-12-09T09:00:00Z' },
  { sku: 'SNS-0200', name: '근접센서 M12 PNP', category: '센서', location: 'C-01-2', qty: 14, reorderPoint: 20, unitCost: 21500, supplier: '오토닉스', version: 3, updatedAt: '2026-12-08T09:00:00Z' },
];

const bySku = Object.fromEntries(items.map((i) => [i.sku, i]));

test('search normalises NFC and strips zero-width characters pasted from Excel', () => {
  const decomposed = '볼트'.normalize('NFD');
  assert.equal(normalizeQuery(decomposed), '볼트');
  assert.equal(normalizeQuery('  BRK\u200B-0001  '), 'BRK-0001');
  assert.deepEqual(tokenize('  m8   볼트 '), ['m8', '볼트']);
});

test('every token must match, across name, sku, category, vendor', () => {
  const hit = query(items, { q: '볼트 m8' });
  assert.equal(hit.total, 1);
  assert.equal(hit.rows[0].sku, 'BRK-0001');
  assert.equal(query(items, { q: 'M8 아연' }).total, 2); // both M8 rows are zinc-plated
  assert.equal(query(items, { q: '볼트 아연' }).total, 1);
  assert.equal(query(items, { q: '오토닉스' }).total, 1);
  assert.equal(query(items, { q: '없는품목' }).total, 0);
});

test('low-stock facet counts the whole set, filtering returns only low rows', () => {
  const all = query(items, {});
  assert.equal(all.facets.low, 3); // 96<=150, 38<=40, 14<=20
  const low = query(items, { onlyLow: true });
  assert.equal(low.total, 3);
  assert.ok(low.rows.every((r) => r.qty <= r.reorderPoint));
});

test('sorting is total: qty ties break on sku, so paging never duplicates a row', () => {
  const rows = query(items, { sort: 'qty_asc', size: 25 }).rows.map((r) => r.sku);
  assert.deepEqual(rows, ['SNS-0200', 'BRG-0100', 'BRK-0002', 'BRK-0001']);
  const duplicated = items.concat([{ ...items[1], sku: 'BRK-0003' }]);
  const sorted = query(duplicated, { sort: 'qty_asc' }).rows.map((r) => r.sku);
  assert.deepEqual(sorted, ['SNS-0200', 'BRG-0100', 'BRK-0002', 'BRK-0003', 'BRK-0001']);
});

test('page is clamped into range instead of returning an empty table', () => {
  const result = query(items, { page: 99, size: 25 });
  assert.equal(result.page, 1);
  assert.equal(result.pages, 1);
  assert.equal(clampSize('37'), 50);
  assert.equal(clampSize('200'), 200);
});

test('URL state round-trips and omits defaults', () => {
  const params = toSearchParams({ q: '볼트', category: '체결', onlyLow: true, sort: 'qty_asc', page: 2, size: 25 });
  assert.equal(params.toString(), 'q=%EB%B3%BC%ED%8A%B8&category=%EC%B2%B4%EA%B2%B0&low=1&sort=qty_asc&page=2&size=25');
  assert.deepEqual(fromSearchParams('?' + params.toString()), {
    q: '볼트', category: '체결', onlyLow: true, sort: 'qty_asc', page: 2, size: 25,
  });
  assert.equal(toSearchParams({ sort: 'sku', page: 1, size: 50 }).toString(), '');
});

test('quantity validation names the reason it refuses', () => {
  const item = bySku['BRK-0001'];
  assert.equal(validateChange({ sku: 'BRK-0001', qty: 10, reason: '조사' }, item, 'editor'), null);
  assert.equal(validateChange({ sku: 'BRK-0001', qty: 1.5, reason: '조사' }, item, 'editor').code, 'not_integer');
  assert.equal(validateChange({ sku: 'BRK-0001', qty: MAX_QTY + 1, reason: '조사' }, item, 'editor').code, 'out_of_range');
  assert.equal(validateChange({ sku: 'BRK-0001', qty: 420, reason: '조사' }, item, 'editor').code, 'no_change');
  assert.equal(validateChange({ sku: 'BRK-0001', qty: 1, reason: '' }, item, 'editor').code, 'reason_required');
  assert.equal(validateChange({ sku: 'BRK-0001', qty: 1, reason: '조사' }, item, 'viewer').code, 'forbidden');
  assert.equal(validateChange({ sku: 'NOPE', qty: 1, reason: '조사' }, undefined, 'editor').code, 'not_found');
});

test('stale version is a conflict that carries the current value', () => {
  const problem = validateChange({ sku: 'BRK-0002', qty: 5, expectedVersion: 1, reason: '조사' }, bySku['BRK-0002'], 'editor');
  assert.equal(problem.code, 'conflict');
  assert.equal(problem.current.version, 2);
  assert.equal(problem.current.qty, 96);
});

test('a bulk edit saves the good rows and reports the stale ones', () => {
  const plan = planBulk(
    [
      { sku: 'BRK-0001', qty: 400, expectedVersion: 1, reason: '재고조사' },
      { sku: 'BRK-0002', qty: 100, expectedVersion: 1, reason: '재고조사' },
      { sku: 'ZZ-0001', qty: 1, reason: '재고조사' },
    ],
    bySku,
    'editor',
  );
  assert.equal(plan.applied.length, 1);
  assert.equal(plan.applied[0].prevQty, 420);
  assert.deepEqual(plan.rejected.map((r) => r.code), ['conflict', 'not_found']);
});

test('duplicate sku in one batch is refused before it can half-apply', () => {
  const plan = planBulk(
    [
      { sku: 'BRK-0001', qty: 1, reason: '조사' },
      { sku: 'BRK-0001', qty: 2, reason: '조사' },
    ],
    bySku,
    'editor',
  );
  assert.equal(plan.applied.length, 1);
  assert.equal(plan.rejected[0].code, 'duplicate');
});

test('undo restores within the window, expires after 30s', () => {
  const appliedAt = 1_000_000;
  const batch = { appliedAt, undone: false, changes: [{ sku: 'BRK-0001', qty: 400, prevQty: 420 }] };
  const after = { ...bySku, 'BRK-0001': { ...bySku['BRK-0001'], qty: 400 } };
  assert.equal(planUndo(batch, after, appliedAt + 5_000).status, 'ok');
  assert.deepEqual(planUndo(batch, after, appliedAt + 5_000).restore, [{ sku: 'BRK-0001', qty: 420 }]);
  assert.equal(planUndo(batch, after, appliedAt + 30_001).status, 'expired');
  assert.equal(undoRemaining(batch, appliedAt + 10_000), 20_000);
  assert.equal(undoRemaining(batch, appliedAt + 31_000), 0);
});

test('undo after someone else edited the row reports a conflict, not a silent overwrite', () => {
  const batch = { appliedAt: 0, undone: false, changes: [{ sku: 'BRK-0001', qty: 400, prevQty: 420 }] };
  const moved = { ...bySku, 'BRK-0001': { ...bySku['BRK-0001'], qty: 380 } };
  const plan = planUndo(batch, moved, 1_000);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.conflicts[0].code, 'moved');
  assert.equal(plan.conflicts[0].current, 380);
  assert.equal(plan.restore.length, 0);
});

test('undo of a batch where only some rows moved is partial', () => {
  const batch = {
    appliedAt: 0,
    undone: false,
    changes: [
      { sku: 'BRK-0001', qty: 400, prevQty: 420 },
      { sku: 'BRK-0002', qty: 90, prevQty: 96 },
    ],
  };
  const state = {
    ...bySku,
    'BRK-0001': { ...bySku['BRK-0001'], qty: 400 },
    'BRK-0002': { ...bySku['BRK-0002'], qty: 88 },
  };
  const plan = planUndo(batch, state, 1_000);
  assert.equal(plan.status, 'partial');
  assert.deepEqual(plan.restore, [{ sku: 'BRK-0001', qty: 420 }]);
  assert.deepEqual(plan.conflicts.map((c) => c.sku), ['BRK-0002']);
});

test('role mapping falls back to the least privilege', () => {
  assert.equal(roleOf('admin'), 'admin');
  assert.equal(roleOf(undefined), 'editor');
  assert.equal(roleOf('root'), 'viewer');
  assert.equal(roleOf('EDITOR'), 'editor');
});

test('formatting is locale-pinned and timezone-pinned', () => {
  assert.equal(money(1234567), '₩1,234,567');
  assert.equal(money(null), '—');
  assert.equal(delta(12), '+12');
  assert.equal(delta(-3), '-3');
  assert.equal(delta(0), '0');
  assert.equal(dateTime('2026-12-11T09:39:00Z'), '2026. 12. 11. 18:39');
});

test('daysUntil counts Seoul calendar days, not 24h blocks', () => {
  const now = new Date('2026-12-11T23:30:00+09:00');
  assert.equal(daysUntil('2026-12-12T00:10:00+09:00', now), 1);
  assert.equal(daysUntil('2026-12-11T23:59:00+09:00', now), 0);
});

test('ListIndex agrees with the pure query on every filter/sort combination', async () => {
  const { createIndex } = await import('../src/engine/query.js');
  const pool = [];
  for (let i = 0; i < 120; i += 1) {
    pool.push({
      sku: `BRK-${String(1000 + i).padStart(4, '0')}`,
      name: i % 3 === 0 ? `볼트 M8 #${i}` : `너트 M8 #${i}`,
      category: ['체결', '베어링', '센서'][i % 3],
      location: `A-${i % 9}`,
      qty: (i * 7) % 120,
      reorderPoint: 30,
      unitCost: 100 + i,
      supplier: '대한파스너',
      version: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
    });
  }
  const index = createIndex(pool);
  const sorts = ['sku', 'name', 'qty_asc', 'qty_desc', 'updated_desc', 'value_desc'];
  const queries = ['', '볼트', 'm8', '센서'];
  for (const sort of sorts) {
    for (const q of queries) {
      for (const onlyLow of [false, true]) {
        for (const category of ['all', '체결']) {
          const a = query(pool, { sort, q, onlyLow, category, size: 25, page: 2 });
          const b = index.query({ sort, q, onlyLow, category, size: 25, page: 2 });
          assert.deepEqual(b.rows.map((r) => r.sku), a.rows.map((r) => r.sku), `${sort}/${q}/${onlyLow}/${category}`);
          assert.equal(b.total, a.total);
          assert.equal(b.pages, a.pages);
        }
      }
    }
  }
  // A mutation must not be served from a stale cached order.
  pool[0].qty = 9999;
  index.invalidate();
  const after = index.query({ sort: 'qty_desc', size: 1 });
  assert.equal(after.rows[0].qty, 9999);
});
