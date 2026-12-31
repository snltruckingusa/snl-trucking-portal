// Stories (Version 2, 2026-12-12) — the story-only surface.
//
// Three screens replace the fragmented load machine:
//   GET  /stories             the story list — VIEW-ONLY. One line
//                             per container: its events (evidenced /
//                             marked / auto / pending) and its money
//                             state ($ confirmed · $ pending).
//   GET  /stories/:id         the story detail — the ONLY place a
//                             story is acted on: register the next
//                             event, attach / edit / delete its
//                             documents, type the weight, claim
//                             detention, file a prepull. Every form
//                             posts to the existing /loads endpoints,
//                             whose redirects return to the Referrer —
//                             this page — so an action never loses
//                             the user's place (Eric's complaint #1
//                             against Stage 1).
//   GET  /stories/exceptions  the exception tray (예외함): open
//                             closings, counted-but-unevidenced
//                             money, and manual exception entries.
//                             The ONLY place a manual confirm or a
//                             manual money entry exists (admin memo).
//
// Confirmation rule (BUILD-V2): click = mark, evidence = confirm.
// The clicks and uploads live on the load endpoints as before; the
// money side confirms AUTOMATICALLY in the transaction sync when a
// piece's evidence lands (lib/transactions-sync auto-confirm). This
// router adds no money math of its own — amounts come from
// lib/transactions via lib/story.
const express = require('express');
const { query } = require('../db');
const {
  requireLogin, requireAdmin, scopedDriverId, isAdmin,
  weekStart, weekEnd, toISODate, addDays, fmtDate, money, num,
  PROGRESS_LABELS,
} = require('../lib/helpers');
const T = require('../lib/transactions');
const sync = require('../lib/transactions-sync');
const { buildStory, gateStageFor, GATE_LABELS } = require('../lib/story');

const router = express.Router();

// Evidence summary in the same shape routes/loads.js builds:
// { loadId: { load_out: n, pod: n, ..., items: [...] } }
async function evidenceSummary(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    `SELECT id, load_id, stage, extracted, uploaded_by, created_at,
            (photo_data IS NOT NULL OR photo_path IS NOT NULL) AS has_photo,
            (photo_purged_at IS NOT NULL) AS purged
       FROM load_evidence WHERE load_id = ANY($1) ORDER BY created_at`,
    [loadIds]
  );
  for (const row of r.rows) {
    if (!map[row.load_id]) map[row.load_id] = { load_out: 0, pod: 0, empty_in: 0, detention: 0, other: 0, dispatch: 0, load_in: 0, empty_out: 0, items: [] };
    map[row.load_id][row.stage] = (map[row.load_id][row.stage] || 0) + 1;
    map[row.load_id].items.push(row);
  }
  return map;
}

async function txnsForLoads(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    `SELECT tr.*, d.name AS driver_name FROM transactions tr
       JOIN drivers d ON d.id = tr.driver_id
      WHERE tr.load_id = ANY($1) ORDER BY tr.id`,
    [loadIds]
  );
  for (const row of r.rows) {
    const t = sync.rowToTxn(row);
    t.driver_name = row.driver_name;
    if (!map[row.load_id]) map[row.load_id] = [];
    map[row.load_id].push(t);
  }
  return map;
}

function actorNames(load, txns) {
  const byType = {};
  for (const t of txns || []) if (!byType[t.type]) byType[t.type] = t.driver_name;
  return {
    picker: byType.load_out || load.driver_name || null,
    deliverer: byType.delivery || byType.standalone || load.driver_name || null,
    returner: byType.empty_return || load.driver_name || null,
  };
}

async function buildStories(loads) {
  const ids = loads.map(l => l.id);
  const evMap = await evidenceSummary(ids);
  const txnMap = await txnsForLoads(ids);
  const today = toISODate(new Date());
  return loads.map(l => buildStory(l, evMap[l.id], txnMap[l.id] || [], actorNames(l, txnMap[l.id] || []), today));
}

