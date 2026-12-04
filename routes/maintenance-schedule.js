// Maintenance schedule (Dec 4, 2026, Eric) — the calendar for the
// truck work that repeats: PM service every 2 months, air filter
// every 4, Dave's monthly inspection every month, federal annual
// inspection every 12. Mounted on /maintenance AFTER routes/maintenance
// (see server.js.diff): GET /maintenance/schedule is the board.
//
// Permissions (v1):
//   admin    — full control: view, mark done, edit anchors.
//   mechanic — the shared shop login may VIEW the board and mark the
//              monthly inspection done (it is Dave's own program).
//              Nothing else. The server.js mechanic fence gains two
//              narrow allowances for exactly this (server.js.diff).
//   driver / cpa / eld — no access. CPA and ELD are already bounced by
//              the server fences (/maintenance is outside both);
//              drivers are stopped here with a 403.
//
// Marking an item done writes THREE records: the schedule row rolls
// forward (last_done = the done date, next due = + interval), a row in
// maintenance_schedule_history (the schedule's audit trail), and a row
// in mechanic_logs — so the work also lands in the truck's one history
// on /maintenance and /mytruck, entered as 'recorded' (it is a fact
// being logged, not a repair awaiting review).
const express = require('express');
const { query } = require('../db');
const { requireLogin, isAdmin, toISODate, num } = require('../lib/helpers');
const MS = require('../lib/maint-schedule');

const router = express.Router();

function roleOf(req) {
  return (req.session && req.session.user && req.session.user.role) || null;
}

function enteredByOf(req) {
  const u = (req.session && req.session.user) || {};
  if (u.role === 'admin') return 'Owner';
  if (u.role === 'mechanic') return 'Shop login';
  return u.username || u.role || 'Unknown';
}

// Board access: admin + mechanic only.
router.use('/schedule', requireLogin, (req, res, next) => {
  const role = roleOf(req);
  if (role === 'admin' || role === 'mechanic') return next();
  return res.status(403).send('Forbidden.');
});

async function loadBoard(todayISO) {
  const truckRows = (await query(
    `SELECT truck_number FROM (
       SELECT truck_number FROM vehicles
        WHERE truck_number IS NOT NULL AND truck_number <> ''
       UNION
       SELECT truck_number FROM maintenance_schedule
     ) t ORDER BY truck_number`
  )).rows;
  const rows = (await query(
    'SELECT * FROM maintenance_schedule ORDER BY truck_number, id'
  )).rows;

  const byTruck = {};
  rows.forEach((r) => {
    const item = MS.decorate({
      id: r.id,
      truck_number: r.truck_number,
      item_key: r.item_key,
      item_name: r.item_name,
      detail: r.detail,
      interval_months: r.interval_months,
      last_done: MS.isoOf(r.last_done, toISODate),
      active: r.active !== false,
    }, todayISO);
    (byTruck[r.truck_number] = byTruck[r.truck_number] || []).push(item);
  });
  Object.values(byTruck).forEach((items) =>
    items.sort((a, b) => MS.templateIndex(a.item_key) - MS.templateIndex(b.item_key)));

  const trucks = truckRows.map((t) => t.truck_number);
  Object.keys(byTruck).forEach((t) => { if (!trucks.includes(t)) trucks.push(t); });
  trucks.sort();

  const board = trucks.map((truck) => ({ truck, items: byTruck[truck] || [] }));

  // Fleet strip: everything overdue, plus everything due by the end of
  // the current month — "what's due this month across all trucks".
  const monthEnd = todayISO.slice(0, 8) + new Date(Date.UTC(
    Number(todayISO.slice(0, 4)), Number(todayISO.slice(5, 7)), 0)).getUTCDate();
  const dueNow = [];
  board.forEach(({ truck, items }) => items.forEach((item) => {
    if (item.active && item.next_due && item.next_due <= monthEnd) {
      dueNow.push(Object.assign({ truck }, item));
    }
  }));
  dueNow.sort((a, b) => (a.next_due < b.next_due ? -1 : a.next_due > b.next_due ? 1 : 0));

  return { board, dueNow };
}

