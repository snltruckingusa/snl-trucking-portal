// Story model (Version 2, 2026-12-12) — pure derivation, no DB.
//
// A STORY is one container's chain of events: order → load-out →
// POD → empty-in (plus the load-in / empty-out pair for in-and-out
// jobs, and the single job event of a standalone job). This module
// turns a load row + its evidence summary + its transactions into
// the story the screens render:
//
//   events[]  — each event in one of four states:
//     'evidenced' : the event's paper is on file (확정 — confirmed)
//     'marked'    : a human clicked / the step was recorded, but
//                   the paper is not on file (표시 — marked only)
//     'auto'      : the empty task the POD created by itself —
//                   waiting for its return like any pending event,
//                   but flagged as system-created
//     'pending'   : not yet
//   money     — the anatomy: components in Eric's Excel order, the
//               load total, and the transaction PIECES with their
//               confirm states, each piece naming its source event
//               and the driver it pays. confirmedTotal counts only
//               pieces whose evidence gate has confirmed them
//               (confirm_state confirmed / memo_closed, status
//               counted); everything else is pending money.
//   exceptions[] — plain-language reasons this story belongs in
//               the exception tray (BUILD-V2.md: exceptions live
//               in ONE tray, never woven through the main flow).
//
// The actor of an event is the driver who DID it — resolved by the
// sync (prepull record → evidence filer → the load's driver) and
// carried on the transactions; here it is only read.
const T = require('./transactions');
const { loadTotal, fmtDate } = require('./helpers');

const PIECE_LABELS = {
  load_out: 'Load out ($75 piece)',
  delivery: 'Delivery (pool half 1)',
  closing: 'Closing (pool half 2)',
  empty_return: 'Empty return ($60 piece)',
  standalone: 'Standalone job',
  manual: 'Manual line',
};
const GATE_LABELS = {
  pod: 'signed POD', load_out: 'load-out ticket', empty_in: 'empty-in ticket',
  load_in: 'load-in ticket', empty_out: 'empty-out ticket',
  photo: 'terminal ticket photo', memo: 'owner memo', none: '',
};
// Which story event a transaction piece belongs to.
const PIECE_EVENT = {
  load_out: 'load_out', delivery: 'pod', closing: 'empty_in',
  empty_return: 'empty_in', standalone: 'job', manual: 'job',
};

// The evidence stage a piece's gate reads (mirrors the mapping in
// the sync's auto-confirm pass — the two must agree).
// V2 RULE for the closing piece: the pure engine stamps its gate
// 'none' ("counts when the return lands"), but under Eric's v2
// rule the return LANDS on paper — the closing half confirms on
// the empty-in ticket, not on the empty-in click. So here (and in
// the auto-confirm pass) a closing reads the empty-in stage.
function gateStageFor(txn, jobType) {
  const gate = T.confirmGate(txn);
  if (txn && txn.type === 'closing') return jobType === 'in_out_empty' ? 'empty_out' : 'empty_in';
  if (gate === 'none' || gate === 'memo') return gate;
  if (txn.source === 'prepull') return 'photo';
  if (txn.type === 'load_out' && jobType === 'in_out_empty') return 'load_in';
  if (txn.type === 'empty_return' && jobType === 'in_out_empty') return 'empty_out';
  return gate;
}

function firstTime(items, stage) {
  let best = null;
  for (const it of items || []) {
    if (it.stage === stage && (!best || new Date(it.created_at) < new Date(best))) best = it.created_at;
  }
  return best;
}

