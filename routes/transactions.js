// Transactions — admin surface for the TRANSACTION-SPLIT layer
// (Eric, decided 2026-12-06). This is the checklist (the sieve):
//   - OPEN closings: a delivered load whose empty has not returned.
//     The closing half stays here, aging, until the return lands or
//     the owner closes it with a memo stating the facts. Nothing
//     auto-expires.
//   - UNCONFIRMED transactions: counted money whose own evidence
//     gate has not been confirmed yet — POD for a delivery (the one
//     hard document), the EIR ticket for a load-out / empty-return
//     piece, a memo for a standalone job.
// Confirming here is per-TRANSACTION (BUILD.md decision 3); it does
// not change the load-level confirm, and no money math lives in
// this file — amounts come from lib/transactions via the sync.
// Every handler is wrapped so a failure renders a notice instead of
// crashing the process (Nov 23 lesson).
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, requireAdmin, toISODate, fmtDate, money,
} = require('../lib/helpers');
const T = require('../lib/transactions');
const sync = require('../lib/transactions-sync');

const router = express.Router();

const TYPE_LABELS = {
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
  photo: 'terminal ticket photo', memo: 'owner memo', none: '—',
};

function notice(res, msg) {
  return res.redirect('/transactions?notice=' + encodeURIComponent(msg));
}

async function loadTxn(id) {
  const r = await query(
    `SELECT tr.*, d.name AS driver_name, l.job_type AS load_job_type,
            l.delivered_on AS load_delivered_on, l.evidence_waived AS load_evidence_waived
       FROM transactions tr
       JOIN drivers d ON d.id = tr.driver_id
       LEFT JOIN loads l ON l.id = tr.load_id
      WHERE tr.id = $1`,
    [id]
  );
  return r.rows[0] || null;
}

// Does the transaction's evidence gate pass? Mirrors the load-level
// evidence rules: the POD is the one hard document for a delivery;
// terminal tickets gate their own pieces; a prepull piece gates on
// its submitted ticket photo; a standalone job gates on a memo.
async function gatePasses(txn) {
  const gate = T.confirmGate(txn);
  if (gate === 'none') return true;
  if (gate === 'memo') return false; // memo comes with the action itself
  if (txn.source === 'prepull') {
    const r = await query('SELECT photo_data IS NOT NULL AS has_photo FROM prepulls WHERE id = $1', [txn.prepull_id]);
    return !!(r.rows.length && r.rows[0].has_photo);
  }
  if (!txn.load_id) return false;
  if (txn.load_evidence_waived) return true;
  const stage = txn.type === 'load_out' && txn.load_job_type === 'in_out_empty' ? 'load_in'
    : txn.type === 'empty_return' && txn.load_job_type === 'in_out_empty' ? 'empty_out'
    : gate;
  const r = await query(
    'SELECT COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = $2',
    [txn.load_id, stage]
  );
  return parseInt(r.rows[0].n, 10) > 0;
}

async function logChange(txn, field, newValue, username) {
  if (!txn.load_id) return;
  try {
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [txn.load_id, username, field, txn.confirm_state || '', newValue]
    );
  } catch (e) { console.error('txn change log failed:', e.message); }
}

router.get('/', requireLogin, requireAdmin, async (req, res) => {
  let open = [], unconfirmed = [], error = null;
  try {
    const openRes = await query(
      `SELECT tr.*, d.name AS driver_name, l.delivered_on AS load_delivered_on
         FROM transactions tr
         JOIN drivers d ON d.id = tr.driver_id
         LEFT JOIN loads l ON l.id = tr.load_id
        WHERE tr.type = 'closing' AND tr.status = 'pending'
        ORDER BY l.delivered_on NULLS LAST, tr.id`
    );
    const today = new Date(); today.setHours(0, 0, 0, 0);
    open = openRes.rows.map(r => {
      const t = sync.rowToTxn(r);
      const since = r.load_delivered_on ? new Date(r.load_delivered_on) : new Date(r.created_at);
      since.setHours(0, 0, 0, 0);
      return {
        ...t, driver_name: r.driver_name,
        total: T.transactionTotal(t),
        ageDays: Math.max(0, Math.round((today - since) / 86400000)),
      };
    });
    const unRes = await query(
      `SELECT tr.*, d.name AS driver_name
         FROM transactions tr
         JOIN drivers d ON d.id = tr.driver_id
        WHERE tr.status = 'counted' AND tr.confirm_state = 'unconfirmed'
        ORDER BY tr.txn_date DESC NULLS LAST, tr.id DESC
        LIMIT 200`
    );
    unconfirmed = unRes.rows.map(r => {
      const t = sync.rowToTxn(r);
      return {
        ...t, driver_name: r.driver_name,
        total: T.transactionTotal(t),
        gateLabel: GATE_LABELS[T.confirmGate(t)] || '',
        typeLabel: TYPE_LABELS[t.type] || t.type,
      };
    });
  } catch (e) {
    console.error('transactions checklist failed:', e.message);
    error = 'The transactions table is not available yet — if this build was just deployed, the schema append may not have run. (' + e.message + ')';
  }
  res.render('transactions', {
    open, unconfirmed, error,
    notice: req.query.notice || null,
    fmtDate, money, isAdmin: true,
  });
});

