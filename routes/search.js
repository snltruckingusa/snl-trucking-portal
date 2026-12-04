// Global search (header redesign, Dec 4, 2026): the box in the center
// of the top frame finds loads, drivers and documents from one place.
//
// THE FENCE IS THE FEATURE. Every query below is scoped to exactly
// what the signed-in role may already open — search never widens
// anyone's reach:
//   admin    -> everything: all loads, all drivers, all driver
//               documents.
//   driver   -> ONLY his own loads (driver_id = his linked driver)
//               and ONLY his own documents. No Drivers group at all:
//               another driver's name or truck is not his to find,
//               and no result ever carries a money figure.
//   cpa      -> the accounting fence he already has, nothing more:
//               loads and drivers appear as facts (container, driver,
//               date, lane, status) but every link lands on a page the
//               CPA fence allows — a load links to its Settlement
//               week, a driver to Settlement. His Documents group is
//               business_documents (the /bizdocs he may open), never
//               driver files — driver documents stay out of the CPA's
//               reach entirely, exactly as in server.js.
//   mechanic -> bounced to /mechanic; eld -> bounced to /dvir. The
//               server.js fences already bounce both away from
//               /search and their headers never render the box; the
//               role gate below repeats the bounce so the route stays
//               safe however it is mounted.
//
// Result rows always carry container + driver + date + lane + status
// together, so two similar container numbers can never be confused.
// Matching is a case-insensitive partial match (ILIKE) over container
// number, BOL and both gate PINs (loads), driver name (loads and
// drivers), truck number (drivers), and file name / category /
// driver name (documents). Minimum 3 characters; each group is
// capped at 25 rows with the cap stated on the page.
const express = require('express');
const { query } = require('../db');
const { requireLogin, toISODate, weekStart, PROGRESS_LABELS } = require('../lib/helpers');

const router = express.Router();

const LIMIT = 25;
const MIN_CHARS = 3;

// Category labels mirror routes/documents.js (driver documents).
const DOC_CATEGORIES = {
  cdl: 'CDL', medical_card: 'Medical Card', twic: 'TWIC Card', mvr: 'MVR',
  contract: 'Contract', w9: 'W-9', drug_test: 'Drug Test Result',
  clearinghouse: 'Clearinghouse Query', road_test: 'Road Test Record',
  application: 'Application', annual_review: 'Annual Review',
  clearinghouse_consent: 'Clearinghouse Consent',
  safety_history: 'Safety Performance History', registration: 'Registration',
  other: 'Other',
};

