// Loads: create / edit / delete / list.
// Only CONFIRMED loads count in settlement. List between two dates,
// newest first, optionally per driver. Drivers see only their own loads.
// Includes ticket-photo OCR: a POD / gate in-out ticket photo is run
// through Tesseract.js (optional dependency) and the extracted values
// prefill the entry form as SUGGESTIONS ONLY — a human must confirm
// before saving. If OCR is unavailable, the photo is still attached and
// the form is filled in manually.
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const { query } = require('../db');
const {
  requireLogin, requireAdmin, scopedDriverId, num, fmtDate, isAdmin, nextProgress,
  weekStart, weekEnd, toISODate, addDays, loadTotal,
} = require('../lib/helpers');
const { matchLane } = require('../lib/rates');
const { parseEIR, judgeOverweight } = require('../lib/eir');
const { parseDispatchText, splitDeliveryLine } = require('../lib/dispatch');

// Transaction layer (TRANSACTION-SPLIT, 2026-12-06): after a load's
// money, dates or progress change, its transactions are re-derived
// by the sync. The sync is fenced: a failure only logs — it must
// never break the request that triggered it (Nov 23 lesson).
let txnSync = null;
try { txnSync = require('../lib/transactions-sync'); }
catch (e) { console.error('transactions-sync unavailable:', e.message); }
async function safeSyncLoad(id) {
  if (!txnSync || !id) return;
  try { await txnSync.safeSyncLoadById(id); }
  catch (e) { console.error('txn sync hook failed:', e.message); }
}
async function safeSyncPrepull(id) {
  if (!txnSync || !id) return;
  try { await txnSync.safeSyncPrepullById(id); }
  catch (e) { console.error('txn prepull sync hook failed:', e.message); }
}

const router = express.Router();

// Driver/truck split (Eric, 2026-11-23): each record names its truck,
// frozen at entry time. drivers.truck_number is only the driver's
// CURRENT assignment (form default). Truck choices come from the
// registered trucks only — never free-typed.
const normTruck = (s) => String(s || '').trim().replace(/^#/, '');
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
async function defaultTruck(driverId) {
  if (!driverId) return '';
  const r = await query('SELECT truck_number FROM drivers WHERE id = $1', [driverId]);
  return r.rows.length ? normTruck(r.rows[0].truck_number) : '';
}

const imageFilter = (req, file, cb) => {
  if (/^image\//.test(file.mimetype)) cb(null, true);
  else cb(new Error('Only image files are accepted.'));
};

const upload = multer({
  dest: path.join(__dirname, '..', 'uploads', 'tickets'),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: imageFilter,
});

// Evidence photos are kept in the database (durable across redeploys),
// so uploads for evidence use memory storage.
const uploadMem = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: imageFilter,
});

