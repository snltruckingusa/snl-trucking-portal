// Mechanic logs (maintenance / 공무) — split from the combined
// Maintenance & Inspections page (Nov 29, 2026). Inspections (DVIR)
// stay on /dvir; this page carries the pending-review queue and the
// mechanic log book.
const express = require('express');
const { query } = require('../db');
const { requireLogin, isAdmin, num } = require('../lib/helpers');

const router = express.Router();

router.get('/', requireLogin, async (req, res) => {
  const logs = await query(
    'SELECT * FROM mechanic_logs ORDER BY log_date DESC, id DESC LIMIT 100'
  );
  res.render('maintenance', {
    logs: logs.rows,
    pendingLogs: logs.rows.filter((l) => l.status === 'pending'),
    isAdmin: isAdmin(req),
  });
});

router.post('/', requireLogin, async (req, res) => {
  await query(
    'INSERT INTO mechanic_logs (truck_number, log_date, description, cost, mechanic) VALUES ($1,$2,$3,$4,$5)',
    [(req.body.truck_number || '').trim(), req.body.log_date, (req.body.description || '').trim(),
     num(req.body.cost), (req.body.mechanic || '').trim() || null]
  );
  res.redirect('/maintenance');
});

router.post('/:id/review', requireLogin, async (req, res) => {
  // The owner's tap means Reviewed & Recorded — it confirms the
  // record, not the repair (Eric, 2026-11-14).
  if (!isAdmin(req)) return res.status(403).send('Forbidden.');
  await query(
    "UPDATE mechanic_logs SET status = 'recorded', reviewed_at = now() WHERE id = $1",
    [req.params.id]
  );
  res.redirect('/maintenance');
});

router.get('/:id/edit', requireLogin, async (req, res) => {
  try {
    const r = await query('SELECT * FROM mechanic_logs WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).send('Log not found.');
    res.render('maintenance-edit', { log: r.rows[0], isAdmin: isAdmin(req) });
  } catch (e) {
    console.error('maintenance edit GET failed:', e);
    return res.status(500).send('Edit page failed to load. Please try again.');
  }
});

router.post('/:id/edit', requireLogin, async (req, res) => {
  try {
    await query(
      'UPDATE mechanic_logs SET truck_number = $1, log_date = $2, description = $3, cost = $4, mechanic = $5 WHERE id = $6',
      [(req.body.truck_number || '').trim(), req.body.log_date, (req.body.description || '').trim(),
       num(req.body.cost), (req.body.mechanic || '').trim() || null, req.params.id]
    );
    res.redirect('/maintenance');
  } catch (e) {
    console.error('maintenance edit POST failed:', e);
    res.redirect('/maintenance');
  }
});

router.post('/:id/delete', requireLogin, async (req, res) => {
  await query('DELETE FROM mechanic_logs WHERE id = $1', [req.params.id]);
  res.redirect('/maintenance');
});

module.exports = router;
