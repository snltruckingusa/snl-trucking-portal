// Settlement trace view — SAMPLE, built 2026-12-04, NOT deployed.
// See ../BUILD.md. Eric's design (2026-12-04): a cascading trace
// layout — "눌러온 길이 그대로 옆에 남아서, 근거를 거슬러 추적" —
// the path you clicked stays visible in columns beside you, and any
// earlier column can be clicked to re-branch from there directly
// (no step-by-step back button). Three panes:
//
//   pane 1  the week's drivers, each with his settlement pay total
//   pane 2  the selected driver's statement detail (the counted
//           entries with leg badges + the week's summary lines)
//   pane 3  the selected entry's evidence (근거): the full load's
//           rate breakdown, its documents/tickets, its prepull links
//
// Selection state lives entirely in the query string
// (?week=&driver=&load=&leg=), so every state is a link, the browser
// back button works, and no JavaScript is needed. Clicking a driver
// in pane 1 re-renders panes 2-3; clicking an entry in pane 2
// re-renders pane 3; nothing to the left ever disappears.
//
// Money discipline — identical rule to the driver week view: this
// route does NO pay math of its own. Every figure comes from the
// settlement module's computeWeek (the leg-era routes/settlement.js,
// live since the 2026-11-28 pay-leg build) — the exact function the
// Settlement page, the printed statement and the CPA overview use:
//   - pane 1 pay per driver  = that driver's computeWeek row.driverPay
//   - pane 2 entry amounts   = loadTotal(entry) over computeWeek's
//     own entry objects (the same helper Settlement applies)
//   - pane 2 summary lines   = the computeWeek row's revenue /
//     prepullCredit / fuelCost / insurance / net / driverPay /
//     companyNet / downtime, verbatim
//   - pane 3's counted amounts are loadTotal(entry) again; its full
//     load total is loadTotal(full load row) — display of the load's
//     own fields, never a re-computation of pay.
//
// Admin only: requireAdmin bounces every other role (403), exactly
// like the other admin-only settlement endpoints (close / downtime).
// The server.js role fences act first for mechanic (→ /mechanic) and
// eld (→ /dvir); a CPA passes the server fence for GET /settlement/*
// and is stopped here, a driver is stopped here.
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, requireAdmin,
  weekStart, weekEnd, toISODate, addDays, num, loadTotal, PROGRESS_LABELS,
} = require('../lib/helpers');
const { computeWeek } = require('./settlement');

const router = express.Router();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseWeek(s) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s || '')) {
    const d = new Date(s + 'T00:00:00');
    if (!isNaN(d)) return toISODate(weekStart(d));
  }
  return toISODate(weekStart(new Date()));
}

function dayLabel(iso) {
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00');
  return MONTHS[d.getMonth()] + ' ' + d.getDate();
}

function isoOf(v) {
  if (!v) return '';
  return typeof v === 'string' ? v.slice(0, 10) : toISODate(new Date(v));
}

// Display-only money chips for one counted entry: the fields
// loadTotal() sums, copied off the entry object (detention shown
// only when it counts, mirroring loadTotal's pending/rejected rule).
// The entry's amount itself is always loadTotal(entry) — the chips
// never feed a total.
const CHIP_FIELDS = [
  ['rate', 'Rate'], ['return_fee', 'Return'], ['prepull', 'Prepull'],
  ['reefer', 'Reefer'], ['detention', 'Detention'], ['overweight', 'O/W'],
  ['fsc', 'FSC'], ['yard_fee', 'Yard'],
];
function chipsFor(e) {
  const chips = [];
  for (const [k, label] of CHIP_FIELDS) {
    let v = num(e[k]);
    if (k === 'detention' && (e.detention_status === 'pending' || e.detention_status === 'rejected')) v = 0;
    if (v) chips.push({ label, amount: v });
  }
  return chips;
}

const STAGE_LABELS = {
  load_out: 'Load-out ticket', pod: 'POD', empty_in: 'Empty-in ticket',
  detention: 'Detention evidence', other: 'Other',
};