// ---- OCR text parsing (best-effort regex extraction) ----
function parseTicketText(text) {
  const t = (text || '').replace(/\r/g, '\n');
  const out = { container_no: '', bol_ref: '', return_location: '', pickup: '', delivery: '', appointment: '' };

  // Container #: ISO format, 4 letters + 7 digits (e.g. MSKU3613700).
  // OCR often returns mixed case, so match case-insensitively and normalize.
  const cont = t.match(/\b([A-Za-z]{4}\s?\d{7})\b/);
  if (cont) out.container_no = cont[1].replace(/\s/g, '').toUpperCase();

  // BOL / reference: a 6-8 digit number near REF / BOL / Booking / Reference
  const ref = t.match(/(?:REF(?:ERENCE)?|BOL|BOOKING|B\/L)\s*[:#.]?\s*([A-Z0-9-]{5,12})/i)
    || t.match(/\b(\d{7})\b/);
  if (ref) out.bol_ref = ref[1];

  // Empty return location: line after "Return" / "Empty Return" / "Off-hire".
  // On GPA tickets that line often carries the container number itself —
  // strip container tokens and labels so a bare number never lands here.
  const ret = t.match(/(?:EMPTY\s*RETURN|RETURN\s*(?:TO|LOCATION)|OFF[-\s]?HIRE)\s*[:#.]?\s*(.+)/i);
  if (ret) {
    out.return_location = ret[1]
      .replace(/[A-Za-z]{4}\s?\d{7}/g, '')
      .replace(/CONTAINER\s*#?/gi, '')
      .trim().slice(0, 200);
  }

  const pick = t.match(/PICK[-\s]?UP\s*[:#.]?\s*(.+)/i);
  if (pick) out.pickup = pick[1].trim().slice(0, 200);
  const del = t.match(/(?:DELIVER(?:Y)?|DROP[-\s]?OFF)\s*[:#.]?\s*(.+)/i);
  if (del) out.delivery = del[1].trim().slice(0, 200);

  // Appointment: date + time, e.g. 11/15/2026 10:30 AM or 2026-11-15 10:30
  const appt = t.match(/(\d{1,2}\/\d{1,2}\/\d{2,4}\s+\d{1,2}:\d{2}\s*(?:AM|PM)?)/i)
    || t.match(/(\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2})/);
  if (appt) out.appointment = appt[1];

  return out;
}

// Convert an OCR appointment string ("11/15/2026 10:30 AM") into the
// value a datetime-local input understands ("2026-11-15T10:30").
function apptForInput(s) {
  if (!s) return '';
  const m = String(s).match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (m) {
    let y = m[3].length === 2 ? '20' + m[3] : m[3];
    let h = parseInt(m[4], 10);
    if (m[6] && /PM/i.test(m[6]) && h < 12) h += 12;
    if (m[6] && /AM/i.test(m[6]) && h === 12) h = 0;
    const p = (n) => String(n).padStart(2, '0');
    return `${y}-${p(m[1])}-${p(m[2])}T${p(h)}:${m[5]}`;
  }
  const iso = String(s).match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})/);
  if (iso) return iso[1] + 'T' + iso[2];
  return '';
}

const { spawn } = require('child_process');

// OCR runs in a SEPARATE child process (lib/ocr-worker.js) so that a
// tesseract worker failure can never crash the main server. Any failure
// (crash, timeout, missing language data) resolves as { ok: false } and
// the caller falls back to manual entry with the photo attached.
function ocrImage(filePath) {
  const startedAt = Date.now();
  console.log('[ocr] ' + new Date(startedAt).toISOString() + ' start file=' + path.basename(filePath));
  return new Promise((resolve) => {
    const worker = path.join(__dirname, '..', 'lib', 'ocr-worker.js');
    const child = spawn(process.execPath, [worker, filePath], { timeout: 60000 });
    let out = '';
    let err = '';
    let settled = false;
    const done = (ok, text) => {
      if (settled) return;
      settled = true;
      console.log('[ocr] ' + new Date().toISOString() + ' done ok=' + ok
        + ' ms=' + (Date.now() - startedAt) + ' chars=' + (text ? text.length : 0));
      resolve({ text, ok });
    };
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => done(false, ''));
    child.on('close', (code) => {
      if (code === 0) {
        try {
          const parsed = JSON.parse(out);
          return done(true, parsed.text || '');
        } catch (e) {
          return done(false, '');
        }
      }
      console.error('[ocr] worker failed:', String(err).slice(0, 300));
      return done(false, '');
    });
    // Backstop in case the spawn timeout does not fire.
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) {}
      done(false, '');
    }, 65000).unref();
  });
}

// ---- Round 2 helpers: evidence, change log, settlement lock ----

// ---- OCR pre-resize (Eric, 2026-12-31) -----------------------------
// The Dec 31 out-of-memory restart: this instance has 512 MB, and
// Tesseract chewing a full-resolution phone photo (4000+ px) is the
// fattest single input the server ever takes — the order-photo path
// (POST /loads/ocr) was in use one minute after that restart. So OCR
// always runs on a downscaled COPY (long edge capped at 2000 px —
// plenty for print on tickets and order captures). The stored photo
// is never touched: saveEvidence inserts the original buffer, and the
// order-photo path OCRs a buffer read from the untouched ticket file.
// jimp is pure JS (no native build to break the Render deploy) and is
// required lazily: if it is missing, or a resize throws, OCR falls
// back to the original bytes — exactly the old behavior.
let Jimp = null;
try { Jimp = require('jimp'); }
catch (e) { console.error('[ocr] jimp unavailable — OCR resize off:', e.message); }

const OCR_MAX_EDGE = 2000;
async function resizeForOcr(buffer) {
  if (!Jimp || !buffer || !buffer.length) return buffer;
  try {
    const img = await Jimp.read(buffer);
    const w = img.getWidth();
    const h = img.getHeight();
    if (Math.max(w, h) <= OCR_MAX_EDGE) return buffer;
    if (w >= h) img.resize(OCR_MAX_EDGE, Jimp.AUTO);
    else img.resize(Jimp.AUTO, OCR_MAX_EDGE);
    const out = await img.quality(80).getBufferAsync(Jimp.MIME_JPEG);
    console.log('[ocr] ' + new Date().toISOString() + ' resized ' + w + 'x' + h
      + ' (' + buffer.length + ' B) -> ' + img.getWidth() + 'x' + img.getHeight()
      + ' (' + out.length + ' B)');
    return out;
  } catch (e) {
    console.error('[ocr] resize failed — OCR on the original:', e.message);
    return buffer;
  }
}

// OCR a photo held in memory (evidence uploads): spill to a temp file
// for the worker process, then clean up. The temp file holds the
// resized copy (see above) — the caller's original buffer is what
// gets stored, untouched.
async function ocrBuffer(buffer) {
  const tmp = path.join(os.tmpdir(), 'eir-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.img');
  try {
    fs.writeFileSync(tmp, await resizeForOcr(buffer));
    return await ocrImage(tmp);
  } finally {
    fs.unlink(tmp, () => {});
  }
}

// Save one evidence photo for a load: bytes into the DB + OCR + EIR parse.
// Returns the parsed EIR fields (possibly all-empty when OCR failed).
// Appointment is TIME ONLY (Eric, 2026-11-14): the load already has a
// date, so the driver never picks a date twice. The stored timestamp
// is the load's date + this time.
function apptTimeForInput(s) {
  if (!s) return '';
  const d = new Date(s);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function apptFromParts(loadDate, timeStr) {
  if (!loadDate || !timeStr) return null;
  const d = new Date(loadDate + 'T' + timeStr + ':00');
  return isNaN(d) ? null : d;
}

async function saveEvidence(loadId, stage, file, username) {
  let extracted = null;
  let ocrText = null;
  if (file && file.buffer) {
    console.log('[evidence] ' + new Date().toISOString() + ' upload load=' + loadId
      + ' stage=' + stage + ' bytes=' + file.buffer.length + ' by=' + (username || ''));
    const { text, ok } = await ocrBuffer(file.buffer);
    if (ok) {
      ocrText = text;
      extracted = parseEIR(text);
    }
  }
  const r = await query(
    `INSERT INTO load_evidence (load_id, stage, photo_data, mime_type, ocr_text, extracted, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [loadId, stage, file ? file.buffer : null, file ? file.mimetype : null,
     ocrText, extracted ? JSON.stringify(extracted) : null, username || null]
  );
  return { id: r.rows[0].id, extracted };
}

// Ticket photos are EVIDENCE ONLY (Story redesign Stage 1,
// 2026-12-11): an upload never creates a load, never advances one,
// and never changes money — OCR mixes up digits, and a phantom row
// or a wrong amount traced back to a ticket read is exactly what
// this redesign removes. The one thing an upload still does is
// FLAG a disagreement: a ticket whose container number differs from
// the load's is recorded in the change log for the owner to check.
// (Before Stage 1 this function also auto-applied the ticket's
// overweight and reefer amounts; the overweight now comes from the
// human-typed cargo weight — see applyWeightJudgment — and the
// reefer amount is entered on the load like every other amount.)
async function checkTicketContainer(load, extracted, username) {
  if (!extracted) return;
  if (extracted.container_no && load.container_no
      && extracted.container_no !== String(load.container_no).toUpperCase()) {
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [load.id, username || null, 'ticket_container', String(load.container_no), extracted.container_no + ' (read from ticket — please check)']
    );
  }
}

// Overweight judgment from the HUMAN-TYPED cargo weight (Eric,
// 2026-12-11: 무게는 수기, 판정은 자동). Runs after a human saves a
// weight (Add form, edit form, or the weight endpoint) — never from
// an upload. Over the limit, the fee is the lane chart's standard
// O/W amount (the dispatcher's per-load actual still governs: the
// owner can type over it in the edit form, and this helper only
// runs on a weight save, so a later manual amount is never undone
// by an unrelated edit). At or under the limit the fee clears to 0.
// No judgment is possible without a size — money is left untouched.
// Every change is logged with the weight and limit that caused it.
async function applyWeightJudgment(load, username) {
  const w = num(load.cargo_weight);
  if (!w) return;
  const { limit, over } = judgeOverweight(w, load.size, false);
  if (limit === null) return;
  let target = num(load.overweight);
  if (over) {
    const lane = matchLane(load.delivery);
    if (lane && lane.ow) target = lane.ow;
    else return; // over, but this lane has no chart O/W — a human prices it
  } else {
    target = 0;
  }
  if (target === num(load.overweight)) return;
  await query('UPDATE loads SET overweight = $1 WHERE id = $2', [target, load.id]);
  await query(
    'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
    [load.id, username || null, 'overweight', String(num(load.overweight)),
     `${target} (auto from cargo weight ${Math.round(w).toLocaleString('en-US')} lb / limit ${limit.toLocaleString('en-US')} lb)`]
  );
  load.overweight = target;
}

// Persist the Stage 1 columns (cargo_weight / size) for a load whose
// main row was just written by insertLoad or the edit UPDATE. Kept
// as a separate, failure-tolerant write (the confirm-marker pattern):
// if the schema append has not landed yet, the load itself is still
// saved and only the weight fields wait for the next save.
async function saveWeightFields(loadId, body, username) {
  if (!body || (body.cargo_weight === undefined && body.size === undefined)) return;
  try {
    const w = body.cargo_weight === undefined || body.cargo_weight === '' ? null : num(body.cargo_weight);
    const size = body.size === undefined ? undefined : ((body.size || '').trim().toUpperCase() || null);
    if (size === undefined) {
      await query('UPDATE loads SET cargo_weight = $1 WHERE id = $2', [w, loadId]);
    } else {
      await query('UPDATE loads SET cargo_weight = $1, size = $2 WHERE id = $3', [w, size, loadId]);
    }
  } catch (e) {
    console.error('weight fields save failed (schema append pending?):', e.message);
  }
}

// For each listed load that returns an empty today, find the driver's
// earlier load that container belongs to — the load whose Step 4
// (empty-in ticket) this empty closes.
async function emptyMatchMap(loads) {
  const map = {};
  const targets = loads.filter(l => l.empty_container);
  if (!targets.length) return map;
  const driverIds = [...new Set(targets.map(l => l.driver_id))];
  const r = await query(
    'SELECT id, driver_id, container_no, load_date, delivery FROM loads WHERE driver_id = ANY($1) AND container_no IS NOT NULL',
    [driverIds]
  );
  const byKey = {};
  r.rows.forEach(x => {
    const k = x.driver_id + '|' + String(x.container_no).toUpperCase();
    (byKey[k] = byKey[k] || []).push(x);
  });
  for (const l of targets) {
    const cands = (byKey[l.driver_id + '|' + String(l.empty_container).toUpperCase()] || [])
      .filter(x => x.id !== l.id)
      .sort((a, b) => new Date(b.load_date) - new Date(a.load_date));
    if (cands[0]) map[l.id] = cands[0];
  }
  return map;
}

// Is the settlement for this driver's week of `dateISO` already closed?
// After Friday close-out, driver entries for that week lock (correction
// policy 2026-11-13): corrections go through the owner, or land as a
// next-week adjustment.
async function weekClosed(driverId, dateISO) {
  if (!dateISO) return false;
  const wsISO = toISODate(weekStart(new Date(dateISO + 'T00:00:00')));
  const r = await query(
    "SELECT status FROM settlements WHERE week_start = $1 AND driver_id = $2",
    [wsISO, driverId]
  );
  return r.rows.length > 0 && r.rows[0].status === 'closed';
}

const LOG_FIELDS = ['load_date', 'job_type', 'truck_number', 'container_no', 'empty_container', 'empty_pin', 'load_pin', 'bol_ref', 'delivery', 'rate', 'return_fee', 'prepull',
  'reefer', 'detention', 'overweight', 'fsc', 'miles', 'status', 'yard_fee', 'cargo_weight', 'size'];
const MONEY_FIELDS = ['rate', 'prepull', 'reefer', 'detention', 'overweight', 'fsc'];

// Record old -> new for every tracked field that changed. Returns true
// when at least one money/identity field changed.
async function logChanges(loadId, username, oldRow, newVals) {
  let changed = false;
  for (const f of LOG_FIELDS) {
    if (!(f in newVals)) continue;
    const oldV = oldRow[f] === null || oldRow[f] === undefined ? '' : String(oldRow[f]).slice(0, 60);
    const newV = newVals[f] === null || newVals[f] === undefined ? '' : String(newVals[f]).slice(0, 60);
    const norm = (f === 'load_date') ? (s) => s.slice(0, 10) : (s) => s;
    if (norm(oldV) !== norm(newV)) {
      changed = true;
      await query(
        'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
        [loadId, username || null, f, norm(oldV) || null, norm(newV) || null]
      );
    }
  }
  return changed;
}

// Evidence summary per load for list/dashboard display:
// { loadId: { load_out: n, pod: n, empty_in: n, ow: bool, items: [...] } }
async function evidenceSummary(loadIds) {
  const map = {};
  if (!loadIds.length) return map;
  const r = await query(
    `SELECT id, load_id, stage, extracted, created_at,
            (photo_data IS NOT NULL OR photo_path IS NOT NULL) AS has_photo,
            (photo_purged_at IS NOT NULL) AS purged
     FROM load_evidence WHERE load_id = ANY($1) ORDER BY created_at`,
    [loadIds]
  );
  for (const row of r.rows) {
    if (!map[row.load_id]) map[row.load_id] = { load_out: 0, pod: 0, empty_in: 0, detention: 0, other: 0, dispatch: 0, load_in: 0, empty_out: 0, ow: false, items: [] };
    map[row.load_id][row.stage] += 1;
    if (row.extracted && row.extracted.overweight) map[row.load_id].ow = true;
    map[row.load_id].items.push(row);
  }
  return map;
}

// ---- Story line (Story redesign Stage 1, 2026-12-11) ---------------
// One load = one story: ORDER → LOAD-OUT → POD → EMPTY-IN → MONEY,
// each step done or not, with its time. A step's time is the earliest
// evidence timestamp for that stage; for the two CLICK steps
// (load-out, empty-in) the click stamp (picked_at / returned_at) is
// the fallback when no ticket photo exists. Filled = done, blank =
// not yet. The money step is done when the load is confirmed, and
// always shows the total so the line ends in the number that matters.
function storySteps(l, ev) {
  const firstAt = (stages) => {
    if (!ev || !ev.items) return null;
    let best = null;
    for (const it of ev.items) {
      if (stages.includes(it.stage) && (!best || new Date(it.created_at) < new Date(best))) best = it.created_at;
    }
    return best;
  };
  const jt = l.job_type || 'standard';
  const progIdx = ['scheduled', 'picked', 'delivered', 'returned'].indexOf(l.progress || 'scheduled');
  const steps = [{ key: 'order', label: 'Order', time: l.created_at || null, done: true }];
  if (jt === 'in_out_empty') {
    steps.push({ key: 'load_in', label: 'Load in', time: firstAt(['load_in']), done: !!(ev && ev.load_in > 0) });
    steps.push({ key: 'empty_out', label: 'Empty out', time: firstAt(['empty_out']), done: !!(ev && ev.empty_out > 0) });
  } else {
    const loTime = firstAt(['load_out']) || l.picked_at || null;
    steps.push({ key: 'load_out', label: 'Load out', time: loTime, done: !!loTime || progIdx >= 1 });
    const podTime = firstAt(['pod']);
    steps.push({ key: 'pod', label: 'POD', time: podTime, done: !!podTime || progIdx >= 2, dateOnly: !podTime && !!l.delivered_on, dateVal: l.delivered_on });
    const emTime = firstAt(['empty_in']) || l.returned_at || null;
    steps.push({ key: 'empty_in', label: 'Empty in', time: emTime, done: !!emTime || progIdx >= 3, dateOnly: !emTime && !!l.returned_on, dateVal: l.returned_on });
  }
  steps.push({ key: 'money', label: 'Money', time: null, done: l.status === 'confirmed', amount: loadTotal(l), status: l.status });
  return steps;
}

function storyMap(loads, evidence) {
  const map = {};
  for (const l of loads) map[l.id] = storySteps(l, evidence[l.id]);
  return map;
}

// Display decoration: split each load's dispatch note (the raw
// delivery line) into company name + street address so the driver
// card can show them with their own labels (Eric, 2026-11-14).
function decorateRows(rows) {
  for (const l of rows) {
    const s = splitDeliveryLine(l.notes);
    l.d_company = s.company;
    l.d_address = s.address;
  }
}

// Prepull lists for the loads page: a driver sees his own submissions;
// the admin sees everything waiting for approval, with the matched
// owner's load (by container number) alongside.
async function prepullData(req) {
  const scope = scopedDriverId(req);
  if (scope) {
    const mp = await query(
      'SELECT * FROM prepulls WHERE driver_id = $1 ORDER BY work_date DESC, id DESC LIMIT 20',
      [scope]);
    return { myPrepulls: mp.rows, pendingPrepulls: [] };
  }
  const pp = await query(
    `SELECT p.*, d.name AS driver_name,
            l.load_date AS match_date, l.delivery AS match_delivery, l.prepull AS match_prepull,
            od.name AS match_driver_name
       FROM prepulls p JOIN drivers d ON d.id = p.driver_id
       LEFT JOIN loads l ON l.id = p.load_id
       LEFT JOIN drivers od ON od.id = l.driver_id
      WHERE p.status = 'pending' ORDER BY p.work_date, p.id`);
  return { myPrepulls: [], pendingPrepulls: pp.rows };
}

function loadWhere(req) {
  const scope = scopedDriverId(req);
  const conditions = [];
  const params = [];
  if (scope) { params.push(scope); conditions.push(`driver_id = $${params.length}`); }
  if (req.query.driver_id && !scope) { params.push(req.query.driver_id); conditions.push(`driver_id = $${params.length}`); }
  if (req.query.from) { params.push(req.query.from); conditions.push(`load_date >= $${params.length}`); }
  if (req.query.to) { params.push(req.query.to); conditions.push(`load_date <= $${params.length}`); }
  if (req.query.status) { params.push(req.query.status); conditions.push(`status = $${params.length}`); }
  return { where: conditions.length ? 'WHERE ' + conditions.join(' AND ') : '', params };
}

// ---- Week home briefing (Phase 2, Eric 2026-11-28) ------------------
// Why a load is stuck, from the same facts the list itself shows: the
// latest load-out ticket's extracted fields vs the entry (the list's
// own mismatch check in loads.ejs), plus the ticket pair the
// approve-tickets handler requires for the job type, plus the staged
// approval flags (dispatch_ok / tickets_ok / status).
const TICKET_STAGE_LABELS = { load_in: 'load-in', load_out: 'load-out', empty_in: 'empty-in', empty_out: 'empty-out' };
function ticketProblems(l, ev) {
  const problems = [];
  const loIt = ev ? (ev.items.filter(it => it.stage === 'load_out').slice(-1)[0] || null) : null;
  if (loIt && loIt.extracted) {
    if (loIt.extracted.container_no && l.container_no
        && String(loIt.extracted.container_no).toUpperCase() !== String(l.container_no).toUpperCase()) {
      problems.push('container number mismatch');
    }
    if (loIt.extracted.overweight && Number(l.overweight) === 0) problems.push('overweight mismatch');
    if (loIt.extracted.is_reefer && Number(l.reefer) === 0) problems.push('reefer mismatch');
  }
  // Simplification (Eric, 2026-12-24): terminal tickets are optional
  // attachments — a missing ticket is never a problem. Only a
  // disagreement between an attached ticket and the entry (above)
  // is worth the owner's attention.
  return problems;
}

// Whole days between two ISO dates (date-only arithmetic, so the
// count is the calendar's, not the clock's).
function daysBetweenISO(fromISO, toISO) {
  const a = Date.parse(fromISO + 'T00:00:00Z');
  const b = Date.parse(toISO + 'T00:00:00Z');
  if (isNaN(a) || isNaN(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86400000));
}

// The empty return still out on a delivered load (Eric, 2026-12-04):
// not an error — a step in the flow, with an owner. The line names
// WHOSE TURN the return is: the driver who delivered the load, unless
// another driver has claimed the return as a prepull (a pending
// claim), or the container waits at the S&L yard for a yard run. The
// return counts as DONE — no line at all — when a return prepull for
// the container has been approved, or a yard drop has been cleared.
// Only an unreturned empty 2+ days old (delivery date vs today — the
// server runs on America/New_York, see server.js) escalates into a
// problem that counts toward the attention total; a fresh one renders
// as a neutral ownership line. `claims` maps an UPPERCASE container
// number to the latest empty-return prepull for it:
// { status: 'pending' | 'approved', driver_name }.
function returnNoteFor(l, claims, todayISO) {
  if (l.progress !== 'delivered') return null;
  if (l.yard_drop && l.yard_cleared_on) return null;
  const claim = l.container_no ? claims[String(l.container_no).toUpperCase()] : null;
  if (claim && claim.status === 'approved') return null;
  const deliveredISO = fmtDate(l.delivered_on || l.load_date);
  const days = deliveredISO ? daysBetweenISO(deliveredISO, todayISO) : 0;
  const escalated = days >= 2;
  let whose;
  if (claim && claim.status === 'pending') whose = `${claim.driver_name}'s turn`;
  else if (l.yard_drop) whose = 'at the yard — waiting for a driver';
  else whose = `${l.driver_name}'s turn`;
  const text = escalated ? `Return pending ${days} days — ${whose}` : `Return pending — ${whose}`;
  return { text, escalated, days };
}

function weekBriefing(rows, evidence, returnClaims, todayISO) {
  const claims = returnClaims || {};
  const today = todayISO || toISODate(new Date());
  const counts = { scheduled: 0, picked: 0, delivered: 0, returned: 0 };
  let total = 0, pending = 0, confirmed = 0;
  const stuck = [];
  for (const l of rows) {
    if (Object.prototype.hasOwnProperty.call(counts, l.progress)) counts[l.progress] += 1;
    total += loadTotal(l);
    if (l.status === 'confirmed') confirmed += 1; else pending += 1;
    const reasons = [];
    // One confirm concept (2026-12-24): a pending load is simply
    // open. The briefing names only a ticket/entry mismatch — the
    // staged dispatch/tickets approval reasons are retired.
    if (l.status === 'pending') {
      const probs = ticketProblems(l, evidence[l.id]);
      if (probs.length) reasons.push(probs.join('; '));
    }
    const note = returnNoteFor(l, claims, today);
    if (reasons.length || note) {
      stuck.push({
        load: l, reasons, returnNote: note,
        attention: reasons.length > 0 || !!(note && note.escalated),
      });
    }
  }
  // Oldest first — the longest-stuck load sits at the top.
  stuck.sort((a, b) => (new Date(a.load.load_date) - new Date(b.load.load_date)) || (a.load.id - b.load.id));
  const attentionCount = stuck.filter(x => x.attention).length;
  return { counts, total: Math.round(total * 100) / 100, pending, confirmed, stuck, attentionCount };
}

// New / Add page (Dec 5, 2026): load CREATION lives on its own page,
// apart from the Record list — the sidebar splits Loads into
// 'New / Add' and 'Record', and the entry form opens only here.
router.get('/new', requireLogin, async (req, res) => {
  try {
    const drivers = await query('SELECT * FROM drivers ORDER BY name');
    res.render('loads-new', {
      drivers: drivers.rows, trucks: await truckList(),
      isAdmin: isAdmin(req), scopedDriverId: scopedDriverId(req),
      ocr: null, ocrNotice: null, notice: req.query.notice || null,
    });
  } catch (e) {
    console.error('loads/new GET failed:', e);
    return res.status(500).send('New load failed to load. Please try again.');
  }
});

router.get('/', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    let day = null, prevDay = null, nextDay = null;
    let where, params;
    // Three modes. 'day' = the driver's single-day view (unchanged).
    // 'week' = the Phase 2 week home (admin, no filter keys in the
    // query). 'classic' = the original filtered list, reached whenever
    // a filter key is present — the filter form always submits
    // from/to/driver_id/status and the week home's drill-in links
    // carry from/to, so refining a search stays in the classic list
    // (the same key-presence pattern as /fuel and /invoice).
    let mode = 'classic';
    let weekISO = '', weekEndISO = '', prevWeek = '', nextWeek = '';
    const hasFilters = ('from' in req.query) || ('to' in req.query)
      || ('driver_id' in req.query) || ('status' in req.query);
    if (scope && !req.query.from && !req.query.to) {
      mode = 'day';
      // Drivers work one day at a time (Eric, 2026-11-14): the list shows
      // a single day — today by default — with prev/next-day navigation,
      // instead of every date on one long page.
      day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || '') ? req.query.day : toISODate(new Date());
      const d = new Date(day + 'T00:00:00');
      prevDay = toISODate(addDays(d, -1));
      nextDay = toISODate(addDays(d, 1));
      where = 'WHERE l.driver_id = $1 AND l.load_date = $2';
      params = [scope, day];
      if (req.query.status) { params.push(req.query.status); where += ` AND l.status = $${params.length}`; }
    } else if (!scope && !hasFilters) {
      mode = 'week';
      // Guard: a malformed ?week= must never reach the date math as
      // an Invalid Date — fall back to the current week (fuel/invoice
      // pattern). A valid date is snapped to the Sunday of its week,
      // using the same weekStart() as settlement, so this page and
      // the Settlement page always describe the same Sun–Sat window.
      let wsISO = req.query.week;
      if (!wsISO || !/^\d{4}-\d{2}-\d{2}$/.test(wsISO) || isNaN(new Date(wsISO + 'T00:00:00'))) {
        wsISO = toISODate(weekStart(new Date()));
      } else {
        wsISO = toISODate(weekStart(new Date(wsISO + 'T00:00:00')));
      }
      const wsDate = new Date(wsISO + 'T00:00:00');
      weekISO = wsISO;
      weekEndISO = toISODate(weekEnd(wsDate));
      prevWeek = toISODate(addDays(wsDate, -7));
      nextWeek = toISODate(addDays(wsDate, 7));
      where = 'WHERE l.load_date >= $1 AND l.load_date <= $2';
      params = [wsISO, weekEndISO];
    } else {
      ({ where, params } = loadWhere(req));
    }
    const r = await query(
      `SELECT l.*, d.name AS driver_name, d.truck_number AS driver_truck FROM loads l
       JOIN drivers d ON d.id = l.driver_id ${where}
       ORDER BY l.load_date DESC, l.id DESC`,
      params
    );
    const drivers = await query('SELECT * FROM drivers ORDER BY name');
    const evidence = await evidenceSummary(r.rows.map(l => l.id));
    const emptyMatch = await emptyMatchMap(r.rows);
    // The driver card's Step 2 (empty return ticket) reads the MATCHED
    // earlier load's empty-in evidence — pull those summaries in too.
    const matchIds = [...new Set(Object.values(emptyMatch).map(m => m.id))].filter(id => !evidence[id]);
    if (matchIds.length) Object.assign(evidence, await evidenceSummary(matchIds));
    decorateRows(r.rows);
    const ppData = await prepullData(req);
    // Return claims for the briefing's ownership lines: the latest
    // empty-return prepull (pending or approved) per container among
    // this week's delivered loads.
    let returnClaims = {};
    if (mode === 'week') {
      const conts = [...new Set(r.rows
        .filter(l => l.progress === 'delivered' && l.container_no)
        .map(l => String(l.container_no).toUpperCase()))];
      if (conts.length) {
        const pr = await query(
          `SELECT p.container_no, p.status, d.name AS driver_name
             FROM prepulls p JOIN drivers d ON d.id = p.driver_id
            WHERE p.kind = 'empty_return' AND p.status IN ('pending', 'approved')
              AND UPPER(p.container_no) = ANY($1)
            ORDER BY p.work_date DESC, p.id DESC`,
          [conts]
        );
        for (const row of pr.rows) {
          const k = String(row.container_no).toUpperCase();
          if (!returnClaims[k]) returnClaims[k] = { status: row.status, driver_name: row.driver_name };
        }
      }
    }
    const briefing = mode === 'week' ? weekBriefing(r.rows, evidence, returnClaims) : null;
    // Change history per load for the View pane (Dec 5, 2026): the
    // pane carries the load's detailed history so the list row can
    // stay one line.
    const changesByLoad = {};
    if (r.rows.length) {
      const ch = await query(
        'SELECT load_id, changed_by, field, old_value, new_value, created_at FROM load_changes WHERE load_id = ANY($1) ORDER BY id DESC',
        [r.rows.map(l => l.id)]
      );
      for (const row of ch.rows) {
        if (!changesByLoad[row.load_id]) changesByLoad[row.load_id] = [];
        if (changesByLoad[row.load_id].length < 30) changesByLoad[row.load_id].push(row);
      }
    }
    res.render('loads', {
      loads: r.rows, drivers: drivers.rows, trucks: await truckList(), evidence, emptyMatch, changesByLoad,
      stories: storyMap(r.rows, evidence),
      myPrepulls: ppData.myPrepulls, pendingPrepulls: ppData.pendingPrepulls,
      filters: { from: req.query.from || '', to: req.query.to || '', driver_id: req.query.driver_id || '', status: req.query.status || '' },
      isAdmin: isAdmin(req), scopedDriverId: scopedDriverId(req),
      ocr: null, ocrNotice: null, notice: req.query.notice || null,
      day, prevDay, nextDay,
      mode, weekISO, weekEndISO, prevWeek, nextWeek, briefing,
    });
  } catch (e) {
    console.error('loads GET failed:', e);
    return res.status(500).send('Loads failed to load. Please try again.');
  }
});

