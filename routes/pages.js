// Dashboard + static content pages: safety education, instructions /
// regulations, benefits, and the driver's "More" index.
// Dashboard = HOME (overhaul, Eric, 2026-12-29): the shared front
// door for every role — Start Today's Work, the Not Done box (every
// pink item as a link), Today, Tomorrow, and the shared Calendar.
// The previous admin status board was retired with the overhaul;
// its content lives on its own pages (Loads, Plan, Settlement…).
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, scopedDriverId, isAdmin, num, fmtDate,
  weekStart, weekEnd, toISODate, addDays, LOAD_MONEY_SQL,
} = require('../lib/helpers');
const { SAFETY_TOPICS } = require('../lib/safety');

const router = express.Router();

// Public home page: visitors who are not signed in see the company
// introduction (static content only — nothing from the database) with
// a message form. Signed-in users fall through to the dashboard.
// (Eric, 2026-11-15: a public face for the company; the internal
// system stays behind the login exactly as before.)
router.get('/', (req, res, next) => {
  if (req.session && req.session.user) return next();
  return res.render('home-public', { sent: req.query.sent === '1' });
});

router.post('/contact', async (req, res) => {
  // Honeypot: real visitors never see or fill this field; bots do.
  if (String(req.body.website || '').trim() !== '') return res.redirect('/?sent=1');
  const clean = (s, n) => String(s || '').trim().slice(0, n);
  const name = clean(req.body.name, 120);
  const contact = clean(req.body.contact, 160);
  const message = clean(req.body.message, 2000);
  if (!name || !contact || !message) return res.redirect('/#contact');
  await query(
    'INSERT INTO contact_messages (name, contact, message) VALUES ($1, $2, $3)',
    [name, contact, message]
  );
  return res.redirect('/?sent=1#contact');
});

router.post('/messages/:id/read', requireLogin, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).send('Forbidden.');
  await query(
    "UPDATE contact_messages SET status = 'read', read_at = now() WHERE id = $1",
    [req.params.id]
  );
  res.redirect('/');
});

// Evidence expectations per progress step — the self-check that lets a
// driver see his own record is complete (Eric, 2026-11-14).
// Simplification (Eric, 2026-12-24): the POD is the ONLY evidence the
// system expects. Load-out and empty-in are one-click steps — the
// click (progress itself) is their record, and their tickets are
// optional attachments that are never "missing".
const STAGE_LABELS = { load_out: 'Load-out ticket', pod: 'POD', empty_in: 'Empty-in ticket' };
const EXPECTED_BY_PROGRESS = {
  scheduled: [],
  picked: [],
  delivered: ['pod'],
  returned: ['pod'],
};

async function evidenceCounts(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    'SELECT load_id, stage, COUNT(*) AS n FROM load_evidence WHERE load_id = ANY($1) GROUP BY load_id, stage',
    [loadIds]
  );
  for (const row of r.rows) {
    if (!map[row.load_id]) map[row.load_id] = {};
    map[row.load_id][row.stage] = parseInt(row.n, 10);
  }
  return map;
}

function missingStages(load, counts) {
  const expected = EXPECTED_BY_PROGRESS[load.progress] || [];
  return expected.filter(st => {
    if ((counts[load.id] || {})[st]) return false;
    // A legacy creation-time ticket photo counts as the first evidence.
    if (st === 'load_out' && load.ticket_photo) return false;
    return true;
  });
}

function missingFor(load, counts) {
  // Simplification (2026-12-24): the only evidence that can be
  // missing is the POD (see EXPECTED_BY_PROGRESS). The old
  // evidence_waived exemption is retired with the concept — a load
  // is open or closed, and an open load missing its POD shows here
  // like any other.
  return missingStages(load, counts);
}

