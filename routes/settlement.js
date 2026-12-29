// Weekly settlement (Sun-Sat) + MPG.
// Per driver, per week:
//   revenue  = sum over the week's counted entries. A load counts on
//              the driver clock = delivery (Eric, 2026-11-28: pay
//              follows delivery, NOT ticket confirmation; confirmation
//              is a document control for the PierLink claim clock
//              only). From PAY_LEG_START the entry is split into two
//              legs like the PierLink claim: leg 1 in the delivery
//              week, leg 2 in the empty-return week.
//   fuel     = sum(cost) over fuel purchases in the week
//   insurance = $50 x counted leg rows (Eric, 2026-12-06: the Excel
//              method — every leg row on the pay statement carries
//              $50; a leg whose only money is a prepull credit
//              carries none)
//   net      = revenue - fuel - insurance
//   driver pay = net x pay_split%   (default 50%)
//   company net = net - driver pay
//   MPG = miles / gallons (flag < 6.0 as "MPG needs improvement")
// Friday close-out: close/reopen a week's settlement (snapshot stored in
// settlements table). Week summary: delivered revenue, driver pay, fuel,
// company net, receipts, pending entries awaiting review.
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, requireAdmin, scopedDriverId, isAdmin,
  weekStart, weekEnd, toISODate, addDays, num, INSURANCE_PER_DAY, INSURANCE_PER_LEG, LOAD_MONEY_SQL, loadTotal,
} = require('../lib/helpers');
const { computeWeekend } = require('../lib/weekend');
const { effectiveSplitPct } = require('../lib/tenure');
const { matchLane } = require('../lib/rates');

const router = express.Router();

// Pay legs (Eric, 2026-11-28): from the week of Sunday 2026-11-29,
// driver pay splits into two legs, exactly like the PierLink claim —
// leg 1 counts in the delivery week, leg 2 in the empty-return
// week, so returning the empty is what releases the second half.
// Leg 2 is paid to whoever ACTUALLY returned the empty (Dec 14
// ruling; resolveReturner below) — not automatically to the load's
// driver.
// Loads delivered before the start date keep the old rule (counted
// in full in their delivery week), so a load already settled whole
// is never paid twice when its return lands after the switch.
const PAY_LEG_START = '2026-11-29';

