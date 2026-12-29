// My Truck & File (overhaul, Eric, Dec 29, 2026): the driver's
// My Truck and My File sections MERGED into one page of wallet
// boxes — "My Profile" (folded one line; opens to the profile
// fields), "My Documents" (numbered rows), and the truck's
// documents box likewise. Grammar: green = complete, pink = not.
// Completeness is judged by lib/completeness (a document whose
// type carries an expiry date is NOT complete without that date —
// the Green medical-card case). This router is READ-ONLY: every
// form posts to the existing /documents and /mytruck endpoints,
// so no upload, review or money path is duplicated here.
const express = require('express');
const { query } = require('../db');
const { requireLogin, scopedDriverId, isAdmin, toISODate } = require('../lib/helpers');
const { docChecklist, vehicleChecklist, profileChecklist } = require('../lib/checklists');
const { docItemState, vehicleItemState } = require('../lib/completeness');

const router = express.Router();

const DOC_CATEGORIES = {
  cdl: 'CDL', medical_card: 'Medical Card', twic: 'TWIC Card', mvr: 'MVR',
  contract: 'Contract', w9: 'W-9', drug_test: 'Drug Test Result',
  clearinghouse: 'Clearinghouse Query', road_test: 'Road Test Record',
  application: 'Application', annual_review: 'Annual Review',
  clearinghouse_consent: 'Clearinghouse Consent',
  safety_history: 'Safety Performance History', registration: 'Registration',
  other: 'Other',
};
const VD_CATEGORIES = {
  registration: 'Registration / Cab Card', annual_inspection: 'Annual Inspection',
  insurance: 'Insurance', permit: 'Overweight Permit', title_lease: 'Title / Lease',
  other: 'Other',
};

router.get('/', requireLogin, async (req, res) => {
  try {
    const scope = scopedDriverId(req);
    const admin = isAdmin(req);
    if (!scope && !admin) return res.redirect('/');

    let driver = null;
    let drivers = [];
    if (scope) {
      driver = (await query('SELECT * FROM drivers WHERE id = $1', [scope])).rows[0] || null;
    } else {
      drivers = (await query('SELECT * FROM drivers ORDER BY name')).rows;
      const eric = drivers.find((x) => x.name === 'Dong Sung Lee');
      const pick = parseInt(req.query.driver_id, 10) || (eric ? eric.id : (drivers[0] && drivers[0].id));
      driver = drivers.find((x) => x.id === pick) || null;
    }
    if (!driver) return res.redirect('/');

    const todayISO = toISODate(new Date());
    const docs = (await query(
      'SELECT id, driver_id, category, original_name, mime_type, size_bytes, expires_on, status, uploaded_at, is_duplicate, signed_by, signed_at, upload_reason FROM documents WHERE driver_id = $1 ORDER BY category, uploaded_at DESC',
      [driver.id]
    )).rows;
    const pendingChange = scope ? (await query(
      "SELECT * FROM profile_changes WHERE driver_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      [driver.id]
    )).rows[0] || null : null;

    const profileItems = profileChecklist(driver);
    const docItems = docChecklist(docs).map((item) => ({ item, state: docItemState(item, todayISO) }));

    const truck = driver.truck_number || '';
    const vdocs = truck ? (await query(
      "SELECT id, category, original_name, mime_type, expires_on, uploaded_at, status, uploaded_by FROM vehicle_docs WHERE REPLACE(truck_number, '#', '') = REPLACE($1, '#', '') ORDER BY category, uploaded_at DESC",
      [truck]
    )).rows : [];
    const vehicleItems = vehicleChecklist(vdocs).map((item) => ({ item, state: vehicleItemState(item, todayISO) }));
    const vehicle = truck ? (await query(
      "SELECT * FROM vehicles WHERE REPLACE(truck_number, '#', '') = REPLACE($1, '#', '') ORDER BY (CASE WHEN vin IS NULL OR vin = '' THEN 1 ELSE 0 END), updated_at DESC NULLS LAST LIMIT 1",
      [truck]
    )).rows[0] || null : null;

    return res.render('myfile', {
      isAdmin: admin, mode: scope ? 'driver' : 'admin',
      driver, drivers, truck, vehicle,
      profileItems, profileDone: profileItems.every((i) => i.done),
      pendingChange, docItems, vehicleItems,
      categories: DOC_CATEGORIES, vdCategories: VD_CATEGORIES,
      notice: req.query.notice || '',
      todayISO,
    });
  } catch (e) {
    console.error('myfile GET failed:', e);
    return res.status(500).send('My Truck & File failed to load. Please try again.');
  }
});

module.exports = router;