// Checklist row shaping (Eric, 2026-11-30): the evidence lists read as
// a table — driver, date, container, delivery company, delivery city,
// then one check column per stage, so what is missing shows at a
// glance. Stage states: 'have' (on file), 'missing' (expected, not on
// file), 'na' (not expected yet at this progress step).
function stageChecks(load, counts) {
  const expected = EXPECTED_BY_PROGRESS[load.progress] || [];
  const missing = missingStages(load, counts);
  const checks = {};
  for (const st of ['load_out', 'pod', 'empty_in']) {
    if (!expected.includes(st)) checks[st] = 'na';
    else checks[st] = missing.includes(st) ? 'missing' : 'have';
  }
  return checks;
}

function deliveryParts(load) {
  const d = String(load.delivery || '').trim();
  if (!d) return { company: '', city: '' };
  const parts = d.split(',').map(s => s.trim()).filter(Boolean);
  // A bare lane name ("Dalton") is the city itself.
  if (parts.length === 1) return { company: '', city: parts[0] };
  // "Company, 310 Nexus Dr, Dalton, GA 30721": the city is the segment
  // right before the state segment.
  let city = parts[parts.length - 1];
  const stateIdx = parts.findIndex(p => /^[A-Z]{2}(\s+\d{5}(-\d{4})?)?$/.test(p));
  if (stateIdx > 0) city = parts[stateIdx - 1];
  return { company: parts[0], city };
}

function checklistRow(load, driverName, counts) {
  const parts = deliveryParts(load);
  return {
    load, driver_name: driverName,
    company: parts.company, city: parts.city,
    checks: stageChecks(load, counts),
  };
}

// Leg amounts for the pending-stage display — the same split as
// settlement's splitLoadLegs (routes/settlement.js): Rate / Reefer /
// Overweight / FSC halve (leg 2 takes the cent remainder), Detention
// and the yard fee ride leg 1, the Return fee and Prepull ride leg 2,
// so leg1 + leg2 always equals the whole load.
const PAY_LEG_START = '2026-11-29';
// [settlement-close design, 2026-12-14] 결재됨 (settled): a load is
// settled when the settlement for its driver's week is CLOSED in
// the settlements table — the same source weekClosed()
// (routes/loads.js) already locks driver entries against, so the
// boards and the entry lock can never disagree. The load's week
// is the Sunday week of its delivery date (COALESCE(delivered_on,
// load_date)): the pay clock's home week for the load. Derived at
// query time — no new column — so weeks closed before this change
// (the sealed 2026-11-22 and 2026-12-06 weeks) count too, and
// POST /settlement/reopen un-settles symmetrically. Used ONLY to
// shape the home boards below; settlement / invoice / transaction
// money math never reads it. Postgres DOW is 0 on Sunday, matching
// lib/helpers weekStart (Sun–Sat weeks). LEFT JOIN form: the
// settlements UNIQUE (week_start, driver_id) guarantees at most
// one matching row per load, so load rows never multiply —
// "st.id IS NOT NULL" is the settled flag, "st.id IS NULL" the
// exclusion predicate.
const SETTLED_JOIN = `LEFT JOIN settlements st
  ON st.driver_id = l.driver_id AND st.status = 'closed'
 AND st.week_start = (COALESCE(l.delivered_on, l.load_date)::date
   - EXTRACT(DOW FROM COALESCE(l.delivered_on, l.load_date)::date)::int)`;
const r2 = (n) => Math.round(n * 100) / 100;
function legAmounts(l) {
  const half = (v) => r2(num(v) / 2);
  const leg1 = r2(half(l.rate) + half(l.reefer) + num(l.detention) + half(l.overweight) + half(l.fsc) + num(l.yard_fee));
  const total = r2(num(l.rate) + num(l.return_fee) + num(l.prepull) + num(l.reefer) + num(l.detention) + num(l.overweight) + num(l.fsc) + num(l.yard_fee));
  return { leg1, leg2: r2(total - leg1), total };
}

