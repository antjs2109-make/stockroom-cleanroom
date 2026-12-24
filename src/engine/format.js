// Formatting rules shared by the server and the browser.
// Everything here is locale-pinned so a number never renders differently on a
// judge's machine (en-US laptop, ko-KR phone, de-DE CI box).

const KRW = new Intl.NumberFormat('ko-KR', {
  style: 'currency',
  currency: 'KRW',
  maximumFractionDigits: 0,
});

const COUNT = new Intl.NumberFormat('ko-KR');

const DATE = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const DATE_TIME = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** 1234567 -> "₩1,234,567" */
export function money(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return KRW.format(Number(value));
}

/** 5123 -> "5,123" */
export function count(value) {
  return COUNT.format(Number(value));
}

/** ISO timestamp -> "2026. 12. 11." (Asia/Seoul, whatever the browser zone is) */
export function date(iso) {
  if (!iso) return '—';
  return DATE.format(new Date(iso));
}

/** ISO timestamp -> "2026. 12. 11. 18:39" — always Seoul time, never the viewer's. */
export function dateTime(iso) {
  if (!iso) return '—';
  const parts = DATE_TIME.formatToParts(new Date(iso));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}. ${get('month')}. ${get('day')}. ${get('hour')}:${get('minute')}`;
}

/**
 * Signed delta for the audit log: +12 / -3 / 0.
 * The sign is part of the message, so a screen reader hears "plus 12".
 */
export function delta(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return '0';
  return (n > 0 ? '+' : '') + COUNT.format(n);
}

/** Days until a date, counted in Seoul calendar days, not in 24h blocks. */
export function daysUntil(iso, now = new Date()) {
  if (!iso) return null;
  const day = (d) => {
    const s = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(d);
    return Date.parse(`${s}T00:00:00+09:00`);
  };
  return Math.round((day(new Date(iso)) - day(now)) / 86400000);
}
