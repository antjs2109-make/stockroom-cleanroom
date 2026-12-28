# Stockroom — a clean-room rebuild of an internal stock ledger

> **Clean-Room Build:** ShopFloor Ledger (prototype: Stockroom) independently replicates the core inventory-ledger workflows of Sortly / Fishbowl Inventory — list, detail, bulk quantity edit with 30-second undo — with **0% copied UI assets or source code**, written from a words-only spec (round-1 architecture plan submitted separately).  
> **Architecture:** Node.js standard library only (Node 20+, zero dependencies — no framework, no bundler): `node:http` API + vanilla JS UI, server-enforced 3 roles, append-only hash-chained audit log. **2,020 lines** across 11 files, **5,000-row** deterministic seed; AI-assisted scaffolding was read, run and verified line-by-line (AI disclosure in the round-1 submission pack).  
> **Quickstart:** `npm run seed && npm start` → http://localhost:8787 (seed generated locally, zero external keys required) · `node --test tests/*.test.js` → **28 tests**, 28 pass · **13** manual UI flows verified (TEST-PLAN in the submission pack).

List · detail · bulk quantity edit, with a 30-second undo and honest conflict handling.
Node 22 standard library only. No framework, no bundler, no `node_modules`.

Built as the round-1 design submission for **Clone Hackathon (haX.baby)**; the architecture plan is
submitted separately with the round-1 application.

## Run

```bash
npm run seed                  # deterministic 5,000-row fixture -> data/items.json
npm start                     # http://localhost:8787
node --test tests/*.test.js   # 28 tests
npm run bench                 # list and bulk-edit timings
```

Node 20 or newer. Nothing to install.

## What it does

- **List** 5,000 rows: server-side search/filter/sort/page, fixed-height windowed rendering, filters kept
  in the URL, three roles (`viewer` / `editor` / `admin`) enforced server-side, cost fields removed from a
  viewer's payload rather than hidden in CSS.
- **Detail** drawer: quantity, reorder point, cost, version, last editor, and that item's own audit trail.
- **Bulk quantity edit** across pages: one request, per-row expected version, 30-second server-enforced
  undo, idempotency key against double submit, and a 409 that carries the current value instead of
  overwriting it.
- **Audit log**: append-only, hash-chained (`prevHash` = previous entry's `hash`), one entry per changed row,
  continued from the existing `data/audit.jsonl` after a restart.
- **Static serving**: only `public/` and `src/` are reachable; an encoded traversal such as
  `/src/..%2Fdata%2Fitems.json` is refused with 403, so a viewer cannot read the store past the API's
  cost masking.

## Layout

```
src/engine/format.js     ko-KR / Asia/Seoul pinned formatting
src/engine/query.js      search, sort, page, facets, ListIndex cache
src/engine/queue.js      bulk planning, undo planning, roles, validation
server/server.js         node:http API, static files, atomic JSON store, audit chain
public/                  index.html, app.js, styles.css (no build step)
tests/                   17 engine + 11 HTTP tests
scripts/seed.js          5,000-row deterministic fixture
scripts/bench.js         timings on the fixture
```

## Keyboard

`/` search · `j` / `k` move · `x` select · `e` quantity · `Enter` detail · `Esc` close · `Ctrl/⌘+Z` undo.

## What is not implemented

No optimistic UI (deliberate — see architecture §4), substring search only, single-file JSON store, Korean
UI strings without an i18n layer, and no deployment config. Stated rather than hidden.

## Licence

MIT.
