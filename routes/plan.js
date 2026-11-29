// Planning room — the owner's plan-vs-actual diary. Plan items carry
// a target, the REASON behind it, and dated progress entries (amount +
// note, the note is where a shortfall's reason goes). The plan home is
// the scoreboard: per-item progress bars against time elapsed, with
// lagging items flagged in months behind. Admin only — the owner's
// private plan, never shown to drivers or the CPA.
const express = require('express');
const db = require('../db');
const { requireAdmin } = require('../lib/helpers');

const router = express.Router();

const STATUSES = ['planned', 'doing', 'done', 'missed', 'changed'];
const STATUS_LABELS = { planned: 'Planned', doing: 'In progress', done: 'Done', missed: 'Missed', changed: 'Changed' };
const KINDS = ['daily', 'monthly'];
const KIND_LABELS = { daily: 'Daily memo', weekly: 'Weekly report', monthly: 'Monthly report' };

function cleanText(v, max) { return String(v == null ? '' : v).slice(0, max); }
function cleanAmount(v) {
  if (v === '' || v == null) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
function cleanYear(v, fallback) {
  const y = parseInt(v, 10);
  return y >= 2020 && y <= 2100 ? y : fallback;
}
function cleanDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null;
}

// Progress of a money item against its plan year, linear through the
// year: expected = target x elapsed fraction. Projection assumes the
// pace actually kept so far continues. Returns null for non-money
// items (no numeric target).
function computeProgress(targetAmount, actualTotal, planYear, today) {
  const target = parseFloat(targetAmount);
  if (!Number.isFinite(target) || target <= 0) return null;
  const start = Date.UTC(planYear, 0, 1);
  const end = Date.UTC(planYear + 1, 0, 1);
  const now = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  let frac = (now - start) / (end - start);
  if (frac < 0) frac = 0;
  if (frac > 1) frac = 1;
  const expected = target * frac;
  const actual = actualTotal || 0;
  const balance = actual - expected;
  const monthlyPace = target / 12;
  const behindMonths = balance < 0 ? Math.abs(balance) / monthlyPace : 0;
  const pct = Math.max(0, Math.min(100, Math.round((actual / target) * 100)));
  let projected = null;
  if (actual >= target) projected = 'done';
  else if (actual > 0 && frac > 0) {
    const rate = actual / (frac * 12); // per month actually kept
    const monthsLeft = (target - actual) / rate;
    const d = new Date(Date.UTC(today.getFullYear(), today.getMonth(), 1));
    d.setUTCMonth(d.getUTCMonth() + Math.ceil(monthsLeft));
    projected = d;
  }
  return { target, actual, expected, balance, behindMonths, pct, timePct: Math.round(frac * 100), projected };
}

// The year's money flow, read from the Ledger (the CPA's categorized
// bank data — read-only here; the plan itself stays private). Expense
// categories fold into the five groups the owner watches.
const FLOW_GROUPS = [
  { key: 'driver', label: '기사 페이 (Driver Pay)', cats: ['Driver Pay'] },
  { key: 'fuel', label: '주유 (Fuel)', cats: ['Fuel', 'Fuel (TCS prepaid)'] },
  { key: 'insurance', label: '보험 (Insurance)', cats: ['Insurance'] },
  { key: 'maint', label: '정비 (Repairs & Parts)', cats: ['Repairs & Maintenance', 'Parts & Supplies'] },
];
function groupExpenses(catRows) {
  const groups = FLOW_GROUPS.map((g) => ({ key: g.key, label: g.label, total: 0 }));
  let other = 0;
  for (const r of catRows || []) {
    const idx = FLOW_GROUPS.findIndex((g) => g.cats.includes(r.category));
    if (idx >= 0) groups[idx].total += r.total; else other += r.total;
  }
  groups.push({ key: 'other', label: '기타 (Other)', total: other });
  return groups;
}

