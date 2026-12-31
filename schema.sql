-- S&L Trucking LLC — settlement portal schema
-- PostgreSQL 18. Run once:  psql "$DATABASE_URL" -f schema.sql
-- (The app also creates these tables automatically on first start via seed.js
--  if they do not exist, but schema.sql is the authoritative definition.)

CREATE TABLE IF NOT EXISTS drivers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  truck_number TEXT,
  pay_split NUMERIC(5,2) NOT NULL DEFAULT 50,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'driver')),
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS loads (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  load_date DATE NOT NULL,
  container_no TEXT,
  bol_ref TEXT,
  pickup TEXT,
  delivery TEXT,
  appointment TIMESTAMPTZ,
  rate NUMERIC(10,2) NOT NULL DEFAULT 0,
  prepull NUMERIC(10,2) NOT NULL DEFAULT 0,
  reefer NUMERIC(10,2) NOT NULL DEFAULT 0,
  detention NUMERIC(10,2) NOT NULL DEFAULT 0,
  overweight NUMERIC(10,2) NOT NULL DEFAULT 0,
  fsc NUMERIC(10,2) NOT NULL DEFAULT 0,
  miles NUMERIC(10,2) NOT NULL DEFAULT 0,
  progress TEXT NOT NULL DEFAULT 'scheduled' CHECK (progress IN ('scheduled', 'picked', 'delivered', 'returned')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed')),
  ticket_photo TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fuel (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  fuel_date DATE NOT NULL,
  gallons NUMERIC(10,2) NOT NULL,
  pump_price NUMERIC(6,3) NOT NULL,
  tcs_price NUMERIC(6,3) NOT NULL,
  cost NUMERIC(10,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS receipts (
  id SERIAL PRIMARY KEY,
  receipt_date DATE NOT NULL,
  amount NUMERIC(10,2) NOT NULL,
  reference TEXT,
  payer TEXT NOT NULL DEFAULT 'PierLink',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settlements (
  id SERIAL PRIMARY KEY,
  week_start DATE NOT NULL,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  revenue NUMERIC(10,2) NOT NULL DEFAULT 0,
  fuel_cost NUMERIC(10,2) NOT NULL DEFAULT 0,
  insurance NUMERIC(10,2) NOT NULL DEFAULT 0,
  net NUMERIC(10,2) NOT NULL DEFAULT 0,
  driver_pay NUMERIC(10,2) NOT NULL DEFAULT 0,
  company_net NUMERIC(10,2) NOT NULL DEFAULT 0,
  miles NUMERIC(10,2) NOT NULL DEFAULT 0,
  gallons NUMERIC(10,2) NOT NULL DEFAULT 0,
  mpg NUMERIC(6,2),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at TIMESTAMPTZ,
  UNIQUE (week_start, driver_id)
);

CREATE TABLE IF NOT EXISTS odometer_readings (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  reading_date DATE NOT NULL,
  odometer NUMERIC(10,1) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS documents (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  category TEXT NOT NULL CHECK (category IN ('mvr', 'medical_card', 'cdl', 'registration', 'contract', 'other')),
  filename TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  expires_on DATE,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dvir (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  inspection_date DATE NOT NULL,
  truck_number TEXT,
  defects TEXT,
  safe_to_operate BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mechanic_logs (
  id SERIAL PRIMARY KEY,
  truck_number TEXT NOT NULL,
  log_date DATE NOT NULL,
  description TEXT NOT NULL,
  cost NUMERIC(10,2) NOT NULL DEFAULT 0,
  mechanic TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_loads_driver_date ON loads (driver_id, load_date);
CREATE INDEX IF NOT EXISTS idx_loads_status ON loads (status);
CREATE INDEX IF NOT EXISTS idx_fuel_driver_date ON fuel (driver_id, fuel_date);
CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts (receipt_date);
CREATE INDEX IF NOT EXISTS idx_settlements_week ON settlements (week_start);
CREATE INDEX IF NOT EXISTS idx_documents_driver ON documents (driver_id);
CREATE INDEX IF NOT EXISTS idx_dvir_driver_date ON dvir (driver_id, inspection_date);
CREATE INDEX IF NOT EXISTS idx_mechanic_truck_date ON mechanic_logs (truck_number, log_date);

-- Migrations for databases created before the 2026-11 redesign.
-- seed.js runs this whole file at every boot, so these idempotent
-- statements migrate the production database on deploy.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS reefer NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS detention NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS progress TEXT NOT NULL DEFAULT 'scheduled';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS expires_on DATE;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS weekend_applied BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS weekend_net NUMERIC(10,2) NOT NULL DEFAULT 0;

-- Rebuild round 2 (2026-11-14): evidence layer + invoice module +
-- tenure ladder + detention claims + change log.
-- Tenure ladder: hire date drives the 45/50/55 split; ladder_exempt
-- drivers (Sanders, Harrell) stay on their flat pay_split.
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS hire_date DATE;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS ladder_exempt BOOLEAN NOT NULL DEFAULT FALSE;

-- Detention claim flow: driver-entered detention starts 'pending' and is
-- excluded from settlement until the owner approves it. Existing rows
-- default to 'approved' (they were owner-entered).
ALTER TABLE loads ADD COLUMN IF NOT EXISTS detention_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE loads DROP CONSTRAINT IF EXISTS loads_detention_status_check;
ALTER TABLE loads ADD CONSTRAINT loads_detention_status_check
  CHECK (detention_status IN ('none', 'pending', 'approved', 'rejected'));
-- Container size/type as printed on the EIR (e.g. 40RF) and the actual
-- empty-return date (stamped when progress reaches 'returned').
ALTER TABLE loads ADD COLUMN IF NOT EXISTS size TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS returned_on DATE;

-- The split actually used when a settlement was closed (audit trail for
-- the tenure ladder + weekend rule).
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS split_applied NUMERIC(5,2);

-- Per-stage evidence photos for a load. Photo bytes live in the database
-- (photo_data) so evidence survives Render redeploys; photo_path keeps
-- the legacy on-disk location for older rows.
CREATE TABLE IF NOT EXISTS load_evidence (
  id SERIAL PRIMARY KEY,
  load_id INTEGER NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('load_out', 'pod', 'empty_in', 'detention', 'other', 'dispatch')),
  photo_path TEXT,
  photo_data BYTEA,
  mime_type TEXT,
  ocr_text TEXT,
  extracted JSONB,
  uploaded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_evidence_load ON load_evidence (load_id);

-- Change log for load edits (correction policy, 2026-11-13/14): who
-- changed what on a load, old -> new.
CREATE TABLE IF NOT EXISTS load_changes (
  id SERIAL PRIMARY KEY,
  load_id INTEGER NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  changed_by TEXT,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_changes_load ON load_changes (load_id);

-- PierLink invoice module. A line is the CLAIM for one load (components
-- copied from the load, then owner-adjustable — claims can differ from
-- driver settlement, e.g. an overweight the driver was not paid).
-- Payments are recorded per week; a line's unpaid balance carries into
-- later invoices (the "Mty Not Return" holdback chain).
CREATE TABLE IF NOT EXISTS invoice_lines (
  id SERIAL PRIMARY KEY,
  load_id INTEGER UNIQUE REFERENCES loads(id) ON DELETE SET NULL,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  claim_week DATE NOT NULL,
  description TEXT,
  rate NUMERIC(10,2) NOT NULL DEFAULT 0,
  prepull NUMERIC(10,2) NOT NULL DEFAULT 0,
  reefer NUMERIC(10,2) NOT NULL DEFAULT 0,
  detention NUMERIC(10,2) NOT NULL DEFAULT 0,
  overweight NUMERIC(10,2) NOT NULL DEFAULT 0,
  fsc NUMERIC(10,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_invoice_lines_week ON invoice_lines (claim_week, driver_id);

CREATE TABLE IF NOT EXISTS invoice_payments (
  id SERIAL PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES invoice_lines(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  amount NUMERIC(10,2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_week ON invoice_payments (week_start);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_line ON invoice_payments (line_id);

-- Per-week invoice header state: help-insurance override, the $500/week
-- advance repayment chain, and the amount actually received.
CREATE TABLE IF NOT EXISTS invoice_weeks (
  week_start DATE PRIMARY KEY,
  help_ins_override NUMERIC(10,2),
  advance_before NUMERIC(10,2),
  advance_deduct NUMERIC(10,2) NOT NULL DEFAULT 500,
  received NUMERIC(10,2) NOT NULL DEFAULT 0,
  sent_at TIMESTAMPTZ,
  notes TEXT
);

-- Safety training acknowledgments: one row per driver per topic, written
-- when the driver taps "I have read and understand" on the Safety page.
CREATE TABLE IF NOT EXISTS safety_acks (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  acked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (driver_id, topic)
);
CREATE INDEX IF NOT EXISTS idx_safety_acks_driver ON safety_acks (driver_id);

-- Load-flow redesign (2026-11-14, Eric): staged owner approvals.
-- A load is created from the dispatch capture (skeleton), the owner
-- approves the dispatch, the tickets are uploaded (money facts come
-- from the tickets), the owner approves the tickets, and only then can
-- the load be confirmed for settlement. empty_container records the
-- empty this driver returns alongside the job (the dispatch's EMPTY
-- RETURN leg — container number only).
ALTER TABLE loads ADD COLUMN IF NOT EXISTS empty_container TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS dispatch_ok BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS tickets_ok BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE loads SET dispatch_ok = TRUE, tickets_ok = TRUE WHERE status = 'confirmed';
-- Dispatch PINs (Eric's flow sheet, 2026-11-14): the driver needs the
-- gate PIN for both legs, so the skeleton keeps them next to the
-- container numbers.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS empty_pin TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS load_pin TEXT;
-- Job types (Eric, 2026-11-14): every job is a pair of gate moves.
-- standard = Empty in + Load out (default); in_out_empty = Load in +
-- Empty out; in_out_load = Load in + Load out.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS job_type TEXT NOT NULL DEFAULT 'standard';

-- Prepull work (Eric, 2026-11-14): a driver who does ANOTHER driver's
-- leg (returns their empty +$60 / pulls their load out +$75) submits
-- it here WITH the terminal ticket photo — no ticket, no credit. The
-- owner approves; the credit joins the worker's week income (split
-- like everything else) and the matching deduction lands on the
-- owner's load. Exceptions are handled off-system (Zelle), by design.
CREATE TABLE IF NOT EXISTS prepulls (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  work_date DATE NOT NULL,
  kind TEXT NOT NULL,
  container_no TEXT NOT NULL,
  amount NUMERIC(10,2) NOT NULL,
  load_id INTEGER REFERENCES loads(id),
  status TEXT NOT NULL DEFAULT 'pending',
  photo_data BYTEA,
  photo_mime TEXT,
  ocr_text TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);

-- Driver address/phone for the statement letterhead (Eric's Excel
-- statement format, 2026-11-14). Drivers will maintain these
-- themselves in the profile build; admin can enter them meanwhile.
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS phone TEXT;

-- My File build (2026-11-14, Eric): the driver's own section of the
-- portal — profile self-edit with owner review (the approval chain:
-- driver submits, owner confirms), a DQF document center whose files
-- live IN the database (disk uploads were lost on every redeploy),
-- training records, and company-record status lines. Driver uploads
-- land as 'pending' until the owner confirms them; documents that
-- were already on file stay 'confirmed'.
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS emergency_name TEXT;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS emergency_phone TEXT;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_data BYTEA;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';

-- In-portal signing (2026-11-15, Eric): a signed copy is a NEW document
-- row stamped from the original; signed_by / signed_at record who put
-- the signature on and when, so the folder keeps its audit trail.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS signed_by TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ;
ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_category_check;
ALTER TABLE documents ADD CONSTRAINT documents_category_check
  CHECK (category IN ('mvr','medical_card','cdl','registration','contract','twic','w9','drug_test','clearinghouse','road_test','application','annual_review','clearinghouse_consent','safety_history','other'));

CREATE TABLE IF NOT EXISTS profile_changes (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  address TEXT,
  phone TEXT,
  emergency_name TEXT,
  emergency_phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ
);

-- My Truck build (2026-11-14, Eric): a top-level section per truck —
-- vehicle documents register plus repair history. Vehicle documents
-- live IN the database (registration, annual inspection, insurance,
-- permits, title/lease) with expiry tracking; the originals ride in
-- the truck, the portal holds the copies.
CREATE TABLE IF NOT EXISTS vehicle_docs (
  id SERIAL PRIMARY KEY,
  truck_number TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('registration','annual_inspection','insurance','permit','title_lease','other')),
  original_name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  file_data BYTEA,
  expires_on DATE,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Repair records grow up: where the work was done, who paid, the
-- odometer, the invoice photo, and who entered the record. Entries
-- from drivers and outside shops wait as 'pending' until the owner
-- reviews them — his word for that step is Reviewed & Recorded, not
-- Approved: he confirms the record, he did not approve the repair.
-- Rows that predate this build keep the default 'recorded'.
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS odometer INTEGER;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS shop TEXT;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS paid_by TEXT;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS photo_data BYTEA;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS photo_mime TEXT;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'recorded';
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS entered_by TEXT;
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS driver_id INTEGER REFERENCES drivers(id);
ALTER TABLE mechanic_logs ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

-- Mechanic entry (2026-11-14, Eric): one shared shop login. Any shop
-- that repairs a truck can enter the record; the account sees only
-- the repair-entry page. The shop name is required on every entry —
-- that, not the login, is the accountability.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','driver','mechanic','cpa','eld'));

-- Driver Overview profile fields (2026-11-15): date of birth, email and
-- the license (CDL) number + issuing state live ON the driver record —
-- the FMCSA driver roster asks for exactly these.
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS dob DATE;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS license_no TEXT;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS license_state TEXT;

-- Vehicle documents gain the approval chain (2026-11-15): a driver can
-- upload his own truck's registration / annual inspection; the upload
-- waits as 'pending' until the owner confirms it. Existing rows and
-- owner uploads are 'confirmed'. The roadside copy is always the
-- newest CONFIRMED document.
ALTER TABLE vehicle_docs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE vehicle_docs ADD COLUMN IF NOT EXISTS uploaded_by TEXT;

-- Public website messages (contact form on the public home page).
-- Stored in the portal only — never emailed, never shown publicly.
-- Eric reads them on the admin dashboard (Nov 15, 2026).
CREATE TABLE IF NOT EXISTS contact_messages (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  contact     TEXT NOT NULL,
  message     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'new',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at     TIMESTAMPTZ
);

-- Vehicle register: one row per truck (unit number is the key).
-- VIN and plate live here — not on the driver — and are read by the
-- dashboard roster and the audit page. (Eric, 2026-11-15.)
CREATE TABLE IF NOT EXISTS vehicles (
  truck_number TEXT PRIMARY KEY,
  vin          TEXT,
  plate        TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Documents: duplicate flag (2026-11-15). A duplicate upload is kept for
-- the record but never becomes the checklist record for its category.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS is_duplicate BOOLEAN NOT NULL DEFAULT FALSE;

-- Issued items (2026-11-15): company property handed to a driver —
-- Amex card, TCS fuel card, tablet, phone, keys — with issue/return
-- tracking. Holder may be a former driver (name only, no driver row).
CREATE TABLE IF NOT EXISTS issued_items (
  id          SERIAL PRIMARY KEY,
  driver_id   INTEGER REFERENCES drivers(id),
  holder_name TEXT,
  item_type   TEXT NOT NULL,
  detail      TEXT,
  issued_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  returned_on DATE,
  notes       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Yard drops + CPA role (2026-11-16, Eric): a driver who finishes a
-- delivery may drop the empty at the S&L yard instead of returning it
-- to the terminal. His job ENDS at the yard drop: the $60 empty-return
-- amount is not paid on that load (yard_fee = -60, his return leg was
-- not run). The yard -> terminal move is a SEPARATE dispatched job:
-- whoever runs it claims it as a prepull empty return (+$60, ticket
-- required, "picked up at yard" marked on the claim) — the money
-- follows the work, as always. There is deliberately NO yard
-- inventory page: the yard is shared with other companies, so the
-- portal tracks only the drop/pickup functions, not the yard itself.
-- Approving a yard pickup closes the drop record (yard_cleared_on).
ALTER TABLE loads ADD COLUMN IF NOT EXISTS yard_drop BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS yard_drop_on DATE;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS yard_fee NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS yard_cleared_on DATE;
ALTER TABLE prepulls ADD COLUMN IF NOT EXISTS from_yard BOOLEAN NOT NULL DEFAULT FALSE;

-- CPA role: the company's accountant gets his own login, fenced by the
-- server middleware to read-only accounting sections (settlement,
-- invoice, fuel + his overview page). He never sees driver files.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','driver','mechanic','cpa','eld'));
-- Downtime / other pay (Eric, 2026-11-21): when a truck is down for
-- repairs the driver still gets paid (e.g. $200/day). This is NOT load
-- revenue: it is added to the driver's week pay in full, after the
-- split, with the reason recorded so the payment explains itself.
CREATE TABLE IF NOT EXISTS downtime_pay (
  id SERIAL PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  pay_date DATE NOT NULL,
  amount NUMERIC(10,2) NOT NULL DEFAULT 0,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Business documents (Eric, 2026-11-22): bank/card statements and other
-- company financial documents, uploaded by the owner and readable by
-- the CPA (read-only, fenced in server.js). Files live in the database.
CREATE TABLE IF NOT EXISTS business_documents (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Bank Statement',
  period_label TEXT,
  original_name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  file_data BYTEA,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


-- Ledger: categorized bank/card transactions for the CPA view.
-- Amounts: income positive, money out negative. basket separates
-- income / expense / transfer / personal / capital / review so card
-- payments (transfers) never double-count as expenses.
CREATE TABLE IF NOT EXISTS ledger_transactions (
  id SERIAL PRIMARY KEY,
  txn_date DATE NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  amount NUMERIC(12,2) NOT NULL,
  eric_label TEXT NOT NULL DEFAULT '',
  basket TEXT NOT NULL DEFAULT 'review',
  category TEXT NOT NULL DEFAULT 'Needs Review',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_transactions_date_idx ON ledger_transactions (txn_date);


-- Driver/truck split (Eric, 2026-11-23): fuel and loads record the truck
-- PER TRANSACTION, frozen at entry time. drivers.truck_number remains
-- only the CURRENT assignment (driver overview + entry-form default).
-- Backfill freezes each existing row at the truck the pages displayed
-- for it — except Sterling Green (driver_id 1), who switched
-- #101 -> #100 on 2026-11-23: his earlier rows belong to #101.
ALTER TABLE fuel ADD COLUMN IF NOT EXISTS truck_number TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS truck_number TEXT;
UPDATE fuel f
   SET truck_number = CASE WHEN f.driver_id = 1 AND f.fuel_date < DATE '2026-11-23'
                           THEN '101'
                           ELSE regexp_replace(COALESCE(d.truck_number, ''), '^#', '') END
  FROM drivers d
 WHERE d.id = f.driver_id AND f.truck_number IS NULL;
UPDATE loads l
   SET truck_number = CASE WHEN l.driver_id = 1 AND l.load_date < DATE '2026-11-23'
                           THEN '101'
                           ELSE regexp_replace(COALESCE(d.truck_number, ''), '^#', '') END
  FROM drivers d
 WHERE d.id = l.driver_id AND l.truck_number IS NULL;

-- Shared calendar (Eric, 2026-11-23): ONE calendar for the whole company.
-- Drivers enter their own days off; the office adds entries for anyone
-- and truck schedules (PM service, inspections, renewals). Visible to
-- admin and drivers; a driver can delete only entries they created.
CREATE TABLE IF NOT EXISTS calendar_events (
  id SERIAL PRIMARY KEY,
  start_date DATE NOT NULL,
  end_date DATE,
  kind TEXT NOT NULL DEFAULT 'dayoff',
  driver_id INT REFERENCES drivers(id),
  truck_number TEXT,
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by_name TEXT NOT NULL DEFAULT '',
  created_by_driver_id INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_events_start_idx ON calendar_events (start_date);

-- Safety training (Eric, 2026-11-23): one row per driver per topic.
-- step = resume position inside the player; answers = the driver's
-- check answers (JSON); signature = the drawn signature data URL,
-- stored when the topic is completed; completed_at stays NULL until
-- the server has verified every check answer and saved a signature.
CREATE TABLE IF NOT EXISTS training_records (
  id SERIAL PRIMARY KEY,
  driver_id INT NOT NULL REFERENCES drivers(id),
  topic_id TEXT NOT NULL,
  step INT NOT NULL DEFAULT 0,
  answers JSONB,
  signature TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (driver_id, topic_id)
);
CREATE INDEX IF NOT EXISTS training_records_driver_idx ON training_records (driver_id);


-- Return fee (2026-11-24): split out of prepull to mirror the Excel load sheet
-- (Rate | Return | P/P | Reefer | Detention | O/W | FSC | Total). Defaults to 0,
-- so existing loads and totals do not move.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS return_fee NUMERIC(10,2) NOT NULL DEFAULT 0;

-- A/R + A/P (Eric, 2026-11-26): money IN per customer and money OUT in
-- named baskets. Brand-new tables only — nothing existing is altered,
-- and the foreign keys stay inside this new set (ap_items.driver_id is
-- a plain driver reference by design, no FK). Appended at the very end
-- of this file so no earlier statement can block these from running.
CREATE TABLE IF NOT EXISTS ar_customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  invoice_linked BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Manual claim weeks for customers NOT linked to the invoice system.
-- (The invoice-linked customer — PierLink — reads its claims live from
-- invoice_lines; nothing is copied.)
CREATE TABLE IF NOT EXISTS ar_claims (
  id SERIAL PRIMARY KEY,
  customer_id INT NOT NULL REFERENCES ar_customers(id) ON DELETE CASCADE,
  week_of DATE NOT NULL,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_claims_customer_week_idx ON ar_claims (customer_id, week_of);

-- Weekly remittance matching: one row per announced amount ('listed' —
-- the customer's weekly deposit list) or per deposit that actually
-- landed ('received') for one claim week. Rows for a week SUM.
CREATE TABLE IF NOT EXISTS ar_entries (
  id SERIAL PRIMARY KEY,
  customer_id INT NOT NULL REFERENCES ar_customers(id) ON DELETE CASCADE,
  week_of DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('listed','received')),
  amount NUMERIC(12,2) NOT NULL,
  entry_date DATE NOT NULL,
  method TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_entries_customer_week_idx ON ar_entries (customer_id, week_of, kind);

-- Payables: recurring or one-off money out, in named baskets. Inside
-- the 'drivers' basket, kind separates 'company' (Occ/Acc, parking —
-- the company pays, the driver is never charged) from 'recovery'
-- (fuel / insurance — recovered from driver pay inside Settlement;
-- A/P never recalculates those, rows here are manual records only).
-- next_due is maintained by routes/ap.js from cadence + due fields.
CREATE TABLE IF NOT EXISTS ap_items (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  basket TEXT NOT NULL CHECK (basket IN ('drivers','trucks','taxes','operations')),
  kind TEXT CHECK (kind IS NULL OR kind IN ('recovery','company')),
  driver_id INT,
  amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('weekly','monthly','quarterly','annual','once')),
  due_day INT,
  due_date DATE,
  autopay BOOLEAN NOT NULL DEFAULT false,
  autopay_day INT,
  method TEXT CHECK (method IS NULL OR method IN ('card','zelle','ach','check','cash')),
  next_due DATE,
  active BOOLEAN NOT NULL DEFAULT true,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ap_items_next_due_idx ON ap_items (active, next_due);

CREATE TABLE IF NOT EXISTS ap_payments (
  id SERIAL PRIMARY KEY,
  ap_item_id INT NOT NULL REFERENCES ap_items(id) ON DELETE CASCADE,
  paid_on DATE NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  method TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ap_payments_item_idx ON ap_payments (ap_item_id, paid_on);
-- Driver-documents rules (2026-11-28): when a driver uploads into a
-- category that already has a record, the reason they had to give is
-- stored on the new row so the owner sees it in the Documents Review.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS upload_reason TEXT;

-- PierLink claim list (2026-11-28): claim lines carry the load's
-- return fee so the leg-by-leg list can itemize it on leg 2 (the
-- invoice_lines table was created before loads gained return_fee).
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS return_fee NUMERIC(10,2) NOT NULL DEFAULT 0;
-- A/R difference reasons (2026-11-28): ar_entries gains an
-- 'adjustment' kind — a recorded explanation for part of a week's
-- difference; never counted in Listed/Received sums. Existing rows
-- ('listed'/'received') satisfy the widened check.
ALTER TABLE ar_entries DROP CONSTRAINT IF EXISTS ar_entries_kind_check;
ALTER TABLE ar_entries ADD CONSTRAINT ar_entries_kind_check CHECK (kind IN ('listed','received','adjustment'));

-- Driver settlement confirmation (2026-11-28): a driver reviews his
-- own weekly settlement in the portal and either confirms it or
-- leaves a question note for the owner. One row per driver-week;
-- asking a question clears confirmed_at (he is not confirming
-- until the question is settled and he confirms again).
CREATE TABLE IF NOT EXISTS settlement_confirms (
  id SERIAL PRIMARY KEY,
  driver_id INT NOT NULL,
  week_start DATE NOT NULL,
  confirmed_at TIMESTAMPTZ,
  note TEXT,
  note_at TIMESTAMPTZ,
  UNIQUE (driver_id, week_start)
);

-- Delivery-date stamp (2026-11-28): both clocks cut by the delivery
-- week — driver pay and claim leg 1 attribute to the week the load
-- was DELIVERED, not the week it was picked up. Stamped when the
-- progress advances to delivered; older loads fall back to load_date.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS delivered_on DATE;

-- Planning room (2026-11-29): the owner's plan-vs-actual diary.
-- plan_items carry target / reason / actual / variance reason for a
-- plan year; plan_notes are dated diary memos (daily / weekly /
-- monthly). Seed rows insert only when missing (boot-safe).
CREATE TABLE IF NOT EXISTS plan_items (
  id SERIAL PRIMARY KEY,
  plan_year INT NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  target_text TEXT,
  target_amount NUMERIC(12,2),
  reason TEXT,
  actual_text TEXT,
  variance_reason TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS plan_notes (
  id SERIAL PRIMARY KEY,
  note_date DATE NOT NULL DEFAULT CURRENT_DATE,
  kind TEXT NOT NULL DEFAULT 'daily',
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 1, '세금 적립', '연 $45,000 (월 $3,750)', 45000, '세금은 미리 떼어놔야 연말에 안 흔들린다'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '세금 적립');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 2, '비상금', '연 $30,000 (월 $2,500, 잔고 $50,000까지)', 30000, '큰 수리 한 번에 회사가 안 휘청이게'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '비상금');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 3, '트럭 펀드', '연 $100,000 (월 $8,333)', 100000, '다음 트럭은 대출 없이 현금으로. 속도는 보험 허용에 맞춤'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '트럭 펀드');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 4, '은퇴', '연 $36,000 (IRA $12,000 + Solo 401(k) $24,000)', 36000, '지수만으로. SSA 크레딧 39/40이라 급여 구조와 연결'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '은퇴');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 5, '집 펀드', '연 $30,000 (월 $2,500)', 30000, '2029 Johns Creek 다운 $130,000 목표, 3년 적립'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '집 펀드');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 6, '샵 펀드', '연 $15,000 (월 $1,250)', 15000, '2028 샵 구매'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '샵 펀드');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 7, '개인 바구니', '연 $4,000 (월 $333)', 4000, '은퇴 돈과 합산 금지, 3년 안에 쓸 돈은 넣지 않음'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '개인 바구니');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 8, 'Fidelity 시작 + 자동이체 개시', '2027년 1월', NULL, '구분은 자동이체 날짜 고정으로 지킨다 — 손으로 옮기지 않기'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = 'Fidelity 시작 + 자동이체 개시');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 9, 'Green·Darrell 페이 55/45 전환', '2027년 1월', NULL, '근속 1년 도달'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = 'Green·Darrell 페이 55/45 전환');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 10, '트럭 6호 구매', '2027년 6월 (펀드 $50,000 도달 + 보험 허용 시)', NULL, '기사 6명 체제의 전제'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '트럭 6호 구매');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 11, 'Eric 역할 전환 (운전 → 관리)', '2027년 8월~', NULL, '은퇴가 아니라 역할 전환. 전제: 기사 6명 체제 + 장기 다운 트럭 없음'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = 'Eric 역할 전환 (운전 → 관리)');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 12, '보험 갱신', '2027년 9~10월', NULL, '가격만이 아니라 성장 허용 조건이 병목이라 둘 다 비교'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '보험 갱신');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 13, '준비 — 주식 청산', '2026년 12월 (Jay Park 확인 후, 12/31까지)', NULL, '2027 계획을 깨끗한 상태에서 시작'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '준비 — 주식 청산');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 14, '준비 — Solo 401(k) $4,000 선거 메모', '2026년 12월 31일 마감', NULL, '현금을 묶지 않는 최소 금액으로 선거만 확정'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '준비 — Solo 401(k) $4,000 선거 메모');
INSERT INTO plan_items (plan_year, sort, title, target_text, target_amount, reason)
SELECT 2027, 15, '준비 — Jay Park 통합 질문지 발송', '2026년 12월', NULL, 'J&J 존폐, 급여 구조, SSA 크레딧을 한 번에 확정 — 두 번 일 시키지 않기'
WHERE NOT EXISTS (SELECT 1 FROM plan_items WHERE plan_year = 2027 AND title = '준비 — Jay Park 통합 질문지 발송');
INSERT INTO plan_notes (note_date, kind, body)
SELECT DATE '2026-11-29', 'daily', '계획의 방 시작. 2027 계획 초안을 올렸다 — 이유 칸은 Eric 말로 차츰 고쳐나간다. 숫자는 계획, 진짜 기록은 여기서부터 쌓인다.'
WHERE NOT EXISTS (SELECT 1 FROM plan_notes WHERE body LIKE '계획의 방 시작%');

-- Planning room v2 (2026-11-29): per-item progress entries — one row
-- per movement (date + optional amount + note; the note carries the
-- reason, especially for a shortfall). Cumulative actuals, monthly
-- aggregation and plan-vs-time progress are computed from these.
CREATE TABLE IF NOT EXISTS plan_entries (
  id SERIAL PRIMARY KEY,
  item_id INT NOT NULL,
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  amount NUMERIC(12,2),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Planning room v3 (2026-11-29): funding priority + auto-transfer
-- flag per plan item. When the remaining pool runs short, items are
-- funded in priority order; auto items are always covered first and
-- non-auto items hold to the next week/month. Seed defaults fill only
-- rows whose priority is still NULL (boot-safe; never overrides the
-- owner's own adjustments in the priority table).
ALTER TABLE plan_items ADD COLUMN IF NOT EXISTS priority INT;
ALTER TABLE plan_items ADD COLUMN IF NOT EXISTS is_auto BOOLEAN NOT NULL DEFAULT false;
UPDATE plan_items SET priority = 1, is_auto = true WHERE plan_year = 2027 AND title = '세금 적립' AND priority IS NULL;
UPDATE plan_items SET priority = 2, is_auto = true WHERE plan_year = 2027 AND title = '비상금' AND priority IS NULL;
UPDATE plan_items SET priority = 3, is_auto = true WHERE plan_year = 2027 AND title = '트럭 펀드' AND priority IS NULL;
UPDATE plan_items SET priority = 4, is_auto = true WHERE plan_year = 2027 AND title = '은퇴' AND priority IS NULL;
UPDATE plan_items SET priority = 5, is_auto = true WHERE plan_year = 2027 AND title = '집 펀드' AND priority IS NULL;
UPDATE plan_items SET priority = 6, is_auto = true WHERE plan_year = 2027 AND title = '샵 펀드' AND priority IS NULL;
UPDATE plan_items SET priority = 7, is_auto = true WHERE plan_year = 2027 AND title = '개인 바구니' AND priority IS NULL;

-- Planning room v4 (2026-11-29): completion date for the item record.
-- Stamped automatically when an item's status becomes Done, cleared
-- if it is reopened — so the record shows when each plan was made
-- (created_at) and when it was completed.
ALTER TABLE plan_items ADD COLUMN IF NOT EXISTS completed_at DATE;

-- Evidence close-out (2026-11-30): "증거 없이 완료" (complete without
-- evidence). The owner may close out a load whose paper evidence is
-- lost for good (e.g. loads from before the portal era, or a return
-- confirmed by the owner with no receipt). The load record, its money
-- and its dates stay untouched; the flag only stops the missing-
-- evidence checks (admin dashboard, driver view, week briefing) from
-- flagging the load, and evidence_waived_on records the day the
-- close-out was marked. Reversible via the unwaive route.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS evidence_waived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS evidence_waived_on DATE;

-- My File profile email (Eric, 2026-11-30): a driver can enter his
-- own email in My File; like every profile change it waits in
-- profile_changes until the owner approves it into drivers.email.
ALTER TABLE profile_changes ADD COLUMN IF NOT EXISTS email TEXT;

-- ELD vendor role (2026-12-02): a fenced login for the ELD vendor's IT —
-- DVIR read-only today, the future ELD section when it is built; the
-- server.js fence enforces the boundary.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','driver','mechanic','cpa','eld'));

-- Truck maintenance schedule (Dec 4, 2026, Eric).
--
-- Eric's standing rules, the same for every truck: PM service every
-- 2 months (engine oil, oil filter, fuel filter, water separator),
-- air filter every 4 months, Dave's monthly inspection every month,
-- federal annual inspection every 12 months. All intervals are
-- CALENDAR months, anchored per truck on its own last-done date —
-- rolling anchors, never one fleet-wide day.
--
-- next_due is NOT stored: it is always last_done + interval_months,
-- computed in lib/maint-schedule.js, so the stored record can never
-- drift from the rule. A NULL last_done means "not recorded yet" —
-- a state of its own, never shown as overdue.
--
-- APPEND to schema.sql (seed.js runs the whole file at every boot;
-- every statement here is idempotent).

CREATE TABLE IF NOT EXISTS maintenance_schedule (
  id              SERIAL PRIMARY KEY,
  truck_number    TEXT NOT NULL,
  item_key        TEXT NOT NULL,
  item_name       TEXT NOT NULL,
  detail          TEXT,
  interval_months INTEGER NOT NULL,
  last_done       DATE,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (truck_number, item_key)
);

-- Completion history for the schedule itself. The same completion ALSO
-- writes a row into mechanic_logs (see routes/maintenance-schedule.js),
-- so the truck's work history stays in one place on /maintenance and
-- /mytruck; this table is the schedule's own audit trail (who marked
-- what done, and when they said it happened).
CREATE TABLE IF NOT EXISTS maintenance_schedule_history (
  id          SERIAL PRIMARY KEY,
  schedule_id INTEGER NOT NULL REFERENCES maintenance_schedule(id),
  truck_number TEXT NOT NULL,
  item_key    TEXT NOT NULL,
  done_on     DATE NOT NULL,
  note        TEXT,
  entered_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_maint_sched_truck ON maintenance_schedule (truck_number);
CREATE INDEX IF NOT EXISTS idx_maint_sched_hist ON maintenance_schedule_history (schedule_id, done_on);

-- Seed the four standing items for every registered truck (the vehicle
-- register, plus any truck a driver is assigned to). Runs at every
-- boot; ON CONFLICT DO NOTHING keeps entered last_done dates safe, and
-- a truck registered later picks up its four items on the next boot.
INSERT INTO maintenance_schedule (truck_number, item_key, item_name, detail, interval_months)
SELECT t.truck_number, i.item_key, i.item_name, i.detail, i.interval_months
FROM (
  SELECT REPLACE(truck_number, '#', '') AS truck_number FROM vehicles
   WHERE truck_number IS NOT NULL AND truck_number <> ''
  UNION
  SELECT REPLACE(truck_number, '#', '') FROM drivers
   WHERE truck_number IS NOT NULL AND truck_number <> ''
) t
CROSS JOIN (VALUES
  ('pm_service',         'PM Service',                'Engine oil · Oil filter · Fuel filter · Water separator', 2),
  ('air_filter',         'Air Filter Replacement',    'Engine air filter',                                       4),
  ('monthly_inspection', 'Monthly Inspection (Dave)', 'Inspection + grease · written report · $100 per truck',   1),
  ('annual_inspection',  'Federal Annual Inspection', '49 CFR 396.17 — sticker and report kept on file',         12)
) AS i(item_key, item_name, detail, interval_months)
ON CONFLICT (truck_number, item_key) DO NOTHING;

-- Admin direct confirm (Eric, 2026-12-04): the owner can confirm a
-- load whose terminal (EIR) tickets are incomplete by recording a
-- short reason memo on the confirm page. The memo stays on the load
-- (confirm_memo) and confirmed_without_tickets marks the load
-- 검증 미완 (verification incomplete) in the loads list. The POD
-- stays a hard requirement; that is enforced in routes/loads.js,
-- not here. Append-only, at the end of the file, per the seed()
-- abort lesson — nothing above this block is touched.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS confirm_memo TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS confirmed_without_tickets BOOLEAN NOT NULL DEFAULT FALSE;


-- Transaction layer — TRANSACTION-SPLIT model (Eric, decided
-- 2026-12-06) — APPEND TO THE END of schema.sql when this build is
-- deployed. Additive only, like every prior addition. (The
-- 2026-11-28 transaction-model schema was never deployed; this
-- table is created here for the first time, in the new shape.)
-- One row = one transaction: a round trip is load_out + delivery +
-- closing + empty_return rows; a standalone job is one 'standalone'
-- row; a cross-driver prepulls row is one load_out/empty_return row
-- with source='prepull'; an owner-entered claim line is one
-- 'manual' row. Money columns are itemized on every row. The
-- carve_* columns record each delivery/closing row's share of the
-- $75 + $60 carve-out, per component, so the claim view can fold
-- the carve back into PierLink's leg format exactly. help_ins is a
-- MEMO column ($7.50 per counted leg) and is never part of a total.
-- week_start is the Sunday of txn_date, computed in JS at sync
-- time — deliberately NOT computed in SQL (the 2026-11-28
-- ensureLines incident: date arithmetic inside INSERT...SELECT
-- broke both invoice pages while the mocked harness passed).
CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  load_id INTEGER REFERENCES loads(id) ON DELETE CASCADE,
  prepull_id INTEGER REFERENCES prepulls(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'load' CHECK (source IN ('load','manual','prepull')),
  type TEXT NOT NULL CHECK (type IN ('load_out','delivery','closing','empty_return','standalone','manual')),
  container_no TEXT,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  truck_number TEXT,
  delivery TEXT,
  txn_date DATE,
  week_start DATE,
  rate NUMERIC(10,2) NOT NULL DEFAULT 0,
  return_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  prepull NUMERIC(10,2) NOT NULL DEFAULT 0,
  reefer NUMERIC(10,2) NOT NULL DEFAULT 0,
  detention NUMERIC(10,2) NOT NULL DEFAULT 0,
  overweight NUMERIC(10,2) NOT NULL DEFAULT 0,
  fsc NUMERIC(10,2) NOT NULL DEFAULT 0,
  yard_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_rate NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_return_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_prepull NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_reefer NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_overweight NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_fsc NUMERIC(10,2) NOT NULL DEFAULT 0,
  carve_yard_fee NUMERIC(10,2) NOT NULL DEFAULT 0,
  help_ins NUMERIC(10,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','counted')),
  confirm_state TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (confirm_state IN ('unconfirmed','confirmed','memo_closed')),
  confirm_memo TEXT,
  confirmed_by TEXT,
  confirmed_at TIMESTAMPTZ,
  manually_edited BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS transactions_load_type_uq
  ON transactions (load_id, type) WHERE source = 'load';
CREATE UNIQUE INDEX IF NOT EXISTS transactions_prepull_type_uq
  ON transactions (prepull_id, type) WHERE source = 'prepull';
CREATE INDEX IF NOT EXISTS transactions_week_driver_idx
  ON transactions (week_start, driver_id);
CREATE INDEX IF NOT EXISTS transactions_container_idx
  ON transactions (container_no);
CREATE INDEX IF NOT EXISTS transactions_open_idx
  ON transactions (status, confirm_state);

ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS manually_edited BOOLEAN NOT NULL DEFAULT FALSE;


-- Claim-leg exclusion (2026-12-06): one leg of a claim line can be
-- excluded from the PierLink claim with a required reason memo —
-- e.g. a return leg PierLink already paid in an earlier statement
-- cycle (SEKU1941632 leg 2, wk 2026-11-29). The leg stays visible
-- on the claim list, marked with its reason, and counts $0 in every
-- claim total; the line's amounts are never altered, so restoring
-- the leg restores it exactly. Legs are computed from the single
-- invoice_lines row (lineLegs), so the flags live on the line.
-- Append to the END of schema.sql, after the manually_edited ALTER.
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS leg1_excluded BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS leg1_exclude_memo TEXT;
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS leg2_excluded BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE invoice_lines ADD COLUMN IF NOT EXISTS leg2_exclude_memo TEXT;


-- Story redesign Stage 1 (2026-12-11): manual cargo weight + click
-- stamps. The cargo weight is typed by a human (never OCR-applied);
-- the overweight fee is judged from it automatically against the EIR
-- limits (20ft 39,000 / 40ft 45,000 / 40ft reefer 44,000 lb).
-- picked_at / returned_at are the timestamps the one-click Load-out
-- and Empty-in confirmations stamp; delivered_on / returned_on (the
-- DATE columns) keep their existing meaning for the pay/claim clocks.
-- Append to the END of schema.sql, after the claim-leg exclusion ALTERs.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS cargo_weight NUMERIC(10,2);
ALTER TABLE loads ADD COLUMN IF NOT EXISTS picked_at TIMESTAMPTZ;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ;


-- Simplification build (Eric, 2026-12-24): POD-only evidence, one
-- confirm concept, period settlements.
-- 1. The owner's confirm is the single confirm act. It records WHO
--    confirmed and WHEN on the load itself (confirmed_by /
--    confirmed_at). The 검증 미완 marker (confirmed_without_tickets)
--    is retired: the column stays for old rows but nothing sets it
--    anymore and nothing displays it — a load is simply open
--    (pending) or closed (confirmed).
-- 2. Eric's own split is a flat 50/50 (Dec 14 ruling): the tenure
--    ladder was wrongly applied to the owner because his driver row
--    carries a hire date and no exemption. Enforce the end state
--    here, the same boot-time backfill pattern as the line-262
--    UPDATE: ladder_exempt on, pay_split 50.
-- Append to the END of schema.sql, after the Stage 1 ALTERs above.
ALTER TABLE loads ADD COLUMN IF NOT EXISTS confirmed_by TEXT;
ALTER TABLE loads ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
UPDATE drivers SET ladder_exempt = TRUE, pay_split = 50
 WHERE name = 'Dong Sung Lee'
   AND (COALESCE(ladder_exempt, FALSE) IS DISTINCT FROM TRUE OR pay_split IS DISTINCT FROM 50);


-- Dispatch-capture evidence (2026-12-29, Eric approved): POST /loads
-- files the order capture (the dispatcher's WhatsApp order photo) as
-- the load's stage-1 evidence with stage 'dispatch' (routes/loads.js,
-- saveEvidence call in the create handler), but the load_evidence
-- CHECK written in the CREATE TABLE above never listed 'dispatch' —
-- the insert violated the check inside a best-effort try/catch and
-- was silently swallowed, so the order photo survived only as
-- loads.ticket_photo and never as an evidence row (the day page and
-- the loads page both read stage 'dispatch' rows for stage 1).
-- Widen the check to match what the code already writes. Existing
-- rows can only hold the five original stages, all still allowed,
-- so this re-add cannot fail against existing data. The CREATE
-- TABLE list above is widened to match for fresh installs.
-- Append to the END of schema.sql, after the simplification block.
ALTER TABLE load_evidence DROP CONSTRAINT IF EXISTS load_evidence_stage_check;
ALTER TABLE load_evidence ADD CONSTRAINT load_evidence_stage_check
  CHECK (stage IN ('load_out', 'pod', 'empty_in', 'detention', 'other', 'dispatch'));

-- Evidence photo retention (2026-12-31, Eric): photo BYTES older than
-- 30 days may be purged — admin-triggered only, and only when the
-- EVIDENCE_PURGE_ENABLED env flag is set on the server (see
-- routes/evidence-retention.js). The evidence ROW always stays:
-- stage, container facts (extracted), OCR text, uploader and
-- timestamps are the permanent record; only the image bytes go.
-- photo_purged_at stamps when the bytes went. Append-only, at the
-- END of schema.sql; a single ADD COLUMN IF NOT EXISTS cannot fail
-- against existing data.
ALTER TABLE load_evidence ADD COLUMN IF NOT EXISTS photo_purged_at TIMESTAMPTZ;