// OCR upload: photo -> extracted suggestions -> prefill form (not saved yet).
// A DISPATCH capture (the dispatcher's bundled WhatsApp order) is read
// with the dispatch parser: empty container number only for the return
// leg, load container + delivery CITY for the load leg. A gate ticket /
// POD photo keeps the original ticket parser.
router.post('/ocr', requireLogin, (req, res) => {
  upload.single('ticket')(req, res, async (err) => {
    const back = req.get('Referrer') || '/loads/new';
    const sep = back.includes('?') ? '&' : '?';
    if (err) {
      console.error('order photo upload failed:', err.message);
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'That photo is too large (over 10 MB) — retake it at a smaller size, then tap Register Order again.'
        : 'That file could not be uploaded — pick the photo and tap Register Order again.';
      return res.redirect(back + sep + 'notice=' + encodeURIComponent(msg));
    }
    try {
      await ocrUpload(req, res);
    } catch (e) {
      console.error('order OCR filing failed:', e);
      if (res.headersSent) return;
      return res.redirect(back + sep + 'notice=' + encodeURIComponent('That upload failed — please try again.'));
    }
  });
});

async function ocrUpload(req, res) {
  if (!req.file) return res.redirect('/loads/new');
  const photoPath = '/uploads/tickets/' + req.file.filename;
  console.log('[evidence] ' + new Date().toISOString() + ' order-photo upload bytes='
    + (req.file.size || 0) + ' by=' + (req.session.user ? req.session.user.username : ''));
  // OCR a resized COPY (ocrBuffer caps the long edge at 2000 px): a
  // full-resolution order photo is the fattest OCR input in the
  // portal and the prime suspect in the Dec 31 out-of-memory restart.
  // The ticket file on disk stays untouched — it is later filed as
  // the load's Step 1 evidence exactly as uploaded.
  let ocrRes;
  try { ocrRes = await ocrBuffer(fs.readFileSync(req.file.path)); }
  catch (e) {
    console.error('[ocr] order photo read failed — OCR from the disk path:', e.message);
    ocrRes = await ocrImage(req.file.path);
  }
  const { text, ok } = ocrRes;
  const disp = ok ? parseDispatchText(text) : { is_dispatch: false };
  let extracted;
  let notice;
  if (disp.is_dispatch) {
    extracted = {
      container_no: disp.container_no, bol_ref: disp.bol_ref, return_location: '',
      pickup: '', delivery: disp.delivery, appointment_time: apptTimeForInput(disp.appointment),
      job_type: disp.job_type,
      empty_container: disp.empty_container, empty_pin: disp.empty_pin,
      load_pin: disp.load_pin, notes: disp.delivery_line,
    };
    notice = 'Dispatch order read — the empty container and PIN, load container, PIN and BOL, and delivery city are filled in below. Check them, then save. The amounts are chart suggestions until the load-out ticket is uploaded.';
  } else {
    // Not a dispatch order: this upload spot is for the dispatcher's
    // order ONLY (Eric's flow sheet — each photo has its own labeled
    // place). A gate ticket does not prefill a new load; the driver
    // uploads it inside the load's own ticket step instead.
    extracted = { container_no: '', bol_ref: '', return_location: '', pickup: '', delivery: '', appointment: '' };
    extracted.appointment_time = '';
    extracted.job_type = 'standard';
    extracted.empty_container = '';
    extracted.empty_pin = '';
    extracted.load_pin = '';
    extracted.notes = '';
    notice = ok
      ? 'That photo does not look like a dispatch order. Tickets have their own steps: open the load below and upload the empty return ticket and the load-out ticket in their steps — or type the load in the form below first.'
      : 'OCR is unavailable right now, so no values were extracted. Fill the form in manually — the photo is attached.';
  }
  const drivers = await query('SELECT * FROM drivers ORDER BY name');
  const { where, params } = loadWhere(req);
  const r = await query(
    `SELECT l.*, d.name AS driver_name, d.truck_number AS driver_truck FROM loads l
     JOIN drivers d ON d.id = l.driver_id ${where}
     ORDER BY l.load_date DESC, l.id DESC`,
    params
  );
  const evidence = await evidenceSummary(r.rows.map(l => l.id));
  const emptyMatch = await emptyMatchMap(r.rows);
  const matchIds = [...new Set(Object.values(emptyMatch).map(m => m.id))].filter(id => !evidence[id]);
  if (matchIds.length) Object.assign(evidence, await evidenceSummary(matchIds));
  decorateRows(r.rows);
  const ppData = await prepullData(req);
  res.render('loads-new', {
    drivers: drivers.rows, trucks: await truckList(),
    isAdmin: isAdmin(req), scopedDriverId: scopedDriverId(req),
    ocr: { ...extracted, ticket_photo: photoPath },
    ocrNotice: notice, notice: null,
  });
}

