// Transaction layer — DB sync (TRANSACTION-SPLIT model, 2026-12-06).
//
// Transactions are DERIVED from loads and prepulls rows by the pure
// functions in lib/transactions.js and synced here by upsert, so
// re-running sync (page hooks, retries, the admin resync) can never
// duplicate or drift. All week math happens in the pure lib — this
// module only moves rows (the 2026-11-28 rule: keep portal SQL
// simple, no date arithmetic inside INSERT...SELECT).
//
// Sync rules that protect the record:
//  - A row with manually_edited = TRUE keeps its money; sync still
//    refreshes its dates/status from the load (a corrected return
//    date must move even an edited transaction's week).
//  - A row already confirmed / memo-closed keeps its confirm_state,
//    memo and confirmer; sync never un-confirms.
//  - A memo-closed closing keeps status 'counted' even if the load
//    later shows a return (the admin's close is the record).
//  - Dedupe (the transaction-model §9(b) warning): when an approved
//    prepulls row matches a load-derived load_out/empty_return
//    piece (same container, same kind, prepull.load_id = the load
//    or the load's container matches), the piece is credited to the
//    prepull driver via the load sync's returner/picker resolution
//    and NO separate prepull transaction is created for that work.
//    Prepull rows with no matching load piece (work for a load the
//    model does not describe — e.g. delivered before the sync era)
//    DO get their own transaction.
//
// TXN_SYNC_START: the first week the layer describes live. Set at
// deploy time to the Sunday of the first full week after deploy
// (BUILD.md decision 6 — sealed and already-settled weeks never
// recompute). Loads delivered before it produce no transactions.
const { query } = require('../db');
const T = require('./transactions');
const { fmtDate } = require('./helpers');

const TXN_SYNC_START = '2026-12-06'; // <-- SET AT DEPLOY: Sunday of first full week after deploy

const CARVE_KEYS = ['rate', 'return_fee', 'prepull', 'reefer', 'overweight', 'fsc', 'yard_fee'];
const MONEY_KEYS = ['rate', 'return_fee', 'prepull', 'reefer', 'detention', 'overweight', 'fsc', 'yard_fee'];

// DB row -> the pure lib's transaction shape (carve re-nested).
function rowToTxn(r) {
  if (!r) return null;
  const t = { ...r };
  t.carve = {};
  for (const k of CARVE_KEYS) { t.carve[k] = parseFloat(r['carve_' + k] || 0); delete t['carve_' + k]; }
  for (const k of MONEY_KEYS) t[k] = parseFloat(r[k] || 0);
  t.help_ins = parseFloat(r.help_ins || 0);
  t.txn_date = fmtDate(r.txn_date) || null;
  t.week_start = fmtDate(r.week_start) || null;
  t.pending = r.status === 'pending';
  return t;
}

function txnParams(t) {
  const carve = t.carve || {};
  return [
    t.load_id != null ? t.load_id : null,
    t.prepull_id != null ? t.prepull_id : null,
    t.source, t.type, t.container_no || null, t.driver_id, t.truck_number || null,
    t.delivery || null, t.txn_date || null, t.week_start || null,
    ...MONEY_KEYS.map(k => T.num(t[k])),
    ...CARVE_KEYS.map(k => T.num(carve[k])),
    T.num(t.help_ins), t.status,
  ];
}
const INSERT_SQL = `INSERT INTO transactions
  (load_id, prepull_id, source, type, container_no, driver_id, truck_number, delivery,
   txn_date, week_start, rate, return_fee, prepull, reefer, detention, overweight, fsc, yard_fee,
   carve_rate, carve_return_fee, carve_prepull, carve_reefer, carve_overweight, carve_fsc, carve_yard_fee,
   help_ins, status)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
  RETURNING id`;
// prepull_id=$2 is in both SET lists on purpose (fix, 2026-12-24):
// upsertTxn passes the prepull id as $2, and a parameter the query
// never references has no inferable type — PostgreSQL rejects the
// statement ("could not determine data type of parameter $2"), so
// EVERY sync update of an existing transaction row used to fail
// silently (safeSyncLoadById only logs it). Writing the column
// (same value the row already carries) gives $2 a typed home.
const UPDATE_MONEY_SQL = `UPDATE transactions SET
   prepull_id=$2, container_no=$3, driver_id=$4, truck_number=$5, delivery=$6, txn_date=$7, week_start=$8,
   rate=$9, return_fee=$10, prepull=$11, reefer=$12, detention=$13, overweight=$14, fsc=$15, yard_fee=$16,
   carve_rate=$17, carve_return_fee=$18, carve_prepull=$19, carve_reefer=$20, carve_overweight=$21,
   carve_fsc=$22, carve_yard_fee=$23, help_ins=$24, status=$25, updated_at=NOW()
  WHERE id=$1 AND confirm_state <> 'memo_closed'`;