async function loadFlow(year) {
  const sumRes = await db.query(
    `SELECT basket, COALESCE(SUM(amount), 0)::float AS total
       FROM ledger_transactions
      WHERE date_part('year', txn_date) = $1 AND basket IN ('income', 'expense')
      GROUP BY 1`, [year]);
  let income = 0, expenses = 0;
  for (const r of sumRes.rows) {
    if (r.basket === 'income') income = r.total;
    if (r.basket === 'expense') expenses = r.total; // negative
  }
  const catRes = await db.query(
    `SELECT category, COALESCE(SUM(amount), 0)::float AS total
       FROM ledger_transactions
      WHERE basket = 'expense' AND date_part('year', txn_date) = $1
      GROUP BY 1`, [year]);
  const asOfRes = await db.query(
    `SELECT MAX(txn_date) AS d FROM ledger_transactions WHERE date_part('year', txn_date) = $1`, [year]);
  return { income, expenses, pool: income + expenses, groups: groupExpenses(catRes.rows), asOf: asOfRes.rows[0] ? asOfRes.rows[0].d : null };
}

// Years offered in the switcher: every year that has plan items OR
// ledger data (so past years' flow stays reachable), plus the two
// anchor years.
async function loadYears() {
  const r = await db.query(
    `SELECT y FROM (
       SELECT plan_year AS y FROM plan_items
       UNION
       SELECT date_part('year', txn_date)::int AS y FROM ledger_transactions
     ) s ORDER BY 1`);
  const years = r.rows.map((x) => x.y);
  for (const y of [2026, 2027]) if (!years.includes(y)) years.push(y);
  return years.sort((a, b) => a - b);
}

// Items of one plan year with their entry totals and progress.
async function loadYearItems(year) {
  const itemsRes = await db.query(
    'SELECT * FROM plan_items WHERE plan_year = $1 ORDER BY sort, id', [year]);
  const aggRes = await db.query(
    `SELECT item_id, COALESCE(SUM(amount), 0)::float AS total, COUNT(*)::int AS n
       FROM plan_entries GROUP BY item_id`);
  const agg = {};
  for (const r of aggRes.rows) agg[r.item_id] = r;
  const today = new Date();
  return itemsRes.rows.map((it) => {
    const a = agg[it.id] || { total: 0, n: 0 };
    return Object.assign({}, it, {
      entryTotal: a.total, entryCount: a.n,
      progress: computeProgress(it.target_amount, a.total, year, today),
    });
  });
}

router.get('/', requireAdmin, async (req, res, next) => {
  try {
    const years = await loadYears();
    const year = cleanYear(req.query.year, years.includes(2027) ? 2027 : years[years.length - 1] || 2027);
    const items = await loadYearItems(year);
    const moneyItems = items.filter((it) => it.progress);
    const overall = moneyItems.length ? {
      target: moneyItems.reduce((s, it) => s + it.progress.target, 0),
      actual: moneyItems.reduce((s, it) => s + it.progress.actual, 0),
      behindCount: moneyItems.filter((it) => it.progress.behindMonths >= 0.5).length,
    } : null;
    if (overall) overall.pct = Math.max(0, Math.min(100, Math.round((overall.actual / overall.target) * 100)));
    const flow = await loadFlow(year);
    flow.allocated = moneyItems.reduce((s, it) => s + (it.entryTotal || 0), 0);
    flow.poolLeft = flow.pool - flow.allocated;
    // Latest month's pool allocation shares (who took what, and who
    // therefore starved) from the items' own progress entries.
    const shareRes = await db.query(
      `SELECT to_char(e.entry_date, 'YYYY-MM') AS ym, e.item_id,
              COALESCE(SUM(e.amount), 0)::float AS total
         FROM plan_entries e JOIN plan_items i ON i.id = e.item_id
        WHERE i.plan_year = $1 GROUP BY 1, 2 ORDER BY 1`, [year]);
    let shares = null;
    if (shareRes.rows.length) {
      const latestYm = shareRes.rows[shareRes.rows.length - 1].ym;
      const rows = shareRes.rows.filter((r) => r.ym === latestYm && r.total > 0);
      const tot = rows.reduce((s, r) => s + r.total, 0);
      if (tot > 0) {
        shares = { ym: latestYm, total: tot, rows: rows.map((r) => {
          const it = items.find((x) => x.id === r.item_id);
          return { title: it ? it.title : ('#' + r.item_id), amount: r.total, pct: Math.round((r.total / tot) * 100) };
        }).sort((a, b) => b.amount - a.amount) };
      }
    }
    const priorityItems = moneyItems.slice().sort((a, b) => {
      const pa = a.priority == null ? 999 : a.priority;
      const pb = b.priority == null ? 999 : b.priority;
      return pa - pb || a.sort - b.sort;
    });
    const notesRes = await db.query(
      'SELECT * FROM plan_notes ORDER BY note_date DESC, id DESC LIMIT 90');
    res.render('plan', {
      title: 'Plan', years, year, items, overall, flow, shares, priorityItems,
      notes: notesRes.rows,
      statuses: STATUSES, statusLabels: STATUS_LABELS,
      kinds: KINDS, kindLabels: KIND_LABELS,
      notice: req.query.notice || null, error: req.query.error || null,
    });
  } catch (err) { next(err); }
});

