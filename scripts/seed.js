// Deterministic seed data. Kept out of git as a built artefact: `npm run seed`.
// 12 base items for tests, plus a generated 5,000-row set for the virtual table.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(here, '..', 'data');

export const BASE_ITEMS = [
  { sku: 'BRK-0001', name: '육각 볼트 M8 30mm (아연)', category: '체결', location: 'A-01-3', qty: 420, reorderPoint: 150, unitCost: 120, supplier: '대한파스너' },
  { sku: 'BRK-0002', name: '육각 너트 M8 (아연)', category: '체결', location: 'A-01-4', qty: 96, reorderPoint: 150, unitCost: 60, supplier: '대한파스너' },
  { sku: 'BRG-0100', name: '깊은홈 볼베어링 6204', category: '베어링', location: 'B-02-1', qty: 38, reorderPoint: 40, unitCost: 3800, supplier: '한국베어링' },
  { sku: 'BRG-0101', name: '깊은홈 볼베어링 6205', category: '베어링', location: 'B-02-2', qty: 0, reorderPoint: 25, unitCost: 4600, supplier: '한국베어링' },
  { sku: 'SNS-0200', name: '근접센서 M12 PNP', category: '센서', location: 'C-01-2', qty: 14, reorderPoint: 20, unitCost: 21500, supplier: '오토닉스' },
  { sku: 'SNS-0201', name: '포토센서 투과형 10m', category: '센서', location: 'C-01-3', qty: 7, reorderPoint: 10, unitCost: 34000, supplier: '오토닉스' },
  { sku: 'CBL-0300', name: '실드 케이블 4C×0.75 100m', category: '전선', location: 'D-03-1', qty: 21, reorderPoint: 12, unitCost: 89000, supplier: 'LS전선' },
  { sku: 'CBL-0301', name: '타이랩 200mm (100개입)', category: '전선', location: 'D-03-9', qty: 640, reorderPoint: 200, unitCost: 2100, supplier: '동양산업' },
  { sku: 'FLT-0400', name: '에어필터 1/4" 5µm', category: '공기구', location: 'E-01-1', qty: 52, reorderPoint: 30, unitCost: 7200, supplier: 'SMC코리아' },
  { sku: 'FLT-0401', name: '오일필터 3/8"', category: '공기구', location: 'E-01-2', qty: 9, reorderPoint: 25, unitCost: 9800, supplier: 'SMC코리아' },
  { sku: 'PLT-0500', name: 'PP 시트 1T 1000×2000', category: '판재', location: 'F-01-1', qty: 33, reorderPoint: 15, unitCost: 27000, supplier: '한성플라스틱' },
  { sku: 'PLT-0501', name: 'SUS304 시트 1.2T 1219×2438', category: '판재', location: 'F-01-4', qty: 12, reorderPoint: 8, unitCost: 94000, supplier: '포스코스틸' },
];

const CATEGORIES = ['체결', '베어링', '센서', '전선', '공기구', '판재', '윤활', '포장'];
const LOC_PREFIX = ['A', 'B', 'C', 'D', 'E', 'F'];
const NOUNS = ['볼트', '너트', '와셔', '베어링', '센서', '케이블', '필터', '시트', '밸브', '호스', '커넥터', '스프링'];

function pad(n, w) {
  return String(n).padStart(w, '0');
}

/** Deterministic pseudo-random (mulberry32) — the same seed gives the same 5,000 rows. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildItems(n = 5000, seed = 20261211) {
  const rand = rng(seed);
  const items = BASE_ITEMS.map((item, i) => withMeta(item, i));
  for (let i = items.length; i < n; i += 1) {
    const prefix = ['BRK', 'BRG', 'SNS', 'CBL', 'FLT', 'PLT', 'LUB', 'PKG'][i % 8];
    const qty = Math.floor(rand() * 900);
    items.push(
      withMeta(
        {
          sku: `${prefix}-${pad(1000 + i, 4)}`,
          name: `${NOUNS[i % NOUNS.length]} ${['M4', 'M6', 'M8', 'M10', 'M12'][i % 5]} ${['10mm', '20mm', '30mm', '50mm', '100m'][i % 5]} #${i}`,
          category: CATEGORIES[i % CATEGORIES.length],
          location: `${LOC_PREFIX[i % LOC_PREFIX.length]}-${pad((i % 40) + 1, 2)}-${(i % 9) + 1}`,
          qty,
          reorderPoint: 10 + Math.floor(rand() * 60),
          unitCost: 50 + Math.floor(rand() * 5000),
          supplier: ['대한파스너', '한국베어링', '오토닉스', 'LS전선', 'SMC코리아', '한성플라스틱'][i % 6],
        },
        i,
        rand,
      ),
    );
  }
  return items;
}

function withMeta(item, i, rand = () => 0.5) {
  const daysAgo = Math.floor(rand() * 40);
  const at = new Date(Date.UTC(2026, 11, 11, 9, 0, 0) - daysAgo * 86400000 - i * 60000);
  return {
    ...item,
    version: 1 + (i % 3),
    updatedAt: at.toISOString(),
    updatedBy: ['김정산', '박구매', '이자재'][i % 3],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(dataDir, { recursive: true });
  const items = buildItems(5000);
  writeFileSync(resolve(dataDir, 'items.json'), JSON.stringify({ generatedAt: new Date().toISOString(), items }));
  writeFileSync(resolve(dataDir, 'audit.jsonl'), '');
  console.log(`seeded ${items.length} items -> ${dataDir}`);
}