// Insert one load row from Add-form fields — the single create path,
// shared by POST /loads and the terminal-visit entry below, so a load
// is the same record however it was entered. The defaults are the Add
// form's own: lane-chart suggestions when rate/FSC/miles are all blank,
// driver-entered detention as a pending claim, the owner's entries
// dispatch-approved by definition (and fully approved when he files
// them confirmed), driver entries waiting for the owner's dispatch
// approval. Returns the new load's id.
async function insertLoad(body, driverId, scope) {
  const appointment = apptFromParts(body.load_date, body.appointment_time);
  const jobType = ['standard', 'in_out_empty', 'in_out_load'].includes(body.job_type) ? body.job_type : 'standard';
  const delivery = (body.delivery || '').trim() || null;
  let rate = num(body.rate), fsc = num(body.fsc), miles = num(body.miles);
  // Lane chart suggestion: when money/miles were left blank, prefill from
  // the rate chart for the delivery city. These are defaults only — the
  // dispatcher sometimes prices per load and the actual amount governs.
  if (rate === 0 && fsc === 0 && miles === 0) {
    const lane = matchLane(delivery);
    if (lane) {
      if (lane.rate) rate = lane.rate;
      if (lane.fsc) fsc = lane.fsc;
      if (lane.miles) miles = lane.miles;
    }
  }
  const detentionAmt = num(body.detention);
  // Driver-entered detention is a CLAIM: pending until the owner approves.
  const detentionStatus = detentionAmt > 0 ? (scope ? 'pending' : 'approved') : 'none';
  const finalStatus = !scope && body.status === 'confirmed' ? 'confirmed' : 'pending';
  // Staged approvals: the owner's own entries are dispatch-approved by
  // definition; a confirmed entry is fully approved. Driver entries
  // wait for the owner's dispatch approval.
  const dispatchOk = !scope;
  const ticketsOk = finalStatus === 'confirmed';
  let truck_number = normTruck(body.truck_number);
  if (!truck_number) truck_number = await defaultTruck(driverId);
  const ins = await query(
    `INSERT INTO loads (driver_id, load_date, container_no, bol_ref, pickup, delivery,
       appointment, rate, return_fee, prepull, reefer, detention, detention_status, overweight, fsc, miles, status, ticket_photo, notes, empty_container, dispatch_ok, tickets_ok, empty_pin, load_pin, job_type, truck_number)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING id`,
    [driverId, body.load_date, (body.container_no || '').trim() || null,
     (body.bol_ref || '').trim() || null, (body.pickup || '').trim() || null,
     delivery,
     appointment && !isNaN(appointment) ? appointment : null,
     rate, num(body.return_fee), num(body.prepull), num(body.reefer), detentionAmt, detentionStatus,
     num(body.overweight), fsc,
     miles, finalStatus,
     body.ticket_photo || null, (body.notes || '').trim() || null,
     (body.empty_container || '').trim().toUpperCase() || null, dispatchOk, ticketsOk,
     (body.empty_pin || '').trim() || null, (body.load_pin || '').trim() || null, jobType, truck_number || null]
  );
  return ins.rows[0].id;
}

router.post('/', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const driver_id = scope || parseInt(req.body.driver_id, 10);
  // No driver picked: the Add form opens on "-- Select driver --" on
  // purpose (Eric, 2026-11-28 — the fuel form's Nov 26 fix), so a load
  // must never be filed under a default driver. Send the owner back
  // with the reason showing instead of saving anything.
  if (!driver_id) return res.redirect('/loads/new?notice=' + encodeURIComponent('Pick a driver first — the load was not saved.'));
  // Correction policy: drivers cannot add entries into a closed week.
  if (scope && await weekClosed(driver_id, req.body.load_date)) {
    return res.status(403).send('This week is already settled (closed). Ask the owner to add or correct entries.');
  }
  const newId = await insertLoad(req.body, driver_id, scope);
  // Stage 1: the typed cargo weight + size ride along, and the O/W
  // fee is judged from them (never from a photo).
  await saveWeightFields(newId, req.body, req.session.user.username);
  if (req.body.cargo_weight) {
    const fresh = await query('SELECT * FROM loads WHERE id = $1', [newId]);
    if (fresh.rows.length) await applyWeightJudgment(fresh.rows[0], req.session.user.username);
  }
  // The dispatch capture is the root document of the load (Eric,
  // 2026-11-14): everything on the skeleton was read from it, so the
  // photo itself stays on file as Step 1 evidence — stored durably in
  // the database like the ticket photos.
  if (req.body.ticket_photo) {
    try {
      const p = path.join(__dirname, '..', req.body.ticket_photo);
      if (fs.existsSync(p)) {
        await saveEvidence(newId, 'dispatch',
          { buffer: fs.readFileSync(p), mimetype: 'image/jpeg' }, req.session.user.username);
      }
    } catch (e) { /* best-effort — the load itself is saved */ }
  }
  // Drivers land on the day they just entered, so the new load is on screen.
  // Day-flow (2026-12-28): a load added from the /day page returns there.
  if (req.body.return_to === 'day') {
    const dayQ = encodeURIComponent(req.body.load_date || '');
    return res.redirect(scope ? '/day?day=' + dayQ : '/day?driver_id=' + driver_id + '&day=' + dayQ);
  }
  res.redirect(scope ? '/loads?day=' + encodeURIComponent(req.body.load_date || '') : '/loads');
});

router.post('/:id/edit', requireLogin, async (req, res) => {
  try {
    await editLoad(req, res);
  } catch (e) {
    // Hardening (2026-12-30): this handler ran unguarded for months.
    // Any throw inside rejected the promise and killed the whole
    // process (the Load-Out "save first" tap crashed the portal with
    // a 502 when its body arrived unparsed and NULL hit the UPDATE).
    // Degrade to a redirect with a notice — never a process exit.
    console.error('load edit failed:', e);
    if (res.headersSent) return;
    const back = req.get('Referrer') || '/loads';
    const sep = back.includes('?') ? '&' : '?';
    return res.redirect(back + sep + 'notice=' + encodeURIComponent('Save failed — please try again.'));
  }
});

async function editLoad(req, res) {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  const old = existing.rows[0];
  if (scope && old.driver_id !== scope) return res.status(403).send('Forbidden.');
  // Correction policy: after Friday close-out the week locks for drivers.
  if (scope && await weekClosed(old.driver_id, fmtDate(old.load_date))) {
    return res.status(403).send('This week is already settled (closed). Corrections go through the owner.');
  }
  const appointment = apptFromParts(req.body.load_date, req.body.appointment_time);
  const newVals = {
    load_date: req.body.load_date,
    job_type: ['standard', 'in_out_empty', 'in_out_load'].includes(req.body.job_type) ? req.body.job_type : (old.job_type || 'standard'),
    container_no: (req.body.container_no || '').trim() || null,
    empty_container: (req.body.empty_container || '').trim().toUpperCase() || null,
    empty_pin: (req.body.empty_pin || '').trim() || null,
    load_pin: (req.body.load_pin || '').trim() || null,
    bol_ref: (req.body.bol_ref || '').trim() || null,
    delivery: (req.body.delivery || '').trim() || null,
    rate: num(req.body.rate), return_fee: num(req.body.return_fee), prepull: num(req.body.prepull), reefer: num(req.body.reefer),
    detention: num(req.body.detention), overweight: num(req.body.overweight),
    fsc: num(req.body.fsc), miles: num(req.body.miles),
    truck_number: req.body.truck_number !== undefined ? (normTruck(req.body.truck_number) || old.truck_number) : (old.truck_number || null),
    // Stage 1 weight fields: logged here, persisted by saveWeightFields
    // below (a separate write, so a pending schema append can never
    // fail the whole edit).
    ...(req.body.cargo_weight !== undefined ? { cargo_weight: req.body.cargo_weight === '' ? null : num(req.body.cargo_weight) } : {}),
    ...(req.body.size !== undefined ? { size: (req.body.size || '').trim().toUpperCase() || null } : {}),
    // Only the owner's edit form carries a yard_fee field; any other
    // edit keeps the recorded fee (a driver edit must never wipe it).
    yard_fee: req.body.yard_fee !== undefined ? num(req.body.yard_fee) : num(old.yard_fee),
    status: req.body.status === 'confirmed' ? 'confirmed' : 'pending',
  };
  const changed = await logChanges(old.id, req.session.user.username, old, newVals);
  // Correction policy: a DRIVER editing a confirmed load returns it to
  // pending for the owner's re-review. The owner editing keeps the
  // submitted status (his edit is the review) but is still logged.
  let status = newVals.status;
  if (scope && !(old.status === 'confirmed' && !changed)) {
    // A driver can never set or keep "confirmed" on his own load: new or
    // changed entries wait for the owner's review.
    status = 'pending';
  }
  if (scope && old.status === 'confirmed' && changed) {
    status = 'pending';
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [old.id, req.session.user.username, 'status', 'confirmed', 'pending (driver edit — re-review)']
    );
  }
  // Detention edited by a driver becomes a pending claim again.
  let detentionStatus = old.detention_status;
  if (newVals.detention !== num(old.detention)) {
    detentionStatus = newVals.detention > 0 ? (scope ? 'pending' : 'approved') : 'none';
  }
  // The owner setting "confirmed" in the edit form is his review of the
  // whole load — it completes both staged approvals at once.
  const flagsOk = !scope && status === 'confirmed';
  await query(
    `UPDATE loads SET load_date=$1, container_no=$2, bol_ref=$3, pickup=$4, delivery=$5,
       appointment=$6, rate=$7, return_fee=$8, prepull=$9, reefer=$10, detention=$11, detention_status=$12,
       overweight=$13, fsc=$14, miles=$15, status=$16, notes=$17, empty_container=$18,
       dispatch_ok = CASE WHEN $19 THEN TRUE ELSE dispatch_ok END,
       tickets_ok = CASE WHEN $19 THEN TRUE ELSE tickets_ok END,
       empty_pin=$21, load_pin=$22, job_type=$23, yard_fee=$24, truck_number=$25
     WHERE id=$20`,
    [newVals.load_date, newVals.container_no, newVals.bol_ref,
     (req.body.pickup || '').trim() || null, newVals.delivery,
     appointment && !isNaN(appointment) ? appointment : null,
     newVals.rate, newVals.return_fee, newVals.prepull, newVals.reefer, newVals.detention, detentionStatus,
     newVals.overweight, newVals.fsc,
     newVals.miles, status,
     (req.body.notes || '').trim() || null, newVals.empty_container, flagsOk, req.params.id,
     newVals.empty_pin, newVals.load_pin, newVals.job_type, newVals.yard_fee, newVals.truck_number]
  );
  // Actual movement dates (admin only): when a load was registered late,
  // the stamped delivered_on / returned_on can be corrected to the ticket
  // dates so pay weeks, claim weeks and insurance days follow the truth.
  // A blank field keeps the recorded date; driver edits never carry these
  // fields. Every correction is logged in load_changes.
  if (!scope && (req.body.delivered_on || req.body.returned_on)) {
    const dOn = req.body.delivered_on || null;
    const rOn = req.body.returned_on || null;
    await query(
      `UPDATE loads SET delivered_on = COALESCE($1::date, delivered_on),
         returned_on = COALESCE($2::date, returned_on) WHERE id = $3`,
      [dOn, rOn, req.params.id]
    );
    const pairs = [['delivered_on', dOn], ['returned_on', rOn]];
    for (const [field, val] of pairs) {
      const oldVal = old[field] ? fmtDate(old[field]) : null;
      if (val && oldVal !== val) {
        await query(
          'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
          [old.id, req.session.user.username, field, oldVal, val]
        );
      }
    }
  }
  // Stage 1: persist the typed cargo weight + size, then judge the
  // O/W fee from them.
  await saveWeightFields(old.id, req.body, req.session.user.username);
  if (req.body.cargo_weight !== undefined) {
    const fresh = await query('SELECT * FROM loads WHERE id = $1', [old.id]);
    if (fresh.rows.length) await applyWeightJudgment(fresh.rows[0], req.session.user.username);
  }
  await safeSyncLoad(req.params.id);
  // Story v2 place-keeping: an edit saved from the story detail
  // returns to that same detail, not to the top of the list.
  res.redirect(req.get('Referrer') || '/loads');
}