// One plan item: fixed summary on top, dated progress entries below.
router.get('/items/:id', requireAdmin, async (req, res, next) => {
  try {
    const r = await db.query('SELECT * FROM plan_items WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    const item = r.rows[0];
    const rail = await loadYearItems(item.plan_year);
    const enRes = await db.query(
      'SELECT * FROM plan_entries WHERE item_id = $1 ORDER BY entry_date DESC, id DESC', [item.id]);
    const entries = enRes.rows;
    const total = entries.reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
    const monRes = await db.query(
      `SELECT to_char(entry_date, 'YYYY-MM') AS ym, COALESCE(SUM(amount), 0)::float AS total, COUNT(*)::int AS n
         FROM plan_entries WHERE item_id = $1 GROUP BY 1 ORDER BY 1 DESC`, [item.id]);
    let run = 0;
    const monthlyAsc = monRes.rows.slice().reverse().map((m) => { run += m.total; return { ym: m.ym, total: m.total, n: m.n, cum: run }; });
    const monthly = monthlyAsc.reverse();
    res.render('plan-item', {
      title: item.title, item, rail, entries, total, monthly,
      progress: computeProgress(item.target_amount, total, item.plan_year, new Date()),
      statuses: STATUSES, statusLabels: STATUS_LABELS,
      notice: req.query.notice || null, error: req.query.error || null,
    });
  } catch (err) { next(err); }
});

// Add a plan item.
router.post('/items', requireAdmin, async (req, res) => {
  const year = cleanYear(req.body.plan_year, 2027);
  try {
    const title = cleanText(req.body.title, 120).trim();
    if (!title) return res.redirect('/plan?year=' + year + '&error=' + encodeURIComponent('A title is required.'));
    const maxRes = await db.query(
      'SELECT COALESCE(MAX(sort), 0)::int AS m FROM plan_items WHERE plan_year = $1', [year]);
    await db.query(
      `INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [year, (maxRes.rows[0].m || 0) + 1, title,
       cleanText(req.body.target_text, 200), cleanAmount(req.body.target_amount),
       cleanText(req.body.reason, 2000)]);
    res.redirect('/plan?year=' + year + '&notice=' + encodeURIComponent('Plan item added.'));
  } catch (err) {
    res.redirect('/plan?year=' + year + '&error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Edit a plan item (target, reason, actual narrative, variance, status).
router.post('/items/:id/edit', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT plan_year FROM plan_items WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    const year = cur.rows[0].plan_year;
    const title = cleanText(req.body.title, 120).trim();
    if (!title) return res.redirect('/plan?year=' + year + '&error=' + encodeURIComponent('A title is required.'));
    const status = STATUSES.includes(req.body.status) ? req.body.status : 'planned';
    const prio = parseInt(req.body.priority, 10);
    await db.query(
      `UPDATE plan_items
          SET title = $1, target_text = $2, target_amount = $3, reason = $4,
              actual_text = $5, variance_reason = $6, status = $7,
              priority = $8, is_auto = $9, updated_at = now(),
              completed_at = CASE WHEN $7 = 'done' THEN COALESCE(completed_at, CURRENT_DATE)
                                  WHEN $7 <> 'done' THEN NULL
                                  ELSE completed_at END
        WHERE id = $10`,
      [title, cleanText(req.body.target_text, 200), cleanAmount(req.body.target_amount),
       cleanText(req.body.reason, 2000), cleanText(req.body.actual_text, 2000),
       cleanText(req.body.variance_reason, 2000), status,
       Number.isFinite(prio) && prio > 0 ? prio : null,
       req.body.is_auto === 'on', req.params.id]);
    const back = req.body.back === 'item' ? '/plan/items/' + req.params.id : '/plan?year=' + year;
    res.redirect(back + (back.includes('?') ? '&' : '?') + 'notice=' + encodeURIComponent('Plan item saved.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Save the priority table (rank + auto-transfer flag per money item).
// When the pool runs short, items are funded top-down; non-auto items
// hold to the next week/month instead of alarming.
router.post('/priorities', requireAdmin, async (req, res) => {
  const year = cleanYear(req.body.plan_year, 2027);
  try {
    const ids = Object.keys(req.body)
      .filter((k) => k.startsWith('prio_'))
      .map((k) => k.slice(5))
      .filter((s) => /^\d+$/.test(s));
    for (const id of ids) {
      const prio = parseInt(req.body['prio_' + id], 10);
      await db.query('UPDATE plan_items SET priority = $1, is_auto = $2, updated_at = now() WHERE id = $3',
        [Number.isFinite(prio) && prio > 0 ? prio : null, req.body['auto_' + id] === 'on', id]);
    }
    res.redirect('/plan?year=' + year + '&notice=' + encodeURIComponent('Priorities saved.'));
  } catch (err) {
    res.redirect('/plan?year=' + year + '&error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Delete a plan item — confirmation page first (no JS confirm).
router.get('/items/:id/delete', requireAdmin, async (req, res, next) => {
  try {
    const r = await db.query('SELECT id, plan_year, title FROM plan_items WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    res.render('plan-delete', {
      title: 'Delete plan item',
      what: 'plan item "' + r.rows[0].title + '" (' + r.rows[0].plan_year + ') and its progress entries',
      postUrl: '/plan/items/' + r.rows[0].id + '/delete',
      backUrl: '/plan?year=' + r.rows[0].plan_year,
    });
  } catch (err) { next(err); }
});
router.post('/items/:id/delete', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT plan_year FROM plan_items WHERE id = $1', [req.params.id]);
    const year = cur.rows.length ? cur.rows[0].plan_year : 2027;
    await db.query('DELETE FROM plan_entries WHERE item_id = $1', [req.params.id]);
    await db.query('DELETE FROM plan_items WHERE id = $1', [req.params.id]);
    res.redirect('/plan?year=' + year + '&notice=' + encodeURIComponent('Plan item deleted.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Delete failed: ' + err.message));
  }
});

// Add a progress entry to an item (date + optional amount + note).
router.post('/items/:id/entries', requireAdmin, async (req, res) => {
  const back = '/plan/items/' + req.params.id;
  try {
    const cur = await db.query('SELECT id FROM plan_items WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    const amount = cleanAmount(req.body.amount);
    const note = cleanText(req.body.note, 2000);
    const date = cleanDate(req.body.entry_date);
    if (date) {
      await db.query('INSERT INTO plan_entries (item_id, entry_date, amount, note) VALUES ($1, $2, $3, $4)',
        [req.params.id, date, amount, note]);
    } else {
      await db.query('INSERT INTO plan_entries (item_id, amount, note) VALUES ($1, $2, $3)',
        [req.params.id, amount, note]);
    }
    res.redirect(back + '?notice=' + encodeURIComponent('Progress saved.'));
  } catch (err) {
    res.redirect(back + '?error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Edit a progress entry.
router.post('/entries/:id/edit', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT item_id FROM plan_entries WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Entry not found.'));
    const back = '/plan/items/' + cur.rows[0].item_id;
    const date = cleanDate(req.body.entry_date);
    if (!date) return res.redirect(back + '?error=' + encodeURIComponent('A valid date is required.'));
    await db.query('UPDATE plan_entries SET entry_date = $1, amount = $2, note = $3 WHERE id = $4',
      [date, cleanAmount(req.body.amount), cleanText(req.body.note, 2000), req.params.id]);
    res.redirect(back + '?notice=' + encodeURIComponent('Progress saved.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Delete a progress entry — confirmation page first.
router.get('/entries/:id/delete', requireAdmin, async (req, res, next) => {
  try {
    const r = await db.query('SELECT id, item_id, entry_date, note FROM plan_entries WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Entry not found.'));
    const preview = String(r.rows[0].note || '').slice(0, 60);
    res.render('plan-delete', {
      title: 'Delete progress entry',
      what: 'progress entry "' + preview + '"',
      postUrl: '/plan/entries/' + r.rows[0].id + '/delete',
      backUrl: '/plan/items/' + r.rows[0].item_id,
    });
  } catch (err) { next(err); }
});
router.post('/entries/:id/delete', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT item_id FROM plan_entries WHERE id = $1', [req.params.id]);
    const back = cur.rows.length ? '/plan/items/' + cur.rows[0].item_id : '/plan';
    await db.query('DELETE FROM plan_entries WHERE id = $1', [req.params.id]);
    res.redirect(back + '?notice=' + encodeURIComponent('Progress entry deleted.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Delete failed: ' + err.message));
  }
});

// Add a diary note (daily memo / weekly / monthly report).
router.post('/notes', requireAdmin, async (req, res) => {
  try {
    const body = cleanText(req.body.body, 4000).trim();
    if (!body) return res.redirect('/plan?error=' + encodeURIComponent('Write the memo first.'));
    const kind = KINDS.includes(req.body.kind) ? req.body.kind : 'daily';
    const date = cleanDate(req.body.note_date);
    if (date) {
      await db.query('INSERT INTO plan_notes (note_date, kind, body) VALUES ($1, $2, $3)', [date, kind, body]);
    } else {
      await db.query('INSERT INTO plan_notes (kind, body) VALUES ($1, $2)', [kind, body]);
    }
    res.redirect('/plan?notice=' + encodeURIComponent('Memo saved.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Delete a diary note — confirmation page first.
router.get('/notes/:id/delete', requireAdmin, async (req, res, next) => {
  try {
    const r = await db.query('SELECT id, note_date, body FROM plan_notes WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Memo not found.'));
    const preview = String(r.rows[0].body || '').slice(0, 60);
    res.render('plan-delete', {
      title: 'Delete memo',
      what: 'memo "' + preview + '"',
      postUrl: '/plan/notes/' + r.rows[0].id + '/delete',
      backUrl: '/plan',
    });
  } catch (err) { next(err); }
});
router.post('/notes/:id/delete', requireAdmin, async (req, res) => {
  try {
    await db.query('DELETE FROM plan_notes WHERE id = $1', [req.params.id]);
    res.redirect('/plan?notice=' + encodeURIComponent('Memo deleted.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Delete failed: ' + err.message));
  }
});

module.exports = router;
module.exports.computeProgress = computeProgress;
module.exports.groupExpenses = groupExpenses;