router.get('/schedule', async (req, res) => {
  const todayISO = toISODate(new Date());
  try {
    const { board, dueNow } = await loadBoard(todayISO);
    res.render('maintenance-schedule', {
      board,
      dueNow,
      isAdmin: isAdmin(req),
      isMechanic: roleOf(req) === 'mechanic',
      todayISO,
      notice: req.query.notice || '',
    });
  } catch (err) {
    // Never let a schedule-table problem kill the whole process
    // (Dec 4, 2026: a missing table crashed the server on every visit).
    console.error('maintenance schedule board failed:', err.message);
    res.render('maintenance-schedule', {
      board: [],
      dueNow: [],
      isAdmin: isAdmin(req),
      isMechanic: roleOf(req) === 'mechanic',
      todayISO,
      notice: 'Schedule temporarily unavailable — please try again shortly.',
    });
  }
});

router.post('/schedule/:id/done', async (req, res) => {
 try {
  const role = roleOf(req);
  const r = await query('SELECT * FROM maintenance_schedule WHERE id = $1', [req.params.id]);
  if (!r.rows.length) return res.status(404).send('Not found.');
  const row = r.rows[0];

  // The shop login may complete Dave's monthly inspection only.
  if (role === 'mechanic' && row.item_key !== 'monthly_inspection') {
    return res.status(403).send('Forbidden.');
  }
  if (role !== 'admin' && role !== 'mechanic') return res.status(403).send('Forbidden.');

  const todayISO = toISODate(new Date());
  const doneOn = MS.isISODate(req.body.done_on || '') ? req.body.done_on : todayISO;
  const enteredBy = enteredByOf(req);

  await query(
    'UPDATE maintenance_schedule SET last_done = $1, updated_at = now() WHERE id = $2',
    [doneOn, row.id]
  );
  await query(
    `INSERT INTO maintenance_schedule_history (schedule_id, truck_number, item_key, done_on, note, entered_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.id, row.truck_number, row.item_key, doneOn, (req.body.note || '').trim() || null, enteredBy]
  );
  // The same completion lands in the truck's mechanic log — one history.
  const mechanic = (req.body.mechanic || '').trim()
    || (row.item_key === 'monthly_inspection' ? 'Dave' : null);
  await query(
    `INSERT INTO mechanic_logs (truck_number, log_date, description, cost, mechanic, status, entered_by)
     VALUES ($1, $2, $3, $4, $5, 'recorded', $6)`,
    [row.truck_number, doneOn,
     row.item_name + (row.detail ? ' — ' + row.detail : ''),
     num(req.body.cost), mechanic, enteredBy]
  );

  res.redirect('/maintenance/schedule?notice=' + encodeURIComponent(
    '#' + row.truck_number + ' ' + row.item_name + ' — done ' + doneOn
    + '. Next due ' + (MS.nextDueISO(doneOn, row.interval_months) || '') + '.'));
 } catch (err) {
  console.error('maintenance schedule done failed:', err.message);
  return res.redirect('/maintenance/schedule?notice=' + encodeURIComponent('Something went wrong — nothing was changed.'));
 }
});

// Anchor edit (admin only): set or clear the last-done date WITHOUT
// logging a completion — this is how real history gets seeded and how
// a wrong date gets fixed. Also carries the item's active toggle.
router.post('/schedule/:id/edit', async (req, res) => {
 try {
  if (!isAdmin(req)) return res.status(403).send('Forbidden.');
  const r = await query('SELECT * FROM maintenance_schedule WHERE id = $1', [req.params.id]);
  if (!r.rows.length) return res.status(404).send('Not found.');
  const raw = (req.body.last_done || '').trim();
  const lastDone = raw === '' ? null : (MS.isISODate(raw) ? raw : undefined);
  if (lastDone === undefined) {
    return res.redirect('/maintenance/schedule?notice=' + encodeURIComponent('That date was not valid — nothing changed.'));
  }
  await query(
    'UPDATE maintenance_schedule SET last_done = $1, active = $2, updated_at = now() WHERE id = $3',
    [lastDone, req.body.active === 'on', req.params.id]
  );
  res.redirect('/maintenance/schedule?notice=' + encodeURIComponent(
    '#' + r.rows[0].truck_number + ' ' + r.rows[0].item_name + ' — anchor updated.'));
 } catch (err) {
  console.error('maintenance schedule edit failed:', err.message);
  return res.redirect('/maintenance/schedule?notice=' + encodeURIComponent('Something went wrong — nothing was changed.'));
 }
});

module.exports = router;