router.get('/settlement/trace', requireLogin, requireAdmin, async (req, res) => {
  const wsISO = parseWeek(req.query.week);
  const ws = new Date(wsISO + 'T00:00:00');
  const weISO = toISODate(weekEnd(ws));

  // The one and only money source for this page: every driver's row
  // for the week, exactly as the Settlement page computes them.
  const data = await computeWeek(wsISO, null);
  const rows = data.rows;

  // Pane 1 selection: the requested driver, else the first row.
  const wantDriver = parseInt(req.query.driver, 10);
  const sel = rows.find(r => r.driver.id === wantDriver) || rows[0] || null;

  // Pane 2 rows: the selected driver's counted entries, decorated
  // for display (amounts are loadTotal(entry), as in Settlement).
  let entries = [];
  if (sel) {
    entries = sel.loads.map(e => ({
      raw: e,
      id: e.id,
      leg: e.leg || 0,
      dateISO: isoOf(e.entry_date),
      disp: e.disp || '',
      container: e.container_no || '',
      amount: loadTotal(e),
      chips: chipsFor(e),
    }));
  }

  // Pane 3 selection: the requested entry of THIS driver (a forged
  // load id from another driver simply falls back to his first
  // entry), else his first entry.
  let entry = null;
  if (sel && entries.length) {
    const wantLoad = parseInt(req.query.load, 10);
    const wantLeg = parseInt(req.query.leg, 10);
    entry = entries.find(x => x.id === wantLoad && x.leg === wantLeg)
      || entries.find(x => x.id === wantLoad)
      || entries[0];
  }

  // Pane 3 evidence for the selected entry's load: the full load row
  // (its own rate fields — the entry above carries leg-split fields),
  // its documents, and the prepull work tied to it. Display queries
  // only; a failure degrades to empty lists rather than taking the
  // page down (the settlement statement-extras precedent).
  let load = null, evidence = [], prepullLinks = [], loadEntries = [];
  const nameById = {};
  rows.forEach(r => { nameById[r.driver.id] = r.driver.name; });
  if (entry) {
    loadEntries = entries.filter(x => x.id === entry.id);
    try {
      const lr = await query('SELECT * FROM loads WHERE id = $1 AND driver_id = $2', [entry.id, sel.driver.id]);
      load = lr.rows[0] || null;
      evidence = (await query(
        'SELECT id, stage, mime_type, extracted, uploaded_by, created_at, photo_purged_at FROM load_evidence WHERE load_id = $1 ORDER BY created_at',
        [entry.id]
      )).rows;
      prepullLinks = (await query(
        'SELECT * FROM prepulls WHERE load_id = $1 ORDER BY work_date, id',
        [entry.id]
      )).rows;
      const missing = prepullLinks.map(p => p.driver_id).filter(id => !nameById[id]);
      if (missing.length) {
        const all = await query('SELECT id, name FROM drivers');
        all.rows.forEach(d => { nameById[d.id] = d.name; });
      }
    } catch (e) {
      console.error('trace evidence failed (page renders without it):', e.message);
      load = null; evidence = []; prepullLinks = [];
    }
  }

  // Pane 3's full-load breakdown: the load's OWN money fields (not
  // the leg split), prepared here so the view only prints. Detention
  // mirrors loadTotal: a pending/rejected detention counts as 0 and
  // carries a note with the claimed amount.
  let breakdown = [];
  if (load) {
    const detBlocked = load.detention_status === 'pending' || load.detention_status === 'rejected';
    breakdown = [
      { label: 'Rate', amount: num(load.rate) },
      { label: 'Return fee', amount: num(load.return_fee) },
      { label: 'Prepull', amount: num(load.prepull) },
      { label: 'Reefer', amount: num(load.reefer) },
      { label: 'Detention', amount: detBlocked ? 0 : num(load.detention),
        note: detBlocked && num(load.detention) ? 'claimed ' + num(load.detention) + ' — ' + load.detention_status + ', not counted' : '' },
      { label: 'Overweight', amount: num(load.overweight) },
      { label: 'FSC', amount: num(load.fsc) },
      { label: 'Yard fee', amount: num(load.yard_fee) },
    ];
  }

  const base = '/settlement/trace?week=' + wsISO;
  res.render('settlement-trace', {
    wsISO, weISO,
    weekLabel: dayLabel(wsISO) + ' – ' + dayLabel(weISO) + ', ' + wsISO.slice(0, 4),
    prevWeek: toISODate(addDays(ws, -7)),
    nextWeek: toISODate(addDays(ws, 7)),
    rows, totals: data.totals,
    sel, selDriverId: sel ? sel.driver.id : null,
    entries, entry,
    load, evidence, prepullLinks, loadEntries, nameById,
    stageLabels: STAGE_LABELS,
    progressLabels: PROGRESS_LABELS,
    base,
    breakdown,
    loadFullTotal: load ? loadTotal(load) : 0,
  });
});

module.exports = router;
// Exported for the local test harness (test-trace.js).
module.exports._test = { parseWeek, chipsFor };