const r2 = (n) => Math.round(n * 100) / 100;
const halfOf = (v) => r2(num(v) / 2);
// Same allocation as the claim legs (claimHelpers.lineLegs):
// Rate / Reefer / Overweight / FSC split in half (leg 2 takes the
// remainder, cent-exact); Return fee and Prepull ride leg 2;
// Detention rides leg 1. The yard fee is not part of the claim; it
// rides leg 1 so leg 1 + leg 2 always equals the whole load.
function splitLoadLegs(l) {
  const leg1 = {
    rate: halfOf(l.rate), return_fee: 0, prepull: 0,
    reefer: halfOf(l.reefer), detention: num(l.detention),
    overweight: halfOf(l.overweight), fsc: halfOf(l.fsc),
    yard_fee: num(l.yard_fee),
  };
  const leg2 = {
    rate: r2(num(l.rate) - leg1.rate), return_fee: num(l.return_fee),
    prepull: num(l.prepull), reefer: r2(num(l.reefer) - leg1.reefer),
    detention: 0, overweight: r2(num(l.overweight) - leg1.overweight),
    fsc: r2(num(l.fsc) - leg1.fsc), yard_fee: 0,
  };
  return { leg1, leg2 };
}
// Compact city label from a delivery address — the same display
// rule as the PierLink claim list.
function shortCity(desc) {
  const s = String(desc || '');
  const remarkAt = s.indexOf(' O/W:');
  const main = remarkAt >= 0 ? s.slice(0, remarkAt) : s;
  const remark = remarkAt >= 0 ? s.slice(remarkAt) : '';
  const m = main.match(/,\s*([A-Za-z][A-Za-z .'-]*?)\s*,\s*[A-Z]{2}\s+\d{5}/);
  if (m) return m[1].trim() + remark;
  const m2 = main.match(/,\s*([A-Za-z][A-Za-z .'-]*?)\s*,\s*[A-Z]{2}\s*$/);
  if (m2) return m2[1].trim() + remark;
  return s;
}
function loadDisp(l) {
  return (l.container_no ? l.container_no + ' · ' : '') + shortCity(l.delivery);
}

// Who actually returned a load's empty, when it was not the load's
// own driver (Dec 14 ruling: the return-day half belongs to whoever
// returns the empty). Mirrors the transaction sync's resolution
// (lib/transactions-sync pieceDriver / evidenceActor): an approved
// prepulls row for the container is the explicit record and wins;
// otherwise the driver who filed the empty-in evidence; otherwise
// the load's own driver. Any failure falls back to the load's
// driver — settlement must never go down over attribution.
async function resolveReturner(load) {
  try {
    if (load.container_no) {
      const r = await query(
        `SELECT driver_id FROM prepulls
          WHERE UPPER(container_no) = $1 AND kind = 'empty_return' AND status = 'approved' AND driver_id <> $2
          ORDER BY work_date DESC, id DESC LIMIT 1`,
        [String(load.container_no).toUpperCase(), load.driver_id]
      );
      if (r.rows.length) return r.rows[0].driver_id;
    }
    const stage = (load.job_type || 'standard') === 'in_out_empty' ? 'empty_out' : 'empty_in';
    const r = await query(
      `SELECT u.driver_id FROM load_evidence e JOIN users u ON u.username = e.uploaded_by
        WHERE e.load_id = $1 AND e.stage = $2 AND u.driver_id IS NOT NULL
        ORDER BY e.created_at, e.id LIMIT 1`,
      [load.id, stage]
    );
    if (r.rows.length) return r.rows[0].driver_id;
    // The return is normally a CLICK, which writes no evidence row
    // — its record is the load_changes entry ("returned — empty-in
    // confirmed by click", changed_by = the clicker's username).
    const c = await query(
      `SELECT u.driver_id FROM load_changes ch JOIN users u ON u.username = ch.changed_by
        WHERE ch.load_id = $1 AND ch.field = 'progress'
          AND ch.new_value LIKE 'returned %confirmed by click%' AND u.driver_id IS NOT NULL
        ORDER BY ch.created_at, ch.id LIMIT 1`,
      [load.id]
    );
    if (c.rows.length) return c.rows[0].driver_id;
  } catch (e) {
    console.error('resolveReturner failed (load ' + load.id + '), using load driver:', e.message);
  }
  return load.driver_id;
}

async function computeWeek(weekStartISO, driverFilter) {
  const ws = new Date(weekStartISO + 'T00:00:00');
  const we = weekEnd(ws);
  const wsISO = toISODate(ws);
  const weISO = toISODate(we);

  const driversRes = driverFilter
    ? await query('SELECT * FROM drivers WHERE id = $1', [driverFilter])
    : await query("SELECT * FROM drivers WHERE active = TRUE ORDER BY name");
  const drivers = driversRes.rows;

  // Returner attribution is resolved once per load per computeWeek
  // call (a load can be a candidate in two drivers' passes).
  const returnerCache = new Map();
  const returnerOf = async (l) => {
    if (!returnerCache.has(l.id)) returnerCache.set(l.id, await resolveReturner(l));
    return returnerCache.get(l.id);
  };

  const rows = [];
  for (const d of drivers) {
    // Counted entries for the week (statement detail + revenue).
    // A load delivered before PAY_LEG_START contributes one full
    // entry in its delivery week. A load delivered on/after it
    // contributes a leg-1 entry in its delivery week and a leg-2
    // entry in its return week. Miles ride the delivery week; a
    // date with any entry counts as a day worked.
    const candRows = (await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND progress IN ('delivered', 'returned')
         AND ((COALESCE(delivered_on, load_date) >= $2 AND COALESCE(delivered_on, load_date) <= $3)
           OR (returned_on >= $2 AND returned_on <= $3))
       ORDER BY COALESCE(delivered_on, load_date), id`,
      [d.id, wsISO, weISO]
    )).rows;
    const entries = [];
    const workedDates = new Set();
    let miles = 0;
    for (const l of candRows) {
      const delISO = toISODate(new Date(l.delivered_on || l.load_date));
      const retISO = l.returned_on ? toISODate(new Date(l.returned_on)) : null;
      const inWeek = (x) => x && x >= wsISO && x <= weISO;
      const base = { ...l, disp: loadDisp(l) };
      if (delISO < PAY_LEG_START) {
        if (inWeek(delISO)) {
          entries.push({ ...base, leg: 0, entry_date: delISO, load_date: delISO });
          miles += num(l.miles); workedDates.add(delISO);
        }
      } else {
        const legs = splitLoadLegs(l);
        if (inWeek(delISO)) {
          entries.push({ ...base, ...legs.leg1, leg: 1, entry_date: delISO, load_date: delISO });
          miles += num(l.miles); workedDates.add(delISO);
        }
        // Leg 2 belongs to whoever actually returned the empty
        // (Dec 14 ruling) — it lands on THIS driver's statement
        // only when he is the returner; when someone else returned
        // it, the entry is built in that driver's pass below.
        if (retISO && inWeek(retISO) && (await returnerOf(l)) === d.id) {
          entries.push({ ...base, ...legs.leg2, leg: 2, entry_date: retISO, load_date: retISO });
          workedDates.add(retISO);
        }
      }
    }
    // Closing halves this driver earned by returning ANOTHER
    // driver's empty in this week (the mirror of the rule above).
    const crossRows = (await query(
      `SELECT * FROM loads WHERE driver_id <> $1 AND progress IN ('delivered', 'returned')
         AND returned_on >= $2 AND returned_on <= $3
         AND COALESCE(delivered_on, load_date) >= $4
       ORDER BY returned_on, id`,
      [d.id, wsISO, weISO, PAY_LEG_START]
    )).rows;
    for (const l of crossRows) {
      if ((await returnerOf(l)) !== d.id) continue;
      const retISO = toISODate(new Date(l.returned_on));
      const legs = splitLoadLegs(l);
      entries.push({ ...l, disp: loadDisp(l), ...legs.leg2, leg: 2, entry_date: retISO, load_date: retISO });
      workedDates.add(retISO);
    }
    entries.sort((a, b) => (a.entry_date < b.entry_date ? -1 : a.entry_date > b.entry_date ? 1 : a.id - b.id));
    const loadRows = { rows: entries };
    const fuel = await query(
      `SELECT COALESCE(SUM(cost),0) AS fuel_cost, COALESCE(SUM(gallons),0) AS gallons
       FROM fuel WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date <= $3`,
      [d.id, wsISO, weISO]
    );
    let revenue = Math.round(entries.reduce((s, e) => s + loadTotal(e), 0) * 100) / 100;
    // Approved prepull work (Eric, 2026-11-14): doing another driver's
    // leg pays +$60 (empty return) / +$75 (load out) into THIS driver's
    // week income — everything splits from total income. The matching
    // deduction sits on the owner's load, so the week stays balanced.
    const ppRes = await query(
      `SELECT COALESCE(SUM(amount),0) AS total FROM prepulls
        WHERE driver_id = $1 AND status = 'approved' AND work_date >= $2 AND work_date <= $3`,
      [d.id, wsISO, weISO]
    );
    const prepullCredit = parseFloat(ppRes.rows[0].total);
    revenue += prepullCredit;
    // Downtime / other pay (Eric, 2026-11-21): paid in full on top of
    // the split pay — a breakdown is not the driver's fault, so it is
    // never split and never reduced by fuel or insurance.
    let downtimeRows = [];
    try {
      const dtRes = await query(
        `SELECT * FROM downtime_pay WHERE driver_id = $1 AND pay_date >= $2 AND pay_date <= $3 ORDER BY pay_date, id`,
        [d.id, wsISO, weISO]
      );
      downtimeRows = dtRes.rows.map(r => ({ ...r, amount: parseFloat(r.amount) }));
    } catch (e) {
      console.error('downtime_pay query failed (treated as 0):', e.message);
    }
    const downtimeTotal = Math.round(downtimeRows.reduce((sum, r) => sum + r.amount, 0) * 100) / 100;
    const daysWorked = workedDates.size;
    // Insurance (Eric, 2026-12-06 — unified to the Excel method):
    // $50 for every counted leg row on the pay statement. A leg
    // whose only money is a prepull credit is NOT counted: in the
    // Excel sheets pure prepull work never occupies its own row
    // (it rides as a P/P component of another row, and prepulls-
    // table credits never create rows at all). No cap — the Excel
    // sheets sum the per-row $50 with no ceiling.
    const legRows = entries.reduce((n, e) => n + (loadTotal(e) - num(e.prepull) > 0 ? 1 : 0), 0);
    const fuelCost = parseFloat(fuel.rows[0].fuel_cost);
    const gallons = parseFloat(fuel.rows[0].gallons);
    const insurance = legRows * INSURANCE_PER_LEG;
    const net = revenue - fuelCost - insurance;
    // Tenure ladder split (45/50/55 by hire date; exempt drivers and
    // drivers without a hire date use their flat pay_split).
    const splitPct = effectiveSplitPct(d, wsISO);
    const split = splitPct / 100;
    let driverPay = Math.round(net * split * 100) / 100;
    const mpg = gallons > 0 ? Math.round((miles / gallons) * 100) / 100 : null;
    // Fuel standard comparison (Eric's awareness chart): standard gallons
    // per lane vs actual gallons bought, priced at the week's average
    // $/gal. Shown on the statement so the driver sees his own numbers.
    let stdGallons = 0, stdMatched = 0;
    const stdRows = entries.filter(e => e.leg !== 2);
    for (const l of stdRows) {
      const lane = matchLane(l.delivery);
      if (lane && lane.gallons) { stdGallons += lane.gallons; stdMatched += 1; }
    }
    const stdComplete = stdRows.length > 0 && stdMatched === stdRows.length;
    let fuelStd = null;
    if (stdComplete && stdGallons > 0 && gallons > 0) {
      const excessGal = Math.round((gallons - stdGallons) * 100) / 100;
      const avgPrice = fuelCost / gallons;
      const excessCost = Math.round(excessGal * avgPrice * 100) / 100;
      fuelStd = {
        stdGallons, excessGal, excessCost,
        driverShare: Math.round(excessCost * split * 100) / 100,
      };
    }
    // Two-week rolling MPG (fill-timing noise makes single weeks jump).
    const prevWsISO = toISODate(addDays(ws, -7));
    const prevFuel = await query(
      `SELECT COALESCE(SUM(gallons),0) AS gallons FROM fuel
       WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date < $3`,
      [d.id, prevWsISO, wsISO]
    );
    const prevLoads = await query(
      `SELECT COALESCE(SUM(miles),0) AS miles FROM loads WHERE driver_id = $1
         AND progress IN ('delivered', 'returned') AND COALESCE(delivered_on, load_date) >= $2 AND COALESCE(delivered_on, load_date) < $3`,
      [d.id, prevWsISO, wsISO]
    );
    const twoGal = gallons + parseFloat(prevFuel.rows[0].gallons);
    const twoMiles = miles + parseFloat(prevLoads.rows[0].miles);
    const mpg2w = twoGal > 0 ? Math.round((twoMiles / twoGal) * 100) / 100 : null;
    const saved = await query(
      'SELECT * FROM settlements WHERE week_start = $1 AND driver_id = $2',
      [wsISO, d.id]
    );
    // Weekend (Sat/Sun) 70% rule: per-day nets, auto condition from work
    // records (delivered load on every Mon-Fri of this week and next).
    const fuelByDay = await query(
      `SELECT fuel_date::text AS d, COALESCE(SUM(cost),0) AS c FROM fuel
       WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date <= $3 GROUP BY fuel_date`,
      [d.id, wsISO, weISO]
    );
    const fuelMap = {};
    fuelByDay.rows.forEach(r => { fuelMap[r.d] = parseFloat(r.c); });
    const revMap = {};
    loadRows.rows.forEach(l => {
      const k = l.entry_date || toISODate(new Date(l.delivered_on || l.load_date));
      revMap[k] = (revMap[k] || 0) + loadTotal(l);
    });
    const weekDates = [];
    for (let i = 0; i < 7; i++) weekDates.push(toISODate(addDays(ws, i)));
    const dayList = weekDates.map(date => ({
      date, revenue: revMap[date] || 0, fuel: fuelMap[date] || 0, hasLoad: date in revMap,
    }));
    const nextWsISO = toISODate(addDays(ws, 7));
    const nextWeISO = toISODate(addDays(ws, 13));
    const nextLoads = await query(
      `SELECT DISTINCT d FROM (
         SELECT COALESCE(delivered_on, load_date)::text AS d FROM loads WHERE driver_id = $1
           AND progress IN ('delivered', 'returned') AND COALESCE(delivered_on, load_date) >= $2 AND COALESCE(delivered_on, load_date) <= $3
         UNION
         SELECT returned_on::text AS d FROM loads WHERE driver_id = $1
           AND returned_on >= $2 AND returned_on <= $3
       ) s`,
      [d.id, nextWsISO, nextWeISO]
    );
    const weekend = computeWeekend({
      days: dayList, weekDates,
      nextWeekLoadDates: nextLoads.rows.map(r => r.d), split,
    });
    const savedRow = saved.rows[0] || null;
    const weekendApplied = !!(savedRow && savedRow.weekend_applied && weekend.conditionMet && weekend.hasWeekend);
    if (weekendApplied) driverPay = weekend.adjustedPay;
    if (downtimeTotal) driverPay = Math.round((driverPay + downtimeTotal) * 100) / 100;
    const companyNet = Math.round((net - driverPay) * 100) / 100;
    rows.push({
      driver: d, revenue, prepullCredit, fuelCost, insurance, net, driverPay, companyNet,
      miles, gallons, mpg, mpg2w, daysWorked, legRows,
      splitPct, fuelStd, downtime: downtimeTotal, downtimeRows,
      loads: loadRows.rows,
      mpgFlag: mpg !== null && mpg < 6.0,
      saved: savedRow,
      weekend, weekendApplied,
    });
  }

  const totals = rows.reduce((acc, r) => ({
    revenue: acc.revenue + r.revenue,
    fuelCost: acc.fuelCost + r.fuelCost,
    insurance: acc.insurance + r.insurance,
    net: acc.net + r.net,
    driverPay: acc.driverPay + r.driverPay,
    companyNet: acc.companyNet + r.companyNet,
    downtime: acc.downtime + (r.downtime || 0),
  }), { revenue: 0, fuelCost: 0, insurance: 0, net: 0, driverPay: 0, companyNet: 0, downtime: 0 });

  const receipts = await query(
    'SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS n FROM receipts WHERE receipt_date >= $1 AND receipt_date <= $2',
    [wsISO, weISO]
  );
  const pending = await query(
    `SELECT COUNT(*) AS n FROM loads WHERE progress NOT IN ('delivered', 'returned') AND load_date >= $1 AND load_date <= $2
     ${driverFilter ? 'AND driver_id = $3' : ''}`,
    driverFilter ? [wsISO, weISO, driverFilter] : [wsISO, weISO]
  );
  const pendingDet = await query(
    `SELECT COUNT(*) AS n FROM loads WHERE detention_status = 'pending' AND load_date >= $1 AND load_date <= $2
     ${driverFilter ? 'AND driver_id = $3' : ''}`,
    driverFilter ? [wsISO, weISO, driverFilter] : [wsISO, weISO]
  );

  return {
    weekStart: ws, weekEnd: we, weekStartISO: wsISO, weekEndISO: weISO,
    rows, totals,
    receiptsTotal: parseFloat(receipts.rows[0].total),
    receiptsCount: parseInt(receipts.rows[0].n, 10),
    pendingCount: parseInt(pending.rows[0].n, 10),
    pendingDetentionCount: parseInt(pendingDet.rows[0].n, 10),
  };
}

router.get('/', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  let wsISO = req.query.week;
  if (!wsISO) wsISO = toISODate(weekStart(new Date()));
  const data = await computeWeek(wsISO, scope || null);
  // Driver confirmations for this week (2026-11-28) — guarded like
  // the downtime read in computeWeek: a missing table must never
  // take the settlement page down.
  let confirms = {};
  try {
    const cf = await query(
      'SELECT driver_id, confirmed_at, note, note_at FROM settlement_confirms WHERE week_start = $1',
      [data.weekStartISO]
    );
    cf.rows.forEach(function (r) { confirms[r.driver_id] = r; });
  } catch (e) { confirms = {}; }
  const prevWeek = toISODate(addDays(data.weekStart, -7));
  const nextWeek = toISODate(addDays(data.weekStart, 7));
  // Per-day grid for the top of the Pay page (overhaul, Eric,
  // Dec 29, 2026) — DISPLAY ONLY, from the same counted entries
  // computeWeek just produced: earned = counted leg entries by
  // entry_date + approved prepulls by work_date; fuel = the fuel
  // table by fuel_date. Week totals tie to the row's revenue and
  // fuelCost by construction.
  const dayGrid = [];
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (const r of data.rows) {
    const days = [];
    for (let i = 0; i < 7; i++) {
      const dISO = toISODate(addDays(data.weekStart, i));
      days.push({ iso: dISO, dow: DOW[i], label: dISO.slice(5), earned: 0, fuel: 0 });
    }
    const byISO = {};
    days.forEach((d) => { byISO[d.iso] = d; });
    for (const e of (r.loads || [])) {
      if (byISO[e.entry_date]) byISO[e.entry_date].earned += loadTotal(e);
    }
    const ppd = await query(
      "SELECT work_date, COALESCE(SUM(amount),0) AS s FROM prepulls WHERE driver_id = $1 AND status = 'approved' AND work_date >= $2 AND work_date <= $3 GROUP BY work_date",
      [r.driver.id, data.weekStartISO, data.weekEndISO]
    );
    for (const p of ppd.rows) {
      const k = toISODate(new Date(p.work_date));
      if (byISO[k]) byISO[k].earned += parseFloat(p.s);
    }
    const fd = await query(
      'SELECT fuel_date, COALESCE(SUM(cost),0) AS s FROM fuel WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date <= $3 GROUP BY fuel_date',
      [r.driver.id, data.weekStartISO, data.weekEndISO]
    );
    for (const f of fd.rows) {
      const k = toISODate(new Date(f.fuel_date));
      if (byISO[k]) byISO[k].fuel += parseFloat(f.s);
    }
    let earnedTotal = 0, fuelTotal = 0;
    for (const d of days) {
      d.earned = Math.round(d.earned * 100) / 100;
      d.fuel = Math.round(d.fuel * 100) / 100;
      earnedTotal += d.earned; fuelTotal += d.fuel;
    }
    dayGrid.push({ driver: r.driver, days, earnedTotal: Math.round(earnedTotal * 100) / 100, fuelTotal: Math.round(fuelTotal * 100) / 100 });
  }
  res.render('settlement', {
    ...data, prevWeek, nextWeek, dayGrid,
    isAdmin: isAdmin(req), scopedDriverId: scope, confirms,
  });
});

// Friday close-out: close a week's settlement for one driver (or all).
router.post('/close', requireLogin, requireAdmin, async (req, res) => {
  const { week, driver_id } = req.body;
  const data = await computeWeek(week, driver_id ? parseInt(driver_id, 10) : null);
  for (const r of data.rows) {
    await query(
      `INSERT INTO settlements (week_start, driver_id, revenue, fuel_cost, insurance, net,
         driver_pay, company_net, miles, gallons, mpg, status, closed_at, weekend_applied, weekend_net, split_applied)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'closed', NOW(), $12, $13, $14)
       ON CONFLICT (week_start, driver_id) DO UPDATE SET
         revenue=EXCLUDED.revenue, fuel_cost=EXCLUDED.fuel_cost, insurance=EXCLUDED.insurance,
         net=EXCLUDED.net, driver_pay=EXCLUDED.driver_pay, company_net=EXCLUDED.company_net,
         miles=EXCLUDED.miles, gallons=EXCLUDED.gallons, mpg=EXCLUDED.mpg,
         status='closed', closed_at=NOW(),
         weekend_applied=EXCLUDED.weekend_applied, weekend_net=EXCLUDED.weekend_net,
         split_applied=EXCLUDED.split_applied`,
      [data.weekStartISO, r.driver.id, r.revenue, r.fuelCost, r.insurance, r.net,
       r.driverPay, r.companyNet, r.miles, r.gallons, r.mpg,
       !!r.weekendApplied, r.weekend ? r.weekend.weekendNet : 0, r.splitPct]
    );
  }
  res.redirect('/settlement?week=' + week);
});

router.post('/reopen', requireLogin, requireAdmin, async (req, res) => {
  const { week, driver_id } = req.body;
  if (driver_id) {
    await query("UPDATE settlements SET status='open', closed_at=NULL WHERE week_start=$1 AND driver_id=$2", [week, driver_id]);
  } else {
    await query("UPDATE settlements SET status='open', closed_at=NULL WHERE week_start=$1", [week]);
  }
  res.redirect('/settlement?week=' + week);
});

// Weekend 70% rule: owner confirms (or cancels) application for one
// driver-week after reviewing. The flag lives on the settlements row.
router.post('/weekend-confirm', requireLogin, requireAdmin, async (req, res) => {
  const { week, driver_id } = req.body;
  const data = await computeWeek(week, driver_id ? parseInt(driver_id, 10) : null);
  for (const r of data.rows) {
    await query(
      `INSERT INTO settlements (week_start, driver_id, revenue, fuel_cost, insurance, net,
         driver_pay, company_net, miles, gallons, mpg, status, weekend_applied, weekend_net)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'open', TRUE, $12)
       ON CONFLICT (week_start, driver_id) DO UPDATE SET
         weekend_applied = TRUE, weekend_net = EXCLUDED.weekend_net`,
      [data.weekStartISO, r.driver.id, r.revenue, r.fuelCost, r.insurance, r.net,
       r.driverPay, r.companyNet, r.miles, r.gallons, r.mpg,
       r.weekend ? r.weekend.weekendNet : 0]
    );
  }
  res.redirect('/settlement?week=' + week);
});

router.post('/weekend-unconfirm', requireLogin, requireAdmin, async (req, res) => {
  const { week, driver_id } = req.body;
  await query(
    'UPDATE settlements SET weekend_applied = FALSE WHERE week_start = $1 AND driver_id = $2',
    [week, parseInt(driver_id, 10)]
  );
  res.redirect('/settlement?week=' + week);
});

// Driver settlement confirmation (2026-11-28): the driver reviews
// his own week in the portal and confirms it here — this replaces
// the old send-the-invoice-and-ask flow. A question note clears the
// confirmation until the driver confirms again. Driver-scoped only:
// an admin cannot confirm on a driver's behalf.
router.post('/confirm', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  if (!scope) return res.redirect('/settlement');
  const d = new Date((req.body.week || '') + 'T00:00:00');
  const wsISO = isNaN(d) ? toISODate(weekStart(new Date())) : toISODate(weekStart(d));
  try {
    await query(
      `INSERT INTO settlement_confirms (driver_id, week_start, confirmed_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (driver_id, week_start) DO UPDATE SET confirmed_at = NOW()`,
      [scope, wsISO]
    );
  } catch (e) { /* table missing — never block the driver */ }
  res.redirect('/settlement?week=' + wsISO);
});

router.post('/question', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  if (!scope) return res.redirect('/settlement');
  const d = new Date((req.body.week || '') + 'T00:00:00');
  const wsISO = isNaN(d) ? toISODate(weekStart(new Date())) : toISODate(weekStart(d));
  const note = (req.body.note || '').trim();
  if (note) {
    try {
      await query(
        `INSERT INTO settlement_confirms (driver_id, week_start, note, note_at, confirmed_at)
         VALUES ($1, $2, $3, NOW(), NULL)
         ON CONFLICT (driver_id, week_start) DO UPDATE SET
           note = EXCLUDED.note, note_at = NOW(), confirmed_at = NULL`,
        [scope, wsISO, note]
      );
    } catch (e) { /* table missing — never block the driver */ }
  }
  res.redirect('/settlement?week=' + wsISO);
});

// Printable weekly statement (one driver) — the driver saves/prints it
// as a PDF from the browser. A driver sees only his own; the admin can
// print any driver's.
router.get('/statement', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const driverId = scope || parseInt(req.query.driver_id, 10);
  if (!driverId) return res.redirect('/settlement');
  let wsISO = toISODate(weekStart(new Date()));
  if (req.query.week) {
    const d = new Date(req.query.week + 'T00:00:00');
    if (!isNaN(d)) wsISO = toISODate(weekStart(d));
  }
  const data = await computeWeek(wsISO, driverId);
  if (!data.rows.length) return res.redirect('/settlement');
  // Statement extras (driver-statement audit, 2026-11-28): the same
  // week's not-yet-delivered loads for this driver (registered but
  // not delivered — the printout lists them as "not counted yet" so the
  // driver can see nothing is missing) and the week's fuel purchases
  // itemized (the exact rows summed into the Fuel line, so the
  // driver can verify the deduction). Display only — computeWeek
  // math is untouched. A failure here must never break the
  // statement itself, so both queries degrade to empty lists (the
  // downtime_pay try/catch precedent in computeWeek above).
  let pendingLoads = [], fuelEntries = [];
  try {
    // "Not yet counted" lists only loads picked BEFORE this week that are
    // still out (Eric's week cut, 2026-11-28): a load picked this week for a
    // later delivery belongs to its delivery week's statement, never this
    // one. Once delivered it is counted there; while still out it surfaces
    // here as a carried-in pending load.
    pendingLoads = (await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND progress NOT IN ('delivered', 'returned')
         AND load_date < $2 ORDER BY load_date, id`,
      [driverId, data.weekStartISO]
    )).rows;
    fuelEntries = (await query(
      `SELECT * FROM fuel WHERE driver_id = $1 AND fuel_date >= $2 AND fuel_date <= $3
       ORDER BY fuel_date, id`,
      [driverId, data.weekStartISO, data.weekEndISO]
    )).rows;
  } catch (e) {
    console.error('statement extras failed (statement renders without them):', e.message);
  }
  // Return legs not yet counted (pay-leg era): loads delivered up
  // to this week's end whose leg 2 has not landed by the week's
  // end — the statement lists the amount so the driver sees what
  // the return will release. Display only, degrades to empty.
  let leg2Pending = [];
  try {
    const lpRows = (await query(
      `SELECT * FROM loads WHERE driver_id = $1 AND progress IN ('delivered', 'returned')
         AND COALESCE(delivered_on, load_date) >= $2 AND COALESCE(delivered_on, load_date) <= $3
         AND (returned_on IS NULL OR returned_on > $3)
       ORDER BY COALESCE(delivered_on, load_date), id`,
      [driverId, PAY_LEG_START, data.weekEndISO]
    )).rows;
    leg2Pending = lpRows.map(l => {
      const legs = splitLoadLegs(l);
      return {
        container_no: l.container_no, delivery: l.delivery, disp: loadDisp(l),
        deliveredISO: toISODate(new Date(l.delivered_on || l.load_date)),
        amount: loadTotal({ ...l, ...legs.leg2 }),
      };
    });
  } catch (e) {
    console.error('statement leg-2 pending failed (statement renders without it):', e.message);
  }
  // The transition notice prints only on the last pre-leg week's
  // statements (the week right before PAY_LEG_START).
  const showLegNotice = data.weekStartISO < PAY_LEG_START
    && toISODate(addDays(new Date(data.weekStartISO + 'T00:00:00'), 7)) === PAY_LEG_START;
  // Pay day (Eric's statement format): the Friday of the following
  // week — settlements are paid 1 week in arrears.
  const payDayISO = toISODate(addDays(new Date(data.weekEndISO + 'T00:00:00'), 6));
  res.render('statement-print', {
    r: data.rows[0], weekStartISO: data.weekStartISO, weekEndISO: data.weekEndISO,
    generatedOn: toISODate(new Date()), payDayISO,
    pendingLoads, fuelEntries, leg2Pending, payLegStart: PAY_LEG_START, showLegNotice,
  });
});

// Printable monthly summary (one driver): the Sun–Sat settlement weeks
// that overlap the month, totaled. The weekly statements remain the pay
// documents; this is the driver's monthly record.
router.get('/monthly', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const driverId = scope || parseInt(req.query.driver_id, 10);
  if (!driverId) return res.redirect('/settlement');
  const mParam = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : toISODate(new Date()).slice(0, 7);
  const first = new Date(mParam + '-01T00:00:00');
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const weeks = [];
  let ws = weekStart(first);
  while (ws <= lastDay) {
    const data = await computeWeek(toISODate(ws), driverId);
    if (data.rows.length) weeks.push({ weekStartISO: data.weekStartISO, weekEndISO: data.weekEndISO, r: data.rows[0] });
    ws = addDays(ws, 7);
  }
  const drv = await query('SELECT * FROM drivers WHERE id = $1', [driverId]);
  if (!drv.rows.length) return res.redirect('/settlement');
  const totals = weeks.reduce((a, w) => ({
    revenue: a.revenue + w.r.revenue, fuelCost: a.fuelCost + w.r.fuelCost,
    insurance: a.insurance + w.r.insurance, net: a.net + w.r.net,
    driverPay: a.driverPay + w.r.driverPay, miles: a.miles + w.r.miles,
    gallons: a.gallons + w.r.gallons, daysWorked: a.daysWorked + w.r.daysWorked,
    loads: a.loads + w.r.loads.length,
  }), { revenue: 0, fuelCost: 0, insurance: 0, net: 0, driverPay: 0, miles: 0, gallons: 0, daysWorked: 0, loads: 0 });
  res.render('monthly-print', {
    driver: drv.rows[0], monthLabel: first.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
    weeks, totals, generatedOn: toISODate(new Date()),
  });
});

// Period settlements (Eric, 2026-12-24): monthly / quarterly /
// yearly totals rolled up from CLOSED week snapshots — the rows the
// Friday close-out writes into the settlements table. Open weeks
// never appear here: a period total is only ever the sum of 결재됨
// (closed) weeks, so the numbers can be trusted the way the weekly
// close is trusted. A week belongs to the period its Sunday
// (week_start) falls in. Admin only — the owner's review surface.
// Guarded like every new-table read: a failure renders no page
// rather than taking settlement down.
router.get('/periods', requireLogin, requireAdmin, async (req, res) => {
  try {
    const grain = ['month', 'quarter', 'year'].includes(req.query.grain) ? req.query.grain : 'month';
    const rows = (await query(
      `SELECT week_start, driver_id, revenue, fuel_cost, insurance, net, driver_pay, company_net
         FROM settlements WHERE status = 'closed' ORDER BY week_start`
    )).rows;
    const drivers = (await query('SELECT id, name FROM drivers ORDER BY name')).rows;
    const nameOf = {};
    drivers.forEach(dv => { nameOf[dv.id] = dv.name; });
    const periodOf = (wsISO) => {
      const y = parseInt(wsISO.slice(0, 4), 10);
      const m = parseInt(wsISO.slice(5, 7), 10);
      if (grain === 'year') return { key: String(y), label: String(y) };
      if (grain === 'quarter') return { key: `${y}-Q${Math.floor((m - 1) / 3) + 1}`, label: `${y} Q${Math.floor((m - 1) / 3) + 1}` };
      return { key: wsISO.slice(0, 7), label: wsISO.slice(0, 7) };
    };
    const zero = () => ({ revenue: 0, fuelCost: 0, insurance: 0, net: 0, driverPay: 0, companyNet: 0 });
    const periodsMap = new Map();
    for (const r of rows) {
      const wsISO = toISODate(new Date(r.week_start));
      const p = periodOf(wsISO);
      if (!periodsMap.has(p.key)) {
        periodsMap.set(p.key, { key: p.key, label: p.label, weeks: new Set(), perDriver: new Map(), totals: zero() });
      }
      const agg = periodsMap.get(p.key);
      agg.weeks.add(wsISO);
      if (!agg.perDriver.has(r.driver_id)) agg.perDriver.set(r.driver_id, zero());
      const t = agg.perDriver.get(r.driver_id);
      for (const [src, dst] of [['revenue', 'revenue'], ['fuel_cost', 'fuelCost'], ['insurance', 'insurance'], ['net', 'net'], ['driver_pay', 'driverPay'], ['company_net', 'companyNet']]) {
        const v = Math.round(parseFloat(r[src]) * 100) / 100;
        t[dst] = Math.round((t[dst] + v) * 100) / 100;
        agg.totals[dst] = Math.round((agg.totals[dst] + v) * 100) / 100;
      }
    }
    const periods = [...periodsMap.values()]
      .sort((a, b) => (a.key < b.key ? 1 : -1))
      .map(p => ({
        ...p,
        weekCount: p.weeks.size,
        driverRows: [...p.perDriver.entries()]
          .map(([driverId, sums]) => ({ driverId, name: nameOf[driverId] || ('Driver ' + driverId), ...sums }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }));
    res.render('settlement-periods', { grain, periods, isAdmin: true });
  } catch (e) {
    console.error('settlement periods failed:', e.message);
    res.redirect('/settlement');
  }
});

// Downtime / other pay entry (admin only). computeWeek picks entries
// up automatically, so the week's settlement and statements show them.
router.post('/downtime', requireLogin, requireAdmin, async (req, res) => {
  const driverId = parseInt(req.body.driver_id, 10);
  const payDate = String(req.body.pay_date || '').slice(0, 10);
  const amount = num(req.body.amount);
  const reason = String(req.body.reason || '').trim() || null;
  if (!driverId || !/^\d{4}-\d{2}-\d{2}$/.test(payDate) || !amount) return res.redirect('/settlement');
  await query('INSERT INTO downtime_pay (driver_id, pay_date, amount, reason) VALUES ($1,$2,$3,$4)',
    [driverId, payDate, amount, reason]);
  res.redirect('/settlement?week=' + toISODate(weekStart(new Date(payDate + 'T00:00:00'))));
});

router.post('/downtime/:id/delete', requireLogin, requireAdmin, async (req, res) => {
  const row = (await query('SELECT pay_date FROM downtime_pay WHERE id = $1', [req.params.id])).rows[0];
  await query('DELETE FROM downtime_pay WHERE id = $1', [req.params.id]);
  const back = row ? '/settlement?week=' + toISODate(weekStart(new Date(row.pay_date))) : '/settlement';
  res.redirect(back);
});

// MPG history (per driver, per week).
router.get('/mpg', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const driversRes = scope
    ? await query('SELECT * FROM drivers WHERE id = $1', [scope])
    : await query("SELECT * FROM drivers WHERE active = TRUE ORDER BY name");
  const weeks = [];
  const now = weekStart(new Date());
  for (let i = 0; i < 8; i++) {
    const ws = addDays(now, -7 * i);
    weeks.push(toISODate(ws));
  }
  const table = [];
  for (const wsISO of weeks) {
    const data = await computeWeek(wsISO, scope || null);
    table.push({ weekStartISO: wsISO, rows: data.rows });
  }
  res.render('mpg', { drivers: driversRes.rows, table, isAdmin: isAdmin(req) });
});

module.exports = router;
// The CPA overview reuses the exact settlement math (no second copy
// of the money rules to drift out of sync).
module.exports.computeWeek = computeWeek;
module.exports.PAY_LEG_START = PAY_LEG_START;
module.exports.splitLoadLegs = splitLoadLegs;
