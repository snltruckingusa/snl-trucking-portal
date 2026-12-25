// Transaction layer — pure math (no DB, no Express).
// TRANSACTION-SPLIT model (Eric, decided 2026-12-06; supersedes the
// 2026-11-28 all-half allocation in portal-build/transaction-model).
//
// The money unit is the TRANSACTION, not the load. A round trip
// produces four transactions:
//   load_out     : the $75 load-out piece, carved out of the load
//                  total, paid to whoever pulled the load out, on
//                  the pickup day. Gate: the load-out click itself
//                  (2026-12-24 — tickets are optional attachments).
//   delivery     : half the delivery pool, on the delivery day.
//                  Gate: the signed POD — the one hard document.
//   closing      : the other half of the pool, on the empty-return
//                  day. OPEN (pending, counts $0) until the empty
//                  returns; an orphan closing is closed only by an
//                  admin memo confirm (applyMemoClose).
//   empty_return : the $60 empty-return piece, carved out of the
//                  load total, paid to whoever returned the empty,
//                  on the return day. Gate: the empty-in click.
// Standalone jobs (chassis return and friends, job_type
// 'standalone') and the pieces of a no-delivery job (job_type
// 'in_out_empty') become their own transactions at their recorded
// amounts; manual claim lines stay 'manual' transactions.
//
// THE SPLIT RULE (Eric's final form, 2026-12-06): subtract first,
// then halve evenly. Delivery pool = load total − $75 − $60. The
// $75/$60 come out of the pool components BEFORE halving (carve
// order: rate, fsc, overweight, reefer, return_fee, prepull,
// yard_fee — detention is never carved; it stays whole on the
// delivery transaction, dispatcher-approved only, the portal's one
// detention gate). Every other pool component halves, leg 2 taking
// the cent remainder, so a load's transactions always sum back to
// the load total to the cent. The asymmetric alternative (carve
// $75 out of leg 1 and $60 out of leg 2 → 750/765) was considered
// and rejected by Eric as too confusing to apply: (total − 135) ÷ 2
// is one line anyone can check.
//
// CLAIM VIEW: the PierLink claim is a VIEW over the same
// transactions, never a second calculation. claimLegs() regroups a
// load's transactions into PierLink's per-leg format — the carve
// folds back evenly into the legs (each leg carries its recorded
// carve share), return fee and prepull recombine onto leg 2,
// detention stays on leg 1, yard fee never claims. Derived from the
// sealed wk 2026-11-22 claim rows: the mapping reproduces them to
// the cent (acceptance test A1 in test/test-transactions-split.js).
//
// Dates: a transaction's week is the Sunday-start week of its own
// date, computed here in JS — never in SQL (2026-11-28 lesson).

const TXN_BASELINE_WEEK = '2026-11-22'; // earliest week the model may describe
const LOAD_OUT_FEE = 75;
const EMPTY_RETURN_FEE = 60;
const HELP_INS_PER_LEG = 7.5;
const HELP_INS_TRUCKS = ['100', '101', '200', '201'];
const HELP_INS_UNTIL = '2027-09-30';

// Every money column a load/transaction carries.
const MONEY_COMPONENTS = ['rate', 'return_fee', 'prepull', 'reefer', 'detention', 'overweight', 'fsc', 'yard_fee'];
// Components that form the delivery pool (halved after the carve).
// Detention is NOT pooled: it stays whole on the delivery txn.
const POOL_COMPONENTS = ['rate', 'return_fee', 'prepull', 'reefer', 'overweight', 'fsc', 'yard_fee'];
// The $75 + $60 carve is taken out of these, in this order.
const CARVE_ORDER = ['rate', 'fsc', 'overweight', 'reefer', 'return_fee', 'prepull', 'yard_fee'];

const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
const halfOf = (v) => r2(num(v) / 2);