const UPDATE_DATES_SQL = `UPDATE transactions SET
   prepull_id=$2, container_no=$3, driver_id=$4, truck_number=$5, delivery=$6, txn_date=$7, week_start=$8,
   status=$25, updated_at=NOW()
  WHERE id=$1 AND confirm_state <> 'memo_closed'`;

async function upsertTxn(t, keyWhere, keyParams) {
  const existing = (await query(`SELECT * FROM transactions WHERE ${keyWhere}`, keyParams)).rows[0];
  const p = txnParams(t);
  if (!existing) {
    const ins = await query(INSERT_SQL, p);
    return ins.rows[0].id;
  }
  // A memo-closed row is the admin's record — sync leaves it alone.
  if (existing.confirm_state === 'memo_closed') return existing.id;
  const updParams = [existing.id, p[1], p[4], p[5], p[6], p[7], p[8], p[9],
    p[10], p[11], p[12], p[13], p[14], p[15], p[16], p[17],
    p[18], p[19], p[20], p[21], p[22], p[23], p[24], p[25], p[26]];
  // Manually edited money is Eric's — refresh dates/status only.
  await query(existing.manually_edited ? UPDATE_DATES_SQL : UPDATE_MONEY_SQL, updParams);
  return existing.id;
}

// Who actually did a load's pieces, when it was not the load's own
// driver: the latest approved prepulls row for the container/kind.
async function pieceDriver(load, kind) {
  if (!load.container_no) return null;
  const r = await query(
    `SELECT driver_id FROM prepulls
      WHERE UPPER(container_no) = $1 AND kind = $2 AND status = 'approved' AND driver_id <> $3
      ORDER BY work_date DESC, id DESC LIMIT 1`,
    [String(load.container_no).toUpperCase(), kind, load.driver_id]
  );
  return r.rows.length ? r.rows[0].driver_id : null;
}

// Who filed an event's evidence, as a driver: the earliest
// evidence row for the stage names its uploader (uploaded_by is a
// username; users.driver_id maps it to a driver). An admin upload
// resolves to null — the admin files paper FOR drivers, so the
// actor falls back to the prepull record / the load's driver.
// (Story v2, 2026-12-12: an event's money names the driver who
// actually did the event — the breakdown handover needs no load
// reassignment because the POD's filer IS the deliverer.)
async function evidenceActor(load, stage) {
  if (!load || !load.id) return null;
  const r = await query(
    `SELECT u.driver_id FROM load_evidence e
       JOIN users u ON u.username = e.uploaded_by
      WHERE e.load_id = $1 AND e.stage = $2 AND u.driver_id IS NOT NULL
      ORDER BY e.created_at, e.id LIMIT 1`,
    [load.id, stage]
  );
  return r.rows.length ? r.rows[0].driver_id : null;
}

// Click actor (2026-12-24): the load-out / empty-in CLICKS write no
// evidence row — the click itself is the record, logged in
// load_changes ("picked — load-out confirmed by click" /
// "returned — empty-in confirmed by click", changed_by = the
// clicker's username). Since Eric's Dec 14 ruling pays the closing
// half to whoever actually returned the empty, the clicker must be
// resolvable as the piece actor or cross-driver returns would
// silently pay the load's driver.
async function clickActor(load, stage) {
  if (!load || !load.id) return null;
  const prefix = stage === 'load_out' || stage === 'load_in' ? 'picked'
    : stage === 'empty_in' || stage === 'empty_out' ? 'returned' : null;
  if (!prefix) return null;
  const r = await query(
    `SELECT u.driver_id FROM load_changes c
       JOIN users u ON u.username = c.changed_by
      WHERE c.load_id = $1 AND c.field = 'progress'
        AND c.new_value LIKE $2 AND u.driver_id IS NOT NULL
      ORDER BY c.created_at, c.id LIMIT 1`,
    [load.id, prefix + ' %confirmed by click%']
  );
  return r.rows.length ? r.rows[0].driver_id : null;
}