// Escape the ILIKE wildcards so a typed % or _ matches literally.
function likePattern(q) {
  return '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

// load_date arrives as a Date from pg and as a string from test
// fixtures — normalize both to YYYY-MM-DD.
function isoOf(v) {
  if (!v) return '';
  if (typeof v === 'string') return v.slice(0, 10);
  return toISODate(v);
}

// Where a load result may land, per role — always a page that role
// can actually open. CPA never gets /loads (outside his fence), so
// his load link is the Settlement page for the load's week.
function loadHref(role, load) {
  const iso = isoOf(load.load_date);
  if (role === 'admin') return `/loads?from=${iso}&to=${iso}&driver_id=${load.driver_id}`;
  if (role === 'driver') return `/loads?day=${iso}`;
  return `/settlement?week=${toISODate(weekStart(new Date(iso + 'T00:00:00')))}`;
}

router.get('/search', requireLogin, async (req, res) => {
  const u = req.session.user;
  // Role gate (defense in depth — see the header comment).
  if (u.role === 'mechanic') return res.redirect('/mechanic');
  if (u.role === 'eld') return res.redirect('/dvir');

  const role = u.role;
  const scope = role === 'driver' ? u.driver_id : null;
  const q = String(req.query.q || '').trim();

  if (q.length < MIN_CHARS) {
    return res.render('search', {
      q, role, searched: false, tooShort: q.length > 0,
      loads: null, drivers: null, documents: null,
    });
  }

  const pat = likePattern(q);
  try {
    // ---- Loads: container / BOL / PINs / driver name. No money
    // columns are selected — search results are finding aids, not
    // statements, for every role.
    const lr = await query(
      `SELECT l.id, l.driver_id, l.load_date, l.container_no, l.bol_ref,
              l.load_pin, l.empty_pin, l.pickup, l.delivery, l.progress, l.status,
              d.name AS driver_name, d.truck_number AS driver_truck
       FROM loads l JOIN drivers d ON d.id = l.driver_id
       WHERE (l.container_no ILIKE $1 OR l.bol_ref ILIKE $1
              OR l.load_pin ILIKE $1 OR l.empty_pin ILIKE $1 OR d.name ILIKE $1)
         AND ($2::int IS NULL OR l.driver_id = $2::int)
       ORDER BY l.load_date DESC, l.id DESC
       LIMIT $3`,
      [pat, scope, LIMIT + 1]
    );
    const loads = {
      capped: lr.rows.length > LIMIT,
      rows: lr.rows.slice(0, LIMIT).map((l) => ({ ...l, href: loadHref(role, l), iso: isoOf(l.load_date) })),
    };

    // ---- Drivers: admin and cpa only (a driver never searches
    // people). CPA's link stays inside his fence (Settlement).
    let drivers = null;
    if (role === 'admin' || role === 'cpa') {
      const dr = await query(
        `SELECT id, name, truck_number, active FROM drivers
         WHERE name ILIKE $1 OR truck_number ILIKE $1
         ORDER BY name LIMIT $2`,
        [pat, LIMIT + 1]
      );
      drivers = {
        capped: dr.rows.length > LIMIT,
        rows: dr.rows.slice(0, LIMIT).map((d) => ({
          ...d,
          href: role === 'admin' ? `/drivers/${d.id}/overview` : '/settlement',
        })),
      };
    }

    // ---- Documents: driver documents for admin (any driver) and
    // driver (his own only); business documents for the CPA.
    let documents;
    if (role === 'cpa') {
      const br = await query(
        `SELECT id, title, category, period_label, original_name, uploaded_at
         FROM business_documents
         WHERE title ILIKE $1 OR original_name ILIKE $1
            OR category ILIKE $1 OR period_label ILIKE $1
         ORDER BY uploaded_at DESC LIMIT $2`,
        [pat, LIMIT + 1]
      );
      documents = {
        kind: 'business',
        capped: br.rows.length > LIMIT,
        rows: br.rows.slice(0, LIMIT).map((d) => ({ ...d, href: '/bizdocs' })),
      };
    } else {
      const dr = await query(
        `SELECT doc.id, doc.driver_id, doc.category, doc.original_name,
                doc.expires_on, doc.uploaded_at, d.name AS driver_name
         FROM documents doc JOIN drivers d ON d.id = doc.driver_id
         WHERE (doc.original_name ILIKE $1 OR doc.category ILIKE $1 OR d.name ILIKE $1)
           AND ($2::int IS NULL OR doc.driver_id = $2::int)
         ORDER BY doc.uploaded_at DESC LIMIT $3`,
        [pat, scope, LIMIT + 1]
      );
      documents = {
        kind: 'driver',
        capped: dr.rows.length > LIMIT,
        rows: dr.rows.slice(0, LIMIT).map((d) => ({
          ...d,
          categoryLabel: DOC_CATEGORIES[d.category] || d.category,
          href: role === 'admin' ? `/documents?driver_id=${d.driver_id}` : '/documents',
        })),
      };
    }

    return res.render('search', {
      q, role, searched: true, tooShort: false,
      loads, drivers, documents,
      progressLabels: PROGRESS_LABELS, limit: LIMIT,
    });
  } catch (e) {
    console.error('search failed:', e);
    return res.status(500).send('Search failed. Please try again.');
  }
});

module.exports = router;
