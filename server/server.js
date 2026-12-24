// Stockroom — dependency-free HTTP server.
// Node 22 stdlib only: no framework, no bundler, no node_modules. The engine is
// the same ESM the browser loads, so the list on screen and the JSON the tests
// assert on come from one implementation.

import { createServer as createHttpServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { extname, join, resolve, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createIndex, fromSearchParams } from '../src/engine/query.js';
import { planBulk, planUndo, roleOf, ROLES, undoRemaining } from '../src/engine/queue.js';
import { money } from '../src/engine/format.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

class Store {
  constructor(file) {
    this.file = file;
    this.doc = JSON.parse(readFileSync(file, 'utf8'));
    this.items = this.doc.items;
    this.bySku = new Map(this.items.map((i) => [i.sku, i]));
    this.batches = new Map();
    this.idempotency = new Map();
  }

  save() {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.doc));
    renameSync(tmp, this.file);
  }

  all() {
    return [...this.bySku.values()];
  }
}

class Audit {
  constructor(file) {
    this.file = file;
    this.prevHash = 'genesis';
    this.entries = [];
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      return;
    }
    // Continue an existing chain after a restart instead of writing "genesis"
    // on top of lines that are already in the file.
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        this.entries.push(JSON.parse(line));
      } catch {
        // ignore a torn trailing line
      }
    }
    const last = this.entries[this.entries.length - 1];
    if (last?.hash) this.prevHash = last.hash;
  }

  append(entry) {
    const seq = this.entries.length + 1;
    const body = { seq, at: new Date().toISOString(), prevHash: this.prevHash, ...entry };
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
    const full = { ...body, hash };
    this.entries.push(full);
    this.prevHash = hash;
    appendFileSync(this.file, JSON.stringify(full) + '\n');
    return full;
  }
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req, limit = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('payload too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid json'), { status: 400 });
  }
}

/** Cost is stripped server-side for a viewer: hiding it in CSS is not hiding it. */
function present(item, role) {
  const { version, updatedAt, updatedBy, ...rest } = item;
  const base = { ...rest, version, updatedAt, updatedBy };
  if (!ROLES[role].canEditCost) {
    base.unitCost = null;
    delete base.supplier;
  }
  base.value = base.unitCost === null ? null : item.qty * item.unitCost;
  base.valueLabel = base.value === null ? '—' : money(base.value);
  base.low = item.qty <= item.reorderPoint;
  return base;
}

