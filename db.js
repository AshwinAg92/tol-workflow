const { Pool } = require("pg");
const { preUpgradeSnapshot } = require("./backup-core");
const bcrypt = require("bcryptjs");
const { v4: uuid } = require("uuid");
const fs = require("fs");
const path = require("path");
const { TEAM, PACKAGES, PRICING, THANK_YOU_DEFAULT_V2 } = require("./config");

// Real managed Postgres (Railway's own database service) instead of a SQLite
// file on disk — this survives redeploys reliably, unlike an app-local file
// or a Railway Volume (which we found doesn't reliably attach on this project).
// DATABASE_URL is provided automatically by Railway's Postgres plugin.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false,
  // Without these, a broken connection can hang a query indefinitely instead
  // of failing with a clear error -- keepAlive catches a dead connection
  // sooner, and the timeouts below make sure both "waiting for a free
  // connection" and "waiting for Postgres to answer" give up in seconds
  // rather than minutes.
  keepAlive: true,
  max: 10,
  connectionTimeoutMillis: 8000,
  idleTimeoutMillis: 30000,
  statement_timeout: 15000,
});
// node-postgres emits 'error' on the pool whenever an already-connected,
// idle client in it hits a background problem (e.g. the network blipping
// and resetting that connection) -- entirely separate from any query's own
// try/catch, since nothing was actively being asked of that client at the
// time. Pool is an EventEmitter, and an EventEmitter's default behavior for
// an unhandled 'error' event is to throw and crash the process -- so with
// no listener here, a single dropped idle connection took down the whole
// app. This is the documented fix: the pool quietly drops that client and
// opens a fresh one for the next query, and the blip costs nothing further.
pool.on("error", (err) => {
  console.error("Postgres pool idle client error (connection dropped, pool recovers automatically):", err.message);
});

