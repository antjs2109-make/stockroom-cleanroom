// The two workflows the submission calls "hardest":
//   1. bulk quantity edit with a 30-second undo window
//   2. an edit that arrives after someone else already changed the row (409)
// Both are decided here, in pure functions, so the tests can enumerate every
// branch without a browser or a server.

export const TTL_MS = 30_000;
export const MAX_QTY = 1_000_000;
export const MAX_BATCH = 200;

export const ROLES = {
  viewer: { canRead: true, canEditQty: false, canEditCost: false, canUndo: false },
  editor: { canRead: true, canEditQty: true, canEditCost: false, canUndo: true },
  admin: { canRead: true, canEditQty: true, canEditCost: true, canUndo: true },
};

export function roleOf(header) {
  const key = String(header ?? 'editor').toLowerCase();
  return ROLES[key] ? key : 'viewer';
}

/**
 * Validate one requested change. Returns a problem object or null.
 * `expectedVersion` is what the client saw; the server refuses to guess.
 */
export function validateChange(change, item, role) {
  if (!item) return { sku: change?.sku, code: 'not_found', message: '없는 품목입니다.' };
  if (!ROLES[role]?.canEditQty) {
    return { sku: change.sku, code: 'forbidden', message: '이 역할은 수량을 고칠 수 없습니다.' };
  }
  const qty = change.qty;
  if (!Number.isInteger(qty)) {
    return { sku: change.sku, code: 'not_integer', message: '수량은 정수여야 합니다.' };
  }
  if (qty < 0 || qty > MAX_QTY) {
    return { sku: change.sku, code: 'out_of_range', message: `수량은 0~${MAX_QTY} 사이여야 합니다.` };
  }
  if (qty === item.qty) {
    return { sku: change.sku, code: 'no_change', message: '바뀐 값이 없습니다.' };
  }
  if (change.expectedVersion !== undefined && change.expectedVersion !== item.version) {
    return {
      sku: change.sku,
      code: 'conflict',
      message: '다른 사람이 먼저 수정했습니다.',
      current: { qty: item.qty, version: item.version, updatedAt: item.updatedAt },
      expectedVersion: change.expectedVersion,
    };
  }
  if (!change.reason || String(change.reason).trim().length < 2) {
    return { sku: change.sku, code: 'reason_required', message: '수정 사유를 2자 이상 적어 주세요.' };
  }
  return null;
}

/**
 * Plan a bulk edit: what can be applied, what must be rejected, and why.
 * Rejections do not abort the batch — the good rows still save, and the screen
 * shows the bad ones with their current values. A bulk edit that saves nothing
 * because of one stale row is how people lose trust in a tool.
 */
export function planBulk(changes, itemsBySku, role) {
  const applied = [];
  const rejected = [];
  const seen = new Set();

  if (!Array.isArray(changes) || changes.length === 0) {
    return { applied, rejected: [{ code: 'empty', message: '수정할 항목이 없습니다.' }] };
  }
  if (changes.length > MAX_BATCH) {
    return {
      applied,
      rejected: [{ code: 'too_many', message: `한 번에 ${MAX_BATCH}건까지 수정할 수 있습니다.` }],
    };
  }

  for (const change of changes) {
    if (seen.has(change?.sku)) {
      rejected.push({ sku: change.sku, code: 'duplicate', message: '같은 품목이 두 번 들어 있습니다.' });
      continue;
    }
    seen.add(change?.sku);
    const problem = validateChange(change, itemsBySku[change?.sku], role);
    if (problem) rejected.push(problem);
    else applied.push({ sku: change.sku, qty: change.qty, prevQty: itemsBySku[change.sku].qty, reason: change.reason });
  }
  return { applied, rejected };
}

/**
 * Decide whether a batch can still be undone.
 * - expired: past the 30 s window
 * - conflict: a row was changed again after this batch, so restoring it would
 *   silently throw that later change away
 * - partial: some rows are restorable, some are not — restore the quiet ones and
 *   name the ones left alone
 */
export function planUndo(batch, itemsBySku, now = Date.now(), ttlMs = TTL_MS) {
  if (!batch) return { status: 'gone', restore: [], conflicts: [], age: 0 };
  const age = now - batch.appliedAt;
  if (batch.undone) {
    return { status: 'gone', restore: [], conflicts: [], age };
  }
  if (age > ttlMs) {
    return { status: 'expired', restore: [], conflicts: [], age };
  }
  const restore = [];
  const conflicts = [];
  for (const change of batch.changes) {
    const item = itemsBySku[change.sku];
    if (!item) {
      conflicts.push({ sku: change.sku, code: 'gone', message: '삭제된 품목입니다.' });
    } else if (item.qty !== change.qty) {
      conflicts.push({
        sku: change.sku,
        code: 'moved',
        message: '이후에 다른 수정이 있었습니다.',
        current: item.qty,
        batchValue: change.qty,
      });
    } else {
      restore.push({ sku: change.sku, qty: change.prevQty });
    }
  }
  const status = restore.length === 0 ? 'conflict' : conflicts.length ? 'partial' : 'ok';
  return { status, restore, conflicts, age };
}

/** Milliseconds left in the undo window, for the countdown in the toast. */
export function undoRemaining(batch, now = Date.now(), ttlMs = TTL_MS) {
  if (!batch || batch.undone) return 0;
  return Math.max(0, ttlMs - (now - batch.appliedAt));
}