// ==================== HOME (overhaul, Eric, Dec 29, 2026) ====================
// Home is the shared front door for every role; login lands here.
// Boxes, in order (HOME-CALENDAR-SPEC-2026-12-29):
//   1. "Start Today's Work" — the big orange door into Day Flow.
//   2. Not Done — EVERY pink item for the viewer, each row a LINK
//      straight into the item (documents incl. missing-expiry,
//      trainings, today's unfinished day-flow steps). Admin sees
//      the same across drivers, labeled by driver.
//   3. Today — today's calendar entries + today's completed jobs
//      with $ + today's fuel $ + the bold "Today so far" total.
//      Job numbers come from the SAME read-only computation /day
//      shows (loadTotal + the transaction split's return pieces +
//      approved prepulls), so Home and Day Flow cannot disagree.
//   4. Tomorrow — tomorrow's calendar entries / to-dos.
//   5. Calendar — the shared month grid; tapping a date opens that
//      day's record (past/today) or its entries + add form (future).
// Money logic is untouched: everything here is display.
const { loadTotal } = require('../lib/helpers');
const { splitLoadTransactions, transactionTotal } = require('../lib/transactions');
const { TXN_SYNC_START } = require('../lib/transactions-sync');
const { TOPICS: TRAINING_TOPICS } = require('../lib/training-topics');
const { docItemState, vehicleItemState } = require('../lib/completeness');
const { docChecklist, vehicleChecklist, profileChecklist } = require('../lib/checklists');

function isoAdd(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// calendar_events carry start_date/end_date (end NULL = single
// day); convert through a null guard, never helpers.toISODate
// directly (the Nov 23 lesson recorded in routes/calendar.js).
function calISO(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d) ? null : toISODate(d);
}
const CAL_KIND_LABELS = { dayoff: 'Day off', vacation: 'Vacation', truck: 'Truck schedule', notice: 'Company notice' };

// The day's money for one driver, computed exactly the way
// routes/day.js computes it for /day (same shared primitives,
// read-only): card lines are loadTotal(), return lines are the
// transaction split's closing + empty-return pieces, prepulls
// count only when approved.
async function homeDayMoney(driverId, day) {
  const loads = (await query(
    'SELECT * FROM loads WHERE driver_id = $1 AND load_date = $2 ORDER BY id DESC',
    [driverId, day]
  )).rows;
  const lines = [];
  let dayTotal = 0;
  for (const l of loads) {
    const t = loadTotal(l);
    dayTotal += t;
    lines.push({ label: (l.container_no || 'Load') + (l.delivery ? ' → ' + l.delivery : ''), amount: r2(t), done: l.progress === 'returned' });
  }
  const returned = (await query(
    'SELECT * FROM loads WHERE driver_id = $1 AND load_date < $2 AND returned_on = $2 ORDER BY load_date ASC, id ASC',
    [driverId, day]
  )).rows;
  let returnTotal = 0;
  for (const l of returned) {
    const pieces = splitLoadTransactions(l, { eraStart: TXN_SYNC_START })
      .filter((t) => t.type === 'closing' || t.type === 'empty_return');
    if (!pieces.length) continue;
    const amt = r2(pieces.reduce((s, t) => s + transactionTotal(t), 0));
    returnTotal += amt;
    lines.push({ label: (l.container_no || 'Load') + ' · empty return', amount: amt, done: true });
  }
  const prepulls = (await query(
    "SELECT * FROM prepulls WHERE driver_id = $1 AND work_date = $2 AND status = 'approved'",
    [driverId, day]
  )).rows;
  let approvedPrepull = 0;
  for (const p of prepulls) approvedPrepull += Number(p.amount) || 0;
  approvedPrepull = r2(approvedPrepull);
  if (approvedPrepull) lines.push({ label: 'Approved prepulls', amount: approvedPrepull, done: true });
  return { lines, total: r2(r2(dayTotal) + r2(returnTotal) + approvedPrepull) };
}

