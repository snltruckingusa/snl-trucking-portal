// Planning room — the owner's plan-vs-actual diary. Plan items carry
// a target, the REASON behind it, the actual, and the reason it hit or
// missed; dated notes (daily memos, weekly/monthly reports) accumulate
// underneath. Admin only — this is the owner's private plan, never
// shown to drivers or the CPA.
const express = require('express');
const db = require('../db');
const { requireAdmin } = require('../lib/helpers');

const router = express.Router();

const STATUSES = ['planned', 'doing', 'done', 'missed', 'changed'];
const STATUS_LABELS = { planned: 'Planned', doing: 'In progress', done: 'Done', missed: 'Missed', changed: 'Changed' };
const KINDS = ['daily', 'weekly', 'monthly'];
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

router.get('/', requireAdmin, async (req, res, next) => {
  try {
    const yearsRes = await db.query('SELECT DISTINCT plan_year FROM plan_items ORDER BY 1 DESC');
    const years = yearsRes.rows.map((r) => r.plan_year);
    const year = cleanYear(req.query.year, years[0] || 2027);
    const itemsRes = await db.query(
      'SELECT * FROM plan_items WHERE plan_year = $1 ORDER BY sort, id', [year]);
    const notesRes = await db.query(
      'SELECT * FROM plan_notes ORDER BY note_date DESC, id DESC LIMIT 90');
    res.render('plan', {
      title: 'Plan', years, year,
      items: itemsRes.rows, notes: notesRes.rows,
      statuses: STATUSES, statusLabels: STATUS_LABELS,
      kinds: KINDS, kindLabels: KIND_LABELS,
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

// Edit a plan item (target, reason, actual, variance reason, status).
router.post('/items/:id/edit', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT plan_year FROM plan_items WHERE id = $1', [req.params.id]);
    if (!cur.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    const year = cur.rows[0].plan_year;
    const title = cleanText(req.body.title, 120).trim();
    if (!title) return res.redirect('/plan?year=' + year + '&error=' + encodeURIComponent('A title is required.'));
    const status = STATUSES.includes(req.body.status) ? req.body.status : 'planned';
    await db.query(
      `UPDATE plan_items
          SET title = $1, target_text = $2, target_amount = $3, reason = $4,
              actual_text = $5, variance_reason = $6, status = $7, updated_at = now()
        WHERE id = $8`,
      [title, cleanText(req.body.target_text, 200), cleanAmount(req.body.target_amount),
       cleanText(req.body.reason, 2000), cleanText(req.body.actual_text, 2000),
       cleanText(req.body.variance_reason, 2000), status, req.params.id]);
    res.redirect('/plan?year=' + year + '&notice=' + encodeURIComponent('Plan item saved.'));
  } catch (err) {
    res.redirect('/plan?error=' + encodeURIComponent('Save failed: ' + err.message));
  }
});

// Delete a plan item — confirmation page first (no JS confirm).
router.get('/items/:id/delete', requireAdmin, async (req, res, next) => {
  try {
    const r = await db.query('SELECT id, plan_year, title FROM plan_items WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.redirect('/plan?error=' + encodeURIComponent('Item not found.'));
    res.render('plan-delete', {
      title: 'Delete plan item',
      what: 'plan item "' + r.rows[0].title + '" (' + r.rows[0].plan_year + ')',
      postUrl: '/plan/items/' + r.rows[0].id + '/delete',
      backUrl: '/plan?year=' + r.rows[0].plan_year,
    });
  } catch (err) { next(err); }
});
router.post('/items/:id/delete', requireAdmin, async (req, res) => {
  try {
    const cur = await db.query('SELECT plan_year FROM plan_items WHERE id = $1', [req.params.id]);
    const year = cur.rows.length ? cur.rows[0].plan_year : 2027;
    await db.query('DELETE FROM plan_items WHERE id = $1', [req.params.id]);
    res.redirect('/plan?year=' + year + '&notice=' + encodeURIComponent('Plan item deleted.'));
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