async function setup() {
  await preUpgradeSnapshot(pool); // safety copy of existing data before this version changes anything
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      event_type TEXT NOT NULL,
      city TEXT,
      date TEXT,
      budget INTEGER,
      stage TEXT NOT NULL DEFAULT 'New',
      quote_amount INTEGER,
      final_amount INTEGER,
      advance INTEGER DEFAULT 0,
      assigned_to TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      venue TEXT,
      occasion TEXT,
      guest_range TEXT,
      details TEXT,
      how_heard TEXT,
      whatsapp_optin INTEGER DEFAULT 0,
      alt_date TEXT
    );

    CREATE TABLE IF NOT EXISTS team (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT,
      phone TEXT,
      email TEXT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      title TEXT NOT NULL,
      due_date TEXT,
      assigned_to TEXT,
      done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      notes TEXT,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      team_id TEXT REFERENCES team(id),
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      access_level TEXT NOT NULL DEFAULT 'staff',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS event_assignments (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      team_id TEXT REFERENCES team(id),
      status TEXT NOT NULL DEFAULT 'pending',
      paid INTEGER NOT NULL DEFAULT 0,
      fee_amount INTEGER,
      created_at TEXT NOT NULL,
      responded_at TEXT
    );

    CREATE TABLE IF NOT EXISTS event_messages (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      subject TEXT,
      body TEXT NOT NULL,
      amount INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      amount INTEGER NOT NULL,
      payment_date TEXT NOT NULL,
      payment_mode TEXT,
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS announcements (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      team_id TEXT REFERENCES team(id),
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_notifications (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      assignment_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      head TEXT NOT NULL,
      amount INTEGER NOT NULL,
      paid INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL
    );
  `);

  await pool.query(`CREATE TABLE IF NOT EXISTS site_content (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TEXT
    )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_legs (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
      team_id TEXT REFERENCES team(id),
      mode TEXT,
      from_city TEXT,
      to_city TEXT,
      departure_at TEXT,
      arrival_at TEXT,
      booking_ref TEXT,
      status TEXT NOT NULL DEFAULT 'not_booked',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  // Real migrations for columns added AFTER the tables already existed in
  // production — CREATE TABLE IF NOT EXISTS is a no-op for existing tables,
  // so any new column must be added explicitly here or it silently never
  // exists in the live database (this bit us with final_amount and alt_date).
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS final_amount INTEGER`);
  // Hindu wedding (vivah muhurat) dates for the CRM's Wedding Dates calendar; seeded once from panchang-data.js, then editable.
  await pool.query(`CREATE TABLE IF NOT EXISTS panchang_dates (date TEXT PRIMARY KEY, note TEXT, source TEXT, created_at TEXT NOT NULL)`);
  // Dates in demand: the level last seen (so a newly hot date can be announced once) and our own say (pin: 'hot' or 'normal').
  await pool.query(`CREATE TABLE IF NOT EXISTS hot_dates (date TEXT PRIMARY KEY, level TEXT, pin TEXT, told_at TEXT, updated_at TEXT NOT NULL)`);
  // Name is entered as First name (may be several words, used in greetings) + Last name; `name` stays the full display name.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS first_name TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_name TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS alt_date TEXT`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES team(id)`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_date TEXT`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_mode TEXT`);
  // Crew member's own "I received this" confirmation — separate from the admin's `paid`,
  // so a missed admin update never leaves the member's revenue picture wrong.
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS member_received INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS member_received_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS advance_date TEXT`);
  // Which sidebar sections a user has pinned to their own "Favourites" group
  // at the top of the nav — a personal preference, stored as a JSON array
  // of nav ids (e.g. '["leads","accounts"]').
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS nav_favorites TEXT`);
  // Timestamp of the last "thank you" message sent for a Completed event —
  // lets the Dashboard nudge about events that wrapped up but never got
  // thanked, and keeps the lead-card button from implying it's unsent once
  // it's actually gone out.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS thanked_at TEXT`);
  // When the pre-event confirmation went out, and the event date(s) it was for: "<when>|<dates>". A moved date asks again.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS prep_sent TEXT`);
  // Unguessable token (lazily generated) powering the public no-login feedback
  // form linked from the thank-you message — same pattern as event_assignments'
  // confirm_token below.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS feedback_token TEXT`);
  // On-site contacts for an event (venue sound manager / event coordinator) so
  // whoever is managing the day can call or WhatsApp them straight from the app.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS sound_manager_name TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS sound_manager_phone TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS coordinator_name TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS coordinator_phone TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS contacts TEXT`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS reg_details TEXT`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS event_cards (
      token TEXT PRIMARY KEY,
      portrait BYTEA,
      wide BYTEA,
      title TEXT,
      description TEXT,
      created_at TEXT NOT NULL
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_reg_link (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS member_registrations (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      team_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS member_registration_files (
      id TEXT PRIMARY KEY,
      registration_id TEXT NOT NULL REFERENCES member_registrations(id) ON DELETE CASCADE,
      label TEXT,
      original_name TEXT NOT NULL,
      mime_type TEXT,
      file_data BYTEA
    );
  `);
  // Travel ID cards live in their own table (not `documents`) so they can never
  // appear in the general documents list or its public file link.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS team_id_docs (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
      label TEXT,
      original_name TEXT NOT NULL,
      mime_type TEXT,
      file_data BYTEA,
      uploaded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS travel_shares (
      token TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      team_ids TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_by TEXT
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS feedback (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
      rating INTEGER,
      message TEXT,
      created_at TEXT NOT NULL,
      added_to_testimonials INTEGER NOT NULL DEFAULT 0
    );
  `);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS specialty TEXT`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS base_city TEXT`);
  // Preset fees so the Team assignment screen can suggest a rate automatically
  // based on whether the event's city matches the artist's base city.
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS local_fee INTEGER`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS outstation_fee INTEGER`);
  // Every revision of an artist's rates, with the date it applies from. team.local_fee / outstation_fee always hold the
  // rate in force today (kept in sync by the server); the event-date-specific rate comes from this table.
  await pool.query(`CREATE TABLE IF NOT EXISTS team_fee_history (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    local_fee INTEGER,
    outstation_fee INTEGER,
    effective_from TEXT NOT NULL,
    note TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS team_fee_history_team_idx ON team_fee_history(team_id, effective_from)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS app_flags (key TEXT PRIMARY KEY, done_at TEXT)`);
  // Days an artist has marked themselves unavailable (shown as a clash when the team assigns them).
  // Several legs of one trip (e.g. Guwahati → Kolkata → Ahmedabad) share a group_id and show as one entry.
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS group_id TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS trip_order INT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS no_travel BOOLEAN DEFAULT FALSE`);
  // An artist's "Got it" on their travel plan for an event; plan_hash lets a later change show as "updated since you confirmed".
  // When an artist's plan for an event was sent (and what it said then), so the organiser can see who still needs it.
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_sends (team_id TEXT NOT NULL, lead_id TEXT NOT NULL, sent_at TEXT NOT NULL, plan_hash TEXT, PRIMARY KEY (team_id, lead_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_acks (team_id TEXT NOT NULL, lead_id TEXT NOT NULL, acked_at TEXT NOT NULL, plan_hash TEXT, PRIMARY KEY (team_id, lead_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS artist_unavailable (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    date TEXT NOT NULL,
    note TEXT,
    created_at TEXT,
    UNIQUE (team_id, date)
  )`);
  // The booking-confirmation PDF that goes out as a link in the (now short) confirmation message — one per event, refreshed each time it is sent.
  await pool.query(`CREATE TABLE IF NOT EXISTS booking_pdfs (
    token TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
    pdf BYTEA NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  // Lookup indexes — as the data grew, un-indexed lookups by lead/team/date were scanning whole tables on every screen.
  // Each is created independently so a problem with one can never block startup. Purely additive: no data is touched.
  const INDEX_DDL = [
    "CREATE INDEX IF NOT EXISTS idx_ea_lead ON event_assignments(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_ea_team ON event_assignments(team_id)",
    "CREATE INDEX IF NOT EXISTS idx_ea_token ON event_assignments(confirm_token)",
    "CREATE INDEX IF NOT EXISTS idx_exp_lead ON expenses(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_exp_team ON expenses(team_id)",
    "CREATE INDEX IF NOT EXISTS idx_pay_lead ON payments(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_leads_stage_date ON leads(stage, date)",
    "CREATE INDEX IF NOT EXISTS idx_leads_date ON leads(date)",
    "CREATE INDEX IF NOT EXISTS idx_act_lead ON activity_log(lead_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_act_created ON activity_log(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_notif_team ON notifications(team_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_tasks_lead ON tasks(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_docs_lead ON documents(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_docs_leg ON documents(travel_leg_id)",
    "CREATE INDEX IF NOT EXISTS idx_legs_lead ON travel_legs(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_legs_to ON travel_legs(to_lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_legs_from ON travel_legs(from_lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_temp_lead ON temp_artists(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_feedback_lead ON feedback(lead_id)",
    "CREATE INDEX IF NOT EXISTS idx_quotes_lead ON quotes(lead_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_msgs_lead ON event_messages(lead_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_users_team ON users(team_id)",
    "CREATE INDEX IF NOT EXISTS idx_legmem_team ON travel_leg_members(team_id)",
  ];
  // First pass is quiet: on a brand-new database some indexes need columns that later migrations add. They are retried at the end of setup().
  for (const ddl of INDEX_DDL) { try { await pool.query(ddl); } catch (e) { /* retried below */ } }
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT`);
  await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS lead_id TEXT REFERENCES leads(id)`);
  await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS from_team_id TEXT REFERENCES team(id)`);
  await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'info'`);
  await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open'`);
  // team_id nullable already — NULL means "for admin" rather than a specific performer.
  await pool.query(`ALTER TABLE event_assignments ADD COLUMN IF NOT EXISTS cancel_reason TEXT`);
  // A random, unguessable token so an artist can open a no-login link (sent
  // over WhatsApp) and accept/decline straight from their phone, without an
  // account — most performers here don't have one. Backfilled once for any
  // assignment created before this existed; new ones get theirs at creation.
  await pool.query(`ALTER TABLE event_assignments ADD COLUMN IF NOT EXISTS confirm_token TEXT`);
  // Personal no-login link for each artist/freelancer: their upcoming events, travel and pay status (/me/:token).
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS portal_token TEXT`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS team_portal_token_idx ON team(portal_token) WHERE portal_token IS NOT NULL`);
  const { rows: assignmentsNeedingToken } = await pool.query("SELECT id FROM event_assignments WHERE confirm_token IS NULL");
  for (const row of assignmentsNeedingToken) {
    await pool.query("UPDATE event_assignments SET confirm_token = $1 WHERE id = $2", [uuid(), row.id]);
  }
  // A free-text note the artist can leave on their own confirmation link
  // (e.g. "running late that day, can arrive by 6" or a special request) —
  // visible back in the Team assignment box, same place their status shows.
  await pool.query(`ALTER TABLE event_assignments ADD COLUMN IF NOT EXISTS note TEXT`);

  // One-time correction: Sourav Ghosh's WhatsApp number on file was wrong,
  // which broke both his WhatsApp button and confirmation-link messages.
  // The wa.me link is built from digits-only with no country code added
  // (see waDigits in app.js), so the number must include it here — a plain
  // 10-digit number (first attempt, flag v1) produces an invalid wa.me link.
  // Flagged in site_content so this runs exactly once and can never later
  // clobber a phone number Ashwin has since edited by hand.
  const souravPhoneFixDone = (await pool.query("SELECT 1 FROM site_content WHERE key = 'sourav_ghosh_phone_fixed_2026_09_30_v2'")).rows[0];
  if (!souravPhoneFixDone) {
    await pool.query("UPDATE team SET phone = $1 WHERE name = 'Sourav Ghosh'", ["918981777323"]);
    await pool.query(
      `INSERT INTO site_content (key, value, updated_at) VALUES ('sourav_ghosh_phone_fixed_2026_09_30_v2', 'true', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_performer INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS event_time TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS slot TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS soundcheck_time TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_seed INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS pcs TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_number TEXT`);
  await pool.query(`UPDATE leads SET event_type = 'jam_pheras_both' WHERE event_type = 'both'`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS duration TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS combo_group_id TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_combo_primary INTEGER NOT NULL DEFAULT 0`);
  // Reimbursements: managers can submit these for artists without full Accounts
  // access, but they only become real committed expenses once an admin approves
  // them (with payment details) — approved defaults to 1 so every expense created
  // the normal (admin-only) way is unaffected by this gate.
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'expense'`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS approved INTEGER NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS requested_by TEXT`);
  // Team Pay: one payout settles any number of an artist's fees/reimbursements at once.
  // Each row it covers carries its payout_id, so a payout can be undone as a unit.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS team_payouts (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL REFERENCES team(id),
      amount INTEGER NOT NULL,
      paid_on TEXT NOT NULL,
      mode TEXT,
      reference TEXT,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL
    )
  `);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payout_id TEXT REFERENCES team_payouts(id) ON DELETE SET NULL`);
  // Artist fees used to be recognised only by their "Artist fee — Name" wording; give them their
  // own category so Team Pay doesn't depend on text matching. Idempotent — runs every boot.
  await pool.query(`UPDATE expenses SET category = 'artist_fee' WHERE category = 'expense' AND team_id IS NOT NULL AND head LIKE 'Artist fee%'`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_exp_payout ON expenses(payout_id)`);
  // Wrap-up: a played event is "closed" once its money, thank-you and feedback are sorted.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS closed_at TEXT`);
  // When the client's balance should be in (set on Confirm; Today chases it from then).
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS balance_due_date TEXT`);
  // Shared travel: one trip cost (e.g. Puri → Kolkata between two events) split between the events
  // it serves, or between a client and us. Each client's share is a 'client_reimbursement' due on
  // their own event, and our ticket cost is an expense; all of them point back here.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shared_travel_costs (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      travel_date TEXT,
      total INTEGER NOT NULL,
      our_share INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL
    )
  `);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS shared_cost_id TEXT REFERENCES shared_travel_costs(id) ON DELETE SET NULL`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS shared_cost_id TEXT REFERENCES shared_travel_costs(id) ON DELETE SET NULL`);
  // A shared fare belongs to the journey it paid for (one split per journey).
  await pool.query(`ALTER TABLE shared_travel_costs ADD COLUMN IF NOT EXISTS leg_id TEXT REFERENCES travel_legs(id) ON DELETE SET NULL`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_travel_leg ON shared_travel_costs(leg_id) WHERE leg_id IS NOT NULL`);
  // Who actually paid the fare: 'us', or the event (client) who bought the tickets. When a client
  // paid, the rest of the fare is adjusted from our fee for them and billed to the other party.
  await pool.query(`ALTER TABLE shared_travel_costs ADD COLUMN IF NOT EXISTS paid_by TEXT NOT NULL DEFAULT 'us'`);
  // Every party's share as it was agreed, including the payer's own: [{ leadId, name, amount }].
  await pool.query(`ALTER TABLE shared_travel_costs ADD COLUMN IF NOT EXISTS shares TEXT`);
  // Whether the client said their feedback can be quoted on the website.
  await pool.query(`ALTER TABLE feedback ADD COLUMN IF NOT EXISTS share_ok INTEGER NOT NULL DEFAULT 0`);
  // Stray and doubled spaces in city names split one city into several in reports ("Siliguri " vs "Siliguri").
  await pool.query(`UPDATE leads SET city = btrim(regexp_replace(city, '\\s+', ' ', 'g')) WHERE city IS NOT NULL AND city <> btrim(regexp_replace(city, '\\s+', ' ', 'g'))`);
  // Documents used to live as files on the container's local disk, which Railway
  // wipes on every redeploy — silently losing every upload. They now live as
  // bytes directly in Postgres instead, which is what the app already relies on
  // for everything else surviving redeploys. stored_name is no longer written to.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancellation_reason TEXT`);
  // Cancellation settlement: who cancelled, when, how much of the advance TOL keeps as a cancellation
  // fee, and when the refund decision was recorded. The refund itself lives in `payments` (type 'refund').
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancelled_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancelled_by TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancel_retained INTEGER`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancel_settled_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancel_notes TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS cancel_msg_sent_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS team_told_cancel_at TEXT`);
  // Lets the Leads tab show "last followed up X ago" on each card so
  // Ashwin/Prakriti can tell at a glance who still needs a nudge, instead of
  // having to remember or reopen WhatsApp to check.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_followup_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS followup_count INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS snooze_until TEXT`);
  // Second chance: closed enquiries written to again (when, how often, and "don't ask again").
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS second_chance_at TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS second_chance_count INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS second_chance_off INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS state TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS rate_type TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS rate_note TEXT`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id),
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // ---------- Google Calendar sync ----------
  // Single-row table (one connected account for the whole team, like the
  // shared CRM email inbox) rather than per-user, since "Confirmed events"
  // is one shared calendar everyone cares about, not a personal one.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS google_calendar_auth (
      id TEXT PRIMARY KEY,
      access_token TEXT,
      refresh_token TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      connected_by TEXT,
      connected_at TEXT NOT NULL
    );
  `);
  // Gmail: one connected mailbox for the team (send quotes/messages, read and reply to client threads).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gmail_auth (
      id TEXT PRIMARY KEY,
      access_token TEXT,
      refresh_token TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      email TEXT,
      connected_by TEXT,
      connected_at TEXT NOT NULL
    );
  `);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS google_event_id TEXT`);

  // ---------- Google Analytics (GA4) — direct, free API access ----------
  // Deliberately NOT routed through Windsor.ai: Windsor's free plan only
  // allows 1 connected source, and Instagram already uses that slot. GA4
  // is read directly with Google's own free Analytics Data API instead,
  // reusing the same OAuth app as Google Calendar above (just a different
  // scope + token row), so this costs nothing.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS google_analytics_auth (
      id TEXT PRIMARY KEY,
      access_token TEXT,
      refresh_token TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      property_id TEXT,
      connected_by TEXT,
      connected_at TEXT NOT NULL
    );
  `);

  // Caches Nominatim (OpenStreetMap, free) lookups for lead city names, so
  // the public map endpoint never has to geocode live — it just reads
  // whatever's cached, and new/unrecognized cities get resolved once in the
  // background and cached from then on.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS city_geocode_cache (
      city_key TEXT PRIMARY KEY,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      country TEXT,
      display_name TEXT,
      found INTEGER NOT NULL DEFAULT 1,
      resolved_at TEXT NOT NULL
    );
  `);
  // JSON array of inclusion keys (travel/local_transfers/hotel/food) — replaces
  // the old binary rate_type dropdown with explicit, tickable line items so
  // there's no ambiguity about what a quoted rate actually covers. rate_type
  // and rate_note (free text for anything the checkboxes don't cover) stay
  // in place for older records and edge cases.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS rate_inclusions TEXT`);
  // Free-text elaboration when Occasion is "Other" — so "Other" alone never
  // has to be the final word on what the event actually was.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS occasion_other TEXT`);
  // Preset reason captured whenever a lead moves to Not Interested — feeds
  // the month-end "why are we losing leads" breakdown.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS not_interested_reason TEXT`);
  // Records which package a quote was actually for — needed once a lead can
  // be re-quoted for a different format than what they originally asked
  // about (e.g. Bhajan Jamming, then later Musical Pheras for the same lead).
  await pool.query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS event_type TEXT`);

  // Personal/off-limits date ranges (vacations, etc.) — blocks new public
  // enquiries for those dates and shows on the Calendar so nothing gets
  // booked over them by mistake.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS blocked_dates (
      id TEXT PRIMARY KEY,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      reason TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL
    );
  `);
  // A saved directory of event managers, agencies, and other B2B contacts —
  // separate from Leads, since these are relationships to keep in touch with
  // (send rate cards, etc.) rather than a specific event enquiry.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS b2b_contacts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      company TEXT,
      phone TEXT,
      email TEXT,
      city TEXT,
      notes TEXT,
      last_contacted_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  // Instagram profile, captured when an Event Manager/Artist Manager submits
  // the public enquiry form and gets auto-saved to the B2B directory.
  await pool.query(`ALTER TABLE b2b_contacts ADD COLUMN IF NOT EXISTS instagram TEXT`);
  // Structured B2B flag on the lead itself — auto-set when submitted via the
  // Event Manager/Artist Manager path on the public form, and manually
  // toggleable from Edit lead (e.g. a phone/walk-in enquiry from a known
  // manager). Drives the B2B badge and the dual B2C/B2B rate quote.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_b2b INTEGER NOT NULL DEFAULT 0`);
  // Backfill for leads submitted before is_b2b existed — the auto-generated
  // sticky note is a reliable, self-contained signal that they came via the
  // Event Manager/Artist Manager path, so retroactively flag those. Only
  // touches rows still at the default (0), so a manual override done after
  // this runs is never clobbered on a later restart.
  await pool.query(`
    UPDATE leads SET is_b2b = 1
    WHERE is_b2b = 0 AND notes ILIKE '%Submitted via Event Manager/Artist Manager%'
  `);
  // Tracks when a rate card was last sent to a B2B contact, and a snapshot
  // of the rates at that time — lets the UI flag "rates changed since you
  // last sent this" so a stale quote doesn't go out unnoticed.
  await pool.query(`ALTER TABLE b2b_contacts ADD COLUMN IF NOT EXISTS last_rate_card_sent_at TEXT`);
  await pool.query(`ALTER TABLE b2b_contacts ADD COLUMN IF NOT EXISTS last_rate_card_snapshot TEXT`);
  // B2B planner: who not to suggest (for now, or at all), and every message sent from it.
  await pool.query(`ALTER TABLE b2b_contacts ADD COLUMN IF NOT EXISTS plan_snooze_until TEXT`);
  await pool.query(`ALTER TABLE b2b_contacts ADD COLUMN IF NOT EXISTS plan_off INTEGER DEFAULT 0`);
  await pool.query(`CREATE TABLE IF NOT EXISTS b2b_touches (
    id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL,
    replied_at TEXT, note TEXT, prev_contacted_at TEXT, by_name TEXT
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS b2b_touches_contact ON b2b_touches(contact_id, at)`);
  // Lets a travel leg exist without a lead — for manually-logged trips
  // (scouting a venue, a personal trip, anything not tied to a booked
  // event) shown on the standalone Travel Calendar.
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS label TEXT`);
  // Distinguishes a reimbursement (client paying back a pass-through cost —
  // travel, accommodation, etc. — on top of the quoted fee) from a regular
  // payment toward the fee itself, so they can be shown separately on the
  // ledger instead of blurring into one "received" total.
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'payment'`);
  // A reimbursement needs to exist as a liability the client owes from the
  // moment it's logged (increasing what's outstanding), separate from
  // whether it's actually been paid back yet — same "due, then marked paid"
  // pattern the expenses table already uses for artist fees. A regular fee
  // payment is inherently already-received by definition, so it's always
  // 'received' and this only ever varies for reimbursements.
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'received'`);

  // ---------- AI Assistant (manager-style chat, admin only) ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // ---------- Travel plan (per-artist, per-event) ----------
  // One row per artist per outstation event: where they're travelling from,
  // how, and whether it's booked — visible to every artist assigned to that
  // event (not just the one it's for) so a group can coordinate a shared
  // cab/train, and tickets attach here for quick access without digging
  // through WhatsApp.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS travel_legs (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
      team_id TEXT REFERENCES team(id),
      mode TEXT,
      from_city TEXT,
      to_city TEXT,
      departure_at TEXT,
      arrival_at TEXT,
      booking_ref TEXT,
      status TEXT NOT NULL DEFAULT 'not_booked',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  await pool.query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS travel_leg_id TEXT REFERENCES travel_legs(id) ON DELETE CASCADE`);
  // Managers' own travel remarks (separate from the admin's private `notes`).
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS manager_notes TEXT`);
  // Direction of a journey: going (to the event), return (home after) or onward (straight to the next event).
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS leg_type TEXT`);
  // What the client should book: the exact train/flight, its class, and whether food is included.
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS preferred_service TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS travel_class TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS food_included TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS departure_time TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS arrival_time TEXT`);
  // An onward journey (e.g. Puri -> Guwahati) is stored once, on the event it arrives for; to_lead_id points at the event it continues to (the next event), so both show it.
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS from_lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS to_lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL`);
  // Who books this journey: null = the client of the event it belongs to (automatic), 'client' = same, explicit; 'tol' = Team TOL books; 'other' = booked separately by someone else.
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS booked_by TEXT`);
  // A journey (train/flight/car) can carry several artists at once — this
  // join table is what actually links artists to a leg now. The old
  // single team_id column on travel_legs stays in place (unused going
  // forward) so nothing breaks; existing single-artist legs are copied over.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS travel_leg_members (
      id TEXT PRIMARY KEY,
      leg_id TEXT REFERENCES travel_legs(id) ON DELETE CASCADE,
      team_id TEXT REFERENCES team(id),
      UNIQUE(leg_id, team_id)
    );
  `);
  await pool.query(`
    INSERT INTO travel_leg_members (id, leg_id, team_id)
    SELECT id || '-member', id, team_id FROM travel_legs
    WHERE team_id IS NOT NULL
    ON CONFLICT (leg_id, team_id) DO NOTHING
  `);
  // Lets a sent quote be tracked through to accepted/rejected instead of
  // just "sent and forgotten" — shown as a status dropdown in Quote history.
  await pool.query(`ALTER TABLE quotes ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'sent'`);
  // The client's page for a quote: what it shows, when they opened it and whether they asked to hold the date.
  await pool.query(`CREATE TABLE IF NOT EXISTS quote_pages (
    token TEXT PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, data TEXT NOT NULL, card TEXT, created_at TEXT NOT NULL,
    first_viewed_at TEXT, last_viewed_at TEXT, views INTEGER DEFAULT 0, hold_at TEXT, hold_kind TEXT, hold_pcs INTEGER, hold_note TEXT
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS quote_pages_quote ON quote_pages(quote_id)`);
  await pool.query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS mime_type TEXT`);
  await pool.query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_data BYTEA`);
  await pool.query(`ALTER TABLE documents ALTER COLUMN stored_name DROP NOT NULL`);
  // Managers now share this feed with admin (artist accept/decline, cancellation
  // requests, event chat, confirmed events) — but new sales-lead alerts are an
  // admin-only concern, so every row is tagged with who it's for. Existing rows
  // default to 'coordination' since they were all manager-relevant event
  // activity before this column existed.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS team_complete_notified INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE admin_notifications ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'coordination'`);
  // Backfill: notifications created before the audience column existed default to
  // 'coordination' (fine for artist-response/cancellation ones), but any that are
  // actually new-lead alerts need reclassifying to 'admin' so they stop showing to
  // managers. Idempotent — only touches rows still mistagged as coordination.
  await pool.query(`UPDATE admin_notifications SET audience = 'admin' WHERE message LIKE 'New query:%' AND audience = 'coordination'`);
  const demoLeadNames = ["Priya & Raj Sharma", "Anand Bhajan Sangeet Committee", "Meera Foundation", "Kapoor Family (Naming Ceremony)", "Sunrise Housing Society", "Shanti Path Trust", "Choudhury Family"];
  const seedFlaggedCount = (await pool.query("SELECT COUNT(*) AS c FROM leads WHERE is_seed = 1")).rows[0].c;
  if (Number(seedFlaggedCount) === 0) {
    // Backfill for databases seeded before is_seed existed. Guarded to run only
    // once (no lead flagged yet) so it can never later mislabel a real lead that
    // happens to share one of these names as demo data.
    await pool.query("UPDATE leads SET is_seed = 1 WHERE name = ANY($1::text[])", [demoLeadNames]);
  }

  // Customisable tech rider per event (instruments chosen, requirements, notes) — shared via /rider/:token.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tech_riders (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  await pool.query(`UPDATE tech_riders SET data = REPLACE(data, '+91 82502 00518', '+91 98323 02004') WHERE data LIKE '%82502 00518%'`);
  // Receipt (photo/PDF) attached to an artist reimbursement so admin can verify it before approving.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reimbursement_receipts (
      id TEXT PRIMARY KEY,
      expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      mime_type TEXT,
      file_data BYTEA NOT NULL,
      uploaded_at TEXT NOT NULL
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_reimb_receipts_exp ON reimbursement_receipts(expense_id)`);
  // Private per-login money tracker (income / expense / investment / savings).
  // Only ever read through /api/my/cash filtered by the logged-in user — admin has no view of it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS personal_cash (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      amount INTEGER NOT NULL,
      entry_date TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL
    );
  `);
  // "Note for Admin" box on a team member's dashboard — one living note per login.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_notes (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      content TEXT,
      updated_at TEXT
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sticky_notes (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      content TEXT,
      updated_at TEXT
    );
  `);

  // Personal to-dos on the Today screen. Kept apart from `tasks` (which managers can see): only their owner ever gets them.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      due_date TEXT,
      done_at TEXT,
      created_at TEXT NOT NULL
    );
  `);

  // Content management for the public marketing site — lets the admin edit
  // FAQs, testimonials, press mentions, public team bios, cities performed,
  // service blurbs, hero banners, and stat overrides without touching code.
  // JSONB keeps each block's shape flexible without a table-per-content-type.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_content (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TEXT
    );
  `);
  // Gallery images live in Postgres (bytea) for the same reason documents do —
  // Railway's container disk is wiped on every redeploy.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_gallery_images (
      id TEXT PRIMARY KEY,
      caption TEXT,
      mime_type TEXT,
      file_data BYTEA,
      sort_order INTEGER NOT NULL DEFAULT 0,
      uploaded_at TEXT NOT NULL
    );
  `);
  // 'category' lets one image store serve both the public Gallery and the
  // Press clippings strip — same reliable Postgres-bytea storage, just tagged
  // by where it's meant to show up.
  await pool.query(`ALTER TABLE site_gallery_images ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'gallery'`);

  // One-time migration: the first batch of gallery/press photos was shipped as
  // static files baked into the homepage's code (before the CRM upload feature
  // existed), so they never showed up as manageable rows here. Move them into
  // the database now, with no caption (only Ashwin's own captions should show,
  // not any text written for them during development), so they're editable
  // and deletable from the Website tab like everything uploaded since.
  const seedMigrationDone = (await pool.query("SELECT 1 FROM site_content WHERE key = 'seed_images_migrated'")).rows[0];
  if (!seedMigrationDone) {
    const seedFiles = [
      ...["crowd-01", "crowd-02", "crowd-03", "crowd-04", "crowd-05", "crowd-06", "crowd-07", "crowd-08", "crowd-09"]
        .map((name) => ({ file: path.join(__dirname, "public", "gallery-seed", `${name}.jpg`), category: "gallery" })),
      ...["press-01", "press-02"]
        .map((name) => ({ file: path.join(__dirname, "public", "press-seed", `${name}.jpg`), category: "press" })),
    ];
    for (let i = 0; i < seedFiles.length; i++) {
      const { file, category } = seedFiles[i];
      if (!fs.existsSync(file)) continue;
      const buffer = fs.readFileSync(file);
      await pool.query(`
        INSERT INTO site_gallery_images (id, caption, mime_type, file_data, sort_order, uploaded_at, category)
        VALUES ($1, NULL, 'image/jpeg', $2, $3, $4, $5)
      `, [uuid(), buffer, i, new Date().toISOString(), category]);
    }
    await pool.query(`
      INSERT INTO site_content (key, value, updated_at) VALUES ('seed_images_migrated', 'true', $1)
      ON CONFLICT (key) DO NOTHING
    `, [new Date().toISOString()]);
  }

  // Seed/backfill known events that predate the CRM (so there's no
  // confirmed-lead record to derive them from automatically) into a
  // site_content list, feeding highlight pins on the public map. Each name
  // is added under its own one-time flag row, so a later run only backfills
  // whatever's new — it never re-adds something Ashwin's deliberately
  // removed from the CRM's own editor since.
  async function backfillSiteContentList(key, names) {
    for (const name of names) {
      const flagKey = `${key}_backfilled_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
      const done = (await pool.query("SELECT 1 FROM site_content WHERE key = $1", [flagKey])).rows[0];
      if (done) continue;
      const row = (await pool.query("SELECT value FROM site_content WHERE key = $1", [key])).rows[0];
      const existing = Array.isArray(row?.value) ? row.value : [];
      const existingLower = existing.map((c) => String(typeof c === "string" ? c : c?.name || "").toLowerCase());
      if (!existingLower.includes(name.toLowerCase())) {
        await pool.query(`
          INSERT INTO site_content (key, value, updated_at) VALUES ($1, $2, $3)
          ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3
        `, [key, JSON.stringify([...existing, name]), new Date().toISOString()]);
      }
      await pool.query(`
        INSERT INTO site_content (key, value, updated_at) VALUES ($1, 'true', $2)
        ON CONFLICT (key) DO NOTHING
      `, [flagKey, new Date().toISOString()]);
    }
  }
  await backfillSiteContentList("countries", ["Croatia", "Bhutan", "Nepal"]);
  await backfillSiteContentList("cities", ["Surat"]);

  // One-time: clear the geocode cache so every city re-resolves with
  // accept-language=en and the display_name country fallback (added after
  // some entries — notably Kathmandu — had already been cached with a
  // missing/non-English country, which silently broke both the 🌍
  // international flag and dedup against a manually-added country
  // highlight). Flagged so this only ever runs once.
  const geocodeCacheClearedFlag = (await pool.query("SELECT 1 FROM site_content WHERE key = 'geocode_cache_cleared_v1'")).rows[0];
  if (!geocodeCacheClearedFlag) {
    await pool.query("DELETE FROM city_geocode_cache");
    await pool.query(`
      INSERT INTO site_content (key, value, updated_at) VALUES ('geocode_cache_cleared_v1', 'true', $1)
      ON CONFLICT (key) DO NOTHING
    `, [new Date().toISOString()]);
  }

  // Clean up orphaned artist-fee expenses — a bug meant that unassigning an
  // artist from an event deleted their assignment but left their fee record
  // behind, so it kept quietly showing up in Accounts for someone no longer
  // actually booked on that event. Safe to run on every boot: it only ever
  // removes fee rows whose matching assignment genuinely no longer exists.
  await pool.query(`
    DELETE FROM expenses
    WHERE head LIKE 'Artist fee — %' AND team_id IS NOT NULL AND lead_id IS NOT NULL AND paid = 0
      AND NOT EXISTS (
        SELECT 1 FROM event_assignments
        WHERE event_assignments.lead_id = expenses.lead_id AND event_assignments.team_id = expenses.team_id
      )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS temp_artists (
      id TEXT PRIMARY KEY,
      lead_id TEXT REFERENCES leads(id),
      name TEXT NOT NULL,
      description TEXT,
      phone TEXT,
      created_at TEXT NOT NULL
    );
  `);
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL`);
  // For "future requirements" — a persistent contact record, not just a
  // per-event line item, so a temp artist hired once can be found and
  // reached again later.
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS base_city TEXT`);

  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS musician_id TEXT`);

  // A directory of musicians (freelance pool + contacts) — separate from
  // Team, so it can hold anyone you've come across, not just people
  // actively performing with you. Tagged by city and the instrument(s)
  // each one plays so they can be filtered when sourcing artists for an
  // event. team_id is set once a musician is promoted into Team; that
  // promotion never creates a login by itself — a login is added
  // separately, whenever wanted, from the Team tab.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS musicians (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT,
      city TEXT,
      rate_local INTEGER,
      rate_outstation INTEGER,
      notes TEXT,
      team_id TEXT REFERENCES team(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS musician_instruments (
      id TEXT PRIMARY KEY,
      musician_id TEXT NOT NULL REFERENCES musicians(id) ON DELETE CASCADE,
      instrument TEXT NOT NULL
    );
  `);

  // Registration-form details + ID documents can now live on a musician (approved
  // registrations go to the Musicians directory first, not Team).
  await pool.query(`ALTER TABLE musicians ADD COLUMN IF NOT EXISTS reg_details TEXT`);
  await pool.query(`ALTER TABLE musicians ADD COLUMN IF NOT EXISTS email TEXT`);
  await pool.query(`ALTER TABLE team_id_docs ALTER COLUMN team_id DROP NOT NULL`);
  await pool.query(`ALTER TABLE team_id_docs ADD COLUMN IF NOT EXISTS musician_id TEXT REFERENCES musicians(id) ON DELETE CASCADE`);

  // Guest artists confirm/decline through the same no-login link as team members.
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS confirm_token TEXT`);
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'`);
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS responded_at TEXT`);
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS note TEXT`);
  for (const r of (await pool.query("SELECT id FROM temp_artists WHERE confirm_token IS NULL")).rows) {
    await pool.query("UPDATE temp_artists SET confirm_token = $1 WHERE id = $2", [uuid(), r.id]);
  }

  // Temporary artists are now just guest musicians: give every existing temp artist a Musicians
  // record (matched by phone or name, else created) and link it. Nothing is deleted or changed
  // on the temp_artists rows (fees/expenses/events stay exactly as they were); idempotent.
  {
    const orphans = (await pool.query("SELECT * FROM temp_artists WHERE musician_id IS NULL ORDER BY created_at ASC")).rows;
    if (orphans.length) {
      const musRows = (await pool.query("SELECT id, name, phone FROM musicians")).rows;
      const l10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
      for (const t of orphans) {
        let hit = musRows.find((m) => l10(t.phone).length === 10 && l10(m.phone) === l10(t.phone)) || musRows.find((m) => m.name.trim().toLowerCase() === String(t.name).trim().toLowerCase());
        if (!hit) {
          hit = { id: uuid(), name: t.name, phone: t.phone };
          await pool.query("INSERT INTO musicians (id, name, phone, city, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
            [hit.id, t.name, t.phone || null, t.base_city || null, t.description || null, t.created_at || new Date().toISOString()]);
          musRows.push(hit);
        }
        await pool.query("UPDATE temp_artists SET musician_id = $1 WHERE id = $2", [hit.id, t.id]);
      }
    }
  }

  // ---- Unify Team + Musicians: Team is the single people list ----
  // Additive only: nothing in musicians / temp_artists is deleted. Idempotent.
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'core'`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS instruments TEXT`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS notes TEXT`);
  await pool.query(`ALTER TABLE team ADD COLUMN IF NOT EXISTS legacy_musician_id TEXT`);
  await pool.query(`ALTER TABLE travel_shares ADD COLUMN IF NOT EXISTS include_tickets INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE travel_shares ADD COLUMN IF NOT EXISTS note TEXT`);
  // Client conversation + uploads on a travel-share link (additive; nothing existing is touched).
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_share_messages (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    share_token TEXT,
    sender TEXT NOT NULL,
    sender_name TEXT,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_by_team INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_share_files (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    share_token TEXT,
    label TEXT,
    original_name TEXT NOT NULL,
    mime_type TEXT,
    file_data BYTEA,
    uploader_name TEXT,
    uploaded_at TEXT NOT NULL,
    read_by_team INTEGER NOT NULL DEFAULT 0
  )`);
  await pool.query(`ALTER TABLE travel_share_files ADD COLUMN IF NOT EXISTS leg_id TEXT`);
  await pool.query(`ALTER TABLE travel_share_files ADD COLUMN IF NOT EXISTS document_id TEXT`);
  // Part payments to the team: how much of a fee/reimbursement has been paid so far ("paid" stays = fully paid),
  // and which payout paid how much of which item.
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS paid_amount INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`CREATE TABLE IF NOT EXISTS team_payout_items (
    payout_id TEXT NOT NULL REFERENCES team_payouts(id) ON DELETE CASCADE,
    expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    PRIMARY KEY (payout_id, expense_id)
  )`);
  // Paid more than was owed: what's left of that payment as an advance (extra), and how much extra it started with.
  await pool.query(`ALTER TABLE team_payouts ADD COLUMN IF NOT EXISTS extra INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE team_payouts ADD COLUMN IF NOT EXISTS extra_total INTEGER NOT NULL DEFAULT 0`);
  // A cost billed to the client: the client's reimbursement-due row points back at the expense it covers.
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL`);
  {
    const f = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'part_pay_v1'")).rows[0];
    if (!f) {
      await pool.query("UPDATE expenses SET paid_amount = amount WHERE paid = 1");
      await pool.query(`INSERT INTO team_payout_items (payout_id, expense_id, amount)
        SELECT payout_id, id, amount FROM expenses WHERE payout_id IS NOT NULL ON CONFLICT DO NOTHING`);
      await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('part_pay_v1', '1', $1) ON CONFLICT (key) DO NOTHING`, [new Date().toISOString()]);
    }
  }
  // Tickets we book: can they be cancelled, until when, and at what charge.
  // cancel_policy: 'free' (free cancellation), 'charge' (cancellable with charges), 'none' (non-refundable).
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancel_policy TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancel_until TEXT`);
  await pool.query(`ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancel_note TEXT`);
  // Drum kit for the event: 'venue_kit' (venue / sound vendor provides an acoustic kit), 'v_drums' (drummer carries V-drums), 'none'.
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS drums TEXT`);
  // Outstation check-ins: an artist's photo at the station/airport, due 1 hour before departure (flights, trains, buses).
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_checkins (
    id TEXT PRIMARY KEY,
    leg_id TEXT NOT NULL REFERENCES travel_legs(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    mime_type TEXT,
    photo BYTEA,
    taken_at TEXT NOT NULL,
    due_at TEXT,
    late INTEGER NOT NULL DEFAULT 0,
    UNIQUE (leg_id, team_id)
  )`);
  // A late or missed check-in: pending until an admin applies it (no travel reimbursement for that trip) or waives it.
  await pool.query(`CREATE TABLE IF NOT EXISTS travel_penalties (
    id TEXT PRIMARY KEY,
    leg_id TEXT NOT NULL REFERENCES travel_legs(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    minutes_late INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    UNIQUE (leg_id, team_id)
  )`);
  // After every event, each artist rates the others on the line-up: 1-5 stars for performance, punctuality and attitude,
  // with an optional note. Anonymous everywhere — no screen ever shows who gave a rating. A combo is rated once,
  // keyed on its earliest date.
  await pool.query(`CREATE TABLE IF NOT EXISTS artist_ratings (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    rater_team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    ratee_team_id TEXT NOT NULL REFERENCES team(id) ON DELETE CASCADE,
    performance INTEGER NOT NULL,
    punctuality INTEGER NOT NULL,
    attitude INTEGER NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (lead_id, rater_team_id, ratee_team_id)
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS artist_ratings_ratee ON artist_ratings (ratee_team_id)`);
  // A reimbursement held back by an applied penalty (the penalty's id); not owed while set.
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS withheld_by TEXT`);
  // A denied claim stays on record (approved = 0 + denied_at) instead of being deleted.
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS denied_at TEXT`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS denied_by TEXT`);
  await pool.query(`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS deny_reason TEXT`);
  // When check-ins and ratings started — nothing before this is ever marked missed or asked for.
  await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('checkin_launch', $1, $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('ratings_launch', $1, $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  // 14 Dec 2026: ratings start fresh from the next event — nothing played up to today is asked for (once only).
  if (!(await pool.query("SELECT 1 FROM message_templates WHERE key = 'ratings_restart_20261215'")).rows.length) {
    const now = new Date().toISOString();
    await pool.query("UPDATE message_templates SET template = '2026-12-14T18:30:00.000Z', updated_at = $1 WHERE key = 'ratings_launch'", [now]);
    await pool.query("DELETE FROM notifications WHERE message LIKE '⭐ Please rate your team%'"); // the old reminders no longer apply
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('ratings_restart_20261215', 'done', $1) ON CONFLICT (key) DO NOTHING", [now]);
  }
  // Travel food billed to the client: {people, meals, rate, final}. An estimate until the actual bills are entered.
  await pool.query("ALTER TABLE payments ADD COLUMN IF NOT EXISTS food TEXT");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS payments_one_food ON payments(lead_id) WHERE food IS NOT NULL");
  // Whose ticket is it? A journey is Booked only when everyone on it has one.
  await pool.query(`CREATE TABLE IF NOT EXISTS ticket_people (doc_id TEXT REFERENCES documents(id) ON DELETE CASCADE, team_id TEXT REFERENCES team(id) ON DELETE CASCADE, PRIMARY KEY (doc_id, team_id))`);
  await pool.query("ALTER TABLE travel_leg_members ADD COLUMN IF NOT EXISTS booked INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS booked_auto INTEGER NOT NULL DEFAULT 0");
  // Someone on the line-up who needs no travel to this event (lives nearby, or makes their own way): set by hand.
  await pool.query("ALTER TABLE event_assignments ADD COLUMN IF NOT EXISTS travel_ok INTEGER NOT NULL DEFAULT 0");
  // The daily travel alert keeps what it listed, so the dashboard can show each one as sorted or still open.
  await pool.query("ALTER TABLE admin_notifications ADD COLUMN IF NOT EXISTS items TEXT");
  // Stay plan for the client: rooms, meals at the hotel, a note.
  // Deleted files (tickets, documents) are kept here for 30 days, so a deletion can be undone.
  await pool.query(`CREATE TABLE IF NOT EXISTS deleted_documents (id TEXT PRIMARY KEY, row_json JSONB NOT NULL, file_data BYTEA, people TEXT, lead_id TEXT, travel_leg_id TEXT,
    original_name TEXT, notes TEXT, deleted_at TEXT NOT NULL, deleted_by TEXT)`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_deleted_docs_lead ON deleted_documents(lead_id)");
  await pool.query("DELETE FROM deleted_documents WHERE deleted_at < $1", [new Date(Date.now() - 30 * 86400e3).toISOString()]);
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS rooms INTEGER");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS meals TEXT");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS stay_note TEXT");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS return_ticket JSONB");
  // A cancelled trip is taken off its event and its people (kept in cancelled_was), so every list and reminder leaves it
  // out by itself. Only the Travel Desk's Cancelled tab reads these columns.
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancelled_at TEXT");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancelled_by TEXT");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancelled_reason TEXT");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancelled_was JSONB");
  await pool.query("ALTER TABLE travel_legs ADD COLUMN IF NOT EXISTS cancelled_lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE");
  await pool.query("ALTER TABLE documents ADD COLUMN IF NOT EXISTS ticket_dir TEXT");
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS pay_day INTEGER"); // salary pay cycle starts on this day of the month (1 = calendar month) // going / return / NULL = both or one-way // return train/flight on a round-trip entry: {service, cls, dep, arr}
  // An artist who declined isn't owed their fee: unpaid fees of declined artists are removed (once here; later ones as they decline).
  if ((await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('declined_fees_v1', '1', $1) ON CONFLICT (key) DO NOTHING RETURNING key", [new Date().toISOString()])).rows.length) {
    const r = await pool.query(`DELETE FROM expenses e WHERE e.category = 'artist_fee' AND e.paid = 0 AND COALESCE(e.paid_amount, 0) = 0 AND e.payout_id IS NULL
      AND EXISTS (SELECT 1 FROM event_assignments a WHERE a.lead_id = e.lead_id AND a.team_id = e.team_id AND a.status = 'declined')
      AND NOT EXISTS (SELECT 1 FROM team_payout_items i WHERE i.expense_id = e.id)`);
    console.log("Unpaid fees of declined artists removed: " + r.rowCount);
  }
  // Self-arranged journeys are the artist's own, not the client's to book (once; later ones are set as they're saved).
  if ((await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('booked_by_artist_v1', '1', $1) ON CONFLICT (key) DO NOTHING RETURNING key", [new Date().toISOString()])).rows.length) {
    await pool.query("UPDATE travel_legs SET booked_by = 'artist' WHERE booked_by IS NULL AND (mode = 'self' OR status = 'self_arranged')");
  }
  // Once: tickets already here are for everyone on the journey, unless the file is named after only some of them ("Ashwin.pdf").
  if (!(await pool.query("SELECT 1 FROM message_templates WHERE key = 'ticket_people_v1'")).rows.length) {
    const { peopleInName } = require("./tickets");
    const docs = (await pool.query("SELECT id, travel_leg_id, original_name FROM documents WHERE travel_leg_id IS NOT NULL")).rows;
    const mem = (await pool.query("SELECT m.leg_id, t.id, t.name FROM travel_leg_members m JOIN team t ON t.id = m.team_id")).rows;
    for (const d of docs) {
      const on = mem.filter((m) => m.leg_id === d.travel_leg_id), named = peopleInName(d.original_name, on);
      for (const id of named.length ? named : on.map((m) => m.id)) await pool.query("INSERT INTO ticket_people (doc_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [d.id, id]);
    }
    await pool.query("UPDATE travel_leg_members m SET booked = 1 WHERE EXISTS (SELECT 1 FROM ticket_people p JOIN documents d ON d.id = p.doc_id WHERE d.travel_leg_id = m.leg_id AND p.team_id = m.team_id)");
    await pool.query("UPDATE travel_legs tl SET booked_auto = 1 WHERE status = 'booked' AND EXISTS (SELECT 1 FROM documents d WHERE d.travel_leg_id = tl.id)");
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const r = await pool.query(`UPDATE travel_legs tl SET status = 'not_booked' WHERE booked_auto = 1 AND (departure_at IS NULL OR LEFT(departure_at, 10) >= $1)
      AND EXISTS (SELECT 1 FROM travel_leg_members m WHERE m.leg_id = tl.id AND m.booked = 0)`, [today]);
    console.log("Tickets linked to people; journeys no longer fully booked: " + r.rowCount);
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('ticket_people_v1', '1', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  }
  // The clear agreement, requirements message and client-page table: wording approved by Ashwin on 30 Nov 2026.
  await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('agreement_v2', '1', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  // Stage introductions: the approved wording, switched on once (anything already saved in Settings is kept).
  {
    const { STAGE_INTRO_DEFAULT, STAGE_INTRO_PHERAS_DEFAULT, STAGE_INTRO_SATSANG_DEFAULT, STAGE_INTRO_SHRADDHANJALI_DEFAULT } = require("./config");
    const now = new Date().toISOString();
    const first = await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('stage_intro_approved_v1', '1', $1) ON CONFLICT (key) DO NOTHING RETURNING key", [now]);
    if (first.rows.length) {
      for (const [k, t] of [["stage_intro", STAGE_INTRO_DEFAULT], ["stage_intro_shraddhanjali", STAGE_INTRO_SHRADDHANJALI_DEFAULT]]) {
        await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING", [k, t, now]);
      }
    }
    // The second wording (with Vedic Musical Pheras), approved by Ashwin on 1 Dec 2026: replaces the first once, keeping a copy of it.
    const second = await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('stage_intro_approved_v2', '1', $1) ON CONFLICT (key) DO NOTHING RETURNING key", [now]);
    if (second.rows.length) {
      await pool.query("INSERT INTO message_templates (key, template, updated_at) SELECT 'stage_intro_previous', template, $1 FROM message_templates WHERE key = 'stage_intro' ON CONFLICT (key) DO NOTHING", [now]);
      for (const [k, t] of [["stage_intro", STAGE_INTRO_DEFAULT], ["stage_intro_pheras", STAGE_INTRO_PHERAS_DEFAULT], ["stage_intro_satsang", STAGE_INTRO_SATSANG_DEFAULT]]) {
        await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET template = $2, updated_at = $3", [k, t, now]);
      }
    }
  }
  // Food arrangements for the team on the day (logistics on the client page).
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS food_notes TEXT`);
  // What the client wrote on their event page under "Anything specific?".
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS client_requests TEXT`);
  await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS client_updated_at TEXT`);
  // One private page per confirmed event for the client: details, a short form, tech rider, travel/IDs and the chat.
  await pool.query(`CREATE TABLE IF NOT EXISTS client_pages (
    token TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    created_by TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
  )`);
  // What the office chose to show on the client's event page: { docs: [document ids], bank: true/false }.
  await pool.query(`ALTER TABLE client_pages ADD COLUMN IF NOT EXISTS options TEXT`);
  await pool.query(`ALTER TABLE temp_artists ADD COLUMN IF NOT EXISTS migrated_assignment_id TEXT`);
  {
    const ins = (await pool.query("SELECT musician_id, instrument FROM musician_instruments ORDER BY instrument ASC")).rows;
    const instOf = (id) => ins.filter((r) => r.musician_id === id).map((r) => r.instrument).join(", ");
    for (const m of (await pool.query("SELECT * FROM musicians ORDER BY created_at ASC")).rows) {
      let teamId = m.team_id;
      if (!teamId) {
        const done = (await pool.query("SELECT id FROM team WHERE legacy_musician_id = $1", [m.id])).rows[0];
        if (done) teamId = done.id;
      }
      if (teamId) {
        const t = (await pool.query("SELECT instruments, email, reg_details FROM team WHERE id = $1", [teamId])).rows[0];
        if (t && !t.instruments && instOf(m.id)) await pool.query("UPDATE team SET instruments = $1 WHERE id = $2", [instOf(m.id), teamId]);
        if (t && !t.email && m.email) await pool.query("UPDATE team SET email = $1 WHERE id = $2", [m.email, teamId]);
        if (t && !t.reg_details && m.reg_details) await pool.query("UPDATE team SET reg_details = $1 WHERE id = $2", [m.reg_details, teamId]);
      } else {
        teamId = uuid();
        const instrs = instOf(m.id);
        await pool.query(`INSERT INTO team (id, name, role, phone, email, specialty, base_city, local_fee, outstation_fee, reg_details, kind, instruments, notes, legacy_musician_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'freelance',$11,$12,$13)`,
          [teamId, m.name, instrs || "Musician", m.phone || null, m.email || null, instrs || null, m.city || null, m.rate_local || null, m.rate_outstation || null, m.reg_details || null, instrs || null, m.notes || null, m.id]);
        await pool.query("UPDATE musicians SET team_id = $1 WHERE id = $2", [teamId, m.id]);
      }
      // Any IDs stored against the musician move to the team record.
      await pool.query("UPDATE team_id_docs SET team_id = $1, musician_id = NULL WHERE musician_id = $2", [teamId, m.id]);
    }
    // Guest artists become ordinary assignments (same fee expense, same confirm link, same status).
    for (const g of (await pool.query("SELECT * FROM temp_artists WHERE migrated_assignment_id IS NULL AND musician_id IS NOT NULL ORDER BY created_at ASC")).rows) {
      const mu = (await pool.query("SELECT team_id FROM musicians WHERE id = $1", [g.musician_id])).rows[0];
      if (!mu || !mu.team_id) continue;
      const ex = g.expense_id ? (await pool.query("SELECT id, amount, paid FROM expenses WHERE id = $1", [g.expense_id])).rows[0] : null;
      let a = (await pool.query("SELECT id FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [g.lead_id, mu.team_id])).rows[0];
      if (!a) {
        const id = uuid();
        await pool.query(`INSERT INTO event_assignments (id, lead_id, team_id, status, paid, fee_amount, created_at, responded_at, confirm_token, note)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [id, g.lead_id, mu.team_id, g.status || "pending", ex ? (ex.paid ? 1 : 0) : 0, ex ? ex.amount : null, g.created_at, g.responded_at || null, g.confirm_token || uuid(), g.note || null]);
        a = { id };
      }
      if (ex) {
        const other = (await pool.query("SELECT 1 FROM expenses WHERE lead_id = $1 AND team_id = $2 AND id <> $3 LIMIT 1", [g.lead_id, mu.team_id, ex.id])).rows[0];
        if (!other) await pool.query("UPDATE expenses SET team_id = $1 WHERE id = $2", [mu.team_id, ex.id]);
      }
      await pool.query("UPDATE temp_artists SET migrated_assignment_id = $1 WHERE id = $2", [a.id, g.id]);
    }
  }

  // (The old Team->Musicians backfill was removed: Team is now the single people list.)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS activity_log (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      actor TEXT,
      created_at TEXT NOT NULL
    );
  `);
  await pool.query(`ALTER TABLE activity_log ADD COLUMN IF NOT EXISTS lead_id TEXT REFERENCES leads(id) ON DELETE SET NULL`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS message_templates (
      key TEXT PRIMARY KEY,
      template TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const defaultTemplates = {
    followup: "Hi {firstName}, just following up on your enquiry with Together, Out Loud for {experience}{dateClause}. Let us know if you have any questions or would like to go ahead — happy to help!\n\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in",
    tentative_followup: "Hi {firstName}, following up on your {experience}{dateClause} — we've tentatively held this date for you with Together, Out Loud. Let us know if you'd like to go ahead so we can lock it in for you!\n\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in",
    confirmed: "Hi {firstName}, wonderful news — your event with Together, Out Loud ({experience}) is now confirmed! 🎉\n\n📅 Date: {date}\n📍 Location: {location}\n🎉 Occasion: {occasion}\n\n📄 Your detailed booking confirmation (PDF):\n{pdfLink}\n\nWe look forward to creating a soulful and memorable musical experience with you and your guests.\n\nWarm regards,\nTogether, Out Loud\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in",
    document_share: "Hi! Sharing the {label} for your event with Together, Out Loud: {link}\n\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in",
    bank_details: "Company name: Next Generation Group\nAccount number: 10189214106\nIFSC: IDFB0060384\nSWIFT code: IDFBINBBMUM\nBank name: IDFC FIRST\nBranch: SILIGURI-SEVOKE ROAD BRANCH",
  };
  for (const [key, template] of Object.entries(defaultTemplates)) {
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
      [key, template, new Date().toISOString()]
    );
  }
  // One-time: a confirmation message still on the original (unedited) wording becomes the short version that links the PDF.
  // Anything the owner has customised is left exactly as written.
  await pool.query(`UPDATE message_templates SET template = $1, updated_at = $2 WHERE key = 'confirmed' AND template = $3`,
    ["Hi {firstName}, wonderful news — your event with Together, Out Loud ({experience}) is now confirmed! 🎉\n\n📅 Date: {date}\n📍 Location: {location}\n🎉 Occasion: {occasion}\n\n📄 Your detailed booking confirmation (PDF):\n{pdfLink}\n\nWe look forward to creating a soulful and memorable musical experience with you and your guests.\n\nWarm regards,\nTogether, Out Loud\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in", new Date().toISOString(),
     "Hi {firstName}, wonderful news — your event with Together, Out Loud ({experience}) on {date}{cityClause} is now confirmed!{amountLine}\n\nWe look forward to creating a memorable experience with you. — Together, Out Loud\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in"]);

  // One quotation template per package/experience — same content Ashwin already had,
  // just split out so each experience can be worded differently going forward.
  const quoteBody = (sessionConditions, includeDuration = true, includeFormat = true) => `🎶 *QUOTATION — {formatUpper}*
