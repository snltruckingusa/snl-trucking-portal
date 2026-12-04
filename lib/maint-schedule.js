// Maintenance schedule math (Eric, Dec 4, 2026).
//
// Every interval is CALENDAR months — never miles — and each truck's
// clock is anchored on its OWN last-done date (rolling anchors, so the
// fleet does not bunch onto one day; the same agreement as Dave's
// monthly inspection program, Dec 2, 2026).
//
// All functions work on plain 'YYYY-MM-DD' strings so month-end math
// never depends on the server timezone.

// The four standing items, seeded for every registered truck.
// Order here is the board's display order.
const TEMPLATE = [
  { key: 'pm_service', name: 'PM Service', detail: 'Engine oil · Oil filter · Fuel filter · Water separator', interval_months: 2 },
  { key: 'air_filter', name: 'Air Filter Replacement', detail: 'Engine air filter', interval_months: 4 },
  { key: 'monthly_inspection', name: 'Monthly Inspection (Dave)', detail: 'Inspection + grease · written report · $100 per truck', interval_months: 1 },
  { key: 'annual_inspection', name: 'Federal Annual Inspection', detail: '49 CFR 396.17 — sticker and report kept on file', interval_months: 12 },
];

const DUE_SOON_DAYS = 14;

function pad(n) { return String(n).padStart(2, '0'); }

function isISODate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Normalize a pg DATE value (Date object or string) to 'YYYY-MM-DD'.
// Mirrors the portal's toISODate behaviour for Date objects.
function isoOf(v, toISODate) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return toISODate ? toISODate(v) : null;
  const s = String(v).slice(0, 10);
  return isISODate(s) ? s : null;
}

// Add calendar months, clamping the day to the target month's last day:
// Jan 31 + 1mo = Feb 28, Jan 31 + 2mo = Mar 31, Oct 31 + 4mo = Feb 28.
function addMonthsISO(iso, months) {
  if (!isISODate(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return ny + '-' + pad(nm) + '-' + pad(Math.min(d, lastDay));
}

// Whole days from a to b (b - a); negative when b is before a.
function daysBetweenISO(a, b) {
  if (!isISODate(a) || !isISODate(b)) return null;
  const pa = a.split('-').map(Number);
  const pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}

function nextDueISO(lastDoneISO, intervalMonths) {
  if (!lastDoneISO) return null;
  return addMonthsISO(lastDoneISO, intervalMonths);
}

// Status for one item against today:
//   unset   — no last-done recorded yet (NOT overdue; history unknown)
//   overdue — next due is in the past
//   due     — due today or within DUE_SOON_DAYS
//   ok      — further out
function statusOf(nextDue, todayISO) {
  if (!nextDue) return { key: 'unset', days: null };
  const days = daysBetweenISO(todayISO, nextDue);
  if (days < 0) return { key: 'overdue', days };
  if (days <= DUE_SOON_DAYS) return { key: 'due', days };
  return { key: 'ok', days };
}

// Attach next_due + status to a schedule row (row.last_done already
// normalized to an ISO string or null).
function decorate(row, todayISO) {
  const next = nextDueISO(row.last_done, row.interval_months);
  const st = statusOf(next, todayISO);
  return Object.assign({}, row, { next_due: next, status: st.key, days: st.days });
}

function templateIndex(key) {
  const i = TEMPLATE.findIndex((t) => t.key === key);
  return i < 0 ? 99 : i;
}

module.exports = {
  TEMPLATE,
  DUE_SOON_DAYS,
  isISODate,
  isoOf,
  addMonthsISO,
  daysBetweenISO,
  nextDueISO,
  statusOf,
  decorate,
  templateIndex,
};
