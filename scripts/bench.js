// Measures the two things the submission claims: the 5,000-row list is not the
// bottleneck, and a bulk edit of 200 rows is one write, not 200.
//   npm run bench
import { performance } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, createIndex } from '../src/engine/query.js';
import { planBulk } from '../src/engine/queue.js';

const here = dirname(fileURLToPath(import.meta.url));
const { items } = JSON.parse(readFileSync(resolve(here, '..', 'data', 'items.json'), 'utf8'));

function time(label, fn, runs = 200) {
  fn(); // warm-up
  const start = performance.now();
  for (let i = 0; i < runs; i += 1) fn();
  const ms = (performance.now() - start) / runs;
  console.log(`${label.padEnd(38)} ${ms.toFixed(2)} ms/op  (${runs} runs, ${items.length} rows)`);
  return ms;
}

console.log('\n— pure query (no cache) —');
time('list, no filter, page 1', () => query(items, { page: 1, size: 50 }));
time('list, Korean text search', () => query(items, { q: '볼트', sort: 'sku' }));
time('list, low stock only, sorted by qty', () => query(items, { onlyLow: true, sort: 'qty_asc' }));

const index = createIndex(items);
console.log('\n— ListIndex (what the server serves) —');
time('list, no filter, page 1', () => index.query({ page: 1, size: 50 }));
time('list, Korean text search', () => index.query({ q: '볼트', sort: 'sku' }));
time('list, low stock only, sorted by qty', () => index.query({ onlyLow: true, sort: 'qty_asc' }));
time('list, deep page (page 90)', () => index.query({ page: 90, size: 50 }));

const bySku = Object.fromEntries(items.map((i) => [i.sku, i]));
const changes = items.slice(0, 200).map((item) => ({ sku: item.sku, qty: item.qty + 1, reason: 'bench' }));
time('validate a 200-row bulk edit', () => planBulk(changes, bySku, 'editor'), 50);