// Today's unfinished day-flow steps for one driver, mirroring the
// step states views/day.ejs derives (1 Create Order, 2 Order
// Detail with its Empty Return / Load-Out check points, 3 POD
// Register), plus the POD waiting list of earlier picked loads.
async function homeDaySteps(driverId, day) {
  const items = [];
  const loads = (await query(
    'SELECT * FROM loads WHERE driver_id = $1 AND load_date = $2 ORDER BY id DESC',
    [driverId, day]
  )).rows;
  const ev = {};
  if (loads.length) {
    const er = await query('SELECT load_id, stage FROM load_evidence WHERE load_id = ANY($1)', [loads.map((l) => l.id)]);
    for (const row of er.rows) (ev[row.load_id] = ev[row.load_id] || {})[row.stage] = true;
  }
  const matchBy = {};
  if (loads.some((l) => l.empty_container)) {
    const all = (await query(
      'SELECT id, container_no, progress, load_date FROM loads WHERE driver_id = $1 AND container_no IS NOT NULL ORDER BY load_date DESC, id DESC',
      [driverId]
    )).rows;
    const byKey = {};
    for (const x of all) {
      const k = String(x.container_no).toUpperCase();
      if (!byKey[k]) byKey[k] = x; // latest first
    }
    for (const l of loads) {
      if (!l.empty_container) continue;
      const m = byKey[String(l.empty_container).toUpperCase()];
      if (m && m.id !== l.id) matchBy[l.id] = m;
    }
  }
  for (const l of loads) {
    if ((l.job_type || 'standard') !== 'standard') {
      if (l.progress !== 'returned') items.push({ what: 'Job — ' + (l.container_no || 'load'), detail: 'Still in progress' });
      continue;
    }
    const s1done = !!((ev[l.id] || {}).dispatch) || !!l.container_no;
    const em = matchBy[l.id] || null;
    const erPassed = !l.empty_container || !em || em.progress === 'returned';
    const loDone = ['picked', 'delivered', 'returned'].includes(l.progress);
    const podDone = !!((ev[l.id] || {}).pod) || ['delivered', 'returned'].includes(l.progress);
    if (!s1done) items.push({ what: '1 · Create Order — ' + (l.container_no || 'new order'), detail: 'Order not registered yet' });
    else if (!loDone) items.push({ what: '2 · Order Detail — ' + (l.container_no || 'load'), detail: erPassed ? 'Load-Out check point open' : 'Empty Return check point open' });
    else if (!podDone) items.push({ what: '3 · POD Register — ' + (l.container_no || 'load'), detail: 'POD not registered yet' });
  }
  const out = (await query(
    "SELECT * FROM loads WHERE driver_id = $1 AND load_date < $2 AND progress = 'picked' AND NOT COALESCE(yard_drop, FALSE) ORDER BY load_date ASC",
    [driverId, day]
  )).rows;
  for (const l of out) {
    items.push({ what: '3 · POD Register — ' + (l.container_no || 'load'), detail: 'Picked ' + fmtDate(l.load_date) + ' · POD not registered yet' });
  }
  return items;
}