// Advance the execution progress by one step:
// scheduled → picked → delivered → returned.
// Story redesign Stage 1 (2026-12-11): the steps move by a human
// action, never by a photo alone — load-out and empty-in are CLICKS
// (below), and delivery is the POD photo gate. This legacy one-button
// endpoint stays for compatibility and follows the same rules: the
// picked/returned steps delegate to the click path, and the
// delivered step only moves when a POD photo rides along.
// Stage reached -> evidence stage name.
const PROGRESS_EVIDENCE = { picked: 'load_out', delivered: 'pod', returned: 'empty_in' };

router.post('/:id/progress', requireLogin, uploadMem.single('evidence'), async (req, res) => {
  try {
    await progressLoad(req, res);
  } catch (e) {
    // Hardening (2026-12-30): same unguarded-handler crash pattern
    // as /:id/edit — degrade to a redirect with a notice.
    console.error('load progress failed:', e);
    if (res.headersSent) return;
    const back = req.get('Referrer') || '/loads';
    const sep = back.includes('?') ? '&' : '?';
    return res.redirect(back + sep + 'notice=' + encodeURIComponent('That step failed — please try again.'));
  }
});

async function progressLoad(req, res) {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  if (scope && existing.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  const load = existing.rows[0];
  const next = nextProgress(load.progress);
  if (req.file && PROGRESS_EVIDENCE[next]) {
    const saved = await saveEvidence(load.id, PROGRESS_EVIDENCE[next], req.file, req.session.user.username);
    await checkTicketContainer(load, saved.extracted, req.session.user.username);
  }
  if (next === 'picked') await clickAdvance(load, 'load_out', req.session.user.username);
  else if (next === 'delivered' && req.file) await advanceFromPod(load);
  else if (next === 'returned') await clickAdvance(load, 'empty_in', req.session.user.username);
  await safeSyncLoad(load.id);
  res.redirect(req.get('Referrer') || '/');
}

// ---- Click-to-confirm (Story redesign Stage 1, 2026-12-11) --------
// Load-out and empty-in are one click each: the click stamps the
// current time (picked_at / returned_at) and moves the step. No
// photo is required — the ticket photo stays an evidence attachment
// the driver can add in the same step, and it never moves the load
// by itself. POD has NO click: the signed POD photo is the gate for
// the delivered step (see advanceFromPod).
router.post('/:id/load-out', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.redirect('/loads');
    const load = existing.rows[0];
    if (scope && load.driver_id !== scope) return res.status(403).send('Forbidden.');
    if (scope && await weekClosed(load.driver_id, fmtDate(load.load_date))) {
      return res.status(403).send('This week is already settled (closed). Ask the owner to record the pickup.');
    }
    await clickAdvance(load, 'load_out', req.session.user.username);
    await safeSyncLoad(load.id);
    res.redirect(req.get('Referrer') || '/loads');
  } catch (e) {
    console.error('load-out click failed:', e);
    return res.status(500).send('Load-out confirm failed. Please try again.');
  }
});

router.post('/:id/empty-in', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.redirect('/loads');
    const load = existing.rows[0];
    // Simplification (2026-12-24): unlike the other step actions,
    // the return click is NOT restricted to the load's own driver.
    // Eric's Dec 14 ruling pays the closing half to whoever actually
    // returns the empty, so that driver must be able to press the
    // button on the load he physically returned — the click records
    // his username as the return evidence, and settlement attributes
    // leg 2 to him. The settled-week lock below still applies.
    if (scope && await weekClosed(load.driver_id, fmtDate(load.load_date))) {
      return res.status(403).send('This week is already settled (closed). Ask the owner to record the return.');
    }
    await clickAdvance(load, 'empty_in', req.session.user.username);
    await safeSyncLoad(load.id);
    res.redirect(req.get('Referrer') || '/loads');
  } catch (e) {
    console.error('empty-in click failed:', e);
    return res.status(500).send('Empty-in confirm failed. Please try again.');
  }
});

// Manual cargo weight (Story redesign Stage 1, 2026-12-11): the
// weight is TYPED by a human — the driver at the load-out step, or
// the owner — and the overweight fee is judged from it on save.
// This is the only path that turns a weight into money; a ticket
// photo never does.
router.post('/:id/weight', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.redirect('/loads');
    const load = existing.rows[0];
    if (scope && load.driver_id !== scope) return res.status(403).send('Forbidden.');
    if (scope && load.status === 'confirmed') {
      return res.status(403).send('This load is confirmed. Ask the owner to correct the weight.');
    }
    if (scope && await weekClosed(load.driver_id, fmtDate(load.load_date))) {
      return res.status(403).send('This week is already settled (closed). Ask the owner to record the weight.');
    }
    const newVals = {};
    if (req.body.cargo_weight !== undefined) {
      newVals.cargo_weight = req.body.cargo_weight === '' ? null : num(req.body.cargo_weight);
    }
    if (req.body.size !== undefined) {
      newVals.size = (req.body.size || '').trim().toUpperCase() || null;
    }
    if (!Object.keys(newVals).length) return res.redirect(req.get('Referrer') || '/loads');
    await logChanges(load.id, req.session.user.username, load, newVals);
    await saveWeightFields(load.id, req.body, req.session.user.username);
    const fresh = await query('SELECT * FROM loads WHERE id = $1', [load.id]);
    if (fresh.rows.length) {
      await applyWeightJudgment(fresh.rows[0], req.session.user.username);
      await safeSyncLoad(load.id);
    }
    res.redirect(req.get('Referrer') || '/loads');
  } catch (e) {
    console.error('weight entry failed:', e);
    return res.status(500).send('Weight entry failed. Please try again.');
  }
});

// Yard drop (Eric, 2026-11-16): after delivery the driver may drop the
// empty at the S&L yard instead of returning it to the terminal. His
// job ENDS there — the $60 empty-return amount is not paid on this load
// (yard_fee = -60) — and the container waits in the yard inventory.
// The yard -> terminal move is a separate dispatched job; whoever runs
// it claims the +$60 as a prepull empty return (ticket required), so
// the money follows the work. The owner can undo a mistaken drop.
const YARD_RETURN_FEE = 60;

router.post('/:id/yard-drop', requireLogin, async (req, res) => {
  try {
    await yardDropLoad(req, res);
  } catch (e) {
    // Hardening (2026-12-30): same unguarded-handler crash pattern
    // as /:id/edit — degrade to a redirect with a notice.
    console.error('yard drop failed:', e);
    if (res.headersSent) return;
    const back = req.get('Referrer') || '/loads';
    const sep = back.includes('?') ? '&' : '?';
    return res.redirect(back + sep + 'notice=' + encodeURIComponent('Yard drop failed — please try again.'));
  }
});

async function yardDropLoad(req, res) {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  const load = existing.rows[0];
  if (scope && load.driver_id !== scope) return res.status(403).send('Forbidden.');
  if (scope && await weekClosed(load.driver_id, fmtDate(load.load_date))) {
    return res.status(403).send('This week is already settled (closed). Ask the owner to record the yard drop.');
  }
  if (load.progress === 'delivered' && !load.yard_drop && load.container_no) {
    await query(
      'UPDATE loads SET yard_drop = TRUE, yard_drop_on = CURRENT_DATE, yard_fee = $1 WHERE id = $2',
      [-YARD_RETURN_FEE, load.id]
    );
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [load.id, req.session.user.username, 'yard_drop', '', `Dropped at yard — $${YARD_RETURN_FEE} empty-return amount not paid on this load`]
    );
    await safeSyncLoad(load.id);
  }
  res.redirect(req.get('Referrer') || '/loads');
}

router.post('/:id/yard-undrop', requireLogin, requireAdmin, async (req, res) => {
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  await query(
    'UPDATE loads SET yard_drop = FALSE, yard_drop_on = NULL, yard_fee = 0, yard_cleared_on = NULL WHERE id = $1',
    [req.params.id]
  );
  await query(
    'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
    [req.params.id, req.session.user.username, 'yard_drop', 'At yard', 'Yard drop undone by owner']
  );
  await safeSyncLoad(req.params.id);
  res.redirect(req.get('Referrer') || '/loads');
});

// Move a load's step by a deliberate human CONFIRMATION — a click
// (Story redesign Stage 1, 2026-12-11). Evidence uploads never call
// this: a photo is proof, not a decision. The terminal-visit submit
// also lands here, because picking the loads and submitting the
// visit IS the driver's confirmation for both halves. The click
// stamps its time (picked_at / returned_at); if the schema append
// has not landed yet the stamp write degrades to the plain progress
// update rather than failing the click (the confirm-marker pattern).
// Returns true when the step actually moved.
async function clickAdvance(load, step, username) {
  if (step === 'load_out') {
    if ((load.job_type || 'standard') === 'in_out_empty') return false;
    if (load.progress !== 'scheduled') return false;
    try {
      await query('UPDATE loads SET progress = $1, picked_at = now() WHERE id = $2', ['picked', load.id]);
    } catch (e) {
      console.error('picked_at stamp failed, advancing without it:', e.message);
      await query('UPDATE loads SET progress = $1 WHERE id = $2', ['picked', load.id]);
    }
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [load.id, username || null, 'progress', 'scheduled', 'picked — load-out confirmed by click']
    );
    load.progress = 'picked';
    return true;
  }
  if (step === 'empty_in') {
    if (load.progress !== 'delivered') return false;
    try {
      await query(
        'UPDATE loads SET progress = $1, returned_on = CURRENT_DATE, returned_at = now(), delivered_on = COALESCE(delivered_on, CURRENT_DATE) WHERE id = $2',
        ['returned', load.id]
      );
    } catch (e) {
      console.error('returned_at stamp failed, advancing without it:', e.message);
      await query(
        'UPDATE loads SET progress = $1, returned_on = CURRENT_DATE, delivered_on = COALESCE(delivered_on, CURRENT_DATE) WHERE id = $2',
        ['returned', load.id]
      );
    }
    await query(
      'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
      [load.id, username || null, 'progress', 'delivered', 'returned — empty-in confirmed by click']
    );
    load.progress = 'returned';
    return true;
  }
  return false;
}