function isoOf(d) {
  if (!d) return null;
  if (d instanceof Date) {
    if (isNaN(d)) return null;
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  const s = String(d).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function sundayOf(iso) {
  if (!iso) return null;
  const d = new Date(iso + 'T00:00:00');
  if (isNaN(d)) return null;
  d.setDate(d.getDate() - d.getDay());
  return isoOf(d);
}

// The detention a load actually carries (approval gate — the same
// rule as helpers.loadTotal).
function effectiveDetention(load) {
  if (!load) return 0;
  return (load.detention_status === 'pending' || load.detention_status === 'rejected')
    ? 0 : num(load.detention);
}

function transactionTotal(t) {
  if (!t) return 0;
  return r2(MONEY_COMPONENTS.reduce((s, k) => s + num(t[k]), 0));
}

// Claimable part: yard_fee is settlement money only (the claim
// columns have never carried it).
function transactionClaim(t) {
  return r2(transactionTotal(t) - num(t && t.yard_fee));
}

function transactionsTotal(txns) {
  return r2((txns || []).reduce((s, t) => s + transactionTotal(t), 0));
}

// Carve the load-out + empty-return pieces out of the pool
// components. Returns { carve, pool } component maps. The carve
// never exceeds what the pool holds (a tiny load carves less; the
// pieces shrink with it — see pieceAmounts). The target is $135
// for a normal round trip; a yard-dropped load carves only the $75
// load-out piece — its empty-return $60 is already out of the load
// (the yard_fee = −60 the drop applied) and reaches the returner
// through the prepulls-table transaction instead, so the deliverer
// is never charged the same $60 twice.
function carveOut(comps, target) {
  let remaining = target != null ? target : LOAD_OUT_FEE + EMPTY_RETURN_FEE;
  const carve = {}, pool = {};
  for (const k of POOL_COMPONENTS) { carve[k] = 0; pool[k] = num(comps[k]); }
  for (const k of CARVE_ORDER) {
    if (remaining <= 0) break;
    const v = num(comps[k]);
    if (v <= 0) continue;
    const take = Math.min(v, remaining);
    carve[k] = r2(take);
    pool[k] = r2(v - take);
    remaining = r2(remaining - take);
  }
  return { carve, pool, carvedTotal: r2((target != null ? target : LOAD_OUT_FEE + EMPTY_RETURN_FEE) - remaining) };
}

// The standalone piece amounts for a load: the flat $75 / $60,
// shrunk only when the load itself is smaller than the carve.
function pieceAmounts(carvedTotal) {
  const loadOut = Math.min(LOAD_OUT_FEE, Math.max(carvedTotal, 0));
  return { loadOut: r2(loadOut), emptyReturn: r2(Math.max(carvedTotal - loadOut, 0)) };
}

// Which evidence gates a transaction's confirm (BUILD.md decision 3,
// revised by Eric's simplification, 2026-12-24): the POD is the ONLY
// required document in the whole system. Load-out and empty-return
// are one-click steps — the click is the record, and their EIR
// tickets are optional attachments that never gate money. The
// closing half confirms when the return click lands.
const TXN_GATES = {
  delivery: 'pod',          // the one hard document
  load_out: 'none',         // the load-out click confirms it
  empty_return: 'none',     // the empty-in click confirms it
  closing: 'none',          // counts when the return lands; orphan -> memo-close
  standalone: 'memo',       // no fixed paper: admin confirms with a memo
  manual: 'none',           // Eric's own entered lines
};
function confirmGate(txn) {
  return TXN_GATES[txn && txn.type] || 'memo';
}

// Era guard (BUILD.md decisions 5–6 + acceptance test A5): the model
// describes only loads delivered in/after eraStart. An earlier
// delivery was already settled by the rule of its era (whole-load
// before 2026-11-29, leg system after) — generating transactions
// for it would pay it twice. Its late return leg reaches the CLAIM
// as a manual transaction in the return week, exactly as the
// MRSU6826315 return leg re-entered the 2026-11-22 claim.
function isTxnEligible(load, eraStart) {
  if (!load) return false;
  const start = eraStart || TXN_BASELINE_WEEK;
  const delISO = isoOf(load.delivered_on) || isoOf(load.load_date);
  return !!delISO && delISO >= start;
}

// Derive the transaction rows for one load.
// opts: { eraStart, returnerId, pickerId, delivererId } —
// returnerId / pickerId credit the empty_return / load_out piece
// to the driver who actually did that work when it was not the
// load's driver (sync resolves them from the prepulls table).
// delivererId (v2 story model, 2026-12-12) credits the delivery
// piece to the driver who actually delivered — the breakdown
// handover: A loaded the container out, B delivered it. No
// reassignment of the load is needed; each event's money simply
// names its own driver.
// CLOSING-HALF PAYEE (Eric, Dec 14 ruling — supersedes the Dec 12
// note that kept the closing half with the deliverer): the
// return-day half of the pool belongs to the driver who RETURNS
// the empty, exactly like the $60 empty_return piece. Until a
// returner is known (return not yet done, or recorded by the
// owner), the closing piece rides under the deliverer and sync
// re-names it when the return lands.
function splitLoadTransactions(load, opts = {}) {
  if (!load) return [];
  if (!isTxnEligible(load, opts.eraStart)) return [];
  const jt = load.job_type || 'standard';
  const delISO = isoOf(load.delivered_on) || isoOf(load.load_date);
  // A yard-dropped load completes its return when the yard→terminal
  // run clears the yard (yard_cleared_on, stamped by the prepull
  // approval) — its progress stays 'delivered' in the live record.
  const retISO = isoOf(load.returned_on) || (load.yard_drop ? isoOf(load.yard_cleared_on) : null);
  const loadISO = isoOf(load.load_date) || delISO;
  const returned = !!retISO && (load.progress === 'returned' || !!load.yard_drop);
  const delivered = load.progress === 'delivered' || load.progress === 'returned' || returned;

  const base = {
    load_id: load.id != null ? load.id : null,
    source: 'load',
    container_no: load.container_no || '',
    driver_id: load.driver_id,
    truck_number: load.truck_number || '',
    delivery: load.delivery || '',
  };
  const zero = { rate: 0, return_fee: 0, prepull: 0, reefer: 0, detention: 0, overweight: 0, fsc: 0, yard_fee: 0 };
  const zeroCarve = { rate: 0, return_fee: 0, prepull: 0, reefer: 0, overweight: 0, fsc: 0, yard_fee: 0 };
  const mk = (type, dateISO, comps, extra = {}) => {
    const t = {
      ...base, type, txn_date: dateISO, week_start: dateISO ? sundayOf(dateISO) : null,
      ...zero, ...comps,
      carve: { ...zeroCarve, ...(extra.carve || {}) },
      help_ins: 0, pending: !!extra.pending, status: extra.pending ? 'pending' : 'counted',
      confirm_state: 'unconfirmed', gate: confirmGate({ type }),
    };
    if (extra.driver_id != null) t.driver_id = extra.driver_id;
    t.total = transactionTotal(t);
    t.claimable = t.pending ? 0 : transactionClaim(t);
    return t;
  };
  const eligibleTruck = HELP_INS_TRUCKS.includes(String(load.truck_number || '').replace(/^#/, ''));
  const insFor = (wkISO) => (eligibleTruck && wkISO && wkISO <= HELP_INS_UNTIL ? HELP_INS_PER_LEG : 0);

  // ---- standalone job (chassis return & friends): one transaction,
  // all components as recorded, no carve, no legs. ----
  if (jt === 'standalone') {
    if (!delivered) return [];
    const comps = {
      rate: num(load.rate), return_fee: num(load.return_fee), prepull: num(load.prepull),
      reefer: num(load.reefer), detention: effectiveDetention(load),
      overweight: num(load.overweight), fsc: num(load.fsc), yard_fee: num(load.yard_fee),
    };
    if (transactionTotal({ ...zero, ...comps }) === 0) return [];
    return [mk('standalone', delISO, comps)];
  }

  // ---- no-delivery job (Load in + Empty out): each recorded piece
  // is its own transaction at its recorded amount. ----
  if (jt === 'in_out_empty') {
    if (!delivered) return [];
    const txns = [];
    if (num(load.prepull) !== 0) {
      const t = mk('load_out', loadISO, { prepull: num(load.prepull) });
      t.gate = 'load_in';
      txns.push(t);
    }
    if (num(load.return_fee) !== 0) {
      const t = mk('empty_return', retISO || loadISO, { return_fee: num(load.return_fee) });
      t.gate = 'empty_out';
      txns.push(t);
    }
    const rest = {
      rate: num(load.rate), reefer: num(load.reefer), detention: effectiveDetention(load),
      overweight: num(load.overweight), fsc: num(load.fsc), yard_fee: num(load.yard_fee),
    };
    if (transactionTotal({ ...zero, ...rest }) !== 0) txns.push(mk('standalone', loadISO, rest));
    return txns;
  }

  // ---- standard / in_out_load ----
  const poolSrc = {
    rate: num(load.rate), return_fee: num(load.return_fee), prepull: num(load.prepull),
    reefer: num(load.reefer), overweight: num(load.overweight),
    fsc: num(load.fsc), yard_fee: num(load.yard_fee),
  };
  // Delivery money excludes the prepull component: a load whose
  // only money is a prepull is a load-out job, not a delivery.
  const deliveryMoney = POOL_COMPONENTS.reduce((s, k) => s + (k === 'prepull' ? 0 : poolSrc[k]), 0)
    + effectiveDetention(load);

  // Prepull-only load (the TGBU5089552 shape): no delivery money at
  // all — the load-out piece IS the job. It exists from the pickup
  // (progress picked/delivered/returned), gated on its EIR ticket.
  if (deliveryMoney === 0 && num(load.prepull) !== 0) {
    if (!['picked', 'delivered', 'returned'].includes(load.progress)) return [];
    return [mk('load_out', loadISO, { prepull: num(load.prepull) })];
  }
  if (!delivered || deliveryMoney === 0) return [];

  const { carve, pool, carvedTotal } = carveOut(poolSrc, load.yard_drop ? LOAD_OUT_FEE : undefined);
  const pieces = pieceAmounts(carvedTotal);

  // Halve the pool and the carve shares; leg 2 (closing) takes the
  // cent remainders so everything sums back exactly.
  const dComps = { detention: effectiveDetention(load) }, cComps = { detention: 0 };
  const dCarve = {}, cCarve = {};
  for (const k of POOL_COMPONENTS) {
    dComps[k] = halfOf(pool[k]);
    cComps[k] = r2(pool[k] - dComps[k]);
    dCarve[k] = halfOf(carve[k]);
    cCarve[k] = r2(carve[k] - dCarve[k]);
  }

  const loadOutTxn = mk('load_out', loadISO, { prepull: pieces.loadOut },
    { driver_id: opts.pickerId != null ? opts.pickerId : load.driver_id });
  const delivererId = opts.delivererId != null ? opts.delivererId : load.driver_id;
  const deliveryTxn = mk('delivery', delISO, dComps, { carve: dCarve, driver_id: delivererId });
  deliveryTxn.help_ins = insFor(deliveryTxn.week_start);
  const closingDriverId = opts.returnerId != null ? opts.returnerId : delivererId;
  const closingTxn = mk('closing', returned ? retISO : null, cComps,
    { carve: cCarve, pending: !returned, driver_id: closingDriverId });
  if (returned) closingTxn.help_ins = insFor(closingTxn.week_start);
  const txns = [loadOutTxn, deliveryTxn, closingTxn];
  // The load-derived empty-return piece exists only when the load's
  // own chain returns the empty. Before the return it rides as a
  // PENDING piece (no date, counts $0) alongside the pending
  // closing, so a load's transactions always sum back to the load
  // total. A yard drop hands the piece to the prepulls-table
  // transaction instead (the yard_fee −60 already took it out of
  // this load — see carveOut), so a yard load's own transactions
  // sum to its total minus that $60, which lives on the prepull row.
  if (!load.yard_drop) {
    txns.push(mk('empty_return', returned ? retISO : null, { return_fee: pieces.emptyReturn },
      { driver_id: opts.returnerId != null ? opts.returnerId : load.driver_id, pending: !returned }));
  }
  return txns;
}

// A cross-driver prepulls-table row (approved only — settlement
// credits approved work) becomes one standalone piece transaction
// under the driver who DID the work, on the work date.
function splitPrepullTransaction(row) {
  if (!row || row.status !== 'approved') return [];
  const isOut = row.kind === 'load_out';
  const t = {
    load_id: row.load_id != null ? row.load_id : null,
    prepull_id: row.id != null ? row.id : null,
    source: 'prepull',
    type: isOut ? 'load_out' : 'empty_return',
    container_no: row.container_no || '',
    driver_id: row.driver_id,
    truck_number: row.truck_number || '',
    delivery: '',
    txn_date: isoOf(row.work_date), week_start: sundayOf(isoOf(row.work_date)),
    rate: 0, return_fee: isOut ? 0 : num(row.amount), prepull: isOut ? num(row.amount) : 0,
    reefer: 0, detention: 0, overweight: 0, fsc: 0, yard_fee: 0,
    carve: { rate: 0, return_fee: 0, prepull: 0, reefer: 0, overweight: 0, fsc: 0, yard_fee: 0 },
    help_ins: 0, pending: false, status: 'counted',
    confirm_state: 'unconfirmed', gate: 'photo',
  };
  t.total = transactionTotal(t);
  t.claimable = transactionClaim(t);
  return [t];
}

// A standalone claim line with no parent load (the invoice page's
// manual lines) becomes ONE 'manual' transaction in its claim
// week — unsplit, no Help Ins, components exactly as entered.
function manualTransaction(line) {
  const wk = isoOf(line && line.claim_week);
  const t = {
    load_id: null, source: 'manual', type: 'manual',
    container_no: (line && line.container_no) || '',
    driver_id: line && line.driver_id,
    truck_number: (line && line.truck_number) || '',
    delivery: (line && line.description) || '',
    txn_date: wk, week_start: wk,
    rate: num(line && line.rate), return_fee: num(line && line.return_fee),
    prepull: num(line && line.prepull), reefer: num(line && line.reefer),
    detention: num(line && line.detention), overweight: num(line && line.overweight),
    fsc: num(line && line.fsc), yard_fee: num(line && line.yard_fee),
    carve: { rate: 0, return_fee: 0, prepull: 0, reefer: 0, overweight: 0, fsc: 0, yard_fee: 0 },
    help_ins: 0, pending: false, status: 'counted',
    confirm_state: 'unconfirmed', gate: 'none',
  };
  t.total = transactionTotal(t);
  t.claimable = transactionClaim(t);
  return t;
}

// ---- CLAIM VIEW -------------------------------------------------
// Regroup ONE load's transactions into PierLink's per-leg claim
// lines: [{ leg, dateISO, weekISO, pending, eventualClaim,
// components..., insurance, claim, total }]. Mirrors the live
// claimHelpers.lineLegs shape so the claim page can adopt it
// unchanged. For a delivery load: leg 1 = delivery txn + its carve
// share folded back; leg 2 = closing txn + its carve share, with
// return fee and prepull recombined onto leg 2 and detention kept
// on leg 1. A pending leg 2 claims $0 and carries its eventual
// amount. Non-delivery transactions (load_out / empty_return /
// standalone / manual standing alone) claim as single lines in
// their own week.
function claimLegs(txns) {
  const list = txns || [];
  const D = list.find(t => t.type === 'delivery');
  const C = list.find(t => t.type === 'closing');
  const legs = [];
  if (D && C) {
    const eligible = HELP_INS_TRUCKS.includes(String(D.truck_number || '').replace(/^#/, ''));
    const insFor = (wkISO) => (eligible && wkISO && wkISO <= HELP_INS_UNTIL ? HELP_INS_PER_LEG : 0);
    const fold = (t, k) => num(t[k]) + num(t.carve && t.carve[k]);
    const leg1Comps = {
      rate: fold(D, 'rate'), returnFee: 0, prepull: 0,
      reefer: fold(D, 'reefer'), detention: num(D.detention),
      overweight: fold(D, 'overweight'), fsc: fold(D, 'fsc'),
    };
    const leg2Comps = {
      rate: fold(C, 'rate'),
      returnFee: r2(num(D.return_fee) + num(C.return_fee) + num(D.carve && D.carve.return_fee) + num(C.carve && C.carve.return_fee)),
      prepull: r2(num(D.prepull) + num(C.prepull) + num(D.carve && D.carve.prepull) + num(C.carve && C.carve.prepull)),
      reefer: fold(C, 'reefer'), detention: 0,
      overweight: fold(C, 'overweight'), fsc: fold(C, 'fsc'),
    };
    const sumClaim = (c) => r2(c.rate + c.returnFee + c.prepull + c.reefer + c.detention + c.overweight + c.fsc);
    const leg1Claim = sumClaim(leg1Comps);
    const leg1 = {
      leg: 1, manual: false, container: D.container_no, driverId: D.driver_id,
      dateISO: D.txn_date, weekISO: D.week_start, pending: false,
      ...leg1Comps, insurance: insFor(D.week_start),
      claim: leg1Claim, total: r2(leg1Claim + insFor(D.week_start)),
    };
    const leg2Claim = sumClaim(leg2Comps);
    const leg2 = {
      leg: 2, manual: false, container: C.container_no, driverId: C.driver_id,
      dateISO: C.txn_date, weekISO: C.week_start, pending: !!C.pending,
      ...leg2Comps, insurance: C.pending ? 0 : insFor(C.week_start),
      claim: C.pending ? 0 : leg2Claim, eventualClaim: leg2Claim,
      total: C.pending ? 0 : r2(leg2Claim + insFor(C.week_start)),
    };
    legs.push(leg1, leg2);
    return legs;
  }
  // Standalone pieces claim as single lines in their own week.
  for (const t of list) {
    const claim = t.pending ? 0 : transactionClaim(t);
    legs.push({
      leg: 0, manual: t.type === 'manual', piece: t.type,
      container: t.container_no, driverId: t.driver_id,
      dateISO: t.txn_date, weekISO: t.week_start, pending: !!t.pending,
      rate: num(t.rate), returnFee: num(t.return_fee), prepull: num(t.prepull),
      reefer: num(t.reefer), detention: num(t.detention),
      overweight: num(t.overweight), fsc: num(t.fsc),
      insurance: 0, claim, total: claim,
    });
  }
  return legs;
}

// The claim for one week from a flat transaction list: group
// load-derived transactions by load, take every transaction set's
// legs, and sum the counted legs whose OWN week is weekISO.
// Returns { perDriver: {driverId: amount}, total }.
function claimForWeek(txns, weekISO) {
  const byLoad = new Map(), singles = [];
  for (const t of txns || []) {
    if (t.source === 'load' && t.load_id != null) {
      if (!byLoad.has(t.load_id)) byLoad.set(t.load_id, []);
      byLoad.get(t.load_id).push(t);
    } else singles.push(t);
  }
  const perDriver = {};
  let total = 0;
  const add = (driverId, amt) => {
    if (!amt) return;
    perDriver[driverId] = r2((perDriver[driverId] || 0) + amt);
    total = r2(total + amt);
  };
  for (const set of byLoad.values()) {
    for (const leg of claimLegs(set)) {
      if (!leg.pending && leg.weekISO === weekISO) add(leg.driverId, leg.claim);
    }
  }
  // Prepull-sourced transactions never claim on their own: they are
  // a pay-side split of money the parent load's legs already claim
  // (PierLink pays for the round trip once). Claiming them again
  // would double the $75/$60.
  for (const leg of claimLegs(singles.filter(t => t.source !== 'prepull'))) {
    if (!leg.pending && leg.weekISO === weekISO) add(leg.driverId, leg.claim);
  }
  return { perDriver, total };
}

// Settlement (driver-pay clock) for one week from a flat
// transaction list: every counted transaction whose own week is
// weekISO, at full transaction total. Returns { perDriver, total }.
function settlementForWeek(txns, weekISO) {
  const perDriver = {};
  let total = 0;
  for (const t of txns || []) {
    if (t.pending || t.status !== 'counted' || t.week_start !== weekISO) continue;
    const amt = transactionTotal(t);
    perDriver[t.driver_id] = r2((perDriver[t.driver_id] || 0) + amt);
    total = r2(total + amt);
  }
  return { perDriver, total };
}

// ---- ORPHAN CLOSING (BUILD.md decision 4) ------------------------
// A closing whose empty never returns stays OPEN on the checklist.
// It is closed only by an admin memo confirm stating the facts;
// closing releases its money in the close week (a confirm means the
// money counts — the alternative strands the deliverer's half
// forever) and the memo stays on the record. Nothing auto-expires.
function isOrphanClosing(txn) {
  return !!txn && txn.type === 'closing' && txn.status === 'pending';
}

function applyMemoClose(txn, { memo, by, dateISO }) {
  if (!isOrphanClosing(txn)) throw new Error('only an open closing transaction can be memo-closed');
  if (!memo || !String(memo).trim()) throw new Error('a memo stating the facts is required');
  const d = isoOf(dateISO) || isoOf(new Date());
  const t = {
    ...txn, status: 'counted', pending: false,
    txn_date: d, week_start: sundayOf(d),
    confirm_state: 'memo_closed', confirm_memo: String(memo).trim(),
    confirmed_by: by || null, confirmed_at: d,
  };
  t.claimable = transactionClaim(t);
  return t;
}

module.exports = {
  TXN_BASELINE_WEEK, LOAD_OUT_FEE, EMPTY_RETURN_FEE,
  HELP_INS_PER_LEG, HELP_INS_TRUCKS, HELP_INS_UNTIL,
  MONEY_COMPONENTS, POOL_COMPONENTS, CARVE_ORDER, TXN_GATES,
  r2, num, isoOf, sundayOf, effectiveDetention,
  transactionTotal, transactionClaim, transactionsTotal,
  carveOut, pieceAmounts, confirmGate, isTxnEligible,
  splitLoadTransactions, splitPrepullTransaction, manualTransaction,
  claimLegs, claimForWeek, settlementForWeek,
  isOrphanClosing, applyMemoClose,
};
