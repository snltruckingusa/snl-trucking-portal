// Dashboard + static content pages: safety education, instructions /
// regulations, benefits, and the driver's "More" index.
// Dashboard (redesign 2026-11): a driver sees today's loads as progress
// cards, quick actions, this week's pay (small), and badges for pending
// confirmations and expiring documents. The admin sees a "To check today"
// card above the week summary.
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
const STAGE_LABELS = { load_out: 'Load-out ticket', pod: 'POD', empty_in: 'Empty-in ticket' };
const EXPECTED_BY_PROGRESS = {
  scheduled: [],
  picked: ['load_out'],
  delivered: ['load_out', 'pod'],
  returned: ['load_out', 'pod', 'empty_in'],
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
  // Owner close-out ("증거 없이 완료", 2026-11-30): a load whose paper
  // evidence is lost for good is never flagged as missing evidence.
  if (load.evidence_waived) return [];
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

router.get('/', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const today = toISODate(new Date());
  const ws = weekStart(new Date());
  const wsISO = toISODate(ws);
  const weISO = toISODate(weekEnd(ws));
  const lastWsISO = toISODate(addDays(ws, -7));
  const lastWeISO = toISODate(addDays(ws, -1));

  if (scope) {
    // Driver view: today's load cards + quick actions + this/last week's pay.
    const todayLoads = await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND load_date = $2 ORDER BY id DESC`,
      [scope, today]
    );
    const todayFuel = await query(
      `SELECT COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(gallons),0) AS gallons
       FROM fuel WHERE driver_id = $1 AND fuel_date = $2`,
      [scope, today]
    );
    const pendingOwn = await query(
      "SELECT COUNT(*) AS n FROM loads WHERE driver_id = $1 AND status = 'pending'",
      [scope]
    );
    const expiringOwn = await query(
      `SELECT * FROM documents
       WHERE driver_id = $1 AND expires_on IS NOT NULL AND expires_on <= CURRENT_DATE + 60
       ORDER BY expires_on ASC LIMIT 10`,
      [scope]
    );
    const weekLoads = await query(
      'SELECT COUNT(*) AS n FROM loads WHERE driver_id = $1 AND load_date >= $2 AND load_date <= $3',
      [scope, wsISO, weISO]
    );
    const weekFuel = await query(
      `SELECT COALESCE(SUM(cost),0) AS cost, COALESCE(SUM(gallons),0) AS gallons
       FROM fuel WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date <= $3`,
      [scope, wsISO, weISO]
    );
    const safetyAck = await query(
      'SELECT COUNT(*) AS n FROM safety_acks WHERE driver_id = $1',
      [scope]
    );
    const thisWeek = await query(
      'SELECT * FROM settlements WHERE week_start = $1 AND driver_id = $2',
      [wsISO, scope]
    );
    const lastWeek = await query(
      'SELECT * FROM settlements WHERE week_start = $1 AND driver_id = $2',
      [lastWsISO, scope]
    );
    const driver = (await query('SELECT * FROM drivers WHERE id = $1', [scope])).rows[0];
    const { docChecklist } = require('../lib/checklists');
    const ownDocs = (await query(
      'SELECT id, category, status, uploaded_at FROM documents WHERE driver_id = $1 ORDER BY uploaded_at DESC',
      [scope]
    )).rows;
    const missingDocs = docChecklist(ownDocs).filter((c) => !c.doc).map((c) => c.label);
    // Evidence self-check: recent loads (this + last week, plus anything
    // not yet returned) and what proof is still missing for each.
    const recentLoads = await query(
      `SELECT * FROM loads WHERE driver_id = $1
         AND (load_date >= $2 OR progress <> 'returned')
       ORDER BY load_date DESC LIMIT 30`,
      [scope, lastWsISO]
    );
    const counts = await evidenceCounts(recentLoads.rows.map(l => l.id));
    const evidenceMissing = recentLoads.rows
      .map(l => ({ load: l, missing: missingFor(l, counts) }))
      .filter(x => x.missing.length);
    return res.render('dashboard', {
      isAdmin: false, driver,
      today, todayLoads: todayLoads.rows, todayFuel: todayFuel.rows[0],
      pendingCount: parseInt(pendingOwn.rows[0].n, 10),
      expiringCount: expiringOwn.rows.length, expiringDocs: expiringOwn.rows,
      weekLoadCount: parseInt(weekLoads.rows[0].n, 10), weekFuel: weekFuel.rows[0],
      safetyDone: parseInt(safetyAck.rows[0].n, 10), safetyTotal: SAFETY_TOPICS.length,
      thisWeek: thisWeek.rows[0] || null, lastWeek: lastWeek.rows[0] || null,
      weekStartISO: wsISO, weekEndISO: weISO, lastWeekStartISO: lastWsISO, lastWeekEndISO: lastWeISO,
      evidenceMissing, stageLabels: STAGE_LABELS, missingDocs,
    });
  }

  // Admin view: "To check today" + week summary + receipts.
  const summary = await query(
    `SELECT COUNT(*) FILTER (WHERE status='confirmed') AS confirmed_n,
            COUNT(*) FILTER (WHERE status='pending') AS pending_n,
            COALESCE(SUM(${LOAD_MONEY_SQL}) FILTER (WHERE status='confirmed'),0) AS revenue
     FROM loads WHERE load_date >= $1 AND load_date <= $2`,
    [wsISO, weISO]
  );
  const fuel = await query(
    'SELECT COALESCE(SUM(cost),0) AS fuel_cost FROM fuel WHERE fuel_date >= $1 AND fuel_date <= $2',
    [wsISO, weISO]
  );
  const receipts = await query(
    'SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS n FROM receipts WHERE receipt_date >= $1 AND receipt_date <= $2',
    [wsISO, weISO]
  );
  // [home restructure - BEGIN] (Eric's home wireframe, Dec 6, 2026):
  // last-week mirrors of the three queries above (same SQL, previous
  // Sun-Sat range) for the This/Last Week Revenue toggle cards, plus
  // the settlement engine's totals for the three cards the old
  // dashboard did not carry (Insurance / Driver Pay Total / Company
  // Net). computeWeek is the Settlement page's own function, so the
  // cards can never disagree with the settlement. Guarded like the
  // blocks below: the dashboard must never go down over stat cards.
  const lastSummary = await query(
    `SELECT COUNT(*) FILTER (WHERE status='confirmed') AS confirmed_n,
            COUNT(*) FILTER (WHERE status='pending') AS pending_n,
            COALESCE(SUM(${LOAD_MONEY_SQL}) FILTER (WHERE status='confirmed'),0) AS revenue
     FROM loads WHERE load_date >= $1 AND load_date <= $2`,
    [lastWsISO, lastWeISO]
  );
  const lastFuel = await query(
    'SELECT COALESCE(SUM(cost),0) AS fuel_cost FROM fuel WHERE fuel_date >= $1 AND fuel_date <= $2',
    [lastWsISO, lastWeISO]
  );
  const lastReceipts = await query(
    'SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS n FROM receipts WHERE receipt_date >= $1 AND receipt_date <= $2',
    [lastWsISO, lastWeISO]
  );
  let weekStats = null, lastWeekStats = null;
  try {
    const { computeWeek } = require('./settlement');
    weekStats = await computeWeek(wsISO, null);
    lastWeekStats = await computeWeek(lastWsISO, null);
  } catch (e) {
    console.error('dashboard: week stats unavailable -', e.message);
  }
  // [home restructure - END]
  // [settlement-close design, 2026-12-14] Waived loads leave this
  // query entirely — the known bug: a load closed with "증거 없이
  // 완료" stayed on Pending Empty / the Driver Schedule because
  // nothing filtered evidence_waived here (Darrell's MSDU8811468,
  // Green's JXLU4736330). Waived loads live in the Closed-without-
  // evidence box below, nowhere else. is_settled rides along for
  // the split under this query: settled loads leave Pending Loads,
  // but a delivered load whose empty is still out stays in Pending
  // Empty even after its week is settled — money closed is not
  // container returned.
  const pending = await query(
    `SELECT l.*, d.name AS driver_name, st.id IS NOT NULL AS is_settled FROM loads l JOIN drivers d ON d.id = l.driver_id
     ${SETTLED_JOIN}
     WHERE (l.status = 'pending'
        OR (l.status = 'confirmed' AND l.progress = 'delivered' AND l.returned_on IS NULL))
       AND NOT COALESCE(l.evidence_waived, FALSE)
     ORDER BY l.load_date DESC LIMIT 20`
  );
  // Pending loads by stage (Eric, 2026-11-30): not one list of loads,
  // but what is stuck where — loads still moving toward delivery, and
  // delivered loads whose empty return is still out (shown as
  // Delivery → Terminal, with the delivered date and how many days
  // the return has been waiting, so a return never falls through the
  // cracks). Amounts are per leg: the delivery group shows leg 1,
  // the return group leg 2. Loads delivered before PAY_LEG_START
  // were paid in full in their delivery week, so their return row
  // carries no leg-2 amount. The return group also takes CONFIRMED
  // loads whose empty is still out (progress 'delivered',
  // returned_on IS NULL — see the query above): confirmation
  // settles the money, not the empty, so a confirmed delivered
  // load belongs here exactly like a pending one
  // ([schedule-return-fix], Dec 7, 2026).
  const pendingDelivery = [];
  const pendingReturns = [];
  for (const l of pending.rows) {
    const legs = legAmounts(l);
    if (l.progress === 'delivered') {
      const deliveredISO = fmtDate(l.delivered_on || l.load_date) || '';
      const waitDays = deliveredISO
        ? Math.max(0, Math.round((new Date(today + 'T00:00:00') - new Date(deliveredISO + 'T00:00:00')) / 86400000))
        : 0;
      const parts = deliveryParts(l);
      pendingReturns.push({
        load: l, driver_name: l.driver_name,
        company: parts.company, city: parts.city,
        deliveredISO, waitDays,
        leg2: deliveredISO < PAY_LEG_START ? null : legs.leg2,
      });
    } else if (!l.is_settled) {
      // [settlement-close design, 2026-12-14] Settled loads leave
      // Pending Loads (결재됨 = 보드에서 사라짐). Delivered loads
      // above stay in Pending Empty regardless of settlement —
      // see the note on the pending query.
      pendingDelivery.push({ load: l, driver_name: l.driver_name, leg1: legs.leg1, total: legs.total });
    }
  }
  pendingReturns.sort((a, b) => a.deliveredISO.localeCompare(b.deliveredISO));
  const idleDrivers = await query(
    `SELECT d.* FROM drivers d WHERE d.active = TRUE
       AND NOT EXISTS (SELECT 1 FROM loads l WHERE l.driver_id = d.id AND l.load_date = $1)
     ORDER BY d.name`,
    [today]
  );
  const expiringDocs = await query(
    `SELECT doc.*, d.name AS driver_name FROM documents doc JOIN drivers d ON d.id = doc.driver_id
     WHERE doc.expires_on IS NOT NULL AND doc.expires_on <= CURRENT_DATE + 60
     ORDER BY doc.expires_on ASC LIMIT 20`
  );

  // [maint-schedule dashboard block - BEGIN]
  // Maintenance schedule surfacing (Dec 4, 2026): items overdue or
  // due within 14 days — the schedule board's threshold. Items with
  // no last-done date ("not recorded yet") deliberately stay off the
  // dashboard; they are a one-time seeding chore on the board.
  // Guarded with try/catch: the dashboard must never go down because
  // the schedule table is missing (e.g. this file lands before the
  // schema append) or the query fails — it just shows no block.
  let maintDue = [];
  try {
    const MS = require('../lib/maint-schedule');
    const maintRows = (await query(
      'SELECT * FROM maintenance_schedule WHERE active = TRUE AND last_done IS NOT NULL ORDER BY truck_number, id'
    )).rows;
    maintRows.forEach((r) => {
      const item = MS.decorate({
        truck_number: r.truck_number,
        item_key: r.item_key,
        item_name: r.item_name,
        interval_months: r.interval_months,
        last_done: MS.isoOf(r.last_done, toISODate),
      }, today);
      if (item.status === 'overdue' || item.status === 'due') maintDue.push(item);
    });
    maintDue.sort((a, b) => (a.next_due < b.next_due ? -1 : a.next_due > b.next_due ? 1 : 0));
  } catch (e) {
    console.error('dashboard: maintenance schedule unavailable -', e.message);
    maintDue = [];
  }
  // [maint-schedule dashboard block - END]
  const mpgFlags = await query(
    `SELECT s.*, d.name AS driver_name
     FROM (SELECT DISTINCT ON (driver_id) * FROM settlements
           ORDER BY driver_id, week_start DESC) s
     JOIN drivers d ON d.id = s.driver_id
     WHERE s.mpg IS NOT NULL AND s.mpg < 6.0
     ORDER BY d.name`
  );
  const recentAll = await query(
    `SELECT l.*, d.name AS driver_name, st.id IS NOT NULL AS is_settled FROM loads l JOIN drivers d ON d.id = l.driver_id
     ${SETTLED_JOIN}
     WHERE l.load_date >= CURRENT_DATE - 21 AND l.progress IN ('picked', 'delivered', 'returned')
     ORDER BY l.load_date DESC LIMIT 60`
  );
  const allCounts = await evidenceCounts(recentAll.rows.map(l => l.id));
  const missingEvidenceAll = recentAll.rows
    .map(l => ({ ...checklistRow(l, l.driver_name, allCounts), missing: missingFor(l, allCounts) }))
    .filter(x => x.missing.length);
  // [settlement-close design, 2026-12-14] Settled loads leave the
  // active missing-evidence list. Their rows are history: the view
  // renders them collapsed behind the "더보기 — 이전 주 보기"
  // control in the Pending PODs block (the waived-more pattern) —
  // folded away, never deleted, one click to review.
  const missingEvidence = missingEvidenceAll.filter(x => !x.load.is_settled).slice(0, 20);
  const settledHistory = missingEvidenceAll.filter(x => x.load.is_settled).slice(0, 20);
  // [driver-schedule-today - BEGIN] (Dec 7, 2026): the Driver
  // Schedule is TODAY's work board — one row per active driver —
  // not the last-3-weeks load list it started as. A driver's tasks
  // today are:
  //   (a) loads dated today (any status; loads are hard-deleted,
  //       so there is no deleted status to exclude),
  //   (b) earlier loads still in flight (progress 'scheduled' or
  //       'picked') — the delivery is still owed today, e.g. a
  //       Friday load-out held for a Monday delivery; visit rows
  //       (job_type 'in_out_empty') are excluded — they are not
  //       delivery tasks, and a settled visit row must not sit on
  //       the board, and
  //   (c) loads delivered before today whose empty is still out —
  //       progress 'delivered' with no return stamped
  //       (returned_on IS NULL), WHATEVER the status: the exact
  //       outstanding-empty predicate the Pending Empty block
  //       above uses. Confirmation settles a load's money, not
  //       its empty — a confirmed delivered load whose empty is
  //       still out keeps its return task here
  //       ([schedule-return-fix], Dec 7, 2026); the return is
  //       today's task.
  // A driver with no task gets one placeholder row, so the board
  // always shows the whole roster. Rows follow the roster order
  // (the same active-drivers query as the Drivers roster below);
  // a driver's tasks are ordered by load_date.
  const schedRoster = (await query("SELECT * FROM drivers WHERE active = TRUE ORDER BY name")).rows;
  // [settlement-close design, 2026-12-14] Two exclusions wrap the
  // three task branches below: waived loads (they live in the
  // Closed-without-evidence box; the unfiltered query kept them on
  // the board — Darrell's closed rows) and settled loads (결재됨:
  // once the load's week is closed, its return task is watched on
  // Pending Empty, the physical checklist — not here).
  const schedLoads = (await query(
    `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id
     ${SETTLED_JOIN}
     WHERE (l.load_date = $1
        OR (l.load_date < $1 AND l.progress IN ('scheduled', 'picked')
            AND COALESCE(l.job_type, 'standard') <> 'in_out_empty')
        OR (l.progress = 'delivered' AND l.returned_on IS NULL
            AND COALESCE(l.delivered_on, l.load_date)::date < $1::date))
       AND NOT COALESCE(l.evidence_waived, FALSE)
       AND st.id IS NULL
     ORDER BY l.load_date, l.id`,
    [today]
  )).rows;
  const schedCounts = await evidenceCounts(schedLoads.map(l => l.id));
  const schedByDriver = {};
  schedLoads.forEach(l => {
    if (!schedByDriver[l.driver_id]) schedByDriver[l.driver_id] = [];
    schedByDriver[l.driver_id].push(l);
  });
  const [tY, tM, tD] = today.split('-');
  const todayLabel = parseInt(tM, 10) + '/' + parseInt(tD, 10) + '/' + tY;
  const scheduleRows = [];
  schedRoster.forEach(d => {
    const tasks = schedByDriver[d.id] || [];
    if (!tasks.length) {
      scheduleRows.push({
        load: null, driver_name: d.name, company: '', city: '',
        checks: { load_out: 'na', pod: 'na', empty_in: 'na' },
        placeholder: true, date_label: todayLabel,
      });
    } else {
      tasks.forEach(l => scheduleRows.push(checklistRow(l, l.driver_name, schedCounts)));
    }
  });
  const scheduleDrivers = schedRoster.length;
  // [driver-schedule-today - END]
  // Closed-without-evidence box (Eric, 2026-11-30): waived loads do not
  // vanish — they stay managed here in the same checklist table,
  // newest close-out first, each one reversible if its paper ever
  // turns up.
  const waivedRows = (await query(
    `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id
     WHERE l.evidence_waived = TRUE
     ORDER BY l.evidence_waived_on DESC NULLS LAST, l.load_date DESC LIMIT 60`
  )).rows;
  const waivedCounts = await evidenceCounts(waivedRows.map(l => l.id));
  const waivedLoads = waivedRows.map(l => checklistRow(l, l.driver_name, waivedCounts));
  const vehicleRows = (await query('SELECT truck_number, vin, plate FROM vehicles')).rows;
  const vehicleMap = {};
  vehicleRows.forEach((v) => { const k = String(v.truck_number || '').replace(/#/g, '').trim(); if (!vehicleMap[k] || v.vin) vehicleMap[k] = v; });
  const siteMessages = (await query(
    "SELECT * FROM contact_messages ORDER BY (status = 'new') DESC, created_at DESC LIMIT 10"
  )).rows;
  const drivers = await query("SELECT * FROM drivers WHERE active = TRUE ORDER BY name");
  // [dash-evidence pane - BEGIN] (Dec 5, 2026, Eric's checklist
  // layout): full evidence items + change history for the loads in
  // the two evidence tables, so each row's View pane (facts,
  // evidence, Story Timeline, edit) renders on the dashboard
  // itself. Guarded: the dashboard must never go down over this.
  let paneLoads = {}, paneEvidence = {}, paneChanges = {}, paneTrucks = [];
  try {
    // [home restructure] The pane also serves the Driver Schedule and
    // the Pending Loads / Pending Empty rows, so their loads join the
    // pane set (same queries, wider ANY($1) list).
    const paneIds = [...new Set([...missingEvidence.map(x => x.load.id), ...waivedLoads.map(x => x.load.id), ...recentAll.rows.map(l => l.id), ...pending.rows.map(l => l.id), ...scheduleRows.filter(x => x.load).map(x => x.load.id)])];
    [...missingEvidence, ...waivedLoads].forEach(x => { paneLoads[x.load.id] = x.load; });
    recentAll.rows.forEach(l => { if (!paneLoads[l.id]) paneLoads[l.id] = l; });
    pending.rows.forEach(l => { if (!paneLoads[l.id]) paneLoads[l.id] = l; });
    scheduleRows.forEach(x => { if (x.load && !paneLoads[x.load.id]) paneLoads[x.load.id] = x.load; });
    if (paneIds.length) {
      const ev = await query('SELECT id, load_id, stage, extracted, created_at FROM load_evidence WHERE load_id = ANY($1) ORDER BY created_at', [paneIds]);
      for (const row of ev.rows) {
        if (!paneEvidence[row.load_id]) paneEvidence[row.load_id] = { load_out: 0, pod: 0, empty_in: 0, detention: 0, other: 0, dispatch: 0, load_in: 0, empty_out: 0, ow: false, items: [] };
        paneEvidence[row.load_id][row.stage] = (paneEvidence[row.load_id][row.stage] || 0) + 1;
        if (row.extracted && row.extracted.overweight) paneEvidence[row.load_id].ow = true;
        paneEvidence[row.load_id].items.push(row);
      }
      const ch = await query('SELECT * FROM load_changes WHERE load_id = ANY($1) ORDER BY created_at DESC', [paneIds]);
      for (const row of ch.rows) {
        if (!paneChanges[row.load_id]) paneChanges[row.load_id] = [];
        if (paneChanges[row.load_id].length < 30) paneChanges[row.load_id].push(row);
      }
    }
    paneTrucks = (await query("SELECT truck_number FROM (SELECT regexp_replace(truck_number, '^#', '') AS truck_number FROM vehicles UNION SELECT regexp_replace(truck_number, '^#', '') FROM drivers WHERE truck_number IS NOT NULL AND truck_number <> '') t WHERE truck_number <> '' ORDER BY truck_number")).rows.map(r => r.truck_number);
  } catch (e) { console.error('dashboard: evidence pane data unavailable -', e.message); }
  // [dash-evidence pane - END]
  return res.render('dashboard', {
    isAdmin: true,
    today,
    weekStartISO: wsISO, weekEndISO: weISO,
    summary: summary.rows[0], fuelCost: parseFloat(fuel.rows[0].fuel_cost),
    receiptsTotal: parseFloat(receipts.rows[0].total),
    pending: pending.rows, drivers: drivers.rows,
    idleDrivers: idleDrivers.rows, expiringDocs: expiringDocs.rows, mpgFlags: mpgFlags.rows,
    maintDue,
    missingEvidence, settledHistory, waivedLoads, stageLabels: STAGE_LABELS, siteMessages, vehicleMap,
    scheduleRows, scheduleDrivers, weekStats, lastWeekStats,
    lastSummary: lastSummary.rows[0], lastFuelCost: parseFloat(lastFuel.rows[0].fuel_cost),
    lastReceiptsTotal: parseFloat(lastReceipts.rows[0].total), lastReceiptsCount: parseInt(lastReceipts.rows[0].n, 10),
    receiptsCount: parseInt(receipts.rows[0].n, 10),
    paneLoads, paneEvidence, paneChanges, paneTrucks,
    deliveryParts, pendingDelivery, pendingReturns,
  });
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
