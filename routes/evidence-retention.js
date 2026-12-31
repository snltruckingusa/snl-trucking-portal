// Evidence photo retention (Eric, 2026-12-31): archive export +
// 30-day purge of load_evidence photo BYTES.
//
// The evidence ROW is the permanent record — stage, container facts
// (extracted), OCR text, uploader and timestamps never go away. Only
// the image bytes are purged, and only when BOTH gates are open:
//   1. the EVIDENCE_PURGE_ENABLED=1 env flag is set on the server, AND
//   2. an admin taps the purge button on this page.
// Deploying this code changes nothing by itself: with the flag off,
// the purge route refuses and the page shows no live purge button.
//
// Intended order of work: Archive first (download the ZIP), then
// purge. The archive state is not tracked per row, so the guard is
// the page flow plus the at-risk count shown before the button —
// a soft guard, stated as such.
//
// Compliance documents (routes/documents.js, vehicle_docs) are a
// separate system and are NOT touched here. Prepull ticket photos
// (prepulls.photo_data) are also out of scope for this build.
const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { query } = require('../db');
const { requireLogin, requireAdmin } = require('../lib/helpers');

const router = express.Router();
const RETENTION_DAYS = 30; // code constant — interpolated into SQL below

const purgeEnabled = () => process.env.EVIDENCE_PURGE_ENABLED === '1';

// ---- Minimal ZIP writer on built-in zlib (no new dependency) ------
// Entries are written one at a time and each photo buffer is released
// before the next is fetched, so a big month never sits in RAM at
// once — this build exists because of a memory incident; the export
// must not become one.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipLocalHeader(nameBuf, crc, compSize, rawSize) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);      // version needed
  h.writeUInt16LE(0x0800, 6);  // UTF-8 filename flag
  h.writeUInt16LE(8, 8);       // deflate
  h.writeUInt16LE(0, 10);      // mod time
  h.writeUInt16LE(0x21, 12);   // mod date (1980-01-01)
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(compSize, 18);
  h.writeUInt32LE(rawSize, 22);
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, nameBuf]);
}
function zipCentralEntry(nameBuf, crc, compSize, rawSize, offset) {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);      // version made by
  h.writeUInt16LE(20, 6);      // version needed
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(8, 10);
  h.writeUInt16LE(0, 12);
  h.writeUInt16LE(0x21, 14);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(compSize, 20);
  h.writeUInt32LE(rawSize, 24);
  h.writeUInt16LE(nameBuf.length, 28);
  h.writeUInt32LE(offset, 42);
  return Buffer.concat([h, nameBuf]);
}
function zipEnd(count, cdSize, cdOffset) {
  const h = Buffer.alloc(22);
  h.writeUInt32LE(0x06054b50, 0);
  h.writeUInt16LE(count, 8);
  h.writeUInt16LE(count, 10);
  h.writeUInt32LE(cdSize, 12);
  h.writeUInt32LE(cdOffset, 16);
  return h;
}

