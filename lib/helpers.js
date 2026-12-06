// Shared helpers: dates, money, auth middleware.
const INSURANCE_PER_DAY = 100; // $100/day insurance, per driver day worked (weekend per-day allocation only)
const INSURANCE_PER_LEG = 50; // $50 per counted pay leg row (Eric, 2026-12-06: Excel method — computeWeek insurance)

function parseDate(s) {
  if (!s) return null;
  const d = new Date(s + 'T00:00:00');
  return isNaN(d) ? null : d;
}

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Sunday of the week containing `date` (weeks run Sun-Sat, matching the
// owner's settlement sheets — changed from Mon-Sun on 2026-11-14).
function weekStart(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const diff = d.getDay(); // 0 Sun .. 6 Sat — days since Sunday
  d.setDate(d.getDate() - diff);
  return d;
}

function weekEnd(weekStartDate) {
  const d = new Date(weekStartDate);
  d.setDate(d.getDate() + 6);
  return d;
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function num(v, fallback = 0) {
  const n = parseFloat(v);
  return isNaN(n) ? fallback : n;
}

function money(v) {
  const n = num(v, 0);
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(d) {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt)) return '';
  return toISODate(dt);
}

// 'YYYY-MM-DDTHH:mm' in local (Eastern) time, for datetime-local inputs.
function fmtDateTimeLocal(d) {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${toISODate(dt)}T${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

// Total money on one load — the statement components:
// Rate + Return + Prepull + Reefer + Detention + Overweight + FSC + Yard fee.
// Detention counts only when it is not an unapproved driver claim:
// status 'pending' or 'rejected' contributes 0 (owner-entered detention
// defaults to 'approved').
const LOAD_MONEY_SQL = "rate + return_fee + prepull + reefer + (CASE WHEN detention_status IN ('pending','rejected') THEN 0 ELSE detention END) + overweight + fsc + yard_fee";

function loadTotal(l) {
  const det = l && (l.detention_status === 'pending' || l.detention_status === 'rejected')
    ? 0 : num(l && l.detention);
  return num(l && l.rate) + num(l && l.return_fee) + num(l && l.prepull) + num(l && l.reefer)
    + det + num(l && l.overweight) + num(l && l.fsc) + num(l && l.yard_fee);
}

// Load progress (execution state, separate from pending/confirmed approval):
// scheduled → picked → delivered → returned. The labels are FLOW words
// (Eric, 2026-12-04): the operations side of the portal speaks in the
// run's own steps — awaiting pickup, on the road, delivered with the
// return still out, completed. Money words (Pending / Confirmed) belong
// to the status badge only, never to the progress label.
const PROGRESS_STEPS = ['scheduled', 'picked', 'delivered', 'returned'];
const PROGRESS_LABELS = {
  scheduled: 'Awaiting pickup',
  picked: 'On the road',
  delivered: 'Delivered — return pending',
  returned: 'Completed',
};

function nextProgress(p) {
  const i = PROGRESS_STEPS.indexOf(p);
  if (i < 0) return PROGRESS_STEPS[1];
  return PROGRESS_STEPS[Math.min(i + 1, PROGRESS_STEPS.length - 1)];
}

// True when a DATE value falls within the next `days` days (today included,
// already-expired dates also count as urgent).
function expiringWithin(dateVal, days = 30) {
  if (!dateVal) return false;
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(d)) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(d);
  target.setHours(0, 0, 0, 0);
  const diffDays = Math.round((target - today) / 86400000);
  return diffDays <= days;
}


// Whole days from today until a date value (negative when past).
function daysUntil(dateVal) {
  if (!dateVal) return null;
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(d)) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const t = new Date(d);
  t.setHours(0, 0, 0, 0);
  return Math.round((t - today) / 86400000);
}

// Expiry stages — ONE standard everywhere (Eric, 2026-11-15):
// within 60 days = yellow "Expires in Nd" (start preparing),
// within 30 days = red "Nd left" (urgent), past = red "Expired".
// Returns null when there is no date or it is more than 60 days out.
function expiryInfo(dateVal) {
  const days = daysUntil(dateVal);
  if (days === null) return null;
  if (days < 0) return { days, cls: 'flag', label: 'Expired' };
  if (days <= 30) return { days, cls: 'flag', label: days + 'd left' };
  if (days <= 60) return { days, cls: 'warn', label: 'Expires in ' + days + 'd' };
  return null;
}

// ---- Auth middleware ----
function requireLogin(req, res, next) {
  if (req.session && req.session.user) return next();
  return res.redirect('/login');
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.user && req.session.user.role === 'admin') return next();
  return res.status(403).send('Forbidden — admin only.');
}

// For a driver, restrict to their own driver_id. Admins see everything.
// Returns the driver_id the current user is allowed to see, or null for admin.
function scopedDriverId(req) {
  const u = req.session && req.session.user;
  if (!u) return null;
  if (u.role === 'admin') return null; // null = all drivers
  return u.driver_id;
}

function isAdmin(req) {
  return !!(req.session && req.session.user && req.session.user.role === 'admin');
}

module.exports = {
  INSURANCE_PER_DAY,
  INSURANCE_PER_LEG,
  parseDate,
  toISODate,
  weekStart,
  weekEnd,
  addDays,
  num,
  money,
  fmtDate,
  fmtDateTimeLocal,
  LOAD_MONEY_SQL,
  loadTotal,
  PROGRESS_STEPS,
  PROGRESS_LABELS,
  nextProgress,
  expiringWithin,
  daysUntil,
  expiryInfo,
  requireLogin,
  requireAdmin,
  scopedDriverId,
  isAdmin,
};