// [settlement-close design, 2026-12-14] 증거 = 확정 (evidence =
// confirmation) for the OWNER's filings: when an admin files a
// ticket as a load's empty-in ticket — a fresh upload on
// POST /loads/:id/evidence, or re-filing an existing photo on
// POST /loads/evidence/:eid/stage — a delivered load's return is
// stamped with the exact effect of the Empty-in click
// (clickAdvance: progress 'returned', returned_on CURRENT_DATE,
// returned_at now(), delivered_on COALESCE, the change-log row,
// and the transaction sync). Before this, the ticket sat in the
// dashboard pane as evidence while the load stayed on Pending
// Empty / the Driver Schedule until someone separately found the
// click on the Loads page (Green's JXLU4736330, 2026-12-14).
// DRIVER uploads are untouched: Stage 1 semantics (a driver's
// photo is evidence only, never advances a load) still govern
// every non-admin path. Fully guarded: a failure logs and returns
// false — it never fails the request that filed the evidence.
async function adminEmptyInConfirm(load, username) {
  try {
    if (!load || load.progress !== 'delivered') return false;
    const moved = await clickAdvance(load, 'empty_in', username);
    if (moved) await safeSyncLoad(load.id);
    return moved;
  } catch (e) {
    console.error('admin empty-in confirm failed:', e.message);
    return false;
  }
}

// The POD photo gate (Story redesign Stage 1): delivery is the one
// step a photo still moves — the signed POD is the confirmation
// document, so its upload advances the load to delivered and stamps
// the delivery date both clocks cut by (Eric, 2026-11-28).
async function advanceFromPod(load) {
  if (load.progress !== 'scheduled' && load.progress !== 'picked') return false;
  await query(
    'UPDATE loads SET progress = $1, delivered_on = COALESCE(delivered_on, CURRENT_DATE) WHERE id = $2',
    ['delivered', load.id]
  );
  load.progress = 'delivered';
  return true;
}

// Attach an evidence photo to a load at any time (a stage the driver
// already passed, a substitute return/prepull ticket, and so on).
// Hardening (2026-12-30, POD diagnosis): this handler had NO
// try/catch and the multer errors fell through to the generic 500
// page. A throw inside became an unhandled rejection — before the
// server.js backstop that killed the process (502); with the
// backstop the request hangs forever and the driver's Confirm tap
// looks dead. A POST that arrived WITHOUT its photo (the phone
// browser lost the picked file — a known Android camera-flow
// failure) silently redirected back with nothing saved and no
// message: the bar stayed pink and the tap "did nothing" (Eric,
// 2026-12-30 — he re-picked the photo, re-registered, and it
// worked). Every failure below now lands back on the page the
// driver came from, with a plain notice saying what happened.
router.post('/:id/evidence', requireLogin, (req, res) => {
  uploadMem.single('photo')(req, res, async (err) => {
    const back = req.get('Referrer') || '/loads';
    const sep = back.includes('?') ? '&' : '?';
    if (err) {
      console.error('evidence upload failed:', err.message);
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'That photo is too large (over 10 MB) — retake it at a smaller size, then tap Confirm again.'
        : 'That file could not be uploaded — pick the photo and tap Confirm again.';
      return res.redirect(back + sep + 'notice=' + encodeURIComponent(msg));
    }
    try {
      await evidenceUpload(req, res);
    } catch (e) {
      console.error('evidence filing failed:', e);
      if (res.headersSent) return;
      return res.redirect(back + sep + 'notice=' + encodeURIComponent('That upload failed — please try again.'));
    }
  });
});

async function evidenceUpload(req, res) {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  if (scope && existing.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  const stage = ['load_out', 'pod', 'empty_in', 'detention', 'other', 'empty_return', 'load_in', 'empty_out'].includes(req.body.stage)
    ? req.body.stage : 'other';
  if (req.file && stage === 'empty_return') {
    // Eric's flow sheet: the day's first terminal photo is the EMPTY
    // RETURN ticket — it belongs to the EARLIER load whose container
    // this is, so it is filed there as that load's empty-in ticket.
    // (Stage 1: filing the ticket no longer completes that load by
    // itself — the Empty-in click does.)
    const me = existing.rows[0];
    let filed = false;
    if (me.empty_container) {
      const prev = await query(
        `SELECT * FROM loads WHERE driver_id = $1 AND id <> $2
           AND UPPER(container_no) = $3 ORDER BY load_date DESC, id DESC LIMIT 1`,
        [me.driver_id, me.id, String(me.empty_container).toUpperCase()]
      );
      if (prev.rows.length) {
        // Attach only (Stage 1): the ticket proves the return, but
        // the step itself moves by the Empty-in CLICK on that load —
        // a photo never advances a load by itself. [2026-12-14:
        // for an ADMIN filing, 증거 = 확정 — the return is stamped
        // too, via adminEmptyInConfirm; drivers keep Stage 1.]
        const saved = await saveEvidence(prev.rows[0].id, 'empty_in', req.file, req.session.user.username);
        await checkTicketContainer(prev.rows[0], saved.extracted, req.session.user.username);
        if (isAdmin(req)) await adminEmptyInConfirm(prev.rows[0], req.session.user.username);
        await safeSyncLoad(prev.rows[0].id);
        filed = true;
      }
    }
    if (!filed) await saveEvidence(me.id, 'other', req.file, req.session.user.username);
    return res.redirect(req.get('Referrer') || '/loads');
  }
  if (req.file) {
    // Attach only (Stage 1): the photo is filed as evidence and a
    // container disagreement is flagged — nothing else moves. The
    // one exception is the POD: the signed POD photo is the gate
    // for the delivered step, so it still advances the load there.
    const saved = await saveEvidence(existing.rows[0].id, stage, req.file, req.session.user.username);
    await checkTicketContainer(existing.rows[0], saved.extracted, req.session.user.username);
    if (stage === 'pod') await advanceFromPod(existing.rows[0]);
    // [settlement-close design, 2026-12-14] 증거 = 확정: an ADMIN
    // filing the empty-in ticket on a delivered load also stamps
    // the return — the same effect as the Empty-in click — so the
    // load leaves Pending Empty / the Driver Schedule at once.
    // Driver uploads keep Stage 1 evidence-only semantics.
    if (stage === 'empty_in' && isAdmin(req)) {
      await adminEmptyInConfirm(existing.rows[0], req.session.user.username);
    }
    await safeSyncLoad(existing.rows[0].id);
  }
  if (!req.file) {
    // Nothing arrived: say so, in words, on the page the driver came
    // from. The old silent redirect here is what made a lost photo
    // look like a dead Confirm button (2026-12-30 POD diagnosis).
    const back = req.get('Referrer') || '/loads';
    const sep = back.includes('?') ? '&' : '?';
    return res.redirect(back + sep + 'notice=' + encodeURIComponent('No photo was received — pick the photo and tap Confirm again.'));
  }
  res.redirect(req.get('Referrer') || '/loads');
}

// Serve a stored evidence photo (bytes from the DB, or the legacy
// on-disk path for rows saved before round 2). A row whose bytes were
// purged by the 30-day retention (routes/evidence-retention.js)
// answers 410 "Photo archived." — a state distinct from a photo that
// was never there (404).
router.get('/evidence/:eid/photo', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const r = await query(
    `SELECT e.*, l.driver_id FROM load_evidence e JOIN loads l ON l.id = e.load_id WHERE e.id = $1`,
    [req.params.eid]
  );
  if (!r.rows.length) return res.status(404).send('Not found.');
  const ev = r.rows[0];
  if (scope && ev.driver_id !== scope) return res.status(403).send('Forbidden.');
  if (ev.photo_data) {
    res.type(ev.mime_type || 'image/jpeg');
    return res.send(ev.photo_data);
  }
  if (ev.photo_path) {
    const p = path.join(__dirname, '..', ev.photo_path);
    if (fs.existsSync(p)) return res.sendFile(p);
  }
  if (ev.photo_purged_at) return res.status(410).send('Photo archived.');
  return res.status(404).send('Photo not available.');
});

// ---- Evidence file management (Eric, 2026-11-28) -------------------
// Every evidence file gets a Delete and an Edit (stage change), admin
// only — the same two verbs as everywhere else. Delete uses a
// confirmation PAGE, not a JS dialog (the load delete-form pattern).
// Deleting removes only the evidence row — its photo bytes live in
// that row; a legacy on-disk file is unlinked best-effort — never the
// load itself. The stage list is exactly the set the evidence upload
// handler accepts, so a stage set here is always one an upload could
// have produced. ('dispatch' is system-filed by POST /loads from the
// order capture and is deliberately not a target stage.)
const EVIDENCE_STAGES = ['load_out', 'pod', 'empty_in', 'detention', 'other', 'empty_return', 'load_in', 'empty_out'];

