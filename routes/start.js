// Getting Started — the new-driver front door (Eric, 2026-11-29).
// NOT a second document system: this page reads the SAME documents
// and checklist as My File (lib/checklists.js) and its upload forms
// post to the existing /documents/upload endpoint. One set of
// records, two doors — new drivers get a guided checklist here,
// everyone manages the same records in My File.
const express = require('express');
const { query } = require('../db');
const { requireLogin, scopedDriverId, isAdmin } = require('../lib/helpers');
const { docChecklist, profileChecklist } = require('../lib/checklists');

const router = express.Router();

router.get('/', requireLogin, async (req, res) => {
  try {
    if (isAdmin(req)) return res.redirect('/audit');
    const scope = scopedDriverId(req);
    if (!scope) return res.redirect('/');
    const driver = (await query('SELECT * FROM drivers WHERE id = $1', [scope])).rows[0];
    if (!driver) return res.redirect('/');
    const docs = (await query(
      'SELECT id, driver_id, category, original_name, mime_type, size_bytes, expires_on, status, uploaded_at, is_duplicate, signed_by, signed_at, upload_reason FROM documents WHERE driver_id = $1 ORDER BY category, uploaded_at DESC',
      [scope]
    )).rows;
    const checklist = docChecklist(docs);
    const mine = checklist.filter((c) => c.who === 'Driver');
    const office = checklist.filter((c) => c.who === 'Company');
    const mineDone = mine.filter((c) => c.doc).length;
    const profile = profileChecklist(driver).filter((i) => !i.owner);
    const profileDone = profile.filter((i) => i.done).length;
    res.render('start', {
      title: 'Getting Started', driver, mine, office, mineDone,
      profile, profileDone,
      allDone: mineDone === mine.length && profileDone === profile.length,
      notice: req.query.notice || '',
    });
  } catch (err) {
    console.error('[start] GET / failed:', err);
    res.status(500).send('This page could not be loaded. Please tell the office.');
  }
});

module.exports = router;