router.post('/resync', requireLogin, requireAdmin, async (req, res) => {
  try {
    const r = await sync.syncAllEligible();
    return notice(res, `Resync done — ${r.loads} loads, ${r.transactions} load transactions, ${r.prepullTxns} prepull transactions.`);
  } catch (e) {
    console.error('txn resync failed:', e.message);
    return notice(res, 'Resync failed: ' + e.message);
  }
});

router.post('/:id/confirm', requireLogin, requireAdmin, async (req, res) => {
  try {
    const txn = await loadTxn(req.params.id);
    if (!txn) return notice(res, 'Transaction not found.');
    if (txn.confirm_state !== 'unconfirmed') return notice(res, 'That transaction is already ' + txn.confirm_state + '.');
    if (txn.type === 'closing' && txn.status === 'pending') {
      return notice(res, 'That closing is still open — the empty has not returned. Close it with a memo if the facts are known, or wait for the return.');
    }
    const gate = T.confirmGate(txn);
    if (gate === 'memo') {
      const memo = (req.body.confirm_memo || '').trim();
      if (!memo) return notice(res, 'A standalone job confirms with a memo — write the basis (agreement / ticket) in the memo box.');
      await query(
        `UPDATE transactions SET confirm_state = 'memo_closed', confirm_memo = $2,
                confirmed_by = $3, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [txn.id, memo, req.session.user.username]
      );
      await logChange(txn, 'txn_confirm', 'standalone memo: ' + memo, req.session.user.username);
      return notice(res, 'Confirmed with memo.');
    }
    if (!(await gatePasses(txn))) {
      return notice(res, 'Cannot confirm — the ' + (GATE_LABELS[gate] || 'evidence') + ' is not on file for this transaction. Its own evidence is its gate.');
    }
    await query(
      `UPDATE transactions SET confirm_state = 'confirmed',
              confirmed_by = $2, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [txn.id, req.session.user.username]
    );
    await logChange(txn, 'txn_confirm', txn.type + ' confirmed', req.session.user.username);
    return notice(res, 'Confirmed.');
  } catch (e) {
    console.error('txn confirm failed:', e.message);
    return notice(res, 'Confirm failed: ' + e.message);
  }
});

router.post('/:id/memo-close', requireLogin, requireAdmin, async (req, res) => {
  try {
    const txn = await loadTxn(req.params.id);
    if (!txn) return notice(res, 'Transaction not found.');
    const memo = (req.body.confirm_memo || '').trim();
    if (!memo) return notice(res, 'A memo stating the facts is required to close without the return/evidence.');
    const t = sync.rowToTxn(txn);
    if (T.isOrphanClosing(t)) {
      // Releasing the closing half in this week, memo on the record.
      const closed = T.applyMemoClose(t, { memo, by: req.session.user.username, dateISO: toISODate(new Date()) });
      await query(
        `UPDATE transactions SET status = 'counted', txn_date = $2, week_start = $3,
                confirm_state = 'memo_closed', confirm_memo = $4,
                confirmed_by = $5, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [txn.id, closed.txn_date, closed.week_start, closed.confirm_memo, closed.confirmed_by]
      );
      await logChange(txn, 'txn_memo_close', 'closing memo-closed: ' + memo, req.session.user.username);
      return notice(res, 'Closing memo-closed — its money counts this week, memo on the record.');
    }
    if (txn.confirm_state !== 'unconfirmed') return notice(res, 'That transaction is already ' + txn.confirm_state + '.');
    await query(
      `UPDATE transactions SET confirm_state = 'memo_closed', confirm_memo = $2,
              confirmed_by = $3, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [txn.id, memo, req.session.user.username]
    );
    await logChange(txn, 'txn_memo_close', txn.type + ' memo-closed: ' + memo, req.session.user.username);
    return notice(res, 'Memo-closed.');
  } catch (e) {
    console.error('txn memo-close failed:', e.message);
    return notice(res, 'Memo-close failed: ' + e.message);
  }
});

module.exports = router;