export function createServer({ itemsPath, auditPath, now = () => Date.now(), staticRoot = join(ROOT, 'public') } = {}) {
  const store = new Store(itemsPath ?? join(ROOT, 'data', 'items.json'));
  const audit = new Audit(auditPath ?? join(ROOT, 'data', 'audit.jsonl'));
  const index = createIndex(store.all());

  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const role = roleOf(req.headers['x-role']);

    try {
      if (url.pathname === '/api/meta') {
        return json(res, 200, {
          role,
          roles: Object.keys(ROLES),
          categories: [...new Set(store.all().map((i) => i.category))].sort(),
          total: store.bySku.size,
          generatedAt: store.doc.generatedAt ?? null,
          undoWindowMs: 30_000,
        });
      }

      if (url.pathname === '/api/items' && req.method === 'GET') {
        const state = fromSearchParams(url.search);
        const result = index.query(state);
        return json(res, 200, {
          ...result,
          rows: result.rows.map((i) => present(i, role)),
        });
      }

      if (url.pathname.startsWith('/api/items/') && req.method === 'GET') {
        const sku = decodeURIComponent(url.pathname.slice('/api/items/'.length));
        const item = store.bySku.get(sku);
        if (!item) return json(res, 404, { error: 'not_found', sku });
        return json(res, 200, { item: present(item, role), audit: audit.entries.filter((e) => e.sku === sku).slice(-20) });
      }

      if (url.pathname === '/api/items/bulk' && req.method === 'POST') {
        const body = await readBody(req);
        const key = body.idempotencyKey || req.headers['idempotency-key'];
        if (key && store.idempotency.has(key)) {
          const cached = store.idempotency.get(key);
          return json(res, cached.status, { ...cached.body, replayed: true });
        }

        if (!ROLES[role].canEditQty) {
          return json(res, 403, { error: 'forbidden', rejected: [{ code: 'forbidden', message: '이 역할은 수량을 고칠 수 없습니다.' }] });
        }

        const plan = planBulk(body.changes, Object.fromEntries(store.bySku), role);
        const actor = String(body.actor ?? 'unknown').slice(0, 40);

        if (plan.applied.length > 0) {
          for (const change of plan.applied) {
            const item = store.bySku.get(change.sku);
            item.qty = change.qty;
            item.version += 1;
            item.updatedAt = new Date(now()).toISOString();
            item.updatedBy = actor;
          }
          store.save();
          index.invalidate();
        }

        let batch = null;
        if (plan.applied.length > 0) {
          batch = {
            id: randomUUID(),
            appliedAt: now(),
            actor,
            changes: plan.applied,
          };
          store.batches.set(batch.id, batch);
          for (const change of plan.applied) {
            audit.append({
              action: 'qty.set',
              sku: change.sku,
              from: change.prevQty,
              to: change.qty,
              reason: change.reason,
              actor,
              batchId: batch.id,
            });
          }
        }

        const status = plan.applied.length === 0 && plan.rejected.some((r) => r.code === 'conflict') ? 409 : 200;
        const body_ = {
          applied: plan.applied.map((c) => ({ sku: c.sku, qty: c.qty, prevQty: c.prevQty })),
          rejected: plan.rejected,
          batch: batch && {
            id: batch.id,
            appliedAt: new Date(batch.appliedAt).toISOString(),
            undoRemainingMs: undoRemaining(batch, now()),
            count: batch.changes.length,
          },
        };
        if (key) {
          store.idempotency.set(key, { status, body: body_ });
          if (store.idempotency.size > 200) store.idempotency.delete(store.idempotency.keys().next().value);
        }
        return json(res, status, body_);
      }

      if (url.pathname.startsWith('/api/batches/') && url.pathname.endsWith('/undo') && req.method === 'POST') {
        const id = url.pathname.split('/')[3];
        const batch = store.batches.get(id);
        if (!batch) return json(res, 404, { error: 'batch_not_found' });
        if (!ROLES[role].canUndo) return json(res, 403, { error: 'forbidden' });

        const plan = planUndo(batch, Object.fromEntries(store.bySku), now());
        if (plan.status === 'expired') {
          return json(res, 410, { error: 'undo_expired', ageMs: plan.age, conflicts: [] });
        }
        if (plan.status === 'gone') return json(res, 409, { error: 'already_undone' });

        for (const restore of plan.restore) {
          const item = store.bySku.get(restore.sku);
          const from = item.qty;
          item.qty = restore.qty;
          item.version += 1;
          item.updatedAt = new Date(now()).toISOString();
          item.updatedBy = 'undo';
          audit.append({ action: 'batch.undo', sku: restore.sku, from, to: restore.qty, actor: 'undo', batchId: id });
        }
        batch.undone = plan.restore.length > 0;
        if (batch.undone) {
          store.save();
          index.invalidate();
        }

        return json(res, plan.conflicts.length && plan.restore.length === 0 ? 409 : 200, {
          status: plan.status,
          restored: plan.restore,
          conflicts: plan.conflicts,
        });
      }

      if (url.pathname === '/api/batches' && req.method === 'GET') {
        const open = [...store.batches.values()].filter((b) => !b.undone && undoRemaining(b, now()) > 0);
        return json(
          res,
          200,
          open.map((b) => ({ id: b.id, count: b.changes.length, undoRemainingMs: undoRemaining(b, now()) })),
        );
      }

      if (url.pathname === '/api/audit' && req.method === 'GET') {
        const limit = Math.min(200, Number(url.searchParams.get('limit')) || 50);
        const sku = url.searchParams.get('sku');
        const rows = (sku ? audit.entries.filter((e) => e.sku === sku) : audit.entries).slice(-limit).reverse();
        return json(res, 200, { entries: rows, chained: audit.entries.length });
      }

      if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'no_such_endpoint' });

      // --- static files -------------------------------------------------------
      let path = decodeURIComponent(url.pathname);
      if (path === '/') path = '/index.html';
      // Two roots: the shipped UI in public/, and the engine modules the browser
      // imports from src/. The /src/ root is ROOT/src itself (not ROOT), so an
      // encoded '/src/..%2Fdata%2Fitems.json' cannot walk out into the store.
      const isSrc = path.startsWith('/src/');
      const root = isSrc ? join(ROOT, 'src') : staticRoot;
      const rel = isSrc ? path.slice('/src'.length) : path;
      const filePath = normalize(join(root, rel));
      if (!filePath.startsWith(root + '/')) {
        return json(res, 403, { error: 'path_traversal' });
      }
      if (!existsSync(filePath)) {
        // A missing asset inside a single-page app should still render the app,
        // but /api is handled above, so a plain 404 is honest here.
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('404');
      }
      const body = readFileSync(filePath);
      res.writeHead(200, {
        'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'cache-control': extname(filePath) === '.html' ? 'no-store' : 'public, max-age=60',
      });
      res.end(body);
    } catch (error) {
      const status = error.status ?? 500;
      json(res, status, { error: status === 500 ? 'internal_error' : error.message });
    }
  });

  return { server, store, audit };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8787);
  const itemsPath = process.env.ITEMS ?? join(ROOT, 'data', 'items.json');
  if (!existsSync(itemsPath)) {
    console.error(`no data at ${itemsPath} — run: npm run seed`);
    process.exit(1);
  }
  const { server } = createServer({ itemsPath, auditPath: process.env.AUDIT ?? join(ROOT, 'data', 'audit.jsonl') });
  server.listen(port, () => console.log(`Stockroom on http://localhost:${port}`));
}