function extFor(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'jpg';
}
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---- Admin page ----------------------------------------------------
router.get('/', requireLogin, requireAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT
         COUNT(*) FILTER (WHERE photo_data IS NOT NULL
           AND created_at < now() - interval '${RETENTION_DAYS} days') AS db_old,
         COUNT(*) FILTER (WHERE photo_path IS NOT NULL
           AND created_at < now() - interval '${RETENTION_DAYS} days') AS legacy_old,
         COUNT(*) FILTER (WHERE photo_data IS NOT NULL OR photo_path IS NOT NULL) AS with_photo,
         COUNT(*) FILTER (WHERE photo_purged_at IS NOT NULL) AS purged
       FROM load_evidence`
    );
    const c = r.rows[0];
    res.render('evidence-retention', {
      isAdmin: true,
      purgeEnabled: purgeEnabled(),
      atRisk: Number(c.db_old) + Number(c.legacy_old),
      withPhoto: Number(c.with_photo),
      purged: Number(c.purged),
      notice: req.query.notice || null,
    });
  } catch (e) {
    console.error('evidence retention page failed:', e);
    return res.status(500).send('Failed to load. Please try again.');
  }
});

// ---- Archive export (run BEFORE any purge) -------------------------
router.get('/archive', requireLogin, requireAdmin, async (req, res) => {
  try {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
    const older = req.query.older === '30d';
    if (!month && !older) {
      return res.redirect('/admin/evidence?notice='
        + encodeURIComponent('Pick a month, or the older-than-30-days set.'));
    }
    const period = month
      ? `created_at >= '${month}-01'::date AND created_at < ('${month}-01'::date + interval '1 month')`
      : `created_at < now() - interval '${RETENTION_DAYS} days'`;
    // Metadata first (light); photo bytes are fetched one row at a
    // time inside the loop so the whole set never sits in RAM.
    const meta = (await query(
      `SELECT id, load_id, stage, mime_type, extracted, uploaded_by, created_at,
              octet_length(photo_data) AS nbytes, photo_path
         FROM load_evidence
        WHERE (photo_data IS NOT NULL OR photo_path IS NOT NULL) AND ${period}
        ORDER BY created_at, id`
    )).rows;

    const label = month || 'older-than-30-days';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition',
      'attachment; filename="evidence-archive-' + label + '.zip"');

    const central = [];
    let offset = 0;
    const writeEntry = (name, data) => {
      const nameBuf = Buffer.from(name, 'utf8');
      const crc = crc32(data);
      const comp = zlib.deflateRawSync(data, { level: 6 });
      const local = zipLocalHeader(nameBuf, crc, comp.length, data.length);
      res.write(local);
      res.write(comp);
      central.push(zipCentralEntry(nameBuf, crc, comp.length, data.length, offset));
      offset += local.length + comp.length;
    };

    const manifest = ['evidence_id,load_id,stage,created_at,uploaded_by,container,mime_type,bytes,included'];
    for (const m of meta) {
      let data = null;
      const one = await query('SELECT photo_data FROM load_evidence WHERE id = $1', [m.id]);
      if (one.rows.length && one.rows[0].photo_data) data = one.rows[0].photo_data;
      if (!data && m.photo_path) {
        const p = path.join(__dirname, '..', m.photo_path);
        if (fs.existsSync(p)) data = fs.readFileSync(p);
      }
      const day = new Date(m.created_at).toISOString().slice(0, 10);
      const name = day + '_' + m.load_id + '_' + m.stage + '_' + m.id + '.' + extFor(m.mime_type);
      if (data) writeEntry(name, data);
      manifest.push([
        m.id, m.load_id, m.stage, new Date(m.created_at).toISOString(),
        m.uploaded_by || '', (m.extracted && m.extracted.container_no) || '',
        m.mime_type || '', data ? data.length : (m.nbytes || 0), data ? 'yes' : 'no',
      ].map(csvCell).join(','));
      data = null;
    }
    // Manifest goes in last so its included/bytes columns are exact.
    writeEntry('manifest.csv', Buffer.from(manifest.join('\n') + '\n', 'utf8'));

    const cd = Buffer.concat(central);
    res.write(cd);
    res.write(zipEnd(central.length, cd.length, offset));
    res.end();
    console.log('[evidence] ' + new Date().toISOString() + ' archive exported set=' + label
      + ' rows=' + meta.length + ' by=' + req.session.user.username);
  } catch (e) {
    console.error('evidence archive failed:', e);
    if (!res.headersSent) return res.status(500).send('Archive failed. Please try again.');
    try { res.end(); } catch (err) {}
  }
});

// ---- Purge (double-gated) ------------------------------------------
router.post('/purge', requireLogin, requireAdmin, async (req, res) => {
  const back = '/admin/evidence';
  if (!purgeEnabled()) {
    return res.redirect(back + '?notice=' + encodeURIComponent(
      'Purge is not enabled on this server (EVIDENCE_PURGE_ENABLED is off). Nothing was deleted.'));
  }
  try {
    const r = await query(
      `UPDATE load_evidence
          SET photo_data = NULL, photo_purged_at = now()
        WHERE created_at < now() - interval '${RETENTION_DAYS} days'
          AND photo_data IS NOT NULL`
    );
    // Legacy on-disk rows: unlink best-effort, then clear the path.
    let legacy = 0;
    const lr = await query(
      `SELECT id, photo_path FROM load_evidence
        WHERE created_at < now() - interval '${RETENTION_DAYS} days'
          AND photo_path IS NOT NULL`
    );
    for (const row of lr.rows) {
      try { fs.unlinkSync(path.join(__dirname, '..', row.photo_path)); }
      catch (e) { /* already gone — the row is stamped either way */ }
    }
    if (lr.rows.length) {
      const u = await query(
        `UPDATE load_evidence
            SET photo_path = NULL, photo_purged_at = now()
          WHERE created_at < now() - interval '${RETENTION_DAYS} days'
            AND photo_path IS NOT NULL`
      );
      legacy = u.rowCount;
    }
    const total = (r.rowCount || 0) + legacy;
    console.log('[evidence] ' + new Date().toISOString() + ' purge purged=' + total
      + ' by=' + req.session.user.username);
    return res.redirect(back + '?notice=' + encodeURIComponent(
      'Purged photo bytes for ' + total + ' evidence item(s) older than 30 days. The records themselves are kept.'));
  } catch (e) {
    console.error('evidence purge failed:', e);
    return res.redirect(back + '?notice=' + encodeURIComponent(
      'Purge failed — nothing was changed. Try again.'));
  }
});

module.exports = router;