async function truckList() {
  const r = await query(
    `SELECT truck_number FROM (
       SELECT regexp_replace(truck_number, '^#', '') AS truck_number FROM vehicles
       UNION SELECT regexp_replace(truck_number, '^#', '') FROM drivers WHERE truck_number IS NOT NULL AND truck_number <> ''
       UNION SELECT regexp_replace(truck_number, '^#', '') FROM vehicle_docs
       UNION SELECT regexp_replace(truck_number, '^#', '') FROM mechanic_logs
     ) t WHERE truck_number <> '' ORDER BY truck_number`
  );
  return r.rows.map((x) => x.truck_number);
}

// May this driver open this story? The load's own driver, or a
// driver with a piece of it (a prepull, or a transaction in their
// name — the handover deliverer / returner).
async function driverMaySee(scope, load) {
  if (!scope) return true;
  if (load.driver_id === scope) return true;
  const r = await query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM prepulls WHERE load_id = $1 AND driver_id = $2)
        OR EXISTS (SELECT 1 FROM transactions WHERE load_id = $1 AND driver_id = $2)`,
    [load.id, scope]
  );
  return r.rows.length > 0;
}

// ---- 1. Story list (view-only) ------------------------------------
router.get('/', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    let wsISO = req.query.week;
    if (!wsISO || !/^\d{4}-\d{2}-\d{2}$/.test(wsISO) || isNaN(new Date(wsISO + 'T00:00:00'))) {
      wsISO = toISODate(weekStart(new Date()));
    } else {
      wsISO = toISODate(weekStart(new Date(wsISO + 'T00:00:00')));
    }
    const wsDate = new Date(wsISO + 'T00:00:00');
    const weISO = toISODate(weekEnd(wsDate));
    const params = [wsISO, weISO];
    let scopeSql = '';
    if (scope) {
      params.push(scope);
      scopeSql = `AND (l.driver_id = $3 OR l.id IN (SELECT load_id FROM prepulls WHERE driver_id = $3 AND load_id IS NOT NULL)
                       OR l.id IN (SELECT load_id FROM transactions WHERE driver_id = $3 AND load_id IS NOT NULL))`;
    }
    const r = await query(
      `SELECT l.*, d.name AS driver_name, d.truck_number AS driver_truck
         FROM loads l JOIN drivers d ON d.id = l.driver_id
        WHERE l.load_date >= $1 AND l.load_date <= $2 ${scopeSql}
        ORDER BY l.load_date DESC, l.id DESC`,
      params
    );
    const stories = await buildStories(r.rows);
    // Stories still open from earlier weeks stay visible — a story
    // does not vanish because its week turned (the sieve).
    let openEarlier = [];
    if (!req.query.week || req.query.week === wsISO) {
      const params2 = [wsISO];
      let scopeSql2 = '';
      if (scope) {
        params2.push(scope);
        scopeSql2 = `AND (l.driver_id = $2 OR l.id IN (SELECT load_id FROM prepulls WHERE driver_id = $2 AND load_id IS NOT NULL)
                          OR l.id IN (SELECT load_id FROM transactions WHERE driver_id = $2 AND load_id IS NOT NULL))`;
      }
      const r2q = await query(
        `SELECT l.*, d.name AS driver_name, d.truck_number AS driver_truck
           FROM loads l JOIN drivers d ON d.id = l.driver_id
          WHERE l.load_date < $1 AND l.progress <> 'returned' ${scopeSql2}
          ORDER BY l.load_date DESC, l.id DESC LIMIT 50`,
        params2
      );
      openEarlier = await buildStories(r2q.rows);
    }
    res.render('stories', {
      stories, openEarlier,
      loadsById: Object.fromEntries(r.rows.map(l => [l.id, l])),
      weekISO: wsISO, weekEndISO: weISO,
      prevWeek: toISODate(addDays(wsDate, -7)), nextWeek: toISODate(addDays(wsDate, 7)),
      isAdmin: isAdmin(req), notice: req.query.notice || null,
      fmtDate, money, PROGRESS_LABELS,
    });
  } catch (e) {
    console.error('stories list failed:', e);
    return res.status(500).send('Stories failed to load. Please try again.');
  }
});

// ---- 3. Exception tray ---------------------------------------------
async function loadTxnRow(id) {
  const r = await query(
    `SELECT tr.*, d.name AS driver_name, l.job_type AS load_job_type,
            l.delivered_on AS load_delivered_on, l.evidence_waived AS load_evidence_waived,
            l.container_no AS load_container
       FROM transactions tr
       JOIN drivers d ON d.id = tr.driver_id
       LEFT JOIN loads l ON l.id = tr.load_id
      WHERE tr.id = $1`,
    [id]
  );
  return r.rows[0] || null;
}

// Does this transaction's evidence gate pass RIGHT NOW? Mirrors
// routes/transactions.js gatePasses (the two must agree).
async function gatePasses(txn) {
  const stage = gateStageFor(sync.rowToTxn(txn), txn.load_job_type || 'standard');
  if (stage === 'none') return true;
  if (stage === 'memo') return false;
  if (stage === 'photo') {
    if (txn.source === 'prepull') {
      const r = await query('SELECT photo_data IS NOT NULL AS has_photo FROM prepulls WHERE id = $1', [txn.prepull_id]);
      return !!(r.rows.length && r.rows[0].has_photo);
    }
    return false;
  }
  if (!txn.load_id) return false;
  if (txn.load_evidence_waived) return true;
  const r = await query(
    'SELECT COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = $2',
    [txn.load_id, stage]
  );
  return parseInt(r.rows[0].n, 10) > 0;
}

async function logTxnChange(txn, field, newValue, username) {
  if (!txn.load_id) return;
  try {
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [txn.load_id, username, field, txn.confirm_state || '', newValue]
    );
  } catch (e) { console.error('tray change log failed:', e.message); }
}

function trayNotice(res, msg) {
  return res.redirect('/stories/exceptions?notice=' + encodeURIComponent(msg));
}

router.get('/exceptions', requireLogin, requireAdmin, async (req, res) => {
  let open = [], unevidenced = [], manual = [], drivers = [], error = null;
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
        ...t, driver_name: r.driver_name, total: T.transactionTotal(t),
        ageDays: Math.max(0, Math.round((today - since) / 86400000)),
      };
    });
    const unRes = await query(
      `SELECT tr.*, d.name AS driver_name, l.job_type AS load_job_type
         FROM transactions tr
         JOIN drivers d ON d.id = tr.driver_id
         LEFT JOIN loads l ON l.id = tr.load_id
        WHERE tr.status = 'counted' AND tr.confirm_state = 'unconfirmed'
        ORDER BY tr.txn_date DESC NULLS LAST, tr.id DESC LIMIT 200`
    );
    unevidenced = unRes.rows.map(r => {
      const t = sync.rowToTxn(r);
      const stage = gateStageFor(t, r.load_job_type || 'standard');
      return {
        ...t, driver_name: r.driver_name, total: T.transactionTotal(t),
        gateStage: stage, gateLabel: GATE_LABELS[stage] || '',
      };
    });
    const manRes = await query(
      `SELECT tr.*, d.name AS driver_name FROM transactions tr
         JOIN drivers d ON d.id = tr.driver_id
        WHERE tr.source = 'manual' ORDER BY tr.id DESC LIMIT 50`
    );
    manual = manRes.rows.map(r => ({ ...sync.rowToTxn(r), driver_name: r.driver_name, total: T.transactionTotal(r) }));
    drivers = (await query('SELECT * FROM drivers ORDER BY name')).rows;
  } catch (e) {
    console.error('exception tray failed:', e.message);
    error = 'The transactions table is not available yet. (' + e.message + ')';
  }
  res.render('story-exceptions', {
    open, unevidenced, manual, drivers, error,
    notice: req.query.notice || null,
    fmtDate, money, isAdmin: true,
  });
});

// Manual exception entry (admin, memo REQUIRED): the only manual
// money entry in the story system — an amount that no event chain
// produced (a correction, a one-off agreement). It is born
// memo-closed: the memo IS its evidence, and it stays on the tray's
// record list forever.
router.post('/exceptions/manual', requireLogin, requireAdmin, async (req, res) => {
  try {
    const driverId = parseInt(req.body.driver_id, 10);
    const amount = num(req.body.amount);
    const memo = (req.body.memo || '').trim();
    const dateISO = /^\d{4}-\d{2}-\d{2}$/.test(req.body.entry_date || '') ? req.body.entry_date : toISODate(new Date());
    if (!driverId) return trayNotice(res, 'Pick the driver the entry belongs to — nothing was saved.');
    if (!(amount > 0)) return trayNotice(res, 'Enter an amount above $0 — nothing was saved.');
    if (!memo) return trayNotice(res, 'A manual entry needs a memo stating the facts — nothing was saved.');
    await query(
      `INSERT INTO transactions
         (load_id, prepull_id, source, type, container_no, driver_id, truck_number, delivery,
          txn_date, week_start, rate, status, confirm_state, confirm_memo, confirmed_by, confirmed_at)
       VALUES (NULL, NULL, 'manual', 'manual', $1, $2, $3, $4, $5, $6, $7, 'counted', 'memo_closed', $8, $9, NOW())`,
      [(req.body.container_no || '').trim().toUpperCase() || null, driverId,
       (req.body.truck_number || '').trim() || null, (req.body.description || '').trim() || null,
       dateISO, T.sundayOf(dateISO), amount, memo, req.session.user.username]
    );
    return trayNotice(res, 'Manual entry recorded with its memo.');
  } catch (e) {
    console.error('manual exception entry failed:', e.message);
    return trayNotice(res, 'Manual entry failed: ' + e.message);
  }
});

// Tray confirm: the piece's own evidence must be on file (the same
// gate the auto-confirm pass applies — a tray confirm exists for
// the rows that predate the pass or whose evidence landed outside
// the sync's view). Standalone pieces confirm with a memo.
router.post('/exceptions/:txnId/confirm', requireLogin, requireAdmin, async (req, res) => {
  try {
    const txn = await loadTxnRow(req.params.txnId);
    if (!txn) return trayNotice(res, 'Transaction not found.');
    if (txn.confirm_state !== 'unconfirmed') return trayNotice(res, 'That transaction is already ' + txn.confirm_state + '.');
    if (txn.type === 'closing' && txn.status === 'pending') {
      return trayNotice(res, 'That closing is still open — the empty has not returned. Close it with a memo if the facts are known, or wait for the return.');
    }
    const stage = gateStageFor(sync.rowToTxn(txn), txn.load_job_type || 'standard');
    if (stage === 'memo') {
      const memo = (req.body.confirm_memo || '').trim();
      if (!memo) return trayNotice(res, 'A standalone job confirms with a memo — write the basis in the memo box.');
      await query(
        `UPDATE transactions SET confirm_state = 'memo_closed', confirm_memo = $2,
                confirmed_by = $3, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [txn.id, memo, req.session.user.username]
      );
      await logTxnChange(txn, 'txn_confirm', 'standalone memo: ' + memo, req.session.user.username);
      return trayNotice(res, 'Confirmed with memo.');
    }
    if (!(await gatePasses(txn))) {
      return trayNotice(res, 'Cannot confirm — the ' + (GATE_LABELS[stage] || 'evidence') + ' is not on file for this transaction. Its own evidence is its gate.');
    }
    await query(
      `UPDATE transactions SET confirm_state = 'confirmed',
              confirmed_by = $2, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [txn.id, req.session.user.username]
    );
    await logTxnChange(txn, 'txn_confirm', txn.type + ' confirmed', req.session.user.username);
    return trayNotice(res, 'Confirmed.');
  } catch (e) {
    console.error('tray confirm failed:', e.message);
    return trayNotice(res, 'Confirm failed: ' + e.message);
  }
});

// Tray memo-close: an open closing whose empty will never return,
// or any unconfirmed piece the owner closes on the facts as known.
// The memo is required and stays on the record; a closing's money
// releases in the close week (lib/transactions applyMemoClose).
router.post('/exceptions/:txnId/memo-close', requireLogin, requireAdmin, async (req, res) => {
  try {
    const txn = await loadTxnRow(req.params.txnId);
    if (!txn) return trayNotice(res, 'Transaction not found.');
    const memo = (req.body.confirm_memo || '').trim();
    if (!memo) return trayNotice(res, 'A memo stating the facts is required to close without the return/evidence.');
    const t = sync.rowToTxn(txn);
    if (T.isOrphanClosing(t)) {
      const closed = T.applyMemoClose(t, { memo, by: req.session.user.username, dateISO: toISODate(new Date()) });
      await query(
        `UPDATE transactions SET status = 'counted', txn_date = $2, week_start = $3,
                confirm_state = 'memo_closed', confirm_memo = $4,
                confirmed_by = $5, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [txn.id, closed.txn_date, closed.week_start, closed.confirm_memo, closed.confirmed_by]
      );
      await logTxnChange(txn, 'txn_memo_close', 'closing memo-closed: ' + memo, req.session.user.username);
      return trayNotice(res, 'Closing memo-closed — its money counts this week, memo on the record.');
    }
    if (txn.confirm_state !== 'unconfirmed') return trayNotice(res, 'That transaction is already ' + txn.confirm_state + '.');
    await query(
      `UPDATE transactions SET confirm_state = 'memo_closed', confirm_memo = $2,
              confirmed_by = $3, confirmed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [txn.id, memo, req.session.user.username]
    );
    await logTxnChange(txn, 'txn_memo_close', txn.type + ' memo-closed: ' + memo, req.session.user.username);
    return trayNotice(res, 'Memo-closed.');
  } catch (e) {
    console.error('tray memo-close failed:', e.message);
    return trayNotice(res, 'Memo-close failed: ' + e.message);
  }
});

// ---- 2. Story detail (the only action surface) --------------------
router.get('/:id', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const r = await query(
      `SELECT l.*, d.name AS driver_name, d.truck_number AS driver_truck
         FROM loads l JOIN drivers d ON d.id = l.driver_id WHERE l.id = $1`,
      [req.params.id]
    );
    if (!r.rows.length) return res.redirect('/stories');
    const load = r.rows[0];
    if (scope && !(await driverMaySee(scope, load))) return res.status(403).send('Forbidden.');
    const evMap = await evidenceSummary([load.id]);
    const txnMap = await txnsForLoads([load.id]);
    const story = buildStory(load, evMap[load.id], txnMap[load.id] || [], actorNames(load, txnMap[load.id] || []), toISODate(new Date()));
    const changes = (await query(
      'SELECT changed_by, field, old_value, new_value, created_at FROM load_changes WHERE load_id = $1 ORDER BY id DESC LIMIT 30',
      [load.id]
    )).rows;
    const drivers = (await query('SELECT * FROM drivers ORDER BY name')).rows;
    const apptTime = load.appointment
      ? (() => { const d = new Date(load.appointment); const p = n => String(n).padStart(2, '0'); return p(d.getHours()) + ':' + p(d.getMinutes()); })()
      : '';
    res.render('story-detail', {
      load, story, changes, drivers, trucks: await truckList(), apptTime,
      evidenceItems: (evMap[load.id] && evMap[load.id].items) || [],
      isAdmin: isAdmin(req),
      canAct: !scope || scope === load.driver_id,
      notice: req.query.notice || null,
      fmtDate, money, num, PROGRESS_LABELS,
    });
  } catch (e) {
    console.error('story detail failed:', e);
    return res.status(500).send('Story failed to load. Please try again.');
  }
});


module.exports = router;
