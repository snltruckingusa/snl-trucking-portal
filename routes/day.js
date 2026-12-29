// Driver Day-Flow (Eric's redesign, approved 2026-12-28).
//
// The driver's day as a stack of WORK CARDS — one card per load, each
// walking the same 4 steps in the day's own order:
//   1. 오더카드        — the order card itself (admin created it from
//                        the dispatch order; the driver never types it)
//   2. 엠티 리턴 체크  — the morning empty return: ONE button, no
//                        photo (2026-12-24 rule), pressed on the
//                        earlier load this empty belongs to
//   3. 로드아웃        — typed cargo weight + size (O/W judged
//                        automatically), then the pickup tap
//   4. POD 등록        — the POD photo, the only delivery gate
// Below the cards: "+ 엠티 리턴 추가" (outstanding own returns as
// one-button rows + the cross-driver prepull form) and "+ 로드 추가"
// (a compact add that posts to the existing POST /loads), and the
// day's 총 완료 금액 summing every card.
//
// This router is READ-ONLY: every action on the page posts to an
// existing /loads endpoint, so no money rule, state or sync path is
// duplicated here. Card state derives from loads.progress,
// loads.cargo_weight/size, load_evidence stages and prepulls —
// no schema change. States stay open / 결재됨 only (2026-12-24).
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, scopedDriverId, isAdmin, fmtDate, toISODate, addDays, loadTotal,
} = require('../lib/helpers');
const { splitDeliveryLine } = require('../lib/dispatch');

const router = express.Router();

// Evidence counts per load (same aggregate the loads pages use):
// { loadId: { pod: n, empty_in: n, dispatch: n, items: [...] } }
async function evidenceSummary(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    `SELECT id, load_id, stage, created_at
       FROM load_evidence WHERE load_id = ANY($1) ORDER BY created_at`,
    [loadIds]
  );
  for (const row of r.rows) {
    if (!map[row.load_id]) map[row.load_id] = { pod: 0, empty_in: 0, dispatch: 0, items: [] };
    if (map[row.load_id][row.stage] !== undefined) map[row.load_id][row.stage] += 1;
    map[row.load_id].items.push(row);
  }
  return map;
}

// For each of the day's loads that names an empty container, find the
// driver's earlier load that container belongs to — the load whose
// empty return is this card's Step 2. Same matching rule as
// routes/loads.js emptyMatchMap (latest earlier load, same driver,
// same container number, not the load itself).
async function emptyMatchMap(dayLoads, driverId) {
  const map = {};
  const targets = dayLoads.filter((l) => l.empty_container);
  if (!targets.length) return map;
  const r = await query(
    'SELECT id, driver_id, container_no, load_date, delivery, progress, returned_at FROM loads WHERE driver_id = $1 AND container_no IS NOT NULL',
    [driverId]
  );
  const byKey = {};
  r.rows.forEach((x) => {
    const k = String(x.container_no).toUpperCase();
    (byKey[k] = byKey[k] || []).push(x);
  });
  for (const l of targets) {
    const cands = (byKey[String(l.empty_container).toUpperCase()] || [])
      .filter((x) => x.id !== l.id)
      .sort((a, b) => new Date(b.load_date) - new Date(a.load_date));
    if (cands[0]) map[l.id] = cands[0];
  }
  return map;
}

router.get('/', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    // Driver: always his own day. Admin: pick a driver (default the
    // first) — the same screen Eric uses when he enters a driver's
    // work as admin. Other roles never reach here (server fences).
    let driverId = scope;
    let drivers = [];
    if (!scope) {
      const dr = await query('SELECT * FROM drivers ORDER BY name');
      drivers = dr.rows;
      // Admin with no explicit pick lands on Eric's own day (the owner
      // record, keyed by name as in seed.js / schema.sql), not on the
      // alphabetically-first driver.
      const eric = drivers.find((x) => x.name === 'Dong Sung Lee');
      driverId = parseInt(req.query.driver_id, 10)
        || (eric ? eric.id : (drivers.length ? drivers[0].id : null));
    }
    if (!driverId) return res.redirect('/');

    const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || '') && !isNaN(new Date(req.query.day + 'T00:00:00'))
      ? req.query.day : toISODate(new Date());
    const d = new Date(day + 'T00:00:00');
    const prevDay = toISODate(addDays(d, -1));
    const nextDay = toISODate(addDays(d, 1));

    const drv = await query('SELECT * FROM drivers WHERE id = $1', [driverId]);
    if (!drv.rows.length) return res.redirect('/');
    const driver = drv.rows[0];

    // The day's cards.
    const lr = await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND load_date = $2 ORDER BY id DESC`,
      [driverId, day]
    );
    const loads = lr.rows;
    for (const l of loads) {
      const s = splitDeliveryLine(l.notes);
      l.d_company = s.company;
      l.d_address = s.address;
    }
    const emptyMatch = await emptyMatchMap(loads, driverId);
    const evIds = [...new Set([...loads.map((l) => l.id), ...Object.values(emptyMatch).map((m) => m.id)])];
    const evidence = await evidenceSummary(evIds);

    // Still in motion from earlier days: picked (POD owed) and
    // delivered (empty still out). Yard-dropped containers are out —
    // their terminal run is claimed as a yard prepull instead.
    const out = await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND load_date < $2
         AND progress IN ('picked', 'delivered')
         AND NOT COALESCE(yard_drop, FALSE)
       ORDER BY load_date ASC, id ASC`,
      [driverId, day]
    );
    const outstanding = out.rows;
    const outEvidence = await evidenceSummary(outstanding.map((l) => l.id));

    // This driver's prepulls filed for this day (shown under
    // + 엠티 리턴 추가 with their approval state).
    const pp = await query(
      `SELECT * FROM prepulls WHERE driver_id = $1 AND work_date = $2 ORDER BY id DESC`,
      [driverId, day]
    );

    // 총 완료 금액: the day total sums ALL cards (approved sample
    // rule); the sub-line splits finished vs still-moving cards.
    let dayTotal = 0, doneTotal = 0;
    for (const l of loads) {
      const t = loadTotal(l);
      dayTotal += t;
      if (l.progress === 'returned') doneTotal += t;
    }
    dayTotal = Math.round(dayTotal * 100) / 100;
    doneTotal = Math.round(doneTotal * 100) / 100;

    res.render('day', {
      title: 'Today — Day Flow',
      driver, drivers, day, prevDay, nextDay,
      // Notice-line date: format the local-midnight Date built above,
      // NOT fmtDate(day) on the raw ISO string — new Date('YYYY-MM-DD')
      // parses as UTC midnight and fmtDate's local getters then print
      // the previous day. `d` is already local midnight, so this
      // matches the date input exactly. (fmtDate itself is shared by
      // other pages and is deliberately left alone.)
      dayLabel: fmtDate(d),
      loads, evidence, emptyMatch,
      outstanding, outEvidence,
      myPrepulls: pp.rows,
      dayTotal, doneTotal, movingTotal: Math.round((dayTotal - doneTotal) * 100) / 100,
      isAdmin: isAdmin(req), scopedDriverId: scope,
      notice: req.query.notice || null,
    });
  } catch (e) {
    console.error('day GET failed:', e);
    return res.status(500).send('The day page failed to load. Please try again.');
  }
});

module.exports = router;