// ---- Auto-confirm (Story v2, 2026-12-12) --------------------------
// Eric's unified rule: click = mark, evidence = confirm. A click
// (load-out / empty-in) moves the load's progress — the mark — but
// money confirms only when the event's evidence is on file. This
// pass runs at the end of every load sync (every evidence upload,
// click and edit already funnels through safeSyncLoadById) and
// confirms each still-unconfirmed transaction whose OWN evidence
// gate now passes. It never un-confirms, never touches a
// memo-closed row, and a failure only logs — sync must never break
// the request that triggered it.
async function autoConfirmLoadTxns(load) {
  try {
    if (!load || !load.id) return 0;
    const rows = (await query(
      "SELECT * FROM transactions WHERE load_id = $1 AND source = 'load' AND confirm_state = 'unconfirmed'",
      [load.id]
    )).rows;
    if (!rows.length) return 0;
    const cnt = await query(
      'SELECT stage, COUNT(*) AS n FROM load_evidence WHERE load_id = $1 GROUP BY stage',
      [load.id]
    );
    const have = {};
    cnt.rows.forEach(r => { have[r.stage] = parseInt(r.n, 10); });
    const jt = load.job_type || 'standard';
    let n = 0;
    for (const row of rows) {
      const t = rowToTxn(row);
      const gate = T.confirmGate(t);
      if (gate === 'memo') continue; // standalone jobs confirm by memo only
      let pass = false;
      if (gate === 'none') {
        // Simplification (Eric, 2026-12-24): load-out, empty-return
        // and the closing half carry no paper gate — the click is
        // the record. A piece confirms as soon as it counts (the
        // closing / empty-return pieces count only once the return
        // click lands, so "counted" IS the return having happened).
        pass = t.status === 'counted';
      } else if (load.evidence_waived) {
        pass = true; // legacy rows: the owner's waiver stands in for the paper
      } else {
        // The one remaining paper gate: the delivery piece needs
        // its POD (gate 'pod').
        pass = (have[gate] || 0) > 0;
      }
      if (!pass) continue;
      const upd = await query(
        `UPDATE transactions SET confirm_state = 'confirmed', confirmed_by = 'evidence:auto',
                confirmed_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND confirm_state = 'unconfirmed' RETURNING id`,
        [row.id]
      );
      if (upd.rows.length) {
        n++;
        try {
          await query(
            'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
            [load.id, 'evidence:auto', 'txn_confirm', 'unconfirmed', t.type + ' confirmed (evidence on file)']
          );
        } catch (e) { /* the confirm stands even if the log write fails */ }
      }
    }
    return n;
  } catch (e) {
    console.error('txn auto-confirm (load ' + (load && load.id) + ') failed:', e.message);
    return 0;
  }
}

async function syncLoadTransactions(load) {
  const jt = load.job_type || 'standard';
  // Piece actors: an approved prepull row is the explicit record of
  // cross-driver work and wins; otherwise the evidence filer; the
  // load's own driver is the fallback (pieceDriver/evidenceActor
  // return null and splitLoadTransactions defaults to the load).
  const returnerId = (await pieceDriver(load, 'empty_return'))
    || (await evidenceActor(load, jt === 'in_out_empty' ? 'empty_out' : 'empty_in'))
    || (await clickActor(load, jt === 'in_out_empty' ? 'empty_out' : 'empty_in'));
  const pickerId = (await pieceDriver(load, 'load_out'))
    || (await evidenceActor(load, jt === 'in_out_empty' ? 'load_in' : 'load_out'))
    || (await clickActor(load, jt === 'in_out_empty' ? 'load_in' : 'load_out'));
  const delivererId = await evidenceActor(load, 'pod');
  const txns = T.splitLoadTransactions(load, { eraStart: TXN_SYNC_START, returnerId, pickerId, delivererId });
  let n = 0;
  for (const t of txns) {
    await upsertTxn(t, "load_id = $1 AND type = $2 AND source = 'load'", [t.load_id, t.type]);
    n++;
  }
  // A load that fell out of the model (e.g. progress moved back)
  // leaves no stale pieces behind — except rows a human has touched
  // (confirmed / memo-closed / manually edited stay as the record).
  const keepTypes = txns.map(t => `'${t.type}'`).join(',') || "''";
  await query(
    `DELETE FROM transactions
      WHERE load_id = $1 AND source = 'load' AND type NOT IN (${keepTypes})
        AND confirm_state = 'unconfirmed' AND manually_edited = FALSE`,
    [load.id]
  );
  // Evidence may have arrived with this very change (a POD upload
  // advances the load, then syncs): confirm whatever now passes.
  await autoConfirmLoadTxns(load);
  return n;
}