router.get('/evidence/:eid/delete-form', requireLogin, requireAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT e.id, e.load_id, e.stage, e.created_at, e.uploaded_by,
              l.load_date, l.container_no, l.delivery, d.name AS driver_name
         FROM load_evidence e
         JOIN loads l ON l.id = e.load_id
         JOIN drivers d ON d.id = l.driver_id
        WHERE e.id = $1`,
      [req.params.eid]
    );
    if (!r.rows.length) return res.redirect('/loads');
    res.render('evidence-delete', { ev: r.rows[0], isAdmin: isAdmin(req) });
  } catch (e) {
    console.error('evidence delete-form failed:', e);
    return res.status(500).send('Failed to load. Please try again.');
  }
});

router.post('/evidence/:eid/delete', requireLogin, requireAdmin, async (req, res) => {
  try {
    const r = await query('SELECT id, photo_path FROM load_evidence WHERE id = $1', [req.params.eid]);
    if (!r.rows.length) return res.redirect('/loads');
    if (r.rows[0].photo_path) {
      const p = path.join(__dirname, '..', r.rows[0].photo_path);
      fs.unlink(p, () => {});
    }
    await query('DELETE FROM load_evidence WHERE id = $1', [req.params.eid]);
    res.redirect('/loads?notice=' + encodeURIComponent('Evidence file deleted.'));
  } catch (e) {
    console.error('evidence delete failed:', e);
    return res.status(500).send('Delete failed. Please try again.');
  }
});

// Change a file's stage (its category) — e.g. a ticket filed as
// "Other" that is really the load's empty-in ticket. Only the stage
// column changes; the photo, OCR text and extracted fields stay.
router.post('/evidence/:eid/stage', requireLogin, requireAdmin, async (req, res) => {
  try {
    const stage = EVIDENCE_STAGES.includes(req.body.stage) ? req.body.stage : null;
    if (!stage) return res.redirect(req.get('Referrer') || '/loads');
    await query('UPDATE load_evidence SET stage = $1 WHERE id = $2', [stage, req.params.eid]);
    if (stage === 'empty_in') {
      // [settlement-close design, 2026-12-14] 증거 = 확정: re-filing
      // an existing photo AS the empty-in ticket is the owner's
      // word that the empty is back, so a delivered load's return
      // is stamped exactly like the Empty-in click (this route is
      // admin-only). Guarded separately: the stage change above
      // has already succeeded, so a failure here only logs — it
      // must never turn this request into a 500.
      try {
        const lr = await query(
          'SELECT l.* FROM load_evidence e JOIN loads l ON l.id = e.load_id WHERE e.id = $1',
          [req.params.eid]
        );
        if (lr.rows.length) await adminEmptyInConfirm(lr.rows[0], req.session.user.username);
      } catch (e2) {
        console.error('evidence stage empty-in confirm failed:', e2.message);
      }
    }
    res.redirect(req.get('Referrer') || '/loads');
  } catch (e) {
    console.error('evidence stage change failed:', e);
    return res.status(500).send('Change failed. Please try again.');
  }
});

// List evidence rows for one load (admin + owning driver) as JSON —
// used by the loads page to show what has been uploaded.
router.get('/:id/evidence', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.status(404).json([]);
  if (scope && existing.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  const r = await query(
    'SELECT id, stage, mime_type, extracted, uploaded_by, created_at FROM load_evidence WHERE load_id = $1 ORDER BY created_at',
    [req.params.id]
  );
  res.json(r.rows);
});

// Detention claim: the driver enters the amount from the dispatcher's
// confirmation message and attaches that message as evidence. The claim
// stays 'pending' (excluded from settlement) until the owner approves.
router.post('/:id/detention', requireLogin, uploadMem.single('photo'), async (req, res) => {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  if (scope && existing.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  const amount = num(req.body.amount);
  if (amount <= 0) return res.redirect(req.get('Referrer') || '/loads');
  const status = scope ? 'pending' : 'approved';
  await query('UPDATE loads SET detention = $1, detention_status = $2 WHERE id = $3',
    [amount, status, req.params.id]);
  await query(
    'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
    [req.params.id, req.session.user.username, 'detention_claim', String(num(existing.rows[0].detention)), `${amount} (${status})`]
  );
  if (req.file) {
    await saveEvidence(existing.rows[0].id, 'detention', req.file, req.session.user.username);
  }
  res.redirect(req.get('Referrer') || '/loads');
});

// Owner decision on a detention claim.
router.post('/:id/detention-approve', requireLogin, requireAdmin, async (req, res) => {
  await query("UPDATE loads SET detention_status = 'approved' WHERE id = $1", [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});
router.post('/:id/detention-reject', requireLogin, requireAdmin, async (req, res) => {
  await query("UPDATE loads SET detention_status = 'rejected' WHERE id = $1", [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

// Staged owner approvals (Eric, 2026-11-14): the dispatch first, then
// the tickets, then the final confirm. The ticket approval requires
// BOTH terminal tickets on file — the load-out ticket (money facts)
// and the empty-in ticket (the job's closing document).
router.post('/:id/approve-dispatch', requireLogin, requireAdmin, async (req, res) => {
  await query('UPDATE loads SET dispatch_ok = TRUE WHERE id = $1', [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

router.post('/:id/approve-tickets', requireLogin, requireAdmin, async (req, res) => {
  // The ticket pair that must be on file depends on the job type:
  // a Load in + Empty out job has no load-out/empty-in pair.
  const lr = await query('SELECT job_type FROM loads WHERE id = $1', [req.params.id]);
  const jt = lr.rows.length ? (lr.rows[0].job_type || 'standard') : 'standard';
  const need = jt === 'in_out_empty' ? ['load_in', 'empty_out'] : ['load_out', 'empty_in'];
  const labels = { load_in: 'load-in', load_out: 'load-out', empty_in: 'empty-in', empty_out: 'empty-out' };
  const cnt = await query(
    'SELECT stage, COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = ANY($2) GROUP BY stage',
    [req.params.id, need]
  );
  const have = {};
  cnt.rows.forEach(r => { have[r.stage] = parseInt(r.n, 10); });
  if (!have[need[0]] || !have[need[1]]) {
    return res.redirect('/loads?notice=' + encodeURIComponent(`Tickets are not all in yet — ticket approval needs the ${labels[need[0]]} ticket AND the ${labels[need[1]]} ticket on file.`));
  }
  await query('UPDATE loads SET tickets_ok = TRUE WHERE id = $1', [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

// Owner close-out ("증거 없이 완료", 2026-11-30): mark a load complete
// without its paper evidence (lost tickets, pre-portal loads, an
// owner-confirmed return with no receipt). Display-only: the flag
// removes the load from every missing-evidence list; money, dates,
// progress and the approval flags are untouched. Reversible.
router.post('/:id/waive-evidence', requireLogin, requireAdmin, async (req, res) => {
  await query('UPDATE loads SET evidence_waived = TRUE, evidence_waived_on = CURRENT_DATE WHERE id = $1', [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

router.post('/:id/unwaive-evidence', requireLogin, requireAdmin, async (req, res) => {
  await query('UPDATE loads SET evidence_waived = FALSE, evidence_waived_on = NULL WHERE id = $1', [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

// Admin confirm (simplified — Eric, 2026-12-24). ONE confirm
// concept for the whole portal: a load is open (pending) or closed
// (confirmed), nothing in between.
//   1. The POD is the one hard document. A job with a delivery step
//      (standard / Load in + Load out) cannot be confirmed without
//      the signed POD on file — no POD, no confirm, the driver goes
//      back for it. (A Load in + Empty out job has no delivery and
//      no POD step.)
//   2. Terminal (EIR) tickets never gate anything: they are
//      optional attachments. No memo path, no marker — the old
//      검증 미완 (confirmed_without_tickets) concept is retired.
//   3. The one exception: when the POD itself is missing, the owner
//      can still close the load from the confirm-form page. The
//      close records only WHO confirmed and WHEN (confirmed_by /
//      confirmed_at on the load, plus the load_changes row) — no
//      permanent "unverified" label stays on the record.
// Confirming a load also confirms its transactions, so the owner's
// one act is the confirm for every layer.
async function confirmEvidence(load) {
  const jt = load.job_type || 'standard';
  const cnt = await query(
    "SELECT COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = 'pod'",
    [load.id]
  );
  // Prepull-only records (2026-12-06 print fix): a yard pull-out order
  // is finished when the container is on the yard — there is no
  // delivery step and no POD exists for it by nature, so the POD
  // gate must not apply. When a load's ONLY money is the prepull
  // (every delivery component is $0), it confirms like a
  // no-delivery job. Any load carrying delivery money still needs
  // its POD — unchanged.
  const deliveryMoney = num(load.rate) + num(load.return_fee) + num(load.reefer)
    + num(load.detention) + num(load.overweight) + num(load.fsc) + num(load.yard_fee);
  const prepullOnly = deliveryMoney === 0 && num(load.prepull) > 0;
  return {
    needsPod: jt !== 'in_out_empty' && !prepullOnly,
    hasPod: parseInt(cnt.rows[0].n, 10) > 0,
  };
}

router.post('/:id/confirm', requireLogin, requireAdmin, async (req, res) => {
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  const load = existing.rows[0];
  if (load.status === 'confirmed') {
    return res.redirect('/loads?notice=' + encodeURIComponent('That load is already confirmed.'));
  }
  const ev = await confirmEvidence(load);
  // POD missing: only the confirm-form page's explicit exception
  // post may close the load; a bare list-button post is sent there.
  if (ev.needsPod && !ev.hasPod && req.body.exception !== '1') {
    return res.redirect(`/loads/${load.id}/confirm-form`);
  }
  const by = req.session.user.username;
  try {
    await query(
      `UPDATE loads SET status = 'confirmed', dispatch_ok = TRUE, tickets_ok = TRUE,
              confirmed_without_tickets = FALSE, confirm_memo = NULL,
              confirmed_by = $2, confirmed_at = NOW()
        WHERE id = $1`,
      [load.id, by]
    );
  } catch (e) {
    // The who/when columns land with this build's schema append,
    // which deploys first; if they are somehow absent, confirm the
    // load anyway rather than crash the process (Nov 23 lesson).
    console.error('confirm who/when write failed, confirming without it:', e.message);
    await query(
      "UPDATE loads SET status = 'confirmed', dispatch_ok = TRUE, tickets_ok = TRUE WHERE id = $1",
      [load.id]
    );
  }
  await query(
    'INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value) VALUES ($1,$2,$3,$4,$5)',
    [load.id, by, 'status', 'pending', 'confirmed']
  );
  // The owner's confirm is the confirm for every layer: the load's
  // transactions confirm with it (memo-closed rows keep their own
  // state — sync never touches them, and neither does this).
  try {
    await query(
      `UPDATE transactions SET confirm_state = 'confirmed', confirmed_by = $2,
              confirmed_at = NOW(), updated_at = NOW()
        WHERE load_id = $1 AND source = 'load' AND confirm_state = 'unconfirmed'`,
      [load.id, 'owner:' + by]
    );
  } catch (e) {
    console.error('confirm: transaction confirm failed (load still confirmed):', e.message);
  }
  res.redirect('/loads');
});

// Exception-confirm page (no JS dialog, the delete-form pattern):
// shown only when the POD itself is missing. The owner closes the
// load anyway; the record keeps who closed it and when — nothing
// else, no label.
router.get('/:id/confirm-form', requireLogin, requireAdmin, async (req, res) => {
  const r = await query(
    `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id WHERE l.id = $1`,
    [req.params.id]
  );
  if (!r.rows.length) return res.redirect('/loads');
  const load = r.rows[0];
  if (load.status === 'confirmed') {
    return res.redirect('/loads?notice=' + encodeURIComponent('That load is already confirmed.'));
  }
  const ev = await confirmEvidence(load);
  if (!ev.needsPod || ev.hasPod) {
    return res.redirect('/loads?notice=' + encodeURIComponent('The POD is on file for this load — the Confirm button finishes it in one click.'));
  }
  res.render('load-confirm', {
    load,
    isAdmin: isAdmin(req),
  });
});

// Delete confirmation page (no JS dialog, so it works everywhere).
router.get('/:id/delete-form', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const r = await query(
    `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id WHERE l.id = $1`,
    [req.params.id]
  );
  if (!r.rows.length) return res.redirect('/loads');
  if (scope && r.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  res.render('load-delete', { load: r.rows[0], isAdmin: isAdmin(req) });
});

router.post('/:id/delete', requireLogin, async (req, res) => {
  const scope = scopedDriverId(req);
  const existing = await query('SELECT * FROM loads WHERE id = $1', [req.params.id]);
  if (!existing.rows.length) return res.redirect('/loads');
  if (scope && existing.rows[0].driver_id !== scope) return res.status(403).send('Forbidden.');
  if (scope && existing.rows[0].status === 'confirmed') {
    return res.status(403).send('This load is confirmed. Ask the owner to delete it.');
  }
  if (existing.rows[0].ticket_photo) {
    const p = path.join(__dirname, '..', existing.rows[0].ticket_photo);
    fs.unlink(p, () => {});
  }
  await query('DELETE FROM loads WHERE id = $1', [req.params.id]);
  res.redirect('/loads');
});

// --- Prepull work (Eric, 2026-11-14) --------------------------------
// Standard cases live in the system so they are certain and every
// driver can check his own record; exceptions stay with the owner
// off-system. A submission REQUIRES the terminal ticket photo.

router.post('/prepulls', requireLogin, uploadMem.single('photo'), async (req, res) => {
  const scope = scopedDriverId(req);
  const driver_id = scope || parseInt(req.body.driver_id, 10);
  if (!driver_id) return res.redirect('/loads');
  const kind = req.body.kind === 'load_out' ? 'load_out' : 'empty_return';
  const amount = kind === 'load_out' ? 75 : 60;
  const container = (req.body.container_no || '').trim().toUpperCase();
  const workDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.work_date || '') ? req.body.work_date : toISODate(new Date());
  if (!container || !req.file) {
    return res.redirect('/loads?notice=' + encodeURIComponent('A prepull needs the container number AND the terminal ticket photo — no ticket, no credit.'));
  }
  const m = await query(
    'SELECT id FROM loads WHERE container_no = $1 AND driver_id <> $2 ORDER BY load_date DESC LIMIT 1',
    [container, driver_id]);
  // Yard pickup (Eric, 2026-11-16): an empty return that started at
  // the S&L yard is marked as such — approving it closes the yard-drop
  // record on the load that left the container there.
  const fromYard = kind === 'empty_return' && req.body.from_yard === '1';
  console.log('[evidence] ' + new Date().toISOString() + ' prepull upload kind=' + kind
    + ' container=' + container + ' bytes=' + (req.file.buffer ? req.file.buffer.length : 0)
    + ' by=' + req.session.user.username);
  const { text } = await ocrBuffer(req.file.buffer);
  await query(
    `INSERT INTO prepulls (driver_id, work_date, kind, container_no, amount, load_id, photo_data, photo_mime, ocr_text, created_by, from_yard)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [driver_id, workDate, kind, container, amount, m.rows.length ? m.rows[0].id : null,
     req.file.buffer, req.file.mimetype || 'image/jpeg', text || null, req.session.user.username, fromYard]);
  // Day-flow (2026-12-28): a prepull filed from the /day page returns there.
  if (req.body.return_to === 'day') {
    const dayBase = scope ? '/day?day=' + workDate : '/day?driver_id=' + driver_id + '&day=' + workDate;
    return res.redirect(dayBase + '&notice=' + encodeURIComponent('Prepull submitted — it pays once the owner approves it.'));
  }
  res.redirect('/loads?day=' + workDate + '&notice=' + encodeURIComponent('Prepull submitted — it pays once the owner approves it.'));
});

