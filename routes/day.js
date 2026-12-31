// Driver Day-Flow (Eric's redesign, approved 2026-12-28; v3 flow,
// 2026-12-29 — Eric's final spec after using v1/v2 himself).
//
// The page is grouped the way the work is grouped (Eric, 2026-12-29):
//   터미널 일 (terminal block) — the work cards' stages 1–3 plus the
//     extra boxes, all terminal work in one connected block:
//       1. 오더 등록    — the order registration: the dispatch photo
//                         filed at creation (POST /loads/ocr →
//                         POST /loads), or the office-registered
//                         container number. Done = photo on file or
//                         container registered.
//       2. 엠티 리턴    — yesterday's / the matched earlier load's
//                         empty return: ONE button (check only, no
//                         photo — 2026-12-24 rule), pressed on the
//                         earlier load. Active only after stage 1.
//       3. 로드아웃     — check + container-number confirm + typed
//                         weight/size (values saved via the existing
//                         POST /loads/:id/edit, which also re-judges
//                         the O/W fee; the confirm tap is the
//                         existing POST /loads/:id/load-out).
//                         Active only after stage 2 is done/passed.
//     + 엑스트라 엠티 리턴 추가 (own outstanding returns as one-button
//       rows + the cross-driver prepull form, unchanged)
//     + 엑스트라 로드 추가 (compact add → existing POST /loads;
//       job_type carries the yard-drive choice)
//   배송 · POD (delivery section) — every load waiting on its POD
//     (today's picked + earlier days' picked) with the POD upload
//     inline, and today's completed PODs as green rows. The POD
//     photo remains the only delivery gate.
//   데일리 정산 (daily settlement) — the day's money ITEMIZED, one
//     line per item, every number from the existing code paths:
//     card lines are loadTotal() (the numbers the old 총 완료 금액
//     bar summed), extra-return lines are the return-day pieces
//     (closing half + empty-return piece) of the existing
//     transaction split, prepull lines are the prepull rows
//     themselves, listed separately and counted only when approved
//     (settled rule — never folded into load money).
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
const { splitLoadTransactions, transactionTotal } = require('../lib/transactions');
const { TXN_SYNC_START } = require('../lib/transactions-sync');

const router = express.Router();

// Evidence counts per load (same aggregate the loads pages use):
// { loadId: { pod: n, empty_in: n, dispatch: n, items: [...] } }
async function evidenceSummary(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    `SELECT id, load_id, stage, created_at,
            (photo_data IS NOT NULL OR photo_path IS NOT NULL) AS has_photo,
            (photo_purged_at IS NOT NULL) AS purged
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

    // Earlier loads whose empty came back TODAY — their return-day
    // pieces are money items of this day (settlement lines below).
    // Includes returns pressed as a card's Step 2 and returns filed
    // from the extra box; both land on the same empty-in endpoint.
    const rt = await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND load_date < $2 AND returned_on = $2
       ORDER BY load_date ASC, id ASC`,
      [driverId, day]
    );
    const returnedToday = rt.rows;

    // Loads whose POD landed today — the green, completed rows of
    // the delivery section.
    const dt = await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND delivered_on = $2
         AND progress IN ('delivered', 'returned')
       ORDER BY load_date ASC, id ASC`,
      [driverId, day]
    );
    const deliveredToday = dt.rows;
    const doneEvidence = await evidenceSummary(deliveredToday.map((l) => l.id));

    // POD waiting list: earlier days' picked loads and today's,
    // oldest first — one delivery section for all of them.
    const podList = [...outstanding, ...loads]
      .filter((l) => l.progress === 'picked')
      .sort((a, b) => (new Date(a.load_date) - new Date(b.load_date)) || (a.id - b.id));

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

    // 데일리 정산 (itemized): card lines are loadTotal() above; the
    // extra-return lines are the return-day pieces (closing half +
    // empty-return piece) of the existing transaction split for each
    // earlier load returned today — the same components the sync
    // layer writes, computed here read-only for display. A load the
    // split cannot describe (delivered before the transaction era)
    // yields no pieces: its line is shown without an amount and
    // contributes 0 here; its money is settled in its own week.
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const returnLines = returnedToday.map((l) => {
      const txns = splitLoadTransactions(l, { eraStart: TXN_SYNC_START });
      const pieces = txns.filter((t) => t.type === 'closing' || t.type === 'empty_return');
      return {
        load: l,
        amount: r2(pieces.reduce((s, t) => s + transactionTotal(t), 0)),
        hasPieces: pieces.length > 0,
      };
    });
    const returnTotal = r2(returnLines.reduce((s, x) => s + (x.hasPieces ? x.amount : 0), 0));
    let approvedPrepull = 0;
    for (const p of pp.rows) if (p.status === 'approved') approvedPrepull += Number(p.amount) || 0;
    approvedPrepull = r2(approvedPrepull);
    const grandTotal = r2(dayTotal + returnTotal + approvedPrepull);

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
      podList, deliveredToday, doneEvidence,
      returnLines, returnTotal, approvedPrepull, grandTotal,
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