async function syncPrepullTransaction(row) {
  const txns = T.splitPrepullTransaction(row);
  let n = 0;
  for (const t of txns) {
    // Dedupe: a load-derived piece already covers this work when the
    // prepull row names the load, or a load with this container has
    // a derived piece of the same type (see module header).
    let covered = false;
    if (t.load_id != null) {
      const r = await query(
        "SELECT id FROM transactions WHERE load_id = $1 AND type = $2 AND source = 'load'",
        [t.load_id, t.type]
      );
      covered = r.rows.length > 0;
    }
    if (!covered && t.container_no) {
      const r = await query(
        `SELECT tr.id FROM transactions tr JOIN loads l ON l.id = tr.load_id
          WHERE UPPER(l.container_no) = $1 AND tr.type = $2 AND tr.source = 'load' LIMIT 1`,
        [String(t.container_no).toUpperCase(), t.type]
      );
      covered = r.rows.length > 0;
    }
    if (covered) continue;
    const id = await upsertTxn(t, "prepull_id = $1 AND type = $2 AND source = 'prepull'", [t.prepull_id, t.type]);
    // A prepull's gate is its terminal ticket photo — and a photo is
    // REQUIRED at submission, so an approved prepull's piece
    // confirms as soon as the photo is on file (story v2 rule:
    // evidence confirms, automatically).
    if (id && row.photo_data) {
      try {
        await query(
          `UPDATE transactions SET confirm_state = 'confirmed', confirmed_by = 'evidence:auto',
                  confirmed_at = NOW(), updated_at = NOW()
            WHERE id = $1 AND confirm_state = 'unconfirmed'`,
          [id]
        );
      } catch (e) { console.error('prepull txn auto-confirm failed:', e.message); }
    }
    n++;
  }
  return n;
}

// Safe wrappers for route hooks: a sync failure must NEVER break
// the request that triggered it (Nov 23 lesson — an unguarded throw
// in a hot path kills the process). They log and return false.
async function safeSyncLoadById(loadId) {
  try {
    const r = await query('SELECT * FROM loads WHERE id = $1', [loadId]);
    if (!r.rows.length) return false;
    await syncLoadTransactions(r.rows[0]);
    return true;
  } catch (e) {
    console.error('txn sync (load ' + loadId + ') failed:', e.message);
    return false;
  }
}

async function safeSyncPrepullById(prepullId) {
  try {
    const r = await query('SELECT * FROM prepulls WHERE id = $1', [prepullId]);
    if (!r.rows.length) return false;
    await syncPrepullTransaction(r.rows[0]);
    return true;
  } catch (e) {
    console.error('txn sync (prepull ' + prepullId + ') failed:', e.message);
    return false;
  }
}

// Backfill / resync: every load delivered in the sync era, plus
// every approved prepull in it. Idempotent by construction.
async function syncAllEligible() {
  const loads = (await query(
    `SELECT * FROM loads WHERE COALESCE(delivered_on, load_date) >= $1
       OR progress IN ('picked','delivered','returned') AND load_date >= $1
     ORDER BY id`, [TXN_SYNC_START]
  )).rows;
  let loadCount = 0, txnCount = 0;
  for (const l of loads) { txnCount += await syncLoadTransactions(l); loadCount++; }
  const pps = (await query(
    "SELECT * FROM prepulls WHERE status = 'approved' AND work_date >= $1 ORDER BY id",
    [TXN_SYNC_START]
  )).rows;
  let ppCount = 0;
  for (const p of pps) { ppCount += await syncPrepullTransaction(p); }
  return { loads: loadCount, transactions: txnCount, prepullTxns: ppCount };
}

module.exports = {
  TXN_SYNC_START, rowToTxn,
  syncLoadTransactions, syncPrepullTransaction,
  safeSyncLoadById, safeSyncPrepullById, syncAllEligible,
  autoConfirmLoadTxns, evidenceActor,
};