// One driver's Not Done items: profile gaps, driver documents,
// truck documents, trainings, safety sign-offs, today's steps.
// Completeness is judged by lib/completeness — a document whose
// type carries an expiry date is NOT done without that date.
async function homeNotDone(driver, day, admin) {
  const items = [];
  const did = driver.id;
  const fileLink = admin ? '/documents?driver=' + did : '/myfile';
  const missingProfile = profileChecklist(driver).filter((i) => !i.done).map((i) => i.label);
  if (missingProfile.length) {
    items.push({ what: admin ? 'Profile' : 'My Profile', detail: 'Missing: ' + missingProfile.join(', '), href: fileLink });
  }
  const docs = (await query('SELECT * FROM documents WHERE driver_id = $1 ORDER BY uploaded_at DESC', [did])).rows;
  for (const item of docChecklist(docs)) {
    const st = docItemState(item, day);
    if (!st.done) items.push({ what: item.label, detail: st.label, href: fileLink });
  }
  if (driver.truck_number) {
    const vdocs = (await query(
      "SELECT * FROM vehicle_docs WHERE REPLACE(truck_number, '#', '') = REPLACE($1, '#', '') ORDER BY uploaded_at DESC",
      [driver.truck_number]
    )).rows;
    for (const item of vehicleChecklist(vdocs)) {
      const st = vehicleItemState(item, day);
      if (!st.done) items.push({ what: 'Truck #' + String(driver.truck_number).replace(/^#/, '') + ' — ' + item.label, detail: st.label, href: fileLink });
    }
  }
  const trecs = (await query('SELECT topic_id, completed_at FROM training_records WHERE driver_id = $1', [did])).rows;
  const tmap = {};
  trecs.forEach((x) => { tmap[x.topic_id] = x; });
  for (const t of TRAINING_TOPICS) {
    const rec = tmap[t.id];
    if (!rec || !rec.completed_at) {
      items.push({ what: 'Training — ' + t.title, detail: rec ? 'In progress' : 'Not started', href: '/training' });
    }
  }
  const acks = (await query('SELECT topic FROM safety_acks WHERE driver_id = $1', [did])).rows.map((x) => x.topic);
  for (const t of SAFETY_TOPICS) {
    if (!acks.includes(t.key)) items.push({ what: 'Safety — ' + t.title, detail: 'Not signed yet', href: '/safety' });
  }
  for (const s of await homeDaySteps(did, day)) {
    items.push({ what: s.what, detail: s.detail, href: admin ? '/day?driver_id=' + did : '/day' });
  }
  return items;
}

router.get('/', requireLogin, async (req, res) => {
  try {
    const admin = isAdmin(req);
    const today = toISODate(new Date());
    const tomorrow = isoAdd(today, 1);
    const scope = scopedDriverId(req);

    // Calendar month grid (Sunday-start weeks, six rows).
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : today.slice(0, 7);
    const firstDow = new Date(month + '-01T00:00:00Z').getUTCDay();
    const gridStart = isoAdd(month + '-01', -firstDow);
    const gridEnd = isoAdd(gridStart, 41);
    const monthLabel = new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const prevMonth = isoAdd(month + '-01', -1).slice(0, 7);
    const nextMonth = isoAdd(month + '-01', 32).slice(0, 7);

    const lo = gridStart < today ? gridStart : today;
    const hi = gridEnd > tomorrow ? gridEnd : tomorrow;
    const evRows = (await query(
      `SELECT e.*, d.name AS driver_name
         FROM calendar_events e
         LEFT JOIN drivers d ON d.id = e.driver_id
        WHERE e.start_date <= $1 AND COALESCE(e.end_date, e.start_date) >= $2
        ORDER BY e.start_date, e.id`,
      [hi, lo]
    )).rows;
    // Expand each entry across every day it spans.
    const byDate = {};
    for (const e of evRows) {
      const s = calISO(e.start_date);
      const en = calISO(e.end_date) || s;
      if (!s) continue;
      const item = {
        id: e.id, kind: e.kind, kindLabel: CAL_KIND_LABELS[e.kind] || e.kind,
        title: e.title, note: e.note,
        author: e.created_by_name || e.driver_name || '',
        who: e.driver_name ? e.driver_name.split(' ')[0] : (e.truck_number ? '#' + String(e.truck_number).replace(/^#/, '') : ''),
      };
      for (let d = s; d <= en; d = isoAdd(d, 1)) (byDate[d] = byDate[d] || []).push(item);
    }
    const weeks = [];
    for (let w = 0; w < 6; w++) {
      const row = [];
      for (let d = 0; d < 7; d++) {
        const iso = isoAdd(gridStart, w * 7 + d);
        row.push({ iso, day: Number(iso.slice(8)), inMonth: iso.slice(0, 7) === month, isToday: iso === today, has: !!(byDate[iso] && byDate[iso].length) });
      }
      weeks.push(row);
    }
    const selDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : null;

    let notDone = [];
    const todayDrivers = [];
    if (scope) {
      const driver = (await query('SELECT * FROM drivers WHERE id = $1', [scope])).rows[0];
      if (driver) {
        notDone = await homeNotDone(driver, today, false);
        const money = await homeDayMoney(scope, today);
        const fuel = Number((await query('SELECT COALESCE(SUM(cost),0) AS s FROM fuel WHERE driver_id = $1 AND fuel_date = $2', [scope, today])).rows[0].s) || 0;
        todayDrivers.push({ driver, lines: money.lines, jobsTotal: money.total, fuel, net: r2(money.total - fuel) });
      }
    } else if (admin) {
      const drivers = (await query('SELECT * FROM drivers ORDER BY name')).rows;
      for (const driver of drivers) {
        for (const it of await homeNotDone(driver, today, true)) {
          notDone.push({ what: it.what, detail: driver.name + ' · ' + it.detail, href: it.href });
        }
        const money = await homeDayMoney(driver.id, today);
        const fuel = Number((await query('SELECT COALESCE(SUM(cost),0) AS s FROM fuel WHERE driver_id = $1 AND fuel_date = $2', [driver.id, today])).rows[0].s) || 0;
        if (money.lines.length || fuel) {
          todayDrivers.push({ driver, lines: money.lines, jobsTotal: money.total, fuel, net: r2(money.total - fuel) });
        }
      }
    }
    const NOT_DONE_CAP = 40;
    const notDoneMore = Math.max(0, notDone.length - NOT_DONE_CAP);
    notDone = notDone.slice(0, NOT_DONE_CAP);

    return res.render('dashboard', {
      isAdmin: admin,
      today, tomorrow,
      todayLabel: fmtDate(new Date(today + 'T00:00:00')),
      tomorrowLabel: fmtDate(new Date(tomorrow + 'T00:00:00')),
      notDone, notDoneMore,
      todayDrivers,
      todayEntries: byDate[today] || [],
      tomorrowEntries: byDate[tomorrow] || [],
      weeks, monthLabel, prevMonth, nextMonth, month,
      selDate, selEntries: selDate ? (byDate[selDate] || []) : [],
      selLabel: selDate ? fmtDate(new Date(selDate + 'T00:00:00')) : '',
      selPast: selDate ? selDate <= today : false,
      notice: req.query.notice || null,
    });
  } catch (e) {
    console.error('home GET failed:', e);
    return res.status(500).send('Home failed to load. Please try again.');
  }
});

router.get('/more', requireLogin, (req, res) => {
  res.render('more', { isAdmin: isAdmin(req) });
});

router.get('/safety', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  let acks = {};
  let grid = null;
  if (scope) {
    const r = await query('SELECT topic, acked_at FROM safety_acks WHERE driver_id = $1', [scope]);
    r.rows.forEach((row) => { acks[row.topic] = row.acked_at; });
  } else {
    const drivers = await query('SELECT id, name FROM drivers WHERE active ORDER BY name');
    const r = await query('SELECT driver_id, topic, acked_at FROM safety_acks');
    const byDriver = {};
    r.rows.forEach((row) => {
      (byDriver[row.driver_id] = byDriver[row.driver_id] || {})[row.topic] = row.acked_at;
    });
    grid = drivers.rows.map((d) => ({ name: d.name, done: byDriver[d.id] || {} }));
  }
  res.render('safety', { isAdmin: isAdmin(req), topics: SAFETY_TOPICS, acks, grid });
});

router.post('/safety/ack', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const topic = String(req.body.topic || '');
  if (scope && SAFETY_TOPICS.some((t) => t.key === topic)) {
    await query(
      'INSERT INTO safety_acks (driver_id, topic) VALUES ($1, $2) ON CONFLICT (driver_id, topic) DO NOTHING',
      [scope, topic]
    );
  }
  res.redirect('/safety#topic-' + topic);
});

router.get('/instructions', requireLogin, (req, res) => {
  res.render('instructions', { isAdmin: isAdmin(req) });
});

router.get('/manual', requireLogin, (req, res) => {
  res.render('manual', { isAdmin: isAdmin(req) });
});

router.get('/rates', requireLogin, (req, res) => {
  res.render('rates', { isAdmin: isAdmin(req) });
});

router.get('/benefits', requireLogin, (req, res) => {
  res.render('benefits', { isAdmin: isAdmin(req) });
});

module.exports = router;