function daysBetweenISO(fromISO, toISO) {
  const a = Date.parse(fromISO + 'T00:00:00Z');
  const b = Date.parse(toISO + 'T00:00:00Z');
  if (isNaN(a) || isNaN(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

// ev: the evidenceSummary shape from routes/loads.js
// ({ load_out: n, pod: n, ..., items: [...] }) or null.
// txns: this story's transactions (rowToTxn shape, plus
// driver_name when the caller joined it).
// names: { picker, deliverer, returner } display names (optional).
function buildStory(load, ev, txns, names, todayISO) {
  ev = ev || { items: [] };
  txns = txns || [];
  names = names || {};
  const jt = load.job_type || 'standard';
  const progIdx = ['scheduled', 'picked', 'delivered', 'returned'].indexOf(load.progress || 'scheduled');
  const has = (stage) => (ev[stage] || 0) > 0;
  const events = [{ key: 'order', label: 'Order', state: 'evidenced', time: load.created_at || null, actor: null }];

  if (jt === 'standalone') {
    const anyEv = (ev.items || []).length > 0;
    events.push({
      key: 'job', label: 'Job', actor: names.deliverer || null,
      state: anyEv ? 'evidenced' : (progIdx >= 2 ? 'marked' : 'pending'),
      time: firstTime(ev.items, 'other') || firstTime(ev.items, 'load_out'),
    });
  } else if (jt === 'in_out_empty') {
    events.push({
      key: 'load_in', label: 'Load in', actor: names.picker || null,
      state: has('load_in') ? 'evidenced' : (progIdx >= 2 ? 'marked' : 'pending'),
      time: firstTime(ev.items, 'load_in'),
    });
    events.push({
      key: 'empty_out', label: 'Empty out', actor: names.returner || null,
      state: has('empty_out') ? 'evidenced' : (progIdx >= 3 ? 'marked' : 'pending'),
      time: firstTime(ev.items, 'empty_out'),
    });
  } else {
    const loMarked = !!load.picked_at || progIdx >= 1;
    events.push({
      key: 'load_out', label: 'Load out', actor: names.picker || null,
      state: has('load_out') ? 'evidenced' : (loMarked ? 'marked' : 'pending'),
      time: firstTime(ev.items, 'load_out') || load.picked_at || null,
    });
    const podDone = has('pod');
    events.push({
      key: 'pod', label: 'POD', actor: names.deliverer || null,
      state: podDone ? 'evidenced' : (load.delivered_on || progIdx >= 2 ? 'marked' : 'pending'),
      time: firstTime(ev.items, 'pod'), dateOnly: !podDone && !!load.delivered_on, dateVal: load.delivered_on,
    });
    const emMarked = !!load.returned_at || progIdx >= 3;
    events.push({
      key: 'empty_in', label: 'Empty in', actor: names.returner || null,
      // The empty task is AUTO-CREATED by the POD (BUILD-V2 flow 3):
      // once the POD lands, this event exists as a system-made task
      // until the return ticket closes it.
      state: has('empty_in') ? 'evidenced' : (emMarked ? 'marked' : (podDone ? 'auto' : 'pending')),
      autoCreated: podDone && !has('empty_in') && !emMarked,
      time: firstTime(ev.items, 'empty_in') || load.returned_at || null,
      dateOnly: !has('empty_in') && !load.returned_at && !!load.returned_on, dateVal: load.returned_on,
    });
  }

  // ---- Money anatomy --------------------------------------------
  const components = [
    { key: 'rate', label: 'Rate', amount: T.num(load.rate) },
    { key: 'return_fee', label: 'Return', amount: T.num(load.return_fee) },
    { key: 'prepull', label: 'P/P', amount: T.num(load.prepull) },
    { key: 'reefer', label: 'Reefer', amount: T.num(load.reefer) },
    { key: 'detention', label: 'Detention', amount: T.effectiveDetention(load) },
    { key: 'overweight', label: 'O/W', amount: T.num(load.overweight) },
    { key: 'fsc', label: 'FSC', amount: T.num(load.fsc) },
    { key: 'yard_fee', label: 'Yard', amount: T.num(load.yard_fee) },
  ];
  const total = loadTotal(load);
  const pieces = txns.map(t => {
    const state = t.status === 'pending' ? 'open'
      : t.confirm_state === 'confirmed' ? 'confirmed'
      : t.confirm_state === 'memo_closed' ? 'memo_closed'
      : 'unconfirmed';
    return {
      id: t.id != null ? t.id : null,
      type: t.type, label: PIECE_LABELS[t.type] || t.type,
      eventKey: PIECE_EVENT[t.type] || 'job',
      driverId: t.driver_id, driverName: t.driver_name || null,
      amount: T.transactionTotal(t), claimable: t.claimable != null ? t.claimable : T.transactionClaim(t),
      state, status: t.status, confirmState: t.confirm_state,
      confirmMemo: t.confirm_memo || null, confirmedBy: t.confirmed_by || null,
      dateISO: t.txn_date || null, weekISO: t.week_start || null,
      gateStage: gateStageFor(t, jt),
      gateLabel: GATE_LABELS[gateStageFor(t, jt)] || '',
    };
  });
  const confirmedTotal = T.r2(pieces
    .filter(p => p.status === 'counted' && (p.confirmState === 'confirmed' || p.confirmState === 'memo_closed'))
    .reduce((s, p) => s + p.amount, 0));
  const hasPieces = pieces.length > 0;
  const pendingTotal = hasPieces ? T.r2(total - confirmedTotal) : total;

  // ---- Exceptions -------------------------------------------------
  const exceptions = [];
  const today = todayISO || fmtDate(new Date());
  for (const p of pieces) {
    if (p.state === 'open' && p.type === 'closing') {
      const since = fmtDate(load.delivered_on || load.load_date);
      const days = since ? daysBetweenISO(since, today) : 0;
      exceptions.push({
        kind: 'open_closing', txnId: p.id,
        text: `Empty still out — the closing half (${'$' + p.amount.toFixed(2)}) has been open ${days} day${days === 1 ? '' : 's'} since delivery ${since || ''}.`,
        days,
      });
    }
    if (p.state === 'open' && p.type === 'empty_return') {
      exceptions.push({
        kind: 'open_empty_return', txnId: p.id,
        text: `Empty still out — the $60 empty-return piece waits for the return.`,
        days: 0,
      });
    }
    if (p.state === 'unconfirmed' && p.gateStage !== 'memo' && p.gateStage !== 'none') {
      exceptions.push({
        kind: 'unevidenced', txnId: p.id,
        text: `${p.label} counts ${'$' + p.amount.toFixed(2)} but its ${p.gateLabel || 'evidence'} is not confirmed on file.`,
        days: 0,
      });
    }
    if (p.state === 'unconfirmed' && p.gateStage === 'memo') {
      exceptions.push({
        kind: 'needs_memo', txnId: p.id,
        text: `${p.label} counts ${'$' + p.amount.toFixed(2)} and confirms only with an owner memo.`,
        days: 0,
      });
    }
  }
  if (jt !== 'in_out_empty' && jt !== 'standalone') {
    const podEv = events.find(e => e.key === 'pod');
    if (podEv && podEv.state === 'marked') {
      exceptions.push({
        kind: 'pod_missing', txnId: null,
        text: `Delivered ${fmtDate(load.delivered_on || load.load_date)} but the signed POD is not on file — the POD is the one hard document.`,
        days: 0,
      });
    }
  }

  const allEvidenced = events.every(e => e.state === 'evidenced');
  const state = exceptions.length ? 'exception'
    : (allEvidenced && hasPieces && pendingTotal === 0) ? 'complete'
    : 'in_progress';

  return {
    loadId: load.id, container: load.container_no || '', jobType: jt,
    progress: load.progress || 'scheduled', status: load.status,
    events,
    money: { components, total, pieces, confirmedTotal, pendingTotal, hasPieces },
    exceptions, state,
  };
}

module.exports = {
  buildStory, gateStageFor, firstTime, daysBetweenISO,
  PIECE_LABELS, GATE_LABELS, PIECE_EVENT,
};