router.get('/prepulls/:id/photo', requireLogin, async (req, res) => {
  const r = await query('SELECT driver_id, photo_data, photo_mime FROM prepulls WHERE id = $1', [req.params.id]);
  if (!r.rows.length || !r.rows[0].photo_data) return res.status(404).send('No photo');
  const scope = scopedDriverId(req);
  if (scope && scope !== r.rows[0].driver_id) return res.status(403).send('Not your prepull');
  res.type(r.rows[0].photo_mime || 'image/jpeg').send(r.rows[0].photo_data);
});

router.post('/prepulls/:id/approve', requireLogin, requireAdmin, async (req, res) => {
  const r = await query('SELECT * FROM prepulls WHERE id = $1', [req.params.id]);
  if (!r.rows.length) return res.redirect('/loads');
  const p = r.rows[0];
  await query("UPDATE prepulls SET status = 'approved', decided_at = now() WHERE id = $1", [p.id]);
  // Yard pickup closes the drop: an approved empty return whose
  // container was left at the yard ends that load's yard record. (The
  // −$60 yard fee on the drop load already stands — the deduction box
  // below is for the ordinary matched-load case, and the owner simply
  // leaves it unchecked for yard returns.)
  if (p.kind === 'empty_return') {
    await query(
      `UPDATE loads SET yard_cleared_on = $1
       WHERE yard_drop = TRUE AND yard_cleared_on IS NULL
         AND UPPER(container_no) = $2 AND yard_drop_on <= $1`,
      [p.work_date, String(p.container_no).toUpperCase()]
    );
  }
  // One approval books BOTH sides: the worker's credit (via settlement)
  // and — when the owner leaves the box checked — the deduction on the
  // matched load, logged like every other load change.
  if (req.body.apply_deduction === '1' && p.load_id) {
    const lr = await query('SELECT prepull FROM loads WHERE id = $1', [p.load_id]);
    if (lr.rows.length) {
      const oldV = parseFloat(lr.rows[0].prepull);
      const newV = Math.round((oldV - parseFloat(p.amount)) * 100) / 100;
      await query('UPDATE loads SET prepull = $1 WHERE id = $2', [newV, p.load_id]);
      await query(
        `INSERT INTO load_changes (load_id, changed_by, field, old_value, new_value)
         VALUES ($1,$2,'prepull',$3,$4)`,
        [p.load_id, req.session.user.username, String(oldV), String(newV)]);
    }
  }
  // Transaction layer: the approved piece syncs, and so does the
  // load it belongs to (its piece drivers / yard clear may have
  // just changed).
  await safeSyncPrepull(p.id);
  if (p.load_id) await safeSyncLoad(p.load_id);
  if (p.kind === 'empty_return') {
    const yl = await query(
      'SELECT id FROM loads WHERE yard_drop = TRUE AND UPPER(container_no) = $1 ORDER BY id DESC LIMIT 1',
      [String(p.container_no).toUpperCase()]
    );
    if (yl.rows.length) await safeSyncLoad(yl.rows[0].id);
  }
  res.redirect(req.get('Referrer') || '/loads');
});

router.post('/prepulls/:id/reject', requireLogin, requireAdmin, async (req, res) => {
  await query("UPDATE prepulls SET status = 'rejected', decided_at = now() WHERE id = $1", [req.params.id]);
  res.redirect(req.get('Referrer') || '/loads');
});

// ---- Terminal visit entry (Eric, 2026-12-04) ----------------------
// The entry unit is ONE TERMINAL VISIT, not one load: the driver
// rolls in with an empty and rolls out with the next load, and the
// one gate photo covers both moves. Filing the two halves as
// separate loads broke that connection — the return half showed as
// missing on one load while the pickup waited on another. Here the
// SAME uploaded photo is filed as the empty-in ticket on the
// returned load and as the load-out ticket on the picked-up load,
// through the same saveEvidence / clickAdvance path the click
// buttons use — no parallel evidence store, no second progress
// logic. The money unit stays the load, exactly as before.
// Story redesign Stage 1 (2026-12-11): a visit NEVER creates a
// load. The old "new pickup" branch built a load record out of a
// gate-photo upload — the creation path behind the phantom rows.
// Loads are created from the order only (New / Add load); a visit
// files its photo on loads that already exist, and submitting the
// visit is the driver's click-confirmation for both halves.
// Permissions match evidence upload: whoever may upload evidence to
// a load may file a visit for it, and a driver only ever touches his
// own loads. Both sides are validated BEFORE any write, so a refused
// visit saves nothing. (This codebase runs no multi-statement
// transactions anywhere; validate-first is its atomicity pattern.)

router.get('/visit', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const scopeSql = scope ? 'AND l.driver_id = $1' : '';
    const params = scope ? [scope] : [];
    // Return candidates: delivered, the empty still out, and not
    // waiting at the yard (a yard container's terminal run is claimed
    // as a prepull instead). A Load in · Empty out job is excluded —
    // its closing ticket is the empty-out, filed on the load itself.
    const ret = await query(
      `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id
        WHERE l.progress = 'delivered' AND NOT COALESCE(l.yard_drop, FALSE)
          AND COALESCE(l.job_type, 'standard') <> 'in_out_empty' ${scopeSql}
        ORDER BY l.load_date ASC, l.id ASC`, params);
    // Pickup candidates: entered already, still awaiting pickup.
    const pick = await query(
      `SELECT l.*, d.name AS driver_name FROM loads l JOIN drivers d ON d.id = l.driver_id
        WHERE l.progress = 'scheduled'
          AND COALESCE(l.job_type, 'standard') <> 'in_out_empty' ${scopeSql}
        ORDER BY l.load_date ASC, l.id ASC`, params);
    const drivers = await query('SELECT * FROM drivers ORDER BY name');
    res.render('load-visit', {
      returns: ret.rows, pickups: pick.rows, drivers: drivers.rows,
      trucks: await truckList(),
      isAdmin: isAdmin(req), scopedDriverId: scope,
      today: toISODate(new Date()),
      notice: req.query.notice || null,
    });
  } catch (e) {
    console.error('visit form failed:', e);
    return res.status(500).send('Failed to load. Please try again.');
  }
});

router.post('/visit', requireLogin, uploadMem.single('photo'), async (req, res) => {
  const scope = scopedDriverId(req);
  const username = req.session.user.username;
  const back = (msg) => res.redirect('/loads/visit?notice=' + encodeURIComponent(msg));
  try {
    if (req.body.pickup_mode === 'new') {
      return back('Loads are created from the order only — enter the load first (New / Add load), then file this visit photo on it. Nothing was saved.');
    }
    if (!req.file) {
      return back('A visit needs the terminal ticket photo — one photo covers the return and the pickup. Nothing was saved.');
    }
    const returnId = parseInt(req.body.return_load_id, 10) || null;
    const pickupMode = req.body.pickup_mode === 'existing' ? 'existing' : 'none';
    const pickupId = pickupMode === 'existing' ? (parseInt(req.body.pickup_load_id, 10) || null) : null;
    if (!returnId && pickupMode === 'none') {
      return back('Pick at least one side — an empty return, a pickup, or both. Nothing was saved.');
    }
    if (pickupMode === 'existing' && !pickupId) {
      return back('Pick the load you picked up — or choose "No pickup this visit". Nothing was saved.');
    }
    if (returnId && pickupId && returnId === pickupId) {
      return back('The return and the pickup cannot be the same load. Nothing was saved.');
    }

    // ---- Validate EVERYTHING before any write. ----
    let returnLoad = null;
    if (returnId) {
      const r = await query('SELECT * FROM loads WHERE id = $1', [returnId]);
      if (!r.rows.length) return back('That return load no longer exists. Nothing was saved.');
      returnLoad = r.rows[0];
      if (scope && returnLoad.driver_id !== scope) return res.status(403).send('Forbidden.');
      if (returnLoad.progress === 'returned') {
        return back(`${returnLoad.container_no || 'That load'} is already returned — a load cannot be returned twice. Nothing was saved.`);
      }
      if (returnLoad.progress !== 'delivered') {
        return back(`${returnLoad.container_no || 'That load'} is not waiting for its empty return. Nothing was saved.`);
      }
      if (returnLoad.yard_drop) {
        return back(`${returnLoad.container_no || 'That load'} is waiting at the S&L yard — its terminal run is claimed as a yard prepull, not a visit. Nothing was saved.`);
      }
      if ((returnLoad.job_type || 'standard') === 'in_out_empty') {
        return back('That is a Load in · Empty out job — its closing ticket is the empty-out, filed on the load itself. Nothing was saved.');
      }
      const ev = await query(
        "SELECT COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = 'empty_in'", [returnLoad.id]);
      if (parseInt(ev.rows[0].n, 10) > 0) {
        return back(`${returnLoad.container_no || 'That load'} already has its empty-in ticket on file. Nothing was saved.`);
      }
    }
    let pickupLoad = null;
    if (pickupMode === 'existing') {
      const r = await query('SELECT * FROM loads WHERE id = $1', [pickupId]);
      if (!r.rows.length) return back('That pickup load no longer exists. Nothing was saved.');
      pickupLoad = r.rows[0];
      if (scope && pickupLoad.driver_id !== scope) return res.status(403).send('Forbidden.');
      if (pickupLoad.progress !== 'scheduled') {
        return back(`${pickupLoad.container_no || 'That load'} is already picked up — a load cannot be picked up twice. Nothing was saved.`);
      }
      const ev = await query(
        "SELECT COUNT(*) AS n FROM load_evidence WHERE load_id = $1 AND stage = 'load_out'", [pickupLoad.id]);
      if (parseInt(ev.rows[0].n, 10) > 0) {
        return back(`${pickupLoad.container_no || 'That load'} already has its load-out ticket on file. Nothing was saved.`);
      }
    }

    // ---- Writes: file the one photo on both loads through the
    // existing path, then confirm both steps — submitting the visit
    // is the driver's click for the return and the pickup alike. ----
    const done = [];
    if (returnLoad) {
      const saved = await saveEvidence(returnLoad.id, 'empty_in', req.file, username);
      await checkTicketContainer(returnLoad, saved.extracted, username);
      await clickAdvance(returnLoad, 'empty_in', username);
      await safeSyncLoad(returnLoad.id);
      done.push(`${returnLoad.container_no || 'Load'} — empty returned`);
    }
    if (pickupLoad) {
      const saved = await saveEvidence(pickupLoad.id, 'load_out', req.file, username);
      await checkTicketContainer(pickupLoad, saved.extracted, username);
      await clickAdvance(pickupLoad, 'load_out', username);
      await safeSyncLoad(pickupLoad.id);
      done.push(`${pickupLoad.container_no || 'Load'} — picked up`);
    }
    const msg = 'Visit recorded: ' + done.join(' · ') + '.';
    return res.redirect((scope ? '/loads?day=' + toISODate(new Date()) + '&' : '/loads?')
      + 'notice=' + encodeURIComponent(msg));
  } catch (e) {
    console.error('visit entry failed:', e);
    return res.status(500).send('Visit entry failed. Please try again.');
  }
});

module.exports = router;