_Together, Out Loud_

Hi {firstName}! Thank you for considering us for your event — here are the details of our offering. 💛

📍 *Location:* {location}
📅 *Date:* {date}
👥 *Guests:* {guests}
${includeDuration ? "⏱️ *Duration:* {duration}\n" : ""}
*PERFORMANCE DETAILS*
🎸 Pcs (No. of Musicians): {setPieces}
${includeFormat ? "🎤 Format: {formatType}\n" : ""}💰 *Performance Charges: {amountLine}*

*SESSION CONDITIONS*
${sessionConditions}

*EXCLUSIONS*
• Stage Setup
• Lights & Sound
• Travel, Accommodation (from previous city of performance — informed 2 months prior)
• Food for the Team (all meals)
• Airport/Station Transfers

*TERMS*
• An advance payment is required to confirm and block the date — booking is confirmed only upon receipt.
• This quotation is valid for 7 days from the date of issue; charges are subject to revision after.
• Strictly no food or beverages during the session.

We'd love to make your event a truly memorable, soul-stirring experience. 🎶✨

Warmly,
*Together, Out Loud*
📷 Instagram: https://www.instagram.com/togetheroutloudclub
🌐 togetheroutloud.in`;
  const onePheraCondition = `1️⃣ No food, alcohol, or beverages to be consumed or served during the session.`;
  const twoConditions = `1️⃣ No food, alcohol, or beverages to be consumed or served during the session.\n2️⃣ Session duration will be 75 to 90 minutes.`;
  for (const pkg of PACKAGES) {
    const isPheras = pkg.id === "pheras";
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`,
      [`quotation_${pkg.id}`, quoteBody(isPheras ? onePheraCondition : twoConditions, !isPheras, !isPheras), new Date().toISOString()]
    );
  }

  // One-time fix: Musical Pheras' quotation template shouldn't state a fixed
  // duration -- a pheras ceremony runs as long as the ceremony itself takes,
  // not a fixed 75-90 minute session. Strip that line from the live template
  // if it's still there, without touching anything already customized further.
  const pherasDurationFixFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'pheras_duration_removed'")).rows[0];
  if (!pherasDurationFixFlag) {
    await pool.query(`
      UPDATE message_templates
      SET template = REPLACE(template, '⏱️ *Duration:* {duration}\n', ''), updated_at = $1
      WHERE key = 'quotation_pheras'
    `, [new Date().toISOString()]);
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ('pheras_duration_removed', '1', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }

  // Follow-up one-time fix: also strip the Private/Public Format line from
  // Musical Pheras -- separate flag since the duration fix above already ran
  // and consumed its own flag on an earlier deploy.
  const pherasFormatFixFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'pheras_format_removed'")).rows[0];
  if (!pherasFormatFixFlag) {
    await pool.query(`
      UPDATE message_templates
      SET template = REPLACE(template, '🎤 Format: {formatType}\n', ''), updated_at = $1
      WHERE key = 'quotation_pheras'
    `, [new Date().toISOString()]);
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ('pheras_format_removed', '1', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }

  // One-time fix: quotation templates seeded before this greeted with a bare
  // "Hi!" and no name. Add {firstName} to any template still using the
  // original wording, without touching anything already customized further.
  const greetingFixFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'quote_greeting_firstname_applied'")).rows[0];
  if (!greetingFixFlag) {
    await pool.query(`
      UPDATE message_templates
      SET template = REPLACE(template, 'Hi! Thank you for considering us', 'Hi {firstName}! Thank you for considering us'),
          updated_at = $1
      WHERE key LIKE 'quotation_%' AND template LIKE 'Hi! Thank you for considering us%'
    `, [new Date().toISOString()]);
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ('quote_greeting_firstname_applied', '1', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }

  await pool.query(
    `INSERT INTO message_templates (key, template, updated_at) VALUES ('pricing_matrix', $1, $2) ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(PRICING), new Date().toISOString()]
  );

  // One-time upgrade: append Instagram + website links to every client-facing
  // message template already saved (including anything Ashwin customized
  // further), so every outgoing quote/follow-up/confirmation carries them —
  // not just newly-seeded ones. Guarded by NOT ILIKE so it's idempotent and
  // never doubles up if run again, and never touches internal-only keys
  // (bank_details, pricing_matrix, the one-time-fix flags above).
  await pool.query(`
    UPDATE message_templates
    SET template = template || E'\n\n📷 instagram.com/togetheroutloudclub | 🌐 togetheroutloud.in', updated_at = $1
    WHERE (key IN ('followup', 'tentative_followup', 'confirmed', 'document_share', 'tentative_confirm_info') OR key LIKE 'quotation_%')
      AND template NOT ILIKE '%togetheroutloud.in%'
  `, [new Date().toISOString()]);

  // One-time cleanup: activity_log had no lead_id link before this column
  // existed, so entries logged against the demo leads were never removed by
  // "Clear demo data" (which could only scope by lead_id). This purges any
  // pre-existing rows that mention a demo lead by name, exactly once — guarded
  // by a flag rather than re-run on every boot, so it can never later misfire
  // against a real lead that happens to share one of these names.
  const cleanupFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'activity_demo_cleanup_done'")).rows[0];
  if (!cleanupFlag) {
    for (const demoName of demoLeadNames) {
      await pool.query("DELETE FROM activity_log WHERE message LIKE $1", [`%${demoName}%`]);
    }
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ('activity_demo_cleanup_done', '1', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }

  // One-time upgrade: the "confirmed" client message template gained several
  // new auto-filled fields (location, occasion, pcs, duration, fee, advance,
  // outstanding). Push the new default into place once for anyone still on
  // the original seed text — but never touch it again after this, so a
  // deliberate later edit in Settings is never overwritten.
  // One-time upgrade: a warmer thank-you that asks for one-tap feedback. Only replaces the
  // original seed text — a thank-you someone has rewritten in Settings is left alone.
  // One-time: put Ashwin & Prakriti (team members linked to an admin login) on every upcoming
  // Confirmed event as confirmed, where they aren't on the line-up already. New bookings get this
  // automatically when they're confirmed.
  const foundersFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'founders_default_applied'")).rows[0];
  if (!foundersFlag) {
    const nowIso = new Date().toISOString();
    const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = await pool.query(`
      INSERT INTO event_assignments (id, lead_id, team_id, status, created_at, responded_at)
      SELECT md5(random()::text || clock_timestamp()::text || l.id || u.team_id), l.id, u.team_id, 'accepted', $1, $1
      FROM leads l CROSS JOIN (SELECT DISTINCT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL) u
      WHERE l.stage = 'Confirmed' AND l.date >= $2
        AND NOT EXISTS (SELECT 1 FROM event_assignments ea WHERE ea.lead_id = l.id AND ea.team_id = u.team_id)`, [nowIso, today]);
    console.log(`Founders added to ${r.rowCount} upcoming event line-up slot(s)`);
    await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('founders_default_applied', '1', $1) ON CONFLICT (key) DO NOTHING`, [nowIso]);
  }

  // One-time: a fare we paid used to book OUR share as an expense on the first client's event.
  // It belongs to the event the journey is part of — move it there (each client's own share stays put).
  const fareFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'shared_fare_owner_v1'")).rows[0];
  if (!fareFlag) {
    const costs = (await pool.query(`SELECT c.*, tl.lead_id AS owner FROM shared_travel_costs c JOIN travel_legs tl ON tl.id = c.leg_id
      WHERE c.paid_by = 'us' AND c.our_share > 0 AND tl.lead_id IS NOT NULL`)).rows;
    let moved = 0;
    for (const c of costs) {
      let shares = [];
      try { shares = JSON.parse(c.shares || "[]"); } catch { continue; }
      if (!shares.length) continue;
      const byEvent = new Map(shares.map((x) => [x.leadId, Number(x.amount)]));
      byEvent.set(c.owner, (byEvent.get(c.owner) || 0) + Number(c.our_share));
      const old = (await pool.query("SELECT * FROM expenses WHERE shared_cost_id = $1", [c.id])).rows;
      if (old.some((e) => e.payout_id)) continue; // never touch anything settled through Team Pay
      const day = String(c.created_at || new Date().toISOString()).slice(0, 10);
      await pool.query("DELETE FROM expenses WHERE shared_cost_id = $1", [c.id]);
      for (const [leadId, amount] of byEvent) {
        const ours = leadId === c.owner && !shares.some((x) => x.leadId === leadId);
        await pool.query(`INSERT INTO expenses (id, lead_id, head, amount, paid, notes, created_at, payment_date, category, shared_cost_id)
          VALUES ($1,$2,$3,$4,1,'Shared travel fare',$5,$6,'expense',$7)`, [uuid(), leadId, `Travel — ${c.description}${ours ? " (our share)" : ""}`, Math.round(amount), c.created_at, day, c.id]);
      }
      moved++;
    }
    if (moved) console.log(`Shared fares: our share moved to the journey's own event on ${moved} split(s)`);
    await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('shared_fare_owner_v1', '1', $1) ON CONFLICT (key) DO NOTHING`, [new Date().toISOString()]);
  }

  // One-time: the standard 5 / 6 / 7 pcs Technical Riders (event manager version) in the Documents library.
  // Replaces the older library copies in place (same document, new file) and labels them "Tech Rider — N pcs",
  // so each event offers the one matching its band size. Copies already attached to an event are left alone.
  // To ship newer riders later: drop the PDFs into seed/riders and bump the flag name.
  const riderFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'tech_rider_pdfs_v4'")).rows[0];
  if (!riderFlag) {
    for (const n of [5, 6, 7]) {
      const file = path.join(__dirname, "seed", "riders", `Technical Rider_${n} pcs.pdf`);
      if (!fs.existsSync(file)) continue;
      const data = fs.readFileSync(file), label = `Tech Rider — ${n} pcs`, name = `TOL Technical Rider - ${n} pcs.pdf`, now = new Date().toISOString();
      const old = (await pool.query(`SELECT id FROM documents WHERE lead_id IS NULL AND travel_leg_id IS NULL
        AND (notes = $1 OR original_name ILIKE $2 OR original_name ILIKE $3) ORDER BY uploaded_at DESC`,
        [label, `%Technical%Rider%${n}pcs%`, `%Technical%Rider%${n} pcs%`])).rows;
      if (old.length) {
        await pool.query("UPDATE documents SET file_data = $1, original_name = $2, notes = $3, mime_type = 'application/pdf', uploaded_at = $4 WHERE id = $5", [data, name, label, now, old[0].id]);
        if (old.length > 1) await pool.query("DELETE FROM documents WHERE id = ANY($1)", [old.slice(1).map((r) => r.id)]);
      } else {
        await pool.query("INSERT INTO documents (id, lead_id, original_name, notes, uploaded_at, mime_type, file_data) VALUES ($1, NULL, $2, $3, $4, 'application/pdf', $5)", [uuid(), name, label, now, data]);
      }
    }
    console.log("Tech riders: 5 / 6 / 7 pcs PDFs updated in the Documents library");
    await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('tech_rider_pdfs_v4', '1', $1) ON CONFLICT (key) DO NOTHING`, [new Date().toISOString()]);
  }

  // One-time: repair combo bookings left inconsistent (a date deleted, no main date, money on a non-main date).
  // - A "combo" with one date left is a normal event again (it keeps its own price and payments).
  // - Exactly one main date per combo: the one holding the money, else the earliest.
  // - Payments and a price sitting on a non-main date move to the main date (only fills what the main is missing).
  const comboFixFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'combo_repair_v1'")).rows[0];
  if (!comboFixFlag) {
    const groups = (await pool.query("SELECT DISTINCT combo_group_id g FROM leads WHERE combo_group_id IS NOT NULL")).rows.map((r) => r.g);
    const fixed = [];
    for (const g of groups) {
      const ls = (await pool.query(`SELECT l.*, (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.lead_id = l.id) AS paid FROM leads l WHERE combo_group_id = $1 ORDER BY date ASC, id ASC`, [g])).rows;
      if (ls.length === 1) {
        await pool.query("UPDATE leads SET combo_group_id = NULL, is_combo_primary = 0 WHERE id = $1", [ls[0].id]);
        fixed.push(`${ls[0].name} (${ls[0].date}): one-date combo made a normal event`);
        continue;
      }
      const hasMoney = (l) => Number(l.final_amount || 0) > 0 || Number(l.quote_amount || 0) > 0 || Number(l.paid || 0) > 0;
      const prims = ls.filter((l) => l.is_combo_primary);
      const main = prims.find(hasMoney) || prims[0] || ls.find(hasMoney) || ls[0];
      if (!main.is_combo_primary || prims.length !== 1) {
        await pool.query("UPDATE leads SET is_combo_primary = CASE WHEN id = $1 THEN 1 ELSE 0 END WHERE combo_group_id = $2", [main.id, g]);
        fixed.push(`${main.name}: main date set to ${main.date}`);
      }
      for (const o of ls) {
        if (o.id === main.id || !hasMoney(o)) continue;
        const moved = await pool.query("UPDATE payments SET lead_id = $2 WHERE lead_id = $1", [o.id, main.id]);
        const fills = [];
        for (const col of ["quote_amount", "final_amount"]) {
          if (Number(o[col] || 0) > 0 && !(Number(main[col] || 0) > 0)) { await pool.query(`UPDATE leads SET ${col} = $1 WHERE id = $2`, [o[col], main.id]); main[col] = o[col]; fills.push(col); }
        }
        // Whatever was copied is cleared on the non-main date; a different price there (both set) is left for a person to settle.
        for (const col of fills) await pool.query(`UPDATE leads SET ${col} = NULL WHERE id = $1`, [o.id]);
        fixed.push(`${o.name} (${o.date}): ${moved.rowCount} payment(s)${fills.length ? " and the price" : ""} moved to the main date`);
      }
    }
    if (fixed.length) console.log("Combo repair: " + fixed.join(" | "));
    await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('combo_repair_v1', $1, $2) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(fixed), new Date().toISOString()]);
  }

  const thankTplFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'thank_you_v2_applied'")).rows[0];
  if (!thankTplFlag) {
    const current = (await pool.query("SELECT template FROM message_templates WHERE key = 'thank_you'")).rows[0];
    if (!current || current.template.startsWith("Hi {firstName}, thank you so much for having Together, Out Loud be part of your")) {
      await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('thank_you', $1, $2)
        ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2`, [THANK_YOU_DEFAULT_V2, new Date().toISOString()]);
    }
    await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('thank_you_v2_applied', '1', $1) ON CONFLICT (key) DO NOTHING`, [new Date().toISOString()]);
  }

  const confirmedTplFlag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'confirmed_template_v2_applied'")).rows[0];
  if (!confirmedTplFlag) {
    const newConfirmedDefault = "Hi {firstName}, wonderful news — your event with Together, Out Loud ({experience}) on {date}{cityClause} is now confirmed!{amountLine}\n\nWe are pleased to confirm our booking for: {clientName}\nLocation: {location}\nDate: {date}\nOccasion: {occasion}\nSet: {pieces} Pieces\nDuration: {duration}\nPerformance Fee: ₹{performanceFee}/-\nAdvance: ₹{advance}/-\nOutstanding: ₹{outstanding}\n\nAs discussed, we request your support in arranging {clientArrangements}.\nWe look forward to creating a soulful and memorable musical experience with you and your guests.\n\nWarm regards,\nTogether, Out Loud";
    await pool.query(`
      INSERT INTO message_templates (key, template, updated_at) VALUES ('confirmed', $1, $2)
      ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2
    `, [newConfirmedDefault, new Date().toISOString()]);
    await pool.query(
      `INSERT INTO message_templates (key, template, updated_at) VALUES ('confirmed_template_v2_applied', '1', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
    );
  }

  // One-time fix: confirmation messages hard-coded "arranging the travel, accommodation, meals…" even when the fee
  // already includes travel/stay/food. Swap that sentence in saved templates for the auto-filled {clientArrangements}.
  await pool.query(
    `UPDATE message_templates SET template = REPLACE(template, 'arranging the travel, accommodation, meals, local transfers, and venue technical requirements', 'arranging {clientArrangements}')
     WHERE key = 'confirmed' AND template LIKE '%arranging the travel, accommodation, meals, local transfers, and venue technical requirements%'`
  );

  // One-time migration: bring any existing single "advance" amount into the new
  // payments ledger as its first entry, so nothing is lost when moving from a
  // single advance field to a full multi-payment ledger.
  const leadsWithAdvance = (await pool.query(
    `SELECT id, advance, advance_date, created_at FROM leads WHERE advance IS NOT NULL AND advance > 0`
  )).rows;
  for (const l of leadsWithAdvance) {
    const already = (await pool.query("SELECT id FROM payments WHERE lead_id = $1 LIMIT 1", [l.id])).rows[0];
    if (!already) {
      await pool.query(`
        INSERT INTO payments (id, lead_id, amount, payment_date, created_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [uuid(), l.id, l.advance, l.advance_date || l.created_at.slice(0, 10), new Date().toISOString()]);
    }
  }

  // Migration: "Quoted" is no longer a distinct stage — a lead moves straight
  // to "Follow-up" once quoted. Move any existing Quoted leads forward so
  // nothing gets stuck on a stage that no longer exists in the UI.
  await pool.query(`UPDATE leads SET stage = 'Follow-up' WHERE stage = 'Quoted'`);

  // One-time seed: only runs if tables are empty, so restarting the server never wipes real data.
  const teamCount = (await pool.query("SELECT COUNT(*) AS c FROM team")).rows[0].c;
  if (Number(teamCount) === 0) {
    for (const m of TEAM) {
      await pool.query("INSERT INTO team (id, name, role) VALUES ($1, $2, $3)", [m.id, m.name, m.role]);
    }
  }

  const leadCount = (await pool.query("SELECT COUNT(*) AS c FROM leads")).rows[0].c;
  if (Number(leadCount) === 0) {
    const now = new Date().toISOString();
    const sample = [
      { id: uuid(), name: "Priya & Raj Sharma", phone: "+91 98765 43210", email: "priya.raj@example.com", event_type: "pheras", city: "Siliguri", date: "2026-09-14", budget: 150000, stage: "Confirmed", quote_amount: 145000, advance: 50000, assigned_to: "t2" },
      { id: uuid(), name: "Anand Bhajan Sangeet Committee", phone: "+91 90000 11223", email: "committee@anandsangeet.org", event_type: "club", city: "Guwahati", date: "2026-08-22", budget: 200000, stage: "Follow-up", quote_amount: 185000, advance: 0, assigned_to: "t1" },
      { id: uuid(), name: "Meera Foundation", phone: "+91 99887 65432", email: "events@meerafoundation.in", event_type: "jam", city: "Kolkata", date: "2026-10-05", budget: 90000, stage: "Follow-up", quote_amount: 85000, advance: 0, assigned_to: "t2" },
      { id: uuid(), name: "Kapoor Family (Naming Ceremony)", phone: "+91 91234 56789", email: "kapoorfamily@example.com", event_type: "pheras", city: "Siliguri", date: "2026-09-01", budget: 60000, stage: "New", quote_amount: null, advance: 0, assigned_to: null },
      { id: uuid(), name: "Sunrise Housing Society", phone: "+91 98111 22334", email: "secretary@sunrisehs.in", event_type: "jam", city: "Siliguri", date: "2026-07-30", budget: 70000, stage: "Completed", quote_amount: 68000, advance: 68000, assigned_to: "t3" },
      { id: uuid(), name: "Shanti Path Trust", phone: "+91 96543 21098", email: "trust@shantipath.org", event_type: "satsang", city: "Kolkata", date: "2026-08-10", budget: 55000, stage: "Follow-up", quote_amount: 55000, advance: 0, assigned_to: "t1" },
      { id: uuid(), name: "Choudhury Family", phone: "+91 95432 10987", email: "choudhury.family@example.com", event_type: "shraddhanjali", city: "Siliguri", date: "2026-09-20", budget: 50000, stage: "New", quote_amount: null, advance: 0, assigned_to: null },
    ];
    for (const l of sample) {
      await pool.query(`
        INSERT INTO leads (id, name, phone, email, event_type, city, date, budget, stage, quote_amount, advance, assigned_to, created_at, is_seed)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1)
      `, [l.id, l.name, l.phone, l.email, l.event_type, l.city, l.date, l.budget, l.stage, l.quote_amount, l.advance, l.assigned_to, now]);
    }

    const confirmedLead = sample.find((l) => l.stage === "Confirmed");
    const tasks = [
      { title: "Confirm venue booking", due: "2026-08-20", assignee: "t3", done: 1 },
      { title: "Finalise Musical Pheras playlist", due: "2026-09-05", assignee: "t1", done: 0 },
      { title: "Send final headcount to caterer", due: "2026-09-10", assignee: "t2", done: 0 },
    ];
    for (const t of tasks) {
      await pool.query(`
        INSERT INTO tasks (id, lead_id, title, due_date, assigned_to, done, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [uuid(), confirmedLead.id, t.title, t.due, t.assignee, t.done, now]);
    }
  }

  // One-time seed: create the first login (admin) account if none exist yet.
  // Username/password come from env vars so Ashwin can set his own; falls back
  // to a default that MUST be changed via the Team tab after first login.
  const userCount = (await pool.query("SELECT COUNT(*) AS c FROM users")).rows[0].c;
  if (Number(userCount) === 0) {
    const username = process.env.ADMIN_USERNAME || "ashwin";
    const password = process.env.ADMIN_PASSWORD || "changeme123";
    const passwordHash = bcrypt.hashSync(password, 10);
    const firstTeamMember = (await pool.query("SELECT id FROM team LIMIT 1")).rows[0];
    await pool.query(`
      INSERT INTO users (id, team_id, username, password_hash, access_level, created_at)
      VALUES ($1, $2, $3, $4, 'admin', $5)
    `, [uuid(), firstTeamMember ? firstTeamMember.id : null, username, passwordHash, new Date().toISOString()]);
    console.log(`Seeded initial admin login — username: "${username}". Set ADMIN_USERNAME/ADMIN_PASSWORD env vars to control this, or change the password after logging in.`);
  }

  // One-time cleanup: testimonials added via "Add to testimonials" before the
  // privacy change stored the client's actual name — swap any such entries
  // (matched by exact quote text against a feedback row) for the occasion/city
  // label instead. Idempotent, so it's a no-op once everything's already clean.
  try {
    const siteContentRow = (await pool.query("SELECT value FROM site_content WHERE key = 'testimonials'")).rows[0];
    if (siteContentRow && Array.isArray(siteContentRow.value) && siteContentRow.value.length) {
      const feedbackRows = (await pool.query(`
        SELECT feedback.message, leads.occasion, leads.occasion_other, leads.event_type, leads.city
        FROM feedback JOIN leads ON leads.id = feedback.lead_id
        WHERE feedback.added_to_testimonials = 1 AND feedback.message IS NOT NULL
      `)).rows;
      const packageNameFallback = (id) => (PACKAGES.find((p) => p.id === id) || {}).name || id;
      let changed = false;
      const updated = siteContentRow.value.map((t) => {
        const match = feedbackRows.find((f) => f.message === t.quote);
        if (!match) return t;
        const occasionLabel = match.occasion === "Other" ? (match.occasion_other || packageNameFallback(match.event_type)) : (match.occasion || packageNameFallback(match.event_type));
        const label = `${occasionLabel}${match.city ? `, ${match.city}` : ""}`;
        if (t.name === label) return t;
        changed = true;
        return { ...t, name: label };
      });
      if (changed) {
        await pool.query(
          "UPDATE site_content SET value = $1, updated_at = $2 WHERE key = 'testimonials'",
          [JSON.stringify(updated), new Date().toISOString()]
        );
        console.log("Cleaned up testimonials that were storing a client's name instead of the occasion label.");
      }
    }
  } catch (err) {
    console.error("Testimonial name cleanup failed:", err.message);
  }
  // ---- Social media team: a salaried member type, what they may see, and their pay plan ----
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS access JSONB");
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS own_room BOOLEAN NOT NULL DEFAULT false");
  // Bank details an artist enters in their own Settings (admins with payments access see them; never managers).
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS bank JSONB");
  // Our own bank accounts, cards and cash box — every payment can say which one it went through,
  // so each has a ledger (and a card's monthly bill can be settled from a bank account).
  await pool.query(`CREATE TABLE IF NOT EXISTS money_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      last4 TEXT,
      bill_day INTEGER,
      opening_balance INTEGER NOT NULL DEFAULT 0,
      opening_date TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TEXT NOT NULL
    )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS card_settlements (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES money_accounts(id) ON DELETE CASCADE,
      from_account_id TEXT REFERENCES money_accounts(id) ON DELETE SET NULL,
      amount INTEGER NOT NULL,
      paid_on TEXT NOT NULL,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL
    )`);
  await pool.query("ALTER TABLE expenses ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES money_accounts(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE team_payouts ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES money_accounts(id) ON DELETE SET NULL");
  await pool.query("ALTER TABLE payments ADD COLUMN IF NOT EXISTS account_id TEXT REFERENCES money_accounts(id) ON DELETE SET NULL");
  // What kind of cost (travel, stay, food…) — for the expense register and the quote reconciliation.
  await pool.query("ALTER TABLE expenses ADD COLUMN IF NOT EXISTS exp_type TEXT");
  // The price of a journey we book: this expense is that journey's fare (one each). See leg-fare.js.
  await pool.query("ALTER TABLE expenses ADD COLUMN IF NOT EXISTS travel_leg_id TEXT REFERENCES travel_legs(id) ON DELETE SET NULL");
  // Refunds on things we paid for (refunds.js). Tied to the expense, or to the split when the fare was shared.
  await pool.query(`CREATE TABLE IF NOT EXISTS expense_refunds (
      id TEXT PRIMARY KEY,
      expense_id TEXT REFERENCES expenses(id) ON DELETE CASCADE,
      shared_cost_id TEXT REFERENCES shared_travel_costs(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL CHECK (amount > 0),
      status TEXT NOT NULL,
      refund_date TEXT,
      payment_mode TEXT,
      account_id TEXT,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      CHECK ((expense_id IS NULL) <> (shared_cost_id IS NULL))
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_refunds_expense ON expense_refunds(expense_id)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_refunds_shared ON expense_refunds(shared_cost_id)");
  await pool.query("ALTER TABLE expenses ADD COLUMN IF NOT EXISTS refund_none BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE shared_travel_costs ADD COLUMN IF NOT EXISTS refund_none BOOLEAN NOT NULL DEFAULT false");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_travel_leg ON expenses(travel_leg_id) WHERE travel_leg_id IS NOT NULL");
  // How much of the final quote was set aside for what it includes (travel, stay, food, local transfers).
  await pool.query("ALTER TABLE leads ADD COLUMN IF NOT EXISTS travel_budget INTEGER");
  await pool.query("ALTER TABLE leads ADD COLUMN IF NOT EXISTS details_asked_at TEXT"); // last time the client was asked for the missing event details
  await pool.query("ALTER TABLE leads ADD COLUMN IF NOT EXISTS payment_chased_at TEXT"); // last time the client was reminded about the balance
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS profile_updated_at TEXT");
  // "What's new" notes: the highest note number each login / link page has already seen.
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS whats_new_seen INTEGER");
  await pool.query("ALTER TABLE team ADD COLUMN IF NOT EXISTS whats_new_seen INTEGER");
  await pool.query(`CREATE TABLE IF NOT EXISTS salary_plans (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL, model TEXT NOT NULL DEFAULT 'fixed', monthly INTEGER NOT NULL DEFAULT 0,
    per_event INTEGER NOT NULL DEFAULT 0, effective_from TEXT NOT NULL, note TEXT, created_by TEXT, created_at TEXT NOT NULL)`);
  await pool.query("CREATE INDEX IF NOT EXISTS salary_plans_team_idx ON salary_plans (team_id, effective_from)");
  // per_event = an event in their base city; per_event_out = outstation (NULL = same as local).
  await pool.query("ALTER TABLE salary_plans ADD COLUMN IF NOT EXISTS per_event_out INTEGER");
  // Social media content for an event: the shoot brief (written by the office) and the checklist the content person ticks.
  // shots / steps are JSON text: shots = ["Pheras close-ups", …], steps = { footage: { at, by, link }, edited: {…}, posted: {…}, client: {…} }.
  await pool.query(`CREATE TABLE IF NOT EXISTS event_content (
    lead_id TEXT PRIMARY KEY, brief TEXT, shots TEXT, refs TEXT, client_copy BOOLEAN NOT NULL DEFAULT false,
    steps TEXT, updated_at TEXT, updated_by TEXT)`);
  // Photographers / videographers on the day: [{ id, name, role, phone, link }] (link = the Drive folder they sent).
  await pool.query("ALTER TABLE event_content ADD COLUMN IF NOT EXISTS contacts TEXT");
  // Photo / video links received for the event (from the client's photographer, ours, or anyone): [{ id, url, from, note, at, by }].
  await pool.query("ALTER TABLE event_content ADD COLUMN IF NOT EXISTS media_links TEXT");
  // The office cleared this event from "Content to finish" (no content needed / done elsewhere): no more reminders or To do.
  await pool.query("ALTER TABLE event_content ADD COLUMN IF NOT EXISTS cleared_at TEXT");
  await pool.query("ALTER TABLE event_content ADD COLUMN IF NOT EXISTS cleared_by TEXT");

  // Social media hub: a shared bank of Google Drive links (added by the office or the social media team) and the
  // content ideas the social media person sends the office (a reference link, what they want shot, status, reply).
  await pool.query(`CREATE TABLE IF NOT EXISTS social_drive_links (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL, category TEXT, note TEXT, ref_url TEXT,
    added_team_id TEXT, added_by TEXT, created_at TEXT NOT NULL, updated_at TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS social_ideas (
    id TEXT PRIMARY KEY, team_id TEXT, title TEXT NOT NULL, ref_url TEXT, drive_url TEXT, what TEXT, who TEXT, by_date TEXT,
    status TEXT NOT NULL DEFAULT 'new', reply TEXT, replied_at TEXT, created_at TEXT NOT NULL, updated_at TEXT)`);

  // Discussions: a running log of regular discussions (date, topic, notes, people involved) with replies for updates.
  // people = JSON array of team ids; everyone involved sees it in My Profile (and the social app's Ideas & Drive).
  await pool.query(`CREATE TABLE IF NOT EXISTS team_talks (
    id TEXT PRIMARY KEY, talk_date TEXT NOT NULL, topic TEXT NOT NULL, notes TEXT, people TEXT NOT NULL DEFAULT '[]',
    created_team_id TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS team_talk_replies (
    id TEXT PRIMARY KEY, talk_id TEXT NOT NULL, author_team_id TEXT, author TEXT NOT NULL, from_admin BOOLEAN NOT NULL DEFAULT false, body TEXT NOT NULL, created_at TEXT NOT NULL)`);
  await pool.query("CREATE INDEX IF NOT EXISTS team_talk_replies_talk_idx ON team_talk_replies (talk_id, created_at)");

  // ---- Team chat: direct messages between the admin and each team member, and what the admin has read ----
  await pool.query(`CREATE TABLE IF NOT EXISTS team_messages (
    id TEXT PRIMARY KEY, team_id TEXT, user_id TEXT, from_admin BOOLEAN NOT NULL DEFAULT false,
    author_name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)`);
  await pool.query("CREATE INDEX IF NOT EXISTS team_messages_team_idx ON team_messages (team_id, created_at)");
  await pool.query("CREATE TABLE IF NOT EXISTS chat_reads (thread TEXT PRIMARY KEY, read_at TEXT NOT NULL)");
  // Direct chats between teammates (any two non-admin logins), what each reader has seen, and replies under a Note for Admin.
  await pool.query(`CREATE TABLE IF NOT EXISTS peer_messages (id TEXT PRIMARY KEY, from_user TEXT NOT NULL, to_user TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)`);
  await pool.query("CREATE INDEX IF NOT EXISTS peer_messages_pair_idx ON peer_messages (from_user, to_user, created_at)");
  await pool.query("CREATE TABLE IF NOT EXISTS chat_reads_user (reader TEXT NOT NULL, thread TEXT NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY (reader, thread))");
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_note_replies (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, from_admin BOOLEAN NOT NULL DEFAULT false, author_name TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)`);
  await pool.query("ALTER TABLE event_messages ADD COLUMN IF NOT EXISTS from_admin BOOLEAN NOT NULL DEFAULT false");
  if (!(await pool.query("SELECT 1 FROM message_templates WHERE key = 'team_chat_v1'")).rows.length) {
    await pool.query(`UPDATE event_messages SET from_admin = true WHERE author_name IN (
      SELECT u.username FROM users u WHERE u.access_level = 'admin' UNION SELECT t.name FROM users u JOIN team t ON t.id = u.team_id WHERE u.access_level = 'admin')`);
    // Messages sent before there was a chat lived only as notifications ('Name: "text"'): bring them into each person's chat.
    const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const team = (await pool.query("SELECT id, name FROM team")).rows;
    const users = (await pool.query("SELECT id, username, team_id FROM users WHERE access_level <> 'admin'")).rows;
    const notes = (await pool.query("SELECT id, message, created_at FROM admin_notifications WHERE audience = 'admin' ORDER BY created_at")).rows;
    let moved = 0;
    for (const x of notes) {
      const m = /^(.+?): &quot;([\s\S]*)&quot;$/.exec(x.message || "");
      if (!m) continue;
      const name = unesc(m[1]);
      const t = team.find((p) => p.name === name), u = users.find((p) => p.username === name || (t && p.team_id === t.id));
      if (!t && !u) continue;
      await pool.query("INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,$3,false,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
        ["gm_" + x.id, t ? t.id : (u.team_id || null), u ? u.id : null, name, unesc(m[2]), x.created_at]);
      moved++;
    }
    // "Unread" starts a month back, so old event chatter isn't all flagged as new.
    await pool.query("INSERT INTO chat_reads (thread, read_at) VALUES ('_baseline', $1) ON CONFLICT (thread) DO NOTHING", [new Date(Date.now() - 30 * 86400e3).toISOString()]);
    if (moved) console.log(`Team chat: ${moved} earlier message(s) moved into chats`);
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('team_chat_v1', $1, $2) ON CONFLICT (key) DO NOTHING", [String(moved), new Date().toISOString()]);
  }

  // One-time: notes artists left on their accept/decline links (until now only "left a note") go into their chats.
  if (!(await pool.query("SELECT 1 FROM message_templates WHERE key = 'assignment_notes_chat_v1'")).rows.length) {
    const r = await pool.query(`INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at)
      SELECT 'an_' || ea.id, ea.team_id, NULL, false, t.name,
        '📝 ' || CASE ea.status WHEN 'accepted' THEN 'Accepted · ' WHEN 'declined' THEN 'Declined · ' ELSE '' END
          || COALESCE(NULLIF(CONCAT_WS(', ', NULLIF(TRIM(l.venue), ''), NULLIF(TRIM(l.city), '')), ''), 'your event') || COALESCE(', ' || CASE WHEN l.date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN to_char(l.date::date, 'FMDD Mon') END, '') || E'\n' || TRIM(ea.note),
        COALESCE(ea.responded_at, ea.created_at, $1)
      FROM event_assignments ea JOIN team t ON t.id = ea.team_id JOIN leads l ON l.id = ea.lead_id
      WHERE ea.note IS NOT NULL AND TRIM(ea.note) <> ''
      ON CONFLICT (id) DO NOTHING`, [new Date().toISOString()]);
    if (r.rowCount) console.log(`Team chat: ${r.rowCount} accept/decline note(s) moved into chats`);
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('assignment_notes_chat_v1', $1, $2) ON CONFLICT (key) DO NOTHING", [String(r.rowCount), new Date().toISOString()]);
  }

  // One-time: a Combo (Bhajan Jamming & Musical Pheras) is two shows for the artists. Unpaid fees still at one show's
  // rate (the rate in force on the date, local or outstation) become two shows. Anything paid or already changed is left.
  if (!(await pool.query("SELECT 1 FROM message_templates WHERE key = 'combo_two_shows_v1'")).rows.length) {
    const rows = (await pool.query(`SELECT e.id, e.amount, e.team_id, l.date, l.city, l.name AS lead_name, t.name, t.base_city, t.local_fee, t.outstation_fee
      FROM expenses e JOIN leads l ON l.id = e.lead_id JOIN team t ON t.id = e.team_id
      WHERE l.event_type = 'jam_pheras_both' AND l.stage <> 'Cancelled' AND e.category = 'artist_fee' AND e.paid = 0
        AND COALESCE(e.paid_amount, 0) = 0 AND e.payout_id IS NULL`)).rows;
    const done = [];
    for (const r of rows) {
      const h = (await pool.query("SELECT local_fee, outstation_fee FROM team_fee_history WHERE team_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC, created_at DESC LIMIT 1", [r.team_id, r.date || "9999-12-31"])).rows[0] || r;
      const local = r.base_city && r.city && r.base_city.trim().toLowerCase() === r.city.trim().toLowerCase();
      const one = Number(local ? h.local_fee : h.outstation_fee);
      if (!(one > 0) || Number(r.amount) !== one) continue;
      await pool.query("UPDATE expenses SET amount = $1 WHERE id = $2", [one * 2, r.id]);
      done.push(`${r.name} ${r.date}: ${one} -> ${one * 2}`);
    }
    if (done.length) console.log("Combo fees set to two shows: " + done.join(" | "));
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('combo_two_shows_v1', $1, $2) ON CONFLICT (key) DO NOTHING", [JSON.stringify(done), new Date().toISOString()]);
  }

  // Second pass, after every migration has run: now a failure is a real problem worth logging.
  for (const ddl of INDEX_DDL) { try { await pool.query(ddl); } catch (e) { console.error("Index skipped:", ddl, e.message); } }
}

const ready = setup().catch((err) => {
  console.error("Database setup failed:", err);
  process.exit(1);
});

module.exports = { pool, ready };
