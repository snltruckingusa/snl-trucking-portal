// Completeness — the grammar's done/not-done test, defined ONCE here
// and read by Home (the Not Done box), My Truck & File, and the
// document save paths (overhaul, Eric, 2026-12-29).
//
// THE RULE: pink = unfinished, green = truly complete. A document
// whose type carries an expiry date is NOT complete without that
// date on file — it cannot be saved/closed as complete, and a record
// already stored complete-but-missing-expiry READS as incomplete
// everywhere (the stored row is never mutated by this module; only
// its displayed status changes).
//
// "Expiry-carrying" follows the existing document model: the
// `expires: true` flags in lib/checklists (DRIVER_DOC_CHECKLIST /
// VEHICLE_DOC_CHECKLIST). 'registration' also appears as a driver
// document category (routes/documents.js CATEGORIES) and is an
// expiry-carrying type there too.
const { DRIVER_DOC_CHECKLIST, VEHICLE_DOC_CHECKLIST } = require('./checklists');

const EXPIRY_DOC_CATS = new Set(
  DRIVER_DOC_CHECKLIST.filter((c) => c.expires).map((c) => c.key).concat(['registration'])
);
// Vehicle: every expires:true type except the optional permit (a
// truck may legitimately not have one; if one is uploaded it is
// judged like the others by vehicleItemState below, but an upload
// is not blocked for its date — see routes/mytruck.js note).
const EXPIRY_VEHICLE_CATS = new Set(
  VEHICLE_DOC_CHECKLIST.filter((c) => c.expires && !c.optional).map((c) => c.key)
);

function expiryRequiredDoc(category) {
  return EXPIRY_DOC_CATS.has(category);
}
function expiryRequiredVehicle(category) {
  return EXPIRY_VEHICLE_CATS.has(category);
}

function isPast(iso, todayISO) {
  return !!iso && String(iso).slice(0, 10) < todayISO;
}

// State of one driver-checklist item ({ ...checklist, doc }).
// done only when the record is confirmed, carries its expiry date
// when the type requires one, and that date has not passed.
function docItemState(item, todayISO) {
  const doc = item.doc || null;
  if (!doc) return { done: false, reason: 'missing', label: 'Missing' };
  if (doc.status === 'pending') return { done: false, reason: 'pending', label: 'Waiting for owner review', doc };
  if (item.expires && !doc.expires_on) return { done: false, reason: 'no-expiry', label: 'Expiry date missing', doc };
  if (item.expires && isPast(doc.expires_on, todayISO)) return { done: false, reason: 'expired', label: 'Expired', doc };
  return { done: true, reason: null, label: 'On file', doc };
}

// State of one vehicle-checklist item ({ ...checklist, doc, pendingDoc }).
// `doc` is the newest CONFIRMED copy (lib/checklists vehicleChecklist).
function vehicleItemState(item, todayISO) {
  const doc = item.doc || null;
  if (!doc) {
    if (item.pendingDoc) return { done: false, reason: 'pending', label: 'Waiting for owner review', doc: item.pendingDoc };
    if (item.optional) return { done: true, reason: null, label: 'Not needed', doc: null };
    return { done: false, reason: 'missing', label: 'Missing' };
  }
  if (item.expires && !doc.expires_on) return { done: false, reason: 'no-expiry', label: 'Expiry date missing', doc };
  if (item.expires && isPast(doc.expires_on, todayISO)) return { done: false, reason: 'expired', label: 'Expired', doc };
  return { done: true, reason: null, label: 'On file', doc };
}

module.exports = {
  EXPIRY_DOC_CATS,
  EXPIRY_VEHICLE_CATS,
  expiryRequiredDoc,
  expiryRequiredVehicle,
  docItemState,
  vehicleItemState,
};
