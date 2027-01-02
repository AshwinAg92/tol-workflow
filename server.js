try { require("dotenv").config(); } catch (e) { /* .env is optional */ }
// Railway's network can only route outbound to some mail providers (e.g.
// Gmail's SMTP) over IPv4 -- Node 17+'s default DNS ordering can still hand
// back an IPv6 address first, which then fails to connect with ENETUNREACH.
// This forces every dns.lookup() in the process (including nodemailer's,
// which doesn't expose its own IPv4-only option) to prefer IPv4.
require("dns").setDefaultResultOrder("ipv4first");
// A transient DB hiccup (a dropped connection, a momentary network blip to
// Postgres) throws inside some route's async handler. Most routes here
// aren't individually try/caught, so left alone that becomes an unhandled
// promise rejection -- and in this Node version, an unhandled rejection
// crashes the ENTIRE process, taking down every other request in flight
// and putting the whole app into a crash-restart loop over one bad query.
// Logging instead of crashing means a blip costs one failed request, not
// the whole site going down. (The one request that hit the error is left
// hanging without a response rather than getting a clean 500 -- a real but
// much smaller gap than a full outage, and worth tightening later by
// wrapping route handlers properly.)
process.on("unhandledRejection", (err) => {
  console.error("Unhandled promise rejection (server stays up):", err);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (server stays up):", err);
});
const express = require("express");
const compression = require("compression");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const Agreement = require("./public/agreement.js");
const FollowPlan = require("./public/followup-plan.js");
const { studyDates } = require("./hot-dates");
const QuotePage = require("./quote-page");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const nodemailer = require("nodemailer");
const webpush = require("web-push");
const XLSX = require("xlsx");
const { v4: uuid } = require("uuid");
const { pool, ready } = require("./db");
const { buildFullBackup } = require("./backup-core");
const { STAGES, PACKAGES, ADDONS, PRICING, TEAM, EXPERIENCES, OCCASIONS, GUEST_RANGES, HOW_HEARD } = require("./config");

// ---------- Auth ----------
// Simple signed-cookie sessions (no extra session-store dependency needed).
// SESSION_SECRET should be set in Railway's Variables tab in production —
// falls back to a fixed dev value so local runs still work.
// On the live server a missing secret is never replaced by the value anyone can read here: one is derived from the
// database's own private address instead.
const SESSION_SECRET = process.env.SESSION_SECRET
  || (Object.keys(process.env).some((k) => k.startsWith("RAILWAY_")) ? crypto.createHash("sha256").update("tol-session:" + process.env.DATABASE_URL).digest("hex") : "tol-dev-secret-change-me");
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}
function signValue(value) {
  const h = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("hex");
  return `${value}.${h}`;
}
function unsignValue(signed) {
  const idx = signed.lastIndexOf(".");
  if (idx === -1) return null;
  const value = signed.slice(0, idx);
  const h = signed.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("hex");
  if (h.length !== expected.length) return null;
  try {
    return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(expected)) ? value : null;
  } catch {
    return null;
  }
}
async function getSessionUser(req) {
  const token = parseCookies(req)["tol_session"];
  if (!token) return null;
  const value = unsignValue(token);
  if (!value) return null;
  try {
    const payload = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    const { rows } = await pool.query(
      "SELECT id, username, access_level, team_id, permissions, is_performer, nav_favorites FROM users WHERE id = $1",
      [payload.uid]
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}
function setSessionCookie(res, userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + SESSION_MAX_AGE_MS })).toString("base64url");
  const token = signValue(payload);
  res.setHeader("Set-Cookie", `tol_session=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}; SameSite=Lax${res.req && /https/.test(String(res.req.headers["x-forwarded-proto"] || "")) ? "; Secure" : ""}`);
}
function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", `tol_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}
// The only things an artist's login may call: their own screens. Everything else (leads, calendar, team, templates…)
// is the office's, whatever the route itself checks — so a new route is closed to artists unless it's added here.
const ARTIST_API = /^\/api\/(my\/|push\/|announcements$|messages\/general$|tasks\/[^/]+$|leads\/[^/]+\/travel-legs$)/;
async function requireAuth(req, res, next) {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.status(401).json({ error: "Not authenticated" });
    req.user = user;
    if (!["admin", "staff"].includes(user.access_level) && !ARTIST_API.test(req.path)) return res.status(403).json({ error: "Not available for this account" });
  } catch (err) { return next(err); }
  next();
}
function requireAdmin(req, res, next) {
  if (req.user.access_level !== "admin") return res.status(403).json({ error: "Admin access required" });
  next();
}

// Gate a section (e.g. "accounts") for staff logins with restricted permissions.
// Admin always passes. NULL permissions = full access (default for existing staff).
// Same permission check as requireSection, but as a plain boolean for cases where
// the request should still succeed — just with financial fields stripped out —
// rather than being blocked outright (e.g. a manager viewing team assignments for
// planning purposes shouldn't see fee amounts, but should still see who's playing).
function userHasSection(user, section) {
  if (user.access_level === "admin") return true;
  if (user.access_level !== "staff") return false;
  let perms = null;
  try { perms = user.permissions ? JSON.parse(user.permissions) : null; } catch { perms = null; }
  return !perms || perms.includes(section);
}

function requireSection(section) {
  return (req, res, next) => {
    if (req.user.access_level === "admin") return next();
    if (req.user.access_level === "staff") {
      let perms = null;
      try { perms = req.user.permissions ? JSON.parse(req.user.permissions) : null; } catch { perms = null; }
      if (perms && !perms.includes(section)) {
        return res.status(403).json({ error: `You don't have access to ${section}` });
      }
      return next();
    }
    return res.status(403).json({ error: "Not available for this account" });
  };
}

// Same shape as requireSection, but for operational abilities (not page visibility) —
// e.g. "assign_team" lets a staff member allot artists to a confirmed event without
// making them a full admin (which would also let them manage other people's logins).
function requireCapability(capability) {
  return (req, res, next) => {
    if (req.user.access_level === "admin") return next();
    if (req.user.access_level === "staff") {
      let perms = null;
      try { perms = req.user.permissions ? JSON.parse(req.user.permissions) : null; } catch { perms = null; }
      if (perms && !perms.includes(capability)) {
        return res.status(403).json({ error: "You don't have permission to do that" });
      }
      return next();
    }
    return res.status(403).json({ error: "Not available for this account" });
  };
}

// ---------- Commercial-data guards ----------
// A manager (staff without Leads/Accounts access) must never receive fees, rates,
// quotes, payments or pricing — not even in a response the screen doesn't show,
// since anyone can read raw API responses in their browser. Every route that can
// carry money strips it unless the user has the matching section.
const canSeeMoney = (user) => userHasSection(user, "accounts");
// Money on a lead row (what the client budgeted / was quoted / pays). Anyone without
// Accounts access (a manager, say) never receives these, whichever endpoint asks.
const LEAD_MONEY_FIELDS = ["travel_budget", "quote_amount", "final_amount", "budget", "advance", "advance_date", "received", "reimbursement_due", "refund_due", "refund_paid", "cancel_retained", "food_estimate"];
function stripLeadMoney(l, user) {
  if (!l || canSeeMoney(user)) return l;
  const o = { ...l };
  LEAD_MONEY_FIELDS.forEach((k) => delete o[k]);
  return o;
}
function requireMoneyAccess(req, res, next) {
  if (canSeeMoney(req.user)) return next();
  return res.status(403).json({ error: "Amounts and quotes are only available with Accounts access" });
}
function restrictedLeadView(l) {
  return {
    id: l.id, name: l.name, date: l.date, city: l.city, event_type: l.event_type, stage: l.stage,
    event_time: l.event_time, soundcheck_time: l.soundcheck_time, occasion: l.occasion, venue: l.venue,
    combo_group_id: l.combo_group_id, is_combo_primary: l.is_combo_primary, pcs: l.pcs, duration: l.duration,
    sound_manager_name: l.sound_manager_name, sound_manager_phone: l.sound_manager_phone,
    coordinator_name: l.coordinator_name, coordinator_phone: l.coordinator_phone, contacts: l.contacts, drums: l.drums,
  };
}
// Events a team member is allotted to (not declined). null = no roster link, i.e. no scoping possible.
async function assignedLeadIdSet(user) {
  if (!user.team_id) return null;
  const rows = (await pool.query("SELECT lead_id FROM event_assignments WHERE team_id = $1 AND status <> 'declined'", [user.team_id])).rows;
  return new Set(rows.map((r) => r.lead_id));
}
// A manager who is also on the team roster only manages events allotted to them (not declined)
// — no pipeline, no other events. Managers not on the roster keep the company-wide ops view.
const isScopedManager = (user) => user.access_level === "staff" && userHasSection(user, "assign_team") && !!user.team_id;
async function leadInManagerScope(user, leadId) {
  if (!isScopedManager(user)) return true;
  const ids = await assignedLeadIdSet(user);
  return !!ids && ids.has(leadId);
}
async function assignmentInManagerScope(user, assignmentId) {
  if (!isScopedManager(user)) return true;
  const a = (await pool.query("SELECT lead_id FROM event_assignments WHERE id = $1", [assignmentId])).rows[0];
  return !a || (await leadInManagerScope(user, a.lead_id));
}
const LEG_TYPES_OK = ["going", "return", "going_onward", "return_onward", "onward"];
const cleanLegType = (v) => (LEG_TYPES_OK.includes(v) ? v : null);
const scopeDeny = (res) => res.status(403).json({ error: "You can only manage events allotted to you" });
// Travel notes are the admin's private remarks — nobody else gets them.
// Managers (assign_team) additionally see the manager_notes they and other managers write.
const cleanTime = (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || "")) ? String(v) : null);
const fmt12 = (hm) => { if (!hm) return ""; const [h, m] = String(hm).split(":").map(Number); return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`; };
// The event an onward journey leaves from. Only meaningful for an onward leg, and never the event itself.
// ---- Tickets belong to people. A journey becomes Booked when everyone on it has a ticket, and goes back if that stops
// being true (unless someone set the status by hand).
const { peopleInName } = require("./tickets");
const MY_STATUS = "CASE WHEN COALESCE(tl.status, 'not_booked') = 'not_booked' AND tm.booked = 1 THEN 'booked' ELSE tl.status END";
async function refreshLegBooking(legId) {
  // On a return journey a "going" or "return" ticket covers one way only: booked once both ways are covered.
  const tk = (dir) => `EXISTS (SELECT 1 FROM ticket_people p JOIN documents d ON d.id = p.doc_id JOIN travel_legs l ON l.id = d.travel_leg_id
    WHERE d.travel_leg_id = m.leg_id AND p.team_id = m.team_id AND ${dir})`;
  await pool.query(`UPDATE travel_leg_members m SET booked = CASE WHEN ${tk("(COALESCE(d.ticket_dir, '') NOT IN ('going', 'return') OR NULLIF(l.arrival_at::text, '') IS NULL)")}
    OR (${tk("d.ticket_dir = 'going'")} AND ${tk("d.ticket_dir = 'return'")}) THEN 1 ELSE 0 END WHERE m.leg_id = $1`, [legId]);
  const n = (await pool.query("SELECT COUNT(*)::int AS n, COALESCE(SUM(booked), 0)::int AS b FROM travel_leg_members WHERE leg_id = $1", [legId])).rows[0];
  const now = new Date().toISOString();
  if (n.n > 0 && n.b === n.n) await pool.query("UPDATE travel_legs SET status = 'booked', booked_auto = 1, updated_at = $1 WHERE id = $2 AND COALESCE(status, 'not_booked') = 'not_booked'", [now, legId]);
  else await pool.query("UPDATE travel_legs SET status = 'not_booked', booked_auto = 0, updated_at = $1 WHERE id = $2 AND status = 'booked' AND booked_auto = 1 AND cancelled_at IS NULL", [now, legId]);
}
// A new ticket: the only traveller, a hotel booking (everyone), or whoever the file is named after. Otherwise it asks.
async function assignNewTicket(docId, legId, fileName) {
  const on = (await pool.query("SELECT t.id, t.name, l.mode FROM travel_leg_members m JOIN team t ON t.id = m.team_id JOIN travel_legs l ON l.id = m.leg_id WHERE m.leg_id = $1", [legId])).rows;
  const who = on.length === 1 || (on[0] && on[0].mode === "stay") ? on.map((m) => m.id) : peopleInName(fileName, on);
  for (const t of who) await pool.query("INSERT INTO ticket_people (doc_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [docId, t]);
  // With nobody on the journey yet, a ticket still means it is booked.
  if (!on.length) await pool.query("UPDATE travel_legs SET status = 'booked', updated_at = $1 WHERE id = $2 AND status = 'not_booked'", [new Date().toISOString(), legId]);
  else await refreshLegBooking(legId);
}
async function cleanToLead(v, selfLeadId, legType, needType) {
  if (legType !== needType || !v || v === selfLeadId) return null;
  const r = (await pool.query("SELECT id FROM leads WHERE id = $1", [String(v)])).rows[0];
  return r ? r.id : null;
}
// Artists and freelancers are only ever told WHERE an event is — never the client's name.
const placeOf = (row) => [row && row.venue, row && row.city].map((x) => String(x || "").trim()).filter(Boolean).join(", ") || "your event";
// People who follow every event (social media team with "All our upcoming events" on) hear when the schedule changes:
// a new confirmed event, a change of date / time / place, or a cancellation. Place only — never the client's name.
// Anyone on the event's line-up is skipped (they already get their own notices).
async function notifyScheduleWatchers(before, after) {
  if (!before || !after) return;
  const wasOn = before.stage === "Confirmed", isOn = after.stage === "Confirmed";
  let msg = null;
  const what = `the ${packageName(after.event_type)} in ${placeOf(after)}`;
  if (!wasOn && isOn) msg = `📅 New event confirmed: ${what} on ${after.date}. Open it in All events to plan its content.`;
  else if (wasOn && after.stage === "Cancelled") msg = `❌ Event cancelled: ${what} on ${before.date}.`;
  else if (wasOn && isOn) {
    const ch = [];
    if (String(before.date || "") !== String(after.date || "")) ch.push(`date moved from ${before.date} to ${after.date}`);
    if (String(before.event_time || "") !== String(after.event_time || "")) ch.push(after.event_time ? `event time now ${fmt12(after.event_time) || after.event_time}` : "event time removed");
    if (String(before.soundcheck_time || "") !== String(after.soundcheck_time || "")) ch.push(after.soundcheck_time ? `soundcheck now ${fmt12(after.soundcheck_time) || after.soundcheck_time}` : "soundcheck time removed");
    if (placeOf(before) !== placeOf(after)) ch.push(`place now ${placeOf(after)}`);
    if (ch.length) msg = `✏️ Event updated: ${what} on ${after.date} — ${ch.join("; ")}.`;
  }
  if (!msg) return;
  const onEvent = new Set((await pool.query("SELECT team_id FROM event_assignments WHERE lead_id = $1 AND status <> 'declined'", [after.id])).rows.map((r) => r.team_id));
  const watchers = (await pool.query("SELECT id, kind, access FROM team WHERE kind = 'social'")).rows.filter((m) => accessOf(m).allEvents && !onEvent.has(m.id));
  const now = new Date().toISOString();
  for (const m of watchers) await addTeamNotification(m.id, msg, now);
}
const artistEventPhrase = async (leadId) => {
  const r = (await pool.query("SELECT venue, city FROM leads WHERE id = $1", [leadId])).rows[0];
  return `the event in ${placeOf(r)}`;
};
const cleanBookedBy = (x) => (x === "client" || x === "tol" || x === "other" || x === "artist" ? x : null);
const cleanCancelPolicy = (x) => (x === "free" || x === "charge" || x === "none" ? x : null);
const cleanCancelUntil = (x) => (/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(String(x || "")) ? String(x) : null);
const cleanDrums = (x) => (x === "venue_kit" || x === "v_drums" || x === "none" ? x : null);
// Cancellation terms of a ticket we booked (saved with a new journey; edits go through PATCH).
// An artist who declines isn't owed a fee. An unpaid one is removed (anything already paid stays, as a record).
async function dropDeclinedFee(leadId, teamId, why = "the artist declined") {
  const r = await pool.query(`DELETE FROM expenses e WHERE e.lead_id = $1 AND e.team_id = $2 AND e.category = 'artist_fee' AND e.paid = 0 AND COALESCE(e.paid_amount, 0) = 0
    AND e.payout_id IS NULL AND NOT EXISTS (SELECT 1 FROM team_payout_items i WHERE i.expense_id = e.id) RETURNING e.amount`, [leadId, teamId]).catch(() => ({ rows: [] }));
  if (r.rows.length) logActivity({ user: null }, `Unpaid fee of ₹${Number(r.rows[0].amount).toLocaleString("en-IN")} removed: ${why}`, leadId);
}
// Unpaid fees for people no longer in an event lineup (taken off, or declined) are removed automatically.
async function sweepLeftoverFees(leadId = null) {
  const r = await pool.query(`DELETE FROM expenses e WHERE e.category = 'artist_fee' AND e.paid = 0 AND COALESCE(e.paid_amount, 0) = 0
    AND e.payout_id IS NULL AND NOT EXISTS (SELECT 1 FROM team_payout_items i WHERE i.expense_id = e.id)
    AND NOT EXISTS (SELECT 1 FROM event_assignments ea WHERE ea.lead_id = e.lead_id AND ea.team_id = e.team_id AND ea.status <> 'declined')
    AND ($1::text IS NULL OR e.lead_id = $1) RETURNING e.lead_id, e.head, e.amount`, [leadId]).catch((err) => { console.error("Fee sweep failed:", err.message); return { rows: [] }; });
  for (const x of r.rows) logActivity({ user: null }, `Unpaid fee removed automatically (not in the lineup): ${x.head} ₹${Number(x.amount).toLocaleString("en-IN")}`, x.lead_id);
  return r.rows.length;
}
// Stay plan details on a night stay.
async function saveStay(id, body) {
  if (body.rooms === undefined && body.meals === undefined && body.stayNote === undefined) return;
  const rooms = body.rooms === "" || body.rooms == null ? null : Math.max(1, Math.min(50, Math.round(Number(body.rooms)) || 1));
  const meals = Array.isArray(body.meals) ? body.meals.filter((m) => ["breakfast", "lunch", "dinner"].includes(m)).join(",") || null : null;
  await pool.query("UPDATE travel_legs SET rooms = $1, meals = $2, stay_note = $3 WHERE id = $4", [rooms, meals, cleanText(body.stayNote, 300), id]);
}
// The return train/flight of a round-trip entry (one with a Return date).
async function saveReturnTicket(id, body) {
  if (body.returnTicket === undefined) return;
  const r = body.returnTicket || {};
  const t = { service: cleanText(r.service), cls: cleanText(r.cls, 60), dep: cleanTime(r.dep) || null, arr: cleanTime(r.arr) || null };
  await pool.query("UPDATE travel_legs SET return_ticket = $1 WHERE id = $2", [t.service || t.cls || t.dep || t.arr ? JSON.stringify(t) : null, id]);
}
// The ticket price on a journey we book is that event's expense (one entry, shown in both places). Admins only.
const legFare = require("./leg-fare");
const refunds = require("./refunds");
async function saveFareFor(req, legId, before) {
  if (req.body.fare === undefined || req.user.access_level !== "admin") return null;
  try {
    const leg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [legId])).rows[0];
    const r = await legFare.saveLegFare(pool, legId, req.body.fare, { before, leadIds: leg && leg.lead_id ? await comboLeadIds(leg.lead_id) : [], accountOk: validPayAccount, unbill: unbillExpense, bill: billExpenseToClient });
    if (r && r.did) logActivity(req, `Ticket price ${r.did === "linked" ? "tied to a journey" : r.did}: ${r.head} ₹${Number(r.amount).toLocaleString("en-IN")}`, leg.lead_id || null);
    if (r && r.billed) logActivity(req, `Ticket ${r.billed === "on" ? "added to" : "taken off"} the client's balance: ${r.head} ₹${Number(r.amount).toLocaleString("en-IN")}`, leg.lead_id || null);
    return r && r.error ? r.error : null;
  } catch (err) { console.error("Ticket price not saved:", err.message); return "The journey is saved, but its ticket price didn't save. Open the journey and enter it again."; }
}
async function saveLegCancel(id, body) {
  if (body.cancelPolicy === undefined && body.cancelUntil === undefined && body.cancelNote === undefined) return;
  const pol = cleanCancelPolicy(body.cancelPolicy);
  await pool.query("UPDATE travel_legs SET cancel_policy = $1, cancel_until = $2, cancel_note = $3 WHERE id = $4",
    [pol, pol && pol !== "none" ? cleanCancelUntil(body.cancelUntil) : null, cleanText(body.cancelNote, 200), id]);
}
const cleanFood = (v) => (v === "included" || v === "not_included" ? v : null);
const cleanText = (v, n = 200) => (v == null || String(v).trim() === "" ? null : String(v).trim().slice(0, n));
function legForUser(leg, user) {
  if (user.access_level === "admin") return leg;
  const { notes, manager_notes, ...rest } = leg;
  return userHasSection(user, "assign_team") ? { ...rest, manager_notes } : rest;
}
function requireAnySection(sections) {
  return (req, res, next) => {
    if (sections.some((sec) => userHasSection(req.user, sec))) return next();
    return res.status(403).json({ error: "You don't have access to that" });
  };
}

// Documents are stored in Postgres (as bytea), not on local disk — Railway's
// container filesystem is wiped on every redeploy, which was silently losing
// every uploaded file each time we shipped new code. The database is the one
// thing on this project that reliably survives redeploys, so files live there
// via memoryStorage (req.file.buffer) instead of multer.diskStorage.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
});

// Best-effort daily activity log — shown on the Dashboard as a register of what happened today.
// Never throws: a logging failure should never break the request that triggered it.
async function actorName(user) {
  if (!user) return "System";
  if (user.team_id) {
    try {
      const { rows } = await pool.query("SELECT name FROM team WHERE id = $1", [user.team_id]);
      if (rows[0]) return rows[0].name;
    } catch {}
  }
  return user.username || "Someone";
}
async function logActivity(req, message, leadId) {
  try {
    const actor = await actorName(req.user);
    await pool.query(
      "INSERT INTO activity_log (id, message, actor, created_at, lead_id) VALUES ($1, $2, $3, $4, $5)",
      [uuid(), message, actor, new Date().toISOString(), leadId || null]
    );
  } catch (err) {
    console.error("logActivity failed:", err.message);
  }
}

// Adds/updates a B2B directory entry for a phone number — matched on phone
// so re-marking the same person never creates a duplicate. Used both when a
// lead comes in via the public form's Event Manager path, and when a lead is
// retroactively marked B2B from Edit lead (name/city/phone come from the
// lead itself in that case, since there's no separate manager-only form).
async function upsertB2bContact({ name, phone, company, city, instagram }) {
  if (!phone) return;
  try {
    const { rows } = await pool.query("SELECT id FROM b2b_contacts WHERE phone = $1 OR ($2 <> '' AND right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $2) ORDER BY (phone = $1) DESC LIMIT 1", [phone, phoneKey(phone)]);
    if (rows[0]) {
      await pool.query(
        `UPDATE b2b_contacts SET name = $1, company = COALESCE($2, company), city = COALESCE($3, city), instagram = COALESCE($4, instagram) WHERE id = $5`,
        [name, company || null, city || null, instagram || null, rows[0].id]
      );
    } else {
      await pool.query(
        `INSERT INTO b2b_contacts (id, name, company, phone, city, instagram, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [uuid(), name, company || null, phone, city || null, instagram || null, new Date().toISOString()]
      );
    }
  } catch (err) {
    console.error("B2B contact upsert failed:", err.message);
  }
}

const app = express();
// A route that fails answers straight away with an error instead of leaving the screen waiting for the 20-second timeout.
["get", "post", "put", "patch", "delete"].forEach((m) => {
  const real = app[m].bind(app);
  app[m] = (path, ...hs) => (hs.length ? real(path, ...hs.flat().map((h) => (typeof h === "function" && h.length < 4
    ? function (req, res, next) { try { const r = h(req, res, next); if (r && typeof r.catch === "function") r.catch(next); } catch (err) { next(err); } } : h))) : real(path));
});
app.use((req, res, next) => { res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("X-Frame-Options", "SAMEORIGIN"); res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin"); next(); });
// What strangers type (enquiry form, client and artist links, registration, feedback) is shown inside the CRM, so
// characters that could turn into page code are swapped for look-alikes before anything is saved.
const PUBLIC_WRITE = /^\/(api\/(leads\/?$|public\/)|event\/|trip\/|join)/i;
const harmless = (v, d = 0) => (typeof v === "string" ? v.replace(/</g, "‹").replace(/>/g, "›").replace(/"/g, "”") : d > 6 ? v
  : Array.isArray(v) ? v.map((x) => harmless(x, d + 1)) : v && typeof v === "object" && !Buffer.isBuffer(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, harmless(x, d + 1)])) : v);
app.use(compression()); // gzip: app.js 780KB -> ~170KB, API JSON ~5x smaller
app.use(cors());
const _jsonSmall = express.json();
// The confirmation-PDF upload carries a few hundred KB of base64, so it gets its own larger parser on the route itself.
app.use((req, res, next) => (/\/confirmation-pdf$/.test(req.path) ? next() : _jsonSmall(req, res, next)));
app.use((req, res, next) => { if (req.body) require("./whole-rupees").wholeRupees(req.body); next(); });
app.use((req, res, next) => { if (req.method !== "GET" && PUBLIC_WRITE.test(req.path) && req.body) req.body = harmless(req.body); next(); });
// The big lists (all leads, all quotes) are asked for on almost every screen. The app sends the fingerprint of the copy
// it already has; when nothing changed the answer is one short line instead of half a megabyte.
app.use(["/api/leads", "/api/quotes"], (req, res, next) => {
  if (req.method !== "GET" || req.path !== "/" || req.get("x-have") === undefined) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode !== 200) return json(body);
    const text = JSON.stringify(body);
    const tag = crypto.createHash("sha1").update(text).digest("base64url");
    res.setHeader("x-tag", tag);
    if (req.get("x-have") === tag) { res.setHeader("x-same", "1"); return json({ __same: true }); }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.send(text);
  };
  next();
});
// A dropped DB connection mid-query throws inside a route handler that has
// no individual try/catch. The global unhandledRejection listener above
// stops that from crashing the whole process, but it can't send a response
// either -- so without this, that one request just hangs until the browser
// or Railway's edge gives up (we saw this as 125-second "Still loading..."
// hangs in production). This makes any request that doesn't finish in 20s
// fail fast with a clear error instead of hanging indefinitely.
app.use((req, res, next) => {
  res.setTimeout(20000, () => {
    if (!res.headersSent) {
      console.error(`Request timed out after 20s: ${req.method} ${req.path}`);
      res.status(503).json({ error: "Request timed out — please try again." });
    }
  });
  next();
});
app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  next();
});
// app.js and index.html change on every deploy but have no cache-busting
// filename (no hash in the URL), so browsers were caching stale copies for
// days — this forces a fresh fetch every time, ending that recurring issue.
app.use(["/app.js", "/phone.js", "/save-feedback.js", "/agreement.js", "/followup-plan.js", "/trips.js", "/trips.css", "/feel.css", "/social-hub.js", "/index.html", "/home.html", "/styles.css"], (req, res, next) => {
  // "no-cache" = always ask the server, but reply 304 (no body) when unchanged — still never stale, far less to download.
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  next();
});
// Served explicitly (ahead of express.static) with Range support turned off.
// WhatsApp's own in-app link-preview crawler was fetching this file with a
// Range header and getting back 206 Partial Content from express.static's
// default handling — some WhatsApp builds then refuse to open the link at
// all ("This link couldn't be opened"). A plain, always-200 response avoids
// that class of failure entirely.
// Personalised link preview for artists: the card carries their first name + the
// event (never client name, venue or fees), rendered server-side as a PNG.
let _resvg = null;
function renderArtistCardPng(first, experience, dateLong, city) {
  if (!_resvg) _resvg = require("@resvg/resvg-js").Resvg;
  const esc = (v) => String(v || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const logo = fs.readFileSync(path.join(__dirname, "public", "logo.png")).toString("base64");
  const fs1 = first.length > 14 ? 58 : 76;
  const exp = String(experience || "");
  const es = exp.length > 24 ? 40 : 50;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FEF6ED"/><stop offset="1" stop-color="#F6E0C2"/></linearGradient>
<radialGradient id="gl" cx="1100" cy="80" r="380" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F0A438" stop-opacity="0.38"/><stop offset="1" stop-color="#F0A438" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="url(#bg)"/><rect width="1200" height="630" fill="url(#gl)"/>
<rect x="24" y="24" width="1152" height="582" fill="none" stroke="#C1602B" stroke-width="3"/>
<rect x="36" y="36" width="1128" height="558" fill="none" stroke="#C1602B" stroke-opacity="0.35" stroke-width="1.5"/>
<image href="data:image/png;base64,${logo}" x="${600 - 45}" y="48" width="90" height="92"/>
<text x="600" y="176" text-anchor="middle" font-family="Poppins" font-weight="700" font-size="20" letter-spacing="6" fill="#2B2420">TOGETHER, OUT LOUD</text>
<text x="600" y="218" text-anchor="middle" font-family="Poppins" font-weight="700" font-size="18" letter-spacing="4" fill="#C1602B">YOUR PERFORMANCE</text>
<text x="600" y="310" text-anchor="middle" font-family="Lora" font-weight="700" font-size="${fs1}" fill="#2B2420">Hi ${esc(first)}!</text>
<line x1="480" y1="350" x2="582" y2="350" stroke="#F0A438" stroke-width="3"/><line x1="618" y1="350" x2="720" y2="350" stroke="#F0A438" stroke-width="3"/><circle cx="600" cy="350" r="6" fill="#F0A438"/>
<text x="600" y="422" text-anchor="middle" font-family="Lora" font-weight="700" font-size="${es}" fill="#C1602B">${esc(exp)}</text>
<text x="600" y="478" text-anchor="middle" font-family="Poppins" font-weight="500" font-size="32" fill="#2B2420">${esc([dateLong, city].filter(Boolean).join("  \u00b7  "))}</text>
<text x="600" y="556" text-anchor="middle" font-family="Lora" font-style="italic" font-size="28" fill="#8A6A54">Tap to confirm or decline \u2014 Team TOL</text>
</svg>`;
  const fontDir = path.join(__dirname, "fonts");
  const r = new _resvg(svg, { font: { fontFiles: ["Poppins-Bold.ttf", "Poppins-Medium.ttf", "Lora-Variable.ttf", "Lora-Italic-Variable.ttf"].map((f) => path.join(fontDir, f)), loadSystemFonts: false, defaultFontFamily: "Poppins" } });
  return r.render().asPng();
}
function renderTripCardPng(o) {
  if (!_resvg) _resvg = require("@resvg/resvg-js").Resvg;
  const esc = (v) => String(v || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const logo = fs.readFileSync(path.join(__dirname, "public", "logo.png")).toString("base64");
  const name = String(o.client || "");
  const ns = name.length > 26 ? 44 : name.length > 18 ? 54 : 64;
  const sub = [o.experience, o.dateLong, o.city].filter(Boolean).join("  \u00b7  ");
  const routes = (o.routes || []).slice(0, 3);
  const rowY = routes.length === 1 ? [455] : routes.length === 2 ? [440, 490] : [425, 470, 515];
  const routeSvg = routes.map((r, i) => { const y = rowY[i]; const [from, to] = String(r.route).split(" \u2192 "); return `<text x="360" y="${y}" text-anchor="end" font-family="Poppins" font-weight="500" font-size="24" fill="#8A6A54">${esc(r.date)}</text><text x="570" y="${y}" text-anchor="end" font-family="Poppins" font-weight="700" font-size="30" fill="#2B2420">${esc(from)}</text><path d="M585 ${y - 10} H625 M613 ${y - 21} L626 ${y - 10} L613 ${y + 1}" fill="none" stroke="#C1602B" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><text x="642" y="${y}" text-anchor="start" font-family="Poppins" font-weight="700" font-size="30" fill="#2B2420">${esc(to)}</text>`; }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FEF6ED"/><stop offset="1" stop-color="#F6E0C2"/></linearGradient>
<radialGradient id="gl" cx="1100" cy="80" r="380" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#F0A438" stop-opacity="0.38"/><stop offset="1" stop-color="#F0A438" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="url(#bg)"/><rect width="1200" height="630" fill="url(#gl)"/>
<rect x="24" y="24" width="1152" height="582" fill="none" stroke="#C1602B" stroke-width="3"/>
<rect x="36" y="36" width="1128" height="558" fill="none" stroke="#C1602B" stroke-opacity="0.35" stroke-width="1.5"/>
<image href="data:image/png;base64,${logo}" x="555" y="48" width="90" height="92"/>
<text x="600" y="172" text-anchor="middle" font-family="Poppins" font-weight="700" font-size="20" letter-spacing="6" fill="#2B2420">TOGETHER, OUT LOUD</text>
<text x="600" y="212" text-anchor="middle" font-family="Poppins" font-weight="700" font-size="18" letter-spacing="4" fill="#C1602B">TRAVEL DETAILS &amp; IDS</text>
<text x="600" y="296" text-anchor="middle" font-family="Lora" font-weight="700" font-size="${ns}" fill="#2B2420">${esc(name)}</text>
<text x="600" y="346" text-anchor="middle" font-family="Poppins" font-weight="500" font-size="26" fill="#C1602B">${esc(sub)}</text>
<line x1="480" y1="378" x2="582" y2="378" stroke="#F0A438" stroke-width="3"/><line x1="618" y1="378" x2="720" y2="378" stroke="#F0A438" stroke-width="3"/><circle cx="600" cy="378" r="6" fill="#F0A438"/>
${routeSvg}
<text x="600" y="570" text-anchor="middle" font-family="Lora" font-style="italic" font-size="26" fill="#8A6A54">${esc(o.count ? `Team of ${o.count} travelling \u2014 IDs & details inside` : "Travel details inside")}</text>
</svg>`;
  const fontDir = path.join(__dirname, "fonts");
  const r = new _resvg(svg, { font: { fontFiles: ["Poppins-Bold.ttf", "Poppins-Medium.ttf", "Lora-Variable.ttf", "Lora-Italic-Variable.ttf"].map((f) => path.join(fontDir, f)), loadSystemFonts: false, defaultFontFamily: "Poppins" } });
  return r.render().asPng();
}
async function tripCardInfo(token) {
  const sh = await loadTravelShare(token);
  if (!sh) return null;
  const lead = (await pool.query("SELECT name, date, city, event_type FROM leads WHERE id = $1", [sh.lead_id])).rows[0];
  if (!lead) return null;
  const ids = JSON.parse(sh.team_ids || "[]");
  const teamIds = ids.filter((x) => !String(x).startsWith("g:"));
  const legs = (await pool.query(`SELECT travel_legs.from_city, travel_legs.to_city, travel_legs.departure_at FROM travel_legs
    WHERE lead_id = $1 AND EXISTS (SELECT 1 FROM travel_leg_members m WHERE m.leg_id = travel_legs.id AND m.team_id = ANY($2))
    ORDER BY departure_at ASC NULLS LAST, created_at ASC`, [sh.lead_id, teamIds])).rows;
  const short = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || ""); return m ? `${Number(m[3])} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][Number(m[2]) - 1]}` : ""; };
  const routes = legs.filter((l) => l.from_city && l.to_city).map((l) => ({ route: `${String(l.from_city).trim()} \u2192 ${String(l.to_city).trim()}`, date: short(l.departure_at) }));
  const dateLong = lead.date ? new Date(lead.date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "";
  return { client: lead.name, experience: packageName(lead.event_type), dateLong, city: String(lead.city || "").trim(), count: ids.length, routes };
}
// WhatsApp's crawler often will not follow a redirect for an image, so on any problem serve the default
// share image directly with a 200, and keep rendered cards in a small in-memory cache.
function sendDefaultOgImage(res) {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.sendFile(path.join(__dirname, "public", "og-image.png"));
}
const _cardCache = new Map();
function cachedCard(key, render) {
  const hit = _cardCache.get(key);
  if (hit) return hit;
  const png = Buffer.from(render());
  _cardCache.set(key, png);
  if (_cardCache.size > 200) _cardCache.delete(_cardCache.keys().next().value);
  return png;
}
app.get("/trip-card/:token.png", async (req, res) => {
  try {
    const info = await tripCardInfo(req.params.token);
    if (!info) return sendDefaultOgImage(res);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=600");
    res.send(cachedCard("trip:" + JSON.stringify(info), () => renderTripCardPng(info)));
  } catch (err) { console.error("trip-card error:", err.message); sendDefaultOgImage(res); }
});
async function artistCardInfo(token) {
  const row = (await pool.query(`SELECT team.name AS team_name, leads.event_type, leads.city, leads.date
    FROM event_assignments JOIN team ON team.id = event_assignments.team_id JOIN leads ON leads.id = event_assignments.lead_id
    WHERE event_assignments.confirm_token = $1`, [token])).rows[0];
  if (!row) return null;
  const first = String(row.team_name || "").trim().split(/\s+/)[0] || "there";
  const dateLong = row.date ? new Date(row.date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "";
  return { first, experience: packageName(row.event_type), dateLong, city: row.city || "" };
}
app.get("/confirm-card/:token.png", async (req, res) => {
  try {
    const info = await artistCardInfo(req.params.token);
    if (!info) return sendDefaultOgImage(res);
    const png = cachedCard("confirm:" + JSON.stringify(info), () => renderArtistCardPng(info.first, info.experience, info.dateLong, info.city));
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(png);
  } catch (err) {
    console.error("confirm-card error:", err.message);
    sendDefaultOgImage(res);
  }
});
app.get("/confirm.html", async (req, res) => {
  const file = path.join(__dirname, "public", "confirm.html");
  const token = String(req.query.token || "");
  let info = null;
  if (token) { try { info = await artistCardInfo(token); } catch { info = null; } }
  if (!info) return res.sendFile(file, { acceptRanges: false });
  const host = `https://${req.headers["x-forwarded-host"] || req.get("host")}`;
  const escA = (v) => String(v || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const title = `Hi ${info.first} \u2014 confirm your performance`;
  const desc = `${info.experience}${info.dateLong ? " on " + info.dateLong : ""}${info.city ? " in " + info.city : ""} \u2014 Together, Out Loud`;
  const img = `${host}/confirm-card/${encodeURIComponent(token)}.png`;
  let html = fs.readFileSync(file, "utf8");
  html = html
    .replace(/(<meta property="og:title" content=")[^"]*/, `$1${escA(title)}`)
    .replace(/(<meta name="twitter:title" content=")[^"]*/, `$1${escA(title)}`)
    .replace(/(<meta property="og:description" content=")[^"]*/, `$1${escA(desc)}`)
    .replace(/(<meta property="og:image" content=")[^"]*/, `$1${img}`)
    .replace(/(<meta name="twitter:image" content=")[^"]*/, `$1${img}`)
    .replace(/(<meta property="og:image:height" content="630" \/>)/, `$1\n  <meta property="og:image:type" content="image/png" />\n  <meta property="og:image:secure_url" content="${img}" />\n  <meta property="og:image:alt" content="${escA(title)}" />`);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(html);
});
// ---------- Booking-confirmation PDF (link goes in the confirmation message) ----------
// The PDF itself is built in the browser (same letterhead as quotes/ledgers) and stored here so the client gets a plain link.
// One per event: re-sending refreshes the same link, so an old link never goes stale or breaks.
app.post("/api/leads/:id/confirmation-pdf", requireAuth, requireSection("accounts"), express.json({ limit: "6mb" }), async (req, res) => {
  const lead = (await pool.query("SELECT id FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const b64 = String((req.body && req.body.pdfBase64) || "").replace(/^data:application\/pdf;[^,]*,/, "");
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 500 || buf.slice(0, 5).toString() !== "%PDF-") return res.status(400).json({ error: "That isn't a valid PDF." });
  if (buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: "PDF is too large." });
  const now = new Date().toISOString();
  const row = (await pool.query(`INSERT INTO booking_pdfs (token, lead_id, pdf, created_at, updated_at) VALUES ($1,$2,$3,$4,$4)
    ON CONFLICT (lead_id) DO UPDATE SET pdf = EXCLUDED.pdf, updated_at = EXCLUDED.updated_at RETURNING token`, [uuid().replace(/-/g, ""), lead.id, buf, now])).rows[0];
  res.json({ token: row.token, url: `/booking/${row.token}.pdf` });
});
app.get("/booking/:token.pdf", async (req, res) => {
  const row = (await pool.query("SELECT bp.pdf, l.name FROM booking_pdfs bp JOIN leads l ON l.id = bp.lead_id WHERE bp.token = $1", [req.params.token])).rows[0];
  if (!row) return res.status(404).send("This booking confirmation link isn't valid any more.");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="Booking-Confirmation-${String(row.name || "").replace(/[^a-z0-9]+/gi, "-").slice(0, 40) || "TOL"}.pdf"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.send(row.pdf);
});
// 1-minute tour of the team app, linked from the login WhatsApp message. Unlisted (not on the site, not indexed).
app.get("/team-app-tour", (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const host = SITE;
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Your team app — a quick tour · Together, Out Loud</title>
<meta property="og:title" content="Your TOL team app — a 1-minute tour"><meta property="og:description" content="How to sign in, change your password, and use Events, Money, Messages and My Profile."><meta property="og:image" content="${host}/tour/poster.jpg"><meta property="og:type" content="video.other"><meta property="og:video" content="${host}/tour/team-app-tour.mp4"><meta property="og:video:type" content="video/mp4">
<style>body{margin:0;background:#FBF6EC;font-family:Georgia,serif;color:#2B2420;display:flex;flex-direction:column;align-items:center;padding:18px 12px;gap:12px}h1{font-size:22px;margin:4px 0 0;text-align:center}p{margin:0;color:#8A6A54;font-style:italic;text-align:center}video{width:100%;max-width:420px;max-height:80vh;border-radius:14px;box-shadow:0 8px 30px rgba(60,40,20,.18);background:#000}a{color:#C1602B;font-family:Helvetica,Arial,sans-serif;font-weight:700;text-decoration:none}</style></head>
<body><h1>Your team app — a quick tour</h1><p>About a minute · no sound needed</p><video src="/tour/team-app-tour.mp4" poster="/tour/poster.jpg" controls playsinline preload="metadata"></video><a href="/login">Open the app →</a></body></html>`);
});
app.use(express.static(path.join(__dirname, "public"), { index: false }));
// Document files are served from Postgres now — see /api/documents/:id/file below.

// The CRM now lives at /login instead of the domain root, to leave the root
// free for a future marketing site. "/" shows a simple placeholder until that
// site exists — update this if/when the marketing site is built.
app.get("/login", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "home.html"));
});
app.get("/reviews", (req, res) => res.redirect("/#testimonialsSection")); // short link used in follow-up messages
app.get("/musical-pheras", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "musical-pheras.html"));
});
app.get("/bhajan-jamming", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "bhajan-jamming.html"));
});

const packageName = (id) => PACKAGES.find((p) => p.id === id)?.name || id;

// ---------- Auth routes ----------
// Password guessing: 10 wrong tries for a username from one place (40 from that place for any username) means a 15-minute wait.
const loginFails = new Map();
const loginKeyHot = (k, max) => { const f = loginFails.get(k); return !!f && Date.now() - f.at < 15 * 60e3 && f.n >= max; };
const loginFailed = (k) => { const f = loginFails.get(k); loginFails.set(k, f && Date.now() - f.at < 15 * 60e3 ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() }); if (loginFails.size > 5000) loginFails.clear(); };
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: "Username and password are required" });
  const ip = clientIp(req), kUser = `u:${ip}:${String(username).toLowerCase()}`, kIp = `i:${ip}`;
  if (loginKeyHot(kUser, 10) || loginKeyHot(kIp, 40)) return res.status(429).json({ error: "Too many wrong tries. Please wait 15 minutes and try again." });
  const { rows } = await pool.query("SELECT * FROM users WHERE username = $1", [username]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(String(password), user.password_hash))) {
    loginFailed(kUser); loginFailed(kIp);
    return res.status(401).json({ error: "Incorrect username or password" });
  }
  loginFails.delete(kUser);
  setSessionCookie(res, user.id);
  res.json({ id: user.id, username: user.username, accessLevel: user.access_level });
});

// Which release is running, so an open CRM can offer to reload after an upgrade.
const APP_VERSION = process.env.RAILWAY_GIT_COMMIT_SHA || `boot-${Date.now()}`;
app.get("/api/version", (req, res) => res.json({ version: APP_VERSION }));
// ---------- Private money feed for the separate TOL Money app (read-only) ----------
// Off unless MONEY_FEED_TOKEN is set. Cash basis: money counts on the day it was actually received
// or paid. Book-only entries (a client buying our ticket and having it adjusted from the fee) are
// left out on both sides, and so is anything paid to a founder, since that money stays with us.
app.get("/api/feed/money", async (req, res) => {
  const token = process.env.MONEY_FEED_TOKEN;
  if (!token) return res.status(404).json({ error: "Not found" });
  const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = crypto.createHash("sha256").update(given).digest(), b = crypto.createHash("sha256").update(token).digest();
  if (!given || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Bad token" });
  try {
    const founders = (await pool.query("SELECT DISTINCT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id);
    const inflows = (await pool.query(`
      SELECT p.id, p.payment_date AS date, p.amount, p.type, p.payment_mode AS mode,
             l.id AS event_id, l.name AS event_name, l.date AS event_date, l.city
      FROM payments p LEFT JOIN leads l ON l.id = p.lead_id
      WHERE p.status = 'received' AND COALESCE(p.payment_mode, '') NOT IN ('Travel fare adjustment', 'Adjusted against fee')
      ORDER BY p.payment_date`)).rows;
    const outRows = (await pool.query(`
      SELECT e.id, e.team_id, e.withheld_by, COALESCE(e.payment_date, LEFT(e.created_at, 10)) AS date, e.amount, e.category, e.head, e.paid, e.paid_amount,
             l.id AS event_id, l.name AS event_name, l.date AS event_date, l.city
      FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id
      LEFT JOIN shared_travel_costs s ON s.id = e.shared_cost_id
      WHERE e.approved = 1 AND (e.team_id IS NULL OR NOT (e.team_id = ANY($1::text[]))) AND COALESCE(e.payment_mode, '') <> 'Adjusted against fee'
        AND (e.shared_cost_id IS NULL OR COALESCE(s.paid_by, 'us') = 'us')
      ORDER BY 2`, [founders])).rows;
    const shape = (r) => ({ ...r, amount: Number(r.amount) || 0 });

    // Money still to come from booked events: same maths as Accounts — fee (final, else quote)
    // minus fee payments received plus reimbursements still due — less costs not yet paid.
    // A combo is one booking: its money sits on the primary event, its costs on every date.
    const booked = (await pool.query(`SELECT id, name, date, city, stage, final_amount, quote_amount, combo_group_id, is_combo_primary, balance_due_date
      FROM leads WHERE stage IN ('Confirmed', 'Completed')`)).rows;
    const ids = booked.map((l) => l.id);
    const sumBy = async (sql) => Object.fromEntries((await pool.query(sql, [ids])).rows.map((r) => [r.lead_id, Number(r.total)]));
    const feePaid = await sumBy(`SELECT lead_id, SUM(amount) AS total FROM payments WHERE lead_id = ANY($1::text[]) AND status = 'received' AND type = 'payment' GROUP BY lead_id`);
    const reimbDue = await sumBy(`SELECT lead_id, SUM(amount) AS total FROM payments WHERE lead_id = ANY($1::text[]) AND status = 'due' AND type = 'client_reimbursement' GROUP BY lead_id`);
    // Team payments made in parts: each part is cash out on its own day.
    const parts = (await pool.query(`SELECT i.expense_id, i.amount, p.paid_on FROM team_payout_items i JOIN team_payouts p ON p.id = i.payout_id`)).rows;
    const partsBy = {};
    parts.forEach((x) => (partsBy[x.expense_id] ||= []).push(x));
    const outflowRows = [], owedRows = [];
    // Paid beyond what was owed: cash out on its day, and that much less still to pay that artist (earliest event first).
    const advRows = (await pool.query(`SELECT p.id, p.team_id, p.extra, p.paid_on, t.name FROM team_payouts p JOIN team t ON t.id = p.team_id WHERE p.extra > 0 AND NOT (p.team_id = ANY($1::text[]))`, [founders])).rows;
    const advLeft = {};
    advRows.forEach((p) => {
      advLeft[p.team_id] = (advLeft[p.team_id] || 0) + Number(p.extra);
      outflowRows.push({ id: `adv:${p.id}`, date: p.paid_on, amount: Number(p.extra), category: "artist_fee", head: `Advance — ${p.name}`, event_id: null, event_name: null, event_date: null, city: null });
    });
    outRows.sort((a, b) => String(a.event_date || "").localeCompare(String(b.event_date || "")));
    for (const r of outRows) {
      const amt = Number(r.amount) || 0;
      const paidAmt = Number(r.paid) === 1 ? amt : Math.min(amt, Number(r.paid_amount) || 0);
      const ps = partsBy[r.id] || [];
      let fromParts = 0;
      ps.forEach((x, i) => { fromParts += Number(x.amount); outflowRows.push({ ...r, id: ps.length === 1 && Number(x.amount) === amt ? r.id : `${r.id}:${i}`, date: x.paid_on, amount: Number(x.amount) }); });
      if (paidAmt - fromParts > 0) outflowRows.push({ ...r, amount: paidAmt - fromParts });
      if (r.withheld_by) continue; // held back for a check-in: not owed
      const fromAdv = r.team_id && ["artist_fee", "reimbursement", "salary"].includes(r.category) ? Math.min(amt - paidAmt, advLeft[r.team_id] || 0) : 0;
      if (fromAdv > 0) advLeft[r.team_id] -= fromAdv;
      if (amt - paidAmt - fromAdv > 0) owedRows.push({ ...r, id: paidAmt > 0 ? `${r.id}:left` : r.id, amount: amt - paidAmt - fromAdv });
    }
    // Refunds that came in on things we'd paid for: cash back on its own day, so less money out.
    (await pool.query(`SELECT r.id, r.refund_date AS date, r.amount, r.payment_mode AS mode, COALESCE(e.head, s.description) AS head, l.id AS event_id, l.name AS event_name, l.date AS event_date, l.city
      FROM expense_refunds r LEFT JOIN expenses e ON e.id = r.expense_id LEFT JOIN shared_travel_costs s ON s.id = r.shared_cost_id LEFT JOIN leads l ON l.id = e.lead_id WHERE r.status = 'received'`)).rows
      .forEach((r) => outflowRows.push({ ...r, id: `refund:${r.id}`, head: `Refund — ${r.head}`, category: "expense", amount: -Number(r.amount) }));
    const costsDue = {};
    owedRows.filter((r) => r.event_id).forEach((r) => { costsDue[r.event_id] = (costsDue[r.event_id] || 0) + (Number(r.amount) || 0); });
    // Team members on the line-up with no fee entered yet — the real cost will be higher.
    const missing = {};
    (await pool.query(`SELECT ea.lead_id, COUNT(*) AS n FROM event_assignments ea
      WHERE ea.lead_id = ANY($1::text[]) AND ea.status <> 'declined' AND NOT (ea.team_id = ANY($2::text[]))
        AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.lead_id = ea.lead_id AND e.team_id = ea.team_id AND e.category = 'artist_fee')
      GROUP BY ea.lead_id`, [ids, founders])).rows.forEach((r) => { missing[r.lead_id] = Number(r.n); });
    const groups = new Map();
    booked.forEach((l) => { const k = l.combo_group_id || l.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(l); });
    const receivables = [];
    for (const g of groups.values()) {
      const primary = g.find((l) => l.is_combo_primary) || g[0];
      const fee = Number(primary.final_amount || primary.quote_amount || 0);
      const paid = g.reduce((a, l) => a + (feePaid[l.id] || 0), 0);
      const reimb = g.reduce((a, l) => a + (reimbDue[l.id] || 0), 0);
      const balance = Math.max(0, fee - paid + reimb);
      const costs = g.reduce((a, l) => a + (costsDue[l.id] || 0), 0);
      const lastDate = g.map((l) => l.date).filter(Boolean).sort().pop() || null;
      const missingFees = g.reduce((a, l) => a + (missing[l.id] || 0), 0);
      if (!balance && !costs && !(missingFees && primary.stage === "Confirmed")) continue;
      receivables.push({
        event_id: primary.id, name: primary.name, city: primary.city ? String(primary.city).trim() : null, stage: primary.stage,
        date: lastDate, dates: g.map((l) => l.date).filter(Boolean).sort(), due_date: primary.balance_due_date || null,
        fee, received: paid, reimbursement_due: reimb, balance, costs_due: costs, missing_fees: missingFees,
      });
    }
    receivables.sort((a, b) => String(a.due_date || a.date).localeCompare(String(b.due_date || b.date)));

    res.json({
      generatedAt: new Date().toISOString(),
      inflows: inflows.map(shape),
      outflows: outflowRows.map(({ paid, paid_amount, team_id, withheld_by, ...r }) => shape(r)).sort((a, b) => String(a.date).localeCompare(String(b.date))),
      owed: owedRows.map(({ paid, paid_amount, team_id, withheld_by, ...r }) => shape(r)),
      receivables,
    });
  } catch (err) {
    console.error("Money feed failed:", err.message);
    res.status(500).json({ error: "Feed failed" });
  }
});


app.post("/api/auth/logout", (req, res) => {
  clearSessionCookie(res);
  res.status(204).end();
});

app.get("/api/auth/me", async (req, res) => {
  const user = await getSessionUser(req);
  if (!user) return res.status(401).json({ error: "Not authenticated" });
  let name = user.username;
  if (user.team_id) {
    const member = (await pool.query("SELECT name FROM team WHERE id = $1", [user.team_id])).rows[0];
    if (member) name = member.name;
  }
  let permissions = null;
  try { permissions = user.permissions ? JSON.parse(user.permissions) : null; } catch { permissions = null; }
  let navFavorites = [];
  try { navFavorites = user.nav_favorites ? JSON.parse(user.nav_favorites) : []; } catch { navFavorites = []; }
  res.json({ id: user.id, username: user.username, accessLevel: user.access_level, name, permissions, isPerformer: !!user.is_performer, teamId: user.team_id || null, navFavorites });
});

// A user's own choice of which sidebar sections to pin to the top —
// personal preference, no admin gating needed beyond being logged in.
app.put("/api/my/nav-favorites", requireAuth, async (req, res) => {
  const { favorites } = req.body;
  if (!Array.isArray(favorites) || !favorites.every((f) => typeof f === "string")) {
    return res.status(400).json({ error: "favorites must be an array of strings" });
  }
  await pool.query("UPDATE users SET nav_favorites = $1 WHERE id = $2", [JSON.stringify(favorites), req.user.id]);
  res.json({ favorites });
});

// ---------- User accounts (admin only) — add teammates with their own login ----------
app.get("/api/users", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT users.id, users.username, users.access_level, users.team_id, users.permissions, users.is_performer, team.name AS team_name, team.role AS team_role
    FROM users LEFT JOIN team ON team.id = users.team_id
    ORDER BY users.created_at ASC
  `);
  res.json(rows.map((u) => ({ ...u, permissions: u.permissions ? JSON.parse(u.permissions) : null })));
});

app.post("/api/users", requireAuth, requireCapability("manage_team"), async (req, res) => {
  const { name, roleTitle, phone, specialty, baseCity, username, password, accessLevel, existingTeamId, permissions, isPerformer } = req.body;
  const localFee = canSeeMoney(req.user) ? req.body.localFee : undefined;
  const outstationFee = canSeeMoney(req.user) ? req.body.outstationFee : undefined;
  if (!username || !password) return res.status(400).json({ error: "Username and password are required" });
  if (!existingTeamId && !name) return res.status(400).json({ error: "Name is required for a new team member" });
  if (!["admin", "staff", "performer"].includes(accessLevel)) return res.status(400).json({ error: "accessLevel must be 'admin', 'staff', or 'performer'" });

  // Guardrails for a manager (staff with manage_team) — never a true admin:
  // can't create admin accounts, and can't hand out access broader than their own.
  if (req.user.access_level === "staff") {
    if (accessLevel === "admin") return res.status(403).json({ error: "Managers can't create admin accounts — ask an admin." });
    if (Array.isArray(permissions)) {
      let ownPerms = null;
      try { ownPerms = req.user.permissions ? JSON.parse(req.user.permissions) : null; } catch { ownPerms = null; }
      if (Array.isArray(ownPerms)) {
        const overreach = permissions.filter((p) => !ownPerms.includes(p));
        if (overreach.length > 0) return res.status(403).json({ error: `You can't grant access you don't have yourself: ${overreach.join(", ")}` });
      }
    }
  }

  const existingUser = (await pool.query("SELECT id FROM users WHERE username = $1", [username])).rows[0];
  if (existingUser) return res.status(400).json({ error: "That username is already taken" });

  let teamId = existingTeamId;
  if (teamId) {
    const member = (await pool.query("SELECT id FROM team WHERE id = $1", [teamId])).rows[0];
    if (!member) return res.status(400).json({ error: "That team member no longer exists" });
    const alreadyHasLogin = (await pool.query("SELECT id FROM users WHERE team_id = $1", [teamId])).rows[0];
    if (alreadyHasLogin) return res.status(400).json({ error: "That team member already has a login" });
  } else {
    teamId = uuid();
    await pool.query("INSERT INTO team (id, name, role, phone, specialty, base_city, local_fee, outstation_fee) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [teamId, name, roleTitle || null, phone || null, specialty || null, baseCity || null, localFee || null, outstationFee || null]);
  }
  const userId = uuid();
  const passwordHash = bcrypt.hashSync(password, 10);
  await pool.query(`
    INSERT INTO users (id, team_id, username, password_hash, access_level, created_at, permissions, is_performer)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [userId, teamId, username, passwordHash, accessLevel, new Date().toISOString(), Array.isArray(permissions) ? JSON.stringify(permissions) : null, isPerformer ? 1 : 0]);

  res.status(201).json({ id: userId, username, accessLevel, teamId, name, isPerformer: !!isPerformer });
});

app.delete("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: "You can't remove your own login while logged in as it" });
  await pool.query("DELETE FROM users WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// Update an existing login — username, access level, and/or password (leave password blank to keep it unchanged).
app.patch("/api/users/:id", requireAuth, requireCapability("manage_team"), async (req, res) => {
  const user = (await pool.query("SELECT * FROM users WHERE id = $1", [req.params.id])).rows[0];
  if (!user) return res.status(404).json({ error: "Login not found" });
  const { username, password, accessLevel, permissions, isPerformer } = req.body;

  if (req.user.access_level === "staff") {
    if (user.access_level === "admin") return res.status(403).json({ error: "Managers can't edit an admin's login." });
    if (accessLevel === "admin") return res.status(403).json({ error: "Managers can't promote anyone to admin." });
    if (Array.isArray(permissions)) {
      let ownPerms = null;
      try { ownPerms = req.user.permissions ? JSON.parse(req.user.permissions) : null; } catch { ownPerms = null; }
      if (Array.isArray(ownPerms)) {
        const overreach = permissions.filter((p) => !ownPerms.includes(p));
        if (overreach.length > 0) return res.status(403).json({ error: `You can't grant access you don't have yourself: ${overreach.join(", ")}` });
      }
    }
  }

  if (username && username !== user.username) {
    const existing = (await pool.query("SELECT id FROM users WHERE username = $1 AND id != $2", [username, user.id])).rows[0];
    if (existing) return res.status(400).json({ error: "That username is already taken" });
  }
  if (accessLevel && !["admin", "staff", "performer"].includes(accessLevel)) {
    return res.status(400).json({ error: "accessLevel must be 'admin', 'staff', or 'performer'" });
  }

  await pool.query(`
    UPDATE users SET
      username = $1,
      access_level = $2,
      password_hash = $3,
      permissions = $4,
      is_performer = $5
    WHERE id = $6
  `, [
    username || user.username,
    accessLevel || user.access_level,
    password ? bcrypt.hashSync(password, 10) : user.password_hash,
    permissions !== undefined ? (Array.isArray(permissions) ? JSON.stringify(permissions) : null) : user.permissions,
    isPerformer !== undefined ? (isPerformer ? 1 : 0) : user.is_performer,
    user.id,
  ]);
  res.json({ id: user.id, username: username || user.username, accessLevel: accessLevel || user.access_level, isPerformer: !!(isPerformer !== undefined ? isPerformer : user.is_performer) });
});

// Add a person to the single people list WITHOUT a login (core band member or freelancer).
app.post("/api/team", requireAuth, requireCapability("manage_team"), async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || "").trim();
  if (!name) return res.status(400).json({ error: "Name is required" });
  const kind = TEAM_KINDS.includes(b.kind) ? b.kind : "freelance";
  const instruments = String(b.instruments || "").split(",").map((x) => x.trim()).filter(Boolean).join(", ");
  const money = canSeeMoney(req.user);
  const id = uuid();
  await pool.query(`INSERT INTO team (id, name, role, phone, email, specialty, base_city, local_fee, outstation_fee, kind, instruments, notes)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, name, (b.role || "").trim() || instruments || "Musician", (b.phone || "").trim() || null, (b.email || "").trim() || null, instruments || null,
     (b.baseCity || "").trim() || null, money ? (b.localFee || null) : null, money ? (b.outstationFee || null) : null, kind, instruments || null,
     req.user.access_level === "admin" ? ((b.notes || "").trim() || null) : null]);
  logActivity(req, `Added ${name} to Team (${kind === "core" ? "core artist" : kind === "social" ? "employee" : kind === "support" ? "support team" : "artist"})`, null);
  res.status(201).json({ id });
});

// ---------- Artist fee history: revisions with an "applicable from" date ----------
// Today in India (the business runs on IST; a UTC date is still yesterday before 5:30 AM).
function todayIST() { return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); }
const cleanFee = (v) => { if (v === null || v === undefined || v === "") return null; const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 ? n : undefined; };
// A member who has rates but no history yet gets their current rates recorded as the "original" rate.
async function ensureFeeBaseline(teamId) {
  const have = (await pool.query("SELECT 1 FROM team_fee_history WHERE team_id = $1 LIMIT 1", [teamId])).rows[0];
  if (have) return;
  const m = (await pool.query("SELECT local_fee, outstation_fee FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m || (m.local_fee == null && m.outstation_fee == null)) return;
  await pool.query("INSERT INTO team_fee_history (id, team_id, local_fee, outstation_fee, effective_from, note, created_by, created_at) VALUES ($1,$2,$3,$4,'1970-01-01','Original rate',NULL,$5)",
    [uuid(), teamId, m.local_fee, m.outstation_fee, new Date().toISOString()]);
}
// The rate in force today is what the Team tab and quick-picks show.
async function syncCurrentFee(teamId) {
  await ensureFeeBaseline(teamId);
  const row = (await pool.query("SELECT local_fee, outstation_fee FROM team_fee_history WHERE team_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC, created_at DESC LIMIT 1", [teamId, todayIST()])).rows[0];
  if (row) await pool.query("UPDATE team SET local_fee = $1, outstation_fee = $2 WHERE id = $3", [row.local_fee, row.outstation_fee, teamId]);
}
// Two set-based statements for the whole team (was 3+ queries per person, run on every Team load).
async function syncAllFees() {
  try {
    await pool.query(`INSERT INTO team_fee_history (id, team_id, local_fee, outstation_fee, effective_from, note, created_by, created_at)
      SELECT 'base_' || t.id, t.id, t.local_fee, t.outstation_fee, '1970-01-01', 'Original rate', NULL, $1
      FROM team t WHERE (t.local_fee IS NOT NULL OR t.outstation_fee IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM team_fee_history h WHERE h.team_id = t.id)
      ON CONFLICT DO NOTHING`, [new Date().toISOString()]);
    await pool.query(`UPDATE team t SET local_fee = h.local_fee, outstation_fee = h.outstation_fee
      FROM (SELECT DISTINCT ON (team_id) team_id, local_fee, outstation_fee FROM team_fee_history
            WHERE effective_from <= $1 ORDER BY team_id, effective_from DESC, created_at DESC) h
      WHERE h.team_id = t.id AND (t.local_fee IS DISTINCT FROM h.local_fee OR t.outstation_fee IS DISTINCT FROM h.outstation_fee)`, [todayIST()]);
  } catch (err) { console.error("Fee sync failed (not fatal):", err.message); }
}
// Move already-assigned artists' UNPAID fees for events dated on/after `fromDate` to the rate in force on each event's date.
// Paid fees are never touched. Local vs outstation follows the same rule as the assign screen (event city = artist's base city).
async function applyRateToAssignedEvents(teamId, fromDate) {
  const m = (await pool.query("SELECT name, base_city FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m) return { updated: [], skippedPaid: [] };
  const hist = (await pool.query("SELECT local_fee, outstation_fee, effective_from FROM team_fee_history WHERE team_id = $1 ORDER BY effective_from DESC, created_at DESC", [teamId])).rows;
  const rateOn = (d) => hist.find((h) => h.effective_from <= d);
  const rows = (await pool.query(`
    SELECT expenses.id AS exp_id, expenses.amount, expenses.paid, leads.name AS lead_name, leads.date, leads.city, leads.event_type
    FROM expenses
    JOIN leads ON leads.id = expenses.lead_id
    JOIN event_assignments ea ON ea.lead_id = expenses.lead_id AND ea.team_id = expenses.team_id
    WHERE expenses.team_id = $1 AND expenses.head LIKE 'Artist fee — %' AND leads.date >= $2 AND ea.status <> 'declined'
    ORDER BY leads.date`, [teamId, fromDate])).rows;
  const updated = [], skippedPaid = [];
  for (const r of rows) {
    const rate = rateOn(r.date);
    if (!rate) continue;
    const isLocal = m.base_city && r.city && String(m.base_city).trim().toLowerCase() === String(r.city).trim().toLowerCase();
    const one = isLocal ? rate.local_fee : rate.outstation_fee;
    const newFee = one ? Number(one) * showsFor(r.event_type) : one;
    if (!newFee || Number(newFee) === Number(r.amount)) continue;
    if (r.paid) { skippedPaid.push({ event: r.lead_name, date: r.date, fee: Number(r.amount) }); continue; }
    await pool.query("UPDATE expenses SET amount = $1 WHERE id = $2", [Number(newFee), r.exp_id]);
    updated.push({ event: r.lead_name, date: r.date, from: Number(r.amount), to: Number(newFee) });
  }
  return { updated, skippedPaid };
}
app.get("/api/team/:id/fee-history", requireAuth, requireSection("accounts"), async (req, res) => {
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Team member not found" });
  await syncCurrentFee(m.id);
  const rows = (await pool.query("SELECT id, local_fee, outstation_fee, effective_from, note, created_by, created_at FROM team_fee_history WHERE team_id = $1 ORDER BY effective_from DESC, created_at DESC", [m.id])).rows;
  const t = (await pool.query("SELECT local_fee, outstation_fee FROM team WHERE id = $1", [m.id])).rows[0];
  res.json({ name: m.name, today: todayIST(), current: { local_fee: t.local_fee, outstation_fee: t.outstation_fee }, history: rows });
});
app.post("/api/team/:id/fee-revisions", requireAuth, requireSection("accounts"), async (req, res) => {
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Team member not found" });
  const effectiveFrom = String(req.body.effectiveFrom || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) || isNaN(new Date(effectiveFrom + "T00:00:00Z"))) return res.status(400).json({ error: "Pick the date this rate applies from." });
  const localFee = cleanFee(req.body.localFee), outstationFee = cleanFee(req.body.outstationFee);
  if (localFee === undefined || outstationFee === undefined) return res.status(400).json({ error: "Fees must be whole numbers (₹)." });
  if (localFee === null && outstationFee === null) return res.status(400).json({ error: "Enter at least one fee." });
  await ensureFeeBaseline(m.id);
  const note = String(req.body.note || "").trim().slice(0, 300) || null;
  const id = uuid();
  await pool.query("INSERT INTO team_fee_history (id, team_id, local_fee, outstation_fee, effective_from, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [id, m.id, localFee, outstationFee, effectiveFrom, note, await actorName(req.user), new Date().toISOString()]);
  await syncCurrentFee(m.id);
  const applied = await applyRateToAssignedEvents(m.id, effectiveFrom);
  logActivity(req, `Revised ${m.name}'s fee from ${effectiveFrom}: local ${localFee ?? "—"}, outstation ${outstationFee ?? "—"}${note ? ` (${note})` : ""}${applied.updated.length ? ` — updated ${applied.updated.length} assigned event${applied.updated.length > 1 ? "s" : ""}` : ""}`, null);
  res.status(201).json({ id, ...applied });
});
app.delete("/api/team/:id/fee-revisions/:revId", requireAuth, requireSection("accounts"), async (req, res) => {
  const count = Number((await pool.query("SELECT COUNT(*) AS n FROM team_fee_history WHERE team_id = $1", [req.params.id])).rows[0].n);
  if (count <= 1) return res.status(400).json({ error: "That's the only rate on record, so it can't be removed." });
  const r = (await pool.query("DELETE FROM team_fee_history WHERE id = $1 AND team_id = $2 RETURNING effective_from", [req.params.revId, req.params.id])).rows[0];
  if (!r) return res.status(404).json({ error: "Revision not found" });
  await syncCurrentFee(req.params.id);
  const applied = await applyRateToAssignedEvents(req.params.id, r.effective_from);
  logActivity(req, `Removed a fee revision (from ${r.effective_from}) for a team member${applied.updated.length ? ` — ${applied.updated.length} assigned event${applied.updated.length > 1 ? "s" : ""} reverted to the earlier rate` : ""}`, null);
  res.json(applied);
});

// Update a team member's own details (name, role/title, phone, email).
app.patch("/api/team/:id", requireAuth, requireCapability("manage_team"), async (req, res) => {
  const member = (await pool.query("SELECT * FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!member) return res.status(404).json({ error: "Team member not found" });
  if (req.user.access_level === "staff") {
    const linkedUser = (await pool.query("SELECT access_level FROM users WHERE team_id = $1", [req.params.id])).rows[0];
    if (linkedUser && linkedUser.access_level === "admin") {
      return res.status(403).json({ error: "Managers can't edit an admin's details." });
    }
  }
  const { name, role, phone, email, specialty, baseCity } = req.body;
  if (req.body.kind !== undefined && TEAM_KINDS.includes(req.body.kind)) await pool.query("UPDATE team SET kind = $1 WHERE id = $2", [req.body.kind, member.id]);
  if (req.body.ownRoom !== undefined) await pool.query("UPDATE team SET own_room = $1 WHERE id = $2", [!!req.body.ownRoom, member.id]);
  if (req.body.access !== undefined && req.user.access_level === "admin") await pool.query("UPDATE team SET access = $1 WHERE id = $2", [JSON.stringify(cleanAccess(req.body.access)), member.id]);
  if (req.body.instruments !== undefined) await pool.query("UPDATE team SET instruments = $1 WHERE id = $2", [String(req.body.instruments || "").trim() || null, member.id]);
  if (req.body.notes !== undefined && req.user.access_level === "admin") await pool.query("UPDATE team SET notes = $1 WHERE id = $2", [String(req.body.notes || "").trim() || null, member.id]);
  // Fee rates are commercial — only someone with Accounts access can change them.
  const feeAllowed = canSeeMoney(req.user);
  const localFee = feeAllowed ? req.body.localFee : undefined;
  const outstationFee = feeAllowed ? req.body.outstationFee : undefined;
  if (feeAllowed) await ensureFeeBaseline(member.id);
  await pool.query(`UPDATE team SET name = $1, role = $2, phone = $3, email = $4, specialty = $5, base_city = $6, local_fee = $7, outstation_fee = $8 WHERE id = $9`, [
    name || member.name,
    role !== undefined ? role : member.role,
    phone !== undefined ? phone : member.phone,
    email !== undefined ? email : member.email,
    specialty !== undefined ? specialty : member.specialty,
    baseCity !== undefined ? baseCity : member.base_city,
    localFee !== undefined ? (localFee || null) : member.local_fee,
    outstationFee !== undefined ? (outstationFee || null) : member.outstation_fee,
    member.id,
  ]);
  if (feeAllowed) {
    // A direct edit of the rate in the profile is recorded as a revision effective today.
    const now = (await pool.query("SELECT local_fee, outstation_fee FROM team WHERE id = $1", [member.id])).rows[0];
    if (now.local_fee !== member.local_fee || now.outstation_fee !== member.outstation_fee) {
      await pool.query("INSERT INTO team_fee_history (id, team_id, local_fee, outstation_fee, effective_from, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [uuid(), member.id, now.local_fee, now.outstation_fee, todayIST(), "Edited in profile", await actorName(req.user), new Date().toISOString()]);
      await applyRateToAssignedEvents(member.id, todayIST());
    }
  }
  const { local_fee, outstation_fee, ...savedMember } = (await pool.query("SELECT * FROM team WHERE id = $1", [member.id])).rows[0];
  res.json(feeAllowed ? { ...savedMember, local_fee, outstation_fee } : savedMember);
});

// Remove a team member entirely — also removes any login tied to them.
function normPersonName(n) { return String(n || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
// Digits for a wa.me link (same rule as public/phone.js): a + number has its code; a bare 10-digit one is Indian.
function waDigits(raw) {
  const t = String(raw || "").trim().replace(/^00(?=\d)/, "+"), d = t.replace(/\D/g, "");
  return t[0] === "+" ? d : d.length === 10 ? "91" + d : d.length === 11 && d[0] === "0" ? "91" + d.slice(1) : d;
}
function phoneKey(ph) { const d = String(ph || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; }

// Possible duplicate people (same name or same phone) — admin only.
app.get("/api/team/duplicates", requireAuth, requireAdmin, async (req, res) => {
  const people = (await pool.query("SELECT id, name, phone, email, kind, base_city, instruments FROM team")).rows;
  const users = (await pool.query("SELECT team_id FROM users")).rows.map((u) => u.team_id);
  const up = (await pool.query(`SELECT event_assignments.team_id AS tid, COUNT(*) AS c FROM event_assignments JOIN leads ON leads.id = event_assignments.lead_id WHERE leads.stage = 'Confirmed' GROUP BY 1`)).rows;
  const counts = Object.fromEntries(up.map((r) => [r.tid, Number(r.c)]));
  const parent = {};
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  people.forEach((p) => (parent[p.id] = p.id));
  const seen = {};
  for (const p of people) {
    for (const k of [normPersonName(p.name) && "n:" + normPersonName(p.name), phoneKey(p.phone) && "p:" + phoneKey(p.phone)]) {
      if (!k) continue;
      if (seen[k]) parent[find(p.id)] = find(seen[k]); else seen[k] = p.id;
    }
  }
  const groups = {};
  people.forEach((p) => { (groups[find(p.id)] = groups[find(p.id)] || []).push({ ...p, hasLogin: users.includes(p.id), events: counts[p.id] || 0 }); });
  res.json(Object.values(groups).filter((g) => g.length > 1));
});

// Merge person `fromId` into person `:id`; everything linked to fromId moves across.
app.post("/api/team/:id/merge", requireAuth, requireAdmin, async (req, res) => {
  const keepId = req.params.id, fromId = req.body && req.body.fromId;
  if (!fromId || fromId === keepId) return res.status(400).json({ error: "Pick a different person to merge" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const keep = (await client.query("SELECT * FROM team WHERE id = $1", [keepId])).rows[0];
    const from = (await client.query("SELECT * FROM team WHERE id = $1", [fromId])).rows[0];
    if (!keep || !from) throw new Error("Person not found");
    const ku = (await client.query("SELECT id FROM users WHERE team_id = $1", [keepId])).rows[0];
    const fu = (await client.query("SELECT id FROM users WHERE team_id = $1", [fromId])).rows[0];
    if (ku && fu) throw new Error("Both people have logins — remove one login first, then merge.");
    if (fu) await client.query("UPDATE users SET team_id = $1 WHERE id = $2", [keepId, fu.id]);
    // assignments: keep the existing one if both were on the same event
    const fa = (await client.query("SELECT * FROM event_assignments WHERE team_id = $1", [fromId])).rows;
    for (const a of fa) {
      const dup = (await client.query("SELECT id FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [a.lead_id, keepId])).rows[0];
      if (dup) await client.query("DELETE FROM event_assignments WHERE id = $1", [a.id]);
      else await client.query("UPDATE event_assignments SET team_id = $1 WHERE id = $2", [keepId, a.id]);
    }
    for (const [t, c] of [["expenses","team_id"],["notifications","team_id"],["notifications","from_team_id"],["travel_legs","team_id"],["team_id_docs","team_id"],["musicians","team_id"],["tasks","assigned_to"],["leads","assigned_to"]]) {
      await client.query(`UPDATE ${t} SET ${c} = $1 WHERE ${c} = $2`, [keepId, fromId]);
    }
    await client.query("DELETE FROM travel_leg_members WHERE team_id = $1 AND leg_id IN (SELECT leg_id FROM travel_leg_members WHERE team_id = $2)", [fromId, keepId]);
    await client.query("UPDATE travel_leg_members SET team_id = $1 WHERE team_id = $2", [keepId, fromId]);
    await client.query("INSERT INTO ticket_people (doc_id, team_id) SELECT doc_id, $1 FROM ticket_people WHERE team_id = $2 ON CONFLICT DO NOTHING", [keepId, fromId]);
    await client.query("DELETE FROM ticket_people WHERE team_id = $1", [fromId]);
    const shares = (await client.query("SELECT token, team_ids FROM travel_shares")).rows;
    for (const sh of shares) {
      let ids; try { ids = JSON.parse(sh.team_ids || "[]"); } catch { continue; }
      if (!ids.includes(fromId)) continue;
      ids = [...new Set(ids.map((i) => (i === fromId ? keepId : i)))];
      await client.query("UPDATE travel_shares SET team_ids = $1 WHERE token = $2", [JSON.stringify(ids), sh.token]);
    }
    await client.query("UPDATE member_registrations SET team_id = $1 WHERE team_id = $2", [keepId, fromId]);
    // fill blanks on the kept person
    const inst = [...new Set(`${keep.instruments || ""},${from.instruments || ""}`.split(",").map((x) => x.trim()).filter(Boolean))].join(", ");
    const notes = [keep.notes, from.notes].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" | ");
    await client.query(`UPDATE team SET phone = COALESCE(NULLIF(phone,''), $1), email = COALESCE(NULLIF(email,''), $2), base_city = COALESCE(NULLIF(base_city,''), $3),
      specialty = COALESCE(NULLIF(specialty,''), $4), local_fee = COALESCE(local_fee, $5), outstation_fee = COALESCE(outstation_fee, $6),
      reg_details = COALESCE(reg_details, $7), legacy_musician_id = COALESCE(legacy_musician_id, $8), instruments = $9, notes = $10 WHERE id = $11`,
      [from.phone, from.email, from.base_city, from.specialty, from.local_fee, from.outstation_fee, from.reg_details, from.legacy_musician_id, inst || null, notes || null, keepId]);
    await client.query("DELETE FROM team WHERE id = $1", [fromId]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(400).json({ error: err.message });
  } finally { client.release(); }
});

app.delete("/api/team/:id", requireAuth, requireAdmin, async (req, res) => {
  const linkedUser = (await pool.query("SELECT id FROM users WHERE team_id = $1", [req.params.id])).rows[0];
  if (linkedUser && linkedUser.id === req.user.id) {
    return res.status(400).json({ error: "You can't remove your own team entry while logged in as it" });
  }
  const activeEvents = (await pool.query(`
    SELECT leads.name, leads.date FROM event_assignments
    JOIN leads ON leads.id = event_assignments.lead_id
    WHERE event_assignments.team_id = $1 AND leads.stage = 'Confirmed'
  `, [req.params.id])).rows;
  if (activeEvents.length > 0) {
    const list = activeEvents.map((e) => `${e.name} (${e.date})`).join(", ");
    return res.status(400).json({ error: `Can't remove — they're on ${activeEvents.length} active confirmed event${activeEvents.length > 1 ? "s" : ""}: ${list}. Reassign or wait until those are completed/cancelled first.` });
  }
  // Unlink (not delete) financial/assignment records so history is preserved,
  // then remove the login and the team member themselves. Deleting the team
  // row directly would otherwise fail — expenses/event_assignments reference it.
  const who = (await pool.query("SELECT name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!who) return res.status(404).json({ error: "They're already removed — refresh the page." });
  // Payments must keep their person (bank ledgers rely on it), so someone who was ever paid can't be deleted.
  const paid = Number((await pool.query("SELECT COUNT(*)::int AS n FROM team_payouts WHERE team_id = $1", [req.params.id])).rows[0].n);
  if (paid) return res.status(400).json({ error: `Can't remove ${who.name} — they have ${paid} payment${paid > 1 ? "s" : ""} on record, which must stay in the books. If this is a duplicate entry, use ⚠ Review & merge on the Artists tab to fold it into their main entry instead.` });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const id = req.params.id;
    await client.query("UPDATE expenses SET team_id = NULL WHERE team_id = $1", [id]);
    await client.query("DELETE FROM event_assignments WHERE team_id = $1", [id]);
    await client.query("DELETE FROM notifications WHERE team_id = $1", [id]);
    await client.query("UPDATE notifications SET from_team_id = NULL WHERE from_team_id = $1", [id]);
    await client.query("DELETE FROM travel_leg_members WHERE team_id = $1", [id]);
    await client.query("UPDATE travel_legs SET team_id = NULL WHERE team_id = $1", [id]);
    await client.query("UPDATE musicians SET team_id = NULL WHERE team_id = $1", [id]);
    await client.query("UPDATE tasks SET assigned_to = NULL WHERE assigned_to = $1", [id]);
    await client.query("UPDATE leads SET assigned_to = NULL WHERE assigned_to = $1", [id]);
    await client.query("DELETE FROM users WHERE team_id = $1", [id]);
    await client.query("DELETE FROM team WHERE id = $1", [id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Remove team member failed:", err.message);
    return res.status(500).json({ error: `Couldn't remove ${who.name} — nothing was changed. (${err.detail || err.message})` });
  } finally { client.release(); }
  logActivity(req, `Removed ${who.name} from the team`, null);
  res.status(204).end();
});

// ---------- Config (so the frontend never hardcodes pricing) ----------
app.get("/api/config", async (req, res) => {
  // Public (the enquiry form reads it), so the rate card must not be: package rates,
  // add-on rates and the pricing matrix only go to logged-in people who quote or
  // handle money.
  const viewer = await getSessionUser(req);
  const seesRates = !!viewer && userHasSection(viewer, "accounts");
  if (!seesRates) {
    return res.json({
      stages: STAGES,
      packages: PACKAGES.map(({ id, name }) => ({ id, name })),
      addons: ADDONS.map(({ id, name }) => ({ id, name })),
      pricing: {},
      experiences: EXPERIENCES,
      occasions: OCCASIONS,
      guestRanges: GUEST_RANGES,
      howHeard: HOW_HEARD,
    });
  }
  let pricing = PRICING;
  try {
    const row = (await pool.query("SELECT template FROM message_templates WHERE key = 'pricing_matrix'")).rows[0];
    if (row) pricing = JSON.parse(row.template);
  } catch (err) {
    console.error("Failed to load pricing_matrix override, using config.js default:", err.message);
  }
  res.json({
    stages: STAGES,
    packages: PACKAGES,
    addons: ADDONS,
    pricing,
    experiences: EXPERIENCES,
    occasions: OCCASIONS,
    guestRanges: GUEST_RANGES,
    howHeard: HOW_HEARD,
  });
});

app.patch("/api/pricing", requireAuth, requireAdmin, async (req, res) => {
  const { pricing } = req.body;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) {
    return res.status(400).json({ error: "pricing must be an object of { packageId: { pcs: rate } }" });
  }
  for (const [pkgId, tiers] of Object.entries(pricing)) {
    if (typeof tiers !== "object" || Array.isArray(tiers)) return res.status(400).json({ error: `Invalid pricing for "${pkgId}"` });
    for (const [pcs, rate] of Object.entries(tiers)) {
      if (isNaN(Number(pcs)) || isNaN(Number(rate))) return res.status(400).json({ error: `Invalid Pcs/rate pair in "${pkgId}"` });
    }
  }
  await pool.query(`
    INSERT INTO message_templates (key, template, updated_at) VALUES ('pricing_matrix', $1, $2)
    ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2
  `, [JSON.stringify(pricing), new Date().toISOString()]);
  res.json({ pricing });
});

// ---------- Leads ----------
// ---------- Event readiness: what each coming event still needs ----------
// The client's details per date (see Agreement.needs). rows = a booking's live dates, the main one first.
async function clientNeeds(groups) {
  const ids = groups.flat().map((l) => l.id);
  const legs = ids.length ? (await pool.query("SELECT lead_id, mode, status FROM travel_legs WHERE lead_id = ANY($1)", [ids])).rows : [];
  const out = new Map();
  for (const rows of groups) {
    const main = rows[0], mine = legs.filter((g) => rows.some((l) => l.id === g.lead_id)), stays = mine.filter((g) => g.mode === "stay");
    const shared = { people: Agreement.gather(rows), food: (rows.find((l) => l.food_notes) || {}).food_notes, stayBooked: stays.length > 0 && stays.every((g) => ["booked", "self_arranged"].includes(g.status)),
      home: !mine.length && /siliguri/i.test(main.city || "") };
    const venue = (rows.find((l) => l.venue) || {}).venue;
    rows.forEach((l) => out.set(l.id, Agreement.needs({ ...l, venue: l.venue || venue, rate_inclusions: main.rate_inclusions, rate_type: main.rate_type }, shared)));
  }
  return out;
}
// Added to every coming confirmed event in the leads list: { ask: [what the client gives], travel: people or tickets not sorted (null = no travel) }.
async function readinessByLead(rows) {
  const today = FollowPlan.ymd(new Date().toISOString());
  const live = rows.filter((l) => l.stage === "Confirmed" && l.date && l.date >= today), groups = {};
  live.forEach((l) => (groups[l.combo_group_id || l.id] = groups[l.combo_group_id || l.id] || []).push(l));
  const sets = Object.values(groups).map((g) => g.sort((a, b) => (b.is_combo_primary || 0) - (a.is_combo_primary || 0) || a.date.localeCompare(b.date)));
  const [needs, gaps] = await Promise.all([clientNeeds(sets), travelGaps({ days: 3650, ticketDays: 3650 })]);
  const out = {};
  sets.forEach((g) => g.forEach((l) => {
    const ids = g.map((x) => x.id);
    out[l.id] = { ask: needs.get(l.id), travel: g.some((x) => x.no_travel) ? null : gaps.filter((x) => ids.includes(x.leadId)).length };
  }));
  return out;
}
app.post("/api/leads/:id/details-asked", requireAuth, requireAnySection(["leads", "assign_team"]), async (req, res) => {
  const ids = await comboLeadIds(req.params.id), at = new Date().toISOString();
  const mine = isScopedManager(req.user) ? await assignedLeadIdSet(req.user) : null;
  if (mine && !ids.some((id) => mine.has(id))) return res.status(404).json({ error: "Event not found" });
  const r = await pool.query("UPDATE leads SET details_asked_at = $1 WHERE id = ANY($2) RETURNING name", [at, ids]);
  if (!r.rowCount) return res.status(404).json({ error: "Event not found" });
  logActivity(req, `Asked ${r.rows[0].name} for the missing event details`, req.params.id);
  res.json({ ok: true, at });
});

app.get("/api/leads", requireAuth, async (req, res) => {
  const ask = (sql) => pool.query(sql).then((r) => r.rows);
  const [rows, paymentSums, dueReimbursementSums, refundSums, foodEstimates, lastQuoted, teamCounts, travelCounts] = await Promise.all([
    ask("SELECT * FROM leads ORDER BY created_at DESC"),
    ask("SELECT lead_id, COALESCE(SUM(amount), 0) AS total FROM payments WHERE status = 'received' AND type = 'payment' GROUP BY lead_id"),
    ask("SELECT lead_id, COALESCE(SUM(amount), 0) AS total FROM payments WHERE type = 'client_reimbursement' AND status = 'due' GROUP BY lead_id"),
    ask("SELECT lead_id, status, COALESCE(SUM(amount), 0) AS total FROM payments WHERE type = 'refund' GROUP BY lead_id, status"),
    ask("SELECT lead_id, amount FROM payments WHERE food IS NOT NULL AND food LIKE '%\"final\":false%'"),
    ask("SELECT lead_id, MAX(created_at) AS last_quoted_at, COUNT(*) AS quote_count FROM quotes GROUP BY lead_id"),
    ask("SELECT lead_id, COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'accepted') AS accepted, COUNT(*) FILTER (WHERE status = 'declined') AS declined FROM event_assignments GROUP BY lead_id"),
    // A trip made of several legs (same group_id) counts once: booked / done only when every leg is.
    ask(`SELECT lead_id, COUNT(*) AS total,
      COUNT(*) FILTER (WHERE all_booked) AS booked,
      COUNT(*) FILTER (WHERE all_done) AS done
    FROM (
      SELECT travel_legs.lead_id, COALESCE(travel_legs.group_id, travel_legs.id) AS trip,
        bool_and(travel_legs.status IN ('booked','self_arranged')) AS all_booked,
        bool_and(travel_legs.status = 'self_arranged' OR (travel_legs.status = 'booked' AND EXISTS (SELECT 1 FROM documents d WHERE d.travel_leg_id = travel_legs.id))) AS all_done
      FROM travel_legs WHERE travel_legs.lead_id IS NOT NULL GROUP BY travel_legs.lead_id, COALESCE(travel_legs.group_id, travel_legs.id)
    ) t GROUP BY lead_id`),
  ]);
  // The old single `advance` column is dead — nothing writes to it anymore.
  // Real payments live in the payments table (recorded via Accounts, the
  // Confirm-event flow, or combo bookings). Compute the true received total
  // per lead here so every screen shows accurate figures, not a stale ₹0.
  // "received" only counts money actually in hand (fee payments + reimbursements
  // marked received); a reimbursement still logged as 'due' is exposed
  // separately so Balance can count it as outstanding without it looking
  // like money already collected.
  // Fee payments only — a reimbursement, once received, is money that was
  // never part of Final in the first place (it's a cost pass-through, not
  // revenue), so mixing it in here would make Balance (Final − Received +
  // Reimbursement due) go permanently negative by the reimbursed amount the
  // moment a reimbursement is settled, even though nothing is actually owed.
  const receivedByLead = {};
  paymentSums.forEach((p) => (receivedByLead[p.lead_id] = Number(p.total)));
  const refundDueByLead = {}, refundPaidByLead = {};
  refundSums.forEach((r) => { (r.status === "paid" ? refundPaidByLead : refundDueByLead)[r.lead_id] = Number(r.total); });
  const dueReimbursementByLead = {};
  dueReimbursementSums.forEach((p) => (dueReimbursementByLead[p.lead_id] = Number(p.total)));
  // So the Leads tab can show "when did I last quote this person" -- helps
  // judge when a follow-up is actually due instead of guessing.
  const lastQuotedByLead = {};
  lastQuoted.forEach((q) => (lastQuotedByLead[q.lead_id] = { last_quoted_at: q.last_quoted_at, quote_count: Number(q.quote_count) }));
  const crewByLead = await crewCountByLead();
  const teamByLead = {};
  teamCounts.forEach((t) => (teamByLead[t.lead_id] = { total: Number(t.total), accepted: Number(t.accepted), declined: Number(t.declined) }));
  const travelByLead = {};
  travelCounts.forEach((t) => (travelByLead[t.lead_id] = { total: Number(t.total), booked: Number(t.booked), done: Number(t.done) }));
  // Admin-only: other events' travel that overlaps a still-open lead's date, so a
  // new enquiry for a day the team is already on the road gets flagged. Managers
  // never get this (it would expose admin travel).
  const travelClashByLead = {};
  if (req.user.access_level === "admin") {
    const legRows = (await pool.query(`SELECT tl.lead_id, tl.from_city, tl.to_city,
        LEFT(tl.departure_at, 10) AS d1, LEFT(COALESCE(NULLIF(tl.arrival_at, ''), tl.departure_at), 10) AS d2,
        l.name AS lead_name, l.combo_group_id
      FROM travel_legs tl JOIN leads l ON l.id = tl.lead_id
      WHERE tl.departure_at IS NOT NULL AND tl.departure_at <> '' AND l.stage NOT IN ('Cancelled', 'Not Interested')`)).rows;
    rows.forEach((l) => {
      if (!l.date || !["New", "Follow-up", "Interested", "Tentative"].includes(l.stage)) return;
      const seen = new Set();
      const hits = legRows.filter((g) => {
        if (g.lead_id === l.id || (l.combo_group_id && g.combo_group_id === l.combo_group_id)) return false;
        const end = g.d2 && g.d2 >= g.d1 ? g.d2 : g.d1;
        if (!(g.d1 <= l.date && l.date <= end)) return false;
        if (seen.has(g.lead_id)) return false;
        seen.add(g.lead_id); return true;
      });
      if (hits.length) travelClashByLead[l.id] = hits.slice(0, 2).map((g) => ({ lead: g.lead_name, from: (g.from_city || "").trim(), to: (g.to_city || "").trim(), start: g.d1, end: g.d2 && g.d2 >= g.d1 ? g.d2 : g.d1 }));
    });
  }
  const ready = await readinessByLead(rows).catch((err) => { console.error("Readiness failed (not fatal):", err.message); return {}; });
  const pages = {}; // the latest quote's page: opened or not, and what they asked for
  (await pool.query("SELECT DISTINCT ON (q.lead_id) q.lead_id, p.token, p.created_at, p.last_viewed_at, p.views, p.hold_at, p.hold_kind, p.hold_pcs, p.hold_note FROM quote_pages p JOIN quotes q ON q.id = p.quote_id ORDER BY q.lead_id, p.created_at DESC")).rows.forEach((p) => { pages[p.lead_id] = p; });
  const withReceived = rows.map((l) => ({
    ...l,
    quote_page: !pages[l.id] ? null : canSeeMoney(req.user) ? pages[l.id] : { ...pages[l.id], token: null }, // the page shows our price
    ready: ready[l.id] || null,
    travel_clash: travelClashByLead[l.id] || null,
    travel_total: travelByLead[l.id]?.total || 0,
    travel_booked: travelByLead[l.id]?.booked || 0,
    travel_done: travelByLead[l.id]?.done || 0,
    team_total: teamByLead[l.id]?.total || 0,
    team_accepted: teamByLead[l.id]?.accepted || 0,
    team_declined: teamByLead[l.id]?.declined || 0,
    team_crew: crewByLead[l.id] || 0,
    received: receivedByLead[l.id] || 0,
    reimbursement_due: dueReimbursementByLead[l.id] || 0,
    refund_due: refundDueByLead[l.id] || 0,
    refund_paid: refundPaidByLead[l.id] || 0,
    food_estimate: Number((foodEstimates.find((x) => x.lead_id === l.id) || {}).amount || 0),
    last_quoted_at: lastQuotedByLead[l.id]?.last_quoted_at || null,
    quote_count: lastQuotedByLead[l.id]?.quote_count || 0,
  }));

  let hasLeadsAccess = true;
  if (req.user.access_level === "staff") {
    let perms = null;
    try { perms = req.user.permissions ? JSON.parse(req.user.permissions) : null; } catch { perms = null; }
    if (perms && !perms.includes("leads")) hasLeadsAccess = false;
  }
  if (isScopedManager(req.user)) hasLeadsAccess = false;
  if (hasLeadsAccess) return res.json(withReceived.map((l) => stripLeadMoney(l, req.user)));
  // Restricted staff (e.g. a manager who can assign team but not view the pipeline)
  // still need basic event info for the calendar and team assignment — nothing sensitive.
  // And if they're on the team roster themselves, only the events they've been
  // allotted (and haven't declined) — not the whole company calendar.
  let visible = withReceived;
  if (userHasSection(req.user, "assign_team") && !isScopedManager(req.user)) {
    // Someone who plans the team needs every confirmed event to plan it for — operations details only.
    visible = withReceived.filter((l) => ["Confirmed", "Completed"].includes(l.stage));
  } else {
    const mineIds = await assignedLeadIdSet(req.user);
    if (mineIds) visible = withReceived.filter((l) => mineIds.has(l.id));
    if (isScopedManager(req.user)) visible = visible.filter((l) => ["Confirmed", "Completed"].includes(l.stage));
  }
  const withCounts = userHasSection(req.user, "assign_team")
    ? (l) => ({ ...restrictedLeadView(l), ready: l.ready, details_asked_at: l.details_asked_at, no_travel: l.no_travel, team_total: l.team_total, team_accepted: l.team_accepted, team_declined: l.team_declined, team_crew: l.team_crew, travel_total: l.travel_total, travel_booked: l.travel_booked, travel_done: l.travel_done })
    : restrictedLeadView;
  res.json(visible.map(withCounts));
});

// Public lead-capture endpoint — this is the form link you'd share with a new query.
// ---------- Day slots: a date can hold one event per slot, all in the same city ----------
const SLOTS = ["morning", "afternoon", "evening"];
const cleanSlot = (v) => (SLOTS.includes(String(v || "").toLowerCase()) ? String(v).toLowerCase() : null);
const slotFromTime = (t) => { const m = /^(\d{1,2}):/.exec(String(t || "")); if (!m) return null; const h = Number(m[1]); return h < 12 ? "morning" : h < 17 ? "afternoon" : "evening"; };
const slotOfLead = (l) => cleanSlot(l && l.slot) || slotFromTime(l && l.event_time);
const cityKey = (c) => String(c || "").toLowerCase().replace(/[^a-z]/g, "");
// Can a new event (slot, city) go on this date? Looks at Confirmed events and blocked days.
// result: "free" (nothing that day), "ok" (a free slot in the same city), "ask" (slot or city not known yet), "booked".
async function dayAvailability(date, { slot = null, city = "", excludeId = null } = {}) {
  const blocked = (await pool.query("SELECT 1 FROM blocked_dates WHERE $1 BETWEEN start_date AND end_date LIMIT 1", [date])).rows[0];
  if (blocked) return { result: "booked" };
  const taken = (await pool.query("SELECT id, city, slot, event_time, combo_group_id FROM leads WHERE stage = 'Confirmed' AND date = $1 AND id IS DISTINCT FROM $2", [date, excludeId])).rows;
  if (!taken.length) return { result: "free" };
  const cities = [...new Set(taken.map((t) => cityKey(t.city)).filter(Boolean))];
  if (cities.length > 1) return { result: "booked" };
  const used = taken.map(slotOfLead);
  if (used.filter(Boolean).length >= SLOTS.length) return { result: "booked" };
  const want = cityKey(city);
  if (want && cities.length && cities[0] !== want) return { result: "booked" };
  if (slot && used.includes(slot)) return { result: "booked" };
  if (!slot || !want) return { result: "ask" };
  return { result: "ok", unknownSlot: used.some((u) => !u) };
}
// Public — lets the enquiry form warn a customer their date is already booked
// and offer to submit anyway with a flexible alternative date.
app.get("/api/availability", async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: "date is required" });
  if (!isDayString(String(date))) return res.status(400).json({ error: "Please pick a valid date." });
  const a = await dayAvailability(String(date), { slot: cleanSlot(req.query.slot), city: String(req.query.city || "") });
  // "partial": the day has an event, but a different time of day in the same city may still be free.
  res.json({ booked: a.result === "booked", partial: a.result === "ask" || a.result === "ok", ok: a.result === "free" || a.result === "ok" });
});

// ---------- Blocked dates (personal/off-limits — vacations, etc.) ----------
app.get("/api/blocked-dates", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM blocked_dates ORDER BY start_date ASC");
  res.json(rows);
});

app.post("/api/blocked-dates", requireAuth, requireAdmin, async (req, res) => {
  const { startDate, endDate, reason } = req.body;
  if (!startDate) return res.status(400).json({ error: "startDate is required" });
  const finalEnd = endDate || startDate;
  if (finalEnd < startDate) return res.status(400).json({ error: "End date can't be before the start date" });
  const id = uuid();
  await pool.query(`
    INSERT INTO blocked_dates (id, start_date, end_date, reason, created_by, created_at)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [id, startDate, finalEnd, reason || null, await actorName(req.user), new Date().toISOString()]);
  logActivity(req, `Blocked ${startDate}${finalEnd !== startDate ? ` – ${finalEnd}` : ""}${reason ? ` (${reason})` : ""}`, null);
  res.status(201).json((await pool.query("SELECT * FROM blocked_dates WHERE id = $1", [id])).rows[0]);
});

app.put("/api/blocked-dates/:id", requireAuth, requireAdmin, async (req, res) => {
  const { startDate, endDate, reason } = req.body;
  if (!startDate) return res.status(400).json({ error: "startDate is required" });
  const finalEnd = endDate || startDate;
  if (finalEnd < startDate) return res.status(400).json({ error: "End date can't be before the start date" });
  const old = (await pool.query("SELECT * FROM blocked_dates WHERE id = $1", [req.params.id])).rows[0];
  if (!old) return res.status(404).json({ error: "Not found" });
  await pool.query("UPDATE blocked_dates SET start_date = $2, end_date = $3, reason = $4 WHERE id = $1", [req.params.id, startDate, finalEnd, reason || null]);
  logActivity(req, `Changed blocked dates ${old.start_date}${old.end_date !== old.start_date ? ` – ${old.end_date}` : ""} → ${startDate}${finalEnd !== startDate ? ` – ${finalEnd}` : ""}${reason ? ` (${reason})` : ""}`, null);
  res.json((await pool.query("SELECT * FROM blocked_dates WHERE id = $1", [req.params.id])).rows[0]);
});

app.delete("/api/blocked-dates/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM blocked_dates WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// ---------- B2B contacts (event managers, agencies, etc.) ----------
// Business generated per contact is tracked by matching leads.phone to the
// contact's phone — a manager submitting via the "Event Manager" path on the
// public form has their own name/phone on the lead itself (see /api/leads),
// so this join needs no separate linking field.
// What each partner has brought us, matched on the last 10 digits of either number. A combo counts as one booking.
async function b2bStats() {
  const rows = (await pool.query("SELECT id, phone, whatsapp_number, stage, date, city, event_type, created_at, final_amount, quote_amount, combo_group_id FROM leads WHERE phone IS NOT NULL OR whatsapp_number IS NOT NULL")).rows;
  const today = FollowPlan.ymd(new Date().toISOString()), by = new Map();
  for (const l of rows) for (const k of new Set([phoneKey(l.phone), phoneKey(l.whatsapp_number)].filter(Boolean))) {
    if (!by.has(k)) by.set(k, new Map());
    const g = by.get(k), id = l.combo_group_id || l.id;
    if (!g.has(id)) g.set(id, []);
    g.get(id).push(l);
  }
  const won = (l) => ["Confirmed", "Completed"].includes(l.stage), last = (list) => list.filter(Boolean).sort().pop() || null;
  const out = new Map();
  for (const [k, g] of by) {
    const bookings = [...g.values()], all = bookings.flat(), wins = bookings.filter((x) => x.some(won));
    const played = all.filter((l) => l.stage === "Completed" || (l.stage === "Confirmed" && l.date && l.date < today)).sort((x, y) => String(x.date).localeCompare(String(y.date))).pop();
    out.set(k, { lead_count: bookings.length, confirmed_count: wins.length,
      total_revenue: wins.reduce((t, x) => t + (x.reduce((n, l) => n + (won(l) ? Number(l.final_amount) || 0 : 0), 0) || Math.max(...x.filter(won).map((l) => Number(l.quote_amount) || 0))), 0),
      last_event_date: last(all.map((l) => l.date)), last_enquiry_at: last(all.map((l) => l.created_at)),
      played: played ? { date: played.date, type: played.event_type, city: played.city } : null,
      next_event: all.filter((l) => l.stage === "Confirmed" && l.date >= today).map((l) => l.date).sort()[0] || null,
      open_count: bookings.filter((x) => x.some((l) => ["New", "Follow-up", "Interested", "Tentative"].includes(l.stage) && (!l.date || l.date >= today))).length });
  }
  return out;
}
app.get("/api/b2b-contacts", requireAuth, requireSection("b2b"), async (req, res) => {
  const [contacts, stats, touches] = await Promise.all([
    pool.query("SELECT * FROM b2b_contacts ORDER BY name ASC"), b2bStats(),
    pool.query("SELECT id, contact_id, kind, at, replied_at, note FROM b2b_touches ORDER BY at ASC"),
  ]);
  const none = { lead_count: 0, confirmed_count: 0, total_revenue: 0, last_event_date: null, last_enquiry_at: null, played: null, next_event: null, open_count: 0 }, money = canSeeMoney(req.user);
  res.json(contacts.rows.map((c) => {
    const row = { ...c, ...(stats.get(phoneKey(c.phone)) || none), touches: touches.rows.filter((t) => t.contact_id === c.id) };
    if (!money) delete row.total_revenue;
    return row;
  }));
});
// Wedding dates still open with us in the next four months, for the "open dates" message.
app.get("/api/b2b-open-dates", requireAuth, requireSection("b2b"), async (req, res) => {
  await ensurePanchangSeeded();
  const today = FollowPlan.ymd(new Date().toISOString());
  const { rows } = await pool.query(`SELECT DISTINCT p.date FROM panchang_dates p WHERE p.date >= $1 AND p.date <= $2
    AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.date = p.date AND l.stage IN ('Confirmed', 'Tentative'))
    AND NOT EXISTS (SELECT 1 FROM blocked_dates b WHERE p.date BETWEEN b.start_date AND b.end_date) ORDER BY p.date LIMIT 8`, [FollowPlan.add(today, 14), FollowPlan.add(today, 120)]);
  res.json({ dates: rows.map((r) => r.date) });
});
// The planner's other buttons: not sent after all, they replied, leave for a month, don't suggest, suggest again.
app.post("/api/b2b-contacts/:id/plan", requireAuth, requireSection("b2b"), async (req, res) => {
  const { action, note } = req.body || {}, id = req.params.id;
  const c = (await pool.query("SELECT id, name FROM b2b_contacts WHERE id = $1", [id])).rows[0];
  if (!c) return res.status(404).json({ error: "Contact not found" });
  const last = (await pool.query("SELECT * FROM b2b_touches WHERE contact_id = $1 ORDER BY at DESC LIMIT 1", [id])).rows[0];
  if (action === "undo") {
    if (!last) return res.status(409).json({ error: "Nothing to undo" });
    await pool.query("DELETE FROM b2b_touches WHERE id = $1", [last.id]);
    await pool.query("UPDATE b2b_contacts SET last_contacted_at = $1 WHERE id = $2", [last.prev_contacted_at, id]);
    if (last.kind === "rates") await pool.query("UPDATE b2b_contacts SET last_rate_card_sent_at = NULL, last_rate_card_snapshot = NULL WHERE id = $1", [id]);
  } else if (action === "replied") {
    if (!last) return res.status(409).json({ error: "No message to mark" });
    await pool.query("UPDATE b2b_touches SET replied_at = $1, note = $2 WHERE id = $3", [new Date().toISOString(), String(note || "").trim().slice(0, 500) || null, last.id]);
  } else if (action === "later") await pool.query("UPDATE b2b_contacts SET plan_snooze_until = $1 WHERE id = $2", [FollowPlan.add(FollowPlan.ymd(new Date().toISOString()), 30), id]);
  else if (action === "off") await pool.query("UPDATE b2b_contacts SET plan_off = 1 WHERE id = $1", [id]);
  else if (action === "on") await pool.query("UPDATE b2b_contacts SET plan_off = 0, plan_snooze_until = NULL WHERE id = $1", [id]);
  else return res.status(400).json({ error: "Nothing to update" });
  res.json({ ok: true });
});

app.get("/api/b2b-contacts/:id/history", requireAuth, requireSection("b2b"), async (req, res) => {
  const contact = (await pool.query("SELECT * FROM b2b_contacts WHERE id = $1", [req.params.id])).rows[0];
  if (!contact) return res.status(404).json({ error: "Contact not found" });
  if (!contact.phone) return res.json({ leads: [], quotes: [] });
  const leads = (await pool.query("SELECT * FROM leads WHERE phone = $1 OR ($2 <> '' AND right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $2) ORDER BY date DESC", [contact.phone, phoneKey(contact.phone)])).rows;
  const leadIds = leads.map((l) => l.id);
  const quotes = leadIds.length
    ? (await pool.query("SELECT * FROM quotes WHERE lead_id = ANY($1::text[]) ORDER BY created_at DESC", [leadIds])).rows
    : [];
  // Without Accounts access: the events and dates, never an amount.
  if (!canSeeMoney(req.user)) return res.json({ leads: leads.map((l) => stripLeadMoney(l, req.user)), quotes: quotes.map((q) => ({ id: q.id, lead_id: q.lead_id, created_at: q.created_at, status: q.status })) });
  res.json({ leads, quotes });
});

app.post("/api/b2b-contacts", requireAuth, requireSection("b2b"), async (req, res) => {
  const { name, company, phone, email, city, notes, instagram } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: "Name is required" });
  const id = uuid();
  await pool.query(`
    INSERT INTO b2b_contacts (id, name, company, phone, email, city, notes, created_at, instagram)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [id, name.trim(), company || null, phone || null, email || null, city || null, notes || null, new Date().toISOString(), instagram || null]);
  logActivity(req, `Added B2B contact: ${name.trim()}${company ? ` (${company})` : ""}`, null);
  res.status(201).json((await pool.query("SELECT * FROM b2b_contacts WHERE id = $1", [id])).rows[0]);
});

app.patch("/api/b2b-contacts/:id", requireAuth, requireSection("b2b"), async (req, res) => {
  const contact = (await pool.query("SELECT * FROM b2b_contacts WHERE id = $1", [req.params.id])).rows[0];
  if (!contact) return res.status(404).json({ error: "Contact not found" });
  const fields = ["name", "company", "phone", "email", "city", "notes", "instagram", "last_contacted_at", "last_rate_card_sent_at", "last_rate_card_snapshot"];
  const updates = [];
  const values = [];
  fields.forEach((f) => {
    const bodyKey = f === "last_contacted_at" ? "lastContactedAt" : f === "last_rate_card_sent_at" ? "lastRateCardSentAt" : f === "last_rate_card_snapshot" ? "lastRateCardSnapshot" : f;
    if (req.body[bodyKey] !== undefined) {
      values.push(req.body[bodyKey] || null);
      updates.push(`${f} = $${values.length}`);
    }
  });
  if (updates.length === 0) return res.json(contact);
  values.push(req.params.id);
  await pool.query(`UPDATE b2b_contacts SET ${updates.join(", ")} WHERE id = $${values.length}`, values);
  // Every contact is kept in the history; the same kind twice in one day counts once.
  if (req.body.lastContactedAt) {
    const now = new Date().toISOString(), kind = ["thanks", "rates", "dates", "hello"].includes(req.body.kind) ? req.body.kind : req.body.lastRateCardSentAt ? "rates" : "other";
    const last = (await pool.query("SELECT kind, at FROM b2b_touches WHERE contact_id = $1 ORDER BY at DESC LIMIT 1", [req.params.id])).rows[0];
    if (!last || last.kind !== kind || FollowPlan.ymd(last.at) !== FollowPlan.ymd(now)) await pool.query("INSERT INTO b2b_touches (id, contact_id, kind, at, prev_contacted_at, by_name) VALUES ($1,$2,$3,$4,$5,$6)", [uuid(), req.params.id, kind, now, contact.last_contacted_at, req.user.name || req.user.username || null]);
  }
  res.json((await pool.query("SELECT * FROM b2b_contacts WHERE id = $1", [req.params.id])).rows[0]);
});

app.delete("/api/b2b-contacts/:id", requireAuth, requireSection("b2b"), async (req, res) => {
  await pool.query("DELETE FROM b2b_touches WHERE contact_id = $1", [req.params.id]);
  await pool.query("DELETE FROM b2b_contacts WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// ---------- Musicians directory (freelance pool, filterable by city/instrument) ----------
// Separate from Team — a wider roster of musicians you've come across, not
// just the ones actively performing with you. A musician can be promoted
// into Team (team_id gets set) without a login being created; a login is
// added separately, whenever wanted, from the Team tab's existing flow.
app.get("/api/musicians", requireAuth, requireAdmin, async (req, res) => {
  const { rows: musicians } = await pool.query(`
    SELECT musicians.*, team.name AS team_name
    FROM musicians
    LEFT JOIN team ON team.id = musicians.team_id
    ORDER BY musicians.name ASC
  `);
  const ids = musicians.map((m) => m.id);
  const instrumentRows = ids.length > 0
    ? (await pool.query(`SELECT musician_id, instrument FROM musician_instruments WHERE musician_id = ANY($1) ORDER BY instrument ASC`, [ids])).rows
    : [];
  const showMoney = canSeeMoney(req.user);
  res.json(musicians.map(({ rate_local, rate_outstation, ...m }) => ({
    ...m,
    ...(showMoney ? { rate_local, rate_outstation } : {}),
    instruments: instrumentRows.filter((i) => i.musician_id === m.id).map((i) => i.instrument),
  })));
});

app.post("/api/musicians", requireAuth, requireAdmin, async (req, res) => {
  const { name, phone, city, notes, instruments } = req.body;
  const rateLocal = canSeeMoney(req.user) ? req.body.rateLocal : undefined;
  const rateOutstation = canSeeMoney(req.user) ? req.body.rateOutstation : undefined;
  if (!name || !name.trim()) return res.status(400).json({ error: "Name is required" });
  const id = uuid();
  await pool.query(`
    INSERT INTO musicians (id, name, phone, city, rate_local, rate_outstation, notes, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [id, name.trim(), phone || null, city || null, rateLocal || null, rateOutstation || null, notes || null, new Date().toISOString()]);
  const instrumentList = Array.isArray(instruments) ? [...new Set(instruments.map((i) => i.trim()).filter(Boolean))] : [];
  for (const instrument of instrumentList) {
    await pool.query(`INSERT INTO musician_instruments (id, musician_id, instrument) VALUES ($1, $2, $3)`, [uuid(), id, instrument]);
  }
  logActivity(req, `Added musician: ${name.trim()}${instrumentList.length ? ` (${instrumentList.join(", ")})` : ""}`, null);
  res.status(201).json({ id });
});

app.patch("/api/musicians/:id", requireAuth, requireAdmin, async (req, res) => {
  const musician = (await pool.query("SELECT * FROM musicians WHERE id = $1", [req.params.id])).rows[0];
  if (!musician) return res.status(404).json({ error: "Musician not found" });
  const fields = ["name", "phone", "city", "rate_local", "rate_outstation", "notes"];
  const updates = [];
  const values = [];
  fields.forEach((f) => {
    const bodyKey = f === "rate_local" ? "rateLocal" : f === "rate_outstation" ? "rateOutstation" : f;
    if ((f === "rate_local" || f === "rate_outstation") && !canSeeMoney(req.user)) return; // rates are commercial
    if (req.body[bodyKey] !== undefined) {
      values.push(req.body[bodyKey] || null);
      updates.push(`${f} = $${values.length}`);
    }
  });
  if (updates.length > 0) {
    values.push(req.params.id);
    await pool.query(`UPDATE musicians SET ${updates.join(", ")} WHERE id = $${values.length}`, values);
  }
  if (Array.isArray(req.body.instruments)) {
    await pool.query("DELETE FROM musician_instruments WHERE musician_id = $1", [req.params.id]);
    const instrumentList = [...new Set(req.body.instruments.map((i) => i.trim()).filter(Boolean))];
    for (const instrument of instrumentList) {
      await pool.query(`INSERT INTO musician_instruments (id, musician_id, instrument) VALUES ($1, $2, $3)`, [uuid(), req.params.id, instrument]);
    }
  }
  const updated = (await pool.query("SELECT * FROM musicians WHERE id = $1", [req.params.id])).rows[0];
  const instruments = (await pool.query("SELECT instrument FROM musician_instruments WHERE musician_id = $1 ORDER BY instrument ASC", [req.params.id])).rows.map((r) => r.instrument);
  const { rate_local: rl, rate_outstation: ro, ...updatedRest } = updated;
  res.json({ ...updatedRest, ...(canSeeMoney(req.user) ? { rate_local: rl, rate_outstation: ro } : {}), instruments });
});

app.delete("/api/musicians/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM musicians WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// Past + upcoming events for one artist. Team members: events they're assigned to, plus any
// guest gigs they did before being promoted from Musicians. Musicians: guest gigs, plus their
// Team assignments if they've been promoted.
async function artistHistory({ teamId, musicianId }) {
  const rows = [];
  if (teamId) {
    const a = (await pool.query(`SELECT leads.id, leads.name, leads.date, leads.city, leads.event_type, leads.stage, event_assignments.status AS status
      FROM event_assignments JOIN leads ON leads.id = event_assignments.lead_id WHERE event_assignments.team_id = $1`, [teamId])).rows;
    a.forEach((r) => rows.push({ ...r, as: "Team" }));
  }
  const guestWhere = (musicianId ? "ta.musician_id = $1" : "ta.musician_id IN (SELECT id FROM musicians WHERE team_id = $1)") + " AND ta.migrated_assignment_id IS NULL";
  const g = (await pool.query(`SELECT leads.id, leads.name, leads.date, leads.city, leads.event_type, leads.stage
    FROM temp_artists ta JOIN leads ON leads.id = ta.lead_id WHERE ${guestWhere}`, [musicianId || teamId])).rows;
  g.forEach((r) => rows.push({ ...r, status: null, as: "Guest" }));
  const seen = new Set();
  return rows.filter((r) => { const k = r.id + r.as; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => String(y.date || "").localeCompare(String(x.date || "")));
}
app.get("/api/team/:id/history", requireAuth, requireAdmin, async (req, res) => {
  res.json(await artistHistory({ teamId: req.params.id }));
});
app.get("/api/musicians/:id/history", requireAuth, requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT team_id FROM musicians WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Musician not found" });
  res.json(await artistHistory({ teamId: m.team_id || null, musicianId: req.params.id }));
});
app.get("/api/musicians/:id/id-docs", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT id, label, original_name, mime_type, uploaded_at FROM team_id_docs WHERE musician_id = $1 ORDER BY uploaded_at ASC", [req.params.id]);
  res.json(rows.map((d) => ({ ...d, url: `/api/team-id-docs/${d.id}/file` })));
});
app.post("/api/musicians/:id/id-docs", requireAuth, requireAdmin, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  if (!ID_DOC_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please upload a photo (JPG/PNG) or a PDF." });
  const m = (await pool.query("SELECT team_id FROM musicians WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Musician not found" });
  // Already in Team? Keep the ID with the team member so travel sharing finds it.
  await pool.query("INSERT INTO team_id_docs (id, team_id, musician_id, label, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [uuid(), m.team_id || null, m.team_id ? null : req.params.id, (req.body.label || "").trim() || null, req.file.originalname, req.file.mimetype, req.file.buffer, new Date().toISOString()]);
  res.status(201).json({ ok: true });
});

// Promotes a musician into Team — creates the team row (no login) and links
// it back on the musician record. Gated by manage_team (not just the
// "musicians" section) since it's really a Team-management action.
app.post("/api/musicians/:id/promote", requireAuth, requireAdmin, async (req, res) => {
  const musician = (await pool.query("SELECT * FROM musicians WHERE id = $1", [req.params.id])).rows[0];
  if (!musician) return res.status(404).json({ error: "Musician not found" });
  if (musician.team_id) return res.status(400).json({ error: "Already added to Team" });
  const instruments = (await pool.query("SELECT instrument FROM musician_instruments WHERE musician_id = $1 ORDER BY instrument ASC", [req.params.id])).rows.map((r) => r.instrument);
  const teamId = uuid();
  await pool.query(`
    INSERT INTO team (id, name, role, phone, specialty, base_city, local_fee, outstation_fee)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [teamId, musician.name, instruments.length ? `${instruments.join(", ")} player` : "Musician", musician.phone || null, instruments.join(", ") || null, musician.city || null, musician.rate_local || null, musician.rate_outstation || null]);
  await pool.query("UPDATE musicians SET team_id = $1 WHERE id = $2", [teamId, req.params.id]);
  // Carry over registration details, email and any saved IDs so nothing is re-entered.
  await pool.query("UPDATE team SET reg_details = $1, email = COALESCE($2, email) WHERE id = $3", [musician.reg_details || null, musician.email || null, teamId]);
  await pool.query("UPDATE team_id_docs SET team_id = $1, musician_id = NULL WHERE musician_id = $2", [teamId, req.params.id]);
  logActivity(req, `Added ${musician.name} to Team from the Musicians directory`, null);
  res.status(201).json({ teamId });
});

// First name (may be several words) + last name -> full display name. Returns null when neither is given.
function splitNameBody(b) {
  const f = String(b.firstName || "").trim().replace(/\s+/g, " "), l = String(b.lastName || "").trim().replace(/\s+/g, " ");
  if (!f && !l) return null;
  return { first: f, last: l, full: [f, l].filter(Boolean).join(" ") };
}
app.post("/api/leads", async (req, res) => {
  let {
    name, phone, email, eventType, city, state, date, budget, notes,
    venue, occasion, guestRange, details, howHeard, whatsappOptin, altDate, whatsappNumber, pcs,
    isEventManager, managerCompany, managerCity, managerInstagram, occasionOther, howHeardOther,
  } = req.body;
  const eventTimeIn = cleanTime(req.body.eventTime);
  const slot = cleanSlot(req.body.slot) || slotFromTime(eventTimeIn);
  const nameParts = splitNameBody(req.body);
  if (nameParts) name = nameParts.full;
  // "Other" always comes with a free-text detail.
  const occasionOtherClean = occasion === "Other" ? (String(occasionOther || "").trim().slice(0, 200) || null) : null;
  const howHeardClean = howHeard === "Other" && String(howHeardOther || "").trim() ? `Other \u2014 ${String(howHeardOther).trim().slice(0, 200)}` : (howHeard || null);
  if (!name || !eventType || !date) {
    return res.status(400).json({ error: "name, eventType, and date are required" });
  }
  if (!isDayString(date) || typeof date !== "string" || (altDate && !isDayString(altDate))) return res.status(400).json({ error: "Please pick a valid date." });
  // Reject any enquiry for a date that's already passed — a past date can't
  // be booked, and letting it through just clutters the pipeline. Uses the
  // same UTC-date convention as the rest of the app for consistency.
  const today = todayIST();
  if (date < today) {
    return res.status(400).json({ error: "That event date has already passed. Please choose today's date or a future date." });
  }
  if (altDate && altDate < today) {
    return res.status(400).json({ error: "The alternative date has already passed. Please choose today's date or a future date." });
  }
  const pherasDate = eventType === "jam_pheras_both" && req.body.pherasDate && req.body.pherasDate !== date ? String(req.body.pherasDate) : null;
  if (pherasDate && (!isDayString(pherasDate) || pherasDate < today)) return res.status(400).json({ error: "Please pick a valid date for the Musical Pheras (today or later)." });
  // Don't accept a new enquiry for a date we're already Confirmed for, or a
  // date deliberately blocked off (e.g. a personal trip) — unless they've
  // also given a valid alternative date, matching the flexibility the form
  // itself offers. Blocking outright even when a good alternative was given
  // would make that field pointless. The rejection message is the same
  // either way — no need to explain why a date isn't available.
  // A day that already has an event can still take one in a free slot (morning / afternoon / evening) in the same city.
  const isDateUnavailable = async (d) => {
    const a = await dayAvailability(d, { slot, city });
    return a.result === "booked" || a.result === "ask";
  };
  if (pherasDate && await isDateUnavailable(pherasDate)) return res.status(409).json({ error: "We're already booked on the date you chose for the Musical Pheras. Please choose a different date." });
  if (await isDateUnavailable(date)) {
    const altTaken = altDate ? await isDateUnavailable(altDate) : true;
    if (!altDate || altTaken) {
      return res.status(409).json({
        error: altDate
          ? "We're already booked for both that date and the alternative you gave. Please try a different date."
          : "We're already booked for that date. Please choose a different date, or enter an alternate date below.",
      });
    }
  }
  const id = uuid();
  const autoNote = isEventManager
    ? `📇 Submitted via Event Manager/Artist Manager: ${name}${managerCompany ? ` (${managerCompany})` : ""}${managerInstagram ? ` — IG: ${managerInstagram}` : ""}`
    : null;
  await pool.query(`
    INSERT INTO leads (
      id, name, phone, email, event_type, city, state, date, budget, stage, advance, notes, created_at,
      venue, occasion, guest_range, details, how_heard, whatsapp_optin, alt_date, whatsapp_number, pcs, is_b2b, occasion_other
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'New', 0, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
  `, [
    id, name, phone || null, email || null, eventType, city || null, state || null, date, budget || null, autoNote || notes || null, new Date().toISOString(),
    venue || null, occasion || null, guestRange || null,
    details || null, howHeardClean, whatsappOptin ? 1 : 0, altDate || null, whatsappNumber || null, pcs || null, isEventManager ? 1 : 0, occasionOtherClean,
  ]);
  if (nameParts) await pool.query("UPDATE leads SET first_name = $2, last_name = $3 WHERE id = $1", [id, nameParts.first || null, nameParts.last || null]);
  if (slot || eventTimeIn) await pool.query("UPDATE leads SET slot = $2, event_time = COALESCE($3, event_time) WHERE id = $1", [id, cleanSlot(req.body.slot), eventTimeIn]);
  if (pherasDate) {
    // Two dates of one booking: this one is the Bhajan Jamming, a copy holds the Musical Pheras. The earlier date is the main one.
    const pid = uuid(), group = uuid();
    await pool.query("UPDATE leads SET event_type = 'jam', combo_group_id = $2, is_combo_primary = $3 WHERE id = $1", [id, group, date <= pherasDate ? 1 : 0]);
    await pool.query(`INSERT INTO leads (id, name, first_name, last_name, phone, email, event_type, city, state, date, budget, stage, advance, notes, created_at, venue, occasion, guest_range, details,
        how_heard, whatsapp_optin, whatsapp_number, pcs, is_b2b, occasion_other, combo_group_id, is_combo_primary)
      SELECT $2, name, first_name, last_name, phone, email, 'pheras', city, state, $3, NULL, 'New', 0, notes, created_at, venue, occasion, guest_range, details,
        how_heard, whatsapp_optin, whatsapp_number, pcs, is_b2b, occasion_other, combo_group_id, $4 FROM leads WHERE id = $1`, [id, pid, pherasDate, date <= pherasDate ? 0 : 1]);
    if (date > pherasDate) await pool.query("UPDATE leads SET budget = NULL WHERE id = $1", [id]);
  }
  const created = (await pool.query("SELECT * FROM leads WHERE id = $1", [id])).rows[0];
  res.status(201).json(created);
  // Date already held by another open lead? Say so in the alert + log (the lead card also shows it live).
  let clashNote = "";
  try {
    const held = (await pool.query("SELECT name, stage, slot, event_time FROM leads WHERE date = $1 AND id <> $2 AND stage IN ('New','Follow-up','Interested','Tentative','Confirmed') LIMIT 3", [date, id])).rows;
    const sl = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");
    if (held.length) clashNote = ` ⚠️ Same date as ${held.map((h) => `${h.name} (${[h.stage, sl(slotOfLead(h))].filter(Boolean).join(", ")})`).join(", ")}${slot ? ` — this one is ${sl(slot)}` : ""}`;
  } catch (e) { /* non-fatal */ }
  logActivity({ user: null }, `New query received: ${name} — ${packageName(eventType)}${city ? ` in ${city}` : ""}${clashNote}`, id);

  // Submitted by an Event Manager / Artist Manager on a client's behalf —
  // save them to the B2B directory so future outreach (rate cards, etc.)
  // doesn't need them re-entered by hand. Matched on phone number so the
  // same manager submitting again updates their existing record instead of
  // piling up duplicates.
  if (isEventManager && phone) {
    upsertB2bContact({ name, phone, company: managerCompany, city: managerCity, instagram: managerInstagram });
  }

  // Flashing in-app alert (same feed used for team responses) plus an email —
  // so a new query is hard to miss whether you're in the app or not.
  // Admin-only — a new sales enquiry isn't a manager's concern, unlike the
  // event-coordination notifications below which they now share with admin.
  pool.query(`
    INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at)
    VALUES ($1, $2, NULL, 'admin', $3)
  `, [uuid(), `New query: ${escHtml(name)} — ${packageName(eventType)}${city ? ` in ${city}` : ""}, wants ${pherasDate ? `Bhajan Jamming on ${date} and Musical Pheras on ${pherasDate}` : date}${clashNote}`, new Date().toISOString()]
  ).catch((err) => console.error("Failed to create new-lead notification:", err.message));

  sendNewLeadEmail(created).catch((err) => console.error("New-lead email failed (not fatal):", err.message));
  notifyNewQuery(created).catch((err) => console.error("Push notification failed (not fatal):", err.message));
});

// Public — deliberately no requireAuth: this powers the "Upcoming Events"
// section on the marketing site, so anonymous visitors need to read it.
// Deliberately excludes the client's name — only city/date/occasion/package,
// so no one's private event details get published without their consent.
// ---------- Live Instagram stats (Windsor.ai) — cached, not fetched per-visitor ----------
// Only followers/likes/reel-count are auto-computed here; cities/international
// stay as manual CMS overrides since those need human judgment, not just
// arithmetic on the API response.
let instagramStatsCache = { data: null, fetchedAt: 0 };
const INSTAGRAM_STATS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Windsor.ai's free plan caps out at 1 connected source — GA4 now reads
// directly from Google instead (see fetchWebsiteTraffic below) precisely so
// Instagram keeps that one free Windsor slot to itself. Still worth
// detecting the plan-limit error text here in case that ever changes, so a
// billing message never gets parsed as if it were a real stat.
function isWindsorPlanLimitError(json) {
  return /free plan|upgrade|onboard\.windsor\.ai/i.test(JSON.stringify(json));
}

async function fetchLiveInstagramStats() {
  const apiKey = process.env.WINDSOR_API_KEY;
  if (!apiKey) return null;
  const url = `https://connectors.windsor.ai/instagram_public?api_key=${apiKey}&fields=media_like_count,profile_followers_count,profile_media_count&date_preset=last_2years&_renderer=json`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Windsor.ai returned ${resp.status}`);
  const json = await resp.json();
  if (isWindsorPlanLimitError(json)) throw new Error("Windsor.ai account/plan limit reached");
  const rows = Array.isArray(json) ? json : (json.data || []);
  if (!rows.length) return null;
  const totalLikes = rows.reduce((sum, r) => sum + (Number(r.media_like_count) || 0), 0);
  const followers = Number(rows[0].profile_followers_count) || null;
  const mediaCount = Number(rows[0].profile_media_count) || null;
  return { followers, totalLikes, mediaCount };
}

app.get("/api/public/live-instagram-stats", async (req, res) => {
  const isFresh = instagramStatsCache.data && (Date.now() - instagramStatsCache.fetchedAt) < INSTAGRAM_STATS_TTL_MS;
  if (isFresh) return res.json(instagramStatsCache.data);
  try {
    const stats = await fetchLiveInstagramStats();
    if (stats) {
      instagramStatsCache = { data: stats, fetchedAt: Date.now() };
      return res.json(stats);
    }
    return res.json(instagramStatsCache.data || {});
  } catch (err) {
    console.error("Live Instagram stats fetch failed:", err.message);
    // Serve the last good cache (even if stale) rather than nothing.
    return res.json(instagramStatsCache.data || {});
  }
});

// ---------- Live reels (Windsor.ai) — auto-refreshing, replaces the hardcoded embed list ----------
let reelsCache = { data: null, fetchedAt: 0 };
const REELS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours, same cadence as the stats above

async function fetchLatestReels() {
  const apiKey = process.env.WINDSOR_API_KEY;
  if (!apiKey) return null;
  const fields = "media_id,media_permalink,media_type,media_timestamp,media_caption,media_thumbnail_url,media_like_count";
  const url = `https://connectors.windsor.ai/instagram_public?api_key=${apiKey}&fields=${fields}&date_preset=last_2years&_renderer=json`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Windsor.ai returned ${resp.status}`);
  const json = await resp.json();
  if (isWindsorPlanLimitError(json)) throw new Error("Windsor.ai account/plan limit reached");
  const rows = Array.isArray(json) ? json : (json.data || []);
  return rows
    // Instagram now reports reels as media_type "VIDEO" (older data says "REEL"); a /reel/ link is the reliable marker.
    .filter((r) => r.media_permalink && (r.media_type === "REEL" || (r.media_type === "VIDEO" && /\/reel\//.test(r.media_permalink))))
    .sort((a, b) => new Date(b.media_timestamp) - new Date(a.media_timestamp))
    .map((r) => ({
      id: r.media_id,
      permalink: r.media_permalink,
      caption: r.media_caption || "",
      thumbnailUrl: r.media_thumbnail_url || null,
      timestamp: r.media_timestamp || null,
      likeCount: Number(r.media_like_count) || 0,
    }));
}

// All reels of the last two years, newest first (cached 6 h).
async function allReels() {
  const isFresh = reelsCache.data && (Date.now() - reelsCache.fetchedAt) < REELS_TTL_MS;
  if (isFresh) return reelsCache.data;
  try {
    const reels = await fetchLatestReels();
    if (reels && reels.length) { reelsCache = { data: reels, fetchedAt: Date.now() }; return reels; }
  } catch (err) {
    console.error("Live reels fetch failed:", err.message);
  }
  return reelsCache.data || [];
}
async function reelChoices() {
  const row = (await pool.query("SELECT value FROM site_content WHERE key = 'reels'")).rows[0];
  const v = (row && row.value) || {};
  return { pheras: Array.isArray(v.pheras) ? v.pheras : [], jam: Array.isArray(v.jam) ? v.jam : [], hidden: new Set(Array.isArray(v.hidden) ? v.hidden : []) };
}
const reelKey = (url) => String(url || "").replace(/\/$/, "");
app.get("/api/public/reels", async (req, res) => {
  const { hidden } = await reelChoices();
  const hid = new Set([...hidden].map(reelKey));
  res.json({ reels: (await allReels()).filter((r) => !hid.has(reelKey(r.permalink))).slice(0, 12) });
});
// Reels for /musical-pheras and /bhajan-jamming: only the ones ticked in CRM → Website → Instagram reels, newest first.
app.get("/api/public/reels/:page(pheras|jam)", async (req, res) => {
  const choices = await reelChoices();
  const pheras = choices[req.params.page], hidden = choices.hidden;
  const hid = new Set([...hidden].map(reelKey));
  const known = new Map((await allReels()).map((r) => [reelKey(r.permalink), r]));
  const picked = pheras.map(reelKey).filter((k) => !hid.has(k))
    .map((k) => known.get(k) || { permalink: k + "/", timestamp: null })
    .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
  res.json({ reels: picked.map((r) => ({ permalink: r.permalink })) });
});
// Admin: every reel from the last two years, for picking in CRM → Website.
app.get("/api/admin/reels", requireAuth, requireAdmin, async (req, res) => {
  const reels = await allReels();
  // Reels the content person ticked as "Posted" for an event: show which event and format, so they're easy to pick for the right page.
  const code = (u) => (String(u || "").match(/instagram\.com\/(?:[^/]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i) || [])[1] || null;
  const posted = {};
  for (const r of (await pool.query("SELECT ec.steps, l.date, l.venue, l.city, l.event_type FROM event_content ec JOIN leads l ON l.id = ec.lead_id WHERE ec.steps LIKE '%instagram.com%'")).rows) {
    const c = code(jsonOr(r.steps, {}).posted?.link);
    if (c) posted[c] = { place: placeOf(r), date: r.date, format: r.event_type, formatName: packageName(r.event_type) };
  }
  res.json({ reels: (reels || []).map((x) => { const p = posted[code(x.permalink)]; return p ? { ...x, fromEvent: p } : x; }), connected: !!process.env.WINDSOR_API_KEY });
});

// ---------- Google Calendar sync (Confirmed/Completed events; Tentative as a grey soft block) ----------
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "https://www.togetheroutloud.in/api/google-calendar/callback";
const GOOGLE_CALENDAR_AUTH_ROW_ID = "singleton";
const GOOGLE_ANALYTICS_REDIRECT_URI = process.env.GOOGLE_ANALYTICS_REDIRECT_URI || "https://www.togetheroutloud.in/api/google-analytics/callback";
const GOOGLE_ANALYTICS_AUTH_ROW_ID = "singleton";

app.get("/api/google-calendar/status", requireAuth, requireAdmin, async (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.json({ configured: false, connected: false });
  const row = (await pool.query("SELECT connected_by, connected_at FROM google_calendar_auth WHERE id = $1", [GOOGLE_CALENDAR_AUTH_ROW_ID])).rows[0];
  res.json({ configured: true, connected: !!row, connectedBy: row?.connected_by || null, connectedAt: row?.connected_at || null });
});

app.get("/api/google-calendar/connect", requireAuth, requireAdmin, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(500).send("Google Calendar isn't configured yet — GOOGLE_CLIENT_ID is missing.");
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events",
    access_type: "offline",
    prompt: "consent",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get("/api/google-calendar/callback", requireAuth, requireAdmin, async (req, res, next) => {
  if (req.query.state === "gmail") return gmailCallback(req, res);
  const { code, error } = req.query;
  if (error) return res.redirect(`/?googleCalendar=error&reason=${encodeURIComponent(error)}`);
  if (!code) return res.redirect(`/?googleCalendar=error&reason=no_code`);
  try {
    const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI, grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenResp.json();
    if (!tokenResp.ok || !tokenJson.refresh_token) {
      // No refresh_token usually means Google already had a prior grant and
      // didn't re-issue one — prompt=consent above should prevent this, but
      // if it still happens, the fix is disconnecting in Google's own
      // account permissions page, then reconnecting here.
      return res.redirect(`/?googleCalendar=error&reason=${encodeURIComponent(tokenJson.error || "no_refresh_token")}`);
    }
    const actor = await actorName(req.user);
    await pool.query(`
      INSERT INTO google_calendar_auth (id, access_token, refresh_token, expires_at, connected_by, connected_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (id) DO UPDATE SET access_token = $2, refresh_token = $3, expires_at = $4, connected_by = $5, connected_at = $6
    `, [GOOGLE_CALENDAR_AUTH_ROW_ID, tokenJson.access_token, tokenJson.refresh_token, Date.now() + tokenJson.expires_in * 1000, actor, new Date().toISOString()]);
    res.redirect(`/?googleCalendar=connected`);
  } catch (err) {
    console.error("Google Calendar connect failed:", err.message);
    res.redirect(`/?googleCalendar=error&reason=${encodeURIComponent(err.message)}`);
  }
});

// ---------- Gmail: send quotes/messages from the team's mailbox, and read/reply to client threads ----------
// Uses the same Google Cloud OAuth app and redirect URI as Calendar (state=gmail), so no new redirect URI is needed.
// Needs the Gmail API switched on in that Google Cloud project.
const GMAIL_ROW = "singleton";
const GMAIL_SCOPES = "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly";
async function gmailCallback(req, res) {
  const { code, error } = req.query;
  if (error) return res.redirect(`/login?gmail=error&reason=${encodeURIComponent(error)}`);
  if (!code) return res.redirect("/login?gmail=error&reason=no_code");
  try {
    const tr = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: GOOGLE_REDIRECT_URI, grant_type: "authorization_code" }),
    });
    const tj = await tr.json();
    if (!tr.ok || !tj.refresh_token) return res.redirect(`/login?gmail=error&reason=${encodeURIComponent(tj.error || "no_refresh_token")}`);
    const granted = String(tj.scope || "");
    if (!granted.includes("gmail.send") || !granted.includes("gmail.readonly")) return res.redirect("/login?gmail=error&reason=" + encodeURIComponent("Please tick both Gmail permissions (send, and read) on Google's screen."));
    let email = null;
    try { const pr = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { Authorization: `Bearer ${tj.access_token}` } }); const pj = await pr.json(); if (!pr.ok) throw new Error((pj.error && pj.error.message) || pr.status); email = pj.emailAddress; }
    catch (e) { return res.redirect("/login?gmail=error&reason=" + encodeURIComponent("Gmail API isn't switched on in Google Cloud: " + e.message)); }
    await pool.query(`INSERT INTO gmail_auth (id, access_token, refresh_token, expires_at, email, connected_by, connected_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO UPDATE SET access_token=$2, refresh_token=$3, expires_at=$4, email=$5, connected_by=$6, connected_at=$7`,
      [GMAIL_ROW, tj.access_token, tj.refresh_token, Date.now() + tj.expires_in * 1000, email, await actorName(req.user), new Date().toISOString()]);
    logActivity(req, `Connected Gmail (${email}) for sending and replying from the CRM`, null);
    res.redirect("/login?gmail=connected");
  } catch (err) {
    console.error("Gmail connect failed:", err.message);
    res.redirect(`/login?gmail=error&reason=${encodeURIComponent(err.message)}`);
  }
}
async function gmailToken() {
  const row = (await pool.query("SELECT * FROM gmail_auth WHERE id = $1", [GMAIL_ROW])).rows[0];
  if (!row) { const e = new Error("Gmail isn't connected. Connect it in Settings → Connections & data."); e.status = 400; throw e; }
  if (row.access_token && Number(row.expires_at) > Date.now() + 60000) return { token: row.access_token, email: row.email };
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: row.refresh_token, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!r.ok) { const e = new Error("Gmail needs reconnecting (" + (j.error || r.status) + "). Reconnect it in Settings → Connections & data."); e.status = 400; throw e; }
  await pool.query("UPDATE gmail_auth SET access_token = $1, expires_at = $2 WHERE id = $3", [j.access_token, Date.now() + j.expires_in * 1000, GMAIL_ROW]);
  return { token: j.access_token, email: row.email };
}
async function gmailApi(path, opts = {}) {
  const { token } = await gmailToken();
  const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, { ...opts, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error("Gmail: " + ((j.error && j.error.message) || r.status)); e.status = r.status === 403 || r.status === 401 ? 400 : 502; throw e; }
  return j;
}
const mimeWord = (t) => /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${Buffer.from(t, "utf8").toString("base64")}?=`;
const cleanHeader = (t) => String(t || "").replace(/[\r\n]+/g, " ").trim();
function gmailRaw({ from, to, subject, text, inReplyTo, references, attachments = [] }) {
  const head = [`From: ${from}`, `To: ${cleanHeader(to)}`, `Subject: ${mimeWord(cleanHeader(subject))}`, "MIME-Version: 1.0"];
  if (inReplyTo) head.push(`In-Reply-To: ${cleanHeader(inReplyTo)}`, `References: ${cleanHeader(references || inReplyTo)}`);
  const b64 = (buf) => Buffer.from(buf).toString("base64").replace(/.{76}/g, (x) => x + "\r\n");
  let msg;
  if (!attachments.length) {
    msg = [...head, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(Buffer.from(text, "utf8"))].join("\r\n");
  } else {
    const bd = "tol" + crypto.randomBytes(8).toString("hex");
    const parts = [`--${bd}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(Buffer.from(text, "utf8"))}`];
    attachments.forEach((a) => parts.push(`--${bd}\r\nContent-Type: ${a.type || "application/octet-stream"}; name="${a.filename.replace(/"/g, "")}"\r\nContent-Disposition: attachment; filename="${a.filename.replace(/"/g, "")}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(a.content)}`));
    msg = [...head, `Content-Type: multipart/mixed; boundary="${bd}"`, "", parts.join("\r\n") + `\r\n--${bd}--`].join("\r\n");
  }
  return Buffer.from(msg, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// Plain text of a Gmail message (text/plain if there is one, else the HTML with tags stripped).
function gmailText(payload) {
  const found = { plain: null, html: null };
  const walk = (p) => {
    if (!p) return;
    const data = p.body && p.body.data ? Buffer.from(p.body.data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : null;
    if (p.mimeType === "text/plain" && data && found.plain == null) found.plain = data;
    else if (p.mimeType === "text/html" && data && found.html == null) found.html = data;
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  if (found.plain != null) return found.plain;
  return String(found.html || "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\n{3,}/g, "\n\n").trim();
}
const hdr = (m, name) => ((m.payload && m.payload.headers) || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";

app.get("/api/gmail/status", requireAuth, async (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.json({ configured: false, connected: false });
  const row = (await pool.query("SELECT email, connected_by, connected_at FROM gmail_auth WHERE id = $1", [GMAIL_ROW])).rows[0];
  res.json({ configured: true, connected: !!row, email: row?.email || null, connectedBy: row?.connected_by || null, connectedAt: row?.connected_at || null });
});
app.get("/api/gmail/connect", requireAuth, requireAdmin, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(500).send("Google isn't configured yet — GOOGLE_CLIENT_ID is missing.");
  const params = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: GOOGLE_REDIRECT_URI, response_type: "code", scope: GMAIL_SCOPES, access_type: "offline", prompt: "consent", state: "gmail", include_granted_scopes: "false" });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});
app.post("/api/gmail/disconnect", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM gmail_auth WHERE id = $1", [GMAIL_ROW]);
  logActivity(req, "Disconnected Gmail from the CRM", null);
  res.json({ ok: true });
});
// Email threads with this client (their address in From or To), newest first.
app.get("/api/leads/:id/emails", requireAuth, requireSection("leads"), async (req, res) => {
  try {
    const lead = (await pool.query("SELECT id, email FROM leads WHERE id = $1", [req.params.id])).rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });
    const addr = String(lead.email || "").trim();
    if (!addr) return res.json({ threads: [], email: null, noEmail: true });
    const { email: me } = await gmailToken();
    const list = await gmailApi(`threads?maxResults=15&q=${encodeURIComponent(`from:${addr} OR to:${addr} OR cc:${addr}`)}`);
    const threads = await Promise.all((list.threads || []).map(async (t) => {
      const full = await gmailApi(`threads/${t.id}?format=full`);
      const messages = (full.messages || []).map((m) => ({
        id: m.id, from: hdr(m, "From"), to: hdr(m, "To"), date: Number(m.internalDate) || 0, subject: hdr(m, "Subject"),
        messageId: hdr(m, "Message-ID") || hdr(m, "Message-Id"), references: hdr(m, "References"),
        mine: me ? hdr(m, "From").toLowerCase().includes(me.toLowerCase()) : false,
        text: gmailText(m.payload).slice(0, 20000),
        attachments: ((function walk(p, out) { if (!p) return out; if (p.filename) out.push(p.filename); (p.parts || []).forEach((x) => walk(x, out)); return out; })(m.payload, [])),
      }));
      return { id: t.id, subject: messages[0]?.subject || "(no subject)", last: Math.max(0, ...messages.map((x) => x.date)), messages };
    }));
    threads.sort((a, b) => b.last - a.last);
    res.json({ threads, email: addr, me });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
// Send an email to the client from the connected mailbox (a new email, or a reply in a thread).
app.post("/api/leads/:id/email", requireAuth, requireSection("leads"), async (req, res) => {
  try {
    const lead = (await pool.query("SELECT id, name, email FROM leads WHERE id = $1", [req.params.id])).rows[0];
    if (!lead) return res.status(404).json({ error: "Lead not found" });
    const to = String(req.body.to || lead.email || "").trim();
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) return res.status(400).json({ error: "That email address doesn't look right." });
    const subject = String(req.body.subject || "").trim().slice(0, 300), text = String(req.body.body || "").slice(0, 100000);
    if (!subject || !text.trim()) return res.status(400).json({ error: "Add a subject and a message." });
    const attachments = [];
    for (const a of (Array.isArray(req.body.attachments) ? req.body.attachments : []).slice(0, 5)) {
      const buf = Buffer.from(String(a.base64 || ""), "base64");
      if (!buf.length || buf.length > 15 * 1024 * 1024) continue;
      attachments.push({ filename: String(a.filename || "attachment").slice(0, 120), type: String(a.type || "application/octet-stream").slice(0, 100), content: buf });
    }
    const { email: me } = await gmailToken();
    const raw = gmailRaw({ from: `"Together, Out Loud" <${me}>`, to, subject, text, inReplyTo: req.body.inReplyTo || null, references: req.body.references ? `${req.body.references} ${req.body.inReplyTo || ""}`.trim() : null, attachments });
    const sent = await gmailApi("messages/send", { method: "POST", body: JSON.stringify(req.body.threadId ? { raw, threadId: String(req.body.threadId) } : { raw }) });
    logActivity(req, `Emailed ${lead.name} (${to}): ${subject}`, lead.id);
    res.json({ ok: true, id: sent.id, threadId: sent.threadId, from: me });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

app.post("/api/google-calendar/disconnect", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM google_calendar_auth WHERE id = $1", [GOOGLE_CALENDAR_AUTH_ROW_ID]);
  res.json({ ok: true });
});

// ---------- Google Analytics (GA4) — direct, free API access ----------
// Deliberately NOT routed through Windsor.ai (see fetchWebsiteTraffic below):
// this reuses the same Google Cloud OAuth app as Calendar above, just a
// different scope + its own token row, so it costs nothing.
app.get("/api/google-analytics/status", requireAuth, requireAdmin, async (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.json({ configured: false, connected: false });
  const row = (await pool.query("SELECT connected_by, connected_at, property_id, refresh_token FROM google_analytics_auth WHERE id = $1", [GOOGLE_ANALYTICS_AUTH_ROW_ID])).rows[0];
  res.json({ configured: true, connected: !!(row && row.refresh_token), connectedBy: row?.connected_by || null, connectedAt: row?.connected_at || null, propertyId: row?.property_id || null });
});

app.get("/api/google-analytics/connect", requireAuth, requireAdmin, (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(500).send("Google Analytics isn't configured yet — GOOGLE_CLIENT_ID is missing.");
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_ANALYTICS_REDIRECT_URI,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/analytics.readonly",
    access_type: "offline",
    prompt: "consent",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get("/api/google-analytics/callback", requireAuth, requireAdmin, async (req, res) => {
  const { code, error } = req.query;
  if (error) return res.redirect(`/?googleAnalytics=error&reason=${encodeURIComponent(error)}`);
  if (!code) return res.redirect(`/?googleAnalytics=error&reason=no_code`);
  try {
    const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_ANALYTICS_REDIRECT_URI, grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenResp.json();
    if (!tokenResp.ok || !tokenJson.refresh_token) {
      return res.redirect(`/?googleAnalytics=error&reason=${encodeURIComponent(tokenJson.error || "no_refresh_token")}`);
    }
    // Auto-discover the GA4 property so Ashwin doesn't have to hunt for the
    // numeric property ID himself — take the first property Google returns,
    // since togetheroutloud.in is the only site being tracked.
    let propertyId = null;
    try {
      const summaryResp = await fetch("https://analyticsadmin.googleapis.com/v1beta/accountSummaries", {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      const summaryJson = await summaryResp.json();
      const firstProperty = (summaryJson.accountSummaries || []).flatMap((a) => a.propertySummaries || [])[0];
      if (firstProperty) propertyId = firstProperty.property.replace("properties/", "");
    } catch (err) {
      console.error("GA4 property auto-discovery failed:", err.message);
    }
    const actor = await actorName(req.user);
    await pool.query(`
      INSERT INTO google_analytics_auth (id, access_token, refresh_token, expires_at, property_id, connected_by, connected_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (id) DO UPDATE SET access_token = $2, refresh_token = $3, expires_at = $4,
        property_id = COALESCE($5, google_analytics_auth.property_id), connected_by = $6, connected_at = $7
    `, [GOOGLE_ANALYTICS_AUTH_ROW_ID, tokenJson.access_token, tokenJson.refresh_token, Date.now() + tokenJson.expires_in * 1000, propertyId, actor, new Date().toISOString()]);
    res.redirect(propertyId ? `/?googleAnalytics=connected` : `/?googleAnalytics=connected_no_property`);
  } catch (err) {
    console.error("Google Analytics connect failed:", err.message);
    res.redirect(`/?googleAnalytics=error&reason=${encodeURIComponent(err.message)}`);
  }
});

app.post("/api/google-analytics/disconnect", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM google_analytics_auth WHERE id = $1", [GOOGLE_ANALYTICS_AUTH_ROW_ID]);
  res.json({ ok: true });
});

// Manual fallback for when auto-discovery (via the Analytics Admin API)
// comes back empty — usually because that API isn't enabled yet on the
// Google Cloud project, which is a separate switch from OAuth login working.
// The property ID is visible in Google Analytics itself (Admin > Property
// Settings) or, in this case, was already visible via Windsor's account picker.
app.patch("/api/google-analytics/property", requireAuth, requireAdmin, async (req, res) => {
  const { propertyId } = req.body;
  if (!propertyId || !/^\d+$/.test(String(propertyId).trim())) {
    const looksLikeMeasurementId = /^G-[A-Z0-9]+$/i.test(String(propertyId || "").trim());
    return res.status(400).json({ error: looksLikeMeasurementId
      ? "That G-… code is the Measurement ID. We need the numeric Property ID instead: in Google Analytics go to Admin (gear, bottom left) → Property settings → Property ID (a 9–10 digit number at the top right)."
      : "Enter the numeric GA4 Property ID (digits only) — find it in Google Analytics under Admin → Property settings." });
  }
  const result = await pool.query(
    "UPDATE google_analytics_auth SET property_id = $1 WHERE id = $2",
    [String(propertyId).trim(), GOOGLE_ANALYTICS_AUTH_ROW_ID]
  );
  if (result.rowCount === 0) return res.status(400).json({ error: "Not connected yet — connect first, then set the property ID." });
  websiteTrafficCache = { data: null, fetchedAt: 0 }; // force a fresh fetch with the new property
  res.json({ ok: true });
});

async function getGoogleAnalyticsAuth() {
  const row = (await pool.query("SELECT * FROM google_analytics_auth WHERE id = $1", [GOOGLE_ANALYTICS_AUTH_ROW_ID])).rows[0];
  if (!row || !row.refresh_token) return null;
  if (row.expires_at > Date.now() + 60000) return { accessToken: row.access_token, propertyId: row.property_id };
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: row.refresh_token, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  const json = await resp.json();
  if (!resp.ok) {
    // Google dropped the access: forget the tokens but keep the property ID, so reconnecting picks it straight back up.
    if (json.error === "invalid_grant") await pool.query("UPDATE google_analytics_auth SET access_token = '', refresh_token = '', expires_at = 0 WHERE id = $1", [GOOGLE_ANALYTICS_AUTH_ROW_ID]);
    throw new Error(`Google Analytics token refresh failed: ${json.error || resp.status}`);
  }
  await pool.query("UPDATE google_analytics_auth SET access_token = $1, expires_at = $2 WHERE id = $3",
    [json.access_token, Date.now() + json.expires_in * 1000, GOOGLE_ANALYTICS_AUTH_ROW_ID]);
  return { accessToken: json.access_token, propertyId: row.property_id };
}

// One-off backfill for events that were Confirmed/Completed before the sync
// was connected — normal syncing only fires on a stage change going forward,
// so anything already sitting in those stages needs this to catch up.
// Runs in the background (it can take well over the 20s request timeout when
// there are many events) — the page polls /backfill/status for progress.
let gcalBackfill = { running: false, total: 0, done: 0, created: 0, updated: 0, failed: 0, removed: 0, finishedAt: null };
// Google events the CRM made (description starts "Client: ", or tagged with the lead) that belong to no booked event:
// left over from a cancelled or deleted event, or a duplicate. Removing them puts them in Google Calendar's Bin.
async function removeStrayGoogleEvents() {
  const token = await getGoogleAccessToken().catch(() => null);
  if (!token) return 0;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const booked = (await pool.query("SELECT id, google_event_id FROM leads WHERE stage IN ('Confirmed', 'Completed', 'Tentative')")).rows;
  const keep = new Set(booked.flatMap((l) => [l.google_event_id, gcalEventId(l.id)].filter(Boolean)));
  const since = new Date(Date.now() - 400 * 86400000).toISOString();
  let page = "", removed = 0;
  do {
    const r = await fetch(`${GCAL_EVENTS}?maxResults=2500&timeMin=${encodeURIComponent(since)}${page ? "&pageToken=" + encodeURIComponent(page) : ""}`, { headers });
    const j = await r.json();
    if (!r.ok) throw new Error(`Listing failed: ${j.error?.message || r.status}`);
    for (const ev of j.items || []) {
      const ours = (ev.extendedProperties?.private?.tolLead) || (/^Client: /.test(ev.description || "") && / — /.test(ev.summary || "") && ev.start?.date);
      if (!ours || keep.has(ev.id)) continue;
      const d = await fetch(`${GCAL_EVENTS}/${encodeURIComponent(ev.id)}`, { method: "DELETE", headers });
      if (d.ok || d.status === 410) removed++;
    }
    page = j.nextPageToken || "";
  } while (page);
  return removed;
}
app.post("/api/google-calendar/backfill", requireAuth, requireAdmin, async (req, res) => {
  if (gcalBackfill.running) return res.json({ started: false, ...gcalBackfill });
  const leads = (await pool.query("SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed', 'Tentative') ORDER BY date ASC")).rows;
  gcalBackfill = { running: true, total: leads.length, done: 0, created: 0, updated: 0, failed: 0, removed: 0, finishedAt: null };
  res.json({ started: true, ...gcalBackfill });
  (async () => {
    const queue = leads.slice();
    const worker = async () => {
      while (queue.length) {
        const lead = queue.shift();
        const hadEventId = !!lead.google_event_id;
        try {
          await syncLeadToGoogleCalendar(lead);
          const after = (await pool.query("SELECT google_event_id FROM leads WHERE id = $1", [lead.id])).rows[0];
          if (after && after.google_event_id) { hadEventId ? gcalBackfill.updated++ : gcalBackfill.created++; }
          else gcalBackfill.failed++;
        } catch (err) {
          gcalBackfill.failed++;
        }
        gcalBackfill.done++;
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    try { gcalBackfill.removed = await removeStrayGoogleEvents(); } catch (err) { console.error("Google Calendar clean-up failed:", err.message); }
    gcalBackfill.running = false;
    gcalBackfill.finishedAt = new Date().toISOString();
  })().catch((err) => { console.error("Google Calendar backfill crashed:", err.message); gcalBackfill.running = false; });
});
app.get("/api/google-calendar/backfill/status", requireAuth, requireAdmin, (req, res) => res.json(gcalBackfill));

async function getGoogleAccessToken() {
  const row = (await pool.query("SELECT * FROM google_calendar_auth WHERE id = $1", [GOOGLE_CALENDAR_AUTH_ROW_ID])).rows[0];
  if (!row) return null;
  if (row.expires_at > Date.now() + 60000) return row.access_token;
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: row.refresh_token, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  const json = await resp.json();
  if (!resp.ok) {
    // Refresh token itself got revoked (e.g. Ashwin removed TOL's access in
    // his Google account) — clear the row so status shows "disconnected"
    // instead of silently failing forever.
    if (json.error === "invalid_grant") await pool.query("DELETE FROM google_calendar_auth WHERE id = $1", [GOOGLE_CALENDAR_AUTH_ROW_ID]);
    throw new Error(`Google token refresh failed: ${json.error || resp.status}`);
  }
  await pool.query("UPDATE google_calendar_auth SET access_token = $1, expires_at = $2 WHERE id = $3",
    [json.access_token, Date.now() + json.expires_in * 1000, GOOGLE_CALENDAR_AUTH_ROW_ID]);
  return json.access_token;
}

// Keeps one Google Calendar event per Confirmed/Completed lead in sync —
// creates it, updates it on further edits, and removes it if the lead moves
// away from those stages (e.g. cancelled). All-day event on the event date,
// since leads don't reliably have a specific start time.
// Saves of one lead can arrive close together; run them one after another so they can't each create an event.
const gcalQueue = new Map();
function syncLeadToGoogleCalendar(lead) {
  const prev = gcalQueue.get(lead.id) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const fresh = (await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0];
    return syncLeadToGoogleCalendarNow(fresh || { ...lead, stage: "Deleted" });
  });
  gcalQueue.set(lead.id, next);
  next.finally(() => { if (gcalQueue.get(lead.id) === next) gcalQueue.delete(lead.id); }).catch(() => {});
  return next;
}
// Each lead's Google event has a fixed id made from the lead id, so there is only ever one, and it can always be found again.
const gcalEventId = (leadId) => "tol" + String(leadId).toLowerCase().replace(/[^0-9a-v]/g, "");
const GCAL_EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
// Removes a lead's Google event(s). Returns false if Google refused, so the link is kept and the next sync tries again.
async function removeLeadFromGoogle(lead, headers) {
  let ok = true;
  for (const id of new Set([lead.google_event_id, gcalEventId(lead.id)].filter(Boolean))) {
    const r = await fetch(`${GCAL_EVENTS}/${encodeURIComponent(id)}`, { method: "DELETE", headers }).catch((err) => ({ ok: false, status: err.message }));
    if (!r.ok && r.status !== 404 && r.status !== 410) { ok = false; console.error("Google Calendar delete failed for lead", lead.id, ":", r.status); }
  }
  if (ok && lead.google_event_id && lead.stage !== "Deleted") await pool.query("UPDATE leads SET google_event_id = NULL WHERE id = $1", [lead.id]);
  return ok;
}
async function syncLeadToGoogleCalendarNow(lead) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return;
  let accessToken;
  try {
    accessToken = await getGoogleAccessToken();
  } catch (err) {
    console.error("Google Calendar sync skipped:", err.message);
    return;
  }
  if (!accessToken) return; // not connected — nothing to do

  // Tentative bookings get a soft block: grey, marked Tentative, and shown as "free" so they don't block the day.
  const isSoft = lead.stage === "Tentative";
  const isBooked = isSoft || lead.stage === "Confirmed" || lead.stage === "Completed";
  const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };

  if (!isBooked) {
    // Not only when a link is saved: an event can exist under the fixed id even if the link was lost.
    if (lead.google_event_id || lead.cancelled_at || lead.stage === "Cancelled" || lead.stage === "Deleted") await removeLeadFromGoogle(lead, headers);
    return;
  }

  if (!lead.date) return;
  const nextDay = new Date(lead.date + "T00:00:00Z");
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const RATE_INCLUSION_LABELS = { travel: "Travel", local_transfers: "Local transfers", hotel: "Hotel / accommodation", food: "Food" };
  let inclusionsText = null;
  if (lead.rate_inclusions !== null && lead.rate_inclusions !== undefined) {
    let list = [];
    try { list = JSON.parse(lead.rate_inclusions) || []; } catch { list = []; }
    inclusionsText = list.length > 0
      ? `Includes: ${list.map((id) => RATE_INCLUSION_LABELS[id] || id).join(", ")}`
      : "Billed separately — travel, stay & food not included";
  }
  const descriptionLines = [
    `Client: ${lead.name}`,
    lead.phone ? `Phone: ${lead.phone}` : null,
    (lead.final_amount || lead.quote_amount) ? `Amount: ₹${Number(lead.final_amount || lead.quote_amount).toLocaleString("en-IN")}` : null,
    inclusionsText,
    lead.rate_note ? `Note: ${lead.rate_note}` : null,
    lead.notes ? `Notes: ${lead.notes}` : null,
    isSoft ? "⏳ Tentative — soft block, not confirmed yet" : null,
  ].filter(Boolean);
  const body = {
    summary: `${isSoft ? "⏳ Tentative · " : ""}${lead.city || "Unknown city"} — ${packageName(lead.event_type)}`,
    location: [lead.venue, lead.city, lead.state].filter(Boolean).join(", "),
    description: descriptionLines.join("\n"),
    start: { date: lead.date },
    end: { date: nextDay.toISOString().slice(0, 10) },
    status: "confirmed", // brings back an event Google still holds as deleted (e.g. a cancelled event that's on again)
    extendedProperties: { private: { tolLead: String(lead.id) } },
    colorId: isSoft ? "8" : null, // 8 = grey; null puts a confirmed event back to the calendar's own colour
    transparency: isSoft ? "transparent" : "opaque",
  };

  try {
    if (lead.google_event_id) {
      const resp = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${lead.google_event_id}`, {
        method: "PATCH", headers, body: JSON.stringify(body),
      });
      if (resp.status === 404) {
        // Someone deleted it directly in Google Calendar — recreate rather than error out.
        lead.google_event_id = null;
      } else if (!resp.ok) {
        throw new Error(`Update failed: ${resp.status}`);
      } else {
        return;
      }
    }
    const fixedId = gcalEventId(lead.id);
    let createResp = await fetch(GCAL_EVENTS, { method: "POST", headers, body: JSON.stringify({ ...body, id: fixedId }) });
    if (createResp.status === 409) createResp = await fetch(`${GCAL_EVENTS}/${fixedId}`, { method: "PATCH", headers, body: JSON.stringify(body) }); // already there
    const createJson = await createResp.json();
    if (!createResp.ok) throw new Error(`Create failed: ${createJson.error?.message || createResp.status}`);
    await pool.query("UPDATE leads SET google_event_id = $1 WHERE id = $2", [createJson.id, lead.id]);
  } catch (err) {
    console.error("Google Calendar sync failed for lead", lead.id, ":", err.message);
  }
}

// ---------- Push notifications (new-query alerts to the home-screen PWA) ----------
// iOS 16.4+ supports Web Push for Safari PWAs added to the home screen (not
// in a regular Safari tab), which is how Ashwin/Prakriti use this app.
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:togetheroutloudclub@gmail.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

app.get("/api/push/vapid-public-key", requireAuth, (req, res) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY || null });
});

app.post("/api/push/subscribe", requireAuth, async (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) return res.status(400).json({ error: "Invalid subscription" });
  await pool.query(
    `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = $2, p256dh = $4, auth = $5`,
    [uuid(), req.user.id, endpoint, keys.p256dh, keys.auth, new Date().toISOString()]
  );
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", requireAuth, async (req, res) => {
  const { endpoint } = req.body || {};
  if (endpoint) await pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
  res.json({ ok: true });
});

// Sends to every registered subscription (any logged-in user who's opted in
// on their device) — a new-query alert carries no financial/fee data, so
// there's no role-visibility reason to restrict it to admins only.
async function sendPushToAll(title, body, url = "/login", { adminOnly = false } = {}) {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;
  const { rows } = adminOnly
    ? (await pool.query(`SELECT push_subscriptions.* FROM push_subscriptions JOIN users ON users.id = push_subscriptions.user_id WHERE users.access_level = 'admin'`))
    // Everyone except artist-only logins: a new-query alert names a client, which artists never see.
    : (await pool.query(`SELECT push_subscriptions.* FROM push_subscriptions JOIN users ON users.id = push_subscriptions.user_id WHERE users.access_level <> 'performer'`));
  if (rows.length === 0) return;
  const payload = JSON.stringify({ title, body, url });
  await Promise.all(rows.map(async (sub) => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
    } catch (err) {
      // 404/410 means the subscription is gone (uninstalled, permission revoked, etc.) — clean it up.
      if (err.statusCode === 404 || err.statusCode === 410) {
        await pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [sub.endpoint]);
      } else {
        console.error("Push send failed:", err.message);
      }
    }
  }));
}

// An artist's in-app update, plus a phone push to that artist's own devices (if they've turned notifications on),
// plus an email (batched, see queueTeamEmail).
async function addTeamNotification(teamId, message, createdAt) {
  await pool.query("INSERT INTO notifications (id, team_id, message, created_at) VALUES ($1, $2, $3, $4)", [uuid(), teamId, message, createdAt || new Date().toISOString()]);
  sendPushToTeam(teamId, "Together, Out Loud", message).catch((e) => console.error("Artist push failed (not fatal):", e.message));
  queueTeamEmail(teamId, message);
}

// ---------- Email to people outside the office (team members, registrants) ----------
// From the connected Gmail when there is one (Settings → Connections & data), else Resend/SMTP if configured, else nothing.
const SITE = process.env.PUBLIC_SITE_URL || "https://www.togetheroutloud.in";
const plainText = (t) => String(t || "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const looksLikeEmail = (v) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(String(v || "").trim());
async function sendOutsideEmail({ to, subject, text }) {
  if (!looksLikeEmail(to)) return false;
  // Local testing only: write the email to a file instead of sending it.
  if (process.env.EMAIL_DRYRUN_FILE) { require("fs").appendFileSync(process.env.EMAIL_DRYRUN_FILE, `TO: ${to}\nSUBJECT: ${subject}\n${text}\n=====\n`); return "dryrun"; }
  const hasGmail = (await pool.query("SELECT 1 FROM gmail_auth WHERE id = $1", [GMAIL_ROW]).catch(() => ({ rows: [] }))).rows[0];
  if (hasGmail) {
    try {
      const { email: me } = await gmailToken();
      await gmailApi("messages/send", { method: "POST", body: JSON.stringify({ raw: gmailRaw({ from: `"Together, Out Loud" <${me}>`, to, subject, text }) }) });
      return "gmail";
    } catch (e) { console.error("Team email via Gmail failed:", e.message); }
  }
  if (process.env.RESEND_API_KEY || getMailTransport()) { await sendMailSmart({ to, subject, text }); return "mail"; }
  return false;
}
async function teamEmailsOn() {
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = 'team_emails'").catch(() => ({ rows: [] }))).rows[0];
  return !r || r.template !== "off";
}
// Several updates for one person within a few minutes (an event with its travel, a trip of several legs) go out as one email.
// Chat messages are left out: those are conversations, answered in the app.
const TEAM_EMAIL_WAIT_MS = Number(process.env.TEAM_EMAIL_WAIT_MS) || 3 * 60 * 1000;
const teamEmailQueue = new Map();
function queueTeamEmail(teamId, message) {
  if (!teamId || /^\s*💬/.test(String(message))) return;
  const q = teamEmailQueue.get(teamId) || { msgs: [], timer: null };
  if (!q.msgs.includes(message)) q.msgs.push(message);
  if (!q.timer) q.timer = setTimeout(() => { teamEmailQueue.delete(teamId); sendTeamEmail(teamId, q.msgs).catch((e) => console.error("Team email failed (not fatal):", e.message)); }, TEAM_EMAIL_WAIT_MS);
  teamEmailQueue.set(teamId, q);
}
async function sendTeamEmail(teamId, msgs) {
  if (!msgs.length || !(await teamEmailsOn())) return;
  const m = (await pool.query("SELECT name, email, portal_token FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m || !looksLikeEmail(m.email)) return;
  const first = String(m.name || "").trim().split(/\s+/)[0] || "there";
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const lines = msgs.map((x) => plainText(x).trim().replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) => `${Number(d)} ${MON[Number(mo) - 1] || mo} ${y}`));
  const subject = lines.length === 1 ? `Together, Out Loud — ${lines[0].replace(/\s+/g, " ").slice(0, 90)}${lines[0].length > 90 ? "…" : ""}` : `Together, Out Loud — ${lines.length} updates for you`;
  const link = m.portal_token ? `${SITE}/me/${m.portal_token}` : `${SITE}/login`;
  const text = [`Hi ${first},`, "", lines.length === 1 ? lines[0] : lines.map((l) => "• " + l).join("\n\n"), "",
    `See the details, travel and your events here: ${link}`, "", "Team TOL", "Together, Out Loud",
    "", "(This is an automatic update. If you have a question, reply to this email or message us in the app.)"].join("\n");
  await sendOutsideEmail({ to: m.email.trim(), subject, text });
}
// Travel notices: an identical message to the same person within the hour is sent once (a trip of several legs would otherwise repeat it).
async function addTravelNotification(teamId, message, createdAt) {
  const since = new Date(Date.now() - 3600e3).toISOString();
  const dup = (await pool.query("SELECT 1 FROM notifications WHERE team_id = $1 AND message = $2 AND created_at >= $3 LIMIT 1", [teamId, message, since])).rows[0];
  if (dup) return;
  return addTeamNotification(teamId, message, createdAt);
}
// Push to one artist's own phones only (their subscriptions are tied to their login).
async function sendPushToTeam(teamId, title, body, url = "/login") {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !teamId) return;
  const { rows } = await pool.query(`SELECT push_subscriptions.* FROM push_subscriptions JOIN users ON users.id = push_subscriptions.user_id WHERE users.team_id = $1`, [teamId]);
  const payload = JSON.stringify({ title, body, url });
  await Promise.all(rows.map(async (sub) => {
    try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload); }
    catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) await pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [sub.endpoint]);
      else console.error("Push send failed:", err.message);
    }
  }));
}
async function notifyNewQuery(lead) {
  await sendPushToAll("New query received", `${lead.name} — ${packageName(lead.event_type)} in ${lead.city || "?"}`, "/login");
}


// Internal-only (unlike Instagram stats above, which feed the public site) —
// this powers a Dashboard card so Ashwin/Prakriti can see visits and traffic
// sources without leaving the CRM to check analytics.google.com. Cached for
// an hour since GA4 itself only settles data every few hours anyway.
let websiteTrafficCache = { data: null, fetchedAt: 0 };
const WEBSITE_TRAFFIC_TTL_MS = 60 * 60 * 1000; // 1 hour

// Windsor.ai's GA4 connector can return the date dimension as either
// "YYYY-MM-DD" or the raw GA4 "YYYYMMDD" — normalize once here so nothing
// downstream has to guess the format (a previous mismatch here caused dates
// to render as NaN in the dashboard chart).
function normalizeTrafficDate(d) {
  const s = String(d || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return s;
}

// Reads GA4 directly via Google's own free Analytics Data API — not through
// Windsor.ai. Windsor's free plan caps out at 1 connected source, and
// Instagram already uses that slot for the live site stats, so GA4 needed
// its own free path rather than competing for that slot (or paying Windsor).
async function fetchWebsiteTraffic() {
  const auth = await getGoogleAnalyticsAuth();
  if (!auth) return { notConnected: true };
  if (!auth.propertyId) return { notConnected: true, noProperty: true };
  const { accessToken, propertyId } = auth;
  const runReport = (body) => fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const [byDayResp, byChannelResp] = await Promise.all([
    runReport({
      dateRanges: [{ startDate: "30daysAgo", endDate: "today" }],
      dimensions: [{ name: "date" }],
      metrics: [{ name: "sessions" }, { name: "activeUsers" }, { name: "screenPageViews" }],
      orderBys: [{ dimension: { dimensionName: "date" } }],
    }),
    runReport({
      dateRanges: [{ startDate: "30daysAgo", endDate: "today" }],
      dimensions: [{ name: "sessionDefaultChannelGroup" }],
      metrics: [{ name: "sessions" }],
      orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
    }),
  ]);
  if (!byDayResp.ok) throw new Error(`GA4 returned ${byDayResp.status}`);
  if (!byChannelResp.ok) throw new Error(`GA4 returned ${byChannelResp.status}`);
  const byDayJson = await byDayResp.json();
  const byChannelJson = await byChannelResp.json();
  const byDay = (byDayJson.rows || [])
    .map((r) => ({
      date: normalizeTrafficDate(r.dimensionValues[0].value),
      sessions: Number(r.metricValues[0].value) || 0,
      activeUsers: Number(r.metricValues[1].value) || 0,
      pageViews: Number(r.metricValues[2].value) || 0,
    }))
    .sort((a, b) => (a.date > b.date ? 1 : -1));
  const byChannel = (byChannelJson.rows || [])
    .map((r) => ({ channel: r.dimensionValues[0].value || "Unassigned", sessions: Number(r.metricValues[0].value) || 0 }))
    .sort((a, b) => b.sessions - a.sessions);
  const totalSessions = byDay.reduce((s, d) => s + d.sessions, 0);
  const totalUsers = byDay.reduce((s, d) => s + d.activeUsers, 0);
  const totalPageViews = byDay.reduce((s, d) => s + d.pageViews, 0);
  return { byDay, byChannel, totalSessions, totalUsers, totalPageViews };
}

app.get("/api/website-traffic", requireAuth, requireAdmin, async (req, res) => {
  const isFresh = websiteTrafficCache.data && (Date.now() - websiteTrafficCache.fetchedAt) < WEBSITE_TRAFFIC_TTL_MS;
  if (isFresh) return res.json(websiteTrafficCache.data);
  if (websiteTrafficCache.data) { // show the last figures now, fetch fresh ones behind the scenes
    if (!websiteTrafficCache.busy) {
      websiteTrafficCache.busy = true;
      fetchWebsiteTraffic().then((t) => { if (t && !t.notConnected) websiteTrafficCache = { data: t, fetchedAt: Date.now() }; else websiteTrafficCache.busy = false; })
        .catch((err) => { websiteTrafficCache.busy = false; console.error("Website traffic refresh failed:", err.message); });
    }
    return res.json(websiteTrafficCache.data);
  }
  try {
    const traffic = await fetchWebsiteTraffic();
    if (traffic && !traffic.notConnected) {
      websiteTrafficCache = { data: traffic, fetchedAt: Date.now() };
      return res.json(traffic);
    }
    if (traffic && traffic.notConnected) return res.json(traffic);
    return res.json(websiteTrafficCache.data || { byDay: [], byChannel: [], totalSessions: 0, totalUsers: 0, totalPageViews: 0, unavailable: true });
  } catch (err) {
    console.error("Website traffic fetch failed:", err.message);
    return res.json(websiteTrafficCache.data || { byDay: [], byChannel: [], totalSessions: 0, totalUsers: 0, totalPageViews: 0, unavailable: true });
  }
});

app.get("/api/public/upcoming-events", async (req, res) => {
  const today = todayIST();
  const { rows } = await pool.query(`
    SELECT date, city, event_type, occasion, slot, event_time FROM leads
    WHERE stage = 'Confirmed' AND date >= $1
    ORDER BY date ASC, event_time ASC NULLS LAST LIMIT 30
  `, [today]);
  res.json({
    events: rows.map((r) => ({
      date: r.date, city: r.city, occasion: r.occasion,
      packageName: packageName(r.event_type),
      slot: slotOfLead(r) || null,
    })),
    totalCount: rows.length,
  });
});

// ---------- Website content management (CMS for the public marketing site) ----------
const SITE_CONTENT_KEYS = ["faqs", "testimonials", "press", "team", "cities", "countries", "services", "hero_banners", "stats_override", "contact", "reels"];
const SITE_CONTENT_DEFAULTS = {
  faqs: [], testimonials: [], press: [], team: [], cities: [], countries: [], services: [], hero_banners: [], stats_override: {},
  // Public contact numbers shown on the website; WhatsApp defaults to the number the site always used.
  contact: { phone: "", whatsapp: "919832302001" },
  // Instagram reels picked in CRM → Website: pheras = shown on /musical-pheras (links), hidden = never shown anywhere (e.g. trial reels).
  reels: { pheras: [], jam: [], hidden: [] },
};

// Public — powers the marketing site. Anonymous visitors read this.
// ---------- Wedding Dates (Panchang): Hindu vivah muhurat dates, for planning the calendar and rates ----------
const { PANCHANG_SEED, PANCHANG_BLOCKS, PANCHANG_DATA_RANGE } = require("./panchang-data");
let panchangSeedPromise = null;
function ensurePanchangSeeded() {
  if (!panchangSeedPromise) {
    panchangSeedPromise = (async () => {
      const flag = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'panchang_seed_v1'")).rows[0];
      if (flag) return;
      const now = new Date().toISOString();
      for (const d of PANCHANG_SEED) {
        await pool.query("INSERT INTO panchang_dates (date, note, source, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT (date) DO NOTHING", [d.date, d.note || null, d.source || null, now]);
      }
      await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('panchang_seed_v1', '1', $1) ON CONFLICT (key) DO NOTHING", [now]);
    })().catch((e) => { panchangSeedPromise = null; throw e; });
  }
  return panchangSeedPromise;
}
app.get("/api/panchang", requireAuth, requireSection("leads"), async (req, res) => {
  await ensurePanchangSeeded();
  const dates = (await pool.query("SELECT date, note, source FROM panchang_dates ORDER BY date")).rows;
  res.json({ dates, blocks: PANCHANG_BLOCKS, range: PANCHANG_DATA_RANGE, canEdit: req.user.access_level === "admin" });
});
app.put("/api/panchang/dates/:date", requireAuth, requireAdmin, async (req, res) => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z"))) return res.status(400).json({ error: "Invalid date" });
  const note = String((req.body || {}).note || "").trim().slice(0, 300) || null;
  await pool.query(`INSERT INTO panchang_dates (date, note, source, created_at) VALUES ($1,$2,'Added in CRM',$3)
    ON CONFLICT (date) DO UPDATE SET note = EXCLUDED.note`, [date, note, new Date().toISOString()]);
  logActivity(req, `Marked ${date} as a wedding muhurat date`, null);
  res.json({ ok: true });
});
app.delete("/api/panchang/dates/:date", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM panchang_dates WHERE date = $1", [String(req.params.date)]);
  logActivity(req, `Removed ${req.params.date} from wedding muhurat dates`, null);
  res.json({ ok: true });
});

// ---------- Hot dates: coming dates many people ask for, where we don't lower our price (hot-dates.js) ----------
async function studyHotDates() {
  await ensurePanchangSeeded();
  const [leads, muhurat, saved] = await Promise.all([
    pool.query("SELECT id, name, phone, whatsapp_number, date, alt_date, stage, created_at FROM leads"),
    pool.query("SELECT date FROM panchang_dates"),
    pool.query("SELECT date, level, pin, told_at FROM hot_dates"),
  ]);
  const pins = {};
  saved.rows.forEach((r) => { if (r.pin) pins[r.date] = r.pin; });
  const today = FollowPlan.ymd(new Date().toISOString());
  return { ...studyDates({ leads: leads.rows, muhurat: muhurat.rows.map((r) => r.date), pins, today }), saved: saved.rows };
}
app.get("/api/hot-dates", requireAuth, requireAnySection(["leads", "quotation"]), async (req, res) => {
  const { dates, study } = await studyHotDates();
  res.json({ dates, study });
});
app.put("/api/hot-dates/:date", requireAuth, requireAdmin, async (req, res) => {
  const date = String(req.params.date), pin = (req.body || {}).pin || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z"))) return res.status(400).json({ error: "Invalid date" });
  if (![null, "hot", "normal"].includes(pin)) return res.status(400).json({ error: "Choose hot, normal or automatic" });
  const now = new Date().toISOString();
  await pool.query(`INSERT INTO hot_dates (date, pin, updated_at) VALUES ($1,$2,$3)
    ON CONFLICT (date) DO UPDATE SET pin = EXCLUDED.pin, updated_at = EXCLUDED.updated_at`, [date, pin, now]);
  logActivity(req, pin === "hot" ? `Marked ${date} as a hot date` : pin === "normal" ? `Marked ${date} as not a hot date` : `Set ${date} back to automatic demand`, null);
  res.json({ ok: true });
});
// Every hour: note each date's level and tell the admins, once per date, when one turns hot. The first run only notes them.
async function watchHotDates() {
  try {
    const { dates, saved } = await studyHotDates();
    const was = new Map(saved.map((r) => [r.date, r])), first = !saved.some((r) => r.level || r.told_at);
    const now = new Date().toISOString(), fresh = [];
    for (const d of dates) {
      const old = was.get(d.date), tell = d.level === "hot" && !(old && old.told_at);
      if (tell && !first && d.pin !== "hot" && !d.booked) fresh.push(d);
      if (!old || old.level !== d.level || tell) await pool.query(`INSERT INTO hot_dates (date, level, told_at, updated_at) VALUES ($1,$2,$3,$4)
        ON CONFLICT (date) DO UPDATE SET level = EXCLUDED.level, told_at = COALESCE(hot_dates.told_at, EXCLUDED.told_at), updated_at = EXCLUDED.updated_at`, [d.date, d.level, tell ? now : null, now]);
    }
    const seen = new Set(dates.map((d) => d.date));
    for (const r of saved) if (r.level && !seen.has(r.date)) await pool.query("UPDATE hot_dates SET level = NULL, updated_at = $2 WHERE date = $1", [r.date, now]);
    if (fresh.length) {
      const day = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
      await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
        [uuid(), `🔥 ${fresh.map((d) => `${day(d.date)} (${d.people} people asked)`).join(", ")} ${fresh.length > 1 ? "are now hot dates" : "is now a hot date"}. Hold your price.`, now]);
    }
  } catch (err) { console.error("Hot dates check failed (not fatal):", err.message); }
}

app.get("/api/public/site-content/:key", async (req, res) => {
  const { key } = req.params;
  if (!SITE_CONTENT_KEYS.includes(key)) return res.status(404).json({ error: "Unknown content key" });
  const row = (await pool.query("SELECT value FROM site_content WHERE key = $1", [key])).rows[0];
  res.json(row ? row.value : SITE_CONTENT_DEFAULTS[key]);
});

// Admin — loads every block at once for the "Website" tab.
app.get("/api/site-content", requireAuth, requireAdmin, async (req, res) => {
  const rows = (await pool.query("SELECT key, value FROM site_content")).rows;
  const byKey = {};
  rows.forEach((r) => (byKey[r.key] = r.value));
  const result = {};
  SITE_CONTENT_KEYS.forEach((k) => (result[k] = byKey[k] !== undefined ? byKey[k] : SITE_CONTENT_DEFAULTS[k]));
  res.json(result);
});

// Real geocoding via OpenStreetMap's free Nominatim service — so any city
// name an admin types gets its actual coordinates looked up automatically,
// instead of relying on a hand-maintained list of known cities.
app.get("/api/geocode-city", requireAuth, requireAdmin, async (req, res) => {
  const { name } = req.query;
  if (!name) return res.status(400).json({ error: "name is required" });
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(name)}&format=json&limit=1`;
    const resp = await fetch(url, { headers: { "User-Agent": "TogetherOutLoudWebsite/1.0 (togetheroutloudclub@gmail.com)" } });
    if (!resp.ok) throw new Error(`Nominatim returned ${resp.status}`);
    const results = await resp.json();
    if (!results.length) return res.json({ found: false });
    res.json({ found: true, lat: Number(results[0].lat), lng: Number(results[0].lon), displayName: results[0].display_name });
  } catch (err) {
    console.error("Geocoding failed for", name, ":", err.message);
    res.json({ found: false });
  }
});

// ---------- Real event locations (feeds the public global map — free, self-hosted) ----------
// Nominatim's usage policy caps free requests at ~1/sec, so lookups for new
// city names are serialized through this single promise chain rather than
// fired in parallel; already-cached cities (the common case after the first
// run) skip the network call entirely and cost nothing.
let geocodeQueue = Promise.resolve();
async function geocodeCityCached(cityRaw) {
  const key = String(cityRaw || "").trim().toLowerCase();
  if (!key) return null;
  const cached = (await pool.query("SELECT * FROM city_geocode_cache WHERE city_key = $1", [key])).rows[0];
  if (cached) return cached.found ? cached : null;
  geocodeQueue = geocodeQueue.then(() => new Promise((r) => setTimeout(r, 1100)));
  await geocodeQueue;
  try {
    // accept-language=en so the country name always comes back in English
    // (e.g. "Nepal" not "नेपाल") — without it Nominatim's language depends on
    // server config, which was silently breaking country-based dedup/flagging
    // for at least one city.
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(cityRaw)}&format=jsonv2&addressdetails=1&accept-language=en&limit=1`;
    const resp = await fetch(url, { headers: { "User-Agent": "TogetherOutLoudWebsite/1.0 (togetheroutloudclub@gmail.com)" } });
    if (!resp.ok) throw new Error(`Nominatim returned ${resp.status}`);
    const results = await resp.json();
    const hit = results[0];
    // Fall back to the last comma-separated part of display_name on the rare
    // result that has no structured address.country (e.g. some admin-area
    // matches) — better than silently dropping the country and breaking
    // dedup against a manually-added country highlight.
    const fallbackCountry = hit?.display_name ? hit.display_name.split(",").pop().trim() : null;
    const row = hit
      ? { lat: Number(hit.lat), lng: Number(hit.lon), country: hit.address?.country || fallbackCountry || null, display_name: hit.display_name, found: 1 }
      : { lat: null, lng: null, country: null, display_name: null, found: 0 };
    await pool.query(`
      INSERT INTO city_geocode_cache (city_key, lat, lng, country, display_name, found, resolved_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (city_key) DO UPDATE SET lat = $2, lng = $3, country = $4, display_name = $5, found = $6, resolved_at = $7
    `, [key, row.lat, row.lng, row.country, row.display_name, row.found, new Date().toISOString()]);
    return row.found ? row : null;
  } catch (err) {
    console.error("Geocoding failed for", cityRaw, ":", err.message);
    return null; // leave uncached so it's retried on a future call, not stuck as a permanent miss
  }
}

let eventLocationsCache = { data: null, fetchedAt: 0 };
const EVENT_LOCATIONS_TTL_MS = 60 * 60 * 1000; // 1 hour

// Builds the map data from scratch (real bookings + manual cities/countries,
// each city geocoded and cached). This is slow the first time any given city
// needs geocoding — serially rate-limited to ~1/1.1s against Nominatim — so
// it's called both by the public route below (cache-first) and once at
// server startup (see ready.then(...) further down) to pre-warm the cache in
// the background. Without that warm-up, a cold cache (e.g. right after a
// migration clears it) means the first visitor's browser can time out
// waiting on this and the map silently never appears, even though the data
// finishes resolving successfully moments later.
async function buildEventLocationsData() {
  const { rows } = await pool.query(`
    SELECT city, COUNT(*) AS count FROM leads
    WHERE stage IN ('Confirmed', 'Completed') AND city IS NOT NULL AND TRIM(city) != ''
    GROUP BY city
  `);
  const markers = [];
  const countries = new Set();
  const existingCities = new Set();
  for (const r of rows) {
    const geo = await geocodeCityCached(r.city);
    if (!geo) continue; // unresolved city — will retry on the next cache miss, doesn't block the rest
    markers.push({ city: r.city, lat: geo.lat, lng: geo.lng, country: geo.country, count: Number(r.count) });
    existingCities.add(r.city.trim().toLowerCase());
    if (geo.country) countries.add(geo.country);
  }
  // Manual additional cities (events that happened but have no confirmed-
  // lead record with that city on file, e.g. Surat) — admin-editable via
  // the "Additional cities" card in Settings. Entries may be a plain
  // string or a legacy { name, lat, lng } object from before this reused
  // an older editor; either way the name is re-geocoded here for a
  // consistent, cached source of truth rather than trusting stored coords.
  const manualCitiesRow = (await pool.query("SELECT value FROM site_content WHERE key = 'cities'")).rows[0];
  const manualCities = Array.isArray(manualCitiesRow?.value) ? manualCitiesRow.value : [];
  for (const entry of manualCities) {
    const name = typeof entry === "string" ? entry : entry?.name;
    if (!name || existingCities.has(name.trim().toLowerCase())) continue; // don't double-plot a city already covered by real bookings
    const geo = await geocodeCityCached(name);
    if (!geo) continue;
    markers.push({ city: name, lat: geo.lat, lng: geo.lng, country: geo.country, count: 0 });
    existingCities.add(name.trim().toLowerCase());
    if (geo.country) countries.add(geo.country);
  }
  // Manual international highlights (e.g. shows that predate the CRM and
  // have no confirmed-lead record with a city) — admin-editable via the
  // "International highlights" card in Settings, plotted at country level
  // since there's no specific city on file for these.
  const manualCountriesRow = (await pool.query("SELECT value FROM site_content WHERE key = 'countries'")).rows[0];
  const manualCountries = Array.isArray(manualCountriesRow?.value) ? manualCountriesRow.value : [];
  const existingCountries = new Set(markers.map((m) => (m.country || "").trim().toLowerCase()).filter(Boolean));
  for (const name of manualCountries) {
    if (!name || existingCountries.has(name.trim().toLowerCase())) continue; // don't double-plot a country already covered by real bookings
    const geo = await geocodeCityCached(name);
    if (!geo) continue;
    markers.push({ city: name, lat: geo.lat, lng: geo.lng, country: geo.country || name, count: 0 });
    countries.add(geo.country || name);
  }
  // Collapse near-duplicate markers that are really the same place but got
  // there under different spellings (e.g. the same city typed with extra
  // whitespace across two leads, or "Jorhat" vs "Jorhat, Assam") — grouped
  // by rounded coordinates (~1km) rather than by the raw text, since that
  // text is whatever each lead happened to have typed.
  const mergedByLocation = new Map();
  for (const m of markers) {
    const roundKey = `${m.lat.toFixed(2)},${m.lng.toFixed(2)}`;
    const existing = mergedByLocation.get(roundKey);
    if (!existing) {
      mergedByLocation.set(roundKey, { ...m });
    } else {
      existing.count += m.count;
      if (m.city.length < existing.city.length) existing.city = m.city; // prefer the plainer label
      if (!existing.country && m.country) existing.country = m.country;
    }
  }
  const mergedMarkers = [...mergedByLocation.values()];
  const intlCountries = [...countries].filter((c) => c !== "India").sort();
  return {
    markers: mergedMarkers,
    distinctCities: mergedMarkers.length,
    distinctCountries: countries.size,
    internationalCountries: intlCountries,
  };
}

// Public — drives the global map on the marketing site with real booking
// data (confirmed/completed events), not a manually-curated list, so it
// updates itself as events close and never goes stale.
app.get("/api/public/event-locations", async (req, res) => {
  const isFresh = eventLocationsCache.data && (Date.now() - eventLocationsCache.fetchedAt) < EVENT_LOCATIONS_TTL_MS;
  if (isFresh) return res.json(eventLocationsCache.data);
  try {
    const data = await buildEventLocationsData();
    eventLocationsCache = { data, fetchedAt: Date.now() };
    res.json(data);
  } catch (err) {
    console.error("Event locations fetch failed:", err.message);
    res.json(eventLocationsCache.data || { markers: [], distinctCities: 0, distinctCountries: 0 });
  }
});

app.put("/api/site-content/:key", requireAuth, requireAdmin, async (req, res) => {
  const { key } = req.params;
  if (!SITE_CONTENT_KEYS.includes(key)) return res.status(404).json({ error: "Unknown content key" });
  let { value } = req.body;
  if (key === "contact") {
    // Keep digits only (a leading + is dropped); a bare 10-digit Indian number gets the 91 prefix.
    const clean = (v) => waDigits(v);
    const phone = clean(value && value.phone), whatsapp = clean(value && value.whatsapp);
    for (const [label, n] of [["Phone", phone], ["WhatsApp", whatsapp]]) {
      if (n && (n.length < 10 || n.length > 15)) return res.status(400).json({ error: `${label} number doesn't look right — enter 10 digits, or the full number with country code.` });
    }
    value = { phone, whatsapp };
  }
  if (key === "reels") {
    const links = (a) => [...new Set((Array.isArray(a) ? a : []).map((x) => String(x || "").trim()).filter((x) => /^https:\/\/www\.instagram\.com\/(reel|p)\/[\w-]+\/?$/.test(x)))].slice(0, 300);
    value = { pheras: links(value && value.pheras), jam: links(value && value.jam), hidden: links(value && value.hidden) };
  }
  await pool.query(`
    INSERT INTO site_content (key, value, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3
  `, [key, JSON.stringify(value), new Date().toISOString()]);
  logActivity(req, `Updated website content: ${key}`, null);
  res.json({ ok: true });
});

// ---------- Website gallery (images stored in Postgres — see documents note on why) ----------
app.get("/api/public/gallery", async (req, res) => {
  const { rows } = await pool.query("SELECT id, caption, sort_order FROM site_gallery_images WHERE category = 'gallery' ORDER BY sort_order ASC, uploaded_at ASC");
  res.json(rows.map((r) => ({ id: r.id, caption: r.caption, url: `/api/public/gallery/${r.id}/file` })));
});

// Press clippings — same storage, different category, so they show in the
// Press section's image strip instead of the general Gallery.
app.get("/api/public/press-images", async (req, res) => {
  const { rows } = await pool.query("SELECT id, caption, sort_order FROM site_gallery_images WHERE category = 'press' ORDER BY sort_order ASC, uploaded_at ASC");
  res.json(rows.map((r) => ({ id: r.id, caption: r.caption, url: `/api/public/gallery/${r.id}/file` })));
});

app.get("/api/public/gallery/:id/file", async (req, res) => {
  const row = (await pool.query("SELECT mime_type, file_data FROM site_gallery_images WHERE id = $1", [req.params.id])).rows[0];
  if (!row || !row.file_data) return res.status(404).send("Not found");
  res.setHeader("Content-Type", row.mime_type || "image/jpeg");
  res.send(row.file_data);
});

app.get("/api/gallery", requireAuth, requireAdmin, async (req, res) => {
  const { category } = req.query;
  const { rows } = category
    ? await pool.query("SELECT id, caption, sort_order, uploaded_at, category FROM site_gallery_images WHERE category = $1 ORDER BY sort_order ASC, uploaded_at ASC", [category])
    : await pool.query("SELECT id, caption, sort_order, uploaded_at, category FROM site_gallery_images ORDER BY sort_order ASC, uploaded_at ASC");
  res.json(rows.map((r) => ({ ...r, url: `/api/public/gallery/${r.id}/file` })));
});

app.post("/api/gallery", requireAuth, requireAdmin, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const category = req.body.category === "press" ? "press" : "gallery";
  const id = uuid();
  const maxOrder = (await pool.query("SELECT COALESCE(MAX(sort_order), 0) AS m FROM site_gallery_images WHERE category = $1", [category])).rows[0].m;
  await pool.query(`
    INSERT INTO site_gallery_images (id, caption, mime_type, file_data, sort_order, uploaded_at, category)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [id, req.body.caption || null, req.file.mimetype, req.file.buffer, Number(maxOrder) + 1, new Date().toISOString(), category]);
  res.status(201).json({ id, url: `/api/public/gallery/${id}/file` });
  logActivity(req, `Added ${category === "press" ? "press image" : "gallery image"}${req.body.caption ? `: ${req.body.caption}` : ""}`, null);
});

app.patch("/api/gallery/:id", requireAuth, requireAdmin, async (req, res) => {
  const { caption, sortOrder } = req.body;
  await pool.query(`
    UPDATE site_gallery_images SET caption = COALESCE($1, caption), sort_order = COALESCE($2, sort_order) WHERE id = $3
  `, [caption ?? null, sortOrder ?? null, req.params.id]);
  res.json({ ok: true });
});

app.delete("/api/gallery/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM site_gallery_images WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// Combo booking: one client confirming multiple formats/dates under a single
// combined price (e.g. Bhajan Jamming on the 20th + Musical Pheras on the
// 21st, priced as one package). Creates one lead per format/date, linked via
// combo_group_id. Only the first ("primary") lead carries the quote/final
// amount, so Accounts/profit totals aren't double-counted across the group —
// the others just point back to it for display.
app.post("/api/leads/combo", requireAuth, requireSection("leads"), async (req, res) => {
  let { name, phone, email, city, occasion, guestRange, events, budget, finalAmount, alreadyConfirmed, advanceAmount, advanceDate, advanceMode, isB2b, occasionOther } = req.body;
  const nameParts = splitNameBody(req.body);
  if (nameParts) name = nameParts.full;
  const occasionOtherClean = occasion === "Other" ? (String(occasionOther || "").trim().slice(0, 200) || null) : null;
  if (!canSeeMoney(req.user) && (alreadyConfirmed || finalAmount || advanceAmount)) return res.status(403).json({ error: "Confirming with amounts needs Accounts access" });
  if (!name) return res.status(400).json({ error: "Name is required" });
  if (!Array.isArray(events) || events.length < 2) return res.status(400).json({ error: "Provide at least two format/date combinations for a combo booking" });
  for (const e of events) {
    if (!e.eventType || !e.date) return res.status(400).json({ error: "Each event needs a format and a date" });
  }
  const comboGroupId = uuid();
  const now = new Date().toISOString();
  const createdIds = [];
  for (let i = 0; i < events.length; i++) {
    const isPrimary = i === 0;
    const id = uuid();
    await pool.query(`
      INSERT INTO leads (
        id, name, phone, email, event_type, city, date, budget, stage, advance,
        quote_amount, final_amount, occasion, guest_range, combo_group_id, is_combo_primary, created_at, is_b2b, occasion_other
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$11,$12,$13,$14,$15,$16,$17,$18)
    `, [
      id, name, phone || null, email || null, events[i].eventType, city || null, events[i].date,
      isPrimary ? (budget || null) : null,
      alreadyConfirmed ? "Confirmed" : "New",
      isPrimary ? (budget || null) : null,
      isPrimary && alreadyConfirmed ? (finalAmount || null) : null,
      occasion || null, guestRange || null, comboGroupId, isPrimary ? 1 : 0, now, isB2b ? 1 : 0, occasionOtherClean,
    ]);
    if (cleanTime(events[i].eventTime)) await pool.query("UPDATE leads SET event_time = $2 WHERE id = $1", [id, cleanTime(events[i].eventTime)]);
    if (nameParts) await pool.query("UPDATE leads SET first_name = $2, last_name = $3 WHERE id = $1", [id, nameParts.first || null, nameParts.last || null]);
    createdIds.push(id);
  }
  if (alreadyConfirmed) for (const cid of createdIds) await addFoundersToEvent(cid);
  if (alreadyConfirmed && advanceAmount && Number(advanceAmount) > 0 && advanceDate) {
    await pool.query(`
      INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, created_at)
      VALUES ($1, $2, $3, $4, $5, NULL, $6)
    `, [uuid(), createdIds[0], Number(advanceAmount), advanceDate, advanceMode || null, now]);
  }
  const rows = (await pool.query("SELECT * FROM leads WHERE id = ANY($1::text[]) ORDER BY date ASC", [createdIds])).rows;
  res.status(201).json(rows);
  // Already-confirmed combo events must reach Google Calendar straight away —
  // previously only the stage-change route synced, so these never appeared.
  if (alreadyConfirmed) {
    for (const r of rows) syncLeadToGoogleCalendar(r).catch((err) => console.error("Google Calendar sync error:", err.message));
  }
  logActivity(req, `Combo booking added for ${name}: ${events.map((e) => packageName(e.eventType)).join(" + ")}${alreadyConfirmed && finalAmount ? ` — ₹${Number(finalAmount).toLocaleString("en-IN")}` : ""}`, createdIds[0]);

  // Same B2B directory upsert as the single-event path below — logged
  // straight away instead of needing a follow-up Edit + Mark as B2B.
  if (isB2b && phone) {
    upsertB2bContact({ name, phone, city });
  }
});

// A combo is one booking kept as one lead per date. While its dates are all still open (or all turned down) they move together:
// the status, follow-ups and snooze set on one date go to the others, and so do the client's own details wherever they matched.
// Confirming, cancelling and completing stay per date.
const COMBO_OPEN = ["New", "Follow-up", "Interested", "Tentative"];
const COMBO_CLIENT_FIELDS = ["name", "first_name", "last_name", "phone", "email", "whatsapp_number", "is_b2b", "occasion", "occasion_other"];
async function syncComboDates(req, before, after, body = {}) {
  if (!before.combo_group_id) return;
  const sibs = (await pool.query("SELECT * FROM leads WHERE combo_group_id = $1 AND id <> $2 AND stage NOT IN ('Completed','Cancelled')", [before.combo_group_id, before.id])).rows;
  const same = (a, b) => String(a ?? "") === String(b ?? "");
  for (const s of sibs) {
    const set = {};
    for (const f of COMBO_CLIENT_FIELDS) if (!same(before[f], after[f]) && same(before[f], s[f])) set[f] = after[f];
    const together = (COMBO_OPEN.includes(before.stage) && COMBO_OPEN.includes(s.stage)) || (before.stage === "Not Interested" && s.stage === "Not Interested");
    if (together) {
      if (after.stage !== before.stage && [...COMBO_OPEN, "Not Interested"].includes(after.stage)) Object.assign(set, { stage: after.stage, followup_count: after.followup_count, not_interested_reason: after.not_interested_reason });
      if (body.logFollowup === true) Object.assign(set, { last_followup_at: after.last_followup_at, followup_count: after.followup_count });
      if (body.snoozeUntil !== undefined) set.snooze_until = after.snooze_until;
    }
    const keys = Object.keys(set);
    if (!keys.length) continue;
    const now = (await pool.query(`UPDATE leads SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`, [s.id, ...keys.map((k) => set[k])])).rows[0];
    notifyScheduleWatchers(s, now).catch((e) => console.error("Schedule update notice failed (not fatal):", e.message));
    if (now.stage !== s.stage || now.name !== s.name) syncLeadToGoogleCalendar(now).catch((err) => console.error("Google Calendar sync error:", err.message));
    if (now.stage !== s.stage) logActivity(req, `${now.name} (${now.date}, same combo): ${s.stage} → ${now.stage}`, now.id);
  }
}

app.patch("/api/leads/:id", requireAuth, async (req, res) => {
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });

  const hasLeads = userHasSection(req.user, "leads");
  const canAssignTeam = userHasSection(req.user, "assign_team");
  if (!hasLeads && !canAssignTeam) return res.status(403).json({ error: "You don't have permission to update this event" });
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);

  // Completed events are a closed record — no edits at all, with one deliberate
  // escape hatch: a Leads-access user can move the stage away from Completed
  // (as a standalone action) to "reopen" it if something genuinely needs
  // correcting, after which normal editing rules apply again.
  if (lead.stage === "Completed") {
    const onlyReopening = Object.keys(req.body).length === 1 && req.body.stage !== undefined && req.body.stage !== "Completed";
    // Recording that the client was thanked is part of closing out a played event, not an edit.
    const onlyThanked = Object.keys(req.body).length === 1 && req.body.thankedAt !== undefined;
    const onlyNote = Object.keys(req.body).length === 1 && req.body.notes !== undefined;
    if (onlyNote && hasLeads) {
      await pool.query("UPDATE leads SET notes = $1 WHERE id = $2", [req.body.notes ? String(req.body.notes).slice(0, 5000) : null, lead.id]);
      return res.json((await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0]);
    }
    // The agreed amount sometimes changes after the event (settled higher or lower): Accounts can correct it, and it's logged.
    const onlyAmount = Object.keys(req.body).length === 1 && req.body.finalAmount !== undefined;
    if (onlyAmount && hasLeads && canSeeMoney(req.user)) {
      if (lead.combo_group_id && !lead.is_combo_primary) return res.status(400).json({ error: "This is one date of a combo — its price is kept on the combo's main date. Change it there." });
      const amt = Math.round(Number(req.body.finalAmount));
      if (!(amt > 0)) return res.status(400).json({ error: "Enter the final amount." });
      const was = Number(lead.final_amount || lead.quote_amount || 0);
      await pool.query("UPDATE leads SET final_amount = $1 WHERE id = $2", [amt, lead.id]);
      logActivity(req, `Final amount for ${lead.name} changed after the event: ₹${was.toLocaleString("en-IN")} → ₹${amt.toLocaleString("en-IN")}`, lead.id);
      return res.json((await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0]);
    }
    if (onlyThanked && hasLeads) {
      const at = req.body.thankedAt ? new Date().toISOString() : null;
      await pool.query("UPDATE leads SET thanked_at = $1 WHERE id = $2", [at, lead.id]);
      if (at) logActivity(req, `Thank-you sent to ${lead.name}`, lead.id);
      return res.json((await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0]);
    }
    if (!onlyReopening) {
      return res.status(403).json({ error: "Completed events can't be edited — they're a closed record. Change the stage away from Completed first if something needs correcting." });
    }
    if (!hasLeads) return res.status(403).json({ error: "Only a Leads-access user can reopen a Completed event." });
  }

  // Event day timing is editable by anyone who can plan the team for an event
  // (a manager without full Leads access included); everything else — stage,
  // amounts, notes — needs full Leads access.
  const leadsOnlyFields = [
    "stage", "assigned_to", "advance", "advance_date", "quote_amount", "final_amount", "notes", "date",
    "name", "phone", "email", "city", "event_type", "occasion", "guest_range", "pcs", "duration", "whatsapp_number",
    "cancellation_reason", "cancelled_by", "snooze_until", "state", "rate_type", "rate_note", "rate_inclusions", "occasion_other", "not_interested_reason", "is_b2b", "thanked_at", "balance_due_date",
  ];
  if (req.body.slot !== undefined) req.body.slot = cleanSlot(req.body.slot);
  const sharedFields = ["slot", "event_time", "soundcheck_time", "venue", "sound_manager_name", "sound_manager_phone", "coordinator_name", "coordinator_phone", "contacts", "drums", "client_requests", "food_notes"];
  if (req.body.drums !== undefined) req.body.drums = cleanDrums(req.body.drums);
  if (!hasLeads) {
    const keyFor = (f) => (f === "assigned_to" ? "assignedTo" : f === "advance_date" ? "advanceDate" : f === "quote_amount" ? "quoteAmount" : f === "final_amount" ? "finalAmount" : f === "event_type" ? "eventType" : f === "guest_range" ? "guestRange" : f === "whatsapp_number" ? "whatsappNumber" : f === "snooze_until" ? "snoozeUntil" : f === "rate_type" ? "rateType" : f === "rate_note" ? "rateNote" : f === "rate_inclusions" ? "rateInclusions" : f === "occasion_other" ? "occasionOther" : f === "not_interested_reason" ? "notInterestedReason" : f === "is_b2b" ? "isB2b" : f === "thanked_at" ? "thankedAt" : f === "cancelled_by" ? "cancelledBy" : f);
    const attemptedRestricted = leadsOnlyFields.some((f) => req.body[keyFor(f)] !== undefined);
    if (attemptedRestricted) return res.status(403).json({ error: "You don't have permission to update those fields" });
  }

  // A combo's price lives on its main date; another date can't hold one (it would never be counted).
  if (lead.combo_group_id && !lead.is_combo_primary && [req.body.quoteAmount, req.body.finalAmount].some((v) => v != null && v !== "" && Number(v) > 0)) {
    return res.status(400).json({ error: "This is one date of a combo — its price is kept on the combo's main date. Change it there." });
  }
  // Amounts are Accounts-only: a manager can't set or change anything financial.
  if (!canSeeMoney(req.user) && ["quoteAmount", "finalAmount", "advance", "advanceDate", "rateType"].some((k) => req.body[k] !== undefined)) {
    return res.status(403).json({ error: "Amounts can only be changed with Accounts access" });
  }
  if (req.body.advanceDate) {
    const today = todayIST();
    if (req.body.advanceDate > today) return res.status(400).json({ error: "Advance received date can't be in the future" });
  }

  if (req.body.balanceDueDate && !isDayString(req.body.balanceDueDate)) return res.status(400).json({ error: "Pick a valid date for when the balance is due." });
  if (req.body.balanceDueDate !== undefined && !canSeeMoney(req.user)) return res.status(403).json({ error: "Payment dates can only be changed with Accounts access" });

  if (req.body.snoozeUntil) {
    const today = todayIST();
    if (req.body.snoozeUntil <= today) return res.status(400).json({ error: "Snooze date must be a real future date, not today or earlier" });
  }

  if (req.body.stage === "Completed" && lead.stage !== "Completed") {
    const today = todayIST();
    const effectiveDate = req.body.date || lead.date;
    if (!(effectiveDate < today)) {
      return res.status(400).json({ error: "Can't mark as Completed until the day after the event date — this happens automatically." });
    }
  }

  const fields = hasLeads ? [...leadsOnlyFields, ...sharedFields] : sharedFields;
  const updates = [];
  const values = [];
  fields.forEach((f) => {
    const key = f === "assigned_to" ? "assignedTo" : f === "quote_amount" ? "quoteAmount" : f === "final_amount" ? "finalAmount" : f === "advance_date" ? "advanceDate" : f === "event_time" ? "eventTime" : f === "soundcheck_time" ? "soundcheckTime" : f === "event_type" ? "eventType" : f === "guest_range" ? "guestRange" : f === "whatsapp_number" ? "whatsappNumber" : f === "snooze_until" ? "snoozeUntil" : f === "rate_type" ? "rateType" : f === "rate_note" ? "rateNote" : f === "rate_inclusions" ? "rateInclusions" : f === "occasion_other" ? "occasionOther" : f === "not_interested_reason" ? "notInterestedReason" : f === "is_b2b" ? "isB2b" : f === "thanked_at" ? "thankedAt" : f === "balance_due_date" ? "balanceDueDate" : f === "client_requests" ? "clientRequests" : f === "food_notes" ? "foodNotes" : f;
    if (req.body[key] !== undefined) {
      values.push(f === "is_b2b" ? (req.body[key] ? 1 : 0) : req.body[key]);
      updates.push(`${f} = $${values.length}`);
    }
  });
  if (hasLeads) {
    const np = splitNameBody(req.body);
    if (np) {
      values.push(np.first || null); updates.push(`first_name = $${values.length}`);
      values.push(np.last || null); updates.push(`last_name = $${values.length}`);
      if (req.body.name === undefined) { values.push(np.full); updates.push(`name = $${values.length}`); }
    }
  }
  // logFollowup is a trigger, not a raw field — the timestamp is always set
  // server-side (never trust a client-supplied clock) so "last followed up"
  // stays accurate regardless of who's clicking it or from where.
  // The lead stays open after its last follow-up, so the client has time to reply; closeQuietLeads() closes it later.
  if (hasLeads && req.body.logFollowup === true) {
    values.push(new Date().toISOString());
    updates.push(`last_followup_at = $${values.length}`);
    values.push((lead.followup_count || 0) + 1);
    updates.push(`followup_count = $${values.length}`);
  }
  // Any deliberate stage change is a fresh read on the lead, so restart the
  // no-response counter — it shouldn't carry over from a previous phase.
  if (req.body.stage !== undefined && req.body.stage !== lead.stage) {
    values.push(0);
    updates.push(`followup_count = $${values.length}`);
  }
  if (updates.length === 0) return res.status(400).json({ error: "Nothing to update" });

  values.push(req.params.id);
  await pool.query(`UPDATE leads SET ${updates.join(", ")} WHERE id = $${values.length}`, values);

  // Retroactively marking a past lead as B2B (e.g. from Edit lead) should
  // bring them into the B2B directory too, same as a fresh Event Manager
  // submission does — using whatever name/phone/city the lead already has,
  // since there's no separate manager-only form filled out for this path.
  if (req.body.isB2b === true && !lead.is_b2b) {
    const effectivePhone = req.body.phone !== undefined ? req.body.phone : lead.phone;
    const effectiveName = req.body.name !== undefined ? req.body.name : lead.name;
    const effectiveCity = req.body.city !== undefined ? req.body.city : lead.city;
    upsertB2bContact({ name: effectiveName, phone: effectivePhone, city: effectiveCity });
  }

  // If this event just got cancelled, tell everyone who was assigned to it.
  if (req.body.stage === "Cancelled" && lead.stage !== "Cancelled") {
    const assigned = (await pool.query("SELECT team_id FROM event_assignments WHERE lead_id = $1", [req.params.id])).rows;
    const now = new Date().toISOString();
    await pool.query("UPDATE leads SET cancelled_at = COALESCE(cancelled_at, $1) WHERE id = $2", [now, req.params.id]);
    const reasonSuffix = req.body.cancellation_reason ? ` Reason: ${req.body.cancellation_reason}` : "";
    const cancelPhrase = await artistEventPhrase(req.params.id);
    for (const a of assigned) {
      await addTeamNotification(a.team_id, `Event cancelled: ${cancelPhrase} on ${lead.date} — no longer happening.${reasonSuffix}`, now);
    }
  }

  if (req.body.stage === "Confirmed" && lead.stage !== "Confirmed") await addFoundersToEvent(req.params.id);
  const updatedLead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  await syncComboDates(req, lead, updatedLead, req.body);
  notifyScheduleWatchers(lead, updatedLead).catch((e) => console.error("Schedule update notice failed (not fatal):", e.message));
  res.json(hasLeads ? stripLeadMoney(updatedLead, req.user) : restrictedLeadView(updatedLead));
  syncLeadToGoogleCalendar(updatedLead).catch((err) => console.error("Google Calendar sync error:", err.message));
  checkTeamComplete(updatedLead.id); // a lead that just became Confirmed with everyone already accepted is "complete"

  if (req.body.stage !== undefined && req.body.stage !== lead.stage) {
    if (req.body.stage === "Confirmed") {
      const amt = req.body.finalAmount ? ` — ₹${Number(req.body.finalAmount).toLocaleString("en-IN")}` : "";
      logActivity(req, `Confirmed: ${lead.name}${amt}`, lead.id);
      // Surfaced in the shared admin/manager notifications feed too — a new
      // Confirmed event usually means artists need staffing soon.
      pool.query(`
        INSERT INTO admin_notifications (id, message, assignment_id, created_at)
        VALUES ($1, $2, NULL, $3)
      `, [uuid(), `New event confirmed: ${escHtml(lead.name)} on ${lead.date}${lead.city ? ` in ${escHtml(lead.city)}` : ""} — needs staffing.`, new Date().toISOString()]).catch(() => {});
    } else {
      const reasonSuffix = req.body.stage === "Cancelled" && req.body.cancellation_reason ? ` — ${req.body.cancellation_reason}` : req.body.stage === "Not Interested" && req.body.notInterestedReason ? ` — ${String(req.body.notInterestedReason).slice(0, 200)}` : "";
      logActivity(req, `${lead.name}: ${lead.stage} → ${req.body.stage}${reasonSuffix}`, lead.id);
    }
  } else if (req.body.advance !== undefined && Number(req.body.advance) !== Number(lead.advance || 0)) {
    logActivity(req, `Payment recorded for ${lead.name}: ₹${Number(req.body.advance).toLocaleString("en-IN")} received`, lead.id);
  }
});

// Permanently delete a single lead/event and everything tied to it. Distinct
// from "Cancel" (a stage, keeps the record) and "Clear demo data" (scoped to
// the 7 seed leads only) — this is for removing any one real record entirely.
app.delete("/api/leads/:id", requireAuth, requireAdmin, async (req, res) => {
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  if (lead.stage === "Completed") {
    return res.status(403).json({ error: "Completed events can't be deleted — they're a closed record of past business." });
  }

  // Deleting the main date of a combo would take the combo's price and payments with it: hand them to the next date first.
  if (lead.combo_group_id && lead.is_combo_primary) {
    const next = (await pool.query("SELECT id FROM leads WHERE combo_group_id = $1 AND id <> $2 ORDER BY (stage = 'Cancelled') ASC, date ASC LIMIT 1", [lead.combo_group_id, lead.id])).rows[0];
    if (next) await moveComboMain(lead.id, next.id);
  }
  const assignmentIds = (await pool.query("SELECT id FROM event_assignments WHERE lead_id = $1", [req.params.id])).rows.map((r) => r.id);
  if (assignmentIds.length > 0) {
    await pool.query("DELETE FROM admin_notifications WHERE assignment_id = ANY($1::text[])", [assignmentIds]);
  }
  await pool.query("DELETE FROM event_assignments WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM event_messages WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM temp_artists WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM expenses WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM quotes WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM payments WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM tasks WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM documents WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM notifications WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM activity_log WHERE lead_id = $1", [req.params.id]);
  await pool.query("DELETE FROM leads WHERE id = $1", [req.params.id]);
  await dissolveLoneCombo(lead.combo_group_id);
  syncLeadToGoogleCalendar(lead).catch((err) => console.error("Google Calendar sync error:", err.message)); // lead is gone → its event is removed

  res.status(204).end();
  logActivity(req, `Deleted event/lead: ${lead.name}`);
});

// ---------- Quotation ----------
// The quote text is built and edited entirely in the browser (so Ashwin can
// change wording, amount, or anything else himself without needing a code
// change). This endpoint just records the amount + stage, and turns the
// final text into a WhatsApp link and a mailto link.
app.post("/api/leads/:id/quote", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  let lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  // A combo's quote sits on its main date, where its price lives.
  if (lead.combo_group_id && !lead.is_combo_primary) {
    const m = (await pool.query("SELECT * FROM leads WHERE combo_group_id = $1 AND is_combo_primary = 1", [lead.combo_group_id])).rows[0];
    if (m && COMBO_OPEN.includes(m.stage)) lead = m;
  }

  const { amount, subject, body, pcs, duration, eventType } = req.body;
  if (!body || !body.trim()) return res.status(400).json({ error: "Quote text is required" });

  const numericAmount = amount !== undefined && amount !== null && amount !== "" ? Number(amount) : null;
  const finalSubject = subject && subject.trim() ? subject : "Quotation — Together, Out Loud";
  // A lead can be re-quoted for a different package than it originally came
  // in for (e.g. Bhajan Jamming, then later Musical Pheras) — when that
  // happens, the lead's own event_type is updated to match the latest ask,
  // while the quote record keeps its own event_type so quote history still
  // shows what each past quote was actually for.
  const quoteEventType = eventType || lead.event_type;

  const newStage = (lead.stage === "New") ? "Follow-up" : lead.stage;
  await pool.query(
    "UPDATE leads SET quote_amount = $1, stage = $2, pcs = COALESCE($3, pcs), duration = COALESCE($4, duration), event_type = COALESCE($5, event_type) WHERE id = $6",
    // Each date of a combo keeps its own format: the quote covers them all.
    [numericAmount, newStage, pcs || null, duration || null, lead.combo_group_id ? null : eventType || null, lead.id]
  );
  if (lead.combo_group_id) {
    if (pcs) await pool.query("UPDATE leads SET pcs = $1 WHERE combo_group_id = $2 AND id <> $3 AND stage = ANY($4::text[]) AND (pcs IS NULL OR pcs::text = $5)", [pcs, lead.combo_group_id, lead.id, COMBO_OPEN, String(lead.pcs ?? "")]);
    await syncComboDates(req, lead, (await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0]);
  }
  const quoteId = uuid();
  await pool.query(`
    INSERT INTO quotes (id, lead_id, subject, body, amount, event_type, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [quoteId, lead.id, finalSubject, body, numericAmount, quoteEventType, new Date().toISOString()]);

  // WhatsApp click-to-chat needs just digits (country code + number, no + or spaces).
  const digitsOnly = waDigits(lead.whatsapp_number || lead.phone);
  const whatsapp = digitsOnly
    ? { link: `https://wa.me/${digitsOnly}?text=${encodeURIComponent(body)}` }
    : { link: null, reason: "No phone number on file for this lead" };

  // mailto: opens whatever email app/account is already logged in on the
  // staff member's device, pre-filled — no SMTP/API involved, so it always works.
  const mailto = lead.email
    ? { link: `mailto:${lead.email}?subject=${encodeURIComponent(finalSubject)}&body=${encodeURIComponent(body)}` }
    : { link: null, reason: "No email on file for this lead" };

  res.json({
    quoteId,
    lead: (await pool.query("SELECT * FROM leads WHERE id = $1", [lead.id])).rows[0],
    whatsapp,
    mailto,
  });
  logActivity(req, `Quote sent to ${lead.name}${numericAmount ? `: ₹${numericAmount.toLocaleString("en-IN")}` : ""}`, lead.id);
});

// History of every quote ever sent, newest first — so Ashwin can see what's gone to whom.
// ---------- The client's quotation page (/quote/:token) ----------
const QUOTE_DAYS = 7; // how long a quote's price stands, as its terms say
async function quoteExtras(types) {
  const get = async (k) => ((await pool.query("SELECT value FROM site_content WHERE key = $1", [k])).rows[0] || {}).value || SITE_CONTENT_DEFAULTS[k];
  const [contact, testimonials, reels] = await Promise.all([get("contact"), get("testimonials"), get("reels")]);
  const hidden = new Set((reels.hidden || []).map(reelKey)), jam = types.some((t) => /jam/.test(t)), ph = types.some((t) => /pheras/.test(t));
  const code = (u) => (String(u || "").match(/instagram\.com\/(?:[^/]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i) || [])[1];
  const picked = [...new Set([...(jam ? (reels.jam || []).slice(0, ph ? 1 : 2) : []), ...(ph ? (reels.pheras || []).slice(0, jam ? 1 : 2) : [])])].filter((u) => !hidden.has(reelKey(u))).map(code).filter(Boolean);
  return { phone: contact.phone || contact.whatsapp, whatsapp: contact.whatsapp, reels: picked.map((c) => `https://www.instagram.com/reel/${c}/embed`),
    reviews: (Array.isArray(testimonials) ? testimonials : []).map((t) => String(t.quote || "").trim()).filter((t) => t && t.length <= 320).slice(0, 3) };
}
const quoteValidTill = (iso) => fmtWall(FollowPlan.add(FollowPlan.ymd(iso), QUOTE_DAYS));
async function loadQuotePage(token) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(String(token))) return null;
  const p = (await pool.query("SELECT p.*, q.body, q.lead_id FROM quote_pages p JOIN quotes q ON q.id = p.quote_id WHERE p.token = $1", [token])).rows[0];
  if (!p) return null;
  const ids = await comboLeadIds(p.lead_id);
  const leads = (await pool.query("SELECT id, name, stage, date, alt_date, city, slot, not_interested_reason FROM leads WHERE id = ANY($1) ORDER BY date", [ids])).rows;
  const newest = (await pool.query("SELECT p.token FROM quote_pages p JOIN quotes q ON q.id = p.quote_id WHERE q.lead_id = ANY($1) ORDER BY p.created_at DESC LIMIT 1", [ids])).rows[0];
  const today = FollowPlan.ymd(new Date().toISOString()), when = (l) => l.alt_date || l.date, open = leads.filter((l) => COMBO_OPEN.includes(l.stage));
  let state = "open";
  if (leads.some((l) => ["Confirmed", "Completed"].includes(l.stage)) && !open.length) state = "booked";
  else if (!leads.length || leads.every((l) => when(l) && when(l) < today)) state = "past";
  else {
    for (const l of open.length ? open : leads) if (when(l) && (await dayAvailability(when(l), { city: l.city || "", slot: cleanSlot(l.slot), excludeId: l.id })).result === "booked") state = "taken";
    if (state === "open" && !open.length) state = /^We turned down/i.test((leads[0] || {}).not_interested_reason || "") ? "taken" : "closed";
    if (state === "open" && today > FollowPlan.add(FollowPlan.ymd(p.created_at), QUOTE_DAYS)) state = "expired";
  }
  return { ...p, data: JSON.parse(p.data), leads, open, state, newest: newest.token };
}
app.post("/api/quotes/page-preview", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  const data = QuotePage.cleanData(req.body.data), now = new Date().toISOString();
  res.json({ html: QuotePage.renderQuotePage({ data, body: String(req.body.body || ""), state: "preview", validTill: quoteValidTill(now), token: "preview", host: "", ...(await quoteExtras(data.types)) }) });
});
app.post("/api/quotes/:id/page", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  if (!(await pool.query("SELECT 1 FROM quotes WHERE id = $1", [req.params.id])).rows[0]) return res.status(404).json({ error: "Quote not found" });
  const data = QuotePage.cleanData(req.body.data), token = crypto.randomBytes(15).toString("base64url");
  if (!data.options.length) return res.status(400).json({ error: "The quote needs a price" });
  await pool.query("INSERT INTO quote_pages (token, quote_id, data, card, created_at) VALUES ($1,$2,$3,$4,$5)", [token, req.params.id, JSON.stringify(data), req.body.card ? String(req.body.card).slice(0, 100) : null, new Date().toISOString()]);
  res.status(201).json({ token });
});
app.get("/quote/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const p = await loadQuotePage(req.params.token);
  if (!p) return res.status(404).send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Together, Out Loud</title><body style="font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;padding:40px 22px;text-align:center"><h2>This quotation link is no longer available</h2><p>Please ask Together, Out Loud for a fresh one.</p></body>`);
  if (p.newest !== p.token) return res.redirect(`/quote/${encodeURIComponent(p.newest)}`); // an older link always shows the latest quote
  res.send(QuotePage.renderQuotePage({ data: p.data, body: p.body, state: p.state, held: !!p.hold_at && !(p.state === "expired" && p.hold_kind === "hold"), validTill: quoteValidTill(p.created_at), token: p.token,
    host: `https://${req.headers["x-forwarded-host"] || req.get("host")}`, card: p.card, ...(await quoteExtras(p.data.types)) }));
});
// Counted only when a real person has the page on screen: link previews don't run this, and our own team isn't counted.
app.post("/quote/:token/seen", async (req, res) => {
  if (!shareRateOk("qs:" + clientIp(req), 60)) return res.json({ ok: true });
  const p = await loadQuotePage(req.params.token);
  if (!p) return res.status(404).json({ error: "Not available" });
  const now = new Date().toISOString(), gap = p.last_viewed_at ? Date.now() - Date.parse(p.last_viewed_at) : Infinity;
  if ((await getSessionUser(req)) || gap < 30 * 60e3) return res.json({ ok: true });
  await pool.query("UPDATE quote_pages SET first_viewed_at = COALESCE(first_viewed_at, $2), last_viewed_at = $2, views = COALESCE(views, 0) + 1 WHERE token = $1", [p.token, now]);
  const name = (p.leads[0] || {}).name || "A client";
  if (COMBO_OPEN.includes((p.open[0] || {}).stage) && gap > 864e5) {
    notifyAdminOfClientActivity(`👀 ${name} ${p.views ? "opened your quote again" : "opened your quote"}`, p.lead_id, `${name} opened their quotation page`);
    sendPushToAll(p.views ? "Quote opened again" : "Quote opened", `${name} is looking at your quote`, "/login", { adminOnly: true }).catch(() => {});
  }
  res.json({ ok: true });
});
app.post("/quote/:token/hold", async (req, res) => {
  if (!shareRateOk("qh:" + clientIp(req) + ":" + req.params.token, 10)) return res.status(429).json({ error: "Too many tries. Please message us on WhatsApp." });
  const p = await loadQuotePage(req.params.token);
  if (!p) return res.status(404).json({ error: "This link is no longer available." });
  if (!["open", "expired", "closed"].includes(p.state)) return res.status(409).json({ error: p.state === "taken" ? "This date has just been taken. Please message us for another date." : "Please message us on WhatsApp." });
  const kind = { open: "hold", expired: "fresh", closed: "again" }[p.state], option = p.data.options.find((o) => String(o.pcs) === String(req.body.pcs)) || p.data.options.find((o) => o.main) || p.data.options[0];
  const note = String(req.body.note || "").trim().slice(0, 500), name = (p.leads[0] || {}).name || "A client";
  await pool.query("UPDATE quote_pages SET hold_at = $2, hold_kind = $3, hold_pcs = $4, hold_note = $5 WHERE token = $1", [p.token, new Date().toISOString(), kind, option.pcs, note || null]);
  // They want it, so the enquiry moves up to Interested. The date itself is never held or booked from here.
  if (p.open.length) await pool.query("UPDATE leads SET stage = 'Interested' WHERE id = ANY($1) AND stage IN ('New', 'Follow-up')", [p.open.map((l) => l.id)]);
  const other = (await pool.query("SELECT name, stage FROM leads WHERE stage IN ('Tentative', 'Confirmed') AND date = ANY($1) AND NOT (id = ANY($2)) ORDER BY stage LIMIT 1", [p.leads.map((l) => l.alt_date || l.date), p.leads.map((l) => l.id)])).rows[0];
  const text = `${name} ${kind === "hold" ? "wants you to hold the date" : kind === "fresh" ? "asked for the latest price" : "is still interested"}${option.pcs ? ` (${option.pcs} musicians)` : ""}${note ? `: "${note}"` : ""}${other && kind === "hold" ? `. Note: ${other.stage === "Confirmed" ? `you already have ${other.name}'s event that day` : `it is on tentative hold for ${other.name}`}` : ""}`;
  notifyAdminOfClientActivity(`🙌 ${text}`, p.lead_id, text);
  sendPushToAll(kind === "hold" ? "Hold my date" : "Quote reply", text, "/login", { adminOnly: true }).catch(() => {});
  res.json({ ok: true });
});

app.get("/api/quotes", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT quotes.*, leads.name AS lead_name, leads.phone AS lead_phone, leads.whatsapp_number AS lead_whatsapp, leads.email AS lead_email
    FROM quotes JOIN leads ON leads.id = quotes.lead_id
    ORDER BY quotes.created_at DESC
  `);
  res.json(rows);
});

// Tracks a quote through to accepted/rejected instead of leaving it as just
// "sent" forever — purely informational, doesn't touch the lead's stage.
// Also lets a quote sent by mistake (wrong amount, typo, etc.) be corrected
// in place rather than living on in the history forever.
app.patch("/api/quotes/:id", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  const { status, amount, subject, body } = req.body;
  const updates = [];
  const values = [];
  if (status !== undefined) {
    if (!["sent", "accepted", "rejected"].includes(status)) return res.status(400).json({ error: "Invalid status" });
    values.push(status);
    updates.push(`status = $${values.length}`);
  }
  if (amount !== undefined) {
    values.push(amount || null);
    updates.push(`amount = $${values.length}`);
  }
  if (subject !== undefined) {
    values.push(subject || null);
    updates.push(`subject = $${values.length}`);
  }
  if (body !== undefined) {
    if (!body.trim()) return res.status(400).json({ error: "Quote text can't be empty" });
    values.push(body);
    updates.push(`body = $${values.length}`);
  }
  if (updates.length === 0) return res.status(400).json({ error: "Nothing to update" });
  values.push(req.params.id);
  const { rows } = await pool.query(`UPDATE quotes SET ${updates.join(", ")} WHERE id = $${values.length} RETURNING *`, values);
  if (!rows[0]) return res.status(404).json({ error: "Quote not found" });
  res.json(rows[0]);
});

// Removes a quote sent by mistake (duplicate send, wrong lead, testing) —
// doesn't touch the lead itself, just its quote history.
app.delete("/api/quotes/:id", requireAuth, requireAnySection(["leads", "quotation"]), requireMoneyAccess, async (req, res) => {
  const { rows } = await pool.query("DELETE FROM quotes WHERE id = $1 RETURNING id", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Quote not found" });
  res.status(204).end();
});

// ---------- Event assignments (staffing a Confirmed event) ----------
// Admin picks which team members are performing; each gets a pending
// invitation they accept/decline from their own simplified view.
app.get("/api/leads/:id/assignments", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  await sweepLeftoverFees(req.params.id);
  const { rows } = await pool.query(`
    SELECT event_assignments.*, team.name AS team_name, team.base_city AS team_base_city
    FROM event_assignments JOIN team ON team.id = event_assignments.team_id
    WHERE lead_id = $1
    ORDER BY event_assignments.created_at ASC
  `, [req.params.id]);
  const canSeeMoney = userHasSection(req.user, "accounts");
  res.json(canSeeMoney ? rows : rows.map(({ fee_amount, ...rest }) => rest));
});

app.post("/api/leads/:id/assignments", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const { teamIds = [] } = req.body;
  const existing = (await pool.query("SELECT team_id FROM event_assignments WHERE lead_id = $1", [req.params.id])).rows.map((r) => r.team_id);
  const now = new Date().toISOString();
  const newlyAdded = teamIds.filter((id) => !existing.includes(id));
  for (const teamId of newlyAdded) {
    await pool.query(`
      INSERT INTO event_assignments (id, lead_id, team_id, status, paid, created_at, confirm_token)
      VALUES ($1, $2, $3, 'pending', 0, $4, $5)
    `, [uuid(), req.params.id, teamId, now, uuid()]);
    const sl = slotOfLead(lead);
    await addTeamNotification(teamId, `You've been added to a new event: ${await artistEventPhrase(req.params.id)} on ${lead.date}${sl ? ` (${sl}${lead.event_time ? `, starts ${fmt12(lead.event_time)}` : ""})` : ""}.`, now);
  }
  const { rows } = await pool.query(`
    SELECT event_assignments.*, team.name AS team_name
    FROM event_assignments JOIN team ON team.id = event_assignments.team_id
    WHERE lead_id = $1
  `, [req.params.id]);
  res.status(201).json(rows);
  await checkTeamComplete(req.params.id);
  if (newlyAdded.length > 0) {
    const names = rows.filter((r) => newlyAdded.includes(r.team_id)).map((r) => r.team_name).join(", ");
    logActivity(req, `${names} assigned to ${lead.name}`, lead.id);
  }
});

// "Team complete": fires ONE major alert when every member assigned to a Confirmed event has
// accepted (nobody pending or asking to cancel). Someone who declined is off the line-up; the band size still has to be met. If the line-up later stops being
// complete (someone added/declines), the flag resets so the alert fires again when it is.
const DEFAULT_BAND_PCS = 5;
// Support crew and employees on each event (not declined). They come on top of the band size: an event needs
// all its musicians plus whoever else was added. Same rule as isSupportMember / isSocial in the CRM.
async function crewCountByLead(leadId) {
  let roles = ["Sound Engineer", "LED Operator", "Photographer", "Videographer"];
  try {
    const saved = JSON.parse((await pool.query("SELECT template FROM message_templates WHERE key = 'support_roles'")).rows[0]?.template || "");
    if (Array.isArray(saved)) roles = saved.filter((r) => r && r.name).map((r) => r.name);
  } catch (e) { /* default roles */ }
  const known = new Set(roles.map((r) => String(r).toLowerCase()));
  const rows = (await pool.query(`SELECT a.lead_id, t.kind, t.instruments, t.role FROM event_assignments a JOIN team t ON t.id = a.team_id
    WHERE a.status <> 'declined' AND ($1::text IS NULL OR a.lead_id = $1)`, [leadId || null])).rows;
  const out = {};
  for (const t of rows) {
    const crew = t.kind === "support" || t.kind === "social"
      || [t.instruments, t.role].filter(Boolean).join(",").split(/[,&/]+/).some((x) => known.has(x.trim().toLowerCase()));
    if (crew) out[t.lead_id] = (out[t.lead_id] || 0) + 1;
  }
  return out;
}
async function checkTeamComplete(leadId) {
  try {
    const lead = (await pool.query("SELECT id, name, date, city, stage, pcs, event_type, team_complete_notified FROM leads WHERE id = $1", [leadId])).rows[0];
    if (!lead) return;
    const as = [
      ...(await pool.query("SELECT status FROM event_assignments WHERE lead_id = $1 AND status <> 'declined'", [leadId])).rows,
      ...(await pool.query("SELECT status FROM temp_artists WHERE lead_id = $1 AND migrated_assignment_id IS NULL AND status <> 'declined'", [leadId])).rows,
    ];
    // Everyone assigned must have accepted AND the line-up must actually be full: a 4-piece booking
    // with only 3 chosen is not "complete" yet, however many of those 3 have said yes.
    // Band size not filled in yet: assume the usual 5-piece band, so two founders saying yes is never "complete".
    const band = Number(lead.pcs) || (lead.event_type === "pheras" ? 0 : DEFAULT_BAND_PCS);
    const needed = band ? band + ((await crewCountByLead(leadId))[leadId] || 0) : 0; // support crew come on top of the band
    // Never "complete" while the band size is unknown (e.g. pheras with no size set).
    const complete = lead.stage === "Confirmed" && needed > 0 && as.length > 0 && as.length >= needed && as.every((a) => a.status === "accepted");
    if (!complete) {
      if (lead.team_complete_notified) await pool.query("UPDATE leads SET team_complete_notified = 0 WHERE id = $1", [leadId]);
      return;
    }
    const won = await pool.query("UPDATE leads SET team_complete_notified = 1 WHERE id = $1 AND team_complete_notified = 0 RETURNING id", [leadId]);
    if (!won.rows.length) return;
    const msg = `\ud83c\udf89 TEAM COMPLETE \u2014 all ${as.length}${needed ? ` of ${needed}` : ""} member${as.length > 1 ? "s have" : " has"} confirmed ${lead.name} on ${lead.date}${lead.city ? ` in ${lead.city}` : ""}.`;
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'coordination',$3)", [uuid(), msg, new Date().toISOString()]);
    logActivity({ user: null }, `Team complete: everyone confirmed ${lead.name} (${lead.date})`, leadId);
    await sendPushToAll("\ud83c\udf89 Team complete!", `${lead.name} (${lead.date}) \u2014 every member has confirmed.`, "/login", { adminOnly: true });
  } catch (err) { console.error("checkTeamComplete failed (not fatal):", err.message); }
}

// Ashwin & Prakriti (team members linked to an admin login) play every event: put them on the line-up
// as confirmed when an event is booked. Anyone already on it (in any state) is left alone.
async function addFoundersToEvent(leadId) {
  try {
    const now = new Date().toISOString();
    const founders = (await pool.query("SELECT DISTINCT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows;
    for (const f of founders) {
      await pool.query(`INSERT INTO event_assignments (id, lead_id, team_id, status, created_at, responded_at)
        SELECT $1, $2, $3, 'accepted', $4, $4 WHERE NOT EXISTS (SELECT 1 FROM event_assignments WHERE lead_id = $2 AND team_id = $3)`,
        [uuid(), leadId, f.team_id, now]);
    }
  } catch (err) { console.error("addFoundersToEvent failed (not fatal):", err.message); }
}

app.delete("/api/assignments/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await assignmentInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const gone = (await pool.query("DELETE FROM event_assignments WHERE id = $1 RETURNING lead_id, team_id", [req.params.id])).rows[0];
  // Taken off the event: their unpaid fee for it goes too (anything already paid stays, as a record).
  if (gone) await dropDeclinedFee(gone.lead_id, gone.team_id, "taken off the event");
  res.status(204).end();
  if (gone) await checkTeamComplete(gone.lead_id);
});

// Admin marks a crew member's fee as paid/unpaid for a specific event.
app.patch("/api/assignments/:id", requireAuth, requireAdmin, async (req, res) => {
  const a = (await pool.query("SELECT * FROM event_assignments WHERE id = $1", [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: "Assignment not found" });
  const { paid, feeAmount } = req.body;
  await pool.query("UPDATE event_assignments SET paid = $1, fee_amount = $2 WHERE id = $3", [
    paid !== undefined ? (paid ? 1 : 0) : a.paid,
    feeAmount !== undefined ? feeAmount : a.fee_amount,
    a.id,
  ]);
  res.json((await pool.query("SELECT * FROM event_assignments WHERE id = $1", [a.id])).rows[0]);
});

// A manager (or admin) can record an artist's response on their behalf — many
// artists don't use their own login, so this is how their accept/decline gets
// captured instead of waiting on /api/my/assignments/:id/respond.
app.patch("/api/assignments/:id/mark-response", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await assignmentInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const a = (await pool.query("SELECT * FROM event_assignments WHERE id = $1", [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: "Assignment not found" });
  const { status } = req.body;
  if (!["pending", "accepted", "declined"].includes(status)) return res.status(400).json({ error: "status must be 'pending', 'accepted' or 'declined'" });
  await pool.query("UPDATE event_assignments SET status = $1, responded_at = $2 WHERE id = $3", [
    status, status === "pending" ? null : new Date().toISOString(), a.id,
  ]);
  if (status === "declined") await dropDeclinedFee(a.lead_id, a.team_id);
  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [a.lead_id])).rows[0];
  const member = (await pool.query("SELECT name FROM team WHERE id = $1", [a.team_id])).rows[0];
  if (lead) {
    logActivity(req, `Marked ${member ? member.name : "artist"} as ${status} for ${lead.name} (${lead.date})`, a.lead_id);
    if (a.status === "declined" && status === "pending") await addTeamNotification(a.team_id, `You've been asked again for ${await artistEventPhrase(a.lead_id)} on ${lead.date}. Please accept or decline.`).catch(() => {});
  }
  res.json((await pool.query("SELECT * FROM event_assignments WHERE id = $1", [a.id])).rows[0]);
  await checkTeamComplete(a.lead_id);
});

// A no-login confirmation link, sent over WhatsApp -- most performers here
// don't have an account, so this is how they see their event details and
// accept/decline straight from their phone. The token is unguessable but
// otherwise unauthenticated, so only event details already meant to go out
// over WhatsApp are exposed here — never the client's phone/email or money.
app.get("/api/public/assignment/:token", async (req, res) => {
  const row = (await pool.query(`
    SELECT event_assignments.status, event_assignments.responded_at, event_assignments.note,
           team.name AS team_name,
           leads.name AS client_name, leads.event_type, leads.city, leads.date,
           leads.venue, leads.event_time, leads.soundcheck_time, leads.pcs, leads.slot,
           (SELECT SUM(e.amount) FROM expenses e WHERE e.team_id = event_assignments.team_id AND e.lead_id = event_assignments.lead_id AND e.category = 'artist_fee') AS fee
    FROM event_assignments
    JOIN team ON team.id = event_assignments.team_id
    JOIN leads ON leads.id = event_assignments.lead_id
    WHERE event_assignments.confirm_token = $1
  `, [req.params.token])).rows[0];
  let guest = null;
  if (!row) {
    guest = (await pool.query(`
      SELECT temp_artists.status, temp_artists.responded_at, temp_artists.note, temp_artists.name AS team_name,
             leads.name AS client_name, leads.event_type, leads.city, leads.date,
             leads.venue, leads.event_time, leads.soundcheck_time, leads.pcs, leads.slot,
             (SELECT e.amount FROM expenses e WHERE e.id = temp_artists.expense_id) AS fee
      FROM temp_artists JOIN leads ON leads.id = temp_artists.lead_id WHERE temp_artists.confirm_token = $1
    `, [req.params.token])).rows[0];
  }
  if (!row && !guest) return res.status(404).json({ error: "This link isn't valid — check it was copied in full, or ask for a fresh one." });
  const r0 = row || guest;
  res.json({
    teamName: r0.team_name,
    status: r0.status,
    respondedAt: r0.responded_at,
    note: r0.note,
    experience: packageName(r0.event_type),
    city: r0.city,
    date: r0.date,
    venue: r0.venue,
    eventTime: r0.event_time,
    slot: slotOfLead(r0),
    soundcheckTime: r0.soundcheck_time,
    pcs: r0.pcs,
    fee: r0.fee != null && Number(r0.fee) > 0 ? Number(r0.fee) : null, // their own agreed fee, so they know what they are accepting
  });
});

// Once a gig is accepted the artist can't decline it with the same link — backing out goes through Team TOL (or "Request to cancel" when logged in).
// A note an artist leaves on their accept/decline link is a message to us: it goes into their chat in
// Team Manager → Chat (with the event's place, never the client) and on the Dashboard with a Reply button.
async function assignmentNoteToChat(a, note, status) {
  const text = String(note || "").trim();
  if (!text || !a || !a.team_id) return;
  try {
    const lead = (await pool.query("SELECT name, date, venue, city FROM leads WHERE id = $1", [a.lead_id])).rows[0];
    const member = (await pool.query("SELECT name FROM team WHERE id = $1", [a.team_id])).rows[0];
    const when = lead && lead.date ? new Date(lead.date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }) : "";
    const now = new Date().toISOString();
    const head = `📝 ${status ? (status === "accepted" ? "Accepted" : "Declined") + " · " : ""}${placeOf(lead)}${when ? `, ${when}` : ""}`;
    await pool.query("INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,NULL,false,$3,$4,$5)",
      [uuid(), a.team_id, member ? member.name : "Artist", `${head}\n${text}`, now]);
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
      [uuid(), `💬 ${escHtml(member ? member.name : "An artist")} left a note on ${escHtml(lead ? lead.name : "an event")}${when ? ` (${when})` : ""}: "${escHtml(text)}" · Reply in Team Manager → Chat.`, now]);
  } catch (err) { console.error("Artist note to chat failed (not fatal):", err.message); }
}
const TEAM_KINDS = ["core", "freelance", "support", "social"];
const ALREADY_ACCEPTED_MSG = "You've already accepted this event. To make a change, please contact Team Together, Out Loud directly.";
app.post("/api/public/assignment/:token/respond", async (req, res) => {
  const { status, note } = req.body;
  if (!["accepted", "declined"].includes(status)) return res.status(400).json({ error: "status must be 'accepted' or 'declined'" });
  let a = (await pool.query("SELECT * FROM event_assignments WHERE confirm_token = $1", [req.params.token])).rows[0];
  if (!a) {
    const g = (await pool.query("SELECT * FROM temp_artists WHERE confirm_token = $1", [req.params.token])).rows[0];
    if (!g) return res.status(404).json({ error: "This link isn't valid — check it was copied in full, or ask for a fresh one." });
    if (g.status === "accepted" && status === "declined") return res.status(409).json({ error: ALREADY_ACCEPTED_MSG });
    await pool.query("UPDATE temp_artists SET status = $1, responded_at = $2, note = $3 WHERE id = $4", [status, new Date().toISOString(), note !== undefined ? (note || null) : g.note, g.id]);
    const gl = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [g.lead_id])).rows[0];
    if (gl) {
      logActivity({ user: null }, `${g.name} (guest) ${status} ${gl.name} (${gl.date}) via confirmation link${note ? " with a note" : ""}`, g.lead_id);
      await sendPushToAll(`${status === "accepted" ? "\u2705" : "\u274c"} ${g.name} ${status}`, `${gl.name} (${gl.date})${note ? " \u2014 left a note" : ""}`, "/login", { adminOnly: true });
    }
    res.json({ status, note: note !== undefined ? (note || null) : g.note });
    await checkTeamComplete(g.lead_id);
    return;
  }
  if (a.status === "accepted" && status === "declined") return res.status(409).json({ error: ALREADY_ACCEPTED_MSG });
  await pool.query("UPDATE event_assignments SET status = $1, responded_at = $2, note = $3 WHERE id = $4", [
    status, new Date().toISOString(), note !== undefined ? (note || null) : a.note, a.id,
  ]);
  if (status === "declined") await dropDeclinedFee(a.lead_id, a.team_id);
  if (note !== undefined && String(note || "").trim() && String(note).trim() !== String(a.note || "").trim()) await assignmentNoteToChat(a, note, status);
  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [a.lead_id])).rows[0];
  const member = (await pool.query("SELECT name FROM team WHERE id = $1", [a.team_id])).rows[0];
  if (lead) {
    logActivity({ user: null }, `${member ? member.name : "An artist"} ${status} ${lead.name} (${lead.date}) via confirmation link${note ? " with a note" : ""}`, a.lead_id);
    // A Dashboard flash only works if someone happens to be looking at the
    // Dashboard tab at that exact moment — a real push notification catches
    // it even when nobody's watching, which is the whole point here.
    const emoji = status === "accepted" ? "✅" : "❌";
    await sendPushToAll(
      `${emoji} ${member ? member.name : "An artist"} ${status}`,
      `${lead.name} (${lead.date})${note ? " — left a note" : ""}${status === "accepted" && (await travelGaps({ days: 3650, ticketDays: 0, leadIds: await comboLeadIds(a.lead_id) }).catch(() => [])).some((g) => g.teamId === a.team_id && g.kind !== "ticket") ? " · no travel planned yet" : ""}`,
      "/login",
      { adminOnly: true }
    );
  }
  res.json({ status, note: note !== undefined ? (note || null) : a.note });
  await checkTeamComplete(a.lead_id);
});

// Lets the artist leave/update their note independently of accept/decline —
// e.g. adding "running late, can arrive by 6" after already accepting.
app.post("/api/public/assignment/:token/note", async (req, res) => {
  const { note } = req.body;
  const a = (await pool.query("SELECT * FROM event_assignments WHERE confirm_token = $1", [req.params.token])).rows[0];
  if (!a) {
    const g = (await pool.query("SELECT id FROM temp_artists WHERE confirm_token = $1", [req.params.token])).rows[0];
    if (!g) return res.status(404).json({ error: "This link isn't valid — check it was copied in full, or ask for a fresh one." });
    await pool.query("UPDATE temp_artists SET note = $1 WHERE id = $2", [(note || "").trim() || null, g.id]);
    return res.json({ note: (note || "").trim() || null });
  }
  await pool.query("UPDATE event_assignments SET note = $1 WHERE id = $2", [(note || "").trim() || null, a.id]);
  res.json({ note: (note || "").trim() || null });
  if (String(note || "").trim() && String(note).trim() !== String(a.note || "").trim()) await assignmentNoteToChat(a, note, null);
});

// ---------- Client feedback (no-login form linked from the thank-you message) ----------
// Google Business Profile reviews are on hold for now, so feedback is
// collected directly into the CRM instead and surfaced on the website via
// the existing testimonials block (an admin picks which ones to feature).

// Generates the lead's feedback token on first use, same lazy pattern as
// event_assignments' confirm_token.
app.post("/api/leads/:id/feedback-link", requireAuth, requireSection("leads"), async (req, res) => {
  const lead = (await pool.query("SELECT id, feedback_token FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  let token = lead.feedback_token;
  if (!token) {
    token = uuid();
    await pool.query("UPDATE leads SET feedback_token = $1 WHERE id = $2", [token, lead.id]);
  }
  res.json({ token });
});

// "your wedding", "your satsang" — the occasion as it reads in a sentence to the client.
function occasionPhrase(l) {
  if (l.occasion === "Other") return String(l.occasion_other || "").trim() || packageName(l.event_type);
  if (l.occasion === "Spiritual Gathering / Satsang") return "satsang";
  return l.occasion ? l.occasion.toLowerCase() : packageName(l.event_type);
}

app.get("/api/public/feedback/:token", async (req, res) => {
  const lead = (await pool.query(
    "SELECT id, name, first_name, event_type, date, city, occasion, occasion_other FROM leads WHERE feedback_token = $1",
    [req.params.token]
  )).rows[0];
  if (!lead) return res.status(404).json({ error: "This link isn't valid — check it was copied in full, or ask for a fresh one." });
  const existing = (await pool.query("SELECT rating, message, share_ok FROM feedback WHERE lead_id = $1", [lead.id])).rows[0];
  const review = (await pool.query("SELECT template FROM message_templates WHERE key = 'google_review_link'")).rows[0];
  res.json({
    firstName: String(lead.first_name || lead.name || "").trim().split(/\s+/)[0] || "there",
    occasion: occasionPhrase(lead),
    date: lead.date,
    city: lead.city,
    rating: existing ? existing.rating : null,
    message: existing ? existing.message : null,
    shareOk: existing ? !!existing.share_ok : false,
    // Offered to everyone after they answer, whatever their rating.
    googleReviewLink: review && review.template && review.template !== "none" ? review.template : null,
  });
});

// The rating is saved the moment it's tapped (so a one-tap answer still counts); the note and
// "OK to share" are added by a second call. Leaving out `message` keeps what's already saved.
app.post("/api/public/feedback/:token", async (req, res) => {
  const { rating, message, shareOk } = req.body;
  const parsedRating = parseInt(rating, 10);
  if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
    return res.status(400).json({ error: "Please tap one of the faces first." });
  }
  const lead = (await pool.query("SELECT id, name FROM leads WHERE feedback_token = $1", [req.params.token])).rows[0];
  if (!lead) return res.status(404).json({ error: "This link isn't valid — check it was copied in full, or ask for a fresh one." });
  const note = message === undefined ? undefined : String(message || "").trim().slice(0, 2000) || null;
  const share = shareOk === undefined ? undefined : (shareOk ? 1 : 0);
  const existing = (await pool.query("SELECT id, rating, message FROM feedback WHERE lead_id = $1", [lead.id])).rows[0];
  if (existing) {
    await pool.query("UPDATE feedback SET rating = $1, message = COALESCE($2, CASE WHEN $4 THEN NULL ELSE message END), share_ok = COALESCE($3, share_ok) WHERE id = $5",
      [parsedRating, note ?? null, share ?? null, note === null, existing.id]);
  } else {
    await pool.query("INSERT INTO feedback (id, lead_id, rating, message, created_at, share_ok) VALUES ($1, $2, $3, $4, $5, $6)",
      [uuid(), lead.id, parsedRating, note ?? null, new Date().toISOString(), share ?? 0]);
  }
  if (!existing || existing.rating !== parsedRating) logActivity({ user: null }, `${lead.name} left feedback (${parsedRating}★)`, lead.id);
  res.json({ ok: true });
  // Tell the admins when feedback first arrives, and again if a note is added to it.
  const newNote = note && note !== (existing && existing.message);
  if (!existing || newNote) {
    const faces = ["", "😞", "😐", "🙂", "😊", "😍"];
    const text = `${faces[parsedRating]} ${lead.name} left feedback: ${parsedRating}/5${note ? ` — "${note.slice(0, 140)}${note.length > 140 ? "…" : ""}"` : ""}`;
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(text), new Date().toISOString()]).catch(() => {});
    sendPushToAll("New feedback", text, "/login", { adminOnly: true }).catch(() => {});
  }
});

// ---------- Wrap-up: closing out an event once it's been played ----------
// A played event is done when the client has paid in full, every artist is paid, the client has
// been thanked, and (ideally) they've left feedback. Combos are one booking, so one row.
app.get("/api/wrapup", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const since = new Date(Date.now() - 180 * 86400e3).toISOString().slice(0, 10);
  const leads = (await pool.query(`SELECT id, name, first_name, date, city, venue, event_type, occasion, occasion_other, phone, whatsapp_number,
      final_amount, quote_amount, combo_group_id, is_combo_primary, thanked_at, feedback_token
    FROM leads WHERE stage = 'Completed' AND closed_at IS NULL AND date >= $1 ORDER BY date ASC`, [since])).rows;
  if (!leads.length) return res.json([]);
  const ids = leads.map((l) => l.id);
  const [money, artists, feedback] = await Promise.all([
    pool.query(`SELECT lead_id,
        COALESCE(SUM(amount) FILTER (WHERE type = 'payment' AND status = 'received'), 0) AS received,
        COALESCE(SUM(amount) FILTER (WHERE type = 'client_reimbursement' AND status = 'due'), 0) AS reimb_due
      FROM payments WHERE lead_id = ANY($1::text[]) GROUP BY lead_id`, [ids]).then((r) => r.rows),
    pool.query(`SELECT lead_id, COUNT(DISTINCT team_id) FILTER (WHERE paid = 0) AS unpaid_artists, COALESCE(SUM(amount - paid_amount) FILTER (WHERE paid = 0), 0) AS unpaid
      FROM expenses WHERE lead_id = ANY($1::text[]) AND team_id IS NOT NULL AND approved = 1 AND category IN ('artist_fee', 'reimbursement', 'salary') GROUP BY lead_id`, [ids]).then((r) => r.rows),
    pool.query("SELECT lead_id, rating FROM feedback WHERE lead_id = ANY($1::text[])", [ids]).then((r) => r.rows),
  ]);
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.lead_id, r]));
  const m = by(money), a = by(artists), f = by(feedback);
  const groups = {};
  leads.forEach((l) => (groups[l.combo_group_id || l.id] ||= []).push(l));
  const items = Object.values(groups).map((g) => {
    const lead = g.find((l) => l.is_combo_primary) || g[0];
    const balance = g.reduce((s, l) => s + (l.final_amount || l.quote_amount || 0) - Number(m[l.id]?.received || 0) + Number(m[l.id]?.reimb_due || 0), 0);
    const artistUnpaid = g.reduce((s, l) => s + Number(a[l.id]?.unpaid || 0), 0);
    const rating = g.map((l) => f[l.id]?.rating).find((x) => x) || null;
    return {
      leadId: lead.id, leadIds: g.map((l) => l.id), name: lead.name, firstName: String(lead.first_name || lead.name || "").trim().split(/\s+/)[0],
      date: g.map((l) => l.date).sort().pop(), city: lead.city, place: placeOf(lead), eventType: lead.event_type, occasion: occasionPhrase(lead),
      phone: lead.whatsapp_number || lead.phone || "", feedbackToken: lead.feedback_token,
      balance, artistUnpaid, artistsUnpaid: g.reduce((s, l) => s + Number(a[l.id]?.unpaid_artists || 0), 0),
      thanked: g.some((l) => l.thanked_at), thankedAt: g.map((l) => l.thanked_at).filter(Boolean).sort().pop() || null, rating,
    };
  });
  res.json(items);
});

app.post("/api/leads/:id/close", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const lead = (await pool.query("SELECT id, name, combo_group_id FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  const now = new Date().toISOString();
  if (lead.combo_group_id) await pool.query("UPDATE leads SET closed_at = $1 WHERE combo_group_id = $2 AND closed_at IS NULL", [now, lead.combo_group_id]);
  else await pool.query("UPDATE leads SET closed_at = $1 WHERE id = $2", [now, lead.id]);
  logActivity(req, `Closed ${lead.name} — wrap-up done`, lead.id);
  res.json({ closedAt: now });
});

app.delete("/api/leads/:id/close", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const lead = (await pool.query("SELECT id, name, combo_group_id FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  if (lead.combo_group_id) await pool.query("UPDATE leads SET closed_at = NULL WHERE combo_group_id = $1", [lead.combo_group_id]);
  else await pool.query("UPDATE leads SET closed_at = NULL WHERE id = $1", [lead.id]);
  logActivity(req, `Reopened ${lead.name} for wrap-up`, lead.id);
  res.status(204).end();
});

// Admin — review submissions and pick which ones to feature as testimonials.
app.get("/api/feedback", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT feedback.*, leads.name AS client_name, leads.event_type, leads.date, leads.city
    FROM feedback
    JOIN leads ON leads.id = feedback.lead_id
    ORDER BY feedback.created_at DESC
  `);
  res.json(rows.map((r) => ({
    id: r.id,
    leadId: r.lead_id,
    clientName: r.client_name,
    experience: packageName(r.event_type),
    date: r.date,
    city: r.city,
    rating: r.rating,
    message: r.message,
    createdAt: r.created_at,
    shareOk: !!r.share_ok,
    addedToTestimonials: !!r.added_to_testimonials,
  })));
});

// Folds a feedback submission straight into the existing admin-curated
// testimonials list that the public site already renders — kept a manual,
// one-click step rather than fully automatic so nothing unflattering or
// spammy ends up on the website unreviewed.
app.post("/api/feedback/:id/add-to-testimonials", requireAuth, requireAdmin, async (req, res) => {
  const fb = (await pool.query(`
    SELECT feedback.*, leads.name AS client_name, leads.occasion, leads.occasion_other, leads.event_type, leads.city
    FROM feedback JOIN leads ON leads.id = feedback.lead_id
    WHERE feedback.id = $1
  `, [req.params.id])).rows[0];
  if (!fb) return res.status(404).json({ error: "Feedback not found" });
  if (!fb.message) return res.status(400).json({ error: "This feedback has no written note — there's nothing to show as a quote." });
  const row = (await pool.query("SELECT value FROM site_content WHERE key = 'testimonials'")).rows[0];
  const testimonials = row ? row.value : [];
  // Never put the client's actual name in public testimonials -- the
  // occasion (and city, if known) is what makes it feel specific instead.
  const occasionLabel = fb.occasion === "Other" ? (fb.occasion_other || packageName(fb.event_type)) : (fb.occasion || packageName(fb.event_type));
  const label = `${occasionLabel}${fb.city ? `, ${fb.city}` : ""}`;
  testimonials.push({ name: label, quote: fb.message, videoUrl: "", rating: fb.rating || undefined });
  await pool.query(`
    INSERT INTO site_content (key, value, updated_at) VALUES ('testimonials', $1, $2)
    ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = $2
  `, [JSON.stringify(testimonials), new Date().toISOString()]);
  await pool.query("UPDATE feedback SET added_to_testimonials = 1 WHERE id = $1", [fb.id]);
  res.json({ ok: true });
});

app.delete("/api/feedback/:id", requireAuth, requireAdmin, async (req, res) => {
  const fb = (await pool.query("SELECT * FROM feedback WHERE id = $1", [req.params.id])).rows[0];
  // If this one was already featured on the website, pull it back out of the
  // testimonials list too -- deleting feedback shouldn't leave a stale copy
  // live on the public site.
  if (fb && fb.added_to_testimonials) {
    const row = (await pool.query("SELECT value FROM site_content WHERE key = 'testimonials'")).rows[0];
    if (row && Array.isArray(row.value)) {
      const testimonials = row.value.filter((t) => t.quote !== fb.message);
      await pool.query(
        "UPDATE site_content SET value = $1, updated_at = $2 WHERE key = 'testimonials'",
        [JSON.stringify(testimonials), new Date().toISOString()]
      );
    }
  }
  await pool.query("DELETE FROM feedback WHERE id = $1", [req.params.id]);
  res.json({ ok: true });
});

// ---------- Travel legs (per-artist travel plan for outstation events) ----------
const TRAVEL_MODE_LABELS = { flight: "Flight", train: "Train", bus: "Bus", car: "Car", self: "Self-arranged" };
const TRAVEL_STATUS_LABELS = { not_booked: "Not booked yet", booked: "Booked", self_arranged: "Self-arranged" };

// The order every person sees a journey list in: legs of one trip stay together in the order the organiser set (trip_order),
// and trips / single journeys are ordered by when they start.
function orderLegs(rows) {
  const dep = (l) => String(l.departure_at || "9999");
  const seq = (l) => (l.trip_order != null ? Number(l.trip_order) : 1e6);
  const groups = new Map();
  rows.forEach((l) => { const k = l.group_id || l.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(l); });
  const list = [...groups.values()].map((g) => ({ legs: g.slice().sort((a, b) => seq(a) - seq(b) || dep(a).localeCompare(dep(b))), start: g.map(dep).sort()[0] }));
  list.sort((a, b) => a.start.localeCompare(b.start));
  return list.flatMap((x) => x.legs);
}

async function canViewTravelLegs(user, leadId) {
  if (userHasSection(user, "assign_team") || user.access_level === "admin") return true;
  if (!user.team_id) return false;
  const a = (await pool.query("SELECT 1 FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [leadId, user.team_id])).rows[0];
  return !!a;
}

// Admins' own travel stays private from managers/staff: legs that only involve admins
// are hidden, and admins are dropped from the traveller list of mixed legs.
async function hideAdminTravel(user, legsOut) {
  if (user.access_level === "admin") return legsOut;
  const adminTeamIds = new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  if (adminTeamIds.size === 0) return legsOut;
  return legsOut
    .filter((l) => !(l.members.length > 0 && l.members.every((m) => adminTeamIds.has(m.teamId))))
    .map((l) => ({ ...l, members: l.members.filter((m) => !adminTeamIds.has(m.teamId)) }));
}

async function legIsAdminOnly(user, legId) {
  if (user.access_level === "admin") return false;
  const m = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [legId])).rows;
  if (m.length === 0) return false;
  const admins = new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  return m.every((x) => admins.has(x.team_id));
}
app.get("/api/leads/:id/travel-legs", requireAuth, async (req, res) => {
  if (!(await canViewTravelLegs(req.user, req.params.id))) return res.status(403).json({ error: "Not available for this event" });
  const { rows: legsRaw } = await pool.query(`SELECT travel_legs.*, l.name AS home_event_name, l.venue AS home_event_venue, l.city AS home_event_city, l.date AS home_event_date FROM travel_legs LEFT JOIN leads l ON l.id = travel_legs.lead_id WHERE ${COMBO_LEG_WHERE('travel_legs.')} ORDER BY travel_legs.created_at ASC`, [req.params.id]);
  const comboSet = new Set(await comboLeadIds(req.params.id));
  // A leg that belongs to the NEXT event but leaves from this one: shown here read-only, flagged so the UI can say where to edit it.
  // Seen from the connected event the direction flips: a "return & onward" from Puri is a "going" journey at Guwahati, and a "going & onward" into Guwahati is a "return" at Puri.
  const legs = legsRaw.map((l) => {
    const other = !comboSet.has(l.lead_id);
    const hideClient = req.user.access_level !== "admin" && (req.user.access_level !== "staff" || !!req.user.is_performer); // artists see the place, never the client
    const { home_event_venue, home_event_city, ...rest } = l;
    return { ...rest, home_event_name: hideClient ? placeOf({ venue: home_event_venue, city: home_event_city }) : l.home_event_name, linked_from_other: other, display_type: other ? "onward" : l.leg_type, display_dir: other ? (comboSet.has(l.to_lead_id) ? "going" : "return") : null }; // a journey between two events is an onward journey on both
  });
  const legIds = legs.map((l) => l.id);
  const [members, tickets] = legIds.length > 0 ? await Promise.all([
    pool.query(`SELECT travel_leg_members.leg_id, travel_leg_members.booked, team.id AS team_id, team.name AS team_name FROM travel_leg_members JOIN team ON team.id = travel_leg_members.team_id WHERE leg_id = ANY($1)`, [legIds]),
    pool.query(`SELECT ${DOC_LIST_COLUMNS}, ARRAY(SELECT p.team_id FROM ticket_people p WHERE p.doc_id = documents.id) AS people FROM documents WHERE travel_leg_id = ANY($1) ORDER BY uploaded_at ASC`, [legIds]),
  ]) : [{ rows: [] }, { rows: [] }];
  const withFares = req.user.access_level === "admin" ? await legFare.attachFares(pool, orderLegs(legs)) : orderLegs(legs);
  res.json(await hideAdminTravel(req.user, withFares.map((leg) => ({
    ...legForUser(leg, req.user),
    members: members.rows.filter((m) => m.leg_id === leg.id).map((m) => ({ teamId: m.team_id, name: m.team_name, booked: !!m.booked })),
    tickets: tickets.rows.filter((t) => t.travel_leg_id === leg.id).map((t) => ({ ...t, url: `/api/documents/${t.id}/file` })),
  }))));
});

// Costs already added to an event that could be a journey's ticket.
app.get("/api/leads/:id/fare-expenses", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  res.json(await legFare.fareCandidates(pool, await comboLeadIds(req.params.id)));
});

// Every travel leg across every event, plus any standalone (no lead) entries
// logged directly — this is what the standalone Travel Calendar reads from,
// so a client-linked trip and a manually-logged one show up side by side.
// One call for the Travel Calendar: who is allotted to which event, plus every date each
// artist is already committed (events and travel) so clashes show while planning. Scoped managers
// only get names for their own events — other events appear as just "another event".
// Who is on each upcoming event and whether they have accepted — for the Calendar's "Upcoming events" list.
// A scoped manager only gets the events allotted to them. No money anywhere in this payload.
app.get("/api/crew-status", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const scope = isScopedManager(req.user) ? await assignedLeadIdSet(req.user) : null;
  const today = todayIST();
  const crew = (await pool.query(`
    SELECT ea.lead_id, ea.team_id, ea.status, t.name, t.role
    FROM event_assignments ea JOIN team t ON t.id = ea.team_id JOIN leads l ON l.id = ea.lead_id
    WHERE l.date >= $1 ORDER BY t.name ASC`, [today])).rows;
  const guests = (await pool.query(`
    SELECT ta.lead_id, ta.id, ta.name FROM temp_artists ta JOIN leads l ON l.id = ta.lead_id
    WHERE l.date >= $1 AND ta.migrated_assignment_id IS NULL ORDER BY ta.name ASC`, [today])).rows;
  const ok = (r) => !scope || scope.has(r.lead_id);
  res.json({ crew: crew.filter(ok), guests: guests.filter(ok) });
});

app.get("/api/travel-context", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const scope = isScopedManager(req.user) ? await assignedLeadIdSet(req.user) : null;
  const inScope = (leadId) => !scope || scope.has(leadId);
  const asg = (await pool.query(`
    SELECT ea.id, ea.lead_id, ea.team_id, ea.status, l.name AS lead_name, l.date, l.stage
    FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
    WHERE l.stage IN ('Confirmed', 'Completed')
  `)).rows;
  const assignments = asg.filter((a) => inScope(a.lead_id)).map((a) => ({ id: a.id, lead_id: a.lead_id, team_id: a.team_id, status: a.status }));
  const busy = [];
  asg.filter((a) => a.status !== "declined" && a.date).forEach((a) => busy.push({
    teamId: a.team_id, from: a.date, to: a.date, kind: "event", leadId: a.lead_id,
    label: inScope(a.lead_id) ? a.lead_name : "another event",
  }));
  const legs = (await pool.query(`
    SELECT tl.id, tl.lead_id, tl.departure_at, tl.arrival_at, tl.from_city, tl.to_city, l.name AS lead_name
    FROM travel_legs tl LEFT JOIN leads l ON l.id = tl.lead_id WHERE tl.departure_at IS NOT NULL AND tl.departure_at <> ''
      AND COALESCE(l.stage, '') NOT IN ('Cancelled', 'Not Interested') -- journeys of a called-off event don't keep anyone busy
  `)).rows;
  const mem = legs.length ? (await pool.query("SELECT leg_id, team_id FROM travel_leg_members WHERE leg_id = ANY($1)", [legs.map((l) => l.id)])).rows : [];
  const shaped = await hideAdminTravel(req.user, legs.map((l) => ({ ...l, members: mem.filter((m) => m.leg_id === l.id).map((m) => ({ teamId: m.team_id })) })));
  shaped.forEach((l) => l.members.forEach((m) => busy.push({
    teamId: m.teamId, from: l.departure_at.slice(0, 10), to: (l.arrival_at || l.departure_at).slice(0, 10), kind: "travel", leadId: l.lead_id,
    label: l.lead_id && inScope(l.lead_id) ? `${l.from_city || "?"} → ${l.to_city || "?"} (${l.lead_name || "travel"})` : "travelling",
  })));
  const todayIst = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  (await pool.query("SELECT team_id, date, note FROM artist_unavailable WHERE date >= $1", [todayIst])).rows.forEach((u) => busy.push({
    teamId: u.team_id, from: u.date, to: u.date, kind: "unavailable", leadId: null, label: u.note ? `marked unavailable: ${u.note}` : "marked unavailable",
  }));
  res.json({ assignments, busy });
});


app.get("/api/travel-legs", requireAuth, requireCapability("assign_team"), async (req, res) => {
  let { rows: legs } = await pool.query(`
    SELECT travel_legs.*, leads.name AS lead_name, leads.city AS lead_city,
      -- Its event is off, and no live event (one it links to, or another date of the combo) still needs it.
      (COALESCE(leads.stage, '') IN ('Cancelled', 'Not Interested') AND NOT EXISTS (SELECT 1 FROM leads x
        WHERE (x.id IN (travel_legs.to_lead_id, travel_legs.from_lead_id) OR x.combo_group_id = leads.combo_group_id)
          AND x.stage NOT IN ('Cancelled', 'Not Interested'))) AS called_off
    FROM travel_legs
    LEFT JOIN leads ON leads.id = travel_legs.lead_id
    WHERE travel_legs.cancelled_at IS NULL
    ORDER BY travel_legs.departure_at ASC NULLS LAST, travel_legs.created_at ASC
  `);
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); legs = legs.filter((l) => l.lead_id && ids && ids.has(l.lead_id)); }
  const legIds = legs.map((l) => l.id);
  const [members, tickets] = legIds.length > 0 ? await Promise.all([
    pool.query(`SELECT travel_leg_members.leg_id, travel_leg_members.booked, team.id AS team_id, team.name AS team_name FROM travel_leg_members JOIN team ON team.id = travel_leg_members.team_id WHERE leg_id = ANY($1)`, [legIds]),
    pool.query(`SELECT ${DOC_LIST_COLUMNS}, ARRAY(SELECT p.team_id FROM ticket_people p WHERE p.doc_id = documents.id) AS people FROM documents WHERE travel_leg_id = ANY($1) ORDER BY uploaded_at ASC`, [legIds]),
  ]) : [{ rows: [] }, { rows: [] }];
  if (req.user.access_level === "admin") legs = await legFare.attachFares(pool, legs);
  res.json(await hideAdminTravel(req.user, legs.map((leg) => ({
    ...legForUser(leg, req.user),
    members: members.rows.filter((m) => m.leg_id === leg.id).map((m) => ({ teamId: m.team_id, name: m.team_name, booked: !!m.booked })),
    tickets: tickets.rows.filter((t) => t.travel_leg_id === leg.id).map((t) => ({ ...t, url: `/api/documents/${t.id}/file` })),
  }))));
});

// ---- Cancelled trips (Travel Desk → Cancelled). The journey leaves its event, its people and its trip, all remembered in
// cancelled_was, so it drops out of every plan, reminder and busy check. Tickets and a paid fare stay. Restoring puts it back.
app.get("/api/travel-legs/cancelled", requireAuth, requireCapability("assign_team"), async (req, res) => {
  let legs = (await pool.query(`SELECT tl.*, l.name AS lead_name, l.city AS lead_city, l.stage AS lead_stage FROM travel_legs tl LEFT JOIN leads l ON l.id = tl.cancelled_lead_id
    WHERE tl.cancelled_at IS NOT NULL ORDER BY tl.cancelled_at DESC`)).rows;
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); legs = legs.filter((l) => l.cancelled_lead_id && ids && ids.has(l.cancelled_lead_id)); }
  const legIds = legs.map((l) => l.id);
  const tickets = legIds.length ? (await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents WHERE travel_leg_id = ANY($1) ORDER BY uploaded_at ASC`, [legIds])).rows : [];
  if (req.user.access_level === "admin") legs = await legFare.attachFares(pool, legs);
  res.json(await hideAdminTravel(req.user, legs.map(({ cancelled_was: was, ...leg }) => ({
    ...legForUser(leg, req.user), lead_id: leg.cancelled_lead_id,
    members: ((was && was.members) || []).map((m) => ({ teamId: m.teamId, name: m.name, booked: !!m.booked })),
    tickets: tickets.filter((t) => t.travel_leg_id === leg.id).map((t) => ({ ...t, url: `/api/documents/${t.id}/file` })),
  }))));
});
const tripName = (l) => l.mode === "stay" ? `Hotel stay in ${l.to_city || l.from_city || "?"}` : `${TRAVEL_MODE_LABELS[l.mode] || "Travel"} ${[l.from_city, l.to_city].filter(Boolean).join(" → ")}`.trim();
app.post("/api/travel-legs/:id/cancel", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const leg = (await pool.query("SELECT * FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg) return res.status(404).json({ error: "This trip isn't there any more. Refresh the page." });
  if (leg.cancelled_at) return res.status(409).json({ error: "This trip is already cancelled." });
  if (isScopedManager(req.user) && !(await leadInManagerScope(req.user, leg.lead_id))) return scopeDeny(res);
  if (await legIsAdminOnly(req.user, leg.id)) return res.status(403).json({ error: "Not available" });
  const owes = req.user.access_level === "admin" && req.body.clientOwes && typeof req.body.clientOwes === "object" ? req.body.clientOwes : null;
  if (owes && owes.keep === "part" && !(Math.round(Number(owes.amount)) > 0)) return res.status(400).json({ error: "Enter the cancellation charge the client still owes." });
  // The refund on a paid ticket, or the charge for cancelling one not paid yet. Checked before anything is changed.
  const admin = req.user.access_level === "admin", rf = admin && req.body.refund && typeof req.body.refund === "object" ? req.body.refund : null;
  const fareT = rf ? await refunds.legTarget(pool, leg.id) : null;
  const charge = admin && req.body.charge ? Math.round(Number(req.body.charge)) : 0;
  if (charge < 0 || !Number.isFinite(charge)) return res.status(400).json({ error: "Enter the cancellation charge." });
  if (fareT && rf.status !== "none") { const v = refunds.check(fareT, await refunds.rowsOf(pool, fareT), rf, todayIST()); if (v.error) return res.status(400).json(v); }
  const by = await actorName(req.user), now = new Date().toISOString(), reason = cleanText(req.body.reason, 200);
  const client = await pool.connect();
  let members;
  try {
    await client.query("BEGIN");
    members = (await client.query("SELECT m.team_id AS \"teamId\", t.name, m.booked FROM travel_leg_members m JOIN team t ON t.id = m.team_id WHERE m.leg_id = $1", [leg.id])).rows;
    const was = { lead_id: leg.lead_id, to_lead_id: leg.to_lead_id, from_lead_id: leg.from_lead_id, group_id: leg.group_id, trip_order: leg.trip_order, members };
    const won = await client.query(`UPDATE travel_legs SET cancelled_at = $2, cancelled_by = $3, cancelled_reason = $4, cancelled_was = $5, cancelled_lead_id = lead_id,
      lead_id = NULL, to_lead_id = NULL, from_lead_id = NULL, group_id = NULL, team_id = NULL, updated_at = $2 WHERE id = $1 AND cancelled_at IS NULL`, [leg.id, now, by, reason, JSON.stringify(was)]);
    if (!won.rowCount) { await client.query("ROLLBACK"); return res.status(409).json({ error: "This trip is already cancelled." }); }
    await client.query("DELETE FROM travel_leg_members WHERE leg_id = $1", [leg.id]);
    if (leg.group_id) await client.query("UPDATE travel_legs SET group_id = NULL WHERE group_id = $1 AND (SELECT COUNT(*) FROM travel_legs x WHERE x.group_id = $1) = 1", [leg.group_id]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK").catch(() => {}); throw err; }
  finally { client.release(); }
  if (!(charge > 0 && await legFare.chargeForCancel(pool, leg.id, charge))) await legFare.dropUnpaidFare(pool, leg.id, unbillExpense);
  await legFare.settleCancelledFare(pool, leg.id, owes, unbillExpense);
  let refundError = null;
  if (fareT && rf.status === "none") await refunds.setNone(pool, fareT, true);
  else if (fareT) {
    const r = await refunds.add(pool, fareT.col === "expense_id" ? { expenseId: fareT.id } : { sharedCostId: fareT.id }, rf, { today: todayIST(), by, accountOk: validPayAccount }).catch((e) => { console.error("Refund not saved:", e.message); return { error: "The trip is cancelled, but its refund didn't save. Enter it from Refunds to collect." }; });
    if (r.error) refundError = r.error; else logRefund(req, r);
  }
  const day = String(leg.departure_at || "").slice(0, 10), last = [day, String(leg.arrival_at || "").slice(0, 10)].sort().pop();
  logActivity(req, `Cancelled trip: ${tripName(leg)}${isDayString(day) ? " on " + shortDay(day) : ""}${reason ? ` (${reason})` : ""}`, leg.lead_id || null);
  res.json({ ok: true, refundError });
  if (req.body.notify && (!last || last >= todayIST())) {
    for (const m of members) await addTravelNotification(m.teamId, `${tripName(leg)}${isDayString(day) ? " on " + shortDay(day) : ""} is cancelled, so please don't travel on it. Your latest travel plan is in My Events.`, now).catch(() => {});
  }
});
app.post("/api/travel-legs/:id/restore", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const leg = (await pool.query("SELECT * FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg || !leg.cancelled_at) return res.status(404).json({ error: "This trip isn't in Cancelled any more. Refresh the page." });
  if (isScopedManager(req.user) && !(await leadInManagerScope(req.user, leg.cancelled_lead_id))) return scopeDeny(res);
  const was = leg.cancelled_was || {};
  const ids = (was.members || []).map((m) => m.teamId);
  const people = ids.length ? (await pool.query("SELECT id FROM team WHERE id = ANY($1)", [ids])).rows.map((r) => r.id) : [];
  const dups = leg.mode === "stay" ? [] : await sectorDuplicateNames({ leadId: leg.cancelled_lead_id || null, fromCity: leg.from_city, toCity: leg.to_city, departureAt: leg.departure_at, teamIds: people, excludeLegId: leg.id });
  if (dups.length) return res.status(400).json({ error: `${dups.join(", ")} already ${dups.length > 1 ? "have" : "has"} another ${leg.from_city} → ${leg.to_city} journey for this event. Cancel that one first.` });
  const live = async (id) => (id && (await pool.query("SELECT 1 FROM leads WHERE id = $1", [id])).rows.length ? id : null);
  const group = was.group_id && (await pool.query("SELECT 1 FROM travel_legs WHERE group_id = $1", [was.group_id])).rows.length ? was.group_id : null;
  const [to, from] = [await live(was.to_lead_id), await live(was.from_lead_id)];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE travel_legs SET lead_id = cancelled_lead_id, to_lead_id = $2, from_lead_id = $3, group_id = $4, cancelled_at = NULL, cancelled_by = NULL,
      cancelled_reason = NULL, cancelled_was = NULL, cancelled_lead_id = NULL, updated_at = $5 WHERE id = $1`, [leg.id, to, from, group, new Date().toISOString()]);
    for (const t of people) await client.query("INSERT INTO travel_leg_members (id, leg_id, team_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [uuid(), leg.id, t]);
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK").catch(() => {}); throw err; }
  finally { client.release(); }
  await refreshLegBooking(leg.id);
  // The trip is on again, so a client who was left owing only the cancellation charge owes the full ticket.
  await legFare.releaseUsedFare(pool, leg.id);
  await pool.query("UPDATE payments p SET amount = e.amount FROM expenses e WHERE e.travel_leg_id = $1 AND p.expense_id = e.id AND p.status = 'due'", [leg.id]);
  logActivity(req, `Restored trip: ${tripName(leg)}`, leg.cancelled_lead_id || null);
  res.json({ ok: true });
});

// Same person, same sector (from -> to), same event = a duplicate travel plan.
async function sectorDuplicateNames({ leadId, fromCity, toCity, departureAt, teamIds, excludeLegId }) {
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
  const f = norm(fromCity), t = norm(toCity);
  if (!f || !t || !Array.isArray(teamIds) || teamIds.length === 0) return [];
  const { rows } = await pool.query(`
    SELECT travel_legs.id, travel_legs.from_city, travel_legs.to_city, travel_legs.departure_at, travel_leg_members.team_id, team.name
    FROM travel_legs
    JOIN travel_leg_members ON travel_leg_members.leg_id = travel_legs.id
    JOIN team ON team.id = travel_leg_members.team_id
    WHERE travel_leg_members.team_id = ANY($1) AND ($2::text IS NULL OR travel_legs.id <> $2)
      AND ${leadId ? "travel_legs.lead_id = ANY($3::text[])" : "travel_legs.lead_id IS NULL AND LEFT(COALESCE(travel_legs.departure_at, ''), 10) = $3"}
  `, [teamIds, excludeLegId || null, leadId ? await comboLeadIds(leadId) : String(departureAt || "").slice(0, 10)]);
  return [...new Set(rows.filter((r) => norm(r.from_city) === f && norm(r.to_city) === t).map((r) => r.name))];
}
// Same place under different names: airport/station codes and old names count as the city.
const CITY_ALIASES = {
  ccu: "kolkata", calcutta: "kolkata", hwh: "kolkata", howrah: "kolkata", sdah: "kolkata", sealdah: "kolkata", kolkatta: "kolkata",
  ixb: "siliguri", bagdogra: "siliguri", njp: "siliguri", "new jalpaiguri": "siliguri",
  gau: "guwahati", ghy: "guwahati", gauhati: "guwahati",
  del: "delhi", ndls: "delhi", "new delhi": "delhi", dli: "delhi", nzm: "delhi",
  bom: "mumbai", bombay: "mumbai", cstm: "mumbai", maa: "chennai", madras: "chennai", mas: "chennai",
  blr: "bengaluru", bangalore: "bengaluru", sbc: "bengaluru", hyd: "hyderabad", sc: "hyderabad",
  bbi: "bhubaneswar", bbs: "bhubaneswar", ixr: "ranchi", pat: "patna", pnbe: "patna", jai: "jaipur", jp: "jaipur",
  udr: "udaipur", amd: "ahmedabad", adi: "ahmedabad", ixa: "agartala", dib: "dibrugarh", ixd: "prayagraj", allahabad: "prayagraj",
  bdq: "vadodara", baroda: "vadodara", lko: "lucknow", vns: "varanasi", bsb: "varanasi", gay: "gaya", ktm: "kathmandu",
};
function placeKey(v) {
  const k = String(v || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/\b(airport|railway station|station|jn|junction|international)\b/g, "").trim();
  return CITY_ALIASES[k] || k;
}

// The same person on two journeys leaving on the same day that don't connect (the second must start
// where the first ends) is almost always a double booking. Night stays don't count.
// Each day a journey moves someone: the departure, plus the way back for a round trip logged as one
// entry (a going leg with a later return date). Same rule as the Travel Calendar's pills.
function legMovements(l) {
  if ((l.mode || "") === "stay") return [];
  const base = String(l.leg_type || "").replace(/_onward$/, "");
  const single = base === "return" || l.leg_type === "onward";
  const dep = String(l.departure_at || "").slice(0, 10), arr = String(l.arrival_at || "").slice(0, 10);
  const out = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(dep)) out.push({ day: dep, from: l.from_city, to: l.to_city });
  if (!single && /^\d{4}-\d{2}-\d{2}$/.test(arr) && arr !== dep) out.push({ day: arr, from: l.to_city, to: l.from_city });
  return out;
}

// The same person on two journeys on the same day that don't connect (the second must start where the
// first ends) is almost always a double booking. Night stays don't count.
async function sameDayTravelClashes({ teamIds, departureAt, arrivalAt, fromCity, toCity, mode, legType, excludeLegId }) {
  const mine = legMovements({ mode, leg_type: legType, departure_at: departureAt, arrival_at: arrivalAt, from_city: fromCity, to_city: toCity });
  if (!mine.length || !Array.isArray(teamIds) || !teamIds.length) return [];
  const days = mine.map((m) => m.day);
  const rows = (await pool.query(`
    SELECT tl.id, tl.from_city, tl.to_city, tl.mode, tl.leg_type, tl.departure_at, tl.arrival_at, l.name AS lead_name, tlm.team_id, team.name
    FROM travel_legs tl
    JOIN travel_leg_members tlm ON tlm.leg_id = tl.id
    JOIN team ON team.id = tlm.team_id
    LEFT JOIN leads l ON l.id = tl.lead_id
    WHERE tlm.team_id = ANY($1) AND COALESCE(tl.mode, '') <> 'stay' AND ($3::text IS NULL OR tl.id <> $3)
      AND COALESCE(l.stage, '') NOT IN ('Cancelled', 'Not Interested')
      AND (LEFT(COALESCE(tl.departure_at, ''), 10) = ANY($2) OR LEFT(COALESCE(tl.arrival_at, ''), 10) = ANY($2))`, [teamIds, days, excludeLegId || null])).rows;
  const byPerson = new Map();
  for (const o of rows) {
    for (const om of legMovements(o)) {
      for (const m of mine) {
        if (om.day !== m.day) continue;
        const connects = placeKey(om.to) === placeKey(m.from) || placeKey(m.to) === placeKey(om.from);
        if (connects) continue;
        if (!byPerson.has(o.name)) byPerson.set(o.name, []);
        const route = `${String(om.from || "?").trim()} → ${String(om.to || "?").trim()}${o.lead_name ? ` (${o.lead_name})` : ""}`;
        if (!byPerson.get(o.name).includes(route)) byPerson.get(o.name).push(route);
      }
    }
  }
  return [...byPerson.entries()].map(([name, routes]) => ({ name, routes }));
}
function travelClashMessage(clashes, day) {
  const d = new Date(String(day).slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  return `Already travelling on ${d}:\n${clashes.map((c) => `• ${c.name}: ${c.routes.join(", ")}`).join("\n")}\n\nThis journey doesn't connect with that one — is it a double booking?`;
}

function dupTravelMessage(names, fromCity, toCity) {
  return `${names.join(", ")} already ${names.length > 1 ? "have" : "has"} a travel plan for ${String(fromCity).trim()} \u2192 ${String(toCity).trim()} on this event. Edit that one instead of creating a duplicate.`;
}

app.post("/api/travel-legs", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const { leadId, label, teamIds, mode, fromCity, toCity, departureAt, arrivalAt, bookingRef, status } = req.body;
  const notes = req.user.access_level === "admin" ? req.body.notes : null;
  const managerNotes = req.body.managerNotes || null;
  if (!label || !label.trim()) return res.status(400).json({ error: "A label is required for manually-logged travel" });
  let linkLeadId = null;
  if (leadId) {
    if (!(await pool.query("SELECT 1 FROM leads WHERE id = $1", [leadId])).rows[0]) return res.status(404).json({ error: "Event not found" });
    linkLeadId = leadId;
  }
  { const dups = await sectorDuplicateNames({ leadId: linkLeadId, fromCity, toCity, departureAt, teamIds }); if (dups.length) return res.status(400).json({ error: dupTravelMessage(dups, fromCity, toCity) }); }
  if (!req.body.confirmClash) { const c = await sameDayTravelClashes({ teamIds, departureAt, arrivalAt, fromCity, toCity, mode, legType: req.body.legType }); if (c.length) return res.status(409).json({ code: "travel_clash", error: travelClashMessage(c, departureAt) }); }
  const id = uuid();
  const now = new Date().toISOString();
  await pool.query(`
    INSERT INTO travel_legs (id, lead_id, label, mode, from_city, to_city, departure_at, arrival_at, booking_ref, status, notes, manager_notes, created_at, updated_at, leg_type, preferred_service, travel_class, food_included, departure_time, arrival_time, booked_by)
    VALUES ($1, $13, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $14, $15, $16, $17, $18, $19, $20)
  `, [id, label.trim(), mode || null, fromCity || null, toCity || null, departureAt || null, arrivalAt || null, bookingRef || null, status || "not_booked", notes || null, managerNotes, now, linkLeadId, cleanLegType(req.body.legType), cleanText(req.body.preferredService), cleanText(req.body.travelClass, 60), cleanFood(req.body.foodIncluded), cleanTime(req.body.departureTime), cleanTime(req.body.arrivalTime), cleanBookedBy(req.body.bookedBy)]);
  for (const teamId of (Array.isArray(teamIds) ? teamIds : [])) {
    await pool.query(`INSERT INTO travel_leg_members (id, leg_id, team_id) VALUES ($1, $2, $3)`, [uuid(), id, teamId]);
  }
  await saveLegCancel(id, req.body);
  await saveReturnTicket(id, req.body);
  await saveStay(id, req.body);
  logActivity(req, `Travel logged manually: ${label.trim()}`, linkLeadId);
  res.status(201).json({ id, fareError: await saveFareFor(req, id) });
});

// Booked tickets whose free/charged cancellation window closes within the next 3 days, on events where
// the ticket may not be needed: the event is cancelled, or someone on the ticket isn't a confirmed artist.
app.get("/api/travel-legs/cancel-windows", requireAuth, requireAdmin, async (req, res) => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const ist = (d) => { const x = new Date(d.getTime() + 5.5 * 3600000); return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}T${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}`; };
  const from = ist(now), to = ist(new Date(now.getTime() + 3 * 86400000));
  const legs = (await pool.query(`
    SELECT tl.id, tl.lead_id, tl.mode, tl.from_city, tl.to_city, tl.departure_at, tl.cancel_policy, tl.cancel_until, tl.cancel_note, l.stage
    FROM travel_legs tl JOIN leads l ON l.id = tl.lead_id
    WHERE tl.booked_by = 'tol' AND tl.cancel_policy IN ('free', 'charge') AND tl.cancel_until IS NOT NULL
      AND (COALESCE(tl.status, 'not_booked') <> 'not_booked' OR EXISTS (SELECT 1 FROM travel_leg_members b WHERE b.leg_id = tl.id AND b.booked = 1)) AND tl.cancel_until >= $1 AND tl.cancel_until <= $2`, [from.slice(0, 10), to])).rows
    .filter((l) => (l.cancel_until.length === 10 ? l.cancel_until + "T23:59" : l.cancel_until) >= from);
  if (!legs.length) return res.json([]);
  const ids = legs.map((l) => l.id);
  const mem = (await pool.query(`SELECT tlm.leg_id, team.name, ea.status FROM travel_leg_members tlm JOIN team ON team.id = tlm.team_id
    JOIN travel_legs tl ON tl.id = tlm.leg_id LEFT JOIN event_assignments ea ON ea.team_id = tlm.team_id AND ea.lead_id = tl.lead_id
    WHERE tlm.leg_id = ANY($1)`, [ids])).rows;
  res.json(legs.map((l) => {
    const unsure = mem.filter((m) => m.leg_id === l.id && m.status !== "accepted").map((m) => m.name);
    return { ...l, unsure };
  }).filter((l) => l.stage === "Cancelled" || l.unsure.length));
});

// Put a leg in the same trip as another leg of the same event (the other leg's trip id, or its own id if it has none yet).
// Number a trip's legs 0,1,2… (existing order = trip_order, then departure date); `last` puts one leg at the end.
async function renumberTrip(groupId, lastId) {
  const rows = (await pool.query("SELECT id FROM travel_legs WHERE group_id = $1 ORDER BY trip_order ASC NULLS LAST, departure_at ASC NULLS LAST, created_at ASC", [groupId])).rows.map((r) => r.id);
  if (lastId && rows.includes(lastId)) rows.splice(rows.indexOf(lastId), 1), rows.push(lastId);
  for (let i = 0; i < rows.length; i++) await pool.query("UPDATE travel_legs SET trip_order = $1 WHERE id = $2", [i, rows[i]]);
}
app.post("/api/travel-legs/:id/move", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const leg = (await pool.query("SELECT id, lead_id, group_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg || !leg.group_id) return res.status(400).json({ error: "This journey isn't part of a trip" });
  if (isScopedManager(req.user) && !(await leadInManagerScope(req.user, leg.lead_id))) return scopeDeny(res);
  await renumberTrip(leg.group_id);
  const rows = (await pool.query("SELECT id FROM travel_legs WHERE group_id = $1 ORDER BY trip_order ASC", [leg.group_id])).rows.map((r) => r.id);
  const i = rows.indexOf(leg.id), j = i + (Number((req.body || {}).dir) < 0 ? -1 : 1);
  if (j >= 0 && j < rows.length) { [rows[i], rows[j]] = [rows[j], rows[i]]; for (let k = 0; k < rows.length; k++) await pool.query("UPDATE travel_legs SET trip_order = $1 WHERE id = $2", [k, rows[k]]); }
  res.json({ ok: true });
});
// Combine several separate journeys of one event into a single trip, in the order given.
app.post("/api/leads/:id/combine-legs", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user) && !(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : [];
  if (ids.length < 2) return res.status(400).json({ error: "Pick at least two journeys" });
  const rows = (await pool.query("SELECT id, group_id FROM travel_legs WHERE lead_id = $1 AND id = ANY($2)", [req.params.id, ids])).rows;
  if (rows.length !== ids.length) return res.status(400).json({ error: "Those journeys aren't all part of this event" });
  const g = rows.find((r) => r.group_id)?.group_id || ids[0];
  const old = [...new Set(rows.map((r) => r.group_id).filter((x) => x && x !== g))];
  await pool.query("UPDATE travel_legs SET group_id = $1 WHERE id = ANY($2) OR group_id = ANY($3)", [g, ids, old]);
  for (let i = 0; i < ids.length; i++) await pool.query("UPDATE travel_legs SET trip_order = $1 WHERE id = $2", [i, ids[i]]);
  res.json({ ok: true, groupId: g });
});
async function joinLegGroup(legId, otherId) {
  const both = (await pool.query("SELECT id, lead_id, group_id FROM travel_legs WHERE id = ANY($1)", [[legId, otherId]])).rows;
  const a = both.find((r) => r.id === legId), b = both.find((r) => r.id === otherId);
  if (!a || !b || a.lead_id !== b.lead_id) return null;
  const g = b.group_id || b.id;
  await pool.query("UPDATE travel_legs SET group_id = $1 WHERE id = ANY($2)", [g, [legId, otherId]]);
  await renumberTrip(g, legId);
  return g;
}
app.post("/api/travel-legs/:id/group", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const lg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0]; if (lg && !(await leadInManagerScope(req.user, lg.lead_id))) return scopeDeny(res); }
  const g = await joinLegGroup(req.params.id, String((req.body || {}).withLegId || ""));
  if (!g) return res.status(400).json({ error: "Those two journeys aren't part of the same event" });
  res.json({ ok: true, groupId: g });
});
app.post("/api/travel-legs/:id/ungroup", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const lg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0]; if (lg && !(await leadInManagerScope(req.user, lg.lead_id))) return scopeDeny(res); }
  const leg = (await pool.query("SELECT id, group_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg) return res.status(404).json({ error: "Travel leg not found" });
  await pool.query("UPDATE travel_legs SET group_id = NULL WHERE id = $1", [leg.id]);
  // A trip left with a single leg is just a journey again.
  if (leg.group_id) await pool.query("UPDATE travel_legs SET group_id = NULL WHERE group_id = $1 AND (SELECT COUNT(*) FROM travel_legs x WHERE x.group_id = $1) = 1", [leg.group_id]);
  res.json({ ok: true });
});

app.post("/api/leads/:id/travel-legs", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  const { teamIds, mode, fromCity, toCity, departureAt, arrivalAt, bookingRef, status } = req.body;
  const legType = cleanLegType(req.body.legType);
  const toLeadId = await cleanToLead(req.body.toLeadId, req.params.id, legType, "return_onward");
  const fromLeadId = await cleanToLead(req.body.fromLeadId, req.params.id, legType, "going_onward");
  const notes = req.user.access_level === "admin" ? req.body.notes : null;
  const managerNotes = req.body.managerNotes || null;
  if (!Array.isArray(teamIds) || teamIds.length === 0) return res.status(400).json({ error: "Select at least one artist" });
  if (mode !== "stay") { const fc = fromCity, tc = toCity || lead.city; const dups = await sectorDuplicateNames({ leadId: req.params.id, fromCity: fc, toCity: tc, teamIds }); if (dups.length) return res.status(400).json({ error: dupTravelMessage(dups, fc, tc) }); }
  if (!req.body.confirmClash) { const c = await sameDayTravelClashes({ teamIds, departureAt, arrivalAt, fromCity, toCity: toCity || lead.city, mode, legType }); if (c.length) return res.status(409).json({ code: "travel_clash", error: travelClashMessage(c, departureAt) }); }
  const id = uuid();
  const now = new Date().toISOString();
  await pool.query(`
    INSERT INTO travel_legs (id, lead_id, mode, from_city, to_city, departure_at, arrival_at, booking_ref, status, notes, manager_notes, created_at, updated_at, leg_type, preferred_service, travel_class, food_included, departure_time, arrival_time, to_lead_id, from_lead_id, booked_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
  `, [id, req.params.id, mode || null, fromCity || null, toCity || lead.city || null, departureAt || null, arrivalAt || null, bookingRef || null, status || "not_booked", notes || null, managerNotes, now, legType, cleanText(req.body.preferredService), cleanText(req.body.travelClass, 60), cleanFood(req.body.foodIncluded), cleanTime(req.body.departureTime), cleanTime(req.body.arrivalTime), toLeadId, fromLeadId, cleanBookedBy(req.body.bookedBy)]);
  for (const teamId of teamIds) {
    await pool.query(`INSERT INTO travel_leg_members (id, leg_id, team_id) VALUES ($1, $2, $3)`, [uuid(), id, teamId]);
  }
  await saveLegCancel(id, req.body);
  await saveReturnTicket(id, req.body);
  await saveStay(id, req.body);
  if (req.body.groupWith) await joinLegGroup(id, req.body.groupWith);
  if (req.body.groupWith && req.body.insertAfter) { // a stay (or leg) placed right after a chosen leg instead of at the end
    const g = (await pool.query("SELECT group_id FROM travel_legs WHERE id = $1", [id])).rows[0];
    if (g && g.group_id) {
      const ids = (await pool.query("SELECT id FROM travel_legs WHERE group_id = $1 ORDER BY trip_order ASC NULLS LAST", [g.group_id])).rows.map((r) => r.id).filter((x) => x !== id);
      const at = ids.indexOf(String(req.body.insertAfter));
      if (at >= 0) { ids.splice(at + 1, 0, id); for (let i = 0; i < ids.length; i++) await pool.query("UPDATE travel_legs SET trip_order = $1 WHERE id = $2", [i, ids[i]]); }
    }
  }
  const members = (await pool.query(`SELECT name FROM team WHERE id = ANY($1)`, [teamIds])).rows;
  if (mode !== "stay") await pool.query("UPDATE leads SET no_travel = FALSE WHERE no_travel AND id = ANY($1)", [await comboLeadIds(req.params.id)]); // travel turned out to be needed
  res.status(201).json({ id, fareError: await saveFareFor(req, id) });
  if (members.length > 0) {
    logActivity(req, `Travel added for ${members.map((m) => m.name).join(", ")}: ${lead.name} (${lead.date})`, lead.id);
    for (const teamId of teamIds) {
      await addTravelNotification(teamId, `Your travel details for ${await artistEventPhrase(lead.id)} on ${lead.date} have been added — check My Events.`, now).catch(() => {});
    }
  }
});

app.patch("/api/travel-legs/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const lg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0]; if (lg && !(await leadInManagerScope(req.user, lg.lead_id))) return scopeDeny(res); }
  const leg = (await pool.query("SELECT * FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg) return res.status(404).json({ error: "Travel leg not found" });
  if (leg.cancelled_at) return res.status(409).json({ error: "This trip is cancelled. Restore it in Travel Desk → Cancelled first." });
  if (await legIsAdminOnly(req.user, req.params.id)) return res.status(403).json({ error: "Not available" });
  {
    const curMembers = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [req.params.id])).rows.map((r) => r.team_id);
    const fc = req.body.fromCity !== undefined ? req.body.fromCity : leg.from_city;
    const tc = req.body.toCity !== undefined ? req.body.toCity : leg.to_city;
    const lid = req.body.leadId !== undefined ? req.body.leadId : leg.lead_id;
    const dups = leg.mode === "stay" ? [] : await sectorDuplicateNames({ leadId: lid || null, fromCity: fc, toCity: tc, departureAt: req.body.departureAt !== undefined ? req.body.departureAt : leg.departure_at, teamIds: Array.isArray(req.body.teamIds) ? req.body.teamIds : curMembers, excludeLegId: req.params.id });
    if (dups.length) return res.status(400).json({ error: dupTravelMessage(dups, fc, tc) });
    const touched = ["teamIds", "departureAt", "arrivalAt", "fromCity", "toCity", "mode", "legType"].some((k) => req.body[k] !== undefined);
    if (touched && !req.body.confirmClash) {
      const dep = req.body.departureAt !== undefined ? req.body.departureAt : leg.departure_at;
      const mem = Array.isArray(req.body.teamIds) ? req.body.teamIds : curMembers;
      // only people this edit adds or moves are checked when just the line-up changes
      const who = Array.isArray(req.body.teamIds) && ["departureAt", "arrivalAt", "fromCity", "toCity", "mode", "legType"].every((k) => req.body[k] === undefined) ? mem.filter((id) => !curMembers.includes(id)) : mem;
      const c = await sameDayTravelClashes({ teamIds: who, departureAt: dep, arrivalAt: req.body.arrivalAt !== undefined ? req.body.arrivalAt : leg.arrival_at, fromCity: fc, toCity: tc, mode: req.body.mode !== undefined ? req.body.mode : leg.mode, legType: req.body.legType !== undefined ? req.body.legType : leg.leg_type, excludeLegId: req.params.id });
      if (c.length) return res.status(409).json({ code: "travel_clash", error: travelClashMessage(c, dep) });
    }
  }
  const fields = ["mode", "from_city", "to_city", "departure_at", "arrival_at", "booking_ref", "status", "notes", "manager_notes", "label", "lead_id", "leg_type", "preferred_service", "travel_class", "food_included", "departure_time", "arrival_time", "to_lead_id", "from_lead_id", "booked_by", "cancel_policy", "cancel_until", "cancel_note"];
  const keyFor = (f) => (f === "cancel_policy" ? "cancelPolicy" : f === "cancel_until" ? "cancelUntil" : f === "cancel_note" ? "cancelNote" : f === "manager_notes" ? "managerNotes" : f === "from_city" ? "fromCity" : f === "to_city" ? "toCity" : f === "departure_at" ? "departureAt" : f === "arrival_at" ? "arrivalAt" : f === "booking_ref" ? "bookingRef" : f === "lead_id" ? "leadId" : f === "leg_type" ? "legType" : f === "preferred_service" ? "preferredService" : f === "travel_class" ? "travelClass" : f === "food_included" ? "foodIncluded" : f === "departure_time" ? "departureTime" : f === "arrival_time" ? "arrivalTime" : f === "to_lead_id" ? "toLeadId" : f === "from_lead_id" ? "fromLeadId" : f === "booked_by" ? "bookedBy" : f);
  const updates = [];
  const values = [];
  fields.forEach((f) => {
    if (f === "notes" && req.user.access_level !== "admin") return; // admin-only remarks
    const key = keyFor(f);
    if (f === "to_lead_id" || f === "from_lead_id") return; // handled below, once the leg type is known
    if ((f === "departure_time" || f === "arrival_time") && req.body[key] && !cleanTime(req.body[key])) return; // ignore a malformed time instead of wiping the saved one
    if (req.body[key] !== undefined) { values.push(f === "leg_type" ? cleanLegType(req.body[key]) : f === "food_included" ? cleanFood(req.body[key]) : (f === "departure_time" || f === "arrival_time") ? cleanTime(req.body[key]) : f === "preferred_service" ? cleanText(req.body[key]) : f === "travel_class" ? cleanText(req.body[key], 60) : f === "booked_by" ? cleanBookedBy(req.body[key]) : f === "cancel_policy" ? cleanCancelPolicy(req.body[key]) : f === "cancel_until" ? cleanCancelUntil(req.body[key]) : f === "cancel_note" ? cleanText(req.body[key], 200) : req.body[key]); updates.push(`${f} = $${values.length}`); }
  });
  if (req.body.toLeadId !== undefined || req.body.fromLeadId !== undefined || req.body.legType !== undefined) {
    const finalType = req.body.legType !== undefined ? cleanLegType(req.body.legType) : leg.leg_type;
    const wanted = req.body.toLeadId !== undefined ? req.body.toLeadId : leg.to_lead_id;
    values.push(await cleanToLead(wanted, leg.lead_id, finalType, "return_onward")); updates.push(`to_lead_id = $${values.length}`);
    const wantedFrom = req.body.fromLeadId !== undefined ? req.body.fromLeadId : leg.from_lead_id;
    values.push(await cleanToLead(wantedFrom, leg.lead_id, finalType, "going_onward")); updates.push(`from_lead_id = $${values.length}`);
  }
  if (updates.length > 0) {
    values.push(new Date().toISOString());
    updates.push(`updated_at = $${values.length}`);
    values.push(req.params.id);
    await pool.query(`UPDATE travel_legs SET ${updates.join(", ")} WHERE id = $${values.length}`, values);
    if (req.body.status !== undefined && req.body.status !== leg.status) await pool.query("UPDATE travel_legs SET booked_auto = 0 WHERE id = $1", [req.params.id]);
  }
  await saveStay(req.params.id, req.body);
  await saveReturnTicket(req.params.id, req.body);

  // Membership is replaced wholesale when teamIds is given, rather than
  // diffed field-by-field — simpler, and the modal always sends the full
  // ticked set anyway.
  let newlyAdded = [];
  if (Array.isArray(req.body.teamIds)) {
    const before = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [req.params.id])).rows.map((r) => r.team_id);
    newlyAdded = req.body.teamIds.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !req.body.teamIds.includes(id));
    for (const teamId of newlyAdded) {
      await pool.query(`INSERT INTO travel_leg_members (id, leg_id, team_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [uuid(), req.params.id, teamId]);
    }
    if (removed.length > 0) {
      await pool.query(`DELETE FROM travel_leg_members WHERE leg_id = $1 AND team_id = ANY($2)`, [req.params.id, removed]);
      await pool.query("DELETE FROM ticket_people WHERE team_id = ANY($2) AND doc_id IN (SELECT id FROM documents WHERE travel_leg_id = $1)", [req.params.id, removed]);
    }
    if (newlyAdded.length || removed.length) await refreshLegBooking(req.params.id);
  }

  // The journey moved to another event: its fare goes with it.
  if (req.body.leadId !== undefined && (req.body.leadId || null) !== leg.lead_id) {
    const moved = (await pool.query("UPDATE expenses SET lead_id = $1 WHERE travel_leg_id = $2 RETURNING id", [req.body.leadId || null, req.params.id])).rows[0];
    // What the client owes for the ticket moves to the new event too; with no event there's no one to bill.
    if (moved && req.body.leadId) await pool.query("UPDATE payments SET lead_id = $1 WHERE expense_id = $2 AND status = 'due'", [await comboMainId(req.body.leadId), moved.id]);
    else if (moved) await unbillExpense(moved.id);
  }
  const fareError = await saveFareFor(req, req.params.id, leg);
  res.json({ ...legForUser((await pool.query("SELECT * FROM travel_legs WHERE id = $1", [req.params.id])).rows[0], req.user), fareError });

  const lead = (await pool.query("SELECT name, date, city FROM leads WHERE id = $1", [leg.lead_id])).rows[0];
  if (!lead) return;
  const now = new Date().toISOString();
  if (req.body.status !== undefined && req.body.status !== leg.status) {
    const allMembers = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [req.params.id])).rows;
    for (const m of allMembers) {
      await addTravelNotification(m.team_id, `Travel update for ${await artistEventPhrase(leg.lead_id)} on ${lead.date}: now "${TRAVEL_STATUS_LABELS[req.body.status] || req.body.status}".`, now).catch(() => {});
    }
  }
  for (const teamId of newlyAdded) {
    await addTravelNotification(teamId, `Your travel details for ${await artistEventPhrase(leg.lead_id)} on ${lead.date} have been added — check My Events.`, now).catch(() => {});
  }
});

app.delete("/api/travel-legs/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const lg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0]; if (lg && !(await leadInManagerScope(req.user, lg.lead_id))) return scopeDeny(res); }
  await legFare.dropUnpaidFare(pool, req.params.id, unbillExpense);
  await pool.query("DELETE FROM travel_legs WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

app.post("/api/travel-legs/:id/tickets", requireAuth, requireCapability("assign_team"), upload.single("file"), async (req, res) => {
  if (isScopedManager(req.user)) { const lg = (await pool.query("SELECT lead_id FROM travel_legs WHERE id = $1", [req.params.id])).rows[0]; if (lg && !(await leadInManagerScope(req.user, lg.lead_id))) return scopeDeny(res); }
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const leg = (await pool.query("SELECT * FROM travel_legs WHERE id = $1", [req.params.id])).rows[0];
  if (!leg) return res.status(404).json({ error: "Travel leg not found" });
  if (leg.cancelled_at) return res.status(409).json({ error: "This trip is cancelled. Restore it in Travel Desk → Cancelled first." });
  const id = uuid();
  await pool.query(`
    INSERT INTO documents (id, lead_id, travel_leg_id, original_name, notes, uploaded_at, mime_type, file_data)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [id, leg.lead_id, leg.id, req.file.originalname, req.body.notes || null, new Date().toISOString(), req.file.mimetype, req.file.buffer]);
  await assignNewTicket(id, leg.id, req.file.originalname);
  const doc = (await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents WHERE id = $1`, [id])).rows[0];
  res.status(201).json({ ...doc, url: `/api/documents/${doc.id}/file` });
});

// Who a ticket is for: { teamId, on } for one person, or { all: true } for everyone on the journey.
app.put("/api/travel-tickets/:docId/people", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const d = (await pool.query("SELECT d.id, d.travel_leg_id, l.lead_id FROM documents d JOIN travel_legs l ON l.id = d.travel_leg_id WHERE d.id = $1", [req.params.docId])).rows[0];
  if (!d) return res.status(404).json({ error: "Ticket not found" });
  if (!(await leadInManagerScope(req.user, d.lead_id))) return scopeDeny(res);
  const on = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [d.travel_leg_id])).rows.map((r) => r.team_id);
  const who = req.body.all ? on : on.filter((t) => t === req.body.teamId);
  if (!who.length) return res.status(400).json({ error: "That person isn't on this journey." });
  for (const t of who) {
    if (req.body.all || req.body.on) await pool.query("INSERT INTO ticket_people (doc_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [d.id, t]);
    else await pool.query("DELETE FROM ticket_people WHERE doc_id = $1 AND team_id = $2", [d.id, t]);
  }
  await refreshLegBooking(d.travel_leg_id);
  res.json({ ok: true });
});

// ---------- Temporary artists — one-off performers hired for a single event, not part of the permanent team ----------
// Their fee (if given) lives as a row in the same `expenses` table used everywhere
// else in Accounts, linked via temp_artists.expense_id — so it automatically counts
// toward that event's expenses/profit and shows up in Pending expenses / Recent
// transactions, without a second, separate accounting path to keep in sync.
app.get("/api/leads/:id/temp-artists", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const { rows } = await pool.query(`
    SELECT temp_artists.*, expenses.amount AS fee_amount, expenses.paid AS fee_paid,
      expenses.payment_date AS fee_payment_date, expenses.payment_mode AS fee_payment_mode
    FROM temp_artists
    LEFT JOIN expenses ON expenses.id = temp_artists.expense_id
    WHERE temp_artists.lead_id = $1 ORDER BY temp_artists.created_at ASC
  `, [req.params.id]);
  const canSeeMoney = userHasSection(req.user, "accounts");
  res.json(canSeeMoney ? rows : rows.map(({ fee_amount, fee_paid, fee_payment_date, fee_payment_mode, expense_id, ...rest }) => rest));
});

app.post("/api/leads/:id/temp-artists", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const { name, description, phone, baseCity, feeAmount } = req.body;
  if (!name) return res.status(400).json({ error: "Name is required" });
  let musicianId = null;
  if (req.body.musicianId) {
    const mu = (await pool.query("SELECT id FROM musicians WHERE id = $1", [req.body.musicianId])).rows[0];
    if (!mu) return res.status(404).json({ error: "Musician not found" });
    const dup = (await pool.query("SELECT 1 FROM temp_artists WHERE lead_id = $1 AND musician_id = $2", [req.params.id, mu.id])).rows[0];
    if (dup) return res.status(400).json({ error: "Already added to this event" });
    musicianId = mu.id;
  }
  const isAdmin = req.user.access_level === "admin";
  if (!isAdmin && feeAmount !== undefined && feeAmount !== null && feeAmount !== "") {
    return res.status(403).json({ error: "Only an admin can set artist fees" });
  }
  // Guests live in the Musicians database: reuse a matching musician (same phone or name) or create one.
  if (!musicianId) {
    const last10 = (v) => String(v || "").replace(/\D/g, "").slice(-10);
    const all = (await pool.query("SELECT id, name, phone FROM musicians")).rows;
    const hit = all.find((m) => last10(phone).length === 10 && last10(m.phone) === last10(phone)) || all.find((m) => m.name.trim().toLowerCase() === String(name).trim().toLowerCase());
    if (hit) musicianId = hit.id;
    else {
      musicianId = uuid();
      await pool.query("INSERT INTO musicians (id, name, phone, city, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
        [musicianId, String(name).trim(), phone || null, baseCity || null, description || null, new Date().toISOString()]);
    }
    const dup2 = (await pool.query("SELECT 1 FROM temp_artists WHERE lead_id = $1 AND musician_id = $2", [req.params.id, musicianId])).rows[0];
    if (dup2) return res.status(400).json({ error: "Already added to this event" });
  }
  const id = uuid();
  const now = new Date().toISOString();
  let expenseId = null;
  if (isAdmin && feeAmount !== undefined && feeAmount !== null && feeAmount !== "") {
    if (isNaN(Number(feeAmount)) || Number(feeAmount) < 0) return res.status(400).json({ error: "Enter a valid fee amount" });
    expenseId = uuid();
    await pool.query(`
      INSERT INTO expenses (id, lead_id, head, amount, paid, created_at)
      VALUES ($1, $2, $3, $4, 0, $5)
    `, [expenseId, req.params.id, `Artist fee — ${name} (guest artist)`, Number(feeAmount), now]);
  }
  await pool.query(`
    INSERT INTO temp_artists (id, lead_id, name, description, phone, base_city, expense_id, created_at, musician_id, confirm_token, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
  `, [id, req.params.id, name, description || null, phone || null, baseCity || null, expenseId, now, musicianId, uuid()]);
  const { rows } = await pool.query(`
    SELECT temp_artists.*, expenses.amount AS fee_amount, expenses.paid AS fee_paid,
      expenses.payment_date AS fee_payment_date, expenses.payment_mode AS fee_payment_mode
    FROM temp_artists LEFT JOIN expenses ON expenses.id = temp_artists.expense_id WHERE temp_artists.id = $1
  `, [id]);
  res.status(201).json(rows[0]);
  logActivity(req, `Temporary artist added to ${lead.name}: ${name}${description ? ` (${description})` : ""}${expenseId ? ` — fee ₹${Number(feeAmount).toLocaleString("en-IN")}` : ""}`, lead.id);
});

// Fee changes are admin-only (financial data); name/phone/description can be
// fixed by any manager with assign_team, since that's just correcting who
// they wrote down, not touching money.
app.patch("/api/temp-artists/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const ta = (await pool.query("SELECT lead_id FROM temp_artists WHERE id = $1", [req.params.id])).rows[0]; if (ta && !(await leadInManagerScope(req.user, ta.lead_id))) return scopeDeny(res); }
  const artist = (await pool.query("SELECT * FROM temp_artists WHERE id = $1", [req.params.id])).rows[0];
  if (!artist) return res.status(404).json({ error: "Not found" });
  const { feeAmount, name, phone, description, baseCity } = req.body;
  const isAdmin = req.user.access_level === "admin";
  if (req.body.status !== undefined) {
    if (!["pending", "accepted", "declined"].includes(req.body.status)) return res.status(400).json({ error: "status must be 'pending', 'accepted' or 'declined'" });
    await pool.query("UPDATE temp_artists SET status = $1, responded_at = $2 WHERE id = $3", [req.body.status, req.body.status === "pending" ? null : new Date().toISOString(), artist.id]);
    logActivity(req, `Marked ${artist.name} (guest) as ${req.body.status}`, artist.lead_id);
    await checkTeamComplete(artist.lead_id);
  }
  if (feeAmount !== undefined) {
    if (!isAdmin) return res.status(403).json({ error: "Only an admin can set or change artist fees" });
    if (feeAmount !== null && feeAmount !== "" && (isNaN(Number(feeAmount)) || Number(feeAmount) < 0)) {
      return res.status(400).json({ error: "Enter a valid fee amount" });
    }
    const hasFee = feeAmount !== null && feeAmount !== "";
    if (artist.expense_id) {
      // Already has a linked expense — update its amount, or drop it if the fee was cleared.
      if (hasFee) {
        await pool.query("UPDATE expenses SET amount = $1 WHERE id = $2", [Number(feeAmount), artist.expense_id]);
      } else {
        await pool.query("DELETE FROM expenses WHERE id = $1", [artist.expense_id]);
        await pool.query("UPDATE temp_artists SET expense_id = NULL WHERE id = $1", [artist.id]);
      }
    } else if (hasFee) {
      const expenseId = uuid();
      await pool.query(`
        INSERT INTO expenses (id, lead_id, head, amount, paid, created_at)
        VALUES ($1, $2, $3, $4, 0, $5)
      `, [expenseId, artist.lead_id, `Artist fee — ${artist.name} (guest artist)`, Number(feeAmount), new Date().toISOString()]);
      await pool.query("UPDATE temp_artists SET expense_id = $1 WHERE id = $2", [expenseId, artist.id]);
    }
  }
  if (name !== undefined || phone !== undefined || description !== undefined || baseCity !== undefined) {
    await pool.query(`
      UPDATE temp_artists SET name = COALESCE($1, name), phone = COALESCE($2, phone), description = COALESCE($3, description), base_city = COALESCE($4, base_city) WHERE id = $5
    `, [name ?? null, phone ?? null, description ?? null, baseCity ?? null, artist.id]);
  }
  const { rows } = await pool.query(`
    SELECT temp_artists.*, expenses.amount AS fee_amount, expenses.paid AS fee_paid,
      expenses.payment_date AS fee_payment_date, expenses.payment_mode AS fee_payment_mode
    FROM temp_artists LEFT JOIN expenses ON expenses.id = temp_artists.expense_id WHERE temp_artists.id = $1
  `, [artist.id]);
  res.json(rows[0]);
});

app.delete("/api/temp-artists/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (isScopedManager(req.user)) { const ta = (await pool.query("SELECT lead_id FROM temp_artists WHERE id = $1", [req.params.id])).rows[0]; if (ta && !(await leadInManagerScope(req.user, ta.lead_id))) return scopeDeny(res); }
  const artist = (await pool.query("SELECT * FROM temp_artists WHERE id = $1", [req.params.id])).rows[0];
  if (artist?.expense_id) await pool.query("DELETE FROM expenses WHERE id = $1", [artist.expense_id]);
  await pool.query("DELETE FROM temp_artists WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// A running roster of every one-off/guest artist ever hired, across all
// events — separate from the per-event list above, this is the "who have
// we used before, and how do we reach them" reference for future bookings.
// Grouped by phone (or name, if no phone) so the same person hired for
// several events shows up once with their most recent details and full history.
app.get("/api/temp-artists", requireAuth, requireCapability("assign_team"), async (req, res) => {
  let { rows } = await pool.query(`
    SELECT temp_artists.*, leads.name AS lead_name, leads.date AS lead_date, leads.city AS lead_city
    FROM temp_artists
    JOIN leads ON leads.id = temp_artists.lead_id
    ORDER BY temp_artists.created_at DESC
  `);
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); rows = rows.filter((r) => ids && ids.has(r.lead_id)); }
  const groups = new Map();
  for (const row of rows) {
    const key = (row.phone && row.phone.trim()) ? `phone:${row.phone.trim()}` : `name:${row.name.trim().toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, {
        name: row.name, phone: row.phone, baseCity: row.base_city, description: row.description,
        events: [],
      });
    }
    const g = groups.get(key);
    // Most recent non-empty details win, since that's most likely to be current.
    if (row.base_city) g.baseCity = row.base_city;
    if (row.description) g.description = row.description;
    g.events.push({ leadName: row.lead_name, date: row.lead_date, city: row.lead_city });
  }
  res.json(Array.from(groups.values()).sort((a, b) => (b.events[0]?.date || "").localeCompare(a.events[0]?.date || "")));
});

// ---------- Performer/photographer view — deliberately narrow: only their own events ----------
app.get("/api/my/events", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json([]);
  const { rows } = await pool.query(`
    SELECT event_assignments.id, event_assignments.lead_id, event_assignments.team_id, event_assignments.status,
      leads.name AS lead_name, leads.date, leads.city, leads.event_type, leads.stage, leads.event_time, leads.soundcheck_time, leads.occasion, leads.venue,
      ex.paid AS paid, ex.amount AS fee_amount, ex.payment_date, ex.payment_mode
    FROM event_assignments
    JOIN leads ON leads.id = event_assignments.lead_id
    LEFT JOIN LATERAL (
      SELECT * FROM expenses e WHERE e.team_id = event_assignments.team_id AND e.lead_id = event_assignments.lead_id
        AND e.category = 'artist_fee' AND e.approved = 1
      ORDER BY e.created_at ASC LIMIT 1) ex ON TRUE
    WHERE event_assignments.team_id = $1
    ORDER BY leads.date ASC
  `, [req.user.team_id]);
  // The artist is told where the event is, never the client's name.
  res.json(rows.map((r) => ({ ...r, lead_name: placeOf(r) })));
});

app.post("/api/my/assignments/:id/respond", requireAuth, async (req, res) => {
  const a = (await pool.query("SELECT * FROM event_assignments WHERE id = $1", [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: "Assignment not found" });
  if (a.team_id !== req.user.team_id) return res.status(403).json({ error: "This invitation isn't yours" });
  const { status } = req.body;
  if (!["accepted", "declined"].includes(status)) return res.status(400).json({ error: "status must be 'accepted' or 'declined'" });
  if (a.status === "accepted" && status === "declined") return res.status(409).json({ error: ALREADY_ACCEPTED_MSG + " You can use “Request to cancel”." });
  await pool.query("UPDATE event_assignments SET status = $1, responded_at = $2 WHERE id = $3", [status, new Date().toISOString(), a.id]);
  if (status === "declined") await dropDeclinedFee(a.lead_id, a.team_id);

  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [a.lead_id])).rows[0];
  const member = (await pool.query("SELECT name FROM team WHERE id = $1", [a.team_id])).rows[0];
  if (lead && member) {
    await pool.query(`
      INSERT INTO admin_notifications (id, message, assignment_id, created_at)
      VALUES ($1, $2, $3, $4)
    `, [uuid(), `${escHtml(member.name)} ${status} ${escHtml(lead.name)} on ${lead.date}.`, a.id, new Date().toISOString()]);
  }

  res.json((await pool.query("SELECT * FROM event_assignments WHERE id = $1", [a.id])).rows[0]);
  await checkTeamComplete(a.lead_id);
});

// A performer who already accepted can request to back out, giving a reason —
// admin sees it and decides whether to approve, freeing up that slot.
app.post("/api/my/assignments/:id/request-cancel", requireAuth, async (req, res) => {
  const a = (await pool.query("SELECT * FROM event_assignments WHERE id = $1", [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: "Assignment not found" });
  if (a.team_id !== req.user.team_id) return res.status(403).json({ error: "This invitation isn't yours" });
  if (a.status !== "accepted") return res.status(400).json({ error: "Only an accepted event can be cancelled" });
  const { reason } = req.body;
  if (!reason || !reason.trim()) return res.status(400).json({ error: "Please give a reason for cancelling" });
  await pool.query("UPDATE event_assignments SET status = 'cancel_requested', cancel_reason = $1 WHERE id = $2", [reason, a.id]);

  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [a.lead_id])).rows[0];
  const member = (await pool.query("SELECT name FROM team WHERE id = $1", [a.team_id])).rows[0];
  if (lead && member) {
    await pool.query(`
      INSERT INTO admin_notifications (id, message, assignment_id, created_at)
      VALUES ($1, $2, $3, $4)
    `, [uuid(), `${escHtml(member.name)} wants to cancel their spot on ${escHtml(lead.name)} (${lead.date}) — reason: ${escHtml(reason)}`, a.id, new Date().toISOString()]);
  }
  res.json((await pool.query("SELECT * FROM event_assignments WHERE id = $1", [a.id])).rows[0]);
});

// Admin approves or rejects a performer's cancellation request.
// A manager coordinating events can resolve these too, not just admin.
app.post("/api/assignments/:id/resolve-cancel", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await assignmentInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const a = (await pool.query("SELECT * FROM event_assignments WHERE id = $1", [req.params.id])).rows[0];
  if (!a) return res.status(404).json({ error: "Assignment not found" });
  if (a.status !== "cancel_requested") return res.status(400).json({ error: "No pending cancellation request on this assignment" });
  const { approve } = req.body;
  const newStatus = approve ? "declined" : "accepted";
  await pool.query("UPDATE event_assignments SET status = $1, cancel_reason = NULL WHERE id = $2", [newStatus, a.id]);
  if (newStatus === "declined") await dropDeclinedFee(a.lead_id, a.team_id);

  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [a.lead_id])).rows[0];
  if (lead) {
    await addTeamNotification(a.team_id, `Your cancellation request for ${await artistEventPhrase(a.lead_id)} (${lead.date}) was ${approve ? "approved" : "declined — you're still on this event"}.`, new Date().toISOString());
  }
  res.json((await pool.query("SELECT * FROM event_assignments WHERE id = $1", [a.id])).rows[0]);
  await checkTeamComplete(a.lead_id);
});

// Managers (assign_team capability) see this feed too, not just admin — they're
// usually the ones coordinating artists day-to-day, so seeing accept/decline and
// cancellation requests here (not just the admin) avoids everything routing
// through one person. New sales-lead alerts (audience='admin') stay admin-only.
app.get("/api/admin/notifications", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const isAdmin = req.user.access_level === "admin";
  const { rows } = await pool.query(`
    SELECT admin_notifications.*, event_assignments.status AS assignment_status
    FROM admin_notifications
    LEFT JOIN event_assignments ON event_assignments.id = admin_notifications.assignment_id
    ${isAdmin ? "" : "WHERE admin_notifications.audience = 'coordination'"}
    ORDER BY admin_notifications.created_at DESC LIMIT 15
  `);
  for (const n of rows) {
    if (n.items) { try { n.message = await liveTravelAlert(n); n.sorted = /^✅ Travel sorted/.test(n.message); } catch (e) { console.error("travel alert status:", e.message); } }
    delete n.items;
  }
  res.json(rows);
});

app.delete("/api/admin/notifications/:id", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const isAdmin = req.user.access_level === "admin";
  if (!isAdmin) {
    const n = (await pool.query("SELECT audience FROM admin_notifications WHERE id = $1", [req.params.id])).rows[0];
    if (n && n.audience !== "coordination") return res.status(403).json({ error: "Not yours to dismiss" });
  }
  await pool.query("DELETE FROM admin_notifications WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

app.delete("/api/admin/notifications", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const isAdmin = req.user.access_level === "admin";
  await pool.query(isAdmin ? "DELETE FROM admin_notifications" : "DELETE FROM admin_notifications WHERE audience = 'coordination'");
  res.status(204).end();
});

async function canAccessEventChat(req, leadId) {
  if (req.user.access_level === "admin") return true;
  // A manager coordinating an event should be able to jump into its chat even
  // if they aren't personally performing at it — not just admins and performers
  // who happen to be assigned.
  if (isScopedManager(req.user)) { /* only events allotted to them — falls through to the roster check below */ }
  else if (userHasSection(req.user, "leads") || userHasSection(req.user, "assign_team")) return true;
  if (!req.user.team_id) return false;
  const row = (await pool.query("SELECT id FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [leadId, req.user.team_id])).rows[0];
  return !!row;
}

app.get("/api/my/events/:leadId/messages", requireAuth, async (req, res) => {
  if (!(await canAccessEventChat(req, req.params.leadId))) return res.status(403).json({ error: "Not part of this event" });
  const { rows } = await pool.query("SELECT * FROM event_messages WHERE lead_id = $1 ORDER BY created_at ASC", [req.params.leadId]);
  res.json(rows);
});

app.post("/api/my/events/:leadId/messages", requireAuth, async (req, res) => {
  if (!(await canAccessEventChat(req, req.params.leadId))) return res.status(403).json({ error: "Not part of this event" });
  const { body } = req.body;
  if (!body || !body.trim()) return res.status(400).json({ error: "Message can't be empty" });
  let authorName = req.user.username;
  if (req.user.team_id) {
    const t = (await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0];
    if (t) authorName = t.name;
  }
  const id = uuid();
  await pool.query(`
    INSERT INTO event_messages (id, lead_id, author_name, body, created_at, from_admin)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [id, req.params.leadId, authorName, body, new Date().toISOString(), req.user.access_level === "admin"]);
  res.status(201).json((await pool.query("SELECT * FROM event_messages WHERE id = $1", [id])).rows[0]);

  if (req.user.access_level !== "admin") {
    const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [req.params.leadId])).rows[0];
    const snippet = body.length > 60 ? `${body.slice(0, 60)}…` : body;
    await pool.query(`
      INSERT INTO admin_notifications (id, message, assignment_id, created_at)
      VALUES ($1, $2, NULL, $3)
    `, [uuid(), `${escHtml(authorName)} messaged in ${escHtml(lead?.name || "an event")}: "${escHtml(snippet)}" · Reply in Team Manager → Chat.`, new Date().toISOString()]);
  } else {
    // The admin wrote: everyone on the line-up hears about it (by place, never the client's name).
    try {
      const lead = (await pool.query("SELECT venue, city, date FROM leads WHERE id = $1", [req.params.leadId])).rows[0];
      const snippet = body.trim().length > 80 ? `${body.trim().slice(0, 80)}…` : body.trim();
      const crew = (await pool.query("SELECT DISTINCT team_id FROM event_assignments WHERE lead_id = $1 AND status <> 'declined' AND team_id IS NOT NULL", [req.params.leadId])).rows.map((r) => r.team_id);
      const founders = new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
      const when = lead && lead.date ? new Date(lead.date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }) : "";
      for (const t of crew) if (!founders.has(t) && t !== req.user.team_id) await addTeamNotification(t, `💬 ${authorName} in the event chat for ${placeOf(lead)}${when ? ` (${when})` : ""}: "${snippet}"`);
    } catch (err) { console.error("Event chat notify failed (not fatal):", err.message); }
  }
});

// General (not tied to any event) message from a manager/performer to admin --
// simple one-way notification, not a full thread, so it can piggyback on the
// same admin_notifications feed and flashing card the event chats use.
app.post("/api/messages/general", requireAuth, async (req, res) => {
  if (req.user.access_level === "admin") return res.status(400).json({ error: "You're already the admin." });
  const { body } = req.body;
  if (!body || !body.trim()) return res.status(400).json({ error: "Message can't be empty" });
  let authorName = req.user.username;
  if (req.user.team_id) {
    const t = (await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0];
    if (t) authorName = t.name;
  }
  const now = new Date().toISOString();
  await pool.query("INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,$3,false,$4,$5,$6)",
    [uuid(), req.user.team_id || null, req.user.id, authorName, body.trim().slice(0, 4000), now]);
  await pool.query(`
    INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at)
    VALUES ($1, $2, NULL, 'admin', $3)
  `, [uuid(), `💬 ${escHtml(authorName)}: "${escHtml(body.trim())}" · Reply in Team Manager → Chat.`, now]);
  res.status(201).json({ ok: true });
});

// The sender's own chat with the TOL admin: what they wrote and every reply.
app.get("/api/my/messages", requireAuth, async (req, res) => {
  if (req.user.access_level === "admin") return res.json([]);
  const { rows } = await pool.query(`SELECT id, from_admin, author_name, body, created_at FROM team_messages
    WHERE ($1::text IS NOT NULL AND team_id = $1) OR user_id = $2 ORDER BY created_at ASC`, [req.user.team_id || null, req.user.id]);
  res.json(rows.slice(-200));
});

// ---------- Team Manager → Chat (admin inbox) ----------
// Threads: "dm:<teamId or u:userId>" is one person's chat with the admin; "ev:<leadId>" is an event's group chat.
const chatKeyOf = (r) => r.team_id || (r.user_id ? "u:" + r.user_id : null);
async function chatReadMap() {
  const rows = (await pool.query("SELECT thread, read_at FROM chat_reads")).rows;
  const m = Object.fromEntries(rows.map((r) => [r.thread, r.read_at]));
  return { at: (t) => m[t] || m._baseline || "1970-01-01" };
}
app.get("/api/chat/threads", requireAuth, requireAdmin, async (req, res) => {
  const reads = await chatReadMap();
  const [dms, evs, team, users] = await Promise.all([
    pool.query("SELECT team_id, user_id, from_admin, author_name, body, created_at FROM team_messages ORDER BY created_at ASC").then((r) => r.rows),
    pool.query(`SELECT m.lead_id, m.author_name, m.body, m.created_at, m.from_admin, l.name, l.date, l.city, l.venue, l.event_type, l.stage
      FROM event_messages m JOIN leads l ON l.id = m.lead_id ORDER BY m.created_at ASC`).then((r) => r.rows),
    pool.query("SELECT id, name, phone, kind, role, instruments FROM team ORDER BY name").then((r) => r.rows),
    pool.query("SELECT id, username, team_id FROM users WHERE access_level <> 'admin'").then((r) => r.rows),
  ]);
  const threads = {};
  for (const m of dms) {
    const k = chatKeyOf(m); if (!k) continue;
    const t = (threads["dm:" + k] ||= { id: "dm:" + k, type: "dm", key: k, unread: 0, count: 0 });
    const who = m.team_id ? team.find((x) => x.id === m.team_id) : null;
    const u = !who && m.user_id ? users.find((x) => x.id === m.user_id) : null;
    t.title = who ? who.name : (u ? u.username : m.author_name);
    t.sub = who ? (who.instruments || who.role || (who.kind === "core" ? "Core band" : "Artist")) : "Login";
    t.phone = who ? who.phone || "" : "";
    t.last = { body: m.body, at: m.created_at, mine: m.from_admin, by: m.author_name };
    t.count++;
    if (!m.from_admin && m.created_at > reads.at(t.id)) t.unread++;
  }
  for (const m of evs) {
    const t = (threads["ev:" + m.lead_id] ||= { id: "ev:" + m.lead_id, type: "event", key: m.lead_id, unread: 0, count: 0,
      title: m.name || "Event", sub: [m.date, [m.venue, m.city].filter(Boolean).join(", ")].filter(Boolean).join(" · "), stage: m.stage, eventType: m.event_type });
    t.last = { body: m.body, at: m.created_at, mine: m.from_admin, by: m.author_name };
    t.count++;
    if (!m.from_admin && m.created_at > reads.at(t.id)) t.unread++;
  }
  res.json({ threads: Object.values(threads).sort((a, b) => String(b.last.at).localeCompare(String(a.last.at))), people: team.map((p) => ({ id: p.id, name: p.name, sub: p.instruments || p.role || "" })) });
});
app.get("/api/chat/dm/:key", requireAuth, requireAdmin, async (req, res) => {
  const k = String(req.params.key);
  const { rows } = await pool.query(k.startsWith("u:")
    ? "SELECT id, from_admin, author_name, body, created_at FROM team_messages WHERE user_id = $1 AND team_id IS NULL ORDER BY created_at ASC"
    : "SELECT id, from_admin, author_name, body, created_at FROM team_messages WHERE team_id = $1 ORDER BY created_at ASC", [k.startsWith("u:") ? k.slice(2) : k]);
  res.json(rows);
});
app.post("/api/chat/dm/:key", requireAuth, requireAdmin, async (req, res) => {
  const k = String(req.params.key), body = String((req.body || {}).body || "").trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: "Message can't be empty" });
  let teamId = null, userId = null;
  if (k.startsWith("u:")) { userId = k.slice(2); if (!(await pool.query("SELECT 1 FROM users WHERE id = $1", [userId])).rows.length) return res.status(404).json({ error: "Not found" }); }
  else { teamId = k; if (!(await pool.query("SELECT 1 FROM team WHERE id = $1", [teamId])).rows.length) return res.status(404).json({ error: "Artist not found" }); }
  const now = new Date().toISOString(), author = await actorName(req.user), id = uuid();
  await pool.query("INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,$3,true,$4,$5,$6)", [id, teamId, userId, author, body, now]);
  await pool.query("INSERT INTO chat_reads (thread, read_at) VALUES ($1, $2) ON CONFLICT (thread) DO UPDATE SET read_at = EXCLUDED.read_at", ["dm:" + k, now]);
  if (teamId) addTeamNotification(teamId, `💬 ${author}: "${body.length > 120 ? body.slice(0, 120) + "…" : body}" · You can reply under ✉️ Message the team.`, now).catch(() => {});
  res.status(201).json({ id, from_admin: true, author_name: author, body, created_at: now });
});
app.post("/api/chat/read", requireAuth, requireAdmin, async (req, res) => {
  const t = String((req.body || {}).thread || "");
  if (!/^(dm|ev):/.test(t)) return res.status(400).json({ error: "Bad thread" });
  await pool.query("INSERT INTO chat_reads (thread, read_at) VALUES ($1, $2) ON CONFLICT (thread) DO UPDATE SET read_at = EXCLUDED.read_at", [t, new Date().toISOString()]);
  res.json({ ok: true });
});

// ---------- Announcements (broadcast to the whole team) ----------
app.get("/api/my/notifications", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json([]);
  const { rows } = await pool.query("SELECT * FROM notifications WHERE team_id = $1 ORDER BY created_at DESC", [req.user.team_id]);
  // Older notifications were written with the client's name — swap any known client name for the location.
  const leadsAll = (await pool.query("SELECT name, venue, city FROM leads WHERE name IS NOT NULL AND LENGTH(TRIM(name)) >= 3")).rows.sort((a, b) => b.name.length - a.name.length);
  const scrub = (msg) => { let out = String(msg || ""); for (const l of leadsAll) { if (out.includes(l.name)) out = out.split(l.name).join(`the event in ${placeOf(l)}`); } return out; };
  res.json(rows.map((n) => ({ ...n, message: scrub(n.message) })));
});

// ---------- Artist availability: days a musician marks as "not available" ----------
const isoDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !isNaN(new Date(d + "T00:00:00Z"));
app.get("/api/my/unavailable", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json([]);
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const { rows } = await pool.query("SELECT id, date, note FROM artist_unavailable WHERE team_id = $1 AND date >= $2 ORDER BY date ASC", [req.user.team_id, today]);
  res.json(rows);
});
app.post("/api/my/unavailable", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "This login isn't linked to a team member" });
  const { from, to, note } = req.body || {};
  const end = to || from;
  if (!isoDay(from) || !isoDay(end)) return res.status(400).json({ error: "Pick a valid date" });
  if (end < from) return res.status(400).json({ error: "The last day can't be before the first day" });
  const days = [];
  for (let t = new Date(from + "T00:00:00Z"); t.toISOString().slice(0, 10) <= end && days.length <= 92; t = new Date(t.getTime() + 86400000)) days.push(t.toISOString().slice(0, 10));
  if (days.length > 92) return res.status(400).json({ error: "Please mark at most 3 months at a time" });
  const cleanNote = String(note || "").trim().slice(0, 140) || null;
  for (const d of days) {
    await pool.query("INSERT INTO artist_unavailable (id, team_id, date, note, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (team_id, date) DO UPDATE SET note = EXCLUDED.note", [uuid(), req.user.team_id, d, cleanNote, new Date().toISOString()]);
  }
  // Tell the artist if they are already booked on any of those days — the team has to sort that out, not the calendar.
  const conflicts = (await pool.query(`SELECT l.date FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id WHERE ea.team_id = $1 AND ea.status <> 'declined' AND l.stage IN ('Confirmed','Tentative') AND l.date = ANY($2) ORDER BY l.date`, [req.user.team_id, days])).rows.map((r) => r.date);
  if (conflicts.length) {
    const who = (await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0];
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'coordination',$3)", [uuid(), `${who ? who.name : "An artist"} marked ${conflicts.join(", ")} as unavailable but is already assigned on that date.`, new Date().toISOString()]).catch(() => {});
  }
  // Admins always hear about it: a CRM alert (pop-up + Dashboard) and a phone push.
  try {
    const who = ((await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0] || {}).name || "An artist";
    const when = days.length === 1 ? fmtWall(days[0]) : `${fmtWall(days[0])} – ${fmtWall(days[days.length - 1])} (${days.length} days)`;
    const clash = conflicts.length ? ` ⚠️ Already assigned on ${conflicts.map((d) => fmtWall(String(d).slice(0, 10))).join(", ")}.` : "";
    const msg = `🚫 ${who} is unavailable on ${when}${cleanNote ? ` — “${cleanNote}”` : ""}.${clash}`;
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(msg), new Date().toISOString()]);
    sendPushToAll(`🚫 ${who} marked unavailable`, `${when}${cleanNote ? " — " + cleanNote : ""}${conflicts.length ? " · already assigned!" : ""}`, "/login", { adminOnly: true }).catch(() => {});
  } catch (e) { console.error("unavailable alert:", e.message); }
  res.status(201).json({ added: days.length, conflicts });
});
app.delete("/api/my/unavailable/:id", requireAuth, async (req, res) => {
  const gone = (await pool.query("DELETE FROM artist_unavailable WHERE id = $1 AND team_id = $2 RETURNING date", [req.params.id, req.user.team_id || ""])).rows[0];
  if (gone) {
    try {
      const who = ((await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0] || {}).name || "An artist";
      await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(`✅ ${who} is available again on ${fmtWall(String(gone.date).slice(0, 10))}.`), new Date().toISOString()]);
    } catch (e) { console.error("available alert:", e.message); }
  }
  res.status(204).end();
});

// ---------- An artist's own Settings: details, travel needs, bank, IDs, login ----------
// Details live in team.reg_details (the same place the registration form fills), bank in team.bank.
const PROFILE_KEYS = { legalName: 120, dob: 12, gender: 12, address: 300, nearestStation: 120, nearestAirport: 120, foodPref: 30, medical: 300, emergencyName: 80, emergencyPhone: 20, instagram: 80 };
const BANK_KEYS = { holder: 120, account: 24, ifsc: 11, bankName: 120, upi: 80, pan: 10 };
const parseJson = (v) => { if (!v) return {}; if (typeof v === "object") return v; try { return JSON.parse(v) || {}; } catch { return {}; } };
// Bank details as typed: trimmed, checked, upper-cased where it matters. { bank, error }.
function cleanBank(inB) {
  inB = inB || {};
  const bank = {};
  for (const [k, n] of Object.entries(BANK_KEYS)) bank[k] = (cleanText(inB[k], n) || "").replace(k === "account" ? /\s+/g : /^$/, "");
  bank.ifsc = bank.ifsc.toUpperCase(); bank.pan = bank.pan.toUpperCase();
  if (bank.account && !/^\d{6,20}$/.test(bank.account)) return { error: "Account number should be digits only (6–20)." };
  if (bank.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(bank.ifsc)) return { error: "IFSC should look like SBIN0001234 (11 characters)." };
  if (bank.upi && !/^[\w.\-]{2,}@[a-zA-Z][\w.\-]*$/.test(bank.upi)) return { error: "UPI ID should look like name@bank." };
  if (bank.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(bank.pan)) return { error: "PAN should look like ABCDE1234F." };
  return { bank };
}
// Admins see and correct a team member's bank details from their Profile in Team Manager.
app.get("/api/team/:id/bank", requireAuth, requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const m = (await pool.query("SELECT bank FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  res.json({ bank: { ...Object.fromEntries(Object.keys(BANK_KEYS).map((k) => [k, ""])), ...parseJson(m.bank) } });
});
app.put("/api/team/:id/bank", requireAuth, requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name, bank FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  const { bank, error } = cleanBank(req.body && req.body.bank);
  if (error) return res.status(400).json({ error });
  const old = parseJson(m.bank);
  if (Object.keys(BANK_KEYS).every((k) => String(old[k] || "") === String(bank[k] || ""))) return res.json({ ok: true, changed: false });
  await pool.query("UPDATE team SET bank = $1 WHERE id = $2", [Object.values(bank).some(Boolean) ? JSON.stringify(bank) : null, m.id]);
  logActivity(req, `Bank details of ${m.name} updated in Team Manager`, null);
  res.json({ ok: true, changed: true });
});
async function myProfile(teamId, userId) {
  const m = (await pool.query("SELECT id, name, phone, email, base_city, reg_details, bank, profile_updated_at FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m) return null;
  const u = (await pool.query("SELECT username FROM users WHERE id = $1", [userId])).rows[0];
  const docs = (await pool.query("SELECT id, label, original_name, uploaded_at FROM team_id_docs WHERE team_id = $1 ORDER BY uploaded_at ASC", [teamId])).rows;
  const d = parseJson(m.reg_details);
  return { name: m.name, phone: m.phone || "", email: m.email || "", baseCity: m.base_city || "", username: u ? u.username : "",
    details: Object.fromEntries(Object.keys(PROFILE_KEYS).map((k) => [k, d[k] || ""])), bank: { ...Object.fromEntries(Object.keys(BANK_KEYS).map((k) => [k, ""])), ...parseJson(m.bank) },
    updatedAt: m.profile_updated_at, idDocs: docs.map((x) => ({ ...x, url: `/api/my/id-docs/${x.id}/file` })) };
}
app.get("/api/my/profile", requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member — ask Team TOL." });
  res.json(await myProfile(req.user.team_id, req.user.id));
});
app.put("/api/my/profile", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member — ask Team TOL." });
  const m = (await pool.query("SELECT * FROM team WHERE id = $1", [req.user.team_id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  const phone = cleanText(b.phone, 20), email = cleanText(b.email, 120), city = cleanText(b.baseCity, 80);
  if (!phone || phone.replace(/\D/g, "").length < 10) return res.status(400).json({ error: "Please enter a valid phone number." });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Please enter a valid email address." });
  const inD = b.details || {}, inB = b.bank || {};
  const details = { ...parseJson(m.reg_details) };
  for (const [k, n] of Object.entries(PROFILE_KEYS)) if (inD[k] !== undefined) details[k] = cleanText(inD[k], n) || "";
  if (details.dob && !isDayString(details.dob)) return res.status(400).json({ error: "Please pick a valid date of birth." });
  const { bank, error: bankError } = cleanBank(inB);
  if (bankError) return res.status(400).json({ error: bankError });
  const oldBank = parseJson(m.bank);
  const bankChanged = Object.keys(BANK_KEYS).some((k) => String(oldBank[k] || "") !== String(bank[k] || ""));
  const now = new Date().toISOString();
  await pool.query("UPDATE team SET phone = $1, email = $2, base_city = COALESCE($3, base_city), reg_details = $4, bank = $5, profile_updated_at = $6 WHERE id = $7",
    [phone, email, city, JSON.stringify(details), Object.values(bank).some(Boolean) ? JSON.stringify(bank) : null, now, m.id]);
  // A changed bank account is worth a look before the next payment — tell admins (never managers).
  if (bankChanged && Object.values(oldBank).some(Boolean)) {
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
      [uuid(), escHtml(`🏦 ${m.name} changed their bank details — please check them before the next payment.`), now]).catch(() => {});
  }
  logActivity(req, `${m.name} updated their details${bankChanged ? " (incl. bank)" : ""} in Settings`, null);
  res.json(await myProfile(m.id, req.user.id));
});
// Change their own username / password — the current password is needed. (Admins can still set a new one from the login.)
app.post("/api/my/login", requireAuth, async (req, res) => {
  const u = (await pool.query("SELECT * FROM users WHERE id = $1", [req.user.id])).rows[0];
  if (!u) return res.status(404).json({ error: "Login not found" });
  const { currentPassword, username, newPassword } = req.body || {};
  if (!currentPassword || !(await bcrypt.compare(String(currentPassword), u.password_hash))) return res.status(400).json({ error: "Your current password isn't right." });
  const newName = String(username || "").trim();
  if (newName && newName !== u.username) {
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(newName)) return res.status(400).json({ error: "Username: 3–40 letters, numbers, dots, dashes or underscores." });
    const taken = (await pool.query("SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2", [newName, u.id])).rows[0];
    if (taken) return res.status(400).json({ error: "That username is already taken." });
  }
  if (newPassword && String(newPassword).length < 6) return res.status(400).json({ error: "New password must be at least 6 characters." });
  if (!(newName && newName !== u.username) && !newPassword) return res.status(400).json({ error: "Nothing to change." });
  await pool.query("UPDATE users SET username = $1, password_hash = $2 WHERE id = $3",
    [newName || u.username, newPassword ? bcrypt.hashSync(String(newPassword), 10) : u.password_hash, u.id]);
  logActivity(req, `${u.username} changed their own ${[newName && newName !== u.username ? "username" : "", newPassword ? "password" : ""].filter(Boolean).join(" and ")}`, null);
  res.json({ ok: true, username: newName || u.username });
});
// Their own travel IDs.
app.get("/api/my/id-docs/:docId/file", requireAuth, async (req, res) => {
  const d = (await pool.query("SELECT original_name, mime_type, file_data FROM team_id_docs WHERE id = $1 AND team_id = $2", [req.params.docId, req.user.team_id || ""])).rows[0];
  if (!d) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(d.file_data);
});
app.post("/api/my/id-docs", requireAuth, upload.single("file"), async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member." });
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  if (!ID_DOC_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please upload a photo (JPG/PNG) or a PDF." });
  if (req.file.size > 8 * 1024 * 1024) return res.status(400).json({ error: "The file must be under 8 MB." });
  const label = REG_LABELS.includes(String(req.body.label)) ? String(req.body.label) : "Other document";
  const id = uuid();
  await pool.query("INSERT INTO team_id_docs (id, team_id, label, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [id, req.user.team_id, label, req.file.originalname, req.file.mimetype, req.file.buffer, new Date().toISOString()]);
  const m = (await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0];
  logActivity(req, `${m ? m.name : "An artist"} uploaded their ${label}`, null);
  res.status(201).json({ id });
});
app.delete("/api/my/id-docs/:docId", requireAuth, async (req, res) => {
  await pool.query("DELETE FROM team_id_docs WHERE id = $1 AND team_id = $2", [req.params.docId, req.user.team_id || ""]);
  res.status(204).end();
});

app.delete("/api/my/notifications", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.status(204).end();
  await pool.query("DELETE FROM notifications WHERE team_id = $1", [req.user.team_id]);
  res.status(204).end();
});

app.delete("/api/my/notifications/:id", requireAuth, async (req, res) => {
  const n = (await pool.query("SELECT * FROM notifications WHERE id = $1", [req.params.id])).rows[0];
  if (!n) return res.status(204).end();
  if (n.team_id !== req.user.team_id) return res.status(403).json({ error: "Not yours to dismiss" });
  await pool.query("DELETE FROM notifications WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

app.get("/api/announcements", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM announcements ORDER BY created_at DESC LIMIT 10");
  res.json(rows);
});

app.post("/api/announcements", requireAuth, requireAdmin, async (req, res) => {
  const { message } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: "Message can't be empty" });
  const id = uuid();
  await pool.query(`
    INSERT INTO announcements (id, message, created_by, created_at)
    VALUES ($1, $2, $3, $4)
  `, [id, message, req.user.username, new Date().toISOString()]);
  res.status(201).json((await pool.query("SELECT * FROM announcements WHERE id = $1", [id])).rows[0]);
});

app.delete("/api/announcements/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM announcements WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// One-time cleanup: wipe demo/seed data (leads and everything tied to them,
// plus the placeholder team members) while preserving real admin logins.
app.post("/api/admin/clear-demo-data", requireAuth, requireAdmin, async (req, res) => {
  const demoNames = ["Divya", "Karan", "Neha", "Devin"];
  try {
    const seedLeadIds = (await pool.query("SELECT id FROM leads WHERE is_seed = 1")).rows.map((r) => r.id);
    if (seedLeadIds.length > 0) {
      const seedAssignmentIds = (await pool.query(
        "SELECT id FROM event_assignments WHERE lead_id = ANY($1::text[])", [seedLeadIds]
      )).rows.map((r) => r.id);
      if (seedAssignmentIds.length > 0) {
        await pool.query("DELETE FROM admin_notifications WHERE assignment_id = ANY($1::text[])", [seedAssignmentIds]);
      }
      await pool.query("DELETE FROM event_assignments WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM event_messages WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM temp_artists WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM expenses WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM quotes WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM payments WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM tasks WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM documents WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM notifications WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM activity_log WHERE lead_id = ANY($1::text[])", [seedLeadIds]);
      await pool.query("DELETE FROM leads WHERE id = ANY($1::text[])", [seedLeadIds]);
    }
    await pool.query("DELETE FROM users WHERE team_id IN (SELECT id FROM team WHERE name = ANY($1::text[]))", [demoNames]);
    await pool.query("DELETE FROM team WHERE name = ANY($1::text[])", [demoNames]);

    const leadsLeft = Number((await pool.query("SELECT COUNT(*) AS c FROM leads")).rows[0].c);
    const teamLeft = Number((await pool.query("SELECT COUNT(*) AS c FROM team")).rows[0].c);
    const usersLeft = Number((await pool.query("SELECT COUNT(*) AS c FROM users")).rows[0].c);
    res.json({ ok: true, leadsLeft, teamLeft, usersLeft, seedLeadsRemoved: seedLeadIds.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Team ----------
app.get("/api/team", requireAuth, async (req, res) => {
  const today = todayIST();
  const assignments = (await pool.query(`
    SELECT event_assignments.team_id, leads.id, leads.name, leads.date
    FROM event_assignments
    JOIN leads ON leads.id = event_assignments.lead_id
    WHERE event_assignments.status != 'declined' AND leads.stage != 'Cancelled' AND leads.date >= $1
    ORDER BY leads.date ASC
  `, [today])).rows;
  const showMoney = canSeeMoney(req.user);
  if (showMoney) await syncAllFees();
  const feeRows = showMoney ? (await pool.query("SELECT team_id, local_fee, outstation_fee, effective_from, created_at FROM team_fee_history ORDER BY effective_from DESC, created_at DESC")).rows : [];
  const salaryRows = showMoney ? (await pool.query("SELECT id, team_id, model, monthly, per_event, per_event_out, effective_from, note FROM salary_plans ORDER BY effective_from DESC, created_at DESC")).rows : [];
  const team = (await pool.query("SELECT * FROM team")).rows.map(({ local_fee, outstation_fee, reg_details, notes, legacy_musician_id, portal_token, bank, ...m }) => ({
    ...m,
    ...(req.user.access_level === "admin" ? { reg_details, notes } : {}),
    ...(req.user.access_level === "admin" && showMoney ? { bank: bank || null } : {}),
    ...(showMoney ? { local_fee, outstation_fee, fee_history: feeRows.filter((f) => f.team_id === m.id).map(({ team_id, ...f }) => f), salary_plans: salaryRows.filter((f) => f.team_id === m.id).map(({ team_id, ...f }) => f) } : {}),
    activeShows: assignments.filter((a) => a.team_id === m.id),
  }));
  res.json(team);
});

// Events a specific team member is booked to perform at (distinct from a lead's
// "assigned_to" owner above) — used by the Team tab so anyone who can plan events
// (manager or admin) can click an artist and see what's on their plate.
app.get("/api/team/:id/assignments", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads") && !userHasSection(req.user, "assign_team")) {
    return res.status(403).json({ error: "You don't have permission to view this" });
  }
  // Past events too, so their fee and whether it was paid can be checked from the Team tab.
  let { rows } = await pool.query(`
    SELECT event_assignments.id, event_assignments.status,
      leads.id AS lead_id, leads.name AS lead_name, leads.date, leads.city, leads.event_type, leads.stage,
      leads.event_time, leads.soundcheck_time, leads.occasion, leads.venue,
      ex.paid AS paid, ex.amount AS fee_amount, ex.payment_date, ex.payment_mode
    FROM event_assignments
    JOIN leads ON leads.id = event_assignments.lead_id
    LEFT JOIN LATERAL (
      SELECT * FROM expenses e WHERE e.team_id = event_assignments.team_id AND e.lead_id = event_assignments.lead_id
        AND e.category = 'artist_fee' AND e.approved = 1
      ORDER BY e.created_at ASC LIMIT 1) ex ON TRUE
    WHERE event_assignments.team_id = $1
    ORDER BY leads.date ASC
  `, [req.params.id]);
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); rows = rows.filter((r) => ids && ids.has(r.lead_id)); }
  const canSeeMoney = userHasSection(req.user, "accounts");
  res.json(canSeeMoney ? rows : rows.map(({ fee_amount, paid, payment_date, payment_mode, ...rest }) => rest));
});

// ---------- Calendar ----------
app.get("/api/calendar", requireAuth, async (req, res) => {
  const { year, month } = req.query; // month is 1-12
  const rows = (await pool.query("SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed')")).rows;
  const filtered = rows.filter((l) => {
    if (!l.date) return false;
    const d = new Date(l.date + "T00:00:00");
    return (!year || d.getFullYear() === Number(year)) && (!month || d.getMonth() + 1 === Number(month));
  });
  if (userHasSection(req.user, "leads") && !isScopedManager(req.user)) return res.json(filtered.map((l) => stripLeadMoney(l, req.user)));
  if (userHasSection(req.user, "assign_team") && !isScopedManager(req.user)) return res.json(filtered.map(restrictedLeadView));
  const mineIds = await assignedLeadIdSet(req.user);
  res.json((mineIds ? filtered.filter((l) => mineIds.has(l.id)) : filtered).map(restrictedLeadView));
});

// ---------- Accounts ----------
// What each event really costs us. A cost the client pays back (billed from the expense, an artist's claim, or a shared
// fare) is theirs, not ours; a reimbursement withheld for a check-in isn't owed at all. Committed costs count whether or
// not they've been paid yet; claims not approved don't count until they are.
const NET_COST_SQL = `SELECT e.id, e.lead_id, e.team_id, e.category, e.head, e.notes, e.exp_type, e.amount::int AS gross,
    GREATEST(0, e.amount - ${refunds.refundedSql("e")} - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.type = 'client_reimbursement' AND p.expense_id = e.id), 0)
      - CASE WHEN e.shared_cost_id IS NULL THEN 0 ELSE COALESCE((SELECT SUM(p.amount) FROM payments p JOIN shared_travel_costs s ON s.id = p.shared_cost_id
          WHERE p.type = 'client_reimbursement' AND p.shared_cost_id = e.shared_cost_id AND (p.lead_id = e.lead_id OR s.paid_by = e.lead_id)), 0) END)::int AS net
  FROM expenses e WHERE e.approved = 1 AND e.withheld_by IS NULL AND e.lead_id = ANY($1::text[])`;
async function netCosts(ids) { return ids.length ? (await pool.query(NET_COST_SQL, [ids])).rows : []; }
const sumNet = (rows) => rows.reduce((s, r) => s + Number(r.net), 0);
app.get("/api/leads/:id/profit", requireAuth, requireSection("accounts"), async (req, res) => {
  const main = await comboMainId(req.params.id), ids = await comboLeadIds(main);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [main])).rows[0];
  if (!lead || !["Confirmed", "Completed"].includes(lead.stage)) return res.status(404).json({ error: "Profit is shown for confirmed and completed events." });
  const live = (await pool.query("SELECT id, date FROM leads WHERE id = ANY($1) AND stage IN ('Confirmed', 'Completed')", [ids])).rows, liveIds = live.map((l) => l.id);
  const costs = await netCosts(liveIds), founders = [...(await founderTeamIds())];
  const one = async (sql, p) => Number((await pool.query(sql, p)).rows[0].n);
  const fee = Number(lead.final_amount || lead.quote_amount || 0);
  const artists = sumNet(costs.filter((c) => c.category === "artist_fee"));
  const isBonus = (c) => c.category === "reimbursement" && /^Bonus/.test(c.head || "");
  const claims = sumNet(costs.filter((c) => c.category === "reimbursement" && !isBonus(c))), bonuses = sumNet(costs.filter(isBonus));
  const other = costs.filter((c) => c.category !== "artist_fee" && c.category !== "reimbursement" && Number(c.net) > 0);
  const total = sumNet(costs);
  res.json({
    fee, artists, claims, bonuses, other: other.map((c) => ({ head: c.head, amount: Number(c.net) })), otherTotal: sumNet(other), costs: total, profit: fee - total,
    billed: await one("SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE lead_id = ANY($1) AND type = 'client_reimbursement'", [ids]),
    missingFees: await one(`SELECT COUNT(*) AS n FROM event_assignments ea WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined' AND NOT (ea.team_id = ANY($2::text[]))
      AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.lead_id = ea.lead_id AND e.team_id = ea.team_id AND e.category = 'artist_fee')`, [liveIds, founders]),
    pendingClaims: await one("SELECT COALESCE(SUM(amount), 0) AS n FROM expenses WHERE lead_id = ANY($1) AND approved = 0 AND denied_at IS NULL", [liveIds]),
    dates: live.length, over: live.every((l) => l.date < todayIST()),
  });
});
// Record that a client was chased for their balance today (Accounts → Events → To collect).
app.post("/api/leads/:id/chased", requireAuth, requireSection("accounts"), async (req, res) => {
  const lead = (await pool.query("SELECT id, name FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  const at = new Date().toISOString();
  await pool.query("UPDATE leads SET payment_chased_at = $1 WHERE id = $2", [at, lead.id]);
  logActivity(req, `Payment follow-up with ${lead.name}`, lead.id);
  res.json({ ok: true, at });
});
// Profit & loss (Accounts → Revenue). Every confirmed/completed booking with its fee and its costs by kind (net of
// whatever the client pays back), every cost not tied to an event (salaries, general spends, claims), and every client
// receipt. The page picks the period itself; revenue and event costs count on the event date.
app.get("/api/accounts/pnl", requireAuth, requireSection("accounts"), async (req, res) => {
  const leads = (await pool.query(`SELECT id, name, date, city, event_type, stage, combo_group_id, is_combo_primary, final_amount, quote_amount
    FROM leads WHERE stage IN ('Confirmed', 'Completed')`)).rows;
  const mainOf = {};
  leads.filter((l) => l.combo_group_id && l.is_combo_primary).forEach((l) => { mainOf[l.combo_group_id] = l.id; });
  const costs = await netCosts(leads.map((l) => l.id));
  const byLead = {};
  for (const c of costs) {
    const net = Number(c.net); if (!net) continue;
    const kind = c.category === "artist_fee" ? "artists" : c.category === "reimbursement" ? (/^Bonus/.test(c.head || "") ? "bonuses" : "claims")
      : c.category === "salary" ? "salaries" : (c.exp_type || guessExpType(`${c.head || ""} ${c.notes || ""}`));
    const owner = (() => { const l = leads.find((x) => x.id === c.lead_id); return l && l.combo_group_id && mainOf[l.combo_group_id] ? mainOf[l.combo_group_id] : c.lead_id; })();
    (byLead[owner] = byLead[owner] || {})[kind] = (byLead[owner][kind] || 0) + net;
  }
  const events = leads.filter((l) => !l.combo_group_id || l.is_combo_primary || !mainOf[l.combo_group_id]).map((l) => ({
    id: l.id, name: l.name, date: l.date, city: l.city, eventType: l.event_type, stage: l.stage,
    revenue: Number(l.final_amount || l.quote_amount || 0), costs: byLead[l.id] || {},
  }));
  const overheads = (await pool.query(`SELECT id, head, notes, category, exp_type, (amount - ${refunds.refundedSql("e")})::int AS amount, paid,
      CASE WHEN category = 'salary' THEN LEFT(created_at, 10) ELSE COALESCE(payment_date, LEFT(created_at, 10)) END AS date
    FROM expenses e WHERE lead_id IS NULL AND approved = 1 AND withheld_by IS NULL AND denied_at IS NULL`)).rows.map((e) => ({
    id: e.id, date: e.date, amount: Number(e.amount), what: e.head, paid: !!e.paid,
    kind: e.category === "salary" ? "salaries" : e.category === "reimbursement" ? (/^Bonus/.test(e.head || "") ? "bonuses" : "claims") : (e.exp_type || guessExpType(`${e.head || ""} ${e.notes || ""}`)),
  }));
  const receipts = (await pool.query(`SELECT payment_date AS date, amount::int AS amount, type FROM payments WHERE status = 'received'`)).rows
    .map((r) => ({ date: r.date, amount: Number(r.amount), kind: r.type === "client_reimbursement" ? "reimbursement" : "fee" }));
  res.json({ today: todayIST(), events, overheads, receipts });
});

app.get("/api/accounts", requireAuth, requireSection("accounts"), async (req, res) => {
  const rows = (await pool.query("SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed')")).rows;
  // Fee payments only — see the matching comment in /api/leads. Reimbursement
  // money, once received, must stay out of this or Outstanding goes
  // negative by the reimbursed amount even though nothing is actually owed.
  const paymentSums = (await pool.query(`
    SELECT lead_id, COALESCE(SUM(amount), 0) AS total
    FROM payments WHERE lead_id = ANY($1::text[]) AND status = 'received' AND type = 'payment' GROUP BY lead_id
  `, [rows.map((r) => r.id)])).rows;
  const receivedByLead = {};
  paymentSums.forEach((p) => (receivedByLead[p.lead_id] = Number(p.total)));
  const dueReimbursementSums = (await pool.query(`
    SELECT lead_id, COALESCE(SUM(amount), 0) AS total
    FROM payments WHERE lead_id = ANY($1::text[]) AND type = 'client_reimbursement' AND status = 'due' GROUP BY lead_id
  `, [rows.map((r) => r.id)])).rows;
  const dueReimbursementByLead = {};
  dueReimbursementSums.forEach((p) => (dueReimbursementByLead[p.lead_id] = Number(p.total)));

  // Expenses committed to an event (artist fees + any other head) count against
  // its profit whether or not they've actually been paid out yet — the cost is
  // real the moment it's booked, not only once cash has left the account.
  // Unapproved reimbursements aren't real commitments yet — they only count
  // toward expenses/profit once an admin approves them.
  const expenseSums = (await pool.query(`
    SELECT lead_id, COALESCE(SUM(amount - ${refunds.refundedSql("e")}), 0) AS total
    FROM expenses e WHERE lead_id = ANY($1::text[]) AND approved = 1 GROUP BY lead_id
  `, [rows.map((r) => r.id)])).rows;
  const expensesByLead = {};
  expenseSums.forEach((e) => (expensesByLead[e.lead_id] = Number(e.total)));
  const netByLead = {};
  (await netCosts(rows.map((r) => r.id))).forEach((c) => (netByLead[c.lead_id] = (netByLead[c.lead_id] || 0) + Number(c.net)));

  const perLead = rows.map((l) => {
    const revenue = l.final_amount || l.quote_amount || 0;
    const expenses = expensesByLead[l.id] || 0;
    const reimbursement_due = dueReimbursementByLead[l.id] || 0;
    if (l.combo_group_id) {
      const groupLeadIds = rows.filter((r) => r.combo_group_id === l.combo_group_id).map((r) => r.id);
      const groupExpenses = groupLeadIds.reduce((sum, id) => sum + (netByLead[id] || 0), 0);
      if (l.is_combo_primary) {
        // Primary carries the combined price — its profit accounts for every
        // linked event's expenses, not just its own, so the group nets out
        // correctly instead of splitting oddly across rows.
        return { ...l, received: receivedByLead[l.id] || 0, reimbursement_due, expenses, profit: revenue - groupExpenses };
      }
      // Non-primary combo events have no revenue of their own by design (the
      // price lives on the primary) — show their own expenses for visibility,
      // but skip a per-row profit figure since it would misleadingly look
      // negative even though the group as a whole may be profitable.
      return { ...l, received: receivedByLead[l.id] || 0, reimbursement_due, expenses, profit: null };
    }
    return { ...l, received: receivedByLead[l.id] || 0, reimbursement_due, expenses, profit: revenue - (netByLead[l.id] || 0) };
  });

  // Collapse each combo group into one row for display — Disha's Bhajan
  // Jamming + Musical Pheras should read as one booking in Accounts, not two,
  // even though they're separate leads underneath for calendar/team planning.
  const seenCombo = new Set();
  const bookings = [];
  for (const l of perLead) {
    if (!l.combo_group_id) { bookings.push(l); continue; }
    if (seenCombo.has(l.combo_group_id)) continue;
    seenCombo.add(l.combo_group_id);
    const group = perLead.filter((x) => x.combo_group_id === l.combo_group_id);
    const primary = group.find((x) => x.is_combo_primary) || group[0];
    bookings.push({
      ...primary,
      comboEvents: group.map((x) => ({ id: x.id, event_type: x.event_type, date: x.date })),
      received: group.reduce((s, x) => s + x.received, 0),
      reimbursement_due: group.reduce((s, x) => s + x.reimbursement_due, 0),
      expenses: group.reduce((s, x) => s + x.expenses, 0),
      profit: primary.profit,
    });
  }
  const totals = bookings.reduce(
    (acc, l) => {
      acc.quoted += l.final_amount || l.quote_amount || 0;
      acc.received += l.received;
      acc.reimbursementDue += l.reimbursement_due;
      acc.expenses += l.expenses;
      acc.profit += l.profit || 0;
      return acc;
    },
    { quoted: 0, received: 0, reimbursementDue: 0, expenses: 0, profit: 0 }
  );
  res.json({ bookings, totals: { ...totals, outstanding: totals.quoted - totals.received + totals.reimbursementDue } });
});

// ---------- Payments ledger — supports multiple partial payments per booking ----------
app.get("/api/ledger", requireAuth, requireSection("accounts"), async (req, res) => {
  const leads = (await pool.query("SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed') ORDER BY date ASC")).rows;
  const payments = (await pool.query("SELECT * FROM payments ORDER BY payment_date ASC")).rows;
  const expenses = (await pool.query(`
    SELECT e.*, team.name AS team_name, ${refunds.refundedSql("e")} AS refunded FROM expenses e
    LEFT JOIN team ON team.id = e.team_id
    WHERE e.approved = 1
    ORDER BY e.created_at ASC
  `)).rows;
  const net = await netCosts(leads.map((l) => l.id));
  const perLead = leads.map((l) => {
    const netCost = sumNet(net.filter((c) => c.lead_id === l.id));
    const leadPayments = payments.filter((p) => p.lead_id === l.id);
    const leadExpenses = expenses.filter((e) => e.lead_id === l.id);
    // Fee payments actually received only — excludes reimbursements (a cost
    // pass-through, never part of Final) and anything still 'due' (not
    // actually collected yet), so Balance doesn't go negative once a
    // reimbursement is settled or count a due amount as already in hand.
    const totalReceived = leadPayments.filter((p) => p.type === "payment" && p.status === "received").reduce((s, p) => s + p.amount, 0);
    const totalExpenses = leadExpenses.reduce((s, e) => s + e.amount - Number(e.refunded || 0), 0);
    const total = l.final_amount || l.quote_amount || 0;
    return { ...l, payments: leadPayments, expenses: leadExpenses, totalReceived, totalExpenses, netCost, profit: total - netCost, balance: total - totalReceived };
  });

  // Combo bookings collapse into a single ledger entry — combined payments,
  // combined expenses across every linked event, one balance/profit figure —
  // so the client picker and ledger detail show one "Disha", not two.
  const seenCombo = new Set();
  const result = [];
  for (const l of perLead) {
    if (!l.combo_group_id) { result.push(l); continue; }
    if (seenCombo.has(l.combo_group_id)) continue;
    seenCombo.add(l.combo_group_id);
    const group = perLead.filter((x) => x.combo_group_id === l.combo_group_id);
    const primary = group.find((x) => x.is_combo_primary) || group[0];
    const total = primary.final_amount || primary.quote_amount || 0;
    const totalExpenses = group.reduce((s, x) => s + x.totalExpenses, 0);
    const totalReceived = group.reduce((s, x) => s + x.totalReceived, 0);
    result.push({
      ...primary,
      comboEvents: group.map((x) => ({ id: x.id, event_type: x.event_type, date: x.date })),
      payments: group.flatMap((x) => x.payments),
      expenses: group.flatMap((x) => x.expenses),
      totalReceived,
      totalExpenses,
      profit: total - group.reduce((s, x) => s + x.netCost, 0),
      balance: total - totalReceived,
    });
  }
  res.json(result);
});

app.get("/api/leads/:id/payments", requireAuth, requireSection("accounts"), async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM payments WHERE lead_id = $1 ORDER BY payment_date ASC", [req.params.id]);
  res.json(rows);
});

// Travel food: people x meals x rate goes on the client's balance as an estimate; the actual bills replace it later.
// One entry per booking (a combo's sits on its main date), so it can never be charged twice.
app.get("/api/leads/:id/travel-food", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const ids = await comboLeadIds(req.params.id), main = await comboMainId(req.params.id);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [main])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const n = (await pool.query(`SELECT (SELECT COUNT(DISTINCT team_id) FROM event_assignments WHERE lead_id = ANY($1) AND status <> 'declined')
    + (SELECT COUNT(*) FROM temp_artists WHERE lead_id = ANY($1) AND migrated_assignment_id IS NULL) AS n`, [ids])).rows[0].n;
  const billed = (await pool.query("SELECT COALESCE(SUM(amount), 0)::int AS n FROM payments WHERE lead_id = $1 AND type = 'client_reimbursement' AND food IS NULL AND notes ~* '(food|meal|lunch|dinner|breakfast|snack)'", [main])).rows[0].n;
  const entry = Agreement.foodOf((await pool.query("SELECT id, amount, food FROM payments WHERE lead_id = $1 AND food IS NOT NULL", [main])).rows);
  res.json({ entry, lineup: Number(n), suggested: Math.max(Number(n), Agreement.teamSize(lead) || 0) || "", rate: Agreement.MEAL_RATE, included: Agreement.inc(lead).includes("food"), noTravel: !!lead.no_travel, otherFood: billed });
});
app.put("/api/leads/:id/travel-food", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const main = await comboMainId(req.params.id);
  const lead = (await pool.query("SELECT id, name, stage FROM leads WHERE id = $1", [main])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const old = (await pool.query("SELECT * FROM payments WHERE lead_id = $1 AND food IS NOT NULL", [main])).rows[0];
  const whole = (v, max) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n <= max ? n : null; };
  const people = whole(req.body.people, 100), meals = whole(req.body.meals, 60), rate = whole(req.body.rate, 10000);
  if (!people || !meals || !rate) return res.status(400).json({ error: "Enter the number of people, the number of meals each, and the rate, as whole numbers." });
  const final = req.body.actual !== undefined && req.body.actual !== null && req.body.actual !== "";
  const actual = final ? Math.round(Number(req.body.actual)) : null;
  if (final && !(actual > 0 && actual <= 5000000)) return res.status(400).json({ error: "Enter the total of the actual bills." });
  if (old && old.status !== "due") return res.status(400).json({ error: "This was already settled as a separate receipt. Remove it under Reimbursements first." });
  const amount = final ? actual : people * meals * rate;
  const notes = final ? "Food while travelling (actual bills)" : `Food while travelling (estimate): ${people} people x ${meals} meals x Rs. ${rate}`;
  const food = JSON.stringify({ people, meals, rate, final });
  if (old) await pool.query("UPDATE payments SET amount = $1, notes = $2, food = $3 WHERE id = $4", [amount, notes, food, old.id]);
  else await pool.query(`INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, food)
    VALUES ($1,$2,$3,$4,NULL,$5,'client_reimbursement','due',$6,$7) ON CONFLICT (lead_id) WHERE food IS NOT NULL DO UPDATE SET amount = EXCLUDED.amount, notes = EXCLUDED.notes, food = EXCLUDED.food`, [uuid(), main, amount, todayIST(), notes, new Date().toISOString(), food]);
  logActivity(req, `Travel food ${final ? "actual bills" : "estimate"} for ${lead.name}: ₹${amount.toLocaleString("en-IN")}${old ? ` (was ₹${Number(old.amount).toLocaleString("en-IN")})` : ""}`, main);
  res.json({ amount, was: old ? Number(old.amount) : 0 });
});

app.post("/api/leads/:id/payments", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const eventId = req.params.id; // the date it happened on (a combo's payments still sit on its main date)
  req.params.id = await comboMainId(req.params.id); // a combo's payments always sit on its main date
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const { amount, date, mode, notes, type, status } = req.body;
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: "Enter a valid amount" });
  if (!date) return res.status(400).json({ error: "Date is required" });
  const today = todayIST();
  if (date > today) return res.status(400).json({ error: "Date can't be in the future" });
  // Named "client_reimbursement" (not just "reimbursement") to stay distinct
  // from the existing artist-expense reimbursement system in the expenses
  // table — this is the client paying TOL back, the other is TOL paying an
  // artist back. Same word, opposite direction of money.
  const finalType = type === "client_reimbursement" ? "client_reimbursement" : "payment";
  // A fee payment is inherently already-received by definition. A
  // reimbursement defaults to 'due' — logged as owed the moment the cost is
  // incurred, same as an artist expense — unless explicitly marked already
  // received (e.g. the client paid it back on the spot).
  const finalStatus = finalType === "payment" ? "received" : (status === "received" ? "received" : "due");
  const id = uuid();
  // The client paid one of our costs (e.g. arranged the photographer): it counts against our fee like a payment,
  // and the cost is booked on the event as paid — no cash moves either way.
  if (type === "fee_adjustment") {
    const what = String(notes || "").trim().slice(0, 200);
    if (!what) return res.status(400).json({ error: "Say what the client paid for — e.g. Photographer." });
    const expId = uuid(), pid = uuid(), now = new Date().toISOString();
    await pool.query(`INSERT INTO expenses (id, lead_id, head, amount, paid, paid_amount, notes, created_at, payment_date, payment_mode, category)
      VALUES ($1, $2, $3, $4, 1, $4, $5, $6, $7, 'Adjusted against fee', 'expense')`, [expId, eventId, what, Number(amount), "Paid by the client, adjusted against our fee", now, date]);
    await pool.query(`INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, expense_id)
      VALUES ($1, $2, $3, $4, 'Adjusted against fee', $5, 'payment', 'received', $6, $7)`, [pid, req.params.id, Number(amount), date, what, now, expId]);
    logActivity(req, `Adjusted against fee for ${lead.name}: ₹${Number(amount).toLocaleString("en-IN")} — ${what} (paid by the client)`, lead.id);
    return res.status(201).json((await pool.query("SELECT * FROM payments WHERE id = $1", [pid])).rows[0]);
  }
  // A reimbursement the client owes for something an artist paid out of their own pocket: the artist is owed it
  // too, in Team Manager with their fee. One entry does both, linked so they stay together.
  let paidById = null, paidByName = null;
  if (finalType === "client_reimbursement" && req.body.paidByTeamId) {
    const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.body.paidByTeamId])).rows[0];
    if (!m) return res.status(400).json({ error: "Choose who paid it." });
    paidById = m.id; paidByName = m.name;
  }
  let expenseId = null;
  if (paidById) {
    expenseId = uuid();
    await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
      VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 1, $8)`,
      [expenseId, eventId, paidById, `Reimbursement — ${paidByName}`, Number(amount), notes || "Reimbursement", new Date().toISOString(), await actorName(req.user)]);
  }
  await pool.query(`
    INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, expense_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  `, [id, req.params.id, Number(amount), date, finalStatus === "received" ? (mode || null) : null, paidById ? `${notes || "Reimbursement"} (paid by ${paidByName})` : (notes || null), finalType, finalStatus, new Date().toISOString(), expenseId]);
  if (finalStatus === "received") await setPayAccount("payments", id, req.body.accountId);
  res.status(201).json((await pool.query("SELECT * FROM payments WHERE id = $1", [id])).rows[0]);
  logActivity(req, `${finalType === "client_reimbursement" ? `Reimbursement ${finalStatus === "due" ? "logged as due" : "recorded"}` : "Payment recorded"} for ${lead.name}: ₹${Number(amount).toLocaleString("en-IN")}${finalStatus === "received" && mode ? ` via ${mode}` : ""}${paidByName ? ` — paid by ${paidByName}, owed to them in Team Manager` : ""}`, lead.id);
});

// ---------- Shared travel costs ----------
// A journey that serves two events (or a client and us) has its fare split between the parties.
// Who bought the tickets decides the money:
//  - we paid: each client's share becomes a reimbursement due on their own event, and the fare is
//    our expense;
//  - a client paid: their own share is theirs; everything else they paid is adjusted from our fee
//    for them (a credit on their balance), and each other client's share is a reimbursement due
//    from that client. What we carry (that credit) is our expense.
// Every row created points back here, so a split can be undone as a whole.
async function describeSharedCosts(costs) {
  if (!costs.length) return [];
  const rows = (await pool.query(`SELECT p.id, p.shared_cost_id, p.lead_id, p.amount, p.status, p.type, l.name, l.date, l.city, l.venue
    FROM payments p JOIN leads l ON l.id = p.lead_id WHERE p.shared_cost_id = ANY($1::text[])`, [costs.map((c) => c.id)])).rows;
  return costs.map((c) => {
    const mine = rows.filter((p) => p.shared_cost_id === c.id);
    const dues = mine.filter((p) => p.type === "client_reimbursement");
    const credit = mine.find((p) => p.type === "payment");
    let shares = [];
    try { shares = JSON.parse(c.shares || "[]"); } catch { shares = []; }
    if (!shares.length) shares = dues.map((p) => ({ leadId: p.lead_id, name: p.name, amount: Number(p.amount) }));
    return {
      id: c.id, legId: c.leg_id, description: c.description, travelDate: c.travel_date, total: Number(c.total), ourShare: Number(c.our_share), createdBy: c.created_by,
      paidBy: c.paid_by || "us",
      payerName: c.paid_by && c.paid_by !== "us" ? (shares.find((s) => s.leadId === c.paid_by) || {}).name || "" : "",
      credit: credit ? Number(credit.amount) : 0,
      shares: shares.map((s) => {
        const due = dues.find((p) => p.lead_id === s.leadId);
        return { leadId: s.leadId, name: s.name, amount: Number(s.amount), isPayer: s.leadId === c.paid_by, status: due ? due.status : null };
      }),
    };
  });
}

// The fare splits for a set of journeys (the travel plan asks for the journeys it shows).
app.get("/api/shared-travel/legs", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const ids = String(req.query.ids || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 200);
  if (!ids.length) return res.json([]);
  const costs = (await pool.query("SELECT * FROM shared_travel_costs WHERE leg_id = ANY($1::text[])", [ids])).rows;
  res.json(await describeSharedCosts(costs));
});

app.post("/api/shared-travel", requireAuth, requireSection("accounts"), requireAdmin, (req, res) => saveSharedTravel(req, res, null));
// Editing a split replaces it — allowed, like removing it, only while no client's share has been collected.
app.put("/api/shared-travel/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const c = (await pool.query("SELECT * FROM shared_travel_costs WHERE id = $1", [req.params.id])).rows[0];
  if (!c) return res.status(404).json({ error: "Shared cost not found" });
  const got = (await pool.query("SELECT 1 FROM payments WHERE shared_cost_id = $1 AND type = 'client_reimbursement' AND status <> 'due' LIMIT 1", [c.id])).rows[0];
  if ((await pool.query("SELECT 1 FROM expense_refunds WHERE shared_cost_id = $1", [c.id])).rows.length) return res.status(400).json({ error: "A refund is entered on this fare. Remove the refund first, then change the split." });
  if (got) return res.status(400).json({ error: "A share of this has already been marked received, so it can't be changed. Mark it due again in the client's payments first." });
  return saveSharedTravel(req, res, c);
});
async function saveSharedTravel(req, res, replacing) {
  const description = cleanText(req.body.description, 160);
  const total = Math.round(Number(req.body.total));
  const travelDate = req.body.travelDate && isDayString(req.body.travelDate) ? req.body.travelDate : null;
  const ourShare = Math.round(Number(req.body.ourShare || 0));
  const parts = (Array.isArray(req.body.parts) ? req.body.parts : []).map((p) => ({ leadId: String(p.leadId || ""), amount: Math.round(Number(p.amount)) }));
  const paidBy = String(req.body.paidBy || "");
  if (!description) return res.status(400).json({ error: "Describe the trip, e.g. \"Band travel Puri → Kolkata\"." });
  if (!(total > 0)) return res.status(400).json({ error: "Enter the total fare." });
  if (!parts.length || parts.some((p) => !p.leadId || !(p.amount > 0))) return res.status(400).json({ error: "Each event sharing the fare needs an amount." });
  if (new Set(parts.map((p) => p.leadId)).size !== parts.length) return res.status(400).json({ error: "Pick two different events." });
  if (!(ourShare >= 0) || parts.reduce((s, p) => s + p.amount, 0) + ourShare !== total) return res.status(400).json({ error: "The shares must add up to the total fare." });
  if (paidBy !== "us" && !parts.some((p) => p.leadId === paidBy)) return res.status(400).json({ error: "Choose who paid the fare." });
  const leads = (await pool.query("SELECT id, name, combo_group_id FROM leads WHERE id = ANY($1::text[])", [parts.map((p) => p.leadId)])).rows;
  if (leads.length !== parts.length) return res.status(404).json({ error: "Event not found" });
  const combos = leads.map((l) => l.combo_group_id).filter(Boolean);
  if (new Set(combos).size !== combos.length) return res.status(400).json({ error: "Those two events are one combo booking — there's nothing to split between them." });
  const legId = replacing ? replacing.leg_id : req.body.legId ? String(req.body.legId) : null;
  let ownerLeadId = null; // the event this journey belongs to — our share of the fare is its travel expense
  if (legId) {
    const leg = (await pool.query("SELECT id, lead_id FROM travel_legs WHERE id = $1", [legId])).rows[0];
    if (!leg) return res.status(404).json({ error: "Journey not found" });
    ownerLeadId = leg.lead_id || null;
    const taken = (await pool.query("SELECT 1 FROM shared_travel_costs WHERE leg_id = $1 AND id <> $2", [legId, replacing ? replacing.id : ""])).rows[0];
    if (taken) return res.status(409).json({ error: "This journey's fare is already split. Edit that split instead." });
  }
  // A price already on this journey is replaced by the split (never counted twice); how it was paid carries over.
  const priced = legId && !replacing ? (await pool.query("SELECT id, payment_mode, account_id FROM expenses WHERE travel_leg_id = $1", [legId])).rows[0] : null;
  if (priced && (await pool.query("SELECT 1 FROM payments WHERE expense_id = $1 AND status <> 'due'", [priced.id])).rows.length) return res.status(400).json({ error: "A client has already paid this ticket back, so it can't be split now. Mark that payment due again first." });
  if (priced && await refunds.enteredOn(pool, priced.id)) return res.status(400).json({ error: "A refund is entered on this ticket, so it can't be split now. Remove the refund first." });
  const paidFrom = priced || (replacing && paidBy === "us" ? (await pool.query("SELECT payment_mode, account_id FROM expenses WHERE shared_cost_id = $1 AND payment_mode IS NOT NULL LIMIT 1", [replacing.id])).rows[0] : null);
  const nameOf = (id) => leads.find((l) => l.id === id).name;
  const shares = parts.map((p) => ({ leadId: p.leadId, name: nameOf(p.leadId), amount: p.amount }));
  const now = new Date().toISOString(), today = todayIST();
  const id = replacing ? replacing.id : uuid();
  const pctOf = (n) => Math.round((n / total) * 100);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (replacing) {
      await client.query("DELETE FROM payments WHERE shared_cost_id = $1", [id]);
      await client.query("DELETE FROM expenses WHERE shared_cost_id = $1", [id]);
      await client.query("DELETE FROM shared_travel_costs WHERE id = $1", [id]);
    }
    if (priced) {
      await client.query("DELETE FROM payments WHERE expense_id = $1 AND status = 'due'", [priced.id]);
      await client.query("DELETE FROM expenses WHERE id = $1", [priced.id]);
    }
    await client.query(`INSERT INTO shared_travel_costs (id, description, travel_date, total, our_share, created_by, created_at, leg_id, paid_by, shares)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, description, travelDate, total, ourShare, await actorName(req.user), now, legId, paidBy, JSON.stringify(shares)]);
    const due = (leadId, amount, note) => client.query(`INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, shared_cost_id)
      VALUES ($1,$2,$3,$4,NULL,$5,'client_reimbursement','due',$6,$7)`, [uuid(), leadId, amount, today, note, now, id]);
    const expense = (leadId, amount, head) => client.query(`INSERT INTO expenses (id, lead_id, head, amount, paid, notes, created_at, payment_date, category, shared_cost_id)
      VALUES ($1,$2,$3,$4,1,'Shared travel fare',$5,$6,'expense',$7)`, [uuid(), leadId, head, amount, now, today, id]);
    if (paidBy === "us") {
      for (const p of parts) await due(p.leadId, p.amount, `Shared travel: ${description} (${pctOf(p.amount)}%)`);
      const byEvent = new Map(parts.map((p) => [p.leadId, p.amount]));
      if (ourShare > 0) {
        const home = ownerLeadId || parts[0].leadId;
        byEvent.set(home, (byEvent.get(home) || 0) + ourShare);
      }
      for (const [leadId, amount] of byEvent) {
        const isOurs = ourShare > 0 && leadId === (ownerLeadId || parts[0].leadId);
        const theirs = parts.find((p) => p.leadId === leadId);
        await expense(leadId, amount, `Travel — ${description}${isOurs && !theirs ? " (our share)" : ""}`);
      }
      if (paidFrom && paidFrom.payment_mode) await client.query("UPDATE expenses SET payment_mode = $1, account_id = $2 WHERE shared_cost_id = $3", [paidFrom.payment_mode, paidFrom.account_id, id]);
    } else {
      const payerShare = parts.find((p) => p.leadId === paidBy).amount;
      const credit = total - payerShare;
      for (const p of parts.filter((x) => x.leadId !== paidBy)) {
        await due(p.leadId, p.amount, `Shared travel: ${description} (${pctOf(p.amount)}%) — fare paid by ${nameOf(paidBy)}`);
      }
      if (credit > 0) {
        await client.query(`INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, shared_cost_id)
          VALUES ($1,$2,$3,$4,'Travel fare adjustment',$5,'payment','received',$6,$7)`,
          [uuid(), paidBy, credit, today, `${description}: they paid the full fare; the other ${pctOf(credit)}% is adjusted from our fee`, now, id]);
        await expense(paidBy, credit, `Travel — ${description} (adjusted from fee)`);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Shared travel save failed:", err.message);
    return res.status(500).json({ error: "Couldn't save the split. Nothing was changed — please try again." });
  } finally { client.release(); }
  const summary = shares.map((s) => `${s.name} ₹${s.amount.toLocaleString("en-IN")}`).concat(ourShare ? [`us ₹${ourShare.toLocaleString("en-IN")}`] : []).join(", ");
  for (const p of parts) logActivity(req, `${replacing ? "Changed shared fare to" : "Shared fare"} ₹${total.toLocaleString("en-IN")} (${description}), paid by ${paidBy === "us" ? "us" : nameOf(paidBy)}: ${summary}`, p.leadId);
  res.status(replacing ? 200 : 201).json({ id });
}

// Removing a split takes back everything it created — only while no share has been collected.
app.delete("/api/shared-travel/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const c = (await pool.query("SELECT * FROM shared_travel_costs WHERE id = $1", [req.params.id])).rows[0];
  if (!c) return res.status(404).json({ error: "Shared cost not found" });
  const got = (await pool.query("SELECT 1 FROM payments WHERE shared_cost_id = $1 AND type = 'client_reimbursement' AND status <> 'due' LIMIT 1", [c.id])).rows[0];
  if ((await pool.query("SELECT 1 FROM expense_refunds WHERE shared_cost_id = $1", [c.id])).rows.length) return res.status(400).json({ error: "A refund is entered on this fare. Remove the refund first." });
  if (got) return res.status(400).json({ error: "A share of this has already been marked received. Mark it due again in the client's payments first." });
  const leadIds = (await pool.query("SELECT DISTINCT lead_id FROM payments WHERE shared_cost_id = $1", [c.id])).rows.map((r) => r.lead_id);
  await pool.query("DELETE FROM payments WHERE shared_cost_id = $1", [c.id]);
  await pool.query("DELETE FROM expenses WHERE shared_cost_id = $1", [c.id]);
  await pool.query("DELETE FROM shared_travel_costs WHERE id = $1", [c.id]);
  for (const l of leadIds) logActivity(req, `Removed shared fare: ${c.description} (₹${Number(c.total).toLocaleString("en-IN")})`, l);
  res.status(204).end();
});

// ---------- Cancellation settlement ----------
// A cancelled event that already took money needs a decision: refund all, keep part as a cancellation
// fee, or keep it all. Re-running it replaces an unpaid refund; a refund already paid out is never touched.
app.post("/api/leads/:id/cancel-settlement", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  if (lead.stage !== "Cancelled") return res.status(400).json({ error: "Only a cancelled event can be settled" });
  const received = Number((await pool.query("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE lead_id = $1 AND type = 'payment' AND status = 'received'", [lead.id])).rows[0].t);
  const alreadyRefunded = Number((await pool.query("SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE lead_id = $1 AND type = 'refund' AND status = 'paid'", [lead.id])).rows[0].t);
  const held = received - alreadyRefunded;
  const retained = Math.round(Number(req.body.retainedAmount || 0));
  if (!Number.isFinite(retained) || retained < 0) return res.status(400).json({ error: "Enter the amount you're keeping (0 for a full refund)" });
  if (retained > held) return res.status(400).json({ error: `You only hold ₹${held.toLocaleString("en-IN")}` });
  const cancelledBy = ["client", "us", "other"].includes(req.body.cancelledBy) ? req.body.cancelledBy : null;
  const notes = String(req.body.notes || "").slice(0, 500) || null;
  const refund = held - retained;
  await pool.query("DELETE FROM payments WHERE lead_id = $1 AND type = 'refund' AND status = 'due'", [lead.id]);
  const today = todayIST();
  if (refund > 0) {
    await pool.query("INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at) VALUES ($1,$2,$3,$4,NULL,$5,'refund','due',$6)",
      [uuid(), lead.id, refund, today, notes, new Date().toISOString()]);
  }
  await pool.query("UPDATE leads SET cancel_retained = $1, cancel_settled_at = $2, cancelled_by = COALESCE($3, cancelled_by), cancel_notes = $4 WHERE id = $5",
    [retained, new Date().toISOString(), cancelledBy, notes, lead.id]);
  const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");
  logActivity(req, `Cancellation settled for ${lead.name}: held ${inr(held)}, keeping ${inr(retained)}${refund > 0 ? `, refund of ${inr(refund)} due to client` : ", no refund due"}`, lead.id);
  if (refund > 0) {
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
      [uuid(), `↩ Refund due: ${escHtml(inr(refund))} to ${escHtml(lead.name)} (cancelled event, ${escHtml(lead.date)}).`, new Date().toISOString()]);
  }
  res.json({ held, retained, refund });
});

// ---------- Tell the team an event is cancelled ----------
// Everyone on the line-up (not the founders, not anyone who declined). The message goes to their app
// notices (which also push and email) and into the event's group chat. Place only — never the client's name.
async function tellTeamList(leadId) {
  const founders = new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  return (await pool.query(`SELECT DISTINCT ON (t.id) t.id AS "teamId", t.name, t.phone FROM event_assignments a JOIN team t ON t.id = a.team_id
    WHERE a.lead_id = $1 AND a.status <> 'declined' ORDER BY t.id`, [leadId])).rows.filter((m) => !founders.has(m.teamId)).sort((a, b) => a.name.localeCompare(b.name));
}
app.get("/api/leads/:id/tell-team", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const lead = (await pool.query("SELECT team_told_cancel_at FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Not found" });
  res.json({ people: await tellTeamList(req.params.id), toldAt: lead.team_told_cancel_at || null });
});
app.post("/api/leads/:id/tell-team", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Not found" });
  const body = String(req.body.body || "").trim().slice(0, 3000);
  if (!body) return res.status(400).json({ error: "The message is empty." });
  const want = Array.isArray(req.body.teamIds) ? new Set(req.body.teamIds.map(String)) : null;
  const people = (await tellTeamList(lead.id)).filter((m) => !want || want.has(m.teamId));
  if (!people.length) return res.status(400).json({ error: "Nobody picked to tell." });
  const now = new Date().toISOString();
  for (const m of people) await addTeamNotification(m.teamId, body, now);
  let author = req.user.username;
  if (req.user.team_id) author = (await pool.query("SELECT name FROM team WHERE id = $1", [req.user.team_id])).rows[0]?.name || author;
  await pool.query("INSERT INTO event_messages (id, lead_id, author_name, body, created_at, from_admin) VALUES ($1,$2,$3,$4,$5,$6)", [uuid(), lead.id, author, body, now, req.user.access_level === "admin"]);
  await pool.query("UPDATE leads SET team_told_cancel_at = $1 WHERE id = $2", [now, lead.id]);
  logActivity(req, `Told the team the event is cancelled (${people.map((m) => m.name).join(", ")})`, lead.id);
  res.json({ told: people.length, toldAt: now });
});

// Stamp that the cancellation confirmation went to the client (and put it in the lead's history).
app.post("/api/leads/:id/cancellation-message-sent", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads") || isScopedManager(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const lead = (await pool.query("SELECT id, name, stage FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead || lead.stage !== "Cancelled") return res.status(400).json({ error: "Only for a cancelled event" });
  const at = new Date().toISOString();
  await pool.query("UPDATE leads SET cancel_msg_sent_at = $1 WHERE id = $2", [at, lead.id]);
  logActivity(req, `Cancellation confirmation sent to ${lead.name}`, lead.id);
  res.json({ at });
});

// One lead's change history (stage moves, payments, refunds, settlement) — the audit trail behind a cancellation.
app.get("/api/leads/:id/history", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads") || isScopedManager(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const { rows } = await pool.query("SELECT message, actor, created_at FROM activity_log WHERE lead_id = $1 ORDER BY created_at ASC", [req.params.id]);
  // No money lines for logins without Accounts access.
  res.json(canSeeMoney(req.user) ? rows : rows.filter((r) => !/₹|refund|payment/i.test(r.message)));
});

// Marks a due reimbursement as actually received from the client (or
// reverts a received one back to due, if it was marked by mistake) — the
// same "due → paid" transition the expenses table already has for artist fees.
// Who can have paid an event's costs out of pocket: the artists on its line-up (every date of a combo), not
// declined. Founders aren't listed — what they pay is TOL's own money.
app.get("/api/leads/:id/payers", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`SELECT DISTINCT t.id, t.name FROM event_assignments ea JOIN team t ON t.id = ea.team_id
    WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined'
      AND t.id NOT IN (SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL)
    ORDER BY t.name ASC`, [await comboLeadIds(req.params.id)]);
  res.json(rows);
});

// Edit a client reimbursement: amount, what it was for, and who paid it (Team TOL or an artist, who is then owed
// it in Team Manager). Anything already paid back to the artist can't be moved or cut below what's been paid.
app.patch("/api/payments/:id/reimbursement", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const p = (await pool.query("SELECT * FROM payments WHERE id = $1 AND type = 'client_reimbursement'", [req.params.id])).rows[0];
  if (!p) return res.status(404).json({ error: "Reimbursement not found" });
  if (p.food) return res.status(400).json({ error: "Change this in the Food while travelling box." });
  const ex = p.expense_id ? (await pool.query("SELECT * FROM expenses WHERE id = $1 AND category = 'reimbursement'", [p.expense_id])).rows[0] : null;
  const amount = req.body.amount !== undefined ? Math.round(Number(req.body.amount)) : Number(p.amount);
  if (!(amount > 0)) return res.status(400).json({ error: "Enter the amount." });
  const baseNotes = req.body.notes !== undefined ? String(req.body.notes || "").trim().slice(0, 300) : String(p.notes || "").replace(/\s*\(paid by [^)]*\)\s*$/, "");
  const wantPayer = req.body.paidByTeamId !== undefined ? (req.body.paidByTeamId || null) : (ex ? ex.team_id : null);
  const paidBack = ex ? (ex.paid ? Number(ex.amount) : Number(ex.paid_amount || 0)) : 0;
  if (ex && paidBack > 0) {
    if (wantPayer !== ex.team_id) return res.status(400).json({ error: "The artist has already been paid for this in Team Manager — undo that payment there before changing who paid." });
    if (amount < paidBack) return res.status(400).json({ error: `₹${paidBack.toLocaleString("en-IN")} has already been paid back to the artist — the amount can't be less than that.` });
  }
  let payerName = null;
  if (wantPayer) {
    const m = (await pool.query("SELECT name FROM team WHERE id = $1", [wantPayer])).rows[0];
    if (!m) return res.status(400).json({ error: "Choose who paid it." });
    payerName = m.name;
  }
  let expenseId = ex ? ex.id : null;
  if (ex && !wantPayer) {
    await pool.query("UPDATE payments SET expense_id = NULL WHERE id = $1", [p.id]);
    await pool.query("DELETE FROM expenses WHERE id = $1", [ex.id]);
    expenseId = null;
  } else if (ex) {
    const full = paidBack >= amount;
    await pool.query("UPDATE expenses SET team_id = $1, head = $2, amount = $3, notes = $4, paid = $5, paid_amount = LEAST(paid_amount, $3) WHERE id = $6",
      [wantPayer, `Reimbursement — ${payerName}`, amount, baseNotes || "Reimbursement", full && paidBack > 0 ? 1 : 0, ex.id]);
  } else if (wantPayer) {
    expenseId = uuid();
    const eventId = (await pool.query("SELECT lead_id FROM payments WHERE id = $1", [p.id])).rows[0].lead_id;
    await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
      VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 1, $8)`,
      [expenseId, eventId, wantPayer, `Reimbursement — ${payerName}`, amount, baseNotes || "Reimbursement", new Date().toISOString(), await actorName(req.user)]);
  }
  await pool.query("UPDATE payments SET amount = $1, notes = $2, expense_id = $3 WHERE id = $4",
    [amount, payerName ? `${baseNotes || "Reimbursement"} (paid by ${payerName})` : (baseNotes || null), expenseId, p.id]);
  logActivity(req, `Edited a reimbursement: ₹${amount.toLocaleString("en-IN")} — ${baseNotes || "Reimbursement"}${payerName ? ` (paid by ${payerName})` : " (paid by Team TOL)"}`, p.lead_id);
  res.json((await pool.query("SELECT * FROM payments WHERE id = $1", [p.id])).rows[0]);
});

app.patch("/api/payments/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const payment = (await pool.query("SELECT * FROM payments WHERE id = $1", [req.params.id])).rows[0];
  if (!payment) return res.status(404).json({ error: "Payment not found" });
  if (payment.type === "refund") {
    const { status, date, mode, notes } = req.body;
    if (status !== "paid" && status !== "due") return res.status(400).json({ error: "status must be 'paid' or 'due'" });
    const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [payment.lead_id])).rows[0];
    if (status === "paid") {
      const d = date || todayIST();
      if (d > todayIST()) return res.status(400).json({ error: "Date can't be in the future" });
      await pool.query("UPDATE payments SET status = 'paid', payment_date = $1, payment_mode = $2, notes = COALESCE($3, notes) WHERE id = $4", [d, mode || null, notes ? String(notes).slice(0, 300) : null, payment.id]);
    } else {
      await pool.query("UPDATE payments SET status = 'due', payment_mode = NULL WHERE id = $1", [payment.id]);
    }
    logActivity(req, `Refund ${status === "paid" ? "paid to client" : "marked due again"} for ${lead?.name || "a lead"}: ₹${Number(payment.amount).toLocaleString("en-IN")}${status === "paid" && mode ? ` via ${mode}` : ""}`, payment.lead_id);
    return res.json((await pool.query("SELECT * FROM payments WHERE id = $1", [payment.id])).rows[0]);
  }
  if (payment.type !== "client_reimbursement") return res.status(400).json({ error: "Only reimbursements and refunds can change status" });
  const { status, date, mode } = req.body;
  if (status !== "received" && status !== "due") return res.status(400).json({ error: "status must be 'received' or 'due'" });
  if (status === "received") {
    const receivedDate = date || todayIST();
    await pool.query("UPDATE payments SET status = 'received', payment_date = $1, payment_mode = $2 WHERE id = $3", [receivedDate, mode || null, payment.id]);
  } else {
    await pool.query("UPDATE payments SET status = 'due', payment_mode = NULL WHERE id = $1", [payment.id]);
  }
  const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [payment.lead_id])).rows[0];
  logActivity(req, `Reimbursement marked ${status} for ${lead?.name || "a lead"}: ₹${Number(payment.amount).toLocaleString("en-IN")}`, payment.lead_id);
  res.json((await pool.query("SELECT * FROM payments WHERE id = $1", [req.params.id])).rows[0]);
});

// A reimbursement we can't ask the client for: it comes off their balance and becomes our own cost on the event.
// Already an expense (an artist's claim, a billed cost)? It just stops being billed. Otherwise a paid expense is added.
app.post("/api/payments/:id/to-expense", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const p = (await pool.query("SELECT * FROM payments WHERE id = $1 AND type = 'client_reimbursement'", [req.params.id])).rows[0];
  if (!p) return res.status(404).json({ error: "Reimbursement not found" });
  if (p.status !== "due") return res.status(400).json({ error: "The client has already paid this one back." });
  if (p.shared_cost_id) return res.status(400).json({ error: "This is a share of a shared journey — change who pays in the shared travel cost." });
  const lead = (await pool.query("SELECT id, name FROM leads WHERE id = $1", [p.lead_id])).rows[0];
  const what = String(p.notes || "Reimbursement").trim();
  const linked = p.expense_id ? (await pool.query("SELECT id FROM expenses WHERE id = $1", [p.expense_id])).rows[0] : null;
  if (!linked) {
    const now = new Date().toISOString();
    await pool.query(`INSERT INTO expenses (id, lead_id, head, amount, paid, paid_amount, notes, created_at, payment_date, category, exp_type)
      VALUES ($1, $2, $3, $4, 1, $4, $5, $6, $7, 'expense', $8)`,
      [uuid(), p.lead_id, what.slice(0, 200), Number(p.amount), "Couldn't be billed to the client", now, p.payment_date || todayIST(), guessExpType(what)]);
  }
  await pool.query("DELETE FROM payments WHERE id = $1", [p.id]);
  logActivity(req, `Reimbursement moved to event expenses for ${lead ? lead.name : "an event"}: ₹${Number(p.amount).toLocaleString("en-IN")} — ${what} (not billed to the client)`, p.lead_id);
  res.json({ ok: true });
});

app.delete("/api/payments/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  // A reimbursement an artist paid: removing it also removes what we owe them — unless we've already paid them
  // something for it, in which case that has to be undone in Team Manager first.
  const p = (await pool.query("SELECT p.expense_id, e.category, e.paid, e.paid_amount FROM payments p LEFT JOIN expenses e ON e.id = p.expense_id WHERE p.id = $1", [req.params.id])).rows[0];
  if (p && p.expense_id && p.category === "expense") {
    // an adjustment against the fee: the cost it booked goes with it
    await pool.query("DELETE FROM payments WHERE id = $1", [req.params.id]);
    await pool.query("DELETE FROM expenses WHERE id = $1 AND payment_mode = 'Adjusted against fee'", [p.expense_id]);
    return res.status(204).end();
  }
  if (p && p.expense_id && p.category === "reimbursement") {
    if (p.paid || Number(p.paid_amount) > 0) return res.status(400).json({ error: "The artist has already been paid for this in Team Manager. Undo that payment there first." });
    await pool.query("DELETE FROM payments WHERE id = $1", [req.params.id]);
    await pool.query("DELETE FROM expenses WHERE id = $1", [p.expense_id]);
    return res.status(204).end();
  }
  await pool.query("DELETE FROM payments WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// All artist/crew fee assignments across every event — for the Accounts tab's
// "Artist payments" section, so payment status isn't buried inside Pipeline.
app.get("/api/assignments", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`
    SELECT event_assignments.*, team.name AS team_name, leads.name AS lead_name, leads.date AS lead_date
    FROM event_assignments
    JOIN team ON team.id = event_assignments.team_id
    JOIN leads ON leads.id = event_assignments.lead_id
    ORDER BY leads.date ASC
  `);
  res.json(rows);
});

// General expenses — travel, lights, or any custom head Ashwin wants to track.
// Merged view of real money movement — paid expenses (money out) and client
// payments (money in) — for a single "Recent Transactions" feed in Accounts.
app.get("/api/transactions", requireAuth, requireSection("accounts"), async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      'out' AS direction,
      e.id,
      e.amount,
      e.payment_date AS date,
      e.payment_mode AS mode,
      COALESCE(t.name, l.name, 'General') AS party_name,
      e.head AS description
    FROM expenses e
    LEFT JOIN team t ON t.id = e.team_id
    LEFT JOIN leads l ON l.id = e.lead_id
    WHERE e.paid = 1 AND e.payment_date IS NOT NULL AND e.approved = 1

    UNION ALL

    SELECT
      'in' AS direction,
      p.id,
      p.amount,
      p.payment_date AS date,
      p.payment_mode AS mode,
      l.name AS party_name,
      (CASE WHEN p.type = 'client_reimbursement' THEN 'Reimbursement received' ELSE 'Payment received' END) AS description
    FROM payments p
    JOIN leads l ON l.id = p.lead_id
    WHERE p.type <> 'refund'

    UNION ALL

    SELECT 'out' AS direction, p.id, p.amount, p.payment_date AS date, p.payment_mode AS mode, l.name AS party_name, 'Refund to client' AS description
    FROM payments p JOIN leads l ON l.id = p.lead_id
    WHERE p.type = 'refund' AND p.status = 'paid'

    UNION ALL

    SELECT 'in' AS direction, r.id, r.amount, r.refund_date AS date, r.payment_mode AS mode, COALESCE(l.name, 'General') AS party_name, 'Refund · ' || COALESCE(e.head, s.description) AS description
    FROM expense_refunds r LEFT JOIN expenses e ON e.id = r.expense_id LEFT JOIN shared_travel_costs s ON s.id = r.shared_cost_id LEFT JOIN leads l ON l.id = e.lead_id
    WHERE r.status = 'received'

    ORDER BY date DESC
    LIMIT 30
  `);
  res.json(rows);
});

app.get("/api/expenses", requireAuth, requireSection("accounts"), async (req, res) => {
  const { leadId } = req.query;
  // Unapproved reimbursements live in their own approval queue (/api/reimbursements/pending)
  // rather than mixing into the general expenses list until an admin signs off on them.
  const { rows } = leadId
    ? await pool.query("SELECT e.*, " + refunds.refundedSql("e") + " AS refunded, " + refunds.expectedSql("e") + " AS refund_due, (SELECT p.status FROM payments p WHERE p.expense_id = e.id LIMIT 1) AS billed_status FROM expenses e WHERE e.lead_id = $1 AND e.approved = 1 ORDER BY e.created_at DESC", [leadId])
    : await pool.query("SELECT e.*, " + refunds.refundedSql("e") + " AS refunded, " + refunds.expectedSql("e") + " AS refund_due, (SELECT p.status FROM payments p WHERE p.expense_id = e.id LIMIT 1) AS billed_status FROM expenses e WHERE e.approved = 1 ORDER BY e.created_at DESC");
  res.json(rows);
});

// A manager who's also a performer can see their own fee for an event — never
// anyone else's, and never through the general Accounts data. Deliberately
// separate from /api/expenses so this doesn't require "accounts" access.
app.get("/api/my/artist-fee", requireAuth, async (req, res) => {
  const { leadId } = req.query;
  if (!req.user.team_id || !leadId) return res.json(null);
  const row = (await pool.query(
    "SELECT amount, paid FROM expenses WHERE lead_id = $1 AND team_id = $2 AND head LIKE 'Artist fee — %' AND approved = 1 LIMIT 1",
    [leadId, req.user.team_id]
  )).rows[0];
  res.json(row || null);
});

// ---------- Refunds on what we've paid (refunds.js) ----------
const rs = (n) => "₹" + Number(n).toLocaleString("en-IN");
function logRefund(req, r) { logActivity(req, `Refund ${r.status === "received" ? "received" : "expected"}: ${rs(r.amount)} on ${r.t.head} (${rs(r.t.price)})`, r.t.leadId || null); }
const refundOpts = async (req) => ({ today: todayIST(), by: await actorName(req.user), accountOk: validPayAccount });
const refundGate = [requireAuth, requireSection("accounts"), requireAdmin];
app.get("/api/refunds", ...refundGate, async (req, res) => {
  res.json(await refunds.pending(pool, (e) => ["travel", "stay"].includes(e.exp_type || guessExpType(`${e.head} ${e.notes || ""}`))));
});
app.get("/api/refunds/item", ...refundGate, async (req, res) => {
  const t = await refunds.target(pool, req.query);
  if (!t) return res.status(400).json({ error: "A refund can only be entered on something we've paid for." });
  const rows = await refunds.rowsOf(pool, t);
  const lead = t.leadId ? (await pool.query("SELECT name, date, city FROM leads WHERE id = $1", [t.leadId])).rows[0] : null;
  res.json({ head: t.head, price: t.price, noRefund: t.none, shared: t.col === "shared_cost_id", mode: t.mode, accountId: t.accountId, event: lead || null, received: refunds.sum(rows, "received"), expected: refunds.sum(rows, "due"),
    refunds: rows.map((r) => ({ id: r.id, amount: Number(r.amount), status: r.status, date: r.refund_date, mode: r.payment_mode, accountId: r.account_id, note: r.note || "" })) });
});
app.post("/api/refunds", ...refundGate, async (req, res) => {
  if (req.body.status === "none") {
    const t = await refunds.target(pool, req.body);
    if (!t) return res.status(400).json({ error: "This expense isn't there any more. Refresh the page." });
    if ((await refunds.rowsOf(pool, t)).length) return res.status(400).json({ error: "A refund is already entered on this. Remove it first." });
    await refunds.setNone(pool, t, true);
    logActivity(req, `No refund on ${t.head} (${rs(t.price)})`, t.leadId || null);
    return res.json({ ok: true });
  }
  const r = await refunds.add(pool, req.body, req.body, await refundOpts(req));
  if (r.error) return res.status(400).json({ error: r.error });
  logRefund(req, r);
  res.status(201).json({ ok: true });
});
app.patch("/api/refunds/:id", ...refundGate, async (req, res) => {
  const r = await refunds.change(pool, req.params.id, req.body, await refundOpts(req));
  if (r.error) return res.status(400).json({ error: r.error });
  logRefund(req, r);
  res.json({ ok: true });
});
app.delete("/api/refunds/:id", ...refundGate, async (req, res) => {
  const r = await refunds.remove(pool, req.params.id);
  if (r.error) return res.status(400).json({ error: r.error });
  if (r.t) logActivity(req, `Removed a refund: ${rs(r.amount)} on ${r.t.head}`, r.t.leadId || null);
  res.json({ ok: true });
});
// The client has paid more than they now owe (a ticket they'd paid back was refunded). Giving it back is a payment the
// other way, so their total received, the account it left and every balance follow by themselves.
app.post("/api/leads/:id/return-excess", ...refundGate, async (req, res) => {
  const main = await comboMainId(req.params.id), ids = await comboLeadIds(main);
  const lead = (await pool.query("SELECT id, name, final_amount, quote_amount FROM leads WHERE id = $1", [main])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  const s = (await pool.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'payment' AND status = 'received'), 0) AS got, COALESCE(SUM(amount) FILTER (WHERE type = 'client_reimbursement' AND status = 'due'), 0) AS due FROM payments WHERE lead_id = ANY($1)`, [ids])).rows[0];
  const extra = Number(s.got) - Number(s.due) - Number(lead.final_amount || lead.quote_amount || 0), amount = Math.round(Number(req.body.amount));
  if (!(amount > 0)) return res.status(400).json({ error: "Enter the amount returned." });
  if (amount > extra) return res.status(400).json({ error: extra > 0 ? `You owe them ${rs(extra)}, so it can't be more than that.` : "Nothing is owed back to this client." });
  const date = isDayString(req.body.date) ? req.body.date : todayIST();
  if (date > todayIST()) return res.status(400).json({ error: "The date can't be in the future." });
  const id = uuid();
  await pool.query("INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,'payment','received',$7)", [id, main, -amount, date, cleanText(req.body.mode, 60), "Returned to the client", new Date().toISOString()]);
  await setPayAccount("payments", id, req.body.accountId);
  logActivity(req, `Returned to ${lead.name}: ${rs(amount)}`, main);
  res.status(201).json({ ok: true });
});

// A cost the client pays back: one 'client_reimbursement' due on the event's (combo's main) payments, linked to the
// expense so it follows it. Called when an expense is billed to the client, or a claim is approved that way.
async function billExpenseToClient(expenseId) {
  const e = (await pool.query("SELECT e.*, t.name AS member FROM expenses e LEFT JOIN team t ON t.id = e.team_id WHERE e.id = $1", [expenseId])).rows[0];
  if (!e || !e.lead_id) return null;
  const have = (await pool.query("SELECT id FROM payments WHERE expense_id = $1", [expenseId])).rows[0];
  if (have) return have.id;
  const what = e.category === "reimbursement" ? `${e.notes || "Expense"} (paid by ${e.member || "a team member"})` : e.head;
  const id = uuid();
  await pool.query(`INSERT INTO payments (id, lead_id, amount, payment_date, payment_mode, notes, type, status, created_at, expense_id)
    VALUES ($1,$2,$3,$4,NULL,$5,'client_reimbursement','due',$6,$7)`, [id, await comboMainId(e.lead_id), Number(e.amount), todayIST(), what, new Date().toISOString(), expenseId]);
  await refunds.syncBills(pool, { col: "expense_id", id: expenseId });
  return id;
}
// Stop billing it: a reimbursement still due goes; one the client already paid stays (unlinked) as a record.
async function unbillExpense(expenseId) {
  await pool.query("DELETE FROM payments WHERE expense_id = $1 AND status = 'due'", [expenseId]);
  await pool.query("UPDATE payments SET expense_id = NULL WHERE expense_id = $1", [expenseId]);
}

// ---------- Expense types, and what the quote set aside vs what was spent ----------
const EXP_TYPES = ["travel", "local", "stay", "food", "equipment", "other"];
function guessExpType(text) {
  const t = String(text || "").toLowerCase();
  if (/\b(cab|taxi|uber|ola|rapido|auto|toto|local|pickup|drop|parking)\b/.test(t)) return "local";
  if (/\b(flight|air|train|rail|irctc|bus|volvo|ticket|travel|toll|fuel|petrol|diesel|car rental|innova|tempo)\b/.test(t)) return "travel";
  if (/\b(hotel|stay|room|lodge|airbnb|oyo|guest ?house|homestay|accommodation)\b/.test(t)) return "stay";
  if (/\b(food|lunch|dinner|breakfast|meal|snack|tea|coffee|water|restaurant|swiggy|zomato)\b/.test(t)) return "food";
  if (/\b(sound|light|lights|mic|cable|speaker|instrument|string|equipment|rental|dhol|tabla|harmonium)\b/.test(t)) return "equipment";
  return "other";
}
// Which expense types each "Includes" tick of the final rate covers.
const INCLUSION_TYPES = { travel: ["travel"], local_transfers: ["local"], hotel: ["stay"], food: ["food"] };
app.get("/api/accounts/reconcile", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const leads = (await pool.query(`SELECT id, name, date, city, venue, final_amount, quote_amount, rate_inclusions, travel_budget, combo_group_id, is_combo_primary, stage
    FROM leads WHERE stage IN ('Confirmed', 'Completed') ORDER BY date ASC`)).rows;
  const groups = new Map();
  for (const l of leads) { const k = l.combo_group_id || l.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(l); }
  const exps = (await pool.query(`SELECT id, lead_id, head, notes, (amount - ${refunds.refundedSql("e")}) AS amount, paid, paid_amount, exp_type, payment_date, created_at FROM expenses e
    WHERE approved = 1 AND category = 'expense' AND lead_id IS NOT NULL`)).rows;
  const out = [];
  for (const [, ls] of groups) {
    const main = ls.find((l) => l.is_combo_primary) || ls[0];
    let inc = [];
    for (const l of ls) { try { inc = inc.concat(JSON.parse(l.rate_inclusions || "[]") || []); } catch { /* none */ } }
    inc = [...new Set(inc)].filter((x) => INCLUSION_TYPES[x]);
    if (!inc.length) continue;
    const types = new Set(inc.flatMap((x) => INCLUSION_TYPES[x]));
    const ids = new Set(ls.map((l) => l.id));
    const items = exps.filter((e) => ids.has(e.lead_id)).map((e) => ({ id: e.id, leadId: e.lead_id, head: e.head, notes: e.notes || "", amount: Number(e.amount), paid: !!Number(e.paid),
      type: e.exp_type || guessExpType(`${e.head} ${e.notes || ""}`), date: e.payment_date || String(e.created_at).slice(0, 10) }));
    const covered = items.filter((i) => types.has(i.type)), others = items.filter((i) => !types.has(i.type));
    out.push({ leadId: main.id, name: main.name, city: main.city || "", venue: main.venue || "", date: ls[0].date, lastDate: ls[ls.length - 1].date, stage: main.stage,
      inclusions: inc, final: Number(main.final_amount || main.quote_amount || 0), budget: main.travel_budget == null ? null : Number(main.travel_budget),
      covered, others, spent: covered.reduce((t, i) => t + i.amount, 0), otherSpent: others.reduce((t, i) => t + i.amount, 0), dateIds: ls.map((l) => l.id) });
  }
  res.json(out);
});
app.put("/api/leads/:id/travel-budget", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const id = await comboMainId(req.params.id);
  const v = req.body.amount === "" || req.body.amount == null ? null : Math.round(Number(req.body.amount));
  if (v !== null && !(v >= 0)) return res.status(400).json({ error: "Enter the amount (0 or more)." });
  await pool.query("UPDATE leads SET travel_budget = $1 WHERE id = $2", [v, id]);
  logActivity(req, `Set aside in quote for travel/stay: ${v == null ? "cleared" : "₹" + v.toLocaleString("en-IN")}`, id);
  res.json({ ok: true, leadId: id, budget: v });
});

// ---------- Our bank accounts, cards and cash: one ledger each ----------
const MONEY_ACCOUNT_TYPES = ["bank", "card", "cash"];
async function validPayAccount(id) {
  if (!id) return null;
  const a = (await pool.query("SELECT id FROM money_accounts WHERE id = $1", [String(id)])).rows[0];
  return a ? a.id : null;
}
async function setPayAccount(table, rowId, accountId) {
  if (accountId === undefined || !["expenses", "payments", "team_payouts"].includes(table)) return;
  await pool.query(`UPDATE ${table} SET account_id = $1 WHERE id = $2`, [await validPayAccount(accountId), rowId]);
}
const moneyAccountIn = (b, old = {}) => {
  const type = MONEY_ACCOUNT_TYPES.includes(b.type) ? b.type : old.type;
  const day = b.billDay === undefined ? old.bill_day : (b.billDay === "" || b.billDay === null ? null : Math.round(Number(b.billDay)));
  return {
    name: b.name !== undefined ? cleanText(b.name, 60) : old.name, type,
    last4: b.last4 !== undefined ? (String(b.last4 || "").replace(/\D/g, "").slice(-4) || null) : old.last4 || null,
    billDay: type === "card" && Number.isInteger(day) && day >= 1 && day <= 31 ? day : null,
    opening: b.openingBalance !== undefined ? Math.round(Number(b.openingBalance) || 0) : Number(old.opening_balance || 0),
    openingDate: b.openingDate !== undefined ? (isDayString(b.openingDate) ? b.openingDate : null) : old.opening_date || null,
    active: b.active !== undefined ? !!b.active : old.active !== false,
  };
};
app.get("/api/money-accounts", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  res.json((await pool.query("SELECT * FROM money_accounts ORDER BY active DESC, CASE type WHEN 'bank' THEN 0 WHEN 'card' THEN 1 ELSE 2 END, name")).rows);
});
app.post("/api/money-accounts", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const a = moneyAccountIn(req.body || {});
  if (!a.name) return res.status(400).json({ error: "Give it a name, e.g. HDFC Current or ICICI Amazon card." });
  if (!a.type) return res.status(400).json({ error: "Choose bank, card or cash." });
  const id = uuid();
  await pool.query("INSERT INTO money_accounts (id, name, type, last4, bill_day, opening_balance, opening_date, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8)",
    [id, a.name, a.type, a.last4, a.billDay, a.opening, a.openingDate, new Date().toISOString()]);
  logActivity(req, `Added ${a.type} account: ${a.name}`, null);
  res.status(201).json((await pool.query("SELECT * FROM money_accounts WHERE id = $1", [id])).rows[0]);
});
app.patch("/api/money-accounts/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const old = (await pool.query("SELECT * FROM money_accounts WHERE id = $1", [req.params.id])).rows[0];
  if (!old) return res.status(404).json({ error: "Account not found" });
  const a = moneyAccountIn(req.body || {}, old);
  if (!a.name) return res.status(400).json({ error: "Give it a name." });
  await pool.query("UPDATE money_accounts SET name = $1, type = $2, last4 = $3, bill_day = $4, opening_balance = $5, opening_date = $6, active = $7 WHERE id = $8",
    [a.name, a.type, a.last4, a.billDay, a.opening, a.openingDate, a.active, old.id]);
  res.json((await pool.query("SELECT * FROM money_accounts WHERE id = $1", [old.id])).rows[0]);
});
app.delete("/api/money-accounts/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const used = (await pool.query(`SELECT (SELECT COUNT(*) FROM expenses WHERE account_id = $1) + (SELECT COUNT(*) FROM payments WHERE account_id = $1)
    + (SELECT COUNT(*) FROM team_payouts WHERE account_id = $1) + (SELECT COUNT(*) FROM expense_refunds WHERE account_id = $1) + (SELECT COUNT(*) FROM card_settlements WHERE account_id = $1 OR from_account_id = $1) AS n`, [req.params.id])).rows[0];
  if (Number(used.n) > 0) return res.status(400).json({ error: "This account already has entries — hide it instead, so its ledger stays." });
  await pool.query("DELETE FROM money_accounts WHERE id = $1", [req.params.id]);
  res.status(204).end();
});
// Everything that went through one account, oldest first: + money in, − money out.
app.get("/api/money-accounts/:id/ledger", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const acc = (await pool.query("SELECT * FROM money_accounts WHERE id = $1", [req.params.id])).rows[0];
  if (!acc) return res.status(404).json({ error: "Account not found" });
  const ev = (r) => (r.lead_name ? `${r.lead_name}${r.lead_date ? " · " + new Date(r.lead_date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : ""}` : "");
  const rows = [];
  (await pool.query(`SELECT e.id, e.head, e.notes, e.amount, e.paid, e.paid_amount, e.payment_mode, COALESCE(e.payment_date, LEFT(e.created_at, 10)) AS date, e.lead_id, l.name AS lead_name, l.date AS lead_date
    FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id WHERE e.account_id = $1 AND e.payout_id IS NULL AND (e.paid = 1 OR e.paid_amount > 0)`, [acc.id])).rows
    .forEach((r) => rows.push({ id: r.id, type: "expense", date: r.date, what: r.head, note: r.notes || "", mode: r.payment_mode || "", event: ev(r), leadId: r.lead_id, amount: -(Number(r.paid) ? Number(r.amount) : Number(r.paid_amount)) }));
  (await pool.query(`SELECT p.id, p.amount, p.paid_on, p.mode, p.reference, p.note, t.name FROM team_payouts p JOIN team t ON t.id = p.team_id WHERE p.account_id = $1`, [acc.id])).rows
    .forEach((r) => rows.push({ id: r.id, type: "payout", date: r.paid_on, what: `Paid to ${r.name}`, note: [r.reference, r.note].filter(Boolean).join(" · "), mode: r.mode || "", event: "", amount: -Number(r.amount) }));
  (await pool.query(`SELECT p.id, p.amount, p.payment_date, p.payment_mode, p.notes, p.type, p.lead_id, l.name AS lead_name, l.date AS lead_date FROM payments p LEFT JOIN leads l ON l.id = p.lead_id
    WHERE p.account_id = $1 AND p.status = 'received'`, [acc.id])).rows
    .forEach((r) => rows.push({ id: r.id, type: "receipt", date: r.payment_date, what: Number(r.amount) < 0 ? "Returned to the client" : r.type === "client_reimbursement" ? "Reimbursement received" : "Payment received", note: r.notes || "", mode: r.payment_mode || "", event: ev(r), leadId: r.lead_id, amount: Number(r.amount) }));
  (await pool.query(`SELECT r.id, r.amount, r.refund_date, r.payment_mode, r.note, COALESCE(e.head, s.description) AS head, e.lead_id, l.name AS lead_name, l.date AS lead_date
    FROM expense_refunds r LEFT JOIN expenses e ON e.id = r.expense_id LEFT JOIN shared_travel_costs s ON s.id = r.shared_cost_id LEFT JOIN leads l ON l.id = e.lead_id WHERE r.account_id = $1 AND r.status = 'received'`, [acc.id])).rows
    .forEach((r) => rows.push({ id: r.id, type: "refund", date: r.refund_date, what: `Refund · ${r.head}`, note: r.note || "", mode: r.payment_mode || "", event: ev(r), leadId: r.lead_id, amount: Number(r.amount) }));
  (await pool.query(`SELECT s.*, a.name AS card_name, f.name AS from_name FROM card_settlements s JOIN money_accounts a ON a.id = s.account_id LEFT JOIN money_accounts f ON f.id = s.from_account_id
    WHERE s.account_id = $1 OR s.from_account_id = $1`, [acc.id])).rows.forEach((r) => {
    if (r.account_id === acc.id) rows.push({ id: r.id, type: "settle", date: r.paid_on, what: `Bill paid${r.from_name ? " from " + r.from_name : ""}`, note: r.note || "", mode: "", event: "", amount: Number(r.amount) });
    else rows.push({ id: r.id, type: "settle", date: r.paid_on, what: `${r.card_name} card bill`, note: r.note || "", mode: "", event: "", amount: -Number(r.amount) });
  });
  rows.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || String(a.id).localeCompare(String(b.id)));
  res.json({ account: acc, rows });
});
// Pay a card's bill (usually from a bank account): the card's due goes down, the bank's balance too.
app.post("/api/money-accounts/:id/settle", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const card = (await pool.query("SELECT * FROM money_accounts WHERE id = $1 AND type = 'card'", [req.params.id])).rows[0];
  if (!card) return res.status(404).json({ error: "Card not found" });
  const amount = Math.round(Number(req.body.amount)), paidOn = String(req.body.paidOn || todayIST());
  if (!(amount > 0)) return res.status(400).json({ error: "Enter the amount paid." });
  if (!isDayString(paidOn) || paidOn > todayIST()) return res.status(400).json({ error: "Pick the date it was paid (today or earlier)." });
  const from = await validPayAccount(req.body.fromAccountId);
  if (from === card.id) return res.status(400).json({ error: "Pay the bill from a bank account or cash." });
  const id = uuid();
  await pool.query("INSERT INTO card_settlements (id, account_id, from_account_id, amount, paid_on, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [id, card.id, from, amount, paidOn, cleanText(req.body.note, 200), await actorName(req.user), new Date().toISOString()]);
  logActivity(req, `Card bill paid: ${card.name} ₹${amount.toLocaleString("en-IN")}`, null);
  res.status(201).json({ id });
});
app.delete("/api/card-settlements/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM card_settlements WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

app.post("/api/expenses", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { leadId, teamId, head, amount, paid, notes, paymentDate, paymentMode, paidByTeamId, billToClient } = req.body;
  if (!head || amount === undefined) return res.status(400).json({ error: "head and amount are required" });
  if (!(Number(amount) > 0)) return res.status(400).json({ error: "Enter the amount." });
  // One fee per artist per event: a double click on Save must not make us owe it twice.
  if (teamId && leadId && /^Artist fee/i.test(String(head))
    && (await pool.query("SELECT 1 FROM expenses WHERE lead_id = $1 AND team_id = $2 AND category = 'artist_fee'", [leadId, teamId])).rows.length) {
    return res.status(409).json({ error: "This artist already has a fee for this event. Refresh to see it." });
  }
  // Paid out of a team member's pocket: they're owed it, through Team Manager.
  if (paidByTeamId) {
    const m = (await pool.query("SELECT name FROM team WHERE id = $1", [paidByTeamId])).rows[0];
    if (!m) return res.status(400).json({ error: "Choose who paid it." });
    const rid = uuid();
    await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
      VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 1, $8)`, [rid, leadId || null, paidByTeamId, `Reimbursement — ${m.name}`, Number(amount), String(head).trim(), new Date().toISOString(), await actorName(req.user)]);
    if (billToClient && leadId) await billExpenseToClient(rid);
    logActivity(req, `Expense paid by ${m.name}: ${head} ₹${Number(amount).toLocaleString("en-IN")}${billToClient ? " — billed to the client" : ""}`, leadId || null);
    return res.status(201).json((await pool.query("SELECT * FROM expenses WHERE id = $1", [rid])).rows[0]);
  }
  const id = uuid();
  const category = teamId && /^Artist fee/i.test(head) ? "artist_fee" : "expense";
  await pool.query(`
    INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, payment_date, payment_mode, category, paid_amount)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
  `, [
    id, leadId || null, teamId || null, head, Number(amount), paid ? 1 : 0, notes || null, new Date().toISOString(),
    paid ? (paymentDate || todayIST()) : (paymentDate || null),
    paymentMode || null, category, paid ? Number(amount) : 0,
  ]);
  await setPayAccount("expenses", id, req.body.accountId);
  if (category === "expense") await pool.query("UPDATE expenses SET exp_type = $1 WHERE id = $2", [EXP_TYPES.includes(req.body.expType) ? req.body.expType : guessExpType(`${head} ${notes || ""}`), id]);
  if (billToClient && leadId && category === "expense") await billExpenseToClient(id);
  res.status(201).json((await pool.query("SELECT * FROM expenses WHERE id = $1", [id])).rows[0]);
});

app.patch("/api/expenses/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query("SELECT * FROM expenses WHERE id = $1", [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Expense not found" });
  const { head, amount, paid, notes, paymentDate, paymentMode, billToClient } = req.body;
  const back = await refunds.enteredOn(pool, exp.id);
  if (back && amount !== undefined && Number(amount) < back) return res.status(400).json({ error: `A refund of ₹${back.toLocaleString("en-IN")} is entered on this, so the amount can't be less than that. Keep it at what was paid; the refund is taken off by itself.` });
  if (back && paid !== undefined && !paid) return res.status(400).json({ error: "A refund is entered on this, so it can't be marked not paid. Remove the refund first." });
  const partPaid = !exp.paid && Number(exp.paid_amount || 0) > 0;
  if (partPaid && paid !== undefined && !paid) return res.status(400).json({ error: "Part of this was paid through Team Manager. Undo that payment there instead." });
  // A paid amount can be corrected (the record only — no money moves); a Team Manager payment's
  // total follows its items. Unpaying one, though, means undoing that payout as a whole.
  const correctingPaid = exp.paid && amount !== undefined && Number(amount) !== Number(exp.amount);
  if (correctingPaid && exp.payout_id) {
    const last = (await pool.query("SELECT amount FROM team_payout_items WHERE payout_id = $1 AND expense_id = $2", [exp.payout_id, exp.id])).rows[0];
    if (last && Number(last.amount) + Number(amount) - Number(exp.amount) < 0) return res.status(400).json({ error: "Earlier part payments come to more than that. Undo those payments instead." });
  }
  if (exp.withheld_by && paid) return res.status(400).json({ error: "This reimbursement is withheld for a check-in. Waive the penalty in the Travel plan first." });
  if (correctingPaid && !(Number(amount) > 0)) return res.status(400).json({ error: "Enter the amount that was actually paid." });
  if (exp.payout_id && paid !== undefined && !paid) {
    return res.status(400).json({ error: "This was paid through Team Manager. Undo that payment there instead." });
  }
  const nowPaid = paid !== undefined ? (paid ? 1 : 0) : exp.paid;
  // Stamp today's date automatically the moment something is marked paid, if no date was given.
  const resolvedPaymentDate = paymentDate !== undefined
    ? paymentDate
    : (nowPaid && !exp.payment_date ? todayIST() : exp.payment_date);
  const newAmount = amount !== undefined ? Number(amount) : Number(exp.amount);
  // paid_amount follows: marked paid = all of it; unpaid = none; a corrected amount on a paid item = the new amount.
  const newPaidAmount = nowPaid ? newAmount : (paid !== undefined && !paid ? 0 : Math.min(Number(exp.paid_amount || 0), newAmount));
  await pool.query(`UPDATE expenses SET head = $1, amount = $2, paid = $3, notes = $4, payment_date = $5, payment_mode = $6, paid_amount = $8 WHERE id = $7`, [
    head !== undefined ? head : exp.head,
    newAmount,
    nowPaid || (newPaidAmount >= newAmount && newAmount > 0 ? 1 : 0),
    notes !== undefined ? notes : exp.notes,
    resolvedPaymentDate,
    paymentMode !== undefined ? paymentMode : exp.payment_mode,
    exp.id,
    newPaidAmount,
  ]);
  if (req.body.accountId !== undefined) await setPayAccount("expenses", exp.id, req.body.accountId);
  if (req.body.expType !== undefined) await pool.query("UPDATE expenses SET exp_type = $1 WHERE id = $2", [EXP_TYPES.includes(req.body.expType) ? req.body.expType : null, exp.id]);
  // Move a general cost onto an event (or back to general). Team items stay where they are.
  if (req.body.leadId !== undefined && !exp.team_id) {
    const to = req.body.leadId ? (await pool.query("SELECT id FROM leads WHERE id = $1", [String(req.body.leadId)])).rows[0] : null;
    if (req.body.leadId && !to) return res.status(400).json({ error: "That event no longer exists." });
    await pool.query("UPDATE expenses SET lead_id = $1 WHERE id = $2", [to ? to.id : null, exp.id]);
  }
  // A billed cost keeps the client's reimbursement in step (while it's still due).
  if (amount !== undefined) await refunds.syncBills(pool, { col: "expense_id", id: exp.id });
  if (billToClient === true) await billExpenseToClient(exp.id);
  if (billToClient === false) await unbillExpense(exp.id);
  if (correctingPaid) {
    if (exp.payout_id) {
      // Only the last payment's share changes; earlier part payments stay as they were paid.
      const diff = newAmount - Number(exp.amount);
      await pool.query("UPDATE team_payout_items SET amount = amount + $1 WHERE payout_id = $2 AND expense_id = $3", [diff, exp.payout_id, exp.id]);
      const pay = (await pool.query("SELECT extra, extra_total FROM team_payouts WHERE id = $1", [exp.payout_id])).rows[0];
      // A payment that included extra: the money sent doesn't change, the advance does (as far as it goes).
      const fromExtra = pay && Number(pay.extra_total) > 0 ? Math.min(diff, Number(pay.extra)) : 0;
      await pool.query("UPDATE team_payouts SET amount = amount + $1, extra = extra - $2 WHERE id = $3", [diff - fromExtra, fromExtra, exp.payout_id]);
      await applyAdvances(exp.team_id);
    }
    logActivity(req, `Corrected a paid amount: ${exp.head} ₹${Number(exp.amount).toLocaleString("en-IN")} → ₹${Number(amount).toLocaleString("en-IN")}`, exp.lead_id);
  }
  // Tell the artist when their own fee is marked paid.
  if (!exp.paid && nowPaid && exp.team_id && exp.lead_id && /^Artist fee/i.test(exp.head || "")) {
    try {
      const l = (await pool.query("SELECT date FROM leads WHERE id = $1", [exp.lead_id])).rows[0];
      if (l) await addTeamNotification(exp.team_id, `Your fee for ${await artistEventPhrase(exp.lead_id)} on ${l.date} has been paid.`);
    } catch (e) { console.error("Fee-paid notification failed (not fatal):", e.message); }
  }
  res.json((await pool.query("SELECT * FROM expenses WHERE id = $1", [exp.id])).rows[0]);
});

app.delete("/api/expenses/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query("SELECT payout_id, paid_amount, paid, head, team_id, amount, lead_id FROM expenses WHERE id = $1", [req.params.id])).rows[0];
  // A bonus is one entry with its own payment: removing it removes both (only when that payment covers nothing else).
  if (exp && /^Bonus/.test(exp.head || "") && exp.payout_id) {
    const others = (await pool.query("SELECT 1 FROM team_payout_items WHERE payout_id = $1 AND expense_id <> $2 LIMIT 1", [exp.payout_id, req.params.id])).rows.length;
    if (!others) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DELETE FROM team_payout_items WHERE payout_id = $1", [exp.payout_id]);
        await client.query("DELETE FROM expenses WHERE id = $1", [req.params.id]);
        await client.query("DELETE FROM team_payouts WHERE id = $1", [exp.payout_id]);
        await client.query("COMMIT");
      } catch (err) { await client.query("ROLLBACK").catch(() => {}); return res.status(500).json({ error: "Couldn't remove the bonus. Nothing was changed." }); }
      finally { client.release(); }
      logActivity(req, `Removed a bonus: ${exp.head} — ₹${Number(exp.amount).toLocaleString("en-IN")}`, exp.lead_id);
      return res.status(204).end();
    }
  }
  if (exp && (exp.payout_id || (!exp.paid && Number(exp.paid_amount) > 0))) return res.status(400).json({ error: "This was paid through Team Manager. Undo that payment there before removing it." });
  if (await refunds.enteredOn(pool, req.params.id)) return res.status(400).json({ error: "A refund is entered on this. Remove the refund first, then delete it." });
  if ((await pool.query("SELECT 1 FROM payments WHERE expense_id = $1 AND payment_mode = 'Adjusted against fee'", [req.params.id])).rows.length) {
    return res.status(400).json({ error: "This was adjusted against the client's fee — remove it in Payments & receipts instead." });
  }
  await unbillExpense(req.params.id);
  await pool.query("DELETE FROM expenses WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// ---------- Reimbursements — a manager can log an artist's out-of-pocket expense ----------
// without needing Accounts access. It's stored as a normal expense (so it's ready
// to flow into profit/expense totals once live) but with approved=0, so it stays
// invisible everywhere financial (Accounts totals, pending expenses, profit) until
// an admin reviews it and approves — at which point they also set the payment
// details, same as any other expense.
app.post("/api/reimbursements", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const { leadId, teamId, artistName, amount, notes } = req.body;
  if (amount === undefined || amount === null || amount === "" || isNaN(Number(amount)) || Number(amount) < 0) {
    return res.status(400).json({ error: "Enter a valid amount" });
  }
  let resolvedName = artistName;
  if (teamId) {
    const member = (await pool.query("SELECT name FROM team WHERE id = $1", [teamId])).rows[0];
    if (!member) return res.status(400).json({ error: "Artist not found" });
    resolvedName = member.name;
  }
  if (!resolvedName) return res.status(400).json({ error: "Choose an artist or enter a name" });
  const id = uuid();
  const requestedBy = await actorName(req.user);
  await pool.query(`
    INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
    VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 0, $8)
  `, [id, leadId || null, teamId || null, `Reimbursement — ${resolvedName}`, Number(amount), notes || null, new Date().toISOString(), requestedBy]);
  const row = (await pool.query("SELECT * FROM expenses WHERE id = $1", [id])).rows[0];
  res.status(201).json(row);
  const lead = leadId ? (await pool.query("SELECT name, date FROM leads WHERE id = $1", [leadId])).rows[0] : null;
  logActivity(req, `Reimbursement requested for ${resolvedName}${lead ? ` (${lead.name})` : ""} — ₹${Number(amount).toLocaleString("en-IN")}, pending admin approval`, leadId || null);
  const nowIso = new Date().toISOString(), where = lead ? [lead.name, lead.date].filter(Boolean).join(", ") : "not tied to an event";
  pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `🧾 Reimbursement claim: ${escHtml(resolvedName)} — ₹${Number(amount).toLocaleString("en-IN")}${notes ? ` for ${escHtml(notes)}` : ""} (${escHtml(where)}), logged by ${escHtml(requestedBy)}. Approve or deny it in Team Manager → Claims.`, nowIso]).catch(() => {});
  sendPushToAll("🧾 Reimbursement to check", `${resolvedName} — ₹${Number(amount).toLocaleString("en-IN")}${notes ? ` for ${notes}` : ""}`, "/login", { adminOnly: true }).catch(() => {});
});

// Receipts: the requester (or admin) attaches photos/PDFs; only admin or the requester can open them.
const RECEIPT_MIMES = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;
async function reimbOwnedBy(req, expId) {
  const exp = (await pool.query("SELECT id, requested_by FROM expenses WHERE id = $1 AND category = 'reimbursement'", [expId])).rows[0];
  if (!exp) return null;
  if (req.user.access_level === "admin" || req.user.accessLevel === "admin") return exp;
  return exp.requested_by === (await actorName(req.user)) ? exp : false;
}
async function attachReceiptInfo(rows) {
  if (!rows.length) return rows;
  const r = (await pool.query("SELECT id, expense_id, original_name, mime_type FROM reimbursement_receipts WHERE expense_id = ANY($1::text[]) ORDER BY uploaded_at ASC", [rows.map((x) => x.id)])).rows;
  const by = {};
  r.forEach((x) => (by[x.expense_id] = by[x.expense_id] || []).push({ id: x.id, name: x.original_name, mime: x.mime_type }));
  return rows.map((x) => ({ ...x, receipts: by[x.id] || [] }));
}
app.post("/api/reimbursements/:id/receipt", requireAuth, upload.single("file"), async (req, res) => {
  const exp = await reimbOwnedBy(req, req.params.id);
  if (exp === null) return res.status(404).json({ error: "Reimbursement not found" });
  if (exp === false) return res.status(403).json({ error: "Not your request" });
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  if (!RECEIPT_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please upload a photo (JPG/PNG) or a PDF." });
  const n = (await pool.query("SELECT COUNT(*)::int AS c FROM reimbursement_receipts WHERE expense_id = $1", [req.params.id])).rows[0].c;
  if (n >= 5) return res.status(400).json({ error: "Up to 5 receipts per request" });
  const id = uuid();
  await pool.query("INSERT INTO reimbursement_receipts (id, expense_id, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, req.params.id, (req.file.originalname || "receipt").slice(0, 200), req.file.mimetype, req.file.buffer, new Date().toISOString()]);
  res.status(201).json({ id, name: req.file.originalname });
});
app.get("/api/reimbursement-receipts/:rid/file", requireAuth, async (req, res) => {
  const d = (await pool.query("SELECT expense_id, original_name, mime_type, file_data FROM reimbursement_receipts WHERE id = $1", [req.params.rid])).rows[0];
  if (!d) return res.status(404).send("File not found");
  if (!(await reimbOwnedBy(req, d.expense_id))) return res.status(403).send("Not allowed");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(d.file_data);
});

// A manager can see the status of reimbursements they personally submitted,
// without needing the "accounts" section that would expose everyone else's numbers.
app.get("/api/my/reimbursements", requireAuth, async (req, res) => {
  const requestedBy = await actorName(req.user);
  const { rows } = await pool.query(
    "SELECT * FROM expenses WHERE category = 'reimbursement' AND requested_by = $1 ORDER BY created_at DESC",
    [requestedBy]
  );
  res.json(await attachReceiptInfo(rows));
});

// Admin-only: all reimbursements awaiting approval, across every artist/event.
app.get("/api/reimbursements/pending", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT * FROM expenses WHERE category = 'reimbursement' AND approved = 0 AND denied_at IS NULL ORDER BY created_at ASC"
  );
  res.json(await attachReceiptInfo(rows));
});

// Admin approves a reimbursement, setting payment details in the same step (or
// leaving it unpaid, to be settled later like any other expense).
app.post("/api/reimbursements/:id/approve", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query("SELECT * FROM expenses WHERE id = $1 AND category = 'reimbursement'", [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Reimbursement not found" });
  const { paid, paymentDate, paymentMode, amount, billToClient } = req.body;
  const nowPaid = paid ? 1 : 0;
  const amt = amount !== undefined && amount !== null && amount !== "" ? Number(amount) : Number(exp.amount);
  await pool.query(`
    UPDATE expenses SET approved = 1, amount = $1, paid = $2, payment_date = $3, payment_mode = $4, paid_amount = $6, denied_at = NULL, denied_by = NULL, deny_reason = NULL WHERE id = $5
  `, [
    amt,
    nowPaid,
    nowPaid ? (paymentDate || todayIST()) : (paymentDate || null),
    paymentMode || null,
    exp.id,
    nowPaid ? amt : 0,
  ]);
  if (billToClient && exp.lead_id) await billExpenseToClient(exp.id);
  const updated = (await pool.query("SELECT * FROM expenses WHERE id = $1", [exp.id])).rows[0];
  res.json(updated);
  logActivity(req, `Approved reimbursement: ${exp.head} — ₹${Number(updated.amount).toLocaleString("en-IN")}${nowPaid ? " (paid)" : ""}${billToClient ? " — billed to the client" : ""}`, exp.lead_id);
});

// Admin: every claim — waiting, approved and denied — so any of them can be looked at again and changed.
// (Bonuses and "amount owed" rows are the admin's own entries, not claims, so they stay out.)
const CLAIM_ONLY = "category = 'reimbursement' AND head NOT LIKE 'Amount owed%' AND head NOT LIKE 'Bonus%'";
app.get("/api/reimbursements/all", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`SELECT e.*, (SELECT p.status FROM payments p WHERE p.expense_id = e.id LIMIT 1) AS billed_status
    FROM expenses e WHERE ${CLAIM_ONLY} ORDER BY e.created_at DESC`);
  res.json(await attachReceiptInfo(rows));
});
const claimLocked = (e) => Number(e.paid) === 1 || Number(e.paid_amount || 0) > 0 || !!e.payout_id;
// Deny: the claim stays on record as denied (it can be approved later); it's never owed or paid.
app.post("/api/reimbursements/:id/deny", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query(`SELECT * FROM expenses WHERE id = $1 AND ${CLAIM_ONLY}`, [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Claim not found" });
  if (claimLocked(exp)) return res.status(400).json({ error: "This claim has already been paid (fully or in part). Undo the payment in Team Manager → Payments made first." });
  const reason = String((req.body || {}).reason || "").trim().slice(0, 300) || null;
  await unbillExpense(exp.id);
  await pool.query("UPDATE expenses SET approved = 0, denied_at = $2, denied_by = $3, deny_reason = $4 WHERE id = $1", [exp.id, new Date().toISOString(), await actorName(req.user), reason]);
  res.json((await pool.query("SELECT * FROM expenses WHERE id = $1", [exp.id])).rows[0]);
  logActivity(req, `Denied reimbursement: ${exp.head} — ₹${Number(exp.amount).toLocaleString("en-IN")}${reason ? ` (${reason})` : ""}`, exp.lead_id);
});
// Edit a claim: what it was for, and the amount (while nothing of it has been paid).
app.patch("/api/reimbursements/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query(`SELECT * FROM expenses WHERE id = $1 AND ${CLAIM_ONLY}`, [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Claim not found" });
  const b = req.body || {};
  const notes = b.notes !== undefined ? (String(b.notes).trim().slice(0, 500) || null) : exp.notes;
  let amount = Number(exp.amount);
  if (b.amount !== undefined && Math.round(Number(b.amount)) !== amount) {
    if (claimLocked(exp)) return res.status(400).json({ error: "The amount can't change after it's been paid. Undo the payment in Team Manager → Payments made first." });
    amount = Math.round(Number(b.amount));
    if (!(amount > 0)) return res.status(400).json({ error: "Enter a valid amount" });
  }
  const reason = b.denyReason !== undefined ? (String(b.denyReason).trim().slice(0, 300) || null) : exp.deny_reason;
  await pool.query("UPDATE expenses SET notes = $2, amount = $3, deny_reason = $4 WHERE id = $1", [exp.id, notes, amount, reason]);
  // Still billed to the client and not yet paid by them: the bill follows the new amount and wording.
  await pool.query("UPDATE payments SET amount = $2 WHERE expense_id = $1 AND status = 'due'", [exp.id, amount]);
  res.json((await pool.query("SELECT * FROM expenses WHERE id = $1", [exp.id])).rows[0]);
  logActivity(req, `Edited claim: ${exp.head} — ₹${amount.toLocaleString("en-IN")}${notes ? ` (${notes})` : ""}`, exp.lead_id);
});
// Approved claim back to waiting (before anything is paid).
app.post("/api/reimbursements/:id/unapprove", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query(`SELECT * FROM expenses WHERE id = $1 AND ${CLAIM_ONLY}`, [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Claim not found" });
  if (claimLocked(exp)) return res.status(400).json({ error: "This claim has already been paid (fully or in part). Undo the payment in Team Manager → Payments made first." });
  await unbillExpense(exp.id);
  await pool.query("UPDATE expenses SET approved = 0, denied_at = NULL, denied_by = NULL, deny_reason = NULL WHERE id = $1", [exp.id]);
  res.json({ ok: true });
  logActivity(req, `Claim moved back to waiting: ${exp.head}`, exp.lead_id);
});

// Admin rejects a reimbursement request outright — just removes it.
app.delete("/api/reimbursements/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const exp = (await pool.query("SELECT * FROM expenses WHERE id = $1 AND category = 'reimbursement'", [req.params.id])).rows[0];
  if (!exp) return res.status(404).json({ error: "Reimbursement not found" });
  await unbillExpense(exp.id);
  await pool.query("DELETE FROM expenses WHERE id = $1", [exp.id]);
  res.status(204).end();
  logActivity(req, `Rejected reimbursement request: ${exp.head} — ₹${Number(exp.amount).toLocaleString("en-IN")}`, exp.lead_id);
});

// ---------- Team Manager: everything owed to each artist, paid in one go ----------
// A fee is one 'artist_fee' expense per artist per event; an approved 'reimbursement' with their
// team_id is money owed to them too. A payout records how it was paid and stamps every row it
// covered with its payout_id. Founders (team members linked to an admin login) take no fee.
const TEAM_PAY_MODES = ["UPI", "Cash", "Bank transfer"];

// ---------- Social media team: salary plans, monthly salary, what they may see ----------
// A plan says how someone is paid from a month on: "fixed" (a monthly salary) or "fixed_event" (monthly salary plus
// an amount for each event they come to, kept as that event's fee). Each month's salary is one 'salary' expense,
// owed once the month is over and paid in Team Manager like anything else. Changing a plan updates unpaid months only.
const salaryPlansAll = async (teamId) => (await pool.query("SELECT * FROM salary_plans WHERE ($1::text IS NULL OR team_id = $1) ORDER BY effective_from DESC, created_at DESC", [teamId || null])).rows;
// A per-event salary amount for one event: the outstation amount when the event isn't in their base city.
const salPerEventFor = (plan, member, city) => {
  if (!plan) return null;
  const local = member && member.base_city && city && member.base_city.trim().toLowerCase() === String(city).trim().toLowerCase();
  return !local && plan.per_event_out ? plan.per_event_out : plan.per_event;
};
const salaryPlanOn = (plans, teamId, day) => plans.find((p) => p.team_id === teamId && p.effective_from <= String(day || "9999-12-31")) || null;
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const nextMonth = (ym) => { let [y, m] = ym.split("-").map(Number); m++; if (m > 12) { m = 1; y++; } return `${y}-${String(m).padStart(2, "0")}`; };
const prevMonth = (ym) => { let [y, m] = ym.split("-").map(Number); m--; if (m < 1) { m = 12; y--; } return `${y}-${String(m).padStart(2, "0")}`; };
// Pay cycle: a salary period runs from the person's pay day to the day before it next month (pay day 10 = 10 Nov – 9 Dec).
// Pay day 1 is the calendar month. A period is keyed by the month it starts in (expenses.notes = "YYYY-MM").
const PAY_DAY = new Map(); // team id -> pay day (only when not 1)
async function loadPayDays() {
  const rows = (await pool.query("SELECT id, pay_day FROM team WHERE pay_day > 1")).rows;
  PAY_DAY.clear(); for (const r of rows) PAY_DAY.set(r.id, Math.min(28, Number(r.pay_day)));
}
const payDayOf = (teamId) => PAY_DAY.get(teamId) || 1;
const addDaysStr = (day, n) => { const d = new Date(day + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function salaryPeriod(ym, pd) {
  pd = pd > 1 ? pd : 1;
  return { start: `${ym}-${String(pd).padStart(2, "0")}`, end: addDaysStr(`${nextMonth(ym)}-${String(pd).padStart(2, "0")}`, -1) };
}
const salaryKeyOf = (day, pd) => (Number(String(day).slice(8, 10)) >= (pd || 1) ? String(day).slice(0, 7) : prevMonth(String(day).slice(0, 7)));
const salShortDay = (d) => `${Number(d.slice(8, 10))} ${MONTHS_LONG[Number(d.slice(5, 7)) - 1].slice(0, 3)}`;
const salaryMonthLabel = (ym, pd) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ""));
  if (!m) return String(ym || "");
  if (!(pd > 1)) return `${MONTHS_LONG[Number(m[2]) - 1]} ${m[1]}`;
  const { start, end } = salaryPeriod(ym, pd);
  return `${salShortDay(start)} – ${salShortDay(end)} ${end.slice(0, 4)}`;
};
const salaryDue = (r, today, teamId) => String(today) > salaryPeriod(String(r.notes || ""), payDayOf(teamId || r.team_id)).end; // owed once the period is over
// One month's salary, day by day: each day is paid at the plan in force that day (monthly ÷ days in the month).
// So joining on 11 Nov pays 20 of November's 30 days. part = "11–30 Nov" when only some days count.
function salaryForMonth(plans, teamId, ym, pd) {
  const { start, end } = salaryPeriod(ym, pd);
  const days = [];
  for (let d = start; d <= end; d = addDaysStr(d, 1)) days.push(d);
  let total = 0, firstDay = "", paidDays = 0;
  for (const d of days) {
    const p = salaryPlanOn(plans, teamId, d);
    const per = p ? (Number(p.monthly) || 0) / days.length : 0;
    if (per > 0) { total += per; paidDays++; if (!firstDay) firstDay = d; }
  }
  return { amount: Math.round(total), part: paidDays && paidDays < days.length ? `${salShortDay(firstDay)}–${salShortDay(end)}, ${paidDays} of ${days.length} days` : "" };
}
async function syncSalaries(teamId) {
  try {
    const plans = await salaryPlansAll(teamId);
    const people = [...new Set(plans.map((p) => p.team_id))];
    await loadPayDays();
    for (const tid of people) {
      const mine = plans.filter((p) => p.team_id === tid);
      const m = (await pool.query("SELECT name FROM team WHERE id = $1", [tid])).rows[0];
      if (!m) continue;
      const pd = payDayOf(tid);
      const first = mine.map((p) => salaryKeyOf(p.effective_from, pd)).sort()[0];
      const thisMonth = salaryKeyOf(todayIST(), pd); // the period running today
      const rows = (await pool.query("SELECT id, head, notes, amount, paid, paid_amount, payout_id FROM expenses WHERE team_id = $1 AND category = 'salary'", [tid])).rows;
      const byMonth = Object.fromEntries(rows.map((r) => [r.notes, r]));
      const untouched = (r) => !r.paid && !(Number(r.paid_amount) > 0) && !r.payout_id;
      for (let ym = first; ym <= thisMonth; ym = nextMonth(ym)) {
        const { amount, part } = salaryForMonth(mine, tid, ym, pd);
        const head = `Salary — ${salaryMonthLabel(ym, pd)}${part ? ` (${part})` : ""} — ${m.name}`;
        const have = byMonth[ym];
        if (!have && amount > 0) {
          await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
            VALUES ($1, NULL, $2, $3, $4, 0, $5, $6, 'salary', 1, 'Salary plan') ON CONFLICT (id) DO NOTHING`,
            [`sal_${tid}_${ym}`, tid, head, amount, ym, `${ym}-01T00:00:00.000Z`]);
        } else if (have && untouched(have) && (Number(have.amount) !== amount || have.head !== head)) {
          if (amount > 0) await pool.query("UPDATE expenses SET amount = $1, head = $2 WHERE id = $3", [amount, head, have.id]);
          else await pool.query("DELETE FROM expenses WHERE id = $1", [have.id]);
        }
      }
      // Months before the first plan (a plan moved later) that were never paid go away.
      for (const r of rows) if (r.notes < first && untouched(r)) await pool.query("DELETE FROM expenses WHERE id = $1", [r.id]);
      // After a pay-cycle change, an unpaid period that hasn't started yet goes away (it comes back when it starts).
      for (const r of rows) if (r.notes > thisMonth && untouched(r)) await pool.query("DELETE FROM expenses WHERE id = $1", [r.id]);
    }
  } catch (err) { console.error("Salary sync failed (not fatal):", err.message); }
}
// What a team member may see beyond their own events. Social media team: every upcoming event by default.
const ACCESS_KEYS = ["allEvents", "clientNames"];
const cleanAccess = (a) => Object.fromEntries(ACCESS_KEYS.map((k) => [k, !!(a && a[k])]));
const accessOf = (m) => ({ ...cleanAccess(m && m.kind === "social" ? { allEvents: true } : {}), ...(m && m.access ? cleanAccess(m.access) : {}) });
// Every confirmed upcoming event: when, where, what, timings and who's performing. Client names only if allowed.
async function teamSchedule(withClient) {
  const today = todayIST();
  const leads = (await pool.query(`SELECT id, name, date, venue, city, event_type, event_time, soundcheck_time, stage, combo_group_id
    FROM leads WHERE stage = 'Confirmed' AND date >= $1 ORDER BY date ASC LIMIT 120`, [today])).rows;
  const crew = leads.length ? (await pool.query(`SELECT ea.lead_id, t.name, t.kind, ea.status FROM event_assignments ea JOIN team t ON t.id = ea.team_id
    WHERE ea.lead_id = ANY($1::text[]) AND ea.status <> 'declined' ORDER BY t.name`, [leads.map((l) => l.id)])).rows : [];
  return leads.map((l) => ({
    leadId: l.id, date: l.date, place: placeOf(l), city: l.city || "", eventType: l.event_type, eventTime: l.event_time || "", soundcheckTime: l.soundcheck_time || "",
    ...(withClient ? { clientName: l.name } : {}),
    // Prakriti always before Ashwin.
    lineup: crew.filter((c) => c.lead_id === l.id && c.kind !== "social").map((c) => c.name).sort((x, y) => (/^Prakriti/.test(y) - /^Prakriti/.test(x)) || (/^Ashwin/.test(y) - /^Ashwin/.test(x))),
    content: crew.filter((c) => c.lead_id === l.id && c.kind === "social").map((c) => c.name),
  }));
}
// ---------- Social media content: a shoot brief per event, and the checklist the content person ticks off ----------
const CONTENT_SHOTS = ["Couple / family entry", "Pheras close-ups", "Crowd singing", "Band behind the scenes", "Guest reactions", "A few words from the family", "A 30-second reel moment"];
// [key, label, what the link is] — "client" only shows when the event is set to send something to the client.
// "footage_ours" only shows when we have our own photographer on the event; "footage" is the client's photographer's.
const CONTENT_STEPS = [["footage_ours", "Footage from our photographer", "Google Drive link"], ["footage", "Footage from the client's photographer", "Google Drive link"], ["edited", "Reel edited", null], ["posted", "Posted", "Instagram link"], ["client", "Sent to client", "link you sent"]];
const DRIVE_ASK_DEFAULT = "Hi {name}, this is {sender} from Together, Out Loud. Could you please share the Google Drive link with the photos and videos from {place} on {date}? Thank you!";
const jsonOr = (s, d) => { try { const v = JSON.parse(s || "null"); return v == null ? d : v; } catch { return d; } };
function contentView(row) {
  const c = row || {};
  const clientCopy = !!c.client_copy, steps = jsonOr(c.steps, {}), contacts = jsonOr(c.contacts, []);
  const ours = contacts.some((p) => p.side === "ours") || !!steps.footage_ours;
  const list = CONTENT_STEPS.filter(([k]) => (k !== "client" || clientCopy) && (k !== "footage_ours" || ours)).map(([key, label, linkLabel]) => ({ key, label, linkLabel, done: !!steps[key], at: steps[key]?.at || null, by: steps[key]?.by || null, link: steps[key]?.link || null }));
  return { brief: c.brief || "", shots: jsonOr(c.shots, []), refs: c.refs || "", clientCopy, contacts, links: jsonOr(c.media_links, []), steps: list, open: c.cleared_at ? 0 : list.filter((x) => !x.done).length, cleared: c.cleared_at ? { at: c.cleared_at, by: c.cleared_by || "" } : null, updatedAt: c.updated_at || null, updatedBy: c.updated_by || null };
}
// Photographers and others on the day, each with an optional Drive link.
function cleanContentContacts(list) {
  return (Array.isArray(list) ? list : []).slice(0, 20).map((x) => {
    const link = String(x?.link || "").trim().slice(0, 500);
    return { id: String(x?.id || "").slice(0, 40) || uuid().slice(0, 8), side: x?.side === "ours" ? "ours" : "client", name: String(x?.name || "").trim().slice(0, 60), role: String(x?.role || "").trim().slice(0, 40),
      phone: String(x?.phone || "").replace(/[^\d+ ]/g, "").trim().slice(0, 20), link: /^https?:\/\/\S+$/i.test(link) ? link : "" };
  }).filter((x) => x.name || x.phone || x.link);
}
// Photo / video links: keeps when and who added each one.
function cleanMediaLinks(list, prev, byName) {
  const old = Object.fromEntries((prev || []).map((x) => [x.id, x]));
  return (Array.isArray(list) ? list : []).slice(0, 40).map((x) => {
    const url = String(x?.url || "").trim().slice(0, 500), id = String(x?.id || "").slice(0, 40) || uuid().slice(0, 8);
    return { id, url, from: ["ours", "client", "other"].includes(x?.from) ? x.from : "client", note: String(x?.note || "").trim().slice(0, 80),
      at: old[id]?.at || new Date().toISOString(), by: old[id]?.by || byName || "" };
  }).filter((x) => /^https?:\/\/\S+$/i.test(x.url));
}
// Saves the plan (brief, shots, refs, send-to-client) and/or the contacts — only the parts given.
async function saveContent(leadId, body, byName) {
  const before = (await contentRows([leadId]))[leadId] || null;
  const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
  const brief = has("brief") ? cleanText(body.brief, 3000) : before?.brief || null;
  const refs = has("refs") ? cleanText(body.refs, 1500) : before?.refs || null;
  const shots = has("shots") ? JSON.stringify((Array.isArray(body.shots) ? body.shots : []).map((x) => String(x || "").trim().slice(0, 80)).filter(Boolean).slice(0, 20)) : before?.shots || "[]";
  const clientCopy = has("clientCopy") ? !!body.clientCopy : !!before?.client_copy;
  const contacts = has("contacts") ? JSON.stringify(cleanContentContacts(body.contacts)) : before?.contacts || "[]";
  if (has("links") && (Array.isArray(body.links) ? body.links : []).some((x) => x?.url && !/^https?:\/\/\S+$/i.test(String(x.url).trim()))) throw Object.assign(new Error("That link doesn't look right — paste the full link starting with https://"), { status: 400 });
  const prevLinks = jsonOr(before?.media_links, []);
  const links = has("links") ? JSON.stringify(cleanMediaLinks(body.links, prevLinks, byName)) : before?.media_links || "[]";
  const addedLinks = jsonOr(links, []).filter((x) => !prevLinks.some((p) => p.id === x.id));
  if (has("contacts") && JSON.parse(contacts).some((c, i) => body.contacts[i]?.link && !c.link)) throw Object.assign(new Error("A Drive link doesn't look right — paste the full link starting with https://"), { status: 400 });
  await pool.query(`INSERT INTO event_content (lead_id, brief, shots, refs, client_copy, contacts, media_links, updated_at, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (lead_id) DO UPDATE SET brief = $2, shots = $3, refs = $4, client_copy = $5, contacts = $6, media_links = $7, updated_at = $8, updated_by = $9`,
    [leadId, brief, shots, refs, clientCopy, contacts, links, new Date().toISOString(), byName]);
  let after = (await contentRows([leadId]))[leadId];
  // A photographer's Drive link saved = their footage is in: tick that footage step (if not ticked yet).
  // The same for a photo link received from that photographer team.
  if (has("contacts") || has("links")) {
    const steps = jsonOr(after.steps, {}), list = [...jsonOr(after.contacts, []), ...jsonOr(after.media_links, []).map((x) => ({ side: x.from, link: x.url }))];
    let ticked = false;
    for (const [side, key] of [["ours", "footage_ours"], ["client", "footage"]]) {
      const p = list.find((x) => x.side === side && x.link);
      if (p && !steps[key]) { steps[key] = { at: new Date().toISOString(), by: byName, link: p.link }; ticked = true; }
    }
    if (ticked) { await pool.query("UPDATE event_content SET steps = $1 WHERE lead_id = $2", [JSON.stringify(steps), leadId]); after = { ...after, steps: JSON.stringify(steps) }; }
  }
  const planChanged = (before?.brief || "") !== (brief || "") || (before?.shots || "[]") !== shots || (before?.refs || "") !== (refs || "");
  return { before, after, planChanged, addedLinks };
}
async function contentRows(leadIds) {
  if (!leadIds.length) return {};
  return Object.fromEntries((await pool.query("SELECT * FROM event_content WHERE lead_id = ANY($1::text[])", [leadIds])).rows.map((r) => [r.lead_id, r]));
}
// Tick or untick one step. Returns the event's content afterwards.
async function setContentStep(leadId, step, done, link, byName) {
  if (!CONTENT_STEPS.some(([k]) => k === step)) throw Object.assign(new Error("Unknown step"), { status: 400 });
  const url = String(link || "").trim().slice(0, 500);
  if (done && url && !/^https?:\/\/\S+$/i.test(url)) throw Object.assign(new Error("That link doesn't look right — paste the full link starting with https://"), { status: 400 });
  await pool.query("INSERT INTO event_content (lead_id) VALUES ($1) ON CONFLICT DO NOTHING", [leadId]);
  const row = (await pool.query("SELECT * FROM event_content WHERE lead_id = $1", [leadId])).rows[0];
  const steps = jsonOr(row.steps, {});
  if (done) steps[step] = { at: new Date().toISOString(), by: byName, link: url || null }; else delete steps[step];
  await pool.query("UPDATE event_content SET steps = $1 WHERE lead_id = $2", [JSON.stringify(steps), leadId]);
  return contentView({ ...row, steps: JSON.stringify(steps) });
}
async function staffContentGuard(req, res) {
  const lead = (await pool.query("SELECT id, name, date, venue, city, stage, event_type FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) { res.status(404).json({ error: "Event not found" }); return null; }
  if (!userHasSection(req.user, "leads") && !userHasSection(req.user, "assign_team")) { res.status(403).json({ error: "You don't have access to this event" }); return null; }
  if (!(await leadInManagerScope(req.user, lead.id))) { scopeDeny(res); return null; }
  return lead;
}
app.get("/api/leads/:id/content", requireAuth, async (req, res) => {
  const lead = await staffContentGuard(req, res); if (!lead) return;
  const row = (await contentRows([lead.id]))[lead.id];
  const who = (await pool.query(`SELECT t.id, t.name, ea.status FROM event_assignments ea JOIN team t ON t.id = ea.team_id
    WHERE ea.lead_id = $1 AND t.kind = 'social' AND ea.status <> 'declined' ORDER BY t.name`, [lead.id])).rows;
  res.json({ ...contentView(row), who, shotOptions: CONTENT_SHOTS, date: lead.date, place: placeOf(lead), past: lead.date < todayIST(), directory: await contentDirectory(), driveAsk: await driveAskTemplate() });
});
app.put("/api/leads/:id/content", requireAuth, async (req, res) => {
  const lead = await staffContentGuard(req, res); if (!lead) return;
  let saved;
  try { saved = await saveContent(lead.id, req.body, await actorName(req.user)); } catch (err) { return res.status(err.status || 500).json({ error: err.message }); }
  const { before, after, planChanged: changed, addedLinks } = saved;
  // New photo / video links from the office: the content people (on the event, or following every event) hear about it.
  if (addedLinks.length) {
    const on = (await pool.query("SELECT ea.team_id FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = $1 AND t.kind = 'social' AND ea.status <> 'declined'", [lead.id])).rows.map((r) => r.team_id);
    const followers = lead.date >= CONTENT_START ? (await contentFollowers()).map((m) => m.id) : [];
    const phrase = await artistEventPhrase(lead.id);
    for (const tid of new Set([...on, ...followers])) await addTeamNotification(tid, `📁 ${addedLinks.length === 1 ? "A photo/video link was" : `${addedLinks.length} photo/video links were`} added for ${phrase} (${lead.date}). Open the event's content to see ${addedLinks.length === 1 ? "it" : "them"}.`);
  }
  const brief = after.brief, shots = jsonOr(after.shots, []);
  // The content person hears about a new or changed brief for an event still to come.
  if (changed && (brief || shots.length) && lead.date >= todayIST()) {
    const crew = (await pool.query("SELECT ea.team_id FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = $1 AND t.kind = 'social' AND ea.status <> 'declined'", [lead.id])).rows;
    const what = before && (before.brief || jsonOr(before.shots, []).length) ? "Shoot brief updated" : "Shoot brief added";
    for (const c of crew) await addTeamNotification(c.team_id, `📸 ${what} for ${await artistEventPhrase(lead.id)} on ${lead.date}. Open the event to read it.`);
  }
  logActivity(req, `Saved the shoot brief for ${lead.name || placeOf(lead)} (${lead.date})`, lead.id);
  res.json(contentView((await contentRows([lead.id]))[lead.id]));
});
app.post("/api/leads/:id/content/step", requireAuth, async (req, res) => {
  const lead = await staffContentGuard(req, res); if (!lead) return;
  try { res.json(await setContentStep(lead.id, String(req.body.step || ""), !!req.body.done, req.body.link, await actorName(req.user))); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
// Events already shot whose content isn't finished: for the office's Dashboard.
// The social media people who follow every event.
async function contentFollowers() { return (await pool.query("SELECT id, name, kind, access FROM team WHERE kind = 'social'")).rows.filter((m) => accessOf(m).allEvents); }
// They're expected to cover every event from this many days back (older events don't flood the list).
const CONTENT_ALL_DAYS = 30;
// Content tracking starts with events on or after this date — earlier events are never asked for.
const CONTENT_START = "2026-12-15";
const contentAllFrom = () => { const d = new Date(Date.now() + 19800000 - CONTENT_ALL_DAYS * 86400000).toISOString().slice(0, 10); return d > CONTENT_START ? d : CONTENT_START; };
async function openContent() {
  const today = todayIST(), from = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  const followers = await contentFollowers();
  const all = (await pool.query(`SELECT l.id, l.name, l.date, l.venue, l.city, l.event_type,
      (SELECT string_agg(t.name, ', ' ORDER BY t.name) FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = l.id AND t.kind = 'social' AND ea.status <> 'declined') AS who
    FROM leads l WHERE l.stage IN ('Confirmed', 'Completed') AND l.date < $1 AND l.date >= $2 ORDER BY l.date ASC`, [today, from])).rows;
  const allFrom = contentAllFrom();
  const rows = all.filter((r) => r.date >= CONTENT_START && (r.who || (followers.length && r.date >= allFrom))).map((r) => ({ ...r, who: r.who || followers.map((m) => m.name).join(", ") }));
  const content = await contentRows(rows.map((r) => r.id));
  return rows.map((r) => ({ leadId: r.id, name: r.name, date: r.date, place: placeOf(r), who: r.who, ...contentView(content[r.id]) })).filter((r) => r.open > 0);
}
// Clear an event from "Content to finish" (or bring it back): stops the reminders and drops it from everyone's To do.
app.post("/api/content/:leadId/clear", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads") && !userHasSection(req.user, "assign_team")) return res.status(403).json({ error: "Not allowed" });
  const lead = (await pool.query("SELECT id, name FROM leads WHERE id = $1", [req.params.leadId])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); if (!ids || !ids.has(lead.id)) return res.status(403).json({ error: "Not your event" }); }
  const clear = req.body?.clear !== false, now = new Date().toISOString(), by = await actorName(req.user);
  await pool.query(`INSERT INTO event_content (lead_id, cleared_at, cleared_by, updated_at, updated_by) VALUES ($1, $2, $3, $4, $3)
    ON CONFLICT (lead_id) DO UPDATE SET cleared_at = $2, cleared_by = $3`, [lead.id, clear ? now : null, clear ? by : null, now]);
  logActivity(req, clear ? "Cleared from Content to finish" : "Put back in Content to finish", lead.id);
  res.json({ ok: true });
});
app.get("/api/content/open", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads") && !userHasSection(req.user, "assign_team")) return res.json([]);
  let list = await openContent();
  if (isScopedManager(req.user)) { const ids = await assignedLeadIdSet(req.user); list = list.filter((x) => ids && ids.has(x.leadId)); }
  res.json(list.map(({ leadId, name, date, place, who, steps, open }) => ({ leadId, name, date, place, who, open, todo: steps.filter((s) => !s.done).map((s) => s.label) })));
});
// Everyone saved on any event before, newest first: so a regular photographer is a tap away.
async function contentDirectory() {
  const rows = (await pool.query("SELECT contacts FROM event_content WHERE contacts IS NOT NULL AND contacts <> '[]' ORDER BY updated_at DESC NULLS LAST LIMIT 400")).rows;
  const seen = new Set(), out = [];
  for (const r of rows) for (const p of jsonOr(r.contacts, [])) {
    const k = String(p.phone || "").replace(/\D/g, "").slice(-10) || String(p.name || "").toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k); out.push({ name: p.name || "", role: p.role || "", phone: p.phone || "", side: p.side === "ours" ? "ours" : "client" });
  }
  return out.slice(0, 300);
}
async function driveAskTemplate() {
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = 'photog_drive_ask'")).rows[0];
  return r && r.template ? r.template : DRIVE_ASK_DEFAULT;
}
// The content person works on content for their own events and, when they follow every event (on by default for the
// social media team), for any confirmed or completed event: plan, photographers, Drive links, checklist.
async function socialContentLead(m, leadId) {
  if (!m || m.kind !== "social") return null;
  const lead = (await pool.query("SELECT id, date, venue, city, event_type, stage, event_time FROM leads WHERE id = $1", [String(leadId || "")])).rows[0];
  if (!lead) return null;
  const mine = (await pool.query("SELECT 1 FROM event_assignments WHERE team_id = $1 AND lead_id = $2 AND status <> 'declined'", [m.id, lead.id])).rows[0];
  if (mine && lead.stage !== "Lost") return { lead, mine: true };
  if (accessOf(m).allEvents && ["Confirmed", "Completed"].includes(lead.stage)) return { lead, mine: false };
  return null;
}
async function socialMember(req) {
  if (req.params.token !== undefined) return String(req.params.token || "").length >= 16 ? (await pool.query("SELECT id, name, kind, access FROM team WHERE portal_token = $1", [String(req.params.token)])).rows[0] || null : null;
  return req.user?.team_id ? (await pool.query("SELECT id, name, kind, access FROM team WHERE id = $1", [req.user.team_id])).rows[0] || null : null;
}
async function socialGuard(req, res) {
  const m = await socialMember(req);
  if (!m) { res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." }); return null; }
  const got = await socialContentLead(m, req.params.leadId);
  if (!got) { res.status(403).json({ error: "You can't open this event." }); return null; }
  return { m, ...got };
}
// One event's content window: place, date, line-up (never the client's name), plan, photographers, checklist.
async function socialContentPayload(lead, mine) {
  const crew = (await pool.query(`SELECT t.name, t.kind FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = $1 AND ea.status <> 'declined' ORDER BY t.name`, [lead.id])).rows;
  const sortLine = (a) => a.sort((x, y) => (/^Prakriti/.test(y) - /^Prakriti/.test(x)) || (/^Ashwin/.test(y) - /^Ashwin/.test(x)));
  return { leadId: lead.id, date: lead.date, place: placeOf(lead), experience: packageName(lead.event_type), eventTime: lead.event_time || "", mine,
    lineup: sortLine(crew.filter((c) => c.kind !== "social").map((c) => c.name)), contentTeam: crew.filter((c) => c.kind === "social").map((c) => c.name),
    past: lead.date < todayIST(), shotOptions: CONTENT_SHOTS, content: contentView((await contentRows([lead.id]))[lead.id]), directory: await contentDirectory(), driveAsk: await driveAskTemplate() };
}
const socialGet = async (req, res) => { const g = await socialGuard(req, res); if (g) res.json(await socialContentPayload(g.lead, g.mine)); };
const socialPut = async (req, res) => {
  const g = await socialGuard(req, res); if (!g) return;
  try { await saveContent(g.lead.id, req.body, g.m.name); res.json(await socialContentPayload(g.lead, g.mine)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};
const socialStep = async (req, res) => {
  const g = await socialGuard(req, res); if (!g) return;
  try { res.json(await setContentStep(g.lead.id, String(req.body.step || ""), !!req.body.done, req.body.link, g.m.name)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};
app.get("/api/my/content/:leadId", requireAuth, socialGet);
app.put("/api/my/content/:leadId", requireAuth, socialPut);
app.post("/api/my/content/:leadId/step", requireAuth, socialStep);
app.get("/api/public/me/:token/content/:leadId", socialGet);
app.put("/api/public/me/:token/content/:leadId", socialPut);
app.post("/api/public/me/:token/content/:leadId/step", socialStep);
// ---- Social media hub: Drive link bank + content ideas ----
// The social media team and the admin share one bank of Drive links. Content ideas are the social media person's
// requests to the office ("recreate this reel") — only admins see them in the CRM.
const HUB_CATS = ["Brand & logos", "Raw footage", "Edited reels", "Photos", "Lyrics & songs", "Other"];
const HUB_STATUS = ["new", "planned", "shot", "posted", "skipped"];
const HUB_STATUS_LABEL = { new: "New", planned: "Planned", shot: "Shot", posted: "Posted", skipped: "Not doing" };
const HUB_WHO = ["Prakriti", "Ashwin", "Whole band", "Other"];
const hubUrl = (v, need) => {
  const u = String(v || "").trim().slice(0, 1000);
  if (!u) { if (need) throw Object.assign(new Error("Please paste the link."), { status: 400 }); return null; }
  if (!/^https?:\/\/\S+$/i.test(u)) throw Object.assign(new Error("That doesn't look like a link — it should start with https://"), { status: 400 });
  return u;
};
const hubText = (v, max) => { const t = String(v == null ? "" : v).trim().slice(0, max); return t || null; };
const hubLinkView = (r, m) => ({ id: r.id, title: r.title, url: r.url, category: r.category || "Other", note: r.note || "", refUrl: r.ref_url || "",
  addedBy: r.added_by || "", fromOffice: !r.added_team_id, createdAt: r.created_at, canEdit: !m || r.added_team_id === m.id });
const hubIdeaView = (r, m) => ({ id: r.id, title: r.title, refUrl: r.ref_url || "", driveUrl: r.drive_url || "", what: r.what || "",
  who: String(r.who || "").split(",").map((x) => x.trim()).filter(Boolean), byDate: r.by_date || "", status: r.status || "new",
  reply: r.reply || "", repliedAt: r.replied_at || "", createdAt: r.created_at, updatedAt: r.updated_at || r.created_at, by: r.member_name || "",
  canEdit: !m || (r.team_id === m.id && r.status === "new") });
async function hubPayload(m) {
  const links = (await pool.query("SELECT * FROM social_drive_links ORDER BY created_at DESC")).rows.map((r) => hubLinkView(r, m));
  const ideas = (await pool.query(`SELECT i.*, t.name AS member_name FROM social_ideas i LEFT JOIN team t ON t.id = i.team_id
    ${m ? "WHERE i.team_id = $1" : ""} ORDER BY i.created_at DESC`, m ? [m.id] : [])).rows.map((r) => hubIdeaView(r, m));
  return { links, ideas, categories: HUB_CATS, statuses: HUB_STATUS.map((k) => ({ key: k, label: HUB_STATUS_LABEL[k] })), whoOptions: HUB_WHO, ...(await talksPayload(m)) };
}
// ---- Discussions (date, topic, notes, people involved, replies) ----
// Admins see every discussion; a team member sees the ones they're in or started.
async function talkPeopleOptions() {
  const rows = (await pool.query("SELECT id, name, kind FROM team ORDER BY name")).rows;
  const rank = (r) => (/^Prakriti/.test(r.name) ? 0 : /^Ashwin/.test(r.name) ? 1 : r.kind === "core" ? 2 : r.kind === "social" ? 3 : 4);
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((r) => ({ id: r.id, name: r.name, kind: r.kind }));
}
async function talksPayload(m) {
  const people = await talkPeopleOptions(), nameOf = Object.fromEntries(people.map((p) => [p.id, p.name]));
  let rows = (await pool.query("SELECT * FROM team_talks ORDER BY talk_date DESC, created_at DESC")).rows;
  if (m) rows = rows.filter((r) => r.created_team_id === m.id || jsonOr(r.people, []).includes(m.id));
  const ids = rows.map((r) => r.id);
  const replies = ids.length ? (await pool.query("SELECT * FROM team_talk_replies WHERE talk_id = ANY($1) ORDER BY created_at", [ids])).rows : [];
  const talks = rows.map((r) => {
    const ppl = jsonOr(r.people, []);
    return { id: r.id, date: r.talk_date, topic: r.topic, notes: r.notes || "", people: ppl.map((id) => ({ id, name: nameOf[id] || "Removed member" })),
      by: r.created_by || "", createdAt: r.created_at, updatedAt: r.updated_at || r.created_at, canEdit: !m || r.created_team_id === m.id,
      replies: replies.filter((x) => x.talk_id === r.id).map((x) => ({ id: x.id, author: x.author, fromAdmin: x.from_admin, body: x.body, at: x.created_at, mine: !!m && x.author_team_id === m.id })) };
  });
  return { talks, people };
}
function hubLinkFields(b) {
  const title = hubText(b.title, 140);
  if (!title) throw Object.assign(new Error("Give the link a name, e.g. “Raw footage – Guwahati”."), { status: 400 });
  return { title, url: hubUrl(b.url, true), category: HUB_CATS.includes(b.category) ? b.category : "Other", note: hubText(b.note, 1000), refUrl: hubUrl(b.refUrl, false) };
}
function hubIdeaFields(b) {
  const refUrl = hubUrl(b.refUrl, false), what = hubText(b.what, 3000);
  const title = hubText(b.title, 140) || (what ? what.split(/\n/)[0].slice(0, 80) : null);
  if (!title) throw Object.assign(new Error("Give the idea a short title or describe what you want."), { status: 400 });
  const who = (Array.isArray(b.who) ? b.who : []).filter((x) => HUB_WHO.includes(x)).join(", ") || null;
  const byDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.byDate || "")) ? b.byDate : null;
  return { title, refUrl, driveUrl: hubUrl(b.driveUrl, false), what, who, byDate };
}
const hubFail = (res, err) => res.status(err.status || 500).json({ error: err.status ? err.message : "Something went wrong — try again." });
async function hubSocial(req, res) {
  const m = await socialMember(req);
  if (!m || m.kind !== "social") { res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." }); return null; }
  return m;
}
async function hubNotifySocial(msg, exceptId) {
  const members = (await pool.query("SELECT id FROM team WHERE kind = 'social'")).rows;
  for (const t of members) if (t.id !== exceptId) await addTeamNotification(t.id, msg).catch(() => {});
}
async function hubAlertAdmin(msg, push) {
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(msg), new Date().toISOString()]);
  if (push) sendPushToAll(push.title, push.body, "/login", { adminOnly: true }).catch(() => {});
}
// Social media side (the app with a login, and the link page with a token).
const hubGetSocial = async (req, res) => { const m = await hubSocial(req, res); if (m) res.json(await hubPayload(m)); };
const hubAddLinkSocial = async (req, res) => {
  const m = await hubSocial(req, res); if (!m) return;
  try {
    const f = hubLinkFields(req.body || {}), now = new Date().toISOString();
    await pool.query("INSERT INTO social_drive_links (id, title, url, category, note, ref_url, added_team_id, added_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [uuid(), f.title, f.url, f.category, f.note, f.refUrl, m.id, m.name, now]);
    hubAlertAdmin(`📁 ${m.name} added a Drive link: “${f.title}” (${f.category}).`).catch(() => {});
    res.status(201).json(await hubPayload(m));
  } catch (err) { hubFail(res, err); }
};
const hubEditLinkSocial = async (req, res) => {
  const m = await hubSocial(req, res); if (!m) return;
  try {
    const row = (await pool.query("SELECT * FROM social_drive_links WHERE id = $1", [req.params.id])).rows[0];
    if (!row || row.added_team_id !== m.id) return res.status(403).json({ error: "You can only change links you added." });
    if (req.body && req.body.remove) await pool.query("DELETE FROM social_drive_links WHERE id = $1", [row.id]);
    else { const f = hubLinkFields(req.body || {});
      await pool.query("UPDATE social_drive_links SET title=$2, url=$3, category=$4, note=$5, ref_url=$6, updated_at=$7 WHERE id=$1", [row.id, f.title, f.url, f.category, f.note, f.refUrl, new Date().toISOString()]); }
    res.json(await hubPayload(m));
  } catch (err) { hubFail(res, err); }
};
const hubAddIdeaSocial = async (req, res) => {
  const m = await hubSocial(req, res); if (!m) return;
  try {
    const f = hubIdeaFields(req.body || {}), now = new Date().toISOString();
    await pool.query("INSERT INTO social_ideas (id, team_id, title, ref_url, drive_url, what, who, by_date, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'new',$9,$9)",
      [uuid(), m.id, f.title, f.refUrl, f.driveUrl, f.what, f.who, f.byDate, now]);
    hubAlertAdmin(`💡 ${m.name} shared a content idea: “${f.title}”${f.who ? ` (needs ${f.who})` : ""}${f.byDate ? ` · by ${fmtWall(f.byDate)}` : ""}. See it in Social media → Content ideas.`,
      { title: `💡 New content idea from ${m.name}`, body: f.title }).catch(() => {});
    res.status(201).json(await hubPayload(m));
  } catch (err) { hubFail(res, err); }
};
const hubEditIdeaSocial = async (req, res) => {
  const m = await hubSocial(req, res); if (!m) return;
  try {
    const row = (await pool.query("SELECT * FROM social_ideas WHERE id = $1", [req.params.id])).rows[0];
    if (!row || row.team_id !== m.id) return res.status(403).json({ error: "You can only change your own ideas." });
    if (row.status !== "new") return res.status(400).json({ error: "Team TOL has already picked this up — message them to change it." });
    if (req.body && req.body.remove) await pool.query("DELETE FROM social_ideas WHERE id = $1", [row.id]);
    else { const f = hubIdeaFields(req.body || {});
      await pool.query("UPDATE social_ideas SET title=$2, ref_url=$3, drive_url=$4, what=$5, who=$6, by_date=$7, updated_at=$8 WHERE id=$1", [row.id, f.title, f.refUrl, f.driveUrl, f.what, f.who, f.byDate, new Date().toISOString()]); }
    res.json(await hubPayload(m));
  } catch (err) { hubFail(res, err); }
};
app.get("/api/my/social-hub", requireAuth, hubGetSocial);
app.post("/api/my/social-hub/links", requireAuth, hubAddLinkSocial);
app.post("/api/my/social-hub/links/:id", requireAuth, hubEditLinkSocial);
app.post("/api/my/social-hub/ideas", requireAuth, hubAddIdeaSocial);
app.post("/api/my/social-hub/ideas/:id", requireAuth, hubEditIdeaSocial);
app.get("/api/public/me/:token/social-hub", hubGetSocial);
app.post("/api/public/me/:token/social-hub/links", hubAddLinkSocial);
app.post("/api/public/me/:token/social-hub/links/:id", hubEditLinkSocial);
app.post("/api/public/me/:token/social-hub/ideas", hubAddIdeaSocial);
app.post("/api/public/me/:token/social-hub/ideas/:id", hubEditIdeaSocial);
// Admin side (CRM → Social media).
app.get("/api/social-hub", requireAuth, requireAdmin, async (req, res) => res.json(await hubPayload(null)));
app.post("/api/social-hub/links", requireAuth, requireAdmin, async (req, res) => {
  try {
    const f = hubLinkFields(req.body || {}), now = new Date().toISOString();
    await pool.query("INSERT INTO social_drive_links (id, title, url, category, note, ref_url, added_team_id, added_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8)",
      [uuid(), f.title, f.url, f.category, f.note, f.refUrl, "Team TOL", now]);
    hubNotifySocial(`📁 New Drive link from Team TOL: “${f.title}” (${f.category}). Open it in Ideas & Drive.`).catch(() => {});
    logActivity(req, `Added Drive link “${f.title}” to the social media bank`, null);
    res.status(201).json(await hubPayload(null));
  } catch (err) { hubFail(res, err); }
});
app.post("/api/social-hub/links/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const row = (await pool.query("SELECT * FROM social_drive_links WHERE id = $1", [req.params.id])).rows[0];
    if (!row) return res.status(404).json({ error: "That link is gone." });
    if (req.body && req.body.remove) await pool.query("DELETE FROM social_drive_links WHERE id = $1", [row.id]);
    else { const f = hubLinkFields(req.body || {});
      await pool.query("UPDATE social_drive_links SET title=$2, url=$3, category=$4, note=$5, ref_url=$6, updated_at=$7 WHERE id=$1", [row.id, f.title, f.url, f.category, f.note, f.refUrl, new Date().toISOString()]); }
    res.json(await hubPayload(null));
  } catch (err) { hubFail(res, err); }
});
app.post("/api/social-hub/ideas/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const row = (await pool.query("SELECT * FROM social_ideas WHERE id = $1", [req.params.id])).rows[0];
    if (!row) return res.status(404).json({ error: "That idea is gone." });
    if (req.body && req.body.remove) { await pool.query("DELETE FROM social_ideas WHERE id = $1", [row.id]); return res.json(await hubPayload(null)); }
    const status = HUB_STATUS.includes(req.body.status) ? req.body.status : row.status;
    const reply = req.body.reply === undefined ? row.reply : hubText(req.body.reply, 2000);
    const now = new Date().toISOString(), replyChanged = (reply || "") !== (row.reply || "");
    await pool.query("UPDATE social_ideas SET status=$2, reply=$3, replied_at=$4, updated_at=$5 WHERE id=$1", [row.id, status, reply, replyChanged ? now : row.replied_at, now]);
    if (row.team_id && (status !== row.status || replyChanged)) {
      const bits = [status !== row.status ? HUB_STATUS_LABEL[status] : null, replyChanged && reply ? `Team TOL: “${reply}”` : null].filter(Boolean).join(" — ");
      await addTeamNotification(row.team_id, `💡 Your idea “${row.title}”: ${bits}`).catch(() => {});
    }
    res.json(await hubPayload(null));
  } catch (err) { hubFail(res, err); }
});

function talkFields(b, people) {
  const topic = hubText(b.topic, 160);
  if (!topic) throw Object.assign(new Error("Give the discussion a topic."), { status: 400 });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : todayIST();
  const ids = new Set(people.map((p) => p.id));
  const ppl = [...new Set((Array.isArray(b.people) ? b.people : []).map(String))].filter((id) => ids.has(id));
  return { topic, date, notes: hubText(b.notes, 6000), people: ppl };
}
// viewer = { admin: true, name } or { m } (a team member). Returns the talk row it may change, or throws.
async function talkFor(id, viewer, edit) {
  const r = (await pool.query("SELECT * FROM team_talks WHERE id = $1", [String(id || "")])).rows[0];
  if (!r) throw Object.assign(new Error("That discussion is gone."), { status: 404 });
  if (viewer.admin) return r;
  const inIt = r.created_team_id === viewer.m.id || jsonOr(r.people, []).includes(viewer.m.id);
  if (!inIt || (edit && r.created_team_id !== viewer.m.id)) throw Object.assign(new Error(edit ? "Only the person who started this discussion can change it." : "You're not in this discussion."), { status: 403 });
  return r;
}
async function talkNotify(r, msg, exceptTeamId, alertAdmin) {
  const to = new Set([...jsonOr(r.people, []), r.created_team_id].filter(Boolean));
  for (const id of to) if (id !== exceptTeamId) await addTeamNotification(id, msg).catch(() => {});
  if (alertAdmin) await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(msg), new Date().toISOString()]).catch(() => {});
}
const talkWhere = (r) => `“${r.topic}” (${fmtWall(r.talk_date)})`;
// One handler set, used by admin (viewer.admin) and by team members (login or link page).
async function talkCreate(viewer, body) {
  const people = await talkPeopleOptions(), f = talkFields(body || {}, people), now = new Date().toISOString(), id = uuid();
  const by = viewer.admin ? viewer.name : viewer.m.name;
  await pool.query("INSERT INTO team_talks (id, talk_date, topic, notes, people, created_team_id, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)",
    [id, f.date, f.topic, f.notes, JSON.stringify(f.people), viewer.admin ? null : viewer.m.id, by, now]);
  const r = (await pool.query("SELECT * FROM team_talks WHERE id = $1", [id])).rows[0];
  await talkNotify(r, `🗣 ${by} added a discussion ${talkWhere(r)} — you're in it. Open Discussions in My Profile to see it.`, viewer.admin ? null : viewer.m.id, false);
  if (!viewer.admin) await talkNotify({ people: "[]" }, `🗣 ${by} added a discussion ${talkWhere(r)}.`, null, true);
}
async function talkEdit(viewer, id, body) {
  const r = await talkFor(id, viewer, true);
  if (body && body.remove) { await pool.query("DELETE FROM team_talk_replies WHERE talk_id = $1", [r.id]); await pool.query("DELETE FROM team_talks WHERE id = $1", [r.id]); return; }
  const people = await talkPeopleOptions(), f = talkFields(body || {}, people), before = new Set(jsonOr(r.people, []));
  await pool.query("UPDATE team_talks SET talk_date=$2, topic=$3, notes=$4, people=$5, updated_at=$6 WHERE id=$1", [r.id, f.date, f.topic, f.notes, JSON.stringify(f.people), new Date().toISOString()]);
  const added = f.people.filter((x) => !before.has(x)), by = viewer.admin ? viewer.name : viewer.m.name;
  for (const pid of added) await addTeamNotification(pid, `🗣 ${by} added you to the discussion “${f.topic}” (${fmtWall(f.date)}). Open Discussions in My Profile to see it.`).catch(() => {});
}
async function talkReply(viewer, id, body) {
  const r = await talkFor(id, viewer, false), text = hubText(body && body.body, 3000);
  if (!text) throw Object.assign(new Error("Write your update first."), { status: 400 });
  const by = viewer.admin ? viewer.name : viewer.m.name;
  await pool.query("INSERT INTO team_talk_replies (id, talk_id, author_team_id, author, from_admin, body, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [uuid(), r.id, viewer.admin ? null : viewer.m.id, by, !!viewer.admin, text, new Date().toISOString()]);
  await pool.query("UPDATE team_talks SET updated_at = $2 WHERE id = $1", [r.id, new Date().toISOString()]);
  await talkNotify(r, `🗣 ${by} on ${talkWhere(r)}: “${text.length > 140 ? text.slice(0, 140) + "…" : text}”`, viewer.admin ? null : viewer.m.id, !viewer.admin);
}
const talkRun = (fn, payload) => async (req, res) => {
  try {
    let viewer, m = null;
    if (req.params.token === undefined && req.user && req.user.access_level === "admin" && req.path.startsWith("/api/social-hub")) viewer = { admin: true, name: req.user.name || "Team TOL" };
    else { m = await socialMember(req); if (!m) return res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." }); viewer = { m }; }
    if (fn) await fn(viewer, req.params.id, req.body);
    res.json(payload === "hub" ? await hubPayload(viewer.admin ? null : m) : await talksPayload(viewer.admin ? null : m));
  } catch (err) { hubFail(res, err); }
};
const talkCreateRoute = (viewer, _id, body) => talkCreate(viewer, body);
// Admin (Social media page) and the social media app / link page: answers are the whole hub payload.
app.post("/api/social-hub/talks", requireAuth, requireAdmin, talkRun(talkCreateRoute, "hub"));
app.post("/api/social-hub/talks/:id", requireAuth, requireAdmin, talkRun(talkEdit, "hub"));
app.post("/api/social-hub/talks/:id/reply", requireAuth, requireAdmin, talkRun(talkReply, "hub"));
for (const base of ["/api/my/social-hub", "/api/public/me/:token/social-hub"]) {
  const auth = base.startsWith("/api/my") ? [requireAuth] : [];
  app.post(base + "/talks", ...auth, talkRun(talkCreateRoute, "hub"));
  app.post(base + "/talks/:id", ...auth, talkRun(talkEdit, "hub"));
  app.post(base + "/talks/:id/reply", ...auth, talkRun(talkReply, "hub"));
}
// Anyone on the team (My Profile in the CRM / app, and the link page): only the discussions they're in.
// ---------- ✨ What's new: feature notes shown once to the people they're for (whats-new.js) ----------
const WHATS_NEW = require("./whats-new");
function whatsNewFor(aud, seen) {
  const since = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
  const mine = WHATS_NEW.filter((w) => (w.for || []).includes(aud));
  return { audience: aud, items: mine.filter((w) => w.n > (Number(seen) || 0) && w.date >= since), all: mine.slice(-25).reverse(), latest: mine.length ? Math.max(...mine.map((w) => w.n)) : 0 };
}
async function teamAudience(teamId) {
  const k = teamId ? (await pool.query("SELECT kind FROM team WHERE id = $1", [teamId])).rows[0]?.kind : null;
  return k === "social" ? "social" : "artist";
}
app.get("/api/whats-new", requireAuth, async (req, res) => {
  const aud = req.user.access_level === "admin" ? "admin" : req.user.access_level === "staff" ? "manager" : await teamAudience(req.user.team_id);
  const seen = (await pool.query("SELECT whats_new_seen FROM users WHERE id = $1", [req.user.id])).rows[0]?.whats_new_seen;
  res.json(whatsNewFor(aud, seen));
});
app.post("/api/whats-new/seen", requireAuth, async (req, res) => {
  const n = Math.max(0, Number((req.body || {}).upTo) || 0);
  await pool.query("UPDATE users SET whats_new_seen = GREATEST(COALESCE(whats_new_seen, 0), $1) WHERE id = $2", [n, req.user.id]);
  res.json({ ok: true });
});
app.get("/api/public/me/:token/whats-new", async (req, res) => {
  const t = String(req.params.token || "");
  const m = t.length >= 16 ? (await pool.query("SELECT id, kind, whats_new_seen FROM team WHERE portal_token = $1", [t])).rows[0] : null;
  if (!m) return res.status(404).json({ error: "Not found" });
  res.json(whatsNewFor(m.kind === "social" ? "social" : "artist", m.whats_new_seen));
});
app.post("/api/public/me/:token/whats-new/seen", async (req, res) => {
  const t = String(req.params.token || "");
  if (t.length < 16) return res.status(404).json({ error: "Not found" });
  const n = Math.max(0, Number((req.body || {}).upTo) || 0);
  const r = await pool.query("UPDATE team SET whats_new_seen = GREATEST(COALESCE(whats_new_seen, 0), $1) WHERE portal_token = $2", [n, t]);
  res.status(r.rowCount ? 200 : 404).json({ ok: !!r.rowCount });
});
for (const base of ["/api/my/talks", "/api/public/me/:token/talks"]) {
  const auth = base.startsWith("/api/my") ? [requireAuth] : [];
  app.get(base, ...auth, talkRun(null, "talks"));
  app.post(base, ...auth, talkRun(talkCreateRoute, "talks"));
  app.post(base + "/:id", ...auth, talkRun(talkEdit, "talks"));
  app.post(base + "/:id/reply", ...auth, talkRun(talkReply, "talks"));
}

// Events the content person isn't on but has started work for (plan, photographers or a ticked step): for their To do.
async function contentOthersFor(m, mineIds) {
  if (!m || m.kind !== "social" || !accessOf(m).allEvents) return [];
  // Every event of the last CONTENT_ALL_DAYS days goes in their To do; later ones once work on them has started.
  const from = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10), allFrom = contentAllFrom(), today = todayIST();
  const rows = (await pool.query(`SELECT l.id AS lid, l.date, l.venue, l.city, l.event_type, ec.* FROM leads l LEFT JOIN event_content ec ON ec.lead_id = l.id
    WHERE l.stage IN ('Confirmed', 'Completed') AND l.date >= $1
      AND NOT EXISTS (SELECT 1 FROM event_assignments x WHERE x.lead_id = l.id AND x.team_id = $2 AND x.status = 'declined') ORDER BY l.date ASC`, [from, m.id])).rows;
  return rows.filter((r) => !mineIds.has(r.lid)).map((r) => ({ leadId: r.lid, date: r.date, place: placeOf(r), experience: packageName(r.event_type), status: "accepted", other: true, content: contentView(r.lead_id ? r : null) }))
    .filter((e) => e.date >= CONTENT_START && !e.content.cleared).filter((e) => (e.date >= allFrom && e.date < today) || e.content.brief || e.content.shots.length || e.content.contacts.length || e.content.links.length || e.content.steps.some((s) => s.done));
}
// Reminders to the content person while an event's checklist is open: the day after, then days 3, 7, 14, 21 and 30.
const CONTENT_REMIND_DAYS = [1, 3, 7, 14, 21, 30];
async function sendContentReminders() {
  try {
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
    if (ist.getUTCHours() < 10 || ist.getUTCHours() >= 21) return;
    const today = ist.toISOString().slice(0, 10), from = new Date(ist.getTime() - 31 * 86400000).toISOString().slice(0, 10);
    const rows = (await pool.query(`SELECT ea.team_id, l.id AS lead_id, l.date FROM event_assignments ea JOIN team t ON t.id = ea.team_id JOIN leads l ON l.id = ea.lead_id
      WHERE t.kind = 'social' AND ea.status <> 'declined' AND l.stage IN ('Confirmed', 'Completed') AND l.date < $1 AND l.date >= $2`, [today, from])).rows;
    // Those who follow every event are reminded about every event too.
    const followers = await contentFollowers(), allFrom = contentAllFrom();
    if (followers.length) {
      const evs = (await pool.query("SELECT id, date FROM leads WHERE stage IN ('Confirmed', 'Completed') AND date < $1 AND date >= $2", [today, allFrom > from ? allFrom : from])).rows;
      const have = new Set(rows.map((r) => r.team_id + "|" + r.lead_id));
      for (const m of followers) for (const e of evs) if (!have.has(m.id + "|" + e.id)) rows.push({ team_id: m.id, lead_id: e.id, date: e.date });
    }
    // Three days before an event with no content plan yet: a nudge to plan it.
    const in3 = new Date(ist.getTime() + 3 * 86400000).toISOString().slice(0, 10);
    const soon = (await pool.query("SELECT id, date, venue, city, event_type FROM leads WHERE stage = 'Confirmed' AND date = $1", [in3])).rows;
    const soonContent = await contentRows(soon.map((l) => l.id));
    for (const l of soon) {
      const v = contentView(soonContent[l.id]);
      if (v.brief || v.shots.length) continue;
      const on = (await pool.query("SELECT ea.team_id FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = $1 AND t.kind = 'social' AND ea.status <> 'declined'", [l.id])).rows.map((r) => r.team_id);
      for (const tid of new Set([...on, ...followers.map((m) => m.id)])) {
        const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`content-plan:${l.id}:${tid}`, new Date().toISOString()]);
        if (won.rows.length) await addTeamNotification(tid, `📝 No content plan yet for the ${packageName(l.event_type)} in ${placeOf(l)} on ${l.date} (3 days away). Open it in All events to plan it.`);
      }
    }
    const content = await contentRows([...new Set(rows.map((r) => r.lead_id))]);
    for (const r of rows) {
      if (r.date < CONTENT_START) continue;
      const day = Math.round((new Date(today + "T00:00:00Z") - new Date(r.date + "T00:00:00Z")) / 86400000);
      if (!CONTENT_REMIND_DAYS.includes(day)) continue;
      const v = contentView(content[r.lead_id]);
      if (!v.open) continue;
      const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`content:${r.lead_id}:${r.team_id}:${day}`, new Date().toISOString()]);
      if (!won.rows.length) continue;
      await addTeamNotification(r.team_id, `📸 Still to do for ${await artistEventPhrase(r.lead_id)} (${r.date}): ${v.steps.filter((s) => !s.done).map((s) => s.label).join(", ")}. Tick them off in the app as you go.`);
    }
  } catch (err) { console.error("sendContentReminders failed (not fatal):", err.message); }
}

app.get("/api/team/:id/salary", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name, kind, access, own_room FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  await syncSalaries(m.id);
  const plans = await salaryPlansAll(m.id);
  const pd = payDayOf(m.id), today = todayIST();
  const months = (await pool.query("SELECT id, notes AS month, head, amount, paid, paid_amount, payment_date FROM expenses WHERE team_id = $1 AND category = 'salary' ORDER BY notes DESC LIMIT 24", [m.id])).rows
    .map((x) => ({ ...x, label: salaryMonthLabel(x.month, pd), due: salaryDue({ notes: x.month }, today, m.id) }));
  const cur = salaryPeriod(salaryKeyOf(today, pd), pd);
  res.json({ name: m.name, kind: m.kind, access: accessOf(m), ownRoom: !!m.own_room, today, plans, months, payDay: pd, currentPeriod: { ...cur, label: salaryMonthLabel(salaryKeyOf(today, pd), pd) } });
});
app.post("/api/team/:id/salary", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  const model = req.body.model === "fixed_event" ? "fixed_event" : "fixed";
  const monthly = Math.round(Number(req.body.monthly)), perEvent = model === "fixed_event" ? Math.round(Number(req.body.perEvent)) : 0;
  const fromRaw = String(req.body.from || "");
  const from = /^\d{4}-\d{2}$/.test(fromRaw) ? fromRaw + "-01" : fromRaw;
  if (!isDayString(from)) return res.status(400).json({ error: "Pick the date this applies from (their joining date for the first one)." });
  if (!Number.isFinite(monthly) || monthly < 0 || monthly > 10000000) return res.status(400).json({ error: "Enter the monthly salary." });
  if (model === "fixed_event" && (!Number.isFinite(perEvent) || perEvent <= 0)) return res.status(400).json({ error: "Enter the amount for a local event." });
  const outRaw = String(req.body.perEventOut ?? "").replace(/[^\d]/g, "");
  const perEventOut = model === "fixed_event" && outRaw ? Math.round(Number(outRaw)) : null;
  const note = cleanText(req.body.note, 200) || null;
  await pool.query("DELETE FROM salary_plans WHERE team_id = $1 AND LEFT(effective_from, 7) = $2", [m.id, from.slice(0, 7)]);
  await pool.query("INSERT INTO salary_plans (id, team_id, model, monthly, per_event, per_event_out, effective_from, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$10,$6,$7,$8,$9)",
    [uuid(), m.id, model, monthly, perEvent, from, note, await actorName(req.user), new Date().toISOString(), perEventOut]);
  await syncSalaries(m.id);
  logActivity(req, `Salary plan for ${m.name} from ${from}: ₹${monthly.toLocaleString("en-IN")} a month${model === "fixed_event" ? ` + ₹${perEvent.toLocaleString("en-IN")} per local event${perEventOut ? `, ₹${perEventOut.toLocaleString("en-IN")} outstation` : ""}` : ""}`, null);
  res.status(201).json({ ok: true });
});
app.post("/api/team/:id/pay-day", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  const pd = Math.round(Number(req.body.payDay));
  if (!(pd >= 1 && pd <= 28)) return res.status(400).json({ error: "Pick a day from 1 to 28." });
  await pool.query("UPDATE team SET pay_day = $1 WHERE id = $2", [pd === 1 ? null : pd, m.id]);
  await loadPayDays();
  await syncSalaries(m.id);
  logActivity(req, `Pay cycle for ${m.name}: ${pd === 1 ? "calendar month" : `${pd}th to ${pd - 1}th`}`, null);
  res.json({ ok: true, payDay: pd });
});
app.delete("/api/team/:id/salary/:planId", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM salary_plans WHERE id = $1 AND team_id = $2", [req.params.planId, req.params.id]);
  const left = (await pool.query("SELECT 1 FROM salary_plans WHERE team_id = $1 LIMIT 1", [req.params.id])).rows.length;
  if (left) await syncSalaries(req.params.id);
  else await pool.query("DELETE FROM expenses WHERE team_id = $1 AND category = 'salary' AND paid = 0 AND COALESCE(paid_amount, 0) = 0 AND payout_id IS NULL", [req.params.id]);
  res.status(204).end();
});
// A Combo (Bhajan Jamming & Musical Pheras) is one booking but two shows for the artists: they're paid for both.
const showsFor = (eventType) => (eventType === "jam_pheras_both" ? 2 : 1);
const isDayString = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(new Date(s + "T00:00:00Z"));

// Money paid beyond what was owed stays with the payment it came from (team_payouts.extra) and clears the artist's
// next dues by itself: fees once the event is played, reimbursements once approved. So an artist either has dues or an
// advance, never both. Pass onlyIds to use the advance on particular items (e.g. an upcoming fee being paid early).
async function drawAdvance(client, teamId, onlyIds) {
  const pays = (await client.query("SELECT id, extra, paid_on, mode FROM team_payouts WHERE team_id = $1 AND extra > 0 ORDER BY paid_on ASC, created_at ASC FOR UPDATE", [teamId])).rows;
  if (!pays.length) return;
  const items = (await client.query(`SELECT e.id, e.amount, e.paid_amount FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id
    WHERE e.team_id = $1 AND e.approved = 1 AND e.paid = 0 AND e.withheld_by IS NULL AND e.category IN ('artist_fee', 'reimbursement', 'salary')
      AND (l.id IS NULL OR l.stage <> 'Cancelled')
      AND (${onlyIds ? "e.id = ANY($2::text[])" : "e.category = 'reimbursement' OR l.date IS NULL OR l.date < $2 OR l.stage = 'Completed'"})
    ORDER BY (e.category = 'artist_fee'), l.date ASC NULLS LAST, e.created_at ASC FOR UPDATE OF e`, [teamId, onlyIds || todayIST()])).rows;
  for (const e of items) {
    let left = Number(e.amount) - Number(e.paid_amount || 0);
    for (const p of pays) {
      const take = Math.min(left, Number(p.extra));
      if (take <= 0) continue;
      left -= take; p.extra = Number(p.extra) - take;
      await client.query("UPDATE team_payouts SET extra = extra - $1 WHERE id = $2", [take, p.id]);
      await client.query(`INSERT INTO team_payout_items (payout_id, expense_id, amount) VALUES ($1,$2,$3)
        ON CONFLICT (payout_id, expense_id) DO UPDATE SET amount = team_payout_items.amount + EXCLUDED.amount`, [p.id, e.id, take]);
      await client.query(`UPDATE expenses SET paid_amount = paid_amount + $1, payout_id = $2, paid = CASE WHEN $3::boolean THEN 1 ELSE 0 END,
        payment_date = CASE WHEN $3::boolean THEN $4 ELSE payment_date END, payment_mode = CASE WHEN $3::boolean THEN $5 ELSE payment_mode END WHERE id = $6`, [take, p.id, left <= 0, p.paid_on, p.mode, e.id]);
    }
  }
}
async function applyAdvances(teamId) {
  const ids = (await pool.query("SELECT DISTINCT team_id FROM team_payouts WHERE extra > 0 AND ($1::text IS NULL OR team_id = $1)", [teamId || null])).rows.map((r) => r.team_id);
  for (const id of ids) {
    const client = await pool.connect();
    try { await client.query("BEGIN"); await drawAdvance(client, id); await client.query("COMMIT"); }
    catch (err) { await client.query("ROLLBACK").catch(() => {}); console.error("Applying an artist's advance failed:", err.message); }
    finally { client.release(); }
  }
}
const advanceOf = async (teamId) => (await pool.query("SELECT COALESCE(SUM(extra), 0)::int AS n FROM team_payouts WHERE team_id = $1", [teamId])).rows[0].n;

app.get("/api/team-pay", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  await syncSalaries();
  await applyAdvances();
  const today = todayIST();
  const founders = new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  const [members, rows, payouts, missing, history, pendingApprovals] = await Promise.all([
    pool.query("SELECT id, name, phone, kind, base_city, local_fee, outstation_fee FROM team").then((r) => r.rows),
    pool.query(`
      SELECT e.id, e.team_id, e.category, e.head, e.amount, e.paid, e.paid_amount, e.payment_date, e.payment_mode, e.payout_id, e.member_received, e.notes,
        (SELECT p.id FROM payments p WHERE p.expense_id = e.id LIMIT 1) AS billed_payment,
        l.id AS lead_id, l.date, l.city, l.venue, l.stage, l.event_type
      FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id
      WHERE e.team_id IS NOT NULL AND e.approved = 1 AND e.category IN ('artist_fee', 'reimbursement', 'salary')
        AND (l.id IS NULL OR l.stage <> 'Cancelled' OR e.paid = 1) AND e.withheld_by IS NULL
      ORDER BY l.date ASC NULLS LAST, e.created_at ASC`).then((r) => r.rows),
    pool.query(`SELECT p.*, COALESCE((SELECT json_agg(json_build_object('expenseId', i.expense_id, 'amount', i.amount)) FROM team_payout_items i WHERE i.payout_id = p.id), '[]') AS covers
      FROM team_payouts p ORDER BY paid_on DESC, created_at DESC`).then((r) => r.rows),
    pool.query(`
      SELECT ea.lead_id, ea.team_id, ea.status, l.name AS lead_name, l.date, l.city, l.venue, l.event_type
      FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
      WHERE ea.status <> 'declined' AND l.stage IN ('Confirmed', 'Completed')
        AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.lead_id = ea.lead_id AND e.team_id = ea.team_id AND e.category = 'artist_fee')
      ORDER BY l.date ASC`).then((r) => r.rows),
    pool.query("SELECT team_id, local_fee, outstation_fee, effective_from FROM team_fee_history ORDER BY effective_from DESC, created_at DESC").then((r) => r.rows),
    pool.query("SELECT COUNT(*)::int AS n FROM expenses WHERE category = 'reimbursement' AND approved = 0 AND denied_at IS NULL").then((r) => r.rows[0].n),
  ]);
  const byId = Object.fromEntries(members.map((m) => [m.id, m]));
  // The rate in force on the event's date: local when the event is in the artist's base city.
  const suggestedFee = (teamId, date, city, eventType) => {
    const m = byId[teamId];
    if (!m) return null;
    const rate = history.find((h) => h.team_id === teamId && (!date || h.effective_from <= date)) || m;
    const local = m.base_city && city && m.base_city.trim().toLowerCase() === city.trim().toLowerCase();
    const one = local ? rate.local_fee : rate.outstation_fee;
    return one ? Number(one) * showsFor(eventType) : null;
  };
  const artists = {};
  const artistOf = (teamId) => (artists[teamId] ||= {
    id: teamId, name: byId[teamId]?.name || "Unknown", phone: byId[teamId]?.phone || "", kind: byId[teamId]?.kind || "",
    owedNow: 0, advance: 0, upcoming: 0, paidTotal: 0, items: [], payouts: [],
  });
  for (const r of rows) {
    const due = r.category === "salary" ? salaryDue(r, today) : r.category === "reimbursement" || !r.date || r.date < today || r.stage === "Completed";
    const a = artistOf(r.team_id);
    const amount = Number(r.amount);
    const paidAmount = r.paid ? amount : Math.min(amount, Number(r.paid_amount || 0));
    const left = amount - paidAmount;
    a.items.push({
      id: r.id, kind: r.category === "salary" ? "salary" : r.category === "reimbursement" ? (/^Amount owed/.test(r.head || "") ? "due" : /^Bonus/.test(r.head || "") ? "bonus" : "reimbursement") : "fee", amount, paid: !!r.paid, paidAmount, left, billed: !!r.billed_payment,
      paymentDate: r.payment_date, mode: r.payment_mode, payoutId: r.payout_id, confirmed: !!r.member_received,
      leadId: r.lead_id, place: r.lead_id ? placeOf(r) : "General", date: r.date, eventType: r.event_type, shows: r.category === "artist_fee" ? showsFor(r.event_type) : 1, stage: r.stage, due, notes: r.notes,
      ...(r.category === "salary" ? { salaryPart: (/\(([^)]*days)\)/.exec(r.head || "") || [])[1] || "", salaryLabel: salaryMonthLabel(r.notes, payDayOf(r.team_id)) } : {}),
    });
    a.paidTotal += paidAmount;
    if (left > 0) { if (due) a.owedNow += left; else a.upcoming += left; }
  }
  // Each artist's own played events (on the line-up, not declined) — for tying an amount owed to one of them.
  const played = (await pool.query(`SELECT ea.team_id, l.id, l.name, l.date FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
    WHERE ea.status <> 'declined' AND l.stage IN ('Confirmed', 'Completed') AND l.date <= $1 ORDER BY l.date DESC`, [today])).rows;
  for (const e of played) if (artists[e.team_id]) (artists[e.team_id].events ||= []).push({ leadId: e.id, name: e.name, date: e.date });
  // An advance pulls the balance below zero: owedNow is negative by what the artist is holding.
  for (const p of payouts) { const a = artistOf(p.team_id), x = Number(p.extra || 0); a.advance += x; a.owedNow -= x; a.paidTotal += x; }
  for (const p of payouts) artistOf(p.team_id).payouts.push({ id: p.id, extra: Number(p.extra || 0), extraTotal: Number(p.extra_total || 0), amount: Number(p.amount), paidOn: p.paid_on, mode: p.mode, reference: p.reference, note: p.note, createdBy: p.created_by, covers: (p.covers || []).map((c) => ({ expenseId: c.expenseId, amount: Number(c.amount) })) });
  const plans = await salaryPlansAll();
  const needsFee = missing.filter((r) => !founders.has(r.team_id) && !(byId[r.team_id]?.kind === "social" && (salaryPlanOn(plans, r.team_id, r.date) || {}).model !== "fixed_event")).map((r) => ({
    leadId: r.lead_id, teamId: r.team_id, artist: byId[r.team_id]?.name || "Unknown", leadName: r.lead_name, place: placeOf(r),
    date: r.date, eventType: r.event_type, shows: showsFor(r.event_type), suggested: byId[r.team_id]?.kind === "social" ? (salPerEventFor(salaryPlanOn(plans, r.team_id, r.date), byId[r.team_id], r.city) || null) : suggestedFee(r.team_id, r.date, r.city, r.event_type),
  }));
  res.json({ today, modes: TEAM_PAY_MODES, founders: [...founders], artists: Object.values(artists).sort((x, y) => y.owedNow - x.owedNow || y.upcoming - x.upcoming || x.name.localeCompare(y.name)), needsFee, pendingApprovals });
});

// Money owed to an artist that isn't a fee on a current line-up or a claim — e.g. old dues from before the CRM, or an
// event they weren't listed on. Owed right away (shows with their other dues) and paid like anything else.
app.post("/api/team-pay/dues", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { teamId } = req.body;
  const amount = Math.round(Number(req.body.amount));
  const what = cleanText(req.body.what, 200);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Enter the amount owed." });
  if (!what) return res.status(400).json({ error: "Say what it's for — e.g. dues from the March event." });
  const m = (await pool.query("SELECT name FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m) return res.status(404).json({ error: "Artist not found" });
  const leadId = req.body.leadId ? String(req.body.leadId) : null;
  if (leadId && !(await pool.query("SELECT 1 FROM leads WHERE id = $1", [leadId])).rows.length) return res.status(400).json({ error: "That event wasn't found." });
  const id = uuid();
  await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
    VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 1, $8)`, [id, leadId, teamId, `Amount owed — ${m.name}`, amount, what, new Date().toISOString(), await actorName(req.user)]);
  logActivity(req, `Added an amount owed to ${m.name}: ₹${amount.toLocaleString("en-IN")} — ${what}`, leadId);
  res.status(201).json({ id });
});

// A bonus for an artist on an event: an expense of that event, and on the artist's ledger. It's a gesture handed over
// there and then, not part of any fee, so it is always recorded as paid on the day: credit and debit together, the
// balance (and any advance) never moves.
app.post("/api/team-pay/bonus", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const teamId = String(req.body.teamId || ""), leadId = String(req.body.leadId || "");
  const amount = Math.round(Number(req.body.amount)), note = cleanText(req.body.note, 200), paidNow = true;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return res.status(400).json({ error: "Enter the bonus amount." });
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [teamId])).rows[0];
  if (!m) return res.status(404).json({ error: "Artist not found" });
  const lead = (await pool.query("SELECT id, name, venue, city, date, stage FROM leads WHERE id = $1", [leadId])).rows[0];
  if (!lead) return res.status(400).json({ error: "Pick the event the bonus is for." });
  const paidOn = String(req.body.paidOn || todayIST()), mode = TEAM_PAY_MODES.includes(req.body.mode) ? req.body.mode : null;
  if (paidNow && !mode) return res.status(400).json({ error: "Choose how it was paid." });
  if (paidNow && (!isDayString(paidOn) || paidOn > todayIST())) return res.status(400).json({ error: "Pick the date it was paid (today or earlier)." });
  const id = uuid(), now = new Date().toISOString(), by = await actorName(req.user);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
      VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 1, $8)`, [id, lead.id, m.id, `Bonus — ${m.name}`, amount, note || null, now, by]);
    if (paidNow) {
      const payoutId = uuid();
      await client.query("INSERT INTO team_payouts (id, team_id, amount, paid_on, mode, reference, note, created_by, created_at, extra, extra_total) VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,0,0)",
        [payoutId, m.id, amount, paidOn, mode, "Bonus", by, now]);
      await client.query("UPDATE team_payouts SET account_id = $1 WHERE id = $2", [await validPayAccount(req.body.accountId), payoutId]);
      await client.query("INSERT INTO team_payout_items (payout_id, expense_id, amount) VALUES ($1,$2,$3)", [payoutId, id, amount]);
      await client.query("UPDATE expenses SET paid = 1, paid_amount = $1, payout_id = $2, payment_date = $3, payment_mode = $4 WHERE id = $5", [amount, payoutId, paidOn, mode, id]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Bonus failed:", err.message);
    return res.status(500).json({ error: "Couldn't save the bonus. Nothing was changed — please try again." });
  } finally { client.release(); }
  res.status(201).json({ id });
  const place = placeOf(lead);
  addTeamNotification(m.id, `🎁 Bonus: ₹${amount.toLocaleString("en-IN")} for ${place}${note ? ` — ${note}` : ""}. ${paidNow ? `Paid by ${mode} on ${paidOn}.` : "Added to what we owe you."} Thank you! 🎶`).catch(() => {});
  logActivity(req, `Bonus to ${m.name}: ₹${amount.toLocaleString("en-IN")}${note ? ` — ${note}` : ""}${paidNow ? ` (paid by ${mode})` : " (to pay)"}`, lead.id);
});

// Set a fee for an artist on an event that doesn't have one yet.
app.post("/api/team-pay/fees", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { leadId, teamId } = req.body;
  const amount = Math.round(Number(req.body.amount));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Enter the fee in rupees." });
  const a = (await pool.query("SELECT t.name FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = $1 AND ea.team_id = $2 AND ea.status <> 'declined'", [leadId, teamId])).rows[0];
  if (!a) return res.status(404).json({ error: "That artist isn't on this event's lineup." });
  const dup = (await pool.query("SELECT 1 FROM expenses WHERE lead_id = $1 AND team_id = $2 AND category = 'artist_fee'", [leadId, teamId])).rows[0];
  if (dup) return res.status(409).json({ error: "This artist already has a fee for this event." });
  const id = uuid();
  await pool.query("INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, created_at, category) VALUES ($1,$2,$3,$4,$5,0,$6,'artist_fee')",
    [id, leadId, teamId, `Artist fee — ${a.name}`, amount, new Date().toISOString()]);
  logActivity(req, `Set ${a.name}'s fee: ₹${amount.toLocaleString("en-IN")}`, leadId);
  res.status(201).json({ id });
});

// Pay an artist: any amount, taken off what they're owed. It clears the ticked items (or everything owed when
// none are ticked) in order — out-of-pocket reimbursements first, then fees, oldest event first; whatever's left
// stays due. Each item records how much of it this payment covered.
app.post("/api/team-pay/payouts", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const { teamId } = req.body;
  let ids = [...new Set(Array.isArray(req.body.expenseIds) ? req.body.expenseIds.map(String) : [])];
  // No list at all = everything owed; an empty list = nothing ticked, so the whole amount is extra.
  if (!Array.isArray(req.body.expenseIds)) ids = (await pool.query("SELECT id FROM expenses WHERE team_id = $1 AND approved = 1 AND paid = 0 AND withheld_by IS NULL AND category IN ('artist_fee', 'reimbursement', 'salary')", [teamId])).rows.map((r) => r.id);
  const paidOn = String(req.body.paidOn || todayIST());
  const mode = TEAM_PAY_MODES.includes(req.body.mode) ? req.body.mode : null;
  const reference = cleanText(req.body.reference, 80);
  const note = cleanText(req.body.note, 300);
  const typed = !(req.body.amount === undefined || req.body.amount === null || req.body.amount === "");
  if (ids.length > 200 || (!ids.length && !typed)) return res.status(400).json({ error: "Pick at least one item to pay." });
  if (!mode) return res.status(400).json({ error: "Choose how it was paid." });
  if (!isDayString(paidOn) || paidOn > todayIST()) return res.status(400).json({ error: "Pick the date it was paid (today or earlier)." });
  const member = (await pool.query("SELECT id, name FROM team WHERE id = $1", [teamId])).rows[0];
  if (!member) return res.status(404).json({ error: "Artist not found" });
  const client = await pool.connect();
  let payoutId, total, items, extra = 0;
  try {
    await client.query("BEGIN");
    // Unpaid before any advance is used, so an item the advance clears isn't mistaken for one already paid.
    const open = new Set(ids.length ? (await client.query("SELECT id FROM expenses WHERE id = ANY($1::text[]) AND paid = 0 FOR UPDATE", [ids])).rows.map((r) => r.id) : []);
    if (ids.length) await drawAdvance(client, teamId, ids); // an advance they already hold goes first
    items = (await client.query(`SELECT e.id, e.amount, e.paid_amount, e.team_id, e.paid, e.approved, e.category, e.lead_id, e.created_at, e.withheld_by, l.venue, l.city, l.date
      FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id WHERE e.id = ANY($1::text[]) FOR UPDATE OF e`, [ids])).rows;
    const bad = items.length !== ids.length || items.some((e) => e.team_id !== teamId || !open.has(e.id) || !e.approved || e.withheld_by || !["artist_fee", "reimbursement", "salary"].includes(e.category));
    if (bad) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Some of these were already paid or changed. Refresh and try again." });
    }
    const leftOf = (e) => Number(e.amount) - Number(e.paid_amount || 0);
    const owed = items.reduce((s, e) => s + leftOf(e), 0);
    const want = req.body.amount === undefined || req.body.amount === null || req.body.amount === "" ? owed : Math.round(Number(req.body.amount));
    if (!(want > 0)) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Enter the amount you're paying." }); }
    if (want > 10000000) { await client.query("ROLLBACK"); return res.status(400).json({ error: "That amount looks too large." }); }
    if (want > owed && !req.body.allowExtra) { await client.query("ROLLBACK"); return res.status(400).json({ error: `That's more than what's owed (₹${owed.toLocaleString("en-IN")}).` }); }
    const order = { reimbursement: 0, artist_fee: 1 };
    items.sort((x, y) => (order[x.category] - order[y.category]) || String(x.date || "9999").localeCompare(String(y.date || "9999")) || String(x.created_at).localeCompare(String(y.created_at)));
    extra = Math.max(0, want - owed);
    total = want;
    payoutId = uuid();
    await client.query("INSERT INTO team_payouts (id, team_id, amount, paid_on, mode, reference, note, created_by, created_at, extra, extra_total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)",
      [payoutId, teamId, total, paidOn, mode, reference, note, await actorName(req.user), new Date().toISOString(), extra]);
    await client.query("UPDATE team_payouts SET account_id = $1 WHERE id = $2", [await validPayAccount(req.body.accountId), payoutId]);
    let rest = want;
    const covered = [];
    for (const e of items) {
      if (rest <= 0) break;
      const take = Math.min(rest, leftOf(e));
      if (take <= 0) continue;
      rest -= take;
      const full = Number(e.paid_amount || 0) + take >= Number(e.amount);
      await client.query("INSERT INTO team_payout_items (payout_id, expense_id, amount) VALUES ($1,$2,$3)", [payoutId, e.id, take]);
      await client.query(`UPDATE expenses SET paid_amount = paid_amount + $1, paid = $2, payout_id = $3,
        payment_date = CASE WHEN $2 = 1 THEN $4 ELSE payment_date END, payment_mode = CASE WHEN $2 = 1 THEN $5 ELSE payment_mode END WHERE id = $6`,
        [take, full ? 1 : 0, payoutId, paidOn, mode, e.id]);
      covered.push(e);
    }
    items = covered;
    if (extra) await drawAdvance(client, teamId); // the extra clears anything else already due first
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Team Manager payout failed:", err.message);
    return res.status(500).json({ error: "Couldn't record the payment. Nothing was changed — please try again." });
  } finally { client.release(); }
  const stillOwed = (await pool.query("SELECT COALESCE(SUM(amount - paid_amount), 0)::int AS n FROM expenses WHERE team_id = $1 AND approved = 1 AND paid = 0 AND category IN ('artist_fee', 'reimbursement', 'salary')", [teamId])).rows[0].n;
  const advance = await advanceOf(teamId);
  res.status(201).json({ id: payoutId, amount: total, count: items.length, stillOwed, extra, advance });
  const places = [...new Set(items.filter((e) => e.lead_id).map((e) => placeOf(e)))];
  await addTeamNotification(teamId, `Payment sent: ₹${total.toLocaleString("en-IN")} by ${mode}${reference ? ` (ref ${reference})` : ""} for ${places.length ? places.slice(0, 3).join("; ") + (places.length > 3 ? ` and ${places.length - 3} more` : "") : items.length ? "your reimbursement" : "an advance"}.${advance ? ` ₹${advance.toLocaleString("en-IN")} is an advance, adjusted against your next dues.` : ""}`).catch(() => {});
  logActivity(req, `Paid ${member.name} ₹${total.toLocaleString("en-IN")} by ${mode} for ${items.length} item${items.length === 1 ? "" : "s"}${extra ? ` (₹${extra.toLocaleString("en-IN")} extra)` : ""}`, null);
});

// Correct a payment already recorded (no money moves). More than before: the difference clears anything else due, and the
// rest is an advance. Less: it comes off this payment's advance first, then what it covered, newest fee first — back to owed.
app.patch("/api/team-pay/payouts/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const fail = (status, error) => Object.assign(new Error(error), { status });
  const client = await pool.connect();
  let was, now;
  try {
    await client.query("BEGIN");
    was = (await client.query("SELECT p.*, t.name FROM team_payouts p JOIN team t ON t.id = p.team_id WHERE p.id = $1 FOR UPDATE OF p", [req.params.id])).rows[0];
    if (!was) throw fail(404, "Payment not found. It may have been undone.");
    const b = req.body || {}, given = (k) => b[k] !== undefined;
    now = {
      amount: given("amount") ? Math.round(Number(b.amount)) : Number(was.amount), paidOn: given("paidOn") ? String(b.paidOn || "") : was.paid_on,
      mode: given("mode") ? b.mode : was.mode, reference: given("reference") ? cleanText(b.reference, 80) : was.reference, note: given("note") ? cleanText(b.note, 300) : was.note,
    };
    if (!(now.amount > 0)) throw fail(400, "Enter the amount that was paid. To remove the payment, use Undo.");
    if (now.amount > 10000000) throw fail(400, "That amount looks too large.");
    if (!isDayString(now.paidOn) || now.paidOn > todayIST()) throw fail(400, "Pick the date it was paid (today or earlier).");
    if (now.mode !== was.mode && !TEAM_PAY_MODES.includes(now.mode)) throw fail(400, "Pick how it was paid.");
    if (given("was") && Number(b.was) !== Number(was.amount)) throw fail(409, "This payment has changed since you opened it. Refresh and try again.");
    const diff = now.amount - Number(was.amount);
    if (diff) {
      const items = (await client.query(`SELECT i.expense_id, i.amount, e.category FROM team_payout_items i JOIN expenses e ON e.id = i.expense_id LEFT JOIN leads l ON l.id = e.lead_id
        WHERE i.payout_id = $1 ORDER BY (e.category = 'artist_fee') DESC, l.date DESC NULLS FIRST, e.created_at DESC FOR UPDATE OF e`, [was.id])).rows;
      if (items.reduce((s, i) => s + Number(i.amount), 0) + Number(was.extra || 0) !== Number(was.amount)) throw fail(409, "This is an older payment whose amount can't be changed. Undo it and enter it again.");
      if (diff > 0) await client.query("UPDATE team_payouts SET extra = extra + $1 WHERE id = $2", [diff, was.id]);
      else {
        let cut = -diff;
        const fromExtra = Math.min(cut, Number(was.extra || 0));
        cut -= fromExtra;
        if (fromExtra) await client.query("UPDATE team_payouts SET extra = extra - $1, extra_total = GREATEST(0, extra_total - $1) WHERE id = $2", [fromExtra, was.id]);
        for (const i of items) {
          if (cut <= 0) break;
          const take = Math.min(cut, Number(i.amount));
          cut -= take;
          if (take === Number(i.amount)) await client.query("DELETE FROM team_payout_items WHERE payout_id = $1 AND expense_id = $2", [was.id, i.expense_id]);
          else await client.query("UPDATE team_payout_items SET amount = amount - $1 WHERE payout_id = $2 AND expense_id = $3", [take, was.id, i.expense_id]);
          await client.query(`UPDATE expenses SET paid_amount = GREATEST(0, paid_amount - $1), paid = 0, payment_date = NULL, payment_mode = NULL, member_received = 0, member_received_at = NULL,
            payout_id = (SELECT x.payout_id FROM team_payout_items x JOIN team_payouts tp ON tp.id = x.payout_id WHERE x.expense_id = $2 ORDER BY tp.paid_on DESC, tp.created_at DESC LIMIT 1) WHERE id = $2`, [take, i.expense_id]);
        }
      }
    }
    await client.query("UPDATE team_payouts SET amount = $1, paid_on = $2, mode = $3, reference = $4, note = $5 WHERE id = $6", [now.amount, now.paidOn, now.mode, now.reference, now.note, was.id]);
    await client.query("UPDATE expenses SET payment_date = $1, payment_mode = $2 WHERE payout_id = $3 AND paid = 1", [now.paidOn, now.mode, was.id]);
    if (diff > 0) {
      await drawAdvance(client, was.team_id);
      await client.query("UPDATE team_payouts SET extra_total = GREATEST(extra_total, extra) WHERE id = $1", [was.id]); // only what stayed as an advance counts as extra
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error("Team Manager edit failed:", err.message);
    return res.status(500).json({ error: "Couldn't save the change. Nothing was changed — please try again." });
  } finally { client.release(); }
  await applyAdvances(was.team_id);
  res.json({ ok: true });
  const rs = (n) => "₹" + Number(n).toLocaleString("en-IN");
  const what = [Number(was.amount) !== now.amount && `${rs(was.amount)} → ${rs(now.amount)}`, was.paid_on !== now.paidOn && `date ${was.paid_on} → ${now.paidOn}`, was.mode !== now.mode && `${was.mode || "—"} → ${now.mode}`,
    (was.reference || "") !== (now.reference || "") && "reference", (was.note || "") !== (now.note || "") && "note"].filter(Boolean);
  if (what.length) logActivity(req, `Corrected a payment to ${was.name} (${rs(now.amount)}, ${now.paidOn}): ${what.join(", ")}`, null);
});

// Undo a payout: everything it covered goes back to unpaid.
app.delete("/api/team-pay/payouts/:id", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const p = (await pool.query("SELECT p.*, t.name FROM team_payouts p JOIN team t ON t.id = p.team_id WHERE p.id = $1", [req.params.id])).rows[0];
  if (!p) return res.status(404).json({ error: "Payment not found" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const covered = (await client.query("SELECT expense_id, amount FROM team_payout_items WHERE payout_id = $1", [p.id])).rows;
    for (const c of covered) {
      await client.query(`UPDATE expenses SET paid_amount = GREATEST(0, paid_amount - $1), paid = 0, payment_date = NULL, payment_mode = NULL, member_received = 0, member_received_at = NULL,
        payout_id = (SELECT i.payout_id FROM team_payout_items i JOIN team_payouts tp ON tp.id = i.payout_id WHERE i.expense_id = $2 AND i.payout_id <> $3 ORDER BY tp.paid_on DESC, tp.created_at DESC LIMIT 1)
        WHERE id = $2`, [c.amount, c.expense_id, p.id]);
    }
    // Older payments recorded before part payments existed have no item rows.
    await client.query("UPDATE expenses SET paid = 0, paid_amount = 0, payment_date = NULL, payment_mode = NULL, payout_id = NULL, member_received = 0, member_received_at = NULL WHERE payout_id = $1", [p.id]);
    await client.query("DELETE FROM team_payouts WHERE id = $1", [p.id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Team Manager undo failed:", err.message);
    return res.status(500).json({ error: "Couldn't undo the payment. Nothing was changed — please try again." });
  } finally { client.release(); }
  await applyAdvances(p.team_id); // another payment's advance may cover what's owed again
  res.status(204).end();
  logActivity(req, `Undid a payment to ${p.name}: ₹${Number(p.amount).toLocaleString("en-IN")} (${p.paid_on})`, null);
});

// ---------- Tasks ----------
app.get("/api/my/tasks", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json([]);
  const { rows } = await pool.query(
    "SELECT * FROM tasks WHERE assigned_to = $1 ORDER BY done ASC, due_date ASC",
    [req.user.team_id]
  );
  res.json(rows);
});

app.get("/api/tasks", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM tasks ORDER BY done ASC, due_date ASC");
  // Task titles can mention deals — without the Tasks section you only see your own.
  res.json(userHasSection(req.user, "tasks") ? rows : rows.filter((t) => req.user.team_id && t.assigned_to === req.user.team_id));
});

app.post("/api/tasks", requireAuth, async (req, res) => {
  const { leadId, title, dueDate, assignedTo } = req.body;
  if (!title) return res.status(400).json({ error: "title is required" });
  const id = uuid();
  await pool.query(`
    INSERT INTO tasks (id, lead_id, title, due_date, assigned_to, done, created_at)
    VALUES ($1, $2, $3, $4, $5, 0, $6)
  `, [id, leadId || null, title, dueDate || null, assignedTo || null, new Date().toISOString()]);
  res.status(201).json((await pool.query("SELECT * FROM tasks WHERE id = $1", [id])).rows[0]);
});

app.patch("/api/tasks/:id", requireAuth, async (req, res) => {
  const task = (await pool.query("SELECT * FROM tasks WHERE id = $1", [req.params.id])).rows[0];
  if (!task) return res.status(404).json({ error: "Task not found" });
  if (req.user.access_level === "performer") {
    if (task.assigned_to !== req.user.team_id) return res.status(403).json({ error: "Not your task" });
    if (req.body.done === undefined || Object.keys(req.body).length > 1) {
      return res.status(403).json({ error: "You can only mark your own tasks done/not done" });
    }
  }
  const fields = { done: "done", title: "title", due_date: "dueDate", assigned_to: "assignedTo" };
  const updates = [];
  const values = [];
  Object.entries(fields).forEach(([col, key]) => {
    if (req.body[key] !== undefined) {
      values.push(col === "done" ? (req.body[key] ? 1 : 0) : req.body[key]);
      updates.push(`${col} = $${values.length}`);
    }
  });
  if (updates.length === 0) return res.status(400).json({ error: "Nothing to update" });
  values.push(req.params.id);
  await pool.query(`UPDATE tasks SET ${updates.join(", ")} WHERE id = $${values.length}`, values);
  res.json((await pool.query("SELECT * FROM tasks WHERE id = $1", [req.params.id])).rows[0]);
});

app.delete("/api/tasks/:id", requireAuth, requireSection("tasks"), async (req, res) => {
  await pool.query("DELETE FROM tasks WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// ---------- Documents ----------
// File bytes live in Postgres (bytea), not on disk — see the memory-storage
// note above. List/attach queries deliberately exclude file_data so listing
// documents doesn't ship megabytes of base64 on every page load; the actual
// bytes are only read out in the dedicated /file route below.
const DOC_LIST_COLUMNS = "id, lead_id, original_name, notes, uploaded_at, travel_leg_id";

app.get("/api/documents", requireAuth, async (req, res) => {
  const { leadId } = req.query;
  const { rows: allRows } = leadId
    ? await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents WHERE lead_id = $1 ORDER BY uploaded_at DESC`, [leadId])
    : await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents ORDER BY uploaded_at DESC`);
  // Invoices, quotes, contracts etc. live here too — anyone without Documents/Leads
  // access (e.g. a manager) only sees riders, which is all they need to forward.
  const fullAccess = userHasSection(req.user, "documents") || userHasSection(req.user, "leads");
  const rows = fullAccess ? allRows : allRows.filter((d) => /rider/i.test(d.notes || ""));
  res.json(rows.map((d) => ({ ...d, url: `/api/documents/${d.id}/file` })));
});

// Deliberately public (no requireAuth) — this is the link sent to clients over
// WhatsApp, who have no session with the app. Same security model as the old
// disk-based /uploads/:storedName route: unguessable UUID, not indexed anywhere.
app.get("/api/documents/:id/file", async (req, res) => {
  const doc = (await pool.query("SELECT original_name, mime_type, file_data FROM documents WHERE id = $1", [req.params.id])).rows[0];
  if (!doc || !doc.file_data) return res.status(404).send("File not found");
  const safe = /^(application\/pdf|image\/(png|jpe?g|webp|gif|heic|heif)|text\/plain)$/i.test(doc.mime_type || "");
  res.setHeader("Content-Type", doc.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `${safe ? "inline" : "attachment"}; filename="${encodeURIComponent(doc.original_name)}"`);
  res.send(doc.file_data);
});

app.post("/api/documents", requireAuth, requireAnySection(["documents", "leads"]), upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const id = uuid();
  await pool.query(`
    INSERT INTO documents (id, lead_id, original_name, notes, uploaded_at, mime_type, file_data)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [id, req.body.leadId || null, req.file.originalname, req.body.notes || null, new Date().toISOString(), req.file.mimetype, req.file.buffer]);
  const doc = (await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents WHERE id = $1`, [id])).rows[0];
  res.status(201).json({ ...doc, url: `/api/documents/${doc.id}/file` });
  let leadName = null;
  if (req.body.leadId) {
    const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [req.body.leadId])).rows[0];
    leadName = lead?.name;
  }
  logActivity(req, `Document uploaded${req.body.notes ? `: ${req.body.notes}` : ""}${leadName ? ` for ${leadName}` : ""} (${req.file.originalname})`, req.body.leadId || null);
});

// Deleting a file moves it to the bin for 30 days (who it was for, too), so it can be put back.
app.delete("/api/documents/:id", requireAuth, requireAnySection(["documents", "leads"]), async (req, res) => {
  const client = await pool.connect();
  let gone;
  try {
    await client.query("BEGIN");
    const d = (await client.query("SELECT * FROM documents WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
    if (d) {
      const people = (await client.query("SELECT team_id FROM ticket_people WHERE doc_id = $1", [d.id])).rows.map((r) => r.team_id);
      const { file_data, ...row } = d;
      await client.query(`INSERT INTO deleted_documents (id, row_json, file_data, people, lead_id, travel_leg_id, original_name, notes, deleted_at, deleted_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO UPDATE SET row_json = EXCLUDED.row_json, file_data = EXCLUDED.file_data, people = EXCLUDED.people, deleted_at = EXCLUDED.deleted_at, deleted_by = EXCLUDED.deleted_by`,
        [d.id, JSON.stringify(row), file_data, JSON.stringify(people), d.lead_id, d.travel_leg_id, d.original_name, d.notes, new Date().toISOString(), await actorName(req.user)]);
      await client.query("DELETE FROM documents WHERE id = $1", [d.id]);
      gone = d;
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Delete document failed:", err.message);
    return res.status(500).json({ error: "Couldn't delete it. Please try again." });
  } finally { client.release(); }
  if (gone && gone.travel_leg_id) await refreshLegBooking(gone.travel_leg_id);
  if (gone) logActivity(req, `Deleted ${gone.travel_leg_id ? "a ticket" : "a document"}: ${gone.original_name}`, gone.lead_id || null);
  res.status(204).end();
});
// Put a deleted file back where it was (as an event document if its journey has since been removed).
app.post("/api/documents/:id/restore", requireAuth, requireAnySection(["documents", "leads"]), async (req, res) => {
  const b = (await pool.query("SELECT * FROM deleted_documents WHERE id = $1", [req.params.id])).rows[0];
  if (!b) return res.status(404).json({ error: "This file is no longer in the bin (files are kept for 30 days)." });
  const row = b.row_json || {};
  const legOk = row.travel_leg_id && (await pool.query("SELECT 1 FROM travel_legs WHERE id = $1", [row.travel_leg_id])).rows.length;
  const leadOk = row.lead_id && (await pool.query("SELECT 1 FROM leads WHERE id = $1", [row.lead_id])).rows.length;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO documents SELECT * FROM jsonb_populate_record(NULL::documents, $1::jsonb) ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify({ ...row, travel_leg_id: legOk ? row.travel_leg_id : null, lead_id: leadOk ? row.lead_id : null })]);
    await client.query("UPDATE documents SET file_data = $1 WHERE id = $2", [b.file_data, b.id]);
    if (legOk) for (const t of JSON.parse(b.people || "[]")) await client.query("INSERT INTO ticket_people (doc_id, team_id) SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM team WHERE id = $2) ON CONFLICT DO NOTHING", [b.id, t]);
    await client.query("DELETE FROM deleted_documents WHERE id = $1", [b.id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Restore document failed:", err.message);
    return res.status(500).json({ error: "Couldn't put it back. Please try again." });
  } finally { client.release(); }
  if (legOk) await refreshLegBooking(row.travel_leg_id);
  logActivity(req, `Put back ${legOk ? "a ticket" : "a document"}: ${b.original_name}`, leadOk ? row.lead_id : null);
  res.json({ ok: true, asEventDocument: !!row.travel_leg_id && !legOk });
});
// The bin: files deleted in the last 30 days, for one event (its combo dates too) or all.
app.get("/api/deleted-documents", requireAuth, requireAnySection(["documents", "leads"]), async (req, res) => {
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const ids = req.query.leadId ? await comboLeadIds(String(req.query.leadId)) : null;
  const rows = (await pool.query(`SELECT d.id, d.original_name, d.notes, d.lead_id, d.travel_leg_id, d.deleted_at, d.deleted_by, l.name AS event, tl.mode, tl.from_city, tl.to_city, tl.departure_at
    FROM deleted_documents d LEFT JOIN leads l ON l.id = d.lead_id LEFT JOIN travel_legs tl ON tl.id = d.travel_leg_id
    WHERE d.deleted_at >= $1 AND ($2::text[] IS NULL OR d.lead_id = ANY($2)) ORDER BY d.deleted_at DESC LIMIT 100`, [since, ids])).rows;
  res.json(rows.map((r) => ({ id: r.id, name: r.original_name, notes: r.notes, event: r.event, deletedAt: r.deleted_at, deletedBy: r.deleted_by,
    journey: r.travel_leg_id ? (r.from_city ? `${r.mode ? r.mode[0].toUpperCase() + r.mode.slice(1) + " " : ""}${r.from_city} → ${r.to_city || "?"}${r.departure_at ? " · " + fmtWall(String(r.departure_at).slice(0, 10)) : ""}` : "a journey that was removed") : null })));
});

// Copies a document from the general library onto a specific event, without
// re-uploading — the bytes are duplicated into a new row (not just referenced),
// so deleting either copy later never breaks the other one.
app.post("/api/documents/:id/attach", requireAuth, requireAnySection(["documents", "leads"]), async (req, res) => {
  const source = (await pool.query("SELECT * FROM documents WHERE id = $1", [req.params.id])).rows[0];
  if (!source) return res.status(404).json({ error: "Document not found" });
  const { leadId } = req.body;
  if (!leadId) return res.status(400).json({ error: "leadId is required" });
  const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [leadId])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  if (!source.file_data) return res.status(500).json({ error: "This document's file is missing and can't be attached — try re-uploading it." });
  const id = uuid();
  await pool.query(`
    INSERT INTO documents (id, lead_id, original_name, notes, uploaded_at, mime_type, file_data)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [id, leadId, source.original_name, source.notes, new Date().toISOString(), source.mime_type, source.file_data]);
  const doc = (await pool.query(`SELECT ${DOC_LIST_COLUMNS} FROM documents WHERE id = $1`, [id])).rows[0];
  res.status(201).json({ ...doc, url: `/api/documents/${doc.id}/file` });
  logActivity(req, `Attached document "${source.notes || source.original_name}" to ${lead.name}`, leadId);
});

// ---------- Travel ID cards + client travel-share links ----------
// ID cards are admin-only and stored apart from `documents`. Clients never get a
// raw file URL: they get one expiring, revocable page (/trip/:token) that shows
// only the chosen team members' IDs plus the travel legs linked to that event.
const ID_DOC_MIMES = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;
const escHtml = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

app.get("/api/team/:id/id-docs", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT id, team_id, label, original_name, mime_type, uploaded_at FROM team_id_docs WHERE team_id = $1 ORDER BY uploaded_at ASC", [req.params.id]);
  res.json(rows.map((d) => ({ ...d, url: `/api/team-id-docs/${d.id}/file` })));
});
app.post("/api/team/:id/id-docs", requireAuth, requireAdmin, upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  if (!ID_DOC_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please upload a photo (JPG/PNG) or a PDF." });
  const member = (await pool.query("SELECT name FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!member) return res.status(404).json({ error: "Team member not found" });
  const id = uuid();
  await pool.query(
    "INSERT INTO team_id_docs (id, team_id, label, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [id, req.params.id, (req.body.label || "").trim() || null, req.file.originalname, req.file.mimetype, req.file.buffer, new Date().toISOString()]
  );
  logActivity(req, `Travel ID uploaded for ${member.name}${req.body.label ? ` (${req.body.label})` : ""}`, null);
  res.status(201).json({ id });
});
app.get("/api/team-id-docs/:docId/file", requireAuth, requireAdmin, async (req, res) => {
  const d = (await pool.query("SELECT original_name, mime_type, file_data FROM team_id_docs WHERE id = $1", [req.params.docId])).rows[0];
  if (!d || !d.file_data) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(d.file_data);
});
app.delete("/api/team-id-docs/:docId", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM team_id_docs WHERE id = $1", [req.params.docId]);
  res.status(204).end();
});

// Travellers on a share: team members plus guest musicians (picked from the Musicians
// database for this event). Guest ids look like "g:<temp_artist id>". Guests' IDs live on
// the musician record (or on the team record if they were promoted to Team later).
// Sex and age (on the given date, e.g. the event day) from a person's saved details, for booking tickets.
function sexAge(regDetails, onDate) {
  let d = {};
  try { d = typeof regDetails === "string" ? JSON.parse(regDetails || "{}") : (regDetails || {}); } catch (e) { d = {}; }
  const g = String(d.gender || "").trim();
  const sex = /^m/i.test(g) ? "Male" : /^f/i.test(g) ? "Female" : g && !/prefer|not/i.test(g) ? g[0].toUpperCase() + g.slice(1) : "";
  let age = null;
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(d.dob || "");
  if (b) {
    const on = /^\d{4}-\d{2}-\d{2}/.test(onDate || "") ? onDate.slice(0, 10) : new Date().toISOString().slice(0, 10);
    const [y, mo, da] = on.split("-").map(Number);
    age = y - Number(b[1]) - (mo < Number(b[2]) || (mo === Number(b[2]) && da < Number(b[3])) ? 1 : 0);
    if (!(age >= 0 && age < 110)) age = null;
  }
  return { sex, age };
}
const sexAgeText = (x) => [x.sex, x.age != null ? `${x.age} yrs` : ""].filter(Boolean).join(", ");
async function loadTravellers(leadId, ids) {
  const leadIds = Array.isArray(leadId) ? leadId : [leadId]; // a combo passes all its dates
  let teamIds = ids.filter((x) => !String(x).startsWith("g:"));
  const guestIdsAll = ids.filter((x) => String(x).startsWith("g:")).map((x) => String(x).slice(2));
  // Old links may name guests that have since become normal team entries.
  const moved = guestIdsAll.length ? (await pool.query(
    "SELECT ea.team_id FROM temp_artists ta JOIN event_assignments ea ON ea.id = ta.migrated_assignment_id WHERE ta.id = ANY($1)", [guestIdsAll])).rows.map((r) => r.team_id) : [];
  teamIds = [...new Set([...teamIds, ...moved])];
  const guestIds = guestIdsAll;
  const team = teamIds.length ? (await pool.query("SELECT id, name, role, phone FROM team WHERE id = ANY($1) ORDER BY name ASC", [teamIds])).rows : [];
  const teamDocs = teamIds.length ? (await pool.query("SELECT id, team_id, label, original_name, mime_type FROM team_id_docs WHERE team_id = ANY($1) ORDER BY uploaded_at ASC", [teamIds])).rows : [];
  const guests = guestIds.length ? (await pool.query(
    `SELECT ta.id, ta.name, ta.description AS role, ta.phone, ta.musician_id, m.team_id AS musician_team_id
     FROM temp_artists ta JOIN musicians m ON m.id = ta.musician_id WHERE ta.lead_id = ANY($1) AND ta.id = ANY($2) AND ta.migrated_assignment_id IS NULL ORDER BY ta.name ASC`, [leadIds, guestIds])).rows : [];
  const mids = guests.map((g) => g.musician_id);
  const mteams = guests.map((g) => g.musician_team_id).filter(Boolean);
  const guestDocs = guests.length ? (await pool.query(
    "SELECT id, team_id, musician_id, label, original_name, mime_type FROM team_id_docs WHERE musician_id = ANY($1) OR team_id = ANY($2) ORDER BY uploaded_at ASC", [mids, mteams])).rows : [];
  return {
    team: team.map((t) => ({ ...t, docs: teamDocs.filter((d) => d.team_id === t.id) })),
    guests: guests.map((g) => ({ ...g, key: "g:" + g.id, docs: guestDocs.filter((d) => d.musician_id === g.musician_id || (g.musician_team_id && d.team_id === g.musician_team_id)) })),
  };
}
// Everything the "Send IDs & travel details" screen needs, in one call.
// Sex and date of birth, filled in from the "Send IDs & travel details" window (needed to book tickets).
app.patch("/api/team/:id/sex-dob", requireAuth, requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT reg_details FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Person not found" });
  let d = {}; try { d = JSON.parse(m.reg_details || "{}") || {}; } catch (e) { d = {}; }
  const g = String(req.body?.gender || "").trim(), dob = String(req.body?.dob || "").trim();
  if (g) { if (!["Male", "Female", "Other"].includes(g)) return res.status(400).json({ error: "Pick Male, Female or Other" }); d.gender = g; }
  if (dob) { if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > new Date().toISOString().slice(0, 10) || dob < "1920-01-01") return res.status(400).json({ error: "That date of birth doesn't look right" }); d.dob = dob; }
  if (!g && !dob) return res.status(400).json({ error: "Nothing to save" });
  await pool.query("UPDATE team SET reg_details = $1 WHERE id = $2", [JSON.stringify(d), req.params.id]);
  res.json({ ok: true });
});
app.get("/api/leads/:id/travel-share", requireAuth, requireAdmin, async (req, res) => {
  const leadId = req.params.id;
  const combo = await comboLeadIds(leadId); // a combo is one trip: everyone on any of its dates, every journey
  const [assignedAll, temps, legs, shares] = await Promise.all([
    pool.query(`SELECT team.id AS team_id, team.name, team.role, team.phone, team.reg_details, event_assignments.status
                FROM event_assignments JOIN team ON team.id = event_assignments.team_id
                WHERE event_assignments.lead_id = ANY($1) ORDER BY team.name ASC, (event_assignments.status = 'declined') ASC`, [combo]),
    pool.query("SELECT id, name, description, phone, musician_id FROM temp_artists WHERE lead_id = ANY($1) AND migrated_assignment_id IS NULL", [combo]),
    pool.query("SELECT id, lead_id, booked_by, mode, status, rooms, meals, stay_note, from_city, to_city, departure_at, arrival_at, preferred_service, travel_class, food_included, departure_time, arrival_time, group_id, trip_order, return_ticket FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1) ORDER BY departure_at ASC NULLS LAST, created_at ASC", [combo]),
    pool.query("SELECT token, team_ids, created_at, expires_at, revoked FROM travel_shares WHERE lead_id = ANY($1) ORDER BY created_at DESC", [combo]),
  ]);
  const assigned = { rows: [...new Map(assignedAll.rows.map((r) => [r.team_id, r])).values()] }; // one row a person (accepted wins over declined)
  const shareDate = (await pool.query("SELECT MIN(date) AS d FROM leads WHERE id = ANY($1)", [combo])).rows[0]?.d || null; // ages on the (first) event day
  const teamIds = assigned.rows.map((r) => r.team_id);
  const legIds = legs.rows.map((l) => l.id);
  const [ids, members] = await Promise.all([
    teamIds.length ? pool.query("SELECT id, team_id, label, original_name, mime_type FROM team_id_docs WHERE team_id = ANY($1) ORDER BY uploaded_at ASC", [teamIds]) : { rows: [] },
    legIds.length ? pool.query("SELECT leg_id, team_id FROM travel_leg_members WHERE leg_id = ANY($1)", [legIds]) : { rows: [] },
  ]);
  const ticketRows = legIds.length ? (await pool.query("SELECT id, original_name, travel_leg_id FROM documents WHERE travel_leg_id = ANY($1) ORDER BY uploaded_at ASC", [legIds])).rows : [];
  const guestRows = temps.rows.filter((t) => t.musician_id);
  const trav = guestRows.length ? await loadTravellers(combo, guestRows.map((t) => "g:" + t.id)) : { guests: [] };
  res.json({
    team: [
      ...prakritiFirst(assigned.rows).map((r) => ({
        teamId: r.team_id, name: r.name, role: r.role, phone: r.phone, status: r.status,
        ...sexAge(r.reg_details, shareDate),
        uploadBase: "team", uploadId: r.team_id,
        idDocs: ids.rows.filter((d) => d.team_id === r.team_id).map((d) => ({ ...d, url: `/api/team-id-docs/${d.id}/file` })),
      })),
      ...trav.guests.map((g) => ({
        teamId: g.key, name: g.name, role: g.role, phone: g.phone, status: "confirmed", guest: true,
        uploadBase: "musicians", uploadId: g.musician_id,
        idDocs: g.docs.map((d) => ({ ...d, url: `/api/team-id-docs/${d.id}/file` })),
      })),
    ],
    tempArtists: temps.rows.filter((t) => !t.musician_id).map((t) => t.name),
    stays: legs.rows.filter((l) => l.mode === "stay" && combo.includes(l.lead_id)).map((l) => ({ id: l.id, city: l.to_city || l.from_city, hotel: l.preferred_service, checkIn: l.departure_at, checkOut: l.arrival_at, status: l.status, rooms: l.rooms, meals: l.meals, note: l.stay_note, memberIds: members.rows.filter((m) => m.leg_id === l.id).map((m) => m.team_id) })),
    legs: orderLegs(legs.rows.filter((l) => l.mode !== "stay")).map((l) => ({ ...l, bookedElsewhere: !combo.includes(l.lead_id) || ["other", "tol", "artist"].includes(l.booked_by), bookedByTol: l.booked_by === "tol" && combo.includes(l.lead_id), memberIds: members.rows.filter((m) => m.leg_id === l.id).map((m) => m.team_id), tickets: ticketRows.filter((t) => t.travel_leg_id === l.id).map((t) => ({ id: t.id, name: t.original_name })) })),
    shares: shares.rows.map((s) => ({ token: s.token, teamIds: JSON.parse(s.team_ids || "[]"), createdAt: s.created_at, expiresAt: s.expires_at, revoked: !!s.revoked })),
    clientUnread: Number((await pool.query("SELECT (SELECT COUNT(*) FROM travel_share_messages WHERE lead_id = ANY($1) AND sender = 'client' AND read_by_team = 0) + (SELECT COUNT(*) FROM travel_share_files WHERE lead_id = ANY($1) AND read_by_team = 0) AS n", [combo])).rows[0].n),
  });
});
app.post("/api/leads/:id/travel-share", requireAuth, requireAdmin, async (req, res) => {
  const leadId = req.params.id;
  const allIds = Array.isArray(req.body.teamIds) ? [...new Set(req.body.teamIds.map(String))] : [];
  const teamIds = allIds.filter((x) => !x.startsWith("g:"));
  const guestIds = allIds.filter((x) => x.startsWith("g:")).map((x) => x.slice(2));
  if (allIds.length === 0) return res.status(400).json({ error: "Select at least one person." });
  const leadRow = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [leadId])).rows[0];
  if (!leadRow) return res.status(404).json({ error: "Event not found" });
  const lead = leadRow;
  // Only people actually assigned to this event (any date of a combo) can ever be included.
  const combo = await comboLeadIds(leadId);
  const ok = [...new Set((teamIds.length ? await pool.query("SELECT team_id FROM event_assignments WHERE lead_id = ANY($1) AND team_id = ANY($2)", [combo, teamIds]) : { rows: [] }).rows.map((r) => r.team_id))];
  const okGuests = guestIds.length ? (await pool.query("SELECT id FROM temp_artists WHERE lead_id = ANY($1) AND musician_id IS NOT NULL AND id = ANY($2)", [combo, guestIds])).rows : [];
  if (ok.length !== teamIds.length || okGuests.length !== guestIds.length) return res.status(400).json({ error: "Someone selected isn't assigned to this event." });
  const token = crypto.randomBytes(24).toString("base64url");
  const now = new Date();
  const expires = shareExpiryFor(leadRow.date, now);
  await pool.query("INSERT INTO travel_shares (token, lead_id, team_ids, created_at, expires_at, created_by, include_tickets, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [token, leadId, JSON.stringify(allIds), now.toISOString(), expires.toISOString(), req.user.username || null, req.body.includeTickets ? 1 : 0, String(req.body.note || "").trim().slice(0, 1000) || null]);
  logActivity(req, `Travel IDs & details link created for ${lead.name} (${allIds.length} traveller${allIds.length > 1 ? "s" : ""})`, leadId);
  res.status(201).json({ token, expiresAt: expires.toISOString() });
});
app.post("/api/travel-share/:token/revoke", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("UPDATE travel_shares SET revoked = 1 WHERE token = $1", [req.params.token]);
  res.json({ ok: true });
});

// A client link now stays open until the end of the event day (IST), so it can be used for
// follow-up messages and uploads. At least 3 days from now, so a link made close to the event still works.
function shareExpiryFor(eventDate, now = new Date()) {
  const min = new Date(now.getTime() + 3 * 86400000);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(eventDate || ""));
  if (!m) return new Date(now.getTime() + 15 * 86400000);
  const endOfEventDay = new Date(`${m[1]}T23:59:59+05:30`);
  return endOfEventDay > min ? endOfEventDay : min;
}
app.post("/api/travel-share/:token/extend", requireAuth, requireAdmin, async (req, res) => {
  const s = (await pool.query("SELECT travel_shares.token, leads.date FROM travel_shares JOIN leads ON leads.id = travel_shares.lead_id WHERE token = $1", [req.params.token])).rows[0];
  if (!s) return res.status(404).json({ error: "Link not found" });
  const exp = shareExpiryFor(s.date);
  await pool.query("UPDATE travel_shares SET expires_at = $1 WHERE token = $2", [exp.toISOString(), req.params.token]);
  res.json({ expiresAt: exp.toISOString() });
});

// ---- Client conversation + uploads on the link (public side needs only the live token) ----
const SHARE_FILE_MIMES = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf|application\/(msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document)|text\/plain)$/i;
const shareAttempts = new Map(); // ip+token -> timestamps
const shareRateOk = (key, max = 30) => {
  const now = Date.now();
  const list = (shareAttempts.get(key) || []).filter((t) => now - t < 3600000);
  if (list.length >= max) { shareAttempts.set(key, list); return false; }
  list.push(now); shareAttempts.set(key, list); return true;
};
const clientIp = (req) => String(req.headers["x-forwarded-for"] || req.ip).split(",")[0].trim();
// Put a client-uploaded file into the Travel plan: a copy becomes a ticket on that journey.
async function attachClientFileToLeg(fileId, legId, opts = {}) {
  const f = (await pool.query("SELECT * FROM travel_share_files WHERE id = $1", [fileId])).rows[0];
  if (!f) return { error: "File not found", status: 404 };
  const leg = (await pool.query("SELECT id, lead_id, arrival_at FROM travel_legs WHERE id = $1", [legId])).rows[0];
  if (!leg || !(await comboLeadIds(f.lead_id)).includes(leg.lead_id)) return { error: "That journey isn't part of this event.", status: 400 };
  const isReturnTrip = !!String(leg.arrival_at || "").trim();
  const dir = isReturnTrip && ["going", "return"].includes(opts.dir) ? opts.dir : null;
  const dirName = !isReturnTrip ? "" : dir === "going" ? "Going ticket — " : dir === "return" ? "Return ticket — " : opts.dir === "both" ? "Going + return ticket — " : "";
  const old = f.leg_id;
  if (f.document_id) await pool.query("DELETE FROM documents WHERE id = $1", [f.document_id]).catch(() => {});
  const docId = uuid();
  await pool.query("INSERT INTO documents (id, lead_id, travel_leg_id, original_name, notes, uploaded_at, mime_type, file_data, ticket_dir) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [docId, leg.lead_id, leg.id, dirName + f.original_name, `Uploaded by ${f.uploader_name || "client"} via travel link${f.label ? " \u2014 " + f.label : ""}`, new Date().toISOString(), f.mime_type, f.file_data, dir]);
  if (old && old !== leg.id) await refreshLegBooking(old);
  // The client ticked who the ticket is for: exactly those people (only ones on this journey). Otherwise guess from the file name.
  const onLeg = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = $1", [leg.id])).rows.map((r) => r.team_id);
  const chosen = (Array.isArray(opts.people) ? opts.people : []).map(String).filter((id) => onLeg.includes(id));
  if (chosen.length) {
    for (const t of chosen) await pool.query("INSERT INTO ticket_people (doc_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [docId, t]);
    await refreshLegBooking(leg.id);
  } else await assignNewTicket(docId, leg.id, f.original_name + " " + (f.label || ""));
  await pool.query("UPDATE travel_share_files SET leg_id = $1, document_id = $2 WHERE id = $3", [leg.id, docId, fileId]);
  return { ok: true };
}
const legTitle = (l) => `${l.mode ? l.mode[0].toUpperCase() + l.mode.slice(1) : "Travel"} \u00b7 ${l.from_city || "?"} \u2192 ${l.to_city || "?"}${l.departure_at ? " \u00b7 " + fmtWall(String(l.departure_at).slice(0, 10)) : ""}`;
// Dashboard alert (the flashing Notifications card) + activity-register line for anything the client does on their link.
// Callers pass already-escaped text; the dashboard renders these messages as HTML.
function notifyAdminOfClientActivity(message, leadId, activityText) {
  pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), message, new Date().toISOString()]).catch((e) => console.error("client-activity notification failed:", e.message));
  try { logActivity({ user: null }, activityText, leadId); } catch (e) { /* non-fatal */ }
}
async function threadFor(leadId) {
  const combo = await comboLeadIds(leadId); // a combo's dates share one conversation with the client
  const [messages, files] = await Promise.all([
    pool.query("SELECT id, sender, sender_name, body, created_at, read_by_team FROM travel_share_messages WHERE lead_id = ANY($1) ORDER BY created_at ASC", [combo]),
    pool.query("SELECT f.id, f.label, f.original_name, f.mime_type, f.uploader_name, f.uploaded_at, f.read_by_team, f.leg_id, f.document_id, l.mode AS leg_mode, l.from_city AS leg_from, l.to_city AS leg_to, l.departure_at AS leg_dep FROM travel_share_files f LEFT JOIN travel_legs l ON l.id = f.leg_id WHERE f.lead_id = ANY($1) ORDER BY f.uploaded_at ASC", [combo]),
  ]);
  return { messages: messages.rows, files: files.rows.map((f) => ({ ...f, leg_title: f.leg_id ? legTitle({ mode: f.leg_mode, from_city: f.leg_from, to_city: f.leg_to, departure_at: f.leg_dep }) : null })) };
}
// The client's side of the conversation + uploads. The same handlers serve the travel link (/trip/:token)
// and the client event page (/event/:token); `load` turns the token into { lead_id } or null.
function clientThreadRoutes(prefix, load, where) {
  app.get(`${prefix}/:token/thread`, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const s = await load(req.params.token);
    if (!s) return res.status(404).json({ error: "This link is no longer available." });
    const t = await threadFor(s.lead_id);
    res.json({
      messages: t.messages.map((m) => ({ id: m.id, from: m.sender, name: m.sender_name, body: m.body, at: m.created_at })),
      files: t.files.map((f) => ({ id: f.id, label: f.label, name: f.original_name, by: f.uploader_name, at: f.uploaded_at, journey: f.leg_title, url: `${prefix}/${encodeURIComponent(req.params.token)}/file/${f.id}` })),
    });
  });
  app.post(`${prefix}/:token/message`, async (req, res) => {
    const s = await load(req.params.token);
    if (!s) return res.status(404).json({ error: "This link is no longer available." });
    if (!shareRateOk("m:" + clientIp(req) + ":" + req.params.token)) return res.status(429).json({ error: "Too many messages — please try again later." });
    const body = String(req.body.body || "").trim().slice(0, 2000);
    const name = String(req.body.name || "").trim().slice(0, 80) || null;
    if (!body) return res.status(400).json({ error: "Write a message first." });
    await pool.query("INSERT INTO travel_share_messages (id, lead_id, share_token, sender, sender_name, body, created_at, read_by_team) VALUES ($1,$2,$3,'client',$4,$5,$6,0)",
      [uuid(), s.lead_id, req.params.token, name, body, new Date().toISOString()]);
    const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [s.lead_id])).rows[0];
    sendPushToAll("\ud83d\udcac Client message", `${lead ? lead.name : "Event"}${name ? " \u2014 " + name : ""}: ${body.slice(0, 90)}`, "/login", { adminOnly: true }).catch(() => {});
    notifyAdminOfClientActivity(`\ud83d\udcac Client message \u2014 ${escHtml(lead ? lead.name : "Event")}${name ? " (" + escHtml(name) + ")" : ""}: \u201c${escHtml(body.slice(0, 120))}${body.length > 120 ? "\u2026" : ""}\u201d`, s.lead_id, `Client message on ${where}: ${lead ? lead.name : ""}`);
    res.status(201).json({ ok: true });
  });
  app.post(`${prefix}/:token/upload`, (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "That file is over 15 MB — please send a smaller one." : "Upload failed." });
      next();
    });
  }, async (req, res) => {
    const s = await load(req.params.token);
    if (!s) return res.status(404).json({ error: "This link is no longer available." });
    if (!shareRateOk("u:" + clientIp(req) + ":" + req.params.token, 20)) return res.status(429).json({ error: "Too many uploads — please try again later." });
    if (!req.file) return res.status(400).json({ error: "Choose a file first." });
    if (!SHARE_FILE_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please upload a PDF, a photo (JPG/PNG) or a Word/text file." });
    const name = String(req.body.name || "").trim().slice(0, 80) || null;
    let label = String(req.body.label || "").trim().slice(0, 120) || null;
    // A ticket sent from a journey card: name it after the journey (and the way it covers), so the office sees exactly what came in.
    if (req.body.legId) {
      const lg = (await pool.query("SELECT mode, from_city, to_city, departure_at, arrival_at FROM travel_legs WHERE id = $1", [String(req.body.legId)])).rows[0];
      if (lg) {
        const d = String(req.body.dir || ""), ret = !!String(lg.arrival_at || "").trim();
        label = `${!ret ? "Ticket" : d === "return" ? "Return ticket" : d === "both" ? "Going + return ticket" : "Going ticket"} · ${legTitle(lg)}`.slice(0, 120);
      }
    }
    const fileId = uuid();
    await pool.query("INSERT INTO travel_share_files (id, lead_id, share_token, label, original_name, mime_type, file_data, uploader_name, uploaded_at, read_by_team) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0)",
      [fileId, s.lead_id, req.params.token, label, req.file.originalname, req.file.mimetype, req.file.buffer, name, new Date().toISOString()]);
    // If the client said which journey it is for (and it is one of this event's), it goes straight into the Travel plan as a ticket.
    const wantLeg = String(req.body.legId || "");
    let people = [];
    try { people = JSON.parse(String(req.body.people || "[]")); } catch (e) { people = []; }
    if (wantLeg) { try { await attachClientFileToLeg(fileId, wantLeg, { dir: String(req.body.dir || ""), people }); } catch (e) { console.error("attach client file:", e.message); } }
    const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [s.lead_id])).rows[0];
    sendPushToAll("\ud83d\udcce Client uploaded a file", `${lead ? lead.name : "Event"}: ${req.file.originalname}`, "/login", { adminOnly: true }).catch(() => {});
    notifyAdminOfClientActivity(`\ud83d\udcce Client uploaded \u201c${escHtml(label || req.file.originalname)}\u201d \u2014 ${escHtml(lead ? lead.name : "Event")}${name ? " (" + escHtml(name) + ")" : ""}`, s.lead_id, `Client uploaded a file on ${where}: ${lead ? lead.name : ""} \u2014 ${req.file.originalname}`);
    res.status(201).json({ ok: true });
  });
  app.get(`${prefix}/:token/file/:fileId`, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    const s = await load(req.params.token);
    if (!s) return res.status(404).send("Link no longer available");
    const d = (await pool.query("SELECT original_name, mime_type, file_data FROM travel_share_files WHERE id = $1 AND lead_id = $2", [req.params.fileId, s.lead_id])).rows[0];
    if (!d || !d.file_data) return res.status(404).send("File not found");
    res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
    res.send(d.file_data);
  });
}
clientThreadRoutes("/trip", (t) => loadTravelShare(t), "travel link");
clientThreadRoutes("/event", (t) => loadClientPage(t), "event page");

// Admin side of the same conversation
app.get("/api/leads/:id/client-thread", requireAuth, requireAdmin, async (req, res) => {
  const t = await threadFor(req.params.id);
  res.json({
    messages: t.messages.map((m) => ({ id: m.id, from: m.sender, name: m.sender_name, body: m.body, at: m.created_at, unread: m.sender === "client" && !m.read_by_team })),
    files: t.files.map((f) => ({ id: f.id, label: f.label, name: f.original_name, by: f.uploader_name, at: f.uploaded_at, unread: !f.read_by_team, legId: f.leg_id, journey: f.leg_title, inPlan: !!f.document_id, url: `/api/client-files/${f.id}/file` })),
  });
});
app.post("/api/leads/:id/client-thread/reply", requireAuth, requireAdmin, async (req, res) => {
  const body = String(req.body.body || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "Write a reply first." });
  await pool.query("INSERT INTO travel_share_messages (id, lead_id, share_token, sender, sender_name, body, created_at, read_by_team) VALUES ($1,$2,NULL,'team',$3,$4,$5,1)",
    [uuid(), req.params.id, "Together, Out Loud", body, new Date().toISOString()]);
  res.status(201).json({ ok: true });
});
app.post("/api/leads/:id/client-thread/read", requireAuth, requireAdmin, async (req, res) => {
  const combo = await comboLeadIds(req.params.id);
  await pool.query("UPDATE travel_share_messages SET read_by_team = 1 WHERE lead_id = ANY($1)", [combo]);
  await pool.query("UPDATE travel_share_files SET read_by_team = 1 WHERE lead_id = ANY($1)", [combo]);
  res.json({ ok: true });
});
app.get("/api/client-files/:fileId/file", requireAuth, requireAdmin, async (req, res) => {
  const d = (await pool.query("SELECT original_name, mime_type, file_data FROM travel_share_files WHERE id = $1", [req.params.fileId])).rows[0];
  if (!d || !d.file_data) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(d.file_data);
});
app.post("/api/client-files/:fileId/attach", requireAuth, requireAdmin, async (req, res) => {
  const r = await attachClientFileToLeg(req.params.fileId, String(req.body.legId || ""));
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true });
});
app.delete("/api/client-files/:fileId", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM travel_share_files WHERE id = $1", [req.params.fileId]);
  res.status(204).end();
});

async function loadTravelShare(token) {
  const s = (await pool.query("SELECT * FROM travel_shares WHERE token = $1", [token])).rows[0];
  if (!s || s.revoked || new Date(s.expires_at) < new Date()) return null;
  return s;
}
const fmtWall = (v) => {
  // Stored as a wall-clock string ("2026-10-20T14:30"); format without any timezone shifting.
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(v || "");
  if (!m) return v || "";
  const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][Number(m[2]) - 1];
  let out = `${Number(m[3])} ${mon} ${m[1]}`;
  if (m[4]) { const h = Number(m[4]); out += `, ${((h + 11) % 12) + 1}:${m[5]} ${h >= 12 ? "PM" : "AM"}`; }
  return out;
};
function clientHubHtml(token, legs = [], opts = {}) {
  const T = JSON.stringify(token);
  const BASE = JSON.stringify(opts.base || "/trip/" + encodeURIComponent(token));
  const legOpts = legs.map((l) => `<option value="${escHtml(l.id)}">${escHtml(legTitle(l))}</option>`).join("");
  return `<h2>${opts.title || "Send us your itinerary, tickets or a message"}</h2>
<div class="c">
  <div class="m" style="margin-bottom:8px">${opts.intro || "Booked the tickets? Upload them here (PDF or photo). You can also leave a message — we'll reply and it stays on this page."}</div>
  <input id="hubName" placeholder="Your name (optional)" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;margin-bottom:8px">
  <input id="hubLabel" placeholder="${opts.labelHint || "What is this? e.g. Train tickets Delhi → Pune"}" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;margin-bottom:8px">
  ${legOpts ? `<select id="hubLeg" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;margin-bottom:8px;background:#fff"><option value="">Which journey is this for? (optional)</option>${legOpts}</select>` : `<input type="hidden" id="hubLeg" value="">`}
  <input id="hubFile" type="file" accept="image/*,application/pdf,.doc,.docx,.txt" style="width:100%;margin-bottom:8px">
  <button id="hubUp" style="padding:11px 16px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:15px;cursor:pointer">⬆ Upload</button>
  <div id="hubUpMsg" class="m" style="margin-top:6px"></div>
</div>
<div class="c">
  <b>Messages</b>
  <div id="hubThread" style="margin-top:8px"></div>
  <textarea id="hubMsg" rows="3" placeholder="Write a message…" style="width:100%;box-sizing:border-box;padding:10px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;margin-top:8px"></textarea>
  <button id="hubSend" style="margin-top:8px;padding:11px 16px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:15px;cursor:pointer">Send message</button>
  <div id="hubMsgErr" class="m" style="margin-top:6px"></div>
</div>
<script>
(function(){
  var TOKEN=${T}, base=${BASE};
  var $=function(id){return document.getElementById(id)};
  try{var saved=localStorage.getItem("tolHubName"); if(saved) $("hubName").value=saved;}catch(e){}
  function fmt(iso){try{return new Date(iso).toLocaleString("en-IN",{day:"numeric",month:"short",hour:"numeric",minute:"2-digit"})}catch(e){return ""}}
  function el(tag,css,text){var e=document.createElement(tag); if(css) e.style.cssText=css; if(text!=null) e.textContent=text; return e;}
  function render(d){
    var box=$("hubThread"); box.textContent="";
    var items=[];
    d.messages.forEach(function(m){items.push({at:m.at,m:m})});
    d.files.forEach(function(f){items.push({at:f.at,f:f})});
    items.sort(function(a,b){return a.at<b.at?-1:1});
    if(!items.length){box.appendChild(el("div","color:#7A6A58;font-size:13px","Nothing yet."));return;}
    items.forEach(function(it){
      if(it.m){
        var mine=it.m.from==="client";
        var w=el("div","margin:6px 0;padding:8px 10px;border-radius:10px;font-size:15px;white-space:pre-wrap;"+(mine?"background:#FFF3DC;margin-left:24px":"background:#EEF4F1;margin-right:24px"));
        w.appendChild(el("div","font-size:12px;color:#7A6A58;margin-bottom:2px",(mine?(it.m.name||"You"):"Together, Out Loud")+" · "+fmt(it.m.at)));
        w.appendChild(document.createTextNode(it.m.body)); box.appendChild(w);
      } else {
        var f=it.f, w2=el("div","margin:6px 0;padding:8px 10px;border-radius:10px;font-size:14px;background:#FFF3DC;margin-left:24px");
        w2.appendChild(el("div","font-size:12px;color:#7A6A58;margin-bottom:2px",(f.by||"You")+" · "+fmt(f.at)));
        var a=el("a",null,"📎 "+(f.label||f.name)); a.href=f.url; a.target="_blank"; a.rel="noopener"; w2.appendChild(a);
        if(f.label) w2.appendChild(el("div","font-size:12px;color:#7A6A58",f.name));
        if(f.journey) w2.appendChild(el("div","font-size:12px;color:#2F6B3A","✓ Added to: "+f.journey));
        box.appendChild(w2);
      }
    });
  }
  function load(){fetch(base+"/thread").then(function(r){return r.json()}).then(render).catch(function(){});}
  load();
  setInterval(function(){ if(!document.hidden) load(); }, 8000);
  $("hubSend").onclick=function(){
    var body=$("hubMsg").value.trim(); if(!body) return;
    var name=$("hubName").value.trim(); try{localStorage.setItem("tolHubName",name)}catch(e){}
    $("hubSend").disabled=true; $("hubMsgErr").textContent="";
    fetch(base+"/message",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({body:body,name:name})})
      .then(function(r){return r.json().then(function(j){if(!r.ok) throw new Error(j.error||"Could not send");})})
      .then(function(){$("hubMsg").value=""; load();})
      .catch(function(e){$("hubMsgErr").textContent=e.message;})
      .then(function(){$("hubSend").disabled=false;});
  };
  $("hubUp").onclick=function(){
    var f=$("hubFile").files[0]; if(!f){$("hubUpMsg").textContent="Choose a file first.";return;}
    var fd=new FormData(); fd.append("file",f); fd.append("label",$("hubLabel").value); fd.append("name",$("hubName").value); fd.append("legId",$("hubLeg").value);
    try{localStorage.setItem("tolHubName",$("hubName").value)}catch(e){}
    $("hubUp").disabled=true; $("hubUpMsg").textContent="Uploading…";
    fetch(base+"/upload",{method:"POST",body:fd})
      .then(function(r){return r.json().then(function(j){if(!r.ok) throw new Error(j.error||"Upload failed");})})
      .then(function(){$("hubUpMsg").textContent="✓ Uploaded — thank you."; $("hubFile").value=""; $("hubLabel").value=""; $("hubLeg").value=""; load();})
      .catch(function(e){$("hubUpMsg").textContent=e.message;})
      .then(function(){$("hubUp").disabled=false;});
  };
})();
</script>`;
}

// ---------- Client event page — one private link per confirmed event ----------
// Shows the client their event details, a very short form (venue, timings, on-site contact, anything
// specific) that goes straight into the event, the tech rider, their travel/IDs (from the latest live travel
// link) and the conversation with us. Open until a week after the event; revocable; dies if the event is cancelled.
// A fingerprint of what the client's event page shows, so an open page can tell when the office changed something.
async function clientPageStamp(leadId) {
  const ids = await comboLeadIds(leadId);
  const r = (await pool.query(`SELECT id, date, stage, city, venue, event_time, soundcheck_time, client_requests, food_notes, contacts, sound_manager_name, sound_manager_phone,
    coordinator_name, coordinator_phone, guest_range, duration, pcs, event_type, occasion, drums FROM leads WHERE id = ANY($1) ORDER BY id`, [ids])).rows;
  return crypto.createHash("sha1").update(JSON.stringify(r)).digest("hex").slice(0, 16);
}
async function loadClientPage(token) {
  if (!token || String(token).length < 16) return null;
  const s = (await pool.query("SELECT cp.token, cp.lead_id, cp.revoked, cp.options FROM client_pages cp WHERE cp.token = $1", [String(token)])).rows[0];
  if (!s || s.revoked) return null;
  // A combo's page stays open while any of its dates is still on, until a week after the last one.
  const dates = (await pool.query("SELECT date, stage FROM leads WHERE id = ANY($1) ORDER BY date ASC", [await comboLeadIds(s.lead_id)])).rows.filter((x) => x.stage !== "Cancelled");
  if (!dates.length) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(dates[dates.length - 1].date || ""));
  if (m && new Date(`${m[1]}T23:59:59+05:30`).getTime() + 7 * 86400000 < Date.now()) return null;
  return s;
}
app.get("/api/leads/:id/client-page", requireAuth, requireAdmin, async (req, res) => {
  req.params.id = await comboMainId(req.params.id); // one page per combo, on its main date
  const row = (await pool.query("SELECT token, created_at, options FROM client_pages WHERE lead_id = $1 AND revoked = 0 ORDER BY created_at DESC LIMIT 1", [req.params.id])).rows[0];
  const lead = (await pool.query("SELECT client_requests, client_updated_at FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  res.json({ token: row ? row.token : null, createdAt: row ? row.created_at : null, options: (() => { try { return JSON.parse(row?.options || "{}") || {}; } catch { return {}; } })(), clientRequests: lead.client_requests, clientUpdatedAt: lead.client_updated_at });
});
app.post("/api/leads/:id/client-page", requireAuth, requireAdmin, async (req, res) => {
  req.params.id = await comboMainId(req.params.id);
  const lead = (await pool.query("SELECT name, stage FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  if (!["Confirmed", "Completed"].includes(lead.stage)) return res.status(400).json({ error: "The client page is for confirmed events." });
  const cur = (await pool.query("SELECT token FROM client_pages WHERE lead_id = $1 AND revoked = 0 ORDER BY created_at DESC LIMIT 1", [req.params.id])).rows[0];
  if (cur && !req.body.regenerate) return res.json({ token: cur.token });
  await pool.query("UPDATE client_pages SET revoked = 1 WHERE lead_id = $1", [req.params.id]);
  const token = crypto.randomBytes(18).toString("base64url");
  await pool.query("INSERT INTO client_pages (token, lead_id, created_at, created_by) VALUES ($1,$2,$3,$4)", [token, req.params.id, new Date().toISOString(), req.user.username || null]);
  logActivity(req, `${cur ? "New" : "Created the"} client event page link for ${lead.name}`, req.params.id);
  res.status(201).json({ token });
});
// The documents (and payment details) the office picked for the client's event page.
app.post("/api/leads/:id/client-page/options", requireAuth, requireAdmin, async (req, res) => {
  const main = await comboMainId(req.params.id);
  const docs = (Array.isArray(req.body?.docs) ? req.body.docs : []).map(String).slice(0, 30);
  const ok = docs.length ? (await pool.query("SELECT id FROM documents WHERE id = ANY($1)", [docs])).rows.map((r) => r.id) : [];
  // The confirmation card becomes the page's preview in WhatsApp; kept when a later save doesn't send one.
  const cur = (await pool.query("SELECT options FROM client_pages WHERE lead_id = $1 AND revoked = 0 LIMIT 1", [main])).rows[0];
  let card = null; try { card = (JSON.parse(cur?.options || "{}") || {}).card || null; } catch { /* none */ }
  if (req.body?.card && (await pool.query("SELECT 1 FROM event_cards WHERE token = $1", [String(req.body.card)])).rows.length) card = String(req.body.card);
  const r = await pool.query("UPDATE client_pages SET options = $1 WHERE lead_id = $2 AND revoked = 0", [JSON.stringify({ docs: ok, bank: !!req.body?.bank, ...(card ? { card } : {}) }), main]);
  if (!r.rowCount) return res.status(404).json({ error: "No event page yet" });
  res.json({ ok: true });
});
app.post("/api/leads/:id/client-page/revoke", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("UPDATE client_pages SET revoked = 1 WHERE lead_id = ANY($1)", [await comboLeadIds(req.params.id)]);
  logActivity(req, "Turned off the client event page link", req.params.id);
  res.json({ ok: true });
});

// Contacts follow one set of rules (public/agreement.js), shared by the Overview, this link and the client page window.
const LOGI_KINDS = Agreement.KINDS;
const cleanLogistics = (raw) => {
  const t = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const out = {};
  for (const k of Object.keys(LOGI_KINDS)) { const v = (raw || {})[k] || {}; out[k] = { name: t(v.name, 80), phone: t(v.phone, 30), address: k === "hotel" ? t(v.address, 300) : "" }; }
  return out;
};
const cleanExtras = (raw) => {
  const t = (v, n) => String(v == null ? "" : v).trim().slice(0, n), one = (c) => ({ role: t(c.role, 60), name: t(c.name, 80), phone: t(c.phone, 30) });
  return (Array.isArray(raw) ? raw.slice(0, 20) : []).filter((c) => c && typeof c === "object").map((c) => ({ ...one(c), was: c.was && typeof c.was === "object" ? one(c.was) : null }));
};

app.get("/event/:token/stamp", async (req, res) => {
  const s = await loadClientPage(req.params.token);
  if (!s) return res.status(404).json({ error: "gone" });
  res.set("Cache-Control", "no-store").json({ v: await clientPageStamp(s.lead_id) });
});
app.post("/event/:token/details", async (req, res) => {
  const s = await loadClientPage(req.params.token);
  if (!s) return res.status(404).json({ error: "This link is no longer available." });
  if (!shareRateOk("d:" + clientIp(req) + ":" + req.params.token, 30)) return res.status(429).json({ error: "Too many saves — please try again later." });
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [s.lead_id])).rows[0];
  if (!lead) return res.status(404).json({ error: "This link is no longer available." });
  const txt = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const venue = txt(req.body.venue, 400), notes = txt(req.body.requests, 2000);
  const eventTime = cleanTime(req.body.eventTime), scTime = cleanTime(req.body.soundcheckTime);
  const cName = txt(req.body.contactName, 80), cPhone = txt(req.body.contactPhone, 30);
  // Blank boxes never wipe what we already have; only what the client actually wrote is saved.
  const sets = [], vals = [], changed = [];
  const put = (col, v, label) => { if (v && v !== (lead[col] || "")) { vals.push(v); sets.push(`${col} = $${vals.length}`); if (!changed.includes(label)) changed.push(label); } };
  // A combo: the venue goes on every date; each date has its own times.
  const others = (await pool.query("SELECT id, date, venue, event_time, soundcheck_time, contacts, food_notes, sound_manager_name, sound_manager_phone, coordinator_name, coordinator_phone FROM leads WHERE id = ANY($1) AND id <> $2 AND stage <> 'Cancelled'", [await comboLeadIds(s.lead_id), s.lead_id])).rows;
  const known = Agreement.logistics(Agreement.gather([lead, ...others])), extras = cleanExtras(req.body.extras);
  const logi = cleanLogistics(req.body.logistics), food = txt(req.body.food, 600);
  const perDate = req.body.times && typeof req.body.times === "object" ? req.body.times : {};
  for (const o of others) {
    const t = perDate[o.id] || {};
    const oSets = [], oVals = [];
    const oPut = (col, v, label) => { if (v && v !== (o[col] || "")) { oVals.push(v); oSets.push(`${col} = $${oVals.length}`); if (!changed.includes(label)) changed.push(label); } };
    oPut("venue", venue, "venue");
    oPut("event_time", cleanTime(t.eventTime), "event time");
    oPut("soundcheck_time", cleanTime(t.soundcheckTime), "sound check time");
    oPut("food_notes", food, "food arrangements");
    const before = Agreement.listOf(o), after = Agreement.setExtras(Agreement.merge(before, logi, known), extras, false);
    const oc = JSON.stringify(after) === JSON.stringify(before) ? null : JSON.stringify(after);
    if (oc) { oVals.push(oc); oSets.push(`contacts = $${oVals.length}`); if (!changed.includes("logistics")) changed.push("logistics"); }
    if (oSets.length) { oVals.push(o.id); await pool.query(`UPDATE leads SET ${oSets.join(", ")} WHERE id = $${oVals.length}`, oVals); }
  }
  const mine = perDate[s.lead_id] || {};
  put("venue", venue, "venue");
  put("event_time", cleanTime(mine.eventTime) || eventTime, "event time");
  put("soundcheck_time", cleanTime(mine.soundcheckTime) || scTime, "sound check time");
  put("client_requests", notes, "special requests");
  put("food_notes", food, "food arrangements");
  const before = Agreement.listOf(lead), was = Agreement.clientOf(before);
  let list = before;
  if (cName || cPhone) {
    const p = { name: cName || (was && was.name) || "", phone: cPhone || (was && was.phone) || "" };
    if (!was || was.name !== p.name || was.phone !== p.phone) { list = Agreement.setClient(list, p); changed.push("on-site contact"); }
  }
  const step = JSON.stringify(list);
  list = Agreement.merge(list, logi, known);
  if (JSON.stringify(list) !== step && !changed.includes("logistics")) changed.push("logistics");
  const step2 = JSON.stringify(list);
  // an extra that sits on another date of the combo is edited there, not added again here
  list = Agreement.setExtras(list, extras, true);
  if (JSON.stringify(list) !== step2) changed.push("other contacts");
  if (JSON.stringify(list) !== JSON.stringify(before)) { vals.push(JSON.stringify(list)); sets.push(`contacts = $${vals.length}`); }
  if (!sets.length && !changed.length) return res.json({ ok: true, changed: [] });
  vals.push(new Date().toISOString()); sets.push(`client_updated_at = $${vals.length}`);
  vals.push(s.lead_id);
  await pool.query(`UPDATE leads SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  const what = changed.join(", ");
  sendPushToAll("\ud83d\udcdd Client updated event details", `${lead.name}: ${what}`, "/login", { adminOnly: true }).catch(() => {});
  notifyAdminOfClientActivity(`\ud83d\udcdd Client updated ${escHtml(what)} \u2014 ${escHtml(lead.name)}`, s.lead_id, `Client updated ${what} on their event page: ${lead.name}${venue && changed.includes("venue") ? ` \u2014 venue: ${venue}` : ""}${eventTime && changed.includes("event time") ? ` \u2014 event ${eventTime}` : ""}`);
  res.json({ ok: true, changed });
});

// The Commercials tab: fee, payments, balance and how to pay. Locked behind the last 4 digits of the client's phone,
// so a forwarded link (event manager, sound vendor) doesn't show the money. The amounts are only sent after the right digits.
const moneyPin = (lead) => { const d = String(lead.whatsapp_number || lead.phone || "").replace(/\D/g, ""); return d.length >= 4 ? d.slice(-4) : null; };
const moneyTries = new Map(); // token -> [failed attempt times]
async function eventMoneyHtml(s, lead, comboIds) {
  const tplOf = async (k) => ((await pool.query("SELECT template FROM message_templates WHERE key = $1", [k])).rows[0] || {}).template || "";
  const agreed = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'agreement_v2'")).rows.length > 0;
  const bankText = (await tplOf("bank_details")).trim();
  const qrId = (await tplOf("bank_qr_document_id")).trim();
  // Commercials: the agreed fee, every payment received, and what is left — straight from the CRM's Payments.
  const rupee = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");
  const pays = (await pool.query("SELECT amount, payment_date, payment_mode FROM payments WHERE lead_id = ANY($1) AND type = 'payment' AND status = 'received' ORDER BY payment_date ASC", [comboIds])).rows;
  const billed = Number((await pool.query("SELECT COALESCE(SUM(amount), 0) AS t FROM payments WHERE lead_id = ANY($1) AND type = 'client_reimbursement' AND status = 'due'", [comboIds])).rows[0].t);
  // Tickets we booked for them are named one by one; anything else billed stays as one line.
  const tickets = (await pool.query(`SELECT p.amount, tl.mode, tl.from_city, tl.to_city, tl.departure_at, tl.cancelled_at FROM payments p JOIN expenses e ON e.id = p.expense_id JOIN travel_legs tl ON tl.id = e.travel_leg_id
    WHERE p.lead_id = ANY($1) AND p.type = 'client_reimbursement' AND p.status = 'due' AND p.amount > 0 ORDER BY tl.departure_at ASC NULLS LAST`, [comboIds])).rows;
  const otherBilled = billed - tickets.reduce((a, t) => a + Number(t.amount), 0);
  const fee = Number(lead.final_amount || 0), paid = pays.reduce((a, p) => a + Number(p.amount || 0), 0), balance = Math.max(0, fee + billed - paid);
  const backToThem = Math.min(Math.max(0, paid - fee - billed), Number((await pool.query(`SELECT COALESCE(SUM(r.amount), 0) AS t FROM expense_refunds r WHERE r.status = 'received'
    AND EXISTS (SELECT 1 FROM payments p WHERE p.lead_id = ANY($1) AND p.type = 'client_reimbursement' AND (p.expense_id = r.expense_id OR p.shared_cost_id = r.shared_cost_id))`, [comboIds])).rows[0].t));
  const moneyBox = fee ? `<h2>Your booking amount</h2><div class="c">
      <div class="r"><span>Agreed fee</span><span><b>${rupee(fee)}</b></span></div>
      ${tickets.map((t) => `<div class="r"><span>${t.cancelled_at ? "Cancelled ticket" : "Ticket we booked"}</span><span>${rupee(t.amount)} <span class="m">${escHtml([tripName(t), t.departure_at ? fmtWall(String(t.departure_at).slice(0, 10)) : ""].filter(Boolean).join(" · "))}</span></span></div>`).join("")}
      ${otherBilled > 0 ? `<div class="r"><span>Costs billed to you</span><span>${rupee(otherBilled)} <span class="m">(e.g. food while travelling)</span></span></div>` : ""}
      ${pays.map((p) => `<div class="r"><span>${Number(p.amount) < 0 ? "Returned to you" : "Paid"} ${escHtml(fmtWall(String(p.payment_date).slice(0, 10)))}</span><span>${rupee(Math.abs(Number(p.amount)))}${p.payment_mode ? ` <span class="m">· ${escHtml(p.payment_mode)}</span>` : ""}</span></div>`).join("")}
      <div class="r" style="font-size:17px"><span><b>${balance ? "Balance to pay" : backToThem ? "We owe you" : "Balance"}</b></span><span><b style="color:${balance ? "#A6432B" : "#1C7A80"}">${balance ? rupee(balance) : backToThem ? `${rupee(backToThem)} <span class="m">(ticket refund)</span>` : "✓ Fully paid — thank you!"}</b></span></div>
      ${balance && (lead.balance_due_date || lead.date) ? `<div class="m" style="margin-top:6px">Please pay the balance by ${escHtml(fmtWall(String(lead.balance_due_date || lead.date).slice(0, 10)))}.</div>` : ""}
    </div>` : `<h2>Your booking amount</h2><div class="c m">The agreed amount will appear here.</div>`;
  const payBox = bankText || (qrId && qrId !== "none") ? `<h2>How to pay</h2><div class="c"><div style="white-space:pre-wrap">${escHtml(bankText)}</div>${qrId && qrId !== "none" ? `<div style="margin-top:10px"><a class="btn" href="/api/documents/${encodeURIComponent(qrId)}/file" target="_blank" rel="noopener">📱 Payment QR code</a></div>` : ""}</div>` : "";
  return `${moneyBox}${payBox}${agreed ? `<div class="m" style="margin-top:6px"><b>Payment terms:</b> ${escHtml(Agreement.PAY_BY)}</div>` : ""}
    <div class="m" style="margin-top:10px">Paid something that isn't shown yet? Tell us in the 💬 Chat &amp; Documents tab and we'll update it.</div>`;
}
app.post("/event/:token/money", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const s = await loadClientPage(req.params.token);
  if (!s) return res.status(404).json({ error: "This link is no longer available." });
  const now = Date.now(), tries = (moneyTries.get(s.token) || []).filter((t) => now - t < 15 * 60e3);
  if (tries.length >= 5) return res.status(429).json({ error: "Too many wrong tries. Please wait 15 minutes, or message us in Chat & Documents." });
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [s.lead_id])).rows[0];
  const pin = moneyPin(lead);
  if (pin && String(req.body?.pin || "").replace(/\D/g, "") !== pin) {
    tries.push(now); moneyTries.set(s.token, tries);
    return res.status(403).json({ error: tries.length >= 5 ? "Too many wrong tries. Please wait 15 minutes, or message us in Chat & Documents." : `That's not right. ${5 - tries.length} tr${5 - tries.length === 1 ? "y" : "ies"} left.` });
  }
  moneyTries.delete(s.token);
  res.json({ html: await eventMoneyHtml(s, lead, await comboLeadIds(s.lead_id)) });
});
// The short version of the client's page: only the details we don't have yet, nothing else to read or scroll past.
// It saves through the same /details as the full page. Anything left blank is simply asked again next time.
app.get("/event/:token/fill", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const host = `https://${req.headers["x-forwarded-host"] || req.get("host")}`;
  const shell = (body, title = "Your event details") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${title} — Together, Out Loud</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="Together, Out Loud"><meta property="og:title" content="A few details for your event — Together, Out Loud"><meta property="og:description" content="Takes about 2 minutes, on our own website."><meta property="og:image" content="${host}/og-image.png?v=3">
<link rel="icon" href="/logo-icon.png"><link rel="stylesheet" href="/feel.css"><style>*{box-sizing:border-box}body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px 18px 40px;font-size:16px;line-height:1.45}.w{max-width:560px;margin:0 auto}h1{font-size:23px;margin:18px 0 6px}.m{color:#7A6A55;font-size:14px}
.c{background:#fff;border:1px solid #E9DFCF;border-radius:14px;padding:14px 16px;margin-top:12px}.c>label,.c>b{display:block;font-weight:bold;margin-bottom:8px}.f{width:100%;font:inherit;padding:11px 12px;border:1px solid #D9C9AE;border-radius:10px;background:#FFFDF8;color:inherit}.f:focus{outline:2px solid #C1602B;outline-offset:1px}.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btn{display:block;width:100%;text-align:center;text-decoration:none;background:#B5541C;color:#fff;border:0;border-radius:12px;padding:14px;font:inherit;font-size:17px;font-weight:bold;cursor:pointer;margin-top:16px}.btn:disabled{opacity:.6}.ln{color:#B5541C}</style></head><body><div class="w">
<div style="display:flex;gap:12px;align-items:center"><img src="/logo-icon.png" alt="" style="width:50px;height:50px;border-radius:12px"><div><b>Together, Out Loud</b><div class="m">Prakriti Modi &amp; Ashwin Agarwal</div><div style="font-size:13px;color:#1C7A80"><b>✓ Official event page</b></div></div></div>${body}</div></body></html>`;
  const s = await loadClientPage(req.params.token);
  if (!s) return res.status(404).send(shell(`<h1>This link is no longer available</h1><p class="m">It may have expired or been replaced. Please ask Together, Out Loud for a fresh link.</p>`));
  const rows = (await pool.query("SELECT * FROM leads WHERE id = ANY($1) AND stage <> 'Cancelled' ORDER BY (id = $2) DESC, date ASC", [await comboLeadIds(s.lead_id), s.lead_id])).rows;
  const needs = await clientNeeds([rows]), main = rows[0], combo = rows.length > 1, full = `/event/${encodeURIComponent(req.params.token)}`;
  const byDate = [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date))), day = (l) => (l.date ? fmtWall(String(l.date).slice(0, 10)) : "");
  const lacks = (id, l = main) => (needs.get(l.id) || []).some((x) => x.id === id && !x.ok);
  const first = escHtml(String(main.first_name || main.name || "").trim().split(/\s+/)[0]);
  const about = byDate.map((l) => `${escHtml(packageName(l.event_type))}${l.date ? ` · ${escHtml(day(l))}` : ""}`).join("<br>") + (main.city ? `<br>${escHtml(main.city)}` : "");
  const times = (id, cls, title, hint) => { const list = byDate.filter((l) => lacks(id, l)); return list.length ? `<div class="c"><b>${title}</b>${list.map((l) => `<label style="display:block;margin-top:${combo ? 8 : 0}px">${combo ? `<span class="m">${escHtml(day(l))}, ${escHtml(packageName(l.event_type))}</span>` : ""}<input class="f ${cls}" type="time" data-lead="${escHtml(l.id)}" aria-label="${title}"></label>`).join("")}${hint ? `<div class="m" style="margin-top:6px">${hint}</div>` : ""}</div>` : ""; };
  const pair = (k, title, ph, more = "") => `<div class="c"><b>${title}</b><div class="two"><input class="f" data-k="${k}" data-f="name" maxlength="80" placeholder="${ph}" aria-label="${title}: name"><input class="f" data-k="${k}" data-f="phone" type="tel" maxlength="30" placeholder="Phone" aria-label="${title}: phone"></div>${more}</div>`;
  const cards = [
    lacks("venue") ? `<div class="c"><label for="fVenue">📍 Venue name and full address</label><textarea class="f" id="fVenue" rows="2" maxlength="400" placeholder="A Google Maps link is fine too"></textarea></div>` : "",
    times("start", "t-start", "🕖 When does the performance start?"),
    times("soundcheck", "t-sc", "🎚 Soundcheck time", "We need 60 minutes at the venue before guests arrive. Leave it blank if it isn't decided."),
    lacks("person") ? pair("person", "🙋 Who should we call on the day?", "Name") : "",
    lacks("hotel") ? pair("hotel", "🏨 Hotel for the team", "Hotel name", `<input class="f" data-k="hotel" data-f="address" maxlength="300" placeholder="Hotel address" aria-label="Hotel address" style="margin-top:10px">`) : "",
    lacks("driver") ? pair("driver", "🚗 Driver for pick-ups and drops", "Driver's name") : "",
    lacks("sound") ? pair("sound", "🔊 Sound vendor", "Name") : "",
    lacks("food") ? `<div class="c"><label for="fFood">🍽 Food for the team (pure vegetarian)</label><textarea class="f" id="fFood" rows="2" maxlength="600" placeholder="e.g. Lunch at the hotel, dinner at the venue after the show"></textarea></div>` : "",
  ].filter(Boolean);
  if (!cards.length) return res.send(shell(`<h1>All set, ${first} 🙏</h1><div class="m">We have everything we need from you for now.</div><div class="c">${about}</div><a class="btn" href="${full}">Open your full event page</a><p class="m">To change something, or to message us, use your event page.</p>`));
  res.send(shell(`<h1>Hi ${first}, ${cards.length === 1 ? "one detail" : `${cards.length} details`} ${req.query.saved ? "left" : "needed"}</h1>
    <div class="m">${req.query.saved ? "✓ Saved, thank you. You can fill in the rest now, or come back to this link later." : "Fill in what you know. Anything that isn't decided yet can be left blank, and you can come back to this link later."}</div>
    <div class="c m">${about}</div><form id="ff" onsubmit="return false">${cards.join("")}<button class="btn" id="fSave" type="submit">Save</button><div id="fMsg" role="status" style="margin-top:10px;color:#A6432B"></div></form>
    <p class="m">🔒 This is our own website, togetheroutloud.in. We never ask for an OTP, PIN or card details. <a class="ln" href="${full}">Open your full event page</a></p>
<script src="/phone.js"></script><script>
(function(){ var f=document.getElementById("ff"), msg=document.getElementById("fMsg"), b=document.getElementById("fSave");
  f.onsubmit=function(){ var val=function(id){var e=document.getElementById(id);return e?e.value.trim():""}, any=false, times={}, lo={}, who={};
    f.querySelectorAll("input,textarea").forEach(function(i){ if(i.value.trim()) any=true; });
    if(!any){ msg.textContent="Please fill in at least one detail."; return false; }
    f.querySelectorAll(".t-start,.t-sc").forEach(function(i){ var k=i.getAttribute("data-lead"); times[k]=times[k]||{}; times[k][i.classList.contains("t-sc")?"soundcheckTime":"eventTime"]=i.value; });
    f.querySelectorAll("[data-k]").forEach(function(i){ var k=i.getAttribute("data-k"), t=k==="person"?who:(lo[k]=lo[k]||{}); t[i.getAttribute("data-f")]=i.value; });
    b.disabled=true; b.textContent="Saving…"; msg.textContent="";
    fetch(${JSON.stringify(full + "/details")},{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({venue:val("fVenue"),food:val("fFood"),times:times,logistics:lo,contactName:who.name||"",contactPhone:who.phone||""})})
      .then(function(r){return r.json().then(function(j){if(!r.ok) throw new Error(j.error||"Could not save. Please try again.");});})
      .then(function(){ location.replace(location.pathname+"?saved=1"); window.scrollTo(0,0); })
      .catch(function(e){ msg.textContent=e.message; b.disabled=false; b.textContent="Save"; });
    return false; }; })();
</script>`));
});
app.get("/event/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const shell = (body, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Your event — Together, Out Loud</title><link rel="icon" href="/logo-icon.png">${head}
<link rel="stylesheet" href="/feel.css"><style>body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px}.w{max-width:640px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:22px 0 8px;text-transform:uppercase;letter-spacing:.06em;color:#8A5A1F}.c{background:#fff;border:1px solid #E9DFCF;border-radius:12px;padding:12px 14px;margin-bottom:10px}.m{color:#7A6A58;font-size:13px}img{max-width:100%;border-radius:8px;border:1px solid #E9DFCF;margin-top:8px}a{color:#B5541C}.r{display:flex;gap:10px;padding:5px 0;border-bottom:1px dashed #EFE6D6;font-size:15px}.r:last-child{border-bottom:0}.r span:first-child{color:#7A6A58;min-width:110px}label{display:block;font-size:13px;color:#7A6A58;margin:10px 0 4px}.f{width:100%;box-sizing:border-box;padding:10px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;background:#fff}.two{display:flex;gap:10px;align-items:flex-end}.two>div{flex:1}.btn{display:inline-block;padding:11px 16px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:15px;cursor:pointer;text-decoration:none}
.tabs{position:sticky;top:0;z-index:5;background:#FBF6EC;display:flex;flex-wrap:wrap;gap:6px;padding:10px 0;margin:12px 0 4px;border-bottom:1px solid #E9DFCF}
.tabs button{border:1px solid #E6DDCB;background:#fff;color:#6B5B48;border-radius:999px;padding:8px 13px;font:inherit;font-size:14px;cursor:pointer}
.tabs button.on{background:#B5541C;border-color:#B5541C;color:#fff}
.tp{display:none}.tp.on{display:block}.tp>h2:first-child{margin-top:12px}
.next{display:block;width:100%;margin-top:14px;padding:12px;border:1px dashed #D9C9AE;border-radius:10px;background:transparent;color:#B5541C;font:inherit;font-size:15px;cursor:pointer}</style></head><body><div class="w">${body}</div></body></html>`;
  const s = await loadClientPage(req.params.token);
  if (!s) return res.status(404).send(shell(`<h1>This link is no longer available</h1><p class="m">It may have expired or been replaced. Please ask Together, Out Loud for a fresh link.</p>`));
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [s.lead_id])).rows[0];
  const comboIds = await comboLeadIds(s.lead_id);
  const dates = (await pool.query("SELECT id, date, event_type, pcs, duration, event_time, soundcheck_time FROM leads WHERE id = ANY($1) AND stage <> 'Cancelled' ORDER BY date ASC", [comboIds])).rows;
  const isCombo = dates.length > 1;
  let rider = (await pool.query("SELECT token, data FROM tech_riders WHERE lead_id = ANY($1) ORDER BY (lead_id = $2) DESC LIMIT 1", [comboIds, s.lead_id])).rows[0];
  // The event-manager Technical Rider PDF for this band size: the event's own copy first, else the library one.
  const riderPdf = (await pool.query(`SELECT id, notes, lead_id FROM documents WHERE notes ILIKE '%tech%rider%' AND (lead_id = $1 OR lead_id IS NULL)
    AND (notes !~* '[0-9]+\\s*pcs' OR $2::int IS NULL OR substring(notes from '([0-9]+)\\s*pcs')::int = $2::int)
    ORDER BY (lead_id IS NOT NULL) DESC, uploaded_at DESC LIMIT 1`, [s.lead_id, /^\d+$/.test(String(lead.pcs || "").trim()) ? Number(lead.pcs) : null])).rows[0];
  // Standard band sizes use the live rider built from Settings → 🎛 Tech rider; an event's own uploaded rider still wins.
  const riderPcs = /^\d+$/.test(String(lead.pcs || "").trim()) ? Number(lead.pcs) : null;
  // The event's own rider is the complete document, so it replaces the standard one (riders from the old builder were only a sound sheet).
  const ownRider = rider && !(riderPdf && riderPdf.lead_id) && isEventRider(rider.data) ? `/rider/${encodeURIComponent(rider.token)}` : "";
  if (ownRider) rider = null;
  const riderHref = ownRider ? ownRider : riderPcs && riderEvent.STANDARD[riderPcs] && !(riderPdf && riderPdf.lead_id) ? `/tech-rider/${riderPcs}`
    : riderPdf ? `/api/documents/${encodeURIComponent(riderPdf.id)}/file` : "";
  const share = (await pool.query("SELECT * FROM travel_shares WHERE lead_id = ANY($1) AND revoked = 0 AND expires_at > $2 ORDER BY created_at DESC LIMIT 1", [comboIds, new Date().toISOString()])).rows[0];
  const parts = share ? await tripPartsHtml(share) : null;
  const first = String(lead.first_name || lead.name || "").trim().split(/\s+/)[0];
  const occ = lead.occasion === "Other" ? lead.occasion_other : lead.occasion;
  const stageIntro = await stageIntroText(lead.event_type);
  const agreed = (await pool.query("SELECT 1 FROM message_templates WHERE key = 'agreement_v2'")).rows.length > 0;
  const tStat = await travelStatusFor(s.lead_id);
  const tag = (r) => {
    if (r.id === "travel" && tStat.all) return ["✓ Booked", "#1C7A80"];
    if (r.id === "travel" && tStat.booked > 0) return [`${tStat.booked} of ${tStat.tickets} booked`, "#B6752C"];
    if (r.id === "hotel" && tStat.stayBooked) return ["✓ Booked", "#1C7A80"];
    return r.arranges === "Client" ? ["You arrange", "#A6432B"] : r.pays === "Client" ? ["You pay", "#1C7A80"] : ["Included", "#1C7A80"];
  };
  const said = (r) => {
    const own = escHtml(r.detail.replace(/the Client pays/g, "you pay").replace(/by the Client/g, "by you"));
    if (r.id === "travel") { const line = travelLine(tStat); return `${tStat.all ? "" : own}${line ? `${tStat.all ? "" : "<br>"}<b>${escHtml(line)}</b>` : ""}${tStat.legs.length ? `<br><a href="#travelplan" style="display:inline-block;padding:8px 0;font-weight:bold">🧳 View travel plan ›</a>` : ""}`; }
    if (r.id === "hotel" && tStat.stayBooked) return tStat.stay ? `Stay is booked: <b>${escHtml(tStat.stay)}</b>` : "Stay is booked.";
    return own;
  };
  const rows = (isCombo
    ? [...dates.map((d) => [fmtWall(String(d.date).slice(0, 10)), [packageName(d.event_type), d.event_time ? `starts ${fmt12(d.event_time)}` : "", d.pcs ? `${d.pcs} musicians` : "", d.duration].filter(Boolean).join(" · ")]),
       ["City", lead.city], ["Occasion", occ], ["Guests", lead.guest_range]]
    : [["Date", lead.date ? fmtWall(String(lead.date).slice(0, 10)) : ""], ["Start time", lead.event_time ? fmt12(lead.event_time) : ""],
       ["City", lead.city], ["Format", packageName(lead.event_type)], ["Occasion", occ], ["Guests", lead.guest_range],
       ["Band", lead.pcs ? `${lead.pcs} musicians` : ""], ["Duration", lead.duration]]
  ).filter(([, v]) => v);
  const people = Agreement.gather([lead, ...(await pool.query("SELECT * FROM leads WHERE id = ANY($1) AND id <> $2 AND stage <> 'Cancelled' ORDER BY date ASC", [comboIds, s.lead_id])).rows]);
  const cc = Agreement.clientOf(people) || {};
  const exRow = (c) => `<div class="ex" data-was="${c ? escHtml(JSON.stringify(c)) : ""}" style="margin-top:10px"><input class="f ex-role" placeholder="Who is this? e.g. Decorator, Venue manager" value="${escHtml((c || {}).role || "")}"><div class="two" style="margin-top:6px"><div><input class="f ex-name" placeholder="Name" value="${escHtml((c || {}).name || "")}"></div><div><input class="f ex-phone" type="tel" placeholder="Phone" value="${escHtml((c || {}).phone || "")}"></div></div></div>`;
  const v = (x) => escHtml(x || "");
  const drumsLine = lead.drums === "venue_kit" ? "🥁 Please arrange an acoustic drum kit through your sound vendor."
    : lead.drums === "v_drums" ? "🥁 Our drummer brings electronic drums (V-drums) — no drum kit needed from your side." : "";
  // "Your documents": the agreement, rider, stage intro, anything the office picked, and payment details.
  const opts = (() => { try { return JSON.parse(s.options || "{}") || {}; } catch { return {}; } })();
  const agreement = (await pool.query("SELECT token FROM booking_pdfs WHERE lead_id = ANY($1) ORDER BY (lead_id = $2) DESC, updated_at DESC LIMIT 1", [comboIds, s.lead_id])).rows[0];
  // The hospitality rider: this event's own copy first, else the library one.
  const hospPdf = (await pool.query(`SELECT id FROM documents WHERE (notes ILIKE '%hospitality%' OR original_name ILIKE '%hospitality%') AND (lead_id = $1 OR lead_id IS NULL)
    ORDER BY (lead_id IS NOT NULL) DESC, uploaded_at DESC LIMIT 1`, [s.lead_id])).rows[0];
  const pickedDocs = (opts.docs || []).length ? (await pool.query("SELECT id, notes, original_name FROM documents WHERE id = ANY($1)", [opts.docs.filter((x) => x !== (hospPdf || {}).id && x !== (riderPdf || {}).id)])).rows : [];
  const tplOf = async (k) => ((await pool.query("SELECT template FROM message_templates WHERE key = $1", [k])).rows[0] || {}).template || "";
  const docLink = (href, icon, title, sub) => `<a href="${href}" target="_blank" rel="noopener" style="display:flex;gap:12px;align-items:center;padding:11px 0;border-bottom:1px solid #F0E6D6;color:#3A2A1A;text-decoration:none"><span style="font-size:22px">${icon}</span><span style="flex:1"><b>${title}</b>${sub ? `<br><span class="m">${sub}</span>` : ""}</span><span style="color:#B5541C;white-space:nowrap">Open ›</span></a>`;
  const docRows = [
    agreement ? docLink(`/booking/${encodeURIComponent(agreement.token)}.pdf`, "📄", "Contract (booking agreement)", "Your booking, what's included, payment and terms (PDF)") : "",
    riderHref ? docLink(riderHref, "🎛", "Technical rider", "Please share with your event manager and sound vendor") : "",
    rider ? docLink(`/rider/${encodeURIComponent(rider.token)}`, "🔊", riderHref ? "Sound sheet for this event" : "Technical rider (sound)", "For your sound vendor") : "",
    hospPdf ? docLink(`/api/documents/${encodeURIComponent(hospPdf.id)}/file`, "🏨", "Hospitality rider", "Stay, food and travel for the team") : "",
    stageIntro ? docLink(`/stage-intro/${encodeURIComponent(lead.event_type || "")}`, "🎤", "Stage introduction", "For your host or emcee to read before we come on") : "",
    ...pickedDocs.map((d) => docLink(`/api/documents/${encodeURIComponent(d.id)}/file`, "📎", escHtml(d.notes || String(d.original_name || "Document").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[_-]+/g, " ")), "")),
  ].filter(Boolean).join("");
  // What WhatsApp shows under the link: our name, the event and the confirmation card, so it doesn't look like a stranger's link.
  const host = `https://${req.headers["x-forwarded-host"] || req.get("host")}`;
  const ogImg = opts.card ? `${host}/card/${encodeURIComponent(opts.card)}/wide.png` : `${host}/og-image.png?v=3`;
  const ogDesc = `${packageName(lead.event_type)}${lead.date ? ` on ${fmtWall(String(lead.date).slice(0, 10))}` : ""}${lead.city ? ` in ${lead.city}` : ""} — your contract, riders, payments and chat, on our own website.`;
  const ogHead = `<meta property="og:type" content="website"><meta property="og:site_name" content="Together, Out Loud"><meta property="og:title" content="Your official event page — Together, Out Loud"><meta property="og:description" content="${escHtml(ogDesc)}"><meta property="og:image" content="${ogImg}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">`;
  const contact = ((await pool.query("SELECT value FROM site_content WHERE key = 'contact'")).rows[0] || {}).value || SITE_CONTENT_DEFAULTS.contact;
  const num = (x) => String(x || "").replace(/\D/g, ""), pretty = (d) => (d.length === 12 && d.startsWith("91") ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : `+${d}`);
  const callNo = num(contact.phone) || num(contact.whatsapp), waNo = num(contact.whatsapp);
  const riderTab = !!(rider || riderHref || hospPdf || drumsLine);
  res.send(shell(`<div style="display:flex;gap:12px;align-items:center;margin-bottom:12px"><img src="/logo-icon.png" alt="" style="width:54px;height:54px;border:0;margin:0;border-radius:12px"><div><b style="font-size:17px">Together, Out Loud</b><div class="m">Prakriti Modi &amp; Ashwin Agarwal</div><div style="font-size:13px;color:#1C7A80"><b>✓ Official event page</b></div></div></div>
    <h1>Your event with Together, Out Loud</h1>
    <div class="m">Hi ${escHtml(first)} — everything about your event in one place. Fill in the few details below and message us any time; we see it straight away.</div>
    <details class="c" style="margin:12px 0 0"><summary style="cursor:pointer"><b>🔒 Is this page genuine?</b> <span class="m">Yes. Here's how to check</span></summary>
      <div style="margin-top:8px;font-size:15px;line-height:1.5">
        <div>• The address at the top of your browser starts with <b>https://www.togetheroutloud.in/</b>, our own website.</div>
        <div>• The same website is on our Instagram, <a href="https://www.instagram.com/togetheroutloudclub" target="_blank" rel="noopener">@togetheroutloudclub</a>.</div>
        <div>• We never ask for an OTP, UPI PIN, password or card details, here or on the phone.</div>
        <div>• There is no app to install.</div>
        ${callNo ? `<div>• Any doubt, or before you make a payment, please call us on <a href="tel:+${callNo}">${escHtml(pretty(callNo))}</a>${waNo ? ` or <a href="https://wa.me/${waNo}" target="_blank" rel="noopener">WhatsApp us</a>` : ""}.</div>` : ""}
      </div></details>
    ${(() => { const tabs = [["home", "📝 Your event"], ["money", "💰 Commercials"], ...(riderTab ? [["riders", "🎛 Tech & Hospitality rider"]] : []), ...(stageIntro ? [["show", "🎤 About TOL"]] : []), ...(parts || tStat.legs.length ? [["travel", "✈️ Travel"]] : []), ["messages", "💬 Chat & Documents"]];
      return `<nav class="tabs" id="tabs">${tabs.map(([k, l]) => `<button type="button" data-tab="${k}">${l}</button>`).join("")}</nav>`; })()}
    <section class="tp" data-tab="home">
    <h2>Event</h2>
    <div class="c">${rows.map(([k, x]) => `<div class="r"><span>${k}</span><span>${escHtml(x)}</span></div>`).join("")}
      <div class="m" style="margin-top:8px">Something not right? Tell us in the 💬 Chat &amp; Documents tab.</div></div>
    </section>
    <section class="tp" data-tab="money"><div id="moneyBody">${moneyPin(lead) ? `<h2>Commercials</h2><form class="c" id="pinForm" onsubmit="return false">
      <div>🔒 For your privacy, please enter the <b>last 4 digits of your phone number</b> to see the amounts. <span class="m">This is not an OTP. It only keeps the amounts hidden if you forward this link.</span></div>
      <div class="two" style="margin-top:10px"><div><input class="f" id="pinIn" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="• • • •" style="letter-spacing:.4em;text-align:center;font-size:20px"></div><div><button class="btn" id="pinGo" type="submit" style="width:100%">Show</button></div></div>
      <div class="m" id="pinMsg" style="margin-top:8px"></div></form>` : await eventMoneyHtml(s, lead, comboIds)}</div></section>
    <section class="tp" data-tab="home">
    <h2>Venue &amp; timing</h2>
    <form class="c" id="cpForm" onsubmit="return false">
      <label for="cpVenue">Venue name &amp; full address <span class="m">(a Google Maps link is fine too)</span></label>
      <textarea class="f" id="cpVenue" rows="2" placeholder="e.g. The Mayfair Lawns, Hill Cart Road, Siliguri">${v(lead.venue)}</textarea>
      ${(isCombo ? dates : [lead]).map((d) => `${isCombo ? `<div style="margin-top:12px;font-weight:bold">${escHtml(fmtWall(String(d.date).slice(0, 10)))} — ${escHtml(packageName(d.event_type))}</div>` : ""}
      <div class="two"><div><label>Event start time</label><input class="f cp-time" data-lead="${escHtml(d.id)}" type="time" value="${v(d.event_time)}"></div>
      <div><label>Sound check time <span class="m">(if known)</span></label><input class="f cp-sc" data-lead="${escHtml(d.id)}" type="time" value="${v(d.soundcheck_time)}"></div></div>`).join("")}
      <div class="two"><div><label for="cpCName">On-site contact on the day</label><input class="f" id="cpCName" placeholder="Name" value="${v(cc.name)}"></div>
      <div><label for="cpCPhone">&nbsp;</label><input class="f" id="cpCPhone" type="tel" placeholder="Phone" value="${v(cc.phone)}"></div></div>
      <label for="cpReq">Anything specific we should know? <span class="m">(songs, rituals, timings, dress code…)</span></label>
      <textarea class="f" id="cpReq" rows="3" placeholder="Anything at all">${v(lead.client_requests)}</textarea>
      <h2 style="margin-top:18px">Logistics on the day</h2>
      <div class="m">Whatever you've arranged for the team — fill what you know, the rest later.</div>
      ${(() => { const lg = Agreement.logistics(people); const pair = (k, label, ph) => `<label>${label}</label><div class="two"><div><input class="f lg" data-k="${k}" data-f="name" placeholder="${ph}" value="${v((lg[k] || {}).name)}"></div><div><input class="f lg" data-k="${k}" data-f="phone" type="tel" placeholder="Phone" value="${v((lg[k] || {}).phone)}"></div></div>`;
        return pair("driver", "🚗 Local driver (pick-ups and drops)", "Driver's name")
          + pair("hotel", "🏨 Hotel", "Hotel name") + `<input class="f lg" data-k="hotel" data-f="address" placeholder="Hotel address" value="${v((lg.hotel || {}).address)}" style="margin-top:8px">`
          + pair("sound", "🔊 Sound vendor", "Sound vendor's name")
          + pair("manager", "📋 Event manager / coordinator", "Name"); })()}
      <label>👥 Other contacts</label>
      <div id="cpExtras">${Agreement.extrasOf(people).map(exRow).join("")}</div>
      <button class="btn" id="cpAddEx" type="button" style="margin-top:8px">+ Add another contact</button>
      <label for="cpFood">🍽 Food arrangements for the team</label>
      <textarea class="f" id="cpFood" rows="2" placeholder="e.g. Lunch at the hotel 1 pm, dinner at the venue after the show">${v(lead.food_notes)}</textarea>
      <div style="margin-top:12px"><button class="btn" id="cpSave" type="button">Save details</button> <span class="m" id="cpMsg"></span></div>
    </form>
    </section>
    <section class="tp" data-tab="home">
    ${(() => { const mine = agreed ? Agreement.rows(lead, null).filter((r) => r.arranges === "Client") : [];
      return mine.length ? `<h2 id="whoarranges">What you arrange</h2><div class="c">${mine.map((r) => `<div style="padding:8px 0;border-bottom:1px solid #F0E6D6"><div style="display:flex;justify-content:space-between;gap:10px"><b>${escHtml(r.item)}</b>${tag(r)[0].startsWith("✓") || / of /.test(tag(r)[0]) ? `<span style="white-space:nowrap;color:${tag(r)[1]}"><b>${escHtml(tag(r)[0])}</b></span>` : ""}</div><div class="m">${said(r)}</div></div>`).join("")}</div>` : ""; })()}
    ${docRows ? `<h2>Your documents</h2><div class="c" style="padding-top:4px;padding-bottom:4px">${docRows}</div>` : ""}
    </section>
    ${riderTab ? `<section class="tp" data-tab="riders">
    ${rider || riderHref || drumsLine ? `<h2>Tech rider</h2><div class="c">${riderHref ? `<div>Everything we need on the day: stage, drums, power, sound and lights. <b>Please share it with your event manager and your sound vendor.</b></div><div style="margin-top:10px"><a class="btn" href="${riderHref}" target="_blank" rel="noopener">📄 Open the tech rider</a></div>` : ""}${rider ? `<div style="margin-top:${riderHref ? 14 : 0}px">${riderHref ? "This event's own sound sheet (exact channel list for this line-up)" : "Sound, mics and monitors"}, <b>for your sound vendor</b>.</div><div style="margin-top:10px"><a class="btn" href="/rider/${encodeURIComponent(rider.token)}" target="_blank" rel="noopener">🎛 ${riderHref ? "Sound sheet for this event" : "Open the tech rider"}</a></div>` : ""}${drumsLine ? `<div style="margin-top:${rider || riderHref ? 12 : 0}px">${drumsLine}</div>` : ""}${rider || riderHref ? `<div class="m" style="margin-top:12px">Would your sound vendor prefer a PDF on WhatsApp? Ask us in 💬 Chat &amp; Documents and we'll send it.</div>` : ""}</div>` : ""}
    ${hospPdf ? `<h2>Hospitality rider</h2><div class="c"><div>Stay, food and travel for the team. <b>Please share it with whoever is arranging the hotel and food.</b></div><div style="margin-top:10px"><a class="btn" href="/api/documents/${encodeURIComponent(hospPdf.id)}/file" target="_blank" rel="noopener">🏨 Open the hospitality rider</a></div></div>` : ""}
    </section>` : ""}
    <section class="tp" data-tab="show">
    ${stageIntro ? `<h2>Stage introduction</h2><div class="c"><div>Please have your host or emcee <b>read this aloud just before we come on stage</b>.</div>
      <div style="margin-top:10px;white-space:pre-wrap">${escHtml(stageIntro)}</div>
      <div style="margin-top:10px"><a class="btn" href="/stage-intro/${encodeURIComponent(lead.event_type || "")}" target="_blank" rel="noopener">Open to copy or print</a></div></div>` : ""}
    </section>
    <section class="tp" data-tab="travel">
    ${parts || tStat.legs.length ? `<h2 id="travelplan">Travel plan</h2>${(parts && parts.legCards) || planHtml(tStat) || `<div class="c m">Travel plan will be shared shortly.</div>`}${(parts && parts.stayCards) || (tStat.stays.length ? stayPlanHtml(tStat.stays) : "") ? `<h2>Stay plan</h2>${(parts && parts.stayCards) || stayPlanHtml(tStat.stays)}` : ""}` : ""}
    ${parts ? `<h2>Team ID documents (${parts.people})</h2><div class="m" style="margin:-4px 0 8px">For booking tickets. Each person's ID is removed from this page once their tickets are booked.</div>${parts.idCards}` : ""}
    </section>
    <section class="tp" data-tab="messages">
    ${clientHubHtml(req.params.token, parts ? parts.hubLegs : [], { base: "/event/" + encodeURIComponent(req.params.token), title: "Chat &amp; documents", intro: "Write to us here — we reply on this page. You can also upload anything useful: tickets, itinerary, venue layout, song list.", labelHint: "What is this? e.g. Venue layout, song list" })}
</section>
<script src="/phone.js"></script>
<script>
(function(){
  // Tabs: one panel at a time; the tab is kept in the address (#money…) so a reload or a shared link opens it.
  var tabs=document.querySelectorAll("#tabs button"), panels=document.querySelectorAll(".tp");
  function show(k, scroll){ var ok=false; tabs.forEach(function(b){ var on=b.getAttribute("data-tab")===k; b.classList.toggle("on",on); if(on) ok=true; }); if(!ok) k="home";
    tabs.forEach(function(b){ b.classList.toggle("on", b.getAttribute("data-tab")===k); }); panels.forEach(function(p){ p.classList.toggle("on", p.getAttribute("data-tab")===k); });
    if(history.replaceState) history.replaceState(null,"","#"+k); if(scroll) window.scrollTo(0, document.getElementById("tabs").offsetTop - 4); }
  tabs.forEach(function(b){ b.onclick=function(){ show(b.getAttribute("data-tab"), true); }; });
  document.querySelectorAll("[data-go]").forEach(function(b){ b.onclick=function(){ show(b.getAttribute("data-go"), true); }; });
  // A link to something inside another tab (e.g. "#travelplan") opens that tab first.
  function follow(h){ var el=h && document.getElementById(h); var p=el && el.closest(".tp"); if(p){ show(p.getAttribute("data-tab")); setTimeout(function(){ el.scrollIntoView({behavior:"smooth"}); },30); return true; } return false; }
  document.addEventListener("click", function(e){ var a=e.target.closest && e.target.closest('a[href^="#"]'); if(a && follow(a.getAttribute("href").slice(1))) e.preventDefault(); });
  var h=location.hash.slice(1); if(!follow(h)) show(h||"home");
  // Changes made by our team show up here on their own: the page reloads when nothing is being typed, else it offers to.
  (function(){ var stamp=${JSON.stringify(await clientPageStamp(s.lead_id))}, url=${JSON.stringify("/event/" + encodeURIComponent(req.params.token) + "/stamp")};
    function dirty(){ return [].some.call(document.querySelectorAll("#cpForm input, #cpForm textarea"), function(i){ return i.value!==i.defaultValue; }); }
    function tick(){ if(document.hidden) return; fetch(url,{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){ if(!j.v||j.v===stamp) return;
      if(!dirty()){ location.reload(); return; } stamp=j.v; if(document.getElementById("cpFresh")) return;
      var b=document.createElement("div"); b.id="cpFresh"; b.style.cssText="position:fixed;left:12px;right:12px;bottom:12px;background:#3A2A1A;color:#fff;padding:12px 14px;border-radius:10px;font-size:14px;z-index:50";
      b.innerHTML='We have updated your event details. <a href="#" style="color:#F4C07A;font-weight:bold">Reload</a> after saving what you are typing.'; b.querySelector("a").onclick=function(e){e.preventDefault();location.reload();}; document.body.appendChild(b); }).catch(function(){}); }
    window.cpRestamp=function(){ fetch(url,{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){ if(j.v) stamp=j.v; }).catch(function(){}); };
    setInterval(tick, 30000); document.addEventListener("visibilitychange", function(){ if(!document.hidden) tick(); }); })();
  // Commercials lock: the right 4 digits fetch the amounts; this phone remembers them so it doesn't ask again.
  var pf=document.getElementById("pinForm");
  if(pf){ var key="tolpin:"+${JSON.stringify(req.params.token)}, pin=document.getElementById("pinIn"), msg=document.getElementById("pinMsg");
    function unlock(v, quiet){ document.getElementById("pinGo").disabled=true; if(!quiet) msg.textContent="Checking…";
      fetch(${JSON.stringify("/event/" + encodeURIComponent(req.params.token) + "/money")},{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({pin:v})})
        .then(function(r){return r.json().then(function(j){if(!r.ok) throw new Error(j.error||"Could not check"); return j;})})
        .then(function(j){ try{localStorage.setItem(key,v)}catch(e){} document.getElementById("moneyBody").innerHTML=j.html; })
        .catch(function(e){ try{localStorage.removeItem(key)}catch(x){} if(!quiet) msg.textContent=e.message; document.getElementById("pinGo").disabled=false; pin.value=""; }); }
    pf.onsubmit=function(){ var v=pin.value.replace(/\D/g,""); if(v.length!==4){ msg.textContent="Please enter 4 digits."; return false; } unlock(v); return false; };
    var saved=null; try{saved=localStorage.getItem(key)}catch(e){} if(saved) unlock(saved, true); }
})();
(function(){
  var base=${JSON.stringify("/event/" + encodeURIComponent(req.params.token))};
  var $=function(id){return document.getElementById(id)};
  $("cpAddEx").onclick=function(){var d=document.createElement("div");d.innerHTML=${JSON.stringify(exRow(null)).replace(/</g, "\\u003c")};var e=d.firstChild;$("cpExtras").appendChild(e);e.querySelector(".ex-role").focus();};
  $("cpSave").onclick=function(){
    var times={}; document.querySelectorAll(".cp-time").forEach(function(i){times[i.getAttribute("data-lead")]={eventTime:i.value!==i.defaultValue?i.value:""}}); document.querySelectorAll(".cp-sc").forEach(function(i){var k=i.getAttribute("data-lead"); times[k]=times[k]||{}; times[k].soundcheckTime=i.value!==i.defaultValue?i.value:""});
    var logistics={}; document.querySelectorAll(".lg").forEach(function(i){var k=i.getAttribute("data-k"); logistics[k]=logistics[k]||{}; if(i.value!==i.defaultValue) logistics[k][i.getAttribute("data-f")]=i.value;});
    var extras=[]; document.querySelectorAll(".ex").forEach(function(x){var f=function(c){return x.querySelector(c)}, r=f(".ex-role"),n=f(".ex-name"),p=f(".ex-phone"); if(r.value===r.defaultValue&&n.value===n.defaultValue&&p.value===p.defaultValue) return; var w=x.getAttribute("data-was"); extras.push({was:w?JSON.parse(w):null,role:r.value,name:n.value,phone:p.value});});
    var diff=function(id){var e=$(id);return e.value!==e.defaultValue?e.value:""};
    var body={venue:diff("cpVenue"),times:times,extras:extras,contactName:diff("cpCName"),contactPhone:diff("cpCPhone"),requests:diff("cpReq"),logistics:logistics,food:diff("cpFood")};
    $("cpSave").disabled=true; $("cpMsg").textContent="Saving…";
    fetch(base+"/details",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})
      .then(function(r){return r.json().then(function(j){if(!r.ok) throw new Error(j.error||"Could not save"); return j;})})
      .then(function(j){if(window.cpRestamp) window.cpRestamp(); document.querySelectorAll("#cpForm input, #cpForm textarea").forEach(function(i){i.defaultValue=i.value}); document.querySelectorAll(".ex").forEach(function(x){var f=function(c){return x.querySelector(c).value.trim()}; if(f(".ex-name")||f(".ex-phone")) x.setAttribute("data-was",JSON.stringify({role:f(".ex-role")||"Contact",name:f(".ex-name"),phone:f(".ex-phone")}));}); $("cpMsg").textContent=j.changed&&j.changed.length?"✓ Saved — thank you, we've been notified.":"✓ Nothing new to save.";})
      .catch(function(e){$("cpMsg").textContent=e.message;})
      .then(function(){$("cpSave").disabled=false;});
  };
})();
</script>`, ogHead));
});

// ---------- Artist "my events" link — a no-login mini CRM for every artist and freelancer ----------
// The token is the key (same model as the WhatsApp confirmation and trip links). It only ever shows the
// artist their OWN events: client name, venue/timings, status, their travel + tickets and their own pay status —
// never a client's phone/email or any client money.
app.post("/api/team/:id/portal-link", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const m = (await pool.query("SELECT id, name, phone, portal_token FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Team member not found" });
  let token = m.portal_token;
  if (!token || req.body.regenerate) {
    token = crypto.randomBytes(18).toString("base64url");
    await pool.query("UPDATE team SET portal_token = $1 WHERE id = $2", [token, m.id]);
    logActivity(req, `${req.body.regenerate ? "Reset" : "Created"} the my-events link for ${m.name}`, null);
  }
  const login = (await pool.query("SELECT username FROM users WHERE team_id = $1 LIMIT 1", [m.id])).rows[0];
  res.json({ token, name: m.name, phone: m.phone, username: login ? login.username : null });
});
// Combo events (same combo_group_id) share one travel plan: legs logged on any of them count for all.
const COMBO_IDS_SQL = "(SELECT id FROM leads WHERE id = $1 OR (combo_group_id IS NOT NULL AND combo_group_id = (SELECT combo_group_id FROM leads WHERE id = $1)))";
const COMBO_LEG_WHERE = (a) => `(${a}lead_id IN ${COMBO_IDS_SQL} OR ${a}to_lead_id IN ${COMBO_IDS_SQL} OR ${a}from_lead_id IN ${COMBO_IDS_SQL})`;
async function comboLeadIds(leadId) {
  const r = (await pool.query(`SELECT id FROM leads WHERE id = $1 OR (combo_group_id IS NOT NULL AND combo_group_id = (SELECT combo_group_id FROM leads WHERE id = $1)) ORDER BY date ASC, id ASC`, [leadId])).rows.map((x) => x.id);
  return r.length ? r : [leadId];
}
// The one lead that carries acknowledgements and "sent" marks for a combo: its earliest date.
async function travelAnchor(leadId) { return (await comboLeadIds(leadId))[0]; }
// The combo's main event: the one carrying its price and payments (the primary; failing that, the earliest date).
// The client event page and its conversation also live there.
async function comboMainId(leadId) {
  const r = (await pool.query(`SELECT id FROM leads WHERE id = $1 OR (combo_group_id IS NOT NULL AND combo_group_id = (SELECT combo_group_id FROM leads WHERE id = $1))
    ORDER BY is_combo_primary DESC, date ASC, id ASC LIMIT 1`, [leadId])).rows[0];
  return r ? r.id : leadId;
}
// Hand a combo's money (price, rate details, payments) and its client page/conversation from one date to another,
// which becomes the main event. Used when the main date is deleted or cancelled while other dates go ahead.
async function moveComboMain(fromId, toId) {
  const from = (await pool.query("SELECT * FROM leads WHERE id = $1", [fromId])).rows[0];
  const to = (await pool.query("SELECT * FROM leads WHERE id = $1", [toId])).rows[0];
  if (!from || !to || !from.combo_group_id || from.combo_group_id !== to.combo_group_id || fromId === toId) return false;
  const keep = (a, b) => (b == null || b === "" || Number(b) === 0 ? a : b); // the new main keeps anything it already had
  await pool.query(`UPDATE leads SET is_combo_primary = 1, quote_amount = $2, final_amount = $3, advance = $4, advance_date = $5, rate_type = $6,
    rate_note = $7, rate_inclusions = $8, balance_due_date = $9 WHERE id = $1`,
    [toId, keep(from.quote_amount, to.quote_amount), keep(from.final_amount, to.final_amount), keep(from.advance, to.advance), keep(from.advance_date, to.advance_date),
     keep(from.rate_type, to.rate_type), keep(from.rate_note, to.rate_note), keep(from.rate_inclusions, to.rate_inclusions), keep(from.balance_due_date, to.balance_due_date)]);
  await pool.query("UPDATE leads SET is_combo_primary = 0, quote_amount = NULL, final_amount = NULL, advance = 0 WHERE id = $1", [fromId]);
  await pool.query("UPDATE payments SET lead_id = $2 WHERE lead_id = $1", [fromId, toId]);
  await pool.query("UPDATE client_pages SET lead_id = $2 WHERE lead_id = $1", [fromId, toId]);
  await pool.query("UPDATE quotes SET lead_id = $2 WHERE lead_id = $1 AND id IN (SELECT quote_id FROM quote_pages)", [fromId, toId]);
  await pool.query("UPDATE travel_share_messages SET lead_id = $2 WHERE lead_id = $1", [fromId, toId]);
  await pool.query("UPDATE travel_share_files SET lead_id = $2 WHERE lead_id = $1", [fromId, toId]);
  if (from.client_requests && !to.client_requests) await pool.query("UPDATE leads SET client_requests = $2 WHERE id = $1", [toId, from.client_requests]);
  return true;
}
// A combo left with one date is just a normal event again.
async function dissolveLoneCombo(groupId) {
  if (!groupId) return;
  const left = (await pool.query("SELECT id FROM leads WHERE combo_group_id = $1", [groupId])).rows;
  if (left.length === 1) await pool.query("UPDATE leads SET combo_group_id = NULL, is_combo_primary = 0 WHERE id = $1", [left[0].id]);
}
// Main date cancelled while other dates go ahead: move the money to the earliest date still on.
app.post("/api/leads/:id/combo-main", requireAuth, requireSection("leads"), requireAdmin, async (req, res) => {
  const to = String((req.body || {}).to || "");
  const ok = await moveComboMain(req.params.id, to);
  if (!ok) return res.status(400).json({ error: "Those two dates aren't one combo." });
  const l = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [to])).rows[0];
  logActivity(req, `Combo's price and payments moved to the ${l.date} date`, to);
  res.json({ ok: true });
});
// What an artist's plan for one event currently says (journeys + stays they are on). A change in any of it = a new hash.
async function planHashFor(leadId, teamId) {
  const { rows } = await pool.query(`SELECT tl.id, tl.group_id, tl.trip_order, tl.mode, tl.from_city, tl.to_city, tl.departure_at, tl.arrival_at, tl.departure_time, tl.arrival_time, ${MY_STATUS} AS status, tl.booking_ref, tl.preferred_service
    FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id AND tm.team_id = $2
    WHERE ${COMBO_LEG_WHERE('tl.')}`, [leadId, teamId]);
  if (!rows.length) return null;
  const docs = (await pool.query("SELECT travel_leg_id, COUNT(*) AS n FROM documents WHERE travel_leg_id = ANY($1) GROUP BY travel_leg_id", [rows.map((r) => r.id)])).rows;
  return planHashOf(rows, docs);
}
function planHashOf(rows, docs) {
  if (!rows.length) return null;
  const txt = orderLegs(rows).map((r) => [r.mode, r.from_city, r.to_city, r.departure_at, r.arrival_at, r.departure_time, r.arrival_time, r.status, r.booking_ref, r.preferred_service, (docs.find((d) => d.travel_leg_id === r.id) || {}).n || 0].join("|")).join("\n");
  return crypto.createHash("sha1").update(txt).digest("hex");
}
async function travelAckState(leadId, teamId) {
  const hash = await planHashFor(leadId, teamId);
  if (!hash) return { state: "none", at: null };
  const a = (await pool.query("SELECT acked_at, plan_hash FROM travel_acks WHERE team_id = $1 AND lead_id = $2", [teamId, await travelAnchor(leadId)])).rows[0];
  if (!a) return { state: "unseen", at: null };
  return { state: a.plan_hash === hash ? "seen" : "changed", at: a.acked_at };
}
async function recordTravelAck(leadId, teamId) {
  const hash = await planHashFor(leadId, teamId);
  if (!hash) return false;
  await pool.query("INSERT INTO travel_acks (team_id, lead_id, acked_at, plan_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (team_id, lead_id) DO UPDATE SET acked_at = EXCLUDED.acked_at, plan_hash = EXCLUDED.plan_hash", [teamId, await travelAnchor(leadId), new Date().toISOString(), hash]);
  return true;
}
// Artist, no login: confirm "Got it" on the travel plan of one of their events.
app.post("/api/public/me/:token/travel-ack", async (req, res) => {
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).json({ error: "This link isn't valid." });
  const row = p.rows.find((r) => r.confirm_token === String((req.body || {}).confirmToken || ""));
  if (!row) return res.status(404).json({ error: "Event not found" });
  if (!(await recordTravelAck(row.lead_id, p.member.id))) return res.status(400).json({ error: "No travel added yet" });
  res.json({ ok: true, ack: await travelAckState(row.lead_id, p.member.id) });
});
// Artist, logged in.
app.post("/api/my/events/:leadId/travel-ack", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.status(403).json({ error: "Not an artist login" });
  const a = (await pool.query("SELECT 1 FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [req.params.leadId, req.user.team_id])).rows[0];
  if (!a) return res.status(403).json({ error: "Not your event" });
  if (!(await recordTravelAck(req.params.leadId, req.user.team_id))) return res.status(400).json({ error: "No travel added yet" });
  res.json({ ok: true, ack: await travelAckState(req.params.leadId, req.user.team_id) });
});
app.get("/api/my/events/:leadId/travel-ack", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json({ state: "none", at: null });
  res.json(await travelAckState(req.params.leadId, req.user.team_id));
});
// Organiser: who has seen the plan for this event.
app.get("/api/leads/:id/travel-acks", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const crew = (await pool.query("SELECT DISTINCT team.id, team.name FROM travel_leg_members m JOIN travel_legs tl ON tl.id = m.leg_id JOIN team ON team.id = m.team_id WHERE "+COMBO_LEG_WHERE('tl.')+" ORDER BY team.name", [req.params.id])).rows;
  const out = [];
  for (const c of crew) out.push({ teamId: c.id, name: c.name, ...(await travelAckState(req.params.id, c.id)) });
  res.json(await hideAdminTravel(req.user, out.map((o) => ({ ...o, members: [{ teamId: o.teamId }] }))).then((r) => r.map(({ members, ...x }) => x)));
});

// ---------- Send each artist their own travel plan ----------
const MODE_EMOJI = { flight: "✈️", train: "🚆", bus: "🚌", car: "🚗", self: "🧳", stay: "🌙" };
// The message for one artist and one event, in trip order. {LINK} is filled in by the screen with their personal page.
async function artistPlanText(leadId, teamId) {
  const lead = (await pool.query("SELECT venue, city, date FROM leads WHERE id = $1", [leadId])).rows[0];
  const member = (await pool.query("SELECT name, kind FROM team WHERE id = $1", [teamId])).rows[0];
  if (!lead || !member) return null;
  const legsRaw = (await pool.query(`SELECT tl.*, ${MY_STATUS} AS status FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id AND tm.team_id = $2
    WHERE ${COMBO_LEG_WHERE('tl.')}`, [leadId, teamId])).rows;
  if (!legsRaw.length) return null;
  const legs = orderLegs(legsRaw);
  const ids = legs.map((l) => l.id);
  const others = (await pool.query("SELECT m.leg_id, team.name FROM travel_leg_members m JOIN team ON team.id = m.team_id WHERE m.leg_id = ANY($1) AND m.team_id <> $2", [ids, teamId])).rows;
  const docs = (await pool.query("SELECT DISTINCT travel_leg_id FROM documents WHERE travel_leg_id = ANY($1)", [ids])).rows.map((d) => d.travel_leg_id);
  const day = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || ""); if (!m) return ""; return new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }); };
  const comboIds = await comboLeadIds(leadId);
  const myDates = comboIds.length > 1 ? (await pool.query("SELECT l.date FROM leads l JOIN event_assignments ea ON ea.lead_id = l.id AND ea.team_id = $2 AND ea.status <> 'declined' WHERE l.id = ANY($1) ORDER BY l.date ASC", [comboIds, teamId])).rows.map((r) => r.date) : [];
  const head = myDates.length > 1 ? `Your travel plan for ${placeOf(lead)} — ${member.kind === "social" ? "your event days are" : "you play on"} ${myDates.map((d) => day(d)).join(" and ")} ${String(myDates[0]).slice(0, 4)}:`
    : `Your travel plan for ${placeOf(lead)} on ${day(myDates.length === 1 ? myDates[0] : lead.date)} ${String((myDates[0] || lead.date)).slice(0, 4)}:`;
  const lines = [`Hi ${String(member.name).split(" ")[0]},`, "", head, ""];
  let n = 0, inTrip = false;
  legs.forEach((l) => {
    n += 1;
    const em = MODE_EMOJI[l.mode] || "🧳";
    if (l.mode === "stay") {
      lines.push(`${n}. ${em} Night stay — ${l.to_city || l.from_city || ""}${l.preferred_service ? " · " + l.preferred_service : ""}`);
      const when = [l.departure_at ? `Check-in ${day(l.departure_at)}` : "", l.arrival_at ? `Check-out ${day(l.arrival_at)}` : ""].filter(Boolean).join(" · ");
      if (when) lines.push(`   ${when}`);
    } else {
      lines.push(`${n}. ${em} ${({ flight: "Flight", train: "Train", bus: "Bus", car: "Car", self: "Self-arranged" })[l.mode] || "Travel"} — ${[l.from_city, l.to_city].filter(Boolean).join(" → ")}`);
      const when = [l.departure_at ? day(l.departure_at) : "", l.departure_time ? fmt12(l.departure_time) : "", l.arrival_time ? `arrives ${fmt12(l.arrival_time)}` : ""].filter(Boolean).join(" · ");
      if (when) lines.push(`   ${when}`);
    }
    if (l.status === "not_booked") lines.push("   Not booked yet — we will confirm.");
    if (l.booking_ref) lines.push(`   Ref: ${l.booking_ref}`);
    if (docs.includes(l.id)) lines.push("   Ticket: in your link below");
    const withNames = others.filter((o) => o.leg_id === l.id).map((o) => String(o.name).split(" ")[0]);
    if (withNames.length) lines.push(`   With: ${withNames.join(", ")}`);
  });
  lines.push("", "Please open your plan and tap \"Got it\":", "{LINK}", "", "Team Together, Out Loud");
  return lines.join("\n");
}
// Who needs their plan, whether it was sent, and whether they have seen it. Admin-only travellers stay hidden from managers.
app.get("/api/leads/:id/travel-send", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const crew = (await pool.query(`SELECT DISTINCT team.id, team.name, team.phone, team.portal_token FROM travel_leg_members m JOIN travel_legs tl ON tl.id = m.leg_id JOIN team ON team.id = m.team_id
    WHERE ${COMBO_LEG_WHERE('tl.')} ORDER BY team.name`, [req.params.id])).rows;
  const adminTeams = req.user.access_level === "admin" ? new Set() : new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  const out = [];
  for (const c of crew.filter((x) => !adminTeams.has(x.id))) {
    let token = c.portal_token;
    if (!token) { token = crypto.randomBytes(18).toString("base64url"); await pool.query("UPDATE team SET portal_token = $1 WHERE id = $2", [token, c.id]); }
    const hash = await planHashFor(req.params.id, c.id);
    const sent = (await pool.query("SELECT sent_at, plan_hash FROM travel_sends WHERE team_id = $1 AND lead_id = $2", [c.id, await travelAnchor(req.params.id)])).rows[0];
    out.push({ teamId: c.id, name: c.name, phone: c.phone, token, text: await artistPlanText(req.params.id, c.id), sentState: !sent ? "never" : sent.plan_hash === hash ? "sent" : "changed", sentAt: sent ? sent.sent_at : null, seen: (await travelAckState(req.params.id, c.id)).state });
  }
  res.json(out);
});
app.post("/api/leads/:id/travel-send/:teamId/mark", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const hash = await planHashFor(req.params.id, req.params.teamId);
  if (!hash) return res.status(400).json({ error: "No travel for this person" });
  await pool.query("INSERT INTO travel_sends (team_id, lead_id, sent_at, plan_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (team_id, lead_id) DO UPDATE SET sent_at = EXCLUDED.sent_at, plan_hash = EXCLUDED.plan_hash", [req.params.teamId, await travelAnchor(req.params.id), new Date().toISOString(), hash]);
  res.json({ ok: true });
});

// ---------- Travel Desk: every upcoming event, one status line each, one next action ----------
async function buildTravelDesk(user) {
  const isAdmin = user.access_level === "admin";
  const scope = isScopedManager(user) ? await assignedLeadIdSet(user) : null;
  const adminTeams = isAdmin ? new Set() : new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
  const todayIst = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const horizon = new Date(Date.now() + 5.5 * 3600e3 + 120 * 86400e3).toISOString().slice(0, 10);
  let leads = (await pool.query("SELECT id, name, date, city, venue, event_type, combo_group_id, no_travel FROM leads WHERE stage = 'Confirmed' AND date >= $1 AND date <= $2 ORDER BY date ASC", [todayIst, horizon])).rows;
  if (scope) leads = leads.filter((l) => scope.has(l.id));
  if (!leads.length) return { events: [], needsAction: 0 };
  // Every date of an upcoming combo, past ones included: their journeys and crew are the same trip.
  const comboKeys = [...new Set(leads.map((l) => l.combo_group_id).filter(Boolean))];
  const comboAll = comboKeys.length ? (await pool.query("SELECT id, combo_group_id, date FROM leads WHERE combo_group_id = ANY($1) AND stage IN ('Confirmed', 'Completed') ORDER BY date ASC", [comboKeys])).rows : [];
  const ids = [...new Set([...leads.map((l) => l.id), ...comboAll.map((x) => x.id)])];
  const crewRows = (await pool.query(`SELECT ea.lead_id, team.id AS team_id, team.name, team.base_city FROM event_assignments ea JOIN team ON team.id = ea.team_id WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined'`, [ids])).rows.filter((c) => !adminTeams.has(c.team_id));
  const legs = (await pool.query("SELECT id, lead_id, to_lead_id, from_lead_id, mode, status, from_city, to_city, departure_at FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)", [ids])).rows;
  const mem = legs.length ? (await pool.query("SELECT leg_id, team_id FROM travel_leg_members WHERE leg_id = ANY($1)", [legs.map((l) => l.id)])).rows : [];
  const docLegs = new Set(legs.length ? (await pool.query("SELECT DISTINCT travel_leg_id FROM documents WHERE travel_leg_id = ANY($1)", [legs.map((l) => l.id)])).rows.map((d) => d.travel_leg_id) : []);
  // For "sent" and "seen": the same comparison planHashFor/travelAckState make, worked out here in one go.
  const anyDate = comboKeys.length ? (await pool.query("SELECT id, combo_group_id FROM leads WHERE combo_group_id = ANY($1) ORDER BY date ASC, id ASC", [comboKeys])).rows : [];
  const wide = [...new Set([...ids, ...anyDate.map((x) => x.id)])];
  const pLegs = (await pool.query("SELECT id, lead_id, to_lead_id, from_lead_id, group_id, trip_order, mode, from_city, to_city, departure_at, arrival_at, departure_time, arrival_time, status, booking_ref, preferred_service FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)", [wide])).rows;
  const pIds = pLegs.map((x) => x.id);
  const [pMem, pDocs, pSends, pAcks] = await Promise.all([
    pool.query("SELECT leg_id, team_id, booked FROM travel_leg_members WHERE leg_id = ANY($1)", [pIds]), pool.query("SELECT travel_leg_id, COUNT(*) AS n FROM documents WHERE travel_leg_id = ANY($1) GROUP BY travel_leg_id", [pIds]),
    pool.query("SELECT team_id, lead_id, plan_hash FROM travel_sends WHERE lead_id = ANY($1)", [wide]), pool.query("SELECT team_id, lead_id, plan_hash FROM travel_acks WHERE lead_id = ANY($1)", [wide]),
  ]).then((rs) => rs.map((r) => r.rows));
  const onLeg = new Map(pMem.map((m) => [m.leg_id + "|" + m.team_id, m.booked]));
  const unsaidLegs = new Set(legs.length ? (await pool.query("SELECT DISTINCT d.travel_leg_id FROM documents d WHERE d.travel_leg_id = ANY($1) AND NOT EXISTS (SELECT 1 FROM ticket_people p WHERE p.doc_id = d.id)", [legs.map((l) => l.id)])).rows.map((d) => d.travel_leg_id) : []);
  const norm = (c) => String(c || "").trim().toLowerCase();
  const events = [];
  // A combo (same combo_group_id) is ONE row: its dates share one travel plan.
  const groups = [];
  for (const l of leads) {
    const g = l.combo_group_id ? groups.find((x) => x[0].combo_group_id === l.combo_group_id) : null;
    if (g) g.push(l); else groups.push([l]);
  }
  for (const grp of groups) {
    const l = grp[0];
    const sibs = l.combo_group_id ? comboAll.filter((x) => x.combo_group_id === l.combo_group_id) : [];
    const gids = new Set([...grp.map((x) => x.id), ...sibs.map((x) => x.id)]);
    const allDates = [...new Set([...grp.map((x) => x.date), ...sibs.map((x) => x.date)])].sort();
    const anchor = sibs.length ? sibs[0].id : l.id;
    const myLegs = legs.filter((x) => gids.has(x.lead_id) || gids.has(x.to_lead_id) || gids.has(x.from_lead_id)).map((x) => ({ ...x, team: mem.filter((m) => m.leg_id === x.id).map((m) => m.team_id).filter((t) => !adminTeams.has(t)) }))
      .filter((x) => adminTeams.size === 0 || x.team.length > 0 || !mem.some((m) => m.leg_id === x.id));
    const crewAll = crewRows.filter((c) => gids.has(c.lead_id));
    const crew = [...new Map(crewAll.map((c) => [c.team_id, c])).values()];
    const needsTravel = crew.filter((c) => !(norm(c.base_city) && (norm(l.city).includes(norm(c.base_city)) || norm(c.base_city).includes(norm(l.city)))));
    const traveller = new Set(myLegs.flatMap((x) => x.team));
    const missing = needsTravel.filter((c) => !traveller.has(c.team_id)).map((c) => c.name.split(" ")[0]);
    const unbooked = myLegs.filter((x) => x.status === "not_booked");
    const noTicket = myLegs.filter((x) => x.mode !== "stay" && x.status === "booked" && !docLegs.has(x.id));
    const people = [...traveller];
    let sent = 0, seen = 0;
    const whole = l.combo_group_id ? anyDate.filter((x) => x.combo_group_id === l.combo_group_id).map((x) => x.id) : [l.id];
    for (const t of people) {
      const hash = planHashOf(pLegs.filter((x) => (whole.includes(x.lead_id) || whole.includes(x.to_lead_id) || whole.includes(x.from_lead_id)) && onLeg.has(x.id + "|" + t)).map((x) => ((x.status || "not_booked") === "not_booked" && onLeg.get(x.id + "|" + t) ? { ...x, status: "booked" } : x)), pDocs);
      const sd = pSends.find((x) => x.team_id === t && x.lead_id === anchor);
      if (sd && sd.plan_hash === hash) sent += 1;
      const ak = pAcks.find((x) => x.team_id === t && x.lead_id === whole[0]);
      if (hash && ak && ak.plan_hash === hash) seen += 1;
    }
    const days = Math.round((new Date(l.date + "T00:00:00Z") - new Date(todayIst + "T00:00:00Z")) / 864e5);
    let next = "All set", kind = "done";
    const noTravel = grp.some((x) => x.no_travel);
    if (noTravel && !myLegs.length) { next = "No travel needed"; kind = "done"; }
    else if (missing.length) { next = `Add travel for ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` +${missing.length - 3}` : ""}`; kind = "plan"; }
    else if (unbooked.some((x) => unsaidLegs.has(x.id))) { const n = unbooked.filter((x) => unsaidLegs.has(x.id)).length; next = `Say who ${n} ticket${n > 1 ? "s are" : " is"} for`; kind = "tickets"; }
    else if (unbooked.length) { next = `Book ${unbooked.length} item${unbooked.length > 1 ? "s" : ""}`; kind = "book"; }
    else if (noTicket.length) { next = `Attach ${noTicket.length} ticket${noTicket.length > 1 ? "s" : ""}`; kind = "tickets"; }
    else if (!people.length && crew.length === 0) { next = "Assign the team"; kind = "plan"; }
    else if (!people.length && !needsTravel.length) { next = "Everyone is local — no travel needed"; kind = "done"; }
    events.push({ leadId: l.id, name: l.name, noTravel: noTravel && !myLegs.length, date: l.date, dates: allDates, combo: allDates.length > 1, city: l.city, daysLeft: days, crew: crew.length,
      planned: noTravel || (missing.length === 0 && crew.length > 0), missing: missing.length, legs: myLegs.length, unbooked: unbooked.length, noTicket: noTicket.length, people: people.length, sent, seen,
      urgent: days <= 7 && (unbooked.length > 0 || missing.length > 0), next, kind, done: kind === "done" });
  }
  return { events, needsAction: events.filter((e) => !e.done).length };
}
// Some events need no travel at all (local, self-arranged): mark it so the Travel Desk stops asking. Applies to the whole combo.
app.post("/api/leads/:id/no-travel", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const on = !!(req.body || {}).value;
  const ids = await comboLeadIds(req.params.id);
  if (on) {
    const planned = (await pool.query("SELECT 1 FROM travel_legs WHERE lead_id = ANY($1) LIMIT 1", [ids])).rows.length;
    if (planned) return res.status(409).json({ error: "Travel is already planned for this event (journeys or tickets). Remove them in Manage travel first." });
  }
  await pool.query("UPDATE leads SET no_travel = $1 WHERE id = ANY($2)", [on, ids]);
  logActivity(req, on ? "Marked: no travel needed for this event" : "Travel is needed again for this event", req.params.id);
  res.json({ ok: true, noTravel: on });
});
// ---------- Travel gaps: people on a line-up with no way there or back, and tickets still not booked ----------
// One row per person (a combo is one trip). Out of town = their home city isn't the event's city; no home city
// on file counts as out of town, so nobody slips through.
async function travelGaps({ days = 21, ticketDays = 10, leadIds = null } = {}) {
  const ist = new Date(Date.now() + 5.5 * 3600e3), today = ist.toISOString().slice(0, 10), until = new Date(ist.getTime() + days * 86400e3).toISOString().slice(0, 10);
  const tUntil = new Date(ist.getTime() + ticketDays * 86400e3).toISOString().slice(0, 10);
  let leads = (await pool.query("SELECT id, name, date, city, combo_group_id, is_combo_primary, no_travel FROM leads WHERE stage = 'Confirmed' AND date >= $1 AND date <= $2", [today, until])).rows;
  if (leadIds) leads = leads.filter((l) => leadIds.includes(l.id));
  const keys = [...new Set(leads.map((l) => l.combo_group_id).filter(Boolean))];
  const sibs = keys.length ? (await pool.query("SELECT id, name, date, city, combo_group_id, is_combo_primary, no_travel FROM leads WHERE combo_group_id = ANY($1) AND stage IN ('Confirmed', 'Completed')", [keys])).rows : [];
  const groups = new Map();
  [...leads, ...sibs].forEach((l) => { const k = l.combo_group_id || l.id; if (!groups.has(k)) groups.set(k, new Map()); groups.get(k).set(l.id, l); });
  const ids = [...new Set([...groups.values()].flatMap((g) => [...g.keys()]))];
  if (!ids.length) return [];
  const [crew, legs] = await Promise.all([
    pool.query("SELECT ea.lead_id, ea.team_id, ea.travel_ok, t.name, t.base_city FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined'", [ids]).then((r) => r.rows),
    pool.query("SELECT id, lead_id, to_lead_id, from_lead_id, leg_type, mode, status, booked_by, from_city, to_city, departure_at, arrival_at FROM travel_legs WHERE (lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)) AND COALESCE(mode, '') <> 'stay'", [ids]).then((r) => r.rows),
  ]);
  const mem = legs.length ? (await pool.query("SELECT leg_id, team_id, booked FROM travel_leg_members WHERE leg_id = ANY($1)", [legs.map((l) => l.id)])).rows : [];
  const near = (a, b) => { const x = placeKey(a), y = placeKey(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };
  const out = [];
  for (const g of groups.values()) {
    const all = [...g.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const live = all.filter((l) => l.date >= today), main = all.find((l) => l.is_combo_primary) || all[0];
    if (!live.length || all.some((l) => l.no_travel)) continue;
    const own = new Set(all.map((l) => l.id)), first = all[0].date, last = all[all.length - 1].date, city = main.city || all.find((l) => l.city)?.city || "";
    const people = new Map();
    crew.filter((c) => own.has(c.lead_id)).forEach((c) => { const p = people.get(c.team_id) || { ...c, ok: false }; p.ok = p.ok || !!c.travel_ok; people.set(c.team_id, p); });
    for (const p of people.values()) {
      if (p.ok || near(p.base_city, city)) continue;
      const mine = legs.filter((l) => mem.some((m) => m.leg_id === l.id && m.team_id === p.team_id));
      const kind = (l) => String(l.leg_type || "").replace(/_onward$/, "");
      const there = mine.some((l) => (own.has(l.lead_id) && kind(l) !== "return") || (!own.has(l.lead_id) && own.has(l.to_lead_id)));
      const back = mine.some((l) => (own.has(l.lead_id) && (kind(l) === "return" || (String(l.arrival_at || "").length >= 10 && String(l.arrival_at).slice(0, 10) >= String(l.departure_at || "").slice(0, 10) && kind(l) !== "onward") || (kind(l) === "onward" && String(l.departure_at || "").slice(0, 10) >= last)))
        || (!own.has(l.lead_id) && own.has(l.from_lead_id)));
      const base = { leadId: main.id, event: main.name, city, date: live[0].date, first, teamId: p.team_id, member: p.name, home: p.base_city || "" };
      if (!there || !back) out.push({ ...base, kind: !there && !back ? "none" : !there ? "there" : "back" });
      for (const l of mine) {
        const m = mem.find((x) => x.leg_id === l.id && x.team_id === p.team_id), dep = String(l.departure_at || "").slice(0, 10);
        if (!own.has(l.lead_id) || !TICKET_MODES.has(l.mode) || (l.status || "not_booked") !== "not_booked" || m.booked || ["other", "artist"].includes(l.booked_by)) continue;
        if (dep && (dep < today || dep > tUntil)) continue;
        out.push({ ...base, kind: "ticket", legId: l.id, route: `${l.from_city || "?"} → ${l.to_city || "?"}`, departs: dep || null, byClient: !l.booked_by });
      }
    }
  }
  // A ticket shared by several people is one line: "Abhishek, Bipan".
  const merged = [];
  for (const r of out) {
    const same = r.kind === "ticket" && merged.find((x) => x.kind === "ticket" && x.legId === r.legId);
    if (same) { same.teamIds.push(r.teamId); same.names.push(r.member); } else merged.push({ ...r, teamIds: [r.teamId], names: [r.member] });
  }
  merged.forEach((r) => { if (r.names.length > 1) r.member = r.names.map((n) => String(n).split(" ")[0]).join(", "); });
  return merged.sort((a, b) => String(a.departs || a.date).localeCompare(String(b.departs || b.date)) || a.member.localeCompare(b.member));
}
// Who and where: the same person at the same event, or the same ticket. What's missing can change (there and back → back).
const gapKey = (g) => (g.kind === "ticket" ? `ticket|${g.legId}` : `person|${g.leadId}|${g.teamId}`);
// Travel alerts sent before they kept their items: read their lines back ("Name: what · Event (2026-12-03)") so they
// update like the new ones. A line that can't be matched to anything any more counts as sorted.
async function upgradeOldTravelAlerts() {
  const old = (await pool.query("SELECT id, message FROM admin_notifications WHERE items IS NULL AND message LIKE '%Travel to sort out%'")).rows;
  for (const n of old) {
    const unesc = (x) => String(x).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const items = [];
    for (const raw of String(n.message).split("<br>").slice(1)) {
      const m = /^(.+?): (.+) · (.+) \((\d{4}-\d{2}-\d{2})\)$/.exec(unesc(raw).trim());
      if (!m) continue;
      const [, who, what, event, date] = m;
      const lead = (await pool.query("SELECT id FROM leads WHERE name = $1 AND date = $2 LIMIT 1", [event, date])).rows[0];
      const leadId = lead ? await comboMainId(lead.id) : "gone";
      const kind = /^ticket /.test(what) ? "ticket" : what === "no journey there or back" ? "none" : what === "no journey there" ? "there" : "back";
      let key = `gone|${items.length}`;
      if (kind === "ticket") {
        const route = /^ticket (.+?) → (.+?)(?: \(|\s+not booked)/.exec(what);
        const leg = route && lead ? (await pool.query("SELECT id FROM travel_legs WHERE lead_id = ANY($1) AND from_city = $2 AND to_city = $3 LIMIT 1", [await comboLeadIds(lead.id), route[1], route[2]])).rows[0] : null;
        if (leg) key = `ticket|${leg.id}`;
      } else {
        const t = (await pool.query("SELECT id FROM team WHERE name = $1 LIMIT 1", [who])).rows[0];
        if (t && lead) key = `person|${leadId}|${t.id}`;
      }
      items.push({ key, who, what, kind, event, date });
    }
    if (items.length) await pool.query("UPDATE admin_notifications SET items = $1 WHERE id = $2", [JSON.stringify(items), n.id]);
  }
}
// The alert as it stands now: each item sorted, partly sorted (what's left), or still open.
async function liveTravelAlert(n) {
  let items; try { items = JSON.parse(n.items); } catch { return n.message; }
  if (!Array.isArray(items) || !items.length) return n.message;
  const now = new Map((await travelGaps({ days: 3650, ticketDays: 3650 })).map((g) => [gapKey(g), g]));
  const unknown = (i) => String(i.key).startsWith("gone|"); // an older line that could not be matched: never called sorted on a guess
  const open = items.filter((i) => now.has(i.key) || unknown(i)).length, done = items.length - open;
  const line = (i) => {
    const g = now.get(i.key), where = `${i.event} (${fmtWall(i.date)})`;
    if (unknown(i)) return `⚪ ${escHtml(i.who)}: ${escHtml(i.what)} · ${escHtml(where)} · couldn&#39;t check, see the Today page`;
    if (!g) return `<span style="color:#1C7A80;">✅ <s>${escHtml(i.who)}: ${escHtml(i.what)}</s> · sorted</span> · ${escHtml(where)}`;
    const left = gapText(g);
    return left === i.what ? `⚠️ ${escHtml(i.who)}: ${escHtml(i.what)} · ${escHtml(where)}` : `🟡 ${escHtml(i.who)}: partly sorted, still ${escHtml(left)} · ${escHtml(where)}`;
  };
  const head = !open ? `✅ Travel sorted — all ${items.length} item${items.length > 1 ? "s" : ""} from this alert are done.` : `⚠️ Travel to sort out — ${open} of ${items.length} still open${done ? `, ${done} sorted` : ""}:`;
  return `${head}<br>${items.slice(0, 12).map(line).join("<br>")}${items.length > 12 ? `<br>…and ${items.length - 12} more on the Today page` : ""}`;
}
const gapText = (g) => g.kind === "ticket" ? `ticket ${g.route}${g.departs ? ` (${fmtWall(g.departs)})` : ""} not booked${g.byClient ? ", the client books it" : ""}` : g.kind === "none" ? "no journey there or back" : g.kind === "there" ? "no journey there" : "no journey back";
app.get("/api/travel-gaps", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const scope = isScopedManager(req.user) ? await assignedLeadIdSet(req.user) : null;
  const leadIds = req.query.leadId ? [await comboMainId(String(req.query.leadId)), ...(await comboLeadIds(String(req.query.leadId)))] : null;
  let rows = await travelGaps(req.query.leadId ? { days: 3650, ticketDays: 3650, leadIds } : {});
  if (scope) rows = rows.filter((r) => scope.has(r.leadId));
  res.json(rows.map((r) => ({ ...r, text: gapText(r) })));
});
// "No travel needed" for one person at one event (lives nearby, or makes their own way), or undo it.
app.post("/api/travel-gaps/not-needed", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const leadId = String(req.body.leadId || ""), teamId = String(req.body.teamId || "");
  if (!(await leadInManagerScope(req.user, leadId))) return scopeDeny(res);
  const r = await pool.query("UPDATE event_assignments SET travel_ok = $1 WHERE lead_id = ANY($2) AND team_id = $3", [req.body.on === false ? 0 : 1, await comboLeadIds(leadId), teamId]);
  if (!r.rowCount) return res.status(404).json({ error: "That person isn't on this event's line-up." });
  const who = (await pool.query("SELECT t.name, l.name AS event FROM team t, leads l WHERE t.id = $1 AND l.id = $2", [teamId, leadId])).rows[0];
  if (who) logActivity(req, `${who.name}: ${req.body.on === false ? "travel needed again" : "no travel needed"} for ${who.event}`, leadId);
  res.json({ ok: true });
});
app.get("/api/travel-desk", requireAuth, requireCapability("assign_team"), async (req, res) => { res.json(await buildTravelDesk(req.user)); });

// ---------- Travel-day reminders to artists, and one alert to the organiser when travel is still unbooked close to the date ----------
// ---------- Outstation check-ins ----------
// Flights, trains and buses: the artist uploads a photo at the station/airport at least 1 hour before departure.
// Check-in opens 3 hours before departure and closes 2 hours after; late = after the 1-hour mark, missed = never.
const CHECKIN_MODES = new Set(["flight", "train", "bus"]);
const CHECKIN_OPEN_MS = 3 * 3600e3, CHECKIN_DUE_MS = 3600e3, CHECKIN_CLOSE_MS = 2 * 3600e3;
let checkinLaunchCache = null;
async function checkinLaunchMs() {
  if (checkinLaunchCache) return checkinLaunchCache;
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = 'checkin_launch'")).rows[0];
  checkinLaunchCache = r ? Date.parse(r.template) || Date.now() : Date.now();
  return checkinLaunchCache;
}
// Departure as a moment in time (IST), or null when the date or time isn't set.
function legDepartMs(leg) {
  const day = String(leg.departure_at || "").slice(0, 10);
  // Older journeys keep the time inside the date ("2026-12-04T16:39"); midnight there only means "no time given".
  const inDate = /T(\d{2}:\d{2})/.exec(String(leg.departure_at || ""));
  const m = /^(\d{1,2}):(\d{2})/.exec(String(leg.departure_time || (inDate && inDate[1] !== "00:00" ? inDate[1] : "")));
  if (!isDayString(day) || !m) return null;
  return Date.parse(`${day}T${m[1].padStart(2, "0")}:${m[2]}:00+05:30`);
}
// Where one artist stands on one journey: null when no check-in is needed.
function checkinInfo(leg, ci, launchMs, now = Date.now()) {
  if (!CHECKIN_MODES.has(leg.mode) || !["booked", "self_arranged"].includes(leg.status)) return null;
  const dep = legDepartMs(leg);
  if (!dep || dep < launchMs) return null;
  const due = dep - CHECKIN_DUE_MS, opens = dep - CHECKIN_OPEN_MS, closes = dep + CHECKIN_CLOSE_MS;
  let state;
  if (ci) state = ci.late ? "late" : "done";
  else if (now < opens) state = "upcoming";
  else if (now <= due) state = "open";
  else if (now <= closes) state = "overdue";
  else state = "missed";
  const iso = (t) => new Date(t).toISOString();
  return { state, departAt: iso(dep), dueAt: iso(due), opensAt: iso(opens), closesAt: iso(closes), at: ci ? ci.taken_at : null };
}
const legWhat = (l) => `${({ flight: "Flight", train: "Train", bus: "Bus" })[l.mode] || "Travel"} ${[l.from_city, l.to_city].filter(Boolean).join(" → ")}`.trim();
const istClock = (iso) => new Date(Date.parse(iso) + 5.5 * 3600e3).toISOString().slice(11, 16);
const shortDay = (ymd) => new Date(ymd + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
// "6:30 PM", or "6:30 PM on 24 Nov" when it isn't today (IST).
const istWhenText = (iso) => { const t = new Date(Date.parse(iso) + 5.5 * 3600e3).toISOString(); return fmt12(t.slice(11, 16)) + (t.slice(0, 10) === todayIST() ? "" : " on " + shortDay(t.slice(0, 10))); };
async function founderTeamIds() {
  return new Set((await pool.query("SELECT team_id FROM users WHERE access_level = 'admin' AND team_id IS NOT NULL")).rows.map((r) => r.team_id));
}
// Penalties can be switched on and off in Settings; off unless switched on. Only journeys departing after it was switched
// on can be penalised, so turning it on never reaches back. Check-in photos and reminders carry on either way.
async function penaltiesSince() {
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = 'checkin_penalties'")).rows[0];
  return r && r.template !== "off" ? Date.parse(r.template) || null : null;
}
// A late or missed check-in: recorded once per journey and artist, then the admin decides.
async function raiseCheckinPenalty(leg, teamId, kind, minutesLate) {
  const since = await penaltiesSince();
  if (!since || (legDepartMs(leg) || 0) < since) return;
  const id = uuid(), now = new Date().toISOString();
  const won = await pool.query(`INSERT INTO travel_penalties (id, leg_id, team_id, lead_id, kind, minutes_late, status, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,'pending',$7) ON CONFLICT (leg_id, team_id) DO NOTHING RETURNING id`, [id, leg.id, teamId, leg.lead_id, kind, minutesLate || null, now]);
  if (!won.rows.length) return;
  const who = (await pool.query("SELECT name FROM team WHERE id = $1", [teamId])).rows[0]?.name || "An artist";
  const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [leg.lead_id])).rows[0] || {};
  const what = kind === "late" ? `checked in ${minutesLate} min late` : "didn't check in";
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `📸 ${escHtml(who)} ${what} for ${escHtml(legWhat(leg))} (${escHtml(lead.name || "")}, ${escHtml(lead.date || "")}). Apply or waive the penalty in the event's Travel plan.`, now]);
  sendPushToAll("📸 Check-in " + (kind === "late" ? "late" : "missed"), `${who} — ${legWhat(leg)}`, "/login", { adminOnly: true }).catch(() => {});
}
// Save one artist's check-in photo for a journey.
async function saveCheckin(teamId, legId, file) {
  const leg = (await pool.query(`SELECT tl.*, ${MY_STATUS} AS status FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id AND tm.team_id = $2 WHERE tl.id = $1`, [legId, teamId])).rows[0];
  if (!leg) return { status: 404, error: "That journey isn't on your plan." };
  if ((await founderTeamIds()).has(teamId)) return { status: 400, error: "Check-ins aren't needed for you." };
  const now = Date.now();
  const info = checkinInfo(leg, null, await checkinLaunchMs(), now);
  if (!info) return { status: 400, error: "This journey doesn't need a check-in." };
  if ((await pool.query("SELECT 1 FROM travel_checkins WHERE leg_id = $1 AND team_id = $2", [legId, teamId])).rows.length) return { status: 409, error: "You've already checked in for this journey." };
  if (info.state === "upcoming") return { status: 400, error: `Check-in opens 3 hours before departure — from ${istWhenText(info.opensAt)}.` };
  if (info.state === "missed") return { status: 400, error: "Check-in for this journey has closed." };
  if (!file || !/^image\//.test(file.mimetype || "")) return { status: 400, error: "Take a photo of yourself at the station or airport." };
  const late = now > Date.parse(info.dueAt);
  const takenAt = new Date(now).toISOString();
  await pool.query("INSERT INTO travel_checkins (id, leg_id, team_id, mime_type, photo, taken_at, due_at, late) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [uuid(), legId, teamId, file.mimetype, file.buffer, takenAt, info.dueAt, late ? 1 : 0]);
  if (late) await raiseCheckinPenalty(leg, teamId, "late", Math.max(1, Math.round((now - Date.parse(info.dueAt)) / 60000)));
  return { ok: true, late, at: takenAt };
}
// An applied penalty for this artist on any date of this event's combo: no reimbursement claims for that trip.
async function claimBlockedByPenalty(teamId, leadId) {
  const ids = await comboLeadIds(leadId);
  return !!(await pool.query("SELECT 1 FROM travel_penalties WHERE team_id = $1 AND lead_id = ANY($2) AND status = 'applied' LIMIT 1", [teamId, ids])).rows.length;
}
// Reminders to check in, and missed check-ins once a journey's check-in has closed (runs with the travel reminders).
async function runCheckinWatch() {
  const launch = await checkinLaunchMs();
  const founders = await founderTeamIds();
  const from = new Date(launch + 5.5 * 3600e3).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 5.5 * 3600e3 + 86400e3).toISOString().slice(0, 10);
  const { rows } = await pool.query(`
    SELECT tl.*, ${MY_STATUS} AS status, tm.team_id, c.taken_at, c.late
    FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id JOIN leads l ON l.id = tl.lead_id
    LEFT JOIN travel_checkins c ON c.leg_id = tl.id AND c.team_id = tm.team_id
    WHERE tl.mode IN ('flight','train','bus') AND (tl.status IN ('booked','self_arranged') OR tm.booked = 1) AND l.stage IN ('Confirmed','Completed')
      AND LEFT(tl.departure_at, 10) >= $1 AND LEFT(tl.departure_at, 10) <= $2
      AND EXISTS (SELECT 1 FROM event_assignments ea WHERE ea.team_id = tm.team_id AND ea.status <> 'declined'
        AND ea.lead_id IN (tl.lead_id, COALESCE(tl.to_lead_id, tl.lead_id), COALESCE(tl.from_lead_id, tl.lead_id)))`, [from, to]);
  const flag = async (key) => (await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [key, new Date().toISOString()])).rows.length > 0;
  for (const r of rows) {
    if (founders.has(r.team_id)) continue;
    const info = checkinInfo(r, r.taken_at ? r : null, launch);
    if (!info) continue;
    if (info.state === "open" && await flag(`checkinopen:${r.id}:${r.team_id}`)) {
      await addTeamNotification(r.team_id, `📸 Check in for your ${legWhat(r)}: upload a photo at the station/airport by ${istWhenText(info.dueAt)} (1 hour before departure). Open your event → Travel → Check in.${(await penaltiesSince()) ? " Late check-in means no travel reimbursement for this trip." : ""}`);
    }
    if (info.state === "overdue" && await flag(`checkinlate:${r.id}:${r.team_id}`)) {
      await addTeamNotification(r.team_id, `⚠️ You haven't checked in for your ${legWhat(r)} yet — it was due at ${istWhenText(info.dueAt)}. Upload your photo now.`);
    }
    if (info.state === "missed") await raiseCheckinPenalty(r, r.team_id, "missed", null);
  }
}

// ---------- Team ratings after every event ----------
const RATING_MIN_TO_SHOW = 3; // an artist sees their own averages once this many ratings are in
let ratingsLaunchDay = null;
async function ratingsLaunch() {
  if (ratingsLaunchDay) return ratingsLaunchDay;
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = 'ratings_launch'")).rows[0];
  ratingsLaunchDay = new Date((r ? Date.parse(r.template) || Date.now() : Date.now()) + 5.5 * 3600e3).toISOString().slice(0, 10);
  return ratingsLaunchDay;
}
// The events one artist still has to rate: played (accepted), over (the last date of a combo has passed), on or after
// the launch day, with at least one other person on the line-up. Everyone on the line-up (artists, social media, anyone
// added who never tapped Accept) gets rated, except the founders, who neither rate nor get rated.
async function ratingsDueFor(teamId, founders) {
  founders = founders || await founderTeamIds();
  if (founders.has(teamId)) return [];
  // Social media cover events, they don't play them: no ratings either way.
  if ((await pool.query("SELECT kind FROM team WHERE id = $1", [teamId])).rows[0]?.kind === "social") return [];
  const today = todayIST(), launch = await ratingsLaunch();
  const mine = (await pool.query(`SELECT l.id, l.date, l.combo_group_id FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
    WHERE ea.team_id = $1 AND ea.status = 'accepted' AND l.stage IN ('Confirmed', 'Completed') AND l.date >= $2 AND l.date < $3 ORDER BY l.date ASC`, [teamId, launch, today])).rows;
  const groups = new Map();
  for (const r of mine) { const g = r.combo_group_id || r.id; if (!groups.has(g)) groups.set(g, r); }
  const out = [];
  for (const [g, first] of groups) {
    const dates = first.combo_group_id
      ? (await pool.query("SELECT id, date, venue, city FROM leads WHERE combo_group_id = $1 AND stage IN ('Confirmed', 'Completed') ORDER BY date ASC, id ASC", [first.combo_group_id])).rows
      : (await pool.query("SELECT id, date, venue, city FROM leads WHERE id = $1", [first.id])).rows;
    if (!dates.length || dates[dates.length - 1].date >= today) continue;
    const key = dates[0].id;
    if ((await pool.query("SELECT 1 FROM artist_ratings WHERE lead_id = $1 AND rater_team_id = $2 LIMIT 1", [key, teamId])).rows.length) continue;
    const people = (await pool.query(`SELECT DISTINCT t.id, t.name, t.role FROM event_assignments ea JOIN team t ON t.id = ea.team_id
      WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined' AND ea.team_id <> $2 ORDER BY t.name`, [dates.map((d) => d.id), teamId])).rows
      .filter((p) => !founders.has(p.id)).map((p) => ({ teamId: p.id, name: p.name, role: p.role || "" }));
    if (!people.length) continue;
    out.push({ leadId: key, place: placeOf(dates[0]), date: dates[0].date, lastDate: dates[dates.length - 1].date, people });
  }
  return out;
}
// An artist's own averages (only once enough ratings are in, so no single rating can be traced back).
async function myRatingSummary(teamId) {
  const r = (await pool.query(`SELECT COUNT(*)::int AS n, AVG(performance) AS p, AVG(punctuality) AS u, AVG(attitude) AS a
    FROM artist_ratings WHERE ratee_team_id = $1`, [teamId])).rows[0];
  if (!r || r.n < RATING_MIN_TO_SHOW) return { count: r ? r.n : 0, shown: false };
  const f = (x) => Math.round(Number(x) * 10) / 10;
  return { count: r.n, shown: true, performance: f(r.p), punctuality: f(r.u), attitude: f(r.a), overall: f((Number(r.p) + Number(r.u) + Number(r.a)) / 3) };
}
async function saveRatings(teamId, body) {
  const due = await ratingsDueFor(teamId);
  const ev = due.find((d) => d.leadId === String(body.leadId || ""));
  if (!ev) return { status: 404, error: "Nothing to rate for that event — it may already be done." };
  const list = Array.isArray(body.ratings) ? body.ratings : [];
  const star = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };
  const rows = [];
  for (const p of ev.people) {
    const r = list.find((x) => x && x.teamId === p.teamId);
    const s = r && { performance: star(r.performance), punctuality: star(r.punctuality), attitude: star(r.attitude) };
    if (!s || !s.performance || !s.punctuality || !s.attitude) return { status: 400, error: `Give ${p.name} stars for performance, punctuality and attitude.` };
    rows.push({ ratee: p.teamId, ...s, note: cleanText(r.note, 500) || null });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const now = new Date().toISOString();
    for (const r of rows) {
      await client.query(`INSERT INTO artist_ratings (id, lead_id, rater_team_id, ratee_team_id, performance, punctuality, attitude, note, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (lead_id, rater_team_id, ratee_team_id) DO NOTHING`,
        [uuid(), ev.leadId, teamId, r.ratee, r.performance, r.punctuality, r.attitude, r.note, now]);
    }
    await client.query("COMMIT");
  } catch (err) { await client.query("ROLLBACK").catch(() => {}); throw err; }
  finally { client.release(); }
  return { ok: true };
}
// Every morning from 9 AM: one reminder a day to each artist who still has ratings to give.
async function runRatingReminders() {
  const ist = new Date(Date.now() + 5.5 * 3600e3);
  if (ist.getUTCHours() < 9) return;
  const today = ist.toISOString().slice(0, 10), launch = await ratingsLaunch();
  const founders = await founderTeamIds();
  const raters = (await pool.query(`SELECT DISTINCT ea.team_id FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
    WHERE ea.status = 'accepted' AND l.stage IN ('Confirmed', 'Completed') AND l.date >= $1 AND l.date < $2`, [launch, today])).rows.map((r) => r.team_id);
  for (const t of raters) {
    if (founders.has(t)) continue;
    const due = await ratingsDueFor(t, founders);
    if (!due.length) continue;
    const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`ratingrem:${t}:${today}`, new Date().toISOString()]);
    if (!won.rows.length) continue;
    await addTeamNotification(t, `⭐ Please rate your team for ${due.map((d) => `${d.place} (${shortDay(d.date)})`).join(", ")} — 3 quick stars each, anonymous. The app stays locked until you do.`);
  }
}

async function sendTravelReminders() {
  pool.query("DELETE FROM deleted_documents WHERE deleted_at < $1", [new Date(Date.now() - 30 * 86400e3).toISOString()]).catch(() => {});
  try { await runRatingReminders(); } catch (err) { console.error("Rating reminders failed (not fatal):", err.message); }
  try { await runCheckinWatch(); } catch (err) { console.error("Check-in watch failed (not fatal):", err.message); }
  try {
    const ist = new Date(Date.now() + 5.5 * 3600e3);
    const hour = ist.getUTCHours();
    const today = ist.toISOString().slice(0, 10);
    const tomorrow = new Date(ist.getTime() + 86400e3).toISOString().slice(0, 10);
    const fromEve = Number(process.env.REMINDER_FROM_HOUR || 17);
    const dayOf = (kind, when, due) => async () => {
      const { rows } = await pool.query(`
        SELECT tl.id, tl.mode, tl.from_city, tl.to_city, tl.departure_time, tl.booking_ref, tl.status, tm.team_id, l.id AS lead_id
        FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id JOIN leads l ON l.id = tl.lead_id
        JOIN event_assignments ea ON ea.lead_id = l.id AND ea.team_id = tm.team_id
        WHERE LEFT(tl.departure_at, 10) = $1 AND tl.mode <> 'stay' AND (tl.status IN ('booked','self_arranged') OR tm.booked = 1)
          AND l.stage = 'Confirmed' AND ea.status <> 'declined'`, [when]);
      for (const r of rows) {
        const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`${kind}:${r.id}:${r.team_id}`, new Date().toISOString()]);
        if (!won.rows.length) continue;
        const what = `${({ flight: "Flight", train: "Train", bus: "Bus", car: "Car", self: "Travel" })[r.mode] || "Travel"} ${[r.from_city, r.to_city].filter(Boolean).join(" → ")}`;
        await addTeamNotification(r.team_id, `${due}: ${what}${r.departure_time ? " at " + fmt12(r.departure_time) : ""}.${r.booking_ref ? " Ref " + r.booking_ref + "." : ""} Open your travel plan for tickets.`);
      }
    };
    if (hour >= fromEve) await dayOf("travelrem1", tomorrow, "Tomorrow")();
    if (hour >= 6 && hour < 13) await dayOf("travelrem0", today, "Today")();
    // Every morning from 9: one alert listing everyone still without travel (event within 7 days) or without a ticket
    // (leaving within 5 days). It comes back each day until it's sorted. Artists still without any journey a week
    // before get a note of their own, once.
    if (hour >= 9) {
      const gaps = await travelGaps({ days: 7, ticketDays: 5 });
      if (gaps.length && (await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`travelgaps:${today}`, new Date().toISOString()])).rows.length) {
        const lines = gaps.slice(0, 8).map((g) => `${g.member}: ${gapText(g)} · ${g.event} (${fmtWall(g.date)})`);
        const msg = `⚠️ Travel to sort out — ${gaps.length} item${gaps.length > 1 ? "s" : ""}:<br>${lines.map(escHtml).join("<br>")}${gaps.length > 8 ? `<br>…and ${gaps.length - 8} more on the Today page` : ""}`;
        const items = gaps.map((g) => ({ key: gapKey(g), who: g.member, what: gapText(g), kind: g.kind, event: g.event, date: g.date }));
        await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at, items) VALUES ($1,$2,NULL,'coordination',$3,$4)", [uuid(), msg, new Date().toISOString(), JSON.stringify(items)]);
        sendPushToAll("Travel to sort out", lines.slice(0, 3).join(" · ") + (gaps.length > 3 ? ` +${gaps.length - 3} more` : ""), "/login", { adminOnly: true }).catch(() => {});
      }
      const founders = await founderTeamIds();
      for (const g of gaps.filter((x) => x.kind === "none" && !founders.has(x.teamId))) {
        if (!(await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`travelgapartist:${g.leadId}:${g.teamId}`, new Date().toISOString()])).rows.length) continue;
        const place = placeOf((await pool.query("SELECT venue, city FROM leads WHERE id = $1", [g.leadId])).rows[0] || { city: g.city });
        await addTeamNotification(g.teamId, `🧳 Your travel for ${place} on ${fmtWall(g.first)} isn't planned yet. Team TOL has been reminded. If you're making your own way or your plans have changed, please tell us.`).catch(() => {});
        await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'coordination',$3)",
          [uuid(), escHtml(`🧳 ${g.member} has been told their travel for ${g.event} (${g.date}) isn't planned yet.`), new Date().toISOString()]);
      }
    }
    // Organiser alert: travel still unbooked 7 days or less before the event (once per event).
    const soon = new Date(ist.getTime() + 7 * 86400e3).toISOString().slice(0, 10);
    const { rows: open } = await pool.query(`
      SELECT l.id, l.name, l.date, COUNT(*) AS n FROM travel_legs tl JOIN leads l ON l.id = tl.lead_id
      WHERE l.stage = 'Confirmed' AND l.date >= $1 AND l.date <= $2 AND tl.status = 'not_booked' GROUP BY l.id, l.name, l.date`, [today, soon]);
    // Replaced by the daily "Travel to sort out" alert above, which shows each item as sorted once it is.
    if (open.length && false) for (const o of open) {
      const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`unbooked7:${o.id}`, new Date().toISOString()]);
      if (!won.rows.length) continue;
      const msg = `⚠️ Travel still not booked — ${escHtml(o.name)} (${escHtml(o.date)}): ${o.n} item${Number(o.n) > 1 ? "s" : ""} to book.`;
      await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'coordination',$3)", [uuid(), msg, new Date().toISOString()]);
      sendPushToAll("Travel not booked", `${o.name} (${o.date}): ${o.n} to book`, "/login", { adminOnly: true }).catch(() => {});
    }
  } catch (err) { console.error("sendTravelReminders failed (not fatal):", err.message); }
}

const DRUM_NOTE_FOR_DRUMMER = { v_drums: "Please carry your V-drums", venue_kit: "Drum kit is provided at the venue", none: "No drums at this event" };
async function loadArtistPortal(token) {
  if (!token || String(token).length < 16) return null;
  const m = (await pool.query("SELECT id, name, role, kind FROM team WHERE portal_token = $1", [String(token)])).rows[0];
  if (!m) return null;
  return loadArtistPortalFor(m);
}
async function loadArtistPortalFor(m) {
  const rows = (await pool.query(`
    SELECT ea.id AS assignment_id, ea.status, ea.note, ea.confirm_token,
           leads.id AS lead_id, leads.name AS client_name, leads.event_type, leads.city, leads.date, leads.venue,
           leads.event_time, leads.soundcheck_time, leads.pcs, leads.stage, leads.combo_group_id, leads.drums, leads.duration,
           leads.contacts, leads.food_notes, leads.sound_manager_name, leads.sound_manager_phone, leads.coordinator_name, leads.coordinator_phone,
           ex.id AS fee_id, ex.member_received,
           ex.paid AS pay_paid, ex.amount AS pay_amount, ex.paid_amount AS pay_paid_amount, ex.payment_date, ex.payment_mode
    FROM event_assignments ea
    JOIN leads ON leads.id = ea.lead_id
    LEFT JOIN expenses ex ON ex.team_id = ea.team_id AND ex.lead_id = ea.lead_id AND ex.category = 'artist_fee'
    WHERE ea.team_id = $1 AND leads.stage IN ('Confirmed', 'Completed', 'Tentative')
    ORDER BY leads.date ASC
  `, [m.id])).rows;
  for (const r of rows) {
    if (!r.confirm_token) { r.confirm_token = uuid(); await pool.query("UPDATE event_assignments SET confirm_token = $1 WHERE id = $2", [r.confirm_token, r.assignment_id]); }
  }
  // A combo's travel is shared: legs logged on any date of the combo belong to every date the artist plays.
  const comboGroups = [...new Set(rows.map((r) => r.combo_group_id).filter(Boolean))];
  const comboSibs = comboGroups.length ? (await pool.query("SELECT id, combo_group_id FROM leads WHERE combo_group_id = ANY($1)", [comboGroups])).rows : [];
  const leadIds = [...new Set([...rows.map((r) => r.lead_id), ...comboSibs.map((x) => x.id)])];
  const legs = leadIds.length ? (await pool.query(`
    SELECT tl.id, tl.lead_id, tl.to_lead_id, tl.from_lead_id, tl.leg_type, tl.mode, tl.from_city, tl.to_city, tl.departure_at, tl.arrival_at,
           tl.departure_time, tl.arrival_time, ${MY_STATUS} AS status, tl.booking_ref, tl.preferred_service, tl.travel_class, tl.manager_notes, tl.group_id, tl.trip_order, tl.return_ticket
    FROM travel_legs tl JOIN travel_leg_members tm ON tm.leg_id = tl.id AND tm.team_id = $1
    WHERE tl.lead_id = ANY($2) OR tl.to_lead_id = ANY($2) OR tl.from_lead_id = ANY($2)
    ORDER BY tl.departure_at ASC NULLS LAST
  `, [m.id, leadIds])).rows : [];
  const legIds = legs.map((l) => l.id);
  const docs = legIds.length ? (await pool.query("SELECT id, original_name, travel_leg_id FROM documents WHERE travel_leg_id = ANY($1) ORDER BY uploaded_at ASC", [legIds])).rows : [];
  const checkins = legIds.length ? (await pool.query("SELECT leg_id, taken_at, late FROM travel_checkins WHERE team_id = $1 AND leg_id = ANY($2)", [m.id, legIds])).rows : [];
  const penOn = !!(await penaltiesSince());
  const penalties = legIds.length ? (await pool.query("SELECT leg_id, kind, status, minutes_late FROM travel_penalties WHERE team_id = $1 AND leg_id = ANY($2)", [m.id, legIds])).rows.filter((x) => penOn || x.status === "applied") : [];
  const exempt = (await founderTeamIds()).has(m.id);
  // The social media team also gets each event's shoot brief and content checklist.
  const content = m.kind === "social" ? await contentRows(rows.map((r) => r.lead_id)) : null;
  return { member: m, rows, legs, docs, comboSibs, checkins, penalties, penOn, exempt, content, launchMs: await checkinLaunchMs() };
}
app.get("/api/public/me/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." });
  const out = await buildArtistPortal(p);
  // Their own saved details (bank masked), so the link page can show them.
  {
    const m = (await pool.query("SELECT email, phone, reg_details, bank FROM team WHERE id = $1", [p.member.id])).rows[0] || {};
    const d = parseJson(m.reg_details), bk = parseJson(m.bank);
    const idN = (await pool.query("SELECT count(*)::int n FROM team_id_docs WHERE team_id = $1", [p.member.id])).rows[0].n;
    const details = {}; Object.keys(PROFILE_KEYS).forEach((k) => { if (d[k]) details[k] = d[k]; });
    out.profile = { email: m.email || "", phone: m.phone || "", details, idCount: idN,
      bank: { holder: bk.holder || "", account: bk.account ? "•••• " + String(bk.account).slice(-4) : "", ifsc: bk.ifsc || "", bankName: bk.bankName || "", upi: bk.upi || "" },
      missing: profileGaps({ ...m, reg_details: m.reg_details, bank: m.bank }, idN), completeUrl: "/complete/" + encodeURIComponent(req.params.token) };
  }
  if (p.member.kind === "social") {
    out.contentStart = CONTENT_START;
    const m = (await pool.query("SELECT id, name, kind, access FROM team WHERE id = $1", [p.member.id])).rows[0];
    out.contentOthers = await contentOthersFor(m, new Set([...(out.upcoming || []), ...(out.past || [])].map((e) => e.leadId)));
    // Every confirmed event coming up (place only), so they can plan content for any of them.
    if (accessOf(m).allEvents) out.schedule = (await teamSchedule(false)).map(({ leadId, date, place, eventType, eventTime, lineup }) => ({ leadId, date, place, experience: packageName(eventType), eventTime, lineup }));
  }
  res.json(out);
});
// The same for an artist logged into the app.
app.get("/api/my/portal", requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!req.user.team_id) return res.json({ name: req.user.username, upcoming: [], past: [], money: { items: [], payouts: [], history: [], advance: 0, owedNow: 0, upcoming: 0, received: 0, receivedThisMonth: 0 }, checkinsNow: [], ratingsDue: [], myRatings: null });
  const m = (await pool.query("SELECT id, name, role, kind, access FROM team WHERE id = $1", [req.user.team_id])).rows[0];
  if (!m) return res.status(404).json({ error: "Your login isn't linked to a team member — ask Team TOL." });
  if (m.kind === "social") await syncSalaries(m.id);
  const portal = await buildArtistPortal(await loadArtistPortalFor(m));
  const access = accessOf(m);
  portal.kind = m.kind || "core";
  portal.access = access;
  // Client names only when the admin has switched that on for this person.
  if (access.clientNames) {
    const ids = [...new Set([...(portal.upcoming || []), ...(portal.past || [])].map((e) => e.leadId || e.lead_id).filter(Boolean))];
    const names = ids.length ? Object.fromEntries((await pool.query("SELECT id, name FROM leads WHERE id = ANY($1::text[])", [ids])).rows.map((r) => [r.id, r.name])) : {};
    for (const e of [...(portal.upcoming || []), ...(portal.past || [])]) { const n = names[e.leadId || e.lead_id]; if (n) e.clientName = n; }
  }
  if (access.allEvents) portal.schedule = await teamSchedule(access.clientNames);
  if (m.kind === "social") {
    portal.contentStart = CONTENT_START;
    portal.contentOthers = await contentOthersFor(m, new Set([...(portal.upcoming || []), ...(portal.past || [])].map((e) => e.leadId)));
    if (portal.schedule) { const cr = await contentRows(portal.schedule.map((e) => e.leadId)); for (const e of portal.schedule) { const v = contentView(cr[e.leadId]); e.cn = { plan: !!(v.brief || v.shots.length), people: v.contacts.length }; } }
  }
  res.json(portal);
});

// The on-the-day contacts an artist may see: sound manager, coordinator, venue… never the client themselves.
function artistContacts(r) {
  let list = null;
  try { list = JSON.parse(r.contacts || "null"); } catch { list = null; }
  if (!Array.isArray(list)) {
    list = [];
    if (r.sound_manager_name || r.sound_manager_phone) list.push({ role: "Sound manager", name: r.sound_manager_name || "", phone: r.sound_manager_phone || "" });
    if (r.coordinator_name || r.coordinator_phone) list.push({ role: "Event coordinator", name: r.coordinator_name || "", phone: r.coordinator_phone || "" });
  }
  return list.filter((c) => c && !c.fromClient && !c.byHost && !/client/i.test(c.role || "") && (c.phone || c.name)).map((c) => ({ role: c.role || "Contact", name: c.name || "", phone: c.phone || "", address: c.address || "" }));
}

// Everything one artist sees: their events (details, travel, line-up, pay, claims) and their money with us.
async function buildArtistPortal(p) {
  const today = todayIST();
  // An event they declined is gone from their app and link page (money already earned or claimed stays under Money).
  const events = p.rows.filter((r) => r.status !== "declined").map((r) => {
    const sib = new Set([r.lead_id, ...(r.combo_group_id ? p.rows.filter((x) => x.combo_group_id === r.combo_group_id).map((x) => x.lead_id) : []), ...(r.combo_group_id ? p.comboSibs.filter((x) => x.combo_group_id === r.combo_group_id).map((x) => x.id) : [])]);
    const mine = orderLegs(p.legs.filter((l) => sib.has(l.lead_id) || sib.has(l.to_lead_id) || sib.has(l.from_lead_id))).map((l) => {
      const other = !sib.has(l.lead_id);
      const type = other ? (sib.has(l.to_lead_id) ? "going" : "return") : l.leg_type;
      return {
        groupId: l.group_id || null, tripOrder: l.trip_order, type, mode: l.mode, from: l.from_city, to: l.to_city, departureAt: l.departure_at ? String(l.departure_at).slice(0, 10) : null, arrivalAt: l.arrival_at ? String(l.arrival_at).slice(0, 10) : null,
        departureTime: l.departure_time, arrivalTime: l.arrival_time, status: l.status, ref: l.booking_ref, service: l.preferred_service, travelClass: l.travel_class, returnTicket: l.arrival_at && l.return_ticket ? l.return_ticket : null,
        tickets: p.docs.filter((d) => d.travel_leg_id === l.id).map((d) => ({ id: d.id, name: d.original_name })),
        id: l.id,
        checkin: p.exempt || r.status === "declined" ? null : checkinInfo(l, (p.checkins || []).find((c) => c.leg_id === l.id) || null, p.launchMs),
        penOn: p.penOn,
        penalty: (() => { const x = (p.penalties || []).find((q) => q.leg_id === l.id); return x ? { kind: x.kind, status: x.status, minutesLate: x.minutes_late } : null; })(),
      };
    });
    const isPast = r.date < today;
    return {
      confirmToken: r.confirm_token, status: r.status, note: r.note, place: placeOf({ venue: r.venue, city: r.city }), experience: packageName(r.event_type), city: r.city, date: r.date,
      venue: r.venue, eventTime: r.event_time, soundcheckTime: r.soundcheck_time, pcs: r.pcs, tentative: r.stage === "Tentative", past: isPast,
      leadId: r.lead_id, assignmentId: r.assignment_id, duration: r.duration || null,
      contacts: artistContacts(r), lineup: [], food: r.food_notes || null,
      ...(p.content ? { content: contentView(p.content[r.lead_id]) } : {}),
      fee: r.pay_amount != null ? Number(r.pay_amount) : null, feeId: r.fee_id || null, memberReceived: !!r.member_received,
      drumNote: /drum/i.test(p.member.role || "") ? DRUM_NOTE_FOR_DRUMMER[r.drums] || null : null,
      travel: mine, travelAck: null,
      pay: isPast ? { paid: !!r.pay_paid, amount: r.pay_amount != null ? Number(r.pay_amount) : null, paidSoFar: r.pay_paid ? Number(r.pay_amount) : Number(r.pay_paid_amount || 0), date: r.payment_date, mode: r.payment_mode } : null,
    };
  });
  for (const e of events) { const row = p.rows.find((r) => r.confirm_token === e.confirmToken); e.travelAck = e.travel.length && row ? await travelAckState(row.lead_id, p.member.id) : { state: "none", at: null }; }
  // Who else is playing (names only), for each event.
  const ids = p.rows.map((r) => r.lead_id);
  const crew = ids.length ? (await pool.query(`SELECT ea.lead_id, t.name, t.role, ea.status FROM event_assignments ea JOIN team t ON t.id = ea.team_id
    WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined' AND ea.team_id <> $2 ORDER BY t.name`, [ids, p.member.id])).rows : [];
  // Prakriti always first, then Ashwin, then everyone else as before.
  const lineRank = (n) => (/^Prakriti/.test(n) ? 0 : /^Ashwin/.test(n) ? 1 : 2);
  for (const e of events) e.lineup = crew.filter((c) => c.lead_id === e.leadId).map((c) => ({ name: c.name, role: c.role || "", confirmed: c.status === "accepted" })).sort((x, y) => lineRank(x.name) - lineRank(y.name));
  const claimRows = await attachReceiptInfo((await pool.query(
    "SELECT * FROM expenses WHERE category = 'reimbursement' AND head NOT LIKE 'Amount owed%' AND head NOT LIKE 'Bonus%' AND team_id = $1 AND lead_id = ANY($2::text[]) ORDER BY created_at DESC",
    [p.member.id, p.rows.map((r) => r.lead_id)])).rows);
  for (const e of events) {
    const row = p.rows.find((r) => r.confirm_token === e.confirmToken);
    e.claims = claimRows.filter((c) => row && c.lead_id === row.lead_id).map((c) => ({
      amount: Number(c.amount), what: c.notes || "", at: String(c.created_at).slice(0, 10), receipts: (c.receipts || []).length,
      status: c.withheld_by ? "withheld" : c.denied_at ? "denied" : !c.approved ? "waiting" : c.paid ? "paid" : Number(c.paid_amount) > 0 ? "part paid" : "approved", paidSoFar: Number(c.paid_amount || 0), paidOn: c.payment_date || null,
    }));
  }
  const login = (await pool.query("SELECT username FROM users WHERE team_id = $1 LIMIT 1", [p.member.id])).rows[0];
  const seenLeg = new Set(), checkinsNow = [];
  for (const e of events) for (const l of e.travel) {
    if (!l.checkin || seenLeg.has(l.id) || !["open", "overdue"].includes(l.checkin.state) && !(l.checkin.state === "upcoming" && Date.parse(l.checkin.opensAt) - Date.now() < 12 * 3600e3)) continue;
    seenLeg.add(l.id);
    checkinsNow.push({ legId: l.id, leadId: e.leadId, confirmToken: e.confirmToken, mode: l.mode, from: l.from, to: l.to, place: e.place, ...l.checkin });
  }
  return { name: p.member.name, kind: p.member.kind || "", hasLogin: !!login, username: login ? login.username : null, upcoming: events.filter((e) => !e.past), past: events.filter((e) => e.past).reverse(), money: await artistMoney(p.member.id), checkinsNow,
    ratingsDue: await ratingsDueFor(p.member.id), myRatings: await myRatingSummary(p.member.id), trips: await artistTrips(p, events) };
}
// All of an artist's journeys in one list (Travel tab of the artist app and link page): the ones on their events, and the
// cancelled ones — taken off by us, or whose event was called off. Place only, never the client's name or our reason.
async function artistTrips(p, events) {
  const seen = new Set(), trips = [];
  for (const e of events) for (const l of e.travel) { if (!seen.has(l.id)) { seen.add(l.id); trips.push({ ...l, place: e.place, leadId: e.leadId, eventDate: e.date, experience: e.experience }); } }
  const day = (v) => (v ? String(v).slice(0, 10) : null);
  const off = (await pool.query(`SELECT tl.id, tl.mode, tl.from_city, tl.to_city, tl.departure_at, tl.arrival_at, tl.departure_time, tl.arrival_time, tl.booking_ref, tl.preferred_service, tl.travel_class, tl.return_ticket,
      tl.cancelled_at, l.venue, l.city, l.stage, l.date AS event_date, l.event_type FROM travel_legs tl LEFT JOIN leads l ON l.id = COALESCE(tl.cancelled_lead_id, tl.lead_id)
    WHERE (tl.cancelled_at IS NOT NULL AND tl.cancelled_was->'members' @> $2::jsonb
        OR tl.cancelled_at IS NULL AND l.stage = 'Cancelled' AND EXISTS (SELECT 1 FROM travel_leg_members m WHERE m.leg_id = tl.id AND m.team_id = $1))
      AND NOT EXISTS (SELECT 1 FROM event_assignments ea WHERE ea.lead_id = l.id AND ea.team_id = $1 AND ea.status = 'declined')
    ORDER BY tl.departure_at DESC NULLS LAST LIMIT 60`, [p.member.id, JSON.stringify([{ teamId: p.member.id }])])).rows;
  for (const l of off) if (!seen.has(l.id)) trips.push({
    id: l.id, mode: l.mode, from: l.from_city, to: l.to_city, departureAt: day(l.departure_at), arrivalAt: day(l.arrival_at), departureTime: l.departure_time, arrivalTime: l.arrival_time,
    ref: l.booking_ref, service: l.preferred_service, travelClass: l.travel_class, returnTicket: l.arrival_at ? parseJson(l.return_ticket) : null, tickets: [], place: l.venue || l.city ? placeOf(l) : "", eventDate: l.event_date || null, experience: l.event_type ? packageName(l.event_type) : "", cancelled: true, eventOff: !l.cancelled_at || l.stage === "Cancelled",
  });
  return trips;
}

// An artist's ledger: what they earned (a fee once its event is played, a claim or amount owed when it's approved) and
// what we paid (each payment, advances included, and anything marked paid by hand), oldest first. Balance = earned − paid:
// above zero we owe them, below zero they hold an advance.
async function artistLedger(teamId) {
  const today = todayIST();
  const items = (await pool.query(`SELECT e.id, e.category, e.head, e.notes, e.amount, e.paid, e.paid_amount, e.payment_date, e.payment_mode, e.created_at,
      l.id AS lead_id, l.date, l.venue, l.city, l.stage, l.event_type
    FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id
    WHERE e.team_id = $1 AND e.approved = 1 AND e.category IN ('artist_fee', 'reimbursement', 'salary') AND e.withheld_by IS NULL
      AND (l.id IS NULL OR l.stage <> 'Cancelled' OR e.paid = 1 OR COALESCE(e.paid_amount, 0) > 0)`, [teamId])).rows;
  const payouts = (await pool.query(`SELECT p.id, p.amount, p.paid_on, p.mode, p.reference, p.extra_total, p.created_at,
      COALESCE((SELECT json_agg(json_build_object('e', i.expense_id, 'a', i.amount)) FROM team_payout_items i WHERE i.payout_id = p.id), '[]') AS covers
    FROM team_payouts p WHERE p.team_id = $1`, [teamId])).rows;
  const label = (r) => r.category === "salary" ? `Salary — ${salaryMonthLabel(r.notes, payDayOf(teamId))}` : r.category === "artist_fee" ? `Fee — ${r.lead_id ? placeOf(r) : "event"}${showsFor(r.event_type) > 1 ? ` (Combo · ${showsFor(r.event_type)} shows)` : ""}` : /^Amount owed/.test(r.head || "") ? `Amount owed${r.notes ? ` — ${r.notes}` : ""}` : /^Bonus/.test(r.head || "") ? `Bonus${r.lead_id ? ` — ${placeOf(r)}` : ""}${r.notes ? ` (${r.notes})` : ""}` : `Reimbursement${r.notes ? ` — ${r.notes}` : ""}${r.lead_id ? ` (${placeOf(r)})` : ""}`;
  const out = [], through = {};
  for (const p of payouts) {
    const covers = (p.covers || []).map((c) => ({ id: c.e, amount: Number(c.a) }));
    covers.forEach((c) => { through[c.id] = (through[c.id] || 0) + c.amount; });
    const what = covers.map((c) => items.find((r) => r.id === c.id)).filter(Boolean).map((r) => (r.category === "salary" ? `salary, ${salaryMonthLabel(r.notes, payDayOf(teamId))}` : r.lead_id ? placeOf(r) : r.category === "artist_fee" ? "fee" : "claim"));
    const bonusOnly = covers.length && covers.every((c) => /^Bonus/.test((items.find((r) => r.id === c.id) || {}).head || ""));
    out.push({ date: p.paid_on, what: `${bonusOnly ? "Bonus paid" : "Payment"}${p.mode ? ` by ${p.mode}` : ""}${p.reference ? ` (ref ${p.reference})` : ""}${what.length ? ` — for ${[...new Set(what)].slice(0, 3).join("; ")}` : ""}${Number(p.extra_total) > 0 ? `${what.length ? "," : " —"} includes advance` : ""}`, credit: 0, debit: Number(p.amount), order: 1, at: p.created_at });
  }
  for (const r of items) {
    const amount = Number(r.amount), due = r.category === "salary" ? salaryDue(r, today, teamId) : r.category !== "artist_fee" || !r.date || r.date < today || r.stage === "Completed";
    if (due) out.push({ date: (r.category === "artist_fee" && r.date) || (/^Bonus/.test(r.head || "") && r.payment_date) || String(r.created_at || "").slice(0, 10) || r.date, what: label(r), credit: amount, debit: 0, order: 0, at: r.created_at });
    const paid = r.paid ? amount : Math.min(amount, Number(r.paid_amount || 0)), hand = paid - (through[r.id] || 0);
    if (hand > 0) out.push({ date: r.payment_date || r.date || String(r.created_at || "").slice(0, 10), what: `Payment${r.payment_mode ? ` by ${r.payment_mode}` : ""} — for ${label(r).replace(/^Fee — /, "fee, ")}`, credit: 0, debit: hand, order: 1, at: r.created_at });
  }
  out.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || a.order - b.order || String(a.at || "").localeCompare(String(b.at || "")));
  let bal = 0;
  return out.map(({ order, at, ...e }) => ({ ...e, balance: (bal += e.credit - e.debit) }));
}
app.get("/api/team-pay/ledger/:teamId", requireAuth, requireSection("accounts"), requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT name FROM team WHERE id = $1", [req.params.teamId])).rows[0];
  if (!m) return res.status(404).json({ error: "Artist not found" });
  res.json({ name: m.name, today: todayIST(), entries: await artistLedger(req.params.teamId) });
});
// An artist's money with us: what's owed now, coming up and received (part payments counted), each item,
// and every payment we've made with what it covered. Places only — never a client's name.
async function artistMoney(teamId) {
  await applyAdvances(teamId);
  const advance = await advanceOf(teamId);
  const today = todayIST(), month = today.slice(0, 7);
  const rows = (await pool.query(`SELECT e.id, e.category, e.head, e.amount, e.paid, e.paid_amount, e.payment_date, e.payment_mode, e.payout_id, e.notes, e.member_received,
      l.id AS lead_id, l.date, l.venue, l.city, l.stage, l.event_type
    FROM expenses e LEFT JOIN leads l ON l.id = e.lead_id
    WHERE e.team_id = $1 AND e.approved = 1 AND e.category IN ('artist_fee', 'reimbursement', 'salary') AND (l.id IS NULL OR l.stage <> 'Cancelled' OR e.paid = 1)
      AND e.withheld_by IS NULL
    ORDER BY l.date ASC NULLS LAST, e.created_at ASC`, [teamId])).rows;
  const items = rows.map((r) => {
    const amount = Number(r.amount), paidAmount = r.paid ? amount : Math.min(amount, Number(r.paid_amount || 0));
    const kind = r.category === "salary" ? "salary" : r.category === "reimbursement" ? (/^Amount owed/.test(r.head || "") ? "due" : /^Bonus/.test(r.head || "") ? "bonus" : "reimbursement") : "fee";
    const due = kind === "salary" ? salaryDue(r, today, teamId) : kind !== "fee" || !r.date || r.date < today || r.stage === "Completed";
    return { id: r.id, kind, amount, paidAmount, left: amount - paidAmount, paid: !!r.paid, due, date: r.date, leadId: r.lead_id,
      place: r.lead_id ? placeOf(r) : "", shows: kind === "fee" ? showsFor(r.event_type) : 1, what: kind === "fee" ? "" : kind === "salary" ? salaryMonthLabel(r.notes, payDayOf(teamId)) : (r.notes || ""), paymentDate: r.payment_date, mode: r.payment_mode, memberReceived: !!r.member_received };
  });
  const payouts = (await pool.query(`SELECT p.id, p.amount, p.paid_on, p.mode, p.reference,
      COALESCE((SELECT json_agg(json_build_object('expenseId', i.expense_id, 'amount', i.amount)) FROM team_payout_items i WHERE i.payout_id = p.id), '[]') AS covers
    FROM team_payouts p WHERE p.team_id = $1 ORDER BY p.paid_on DESC, p.created_at DESC`, [teamId])).rows.map((p) => ({ id: p.id, amount: Number(p.amount), paidOn: p.paid_on, mode: p.mode, reference: p.reference, covers: (p.covers || []).map((c) => ({ expenseId: c.expenseId, amount: Number(c.amount) })) }));
  const covered = new Set(payouts.flatMap((p) => p.covers.map((c) => c.expenseId)));
  const byHand = items.filter((i) => i.paid && !covered.has(i.id)).map((i) => ({ id: "hand-" + i.id, amount: i.amount, paidOn: i.paymentDate, mode: i.mode, reference: null, covers: [{ expenseId: i.id, amount: i.amount }], byHand: true }));
  const history = [...payouts, ...byHand].sort((a, b) => String(b.paidOn || "").localeCompare(String(a.paidOn || "")));
  return {
    items, history, advance, ledger: await artistLedger(teamId), today,
    owedNow: items.filter((i) => i.due).reduce((s, i) => s + i.left, 0) - advance,
    upcoming: items.filter((i) => !i.due).reduce((s, i) => s + i.left, 0),
    received: items.reduce((s, i) => s + i.paidAmount, 0) + advance,
    receivedThisMonth: history.filter((h) => String(h.paidOn || "").startsWith(month)).reduce((s, h) => s + h.amount, 0),
  };
}
// A reimbursement claim from the artist app (logged in): same as the my-events link's.
app.post("/api/my/claims", requireAuth, upload.single("file"), async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member." });
  const m = (await pool.query("SELECT id, name FROM team WHERE id = $1", [req.user.team_id])).rows[0];
  const a = (await pool.query(`SELECT ea.status, l.id AS lead_id, l.name AS client_name, l.city, l.date FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
    WHERE ea.team_id = $1 AND ea.lead_id = $2`, [req.user.team_id, String(req.body.leadId || "")])).rows[0];
  if (!m || !a) return res.status(404).json({ error: "That event isn't on your list." });
  if (a.status === "declined") return res.status(400).json({ error: "You declined this event." });
  if (await claimBlockedByPenalty(m.id, a.lead_id)) return res.status(400).json({ error: "Travel reimbursement for this trip is withheld because of a late or missed check-in. Talk to Team TOL if you think this is wrong." });
  const amount = Math.round(Number(String(req.body.amount || "").replace(/[,₹\s]/g, "")));
  if (!(amount > 0 && amount <= 500000)) return res.status(400).json({ error: "Enter the amount you spent." });
  const what = String(req.body.what || "").trim().slice(0, 200);
  if (!what) return res.status(400).json({ error: "Say what it was for — e.g. cab to the venue." });
  if (req.file && !RECEIPT_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please attach a photo (JPG/PNG) or a PDF of the slip." });
  const id = uuid(), now = new Date().toISOString();
  await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
    VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 0, $8)`, [id, a.lead_id, m.id, `Reimbursement — ${m.name}`, amount, what, now, m.name]);
  if (req.file) {
    await pool.query("INSERT INTO reimbursement_receipts (id, expense_id, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [uuid(), id, (req.file.originalname || "slip").slice(0, 200), req.file.mimetype, req.file.buffer, now]);
  }
  res.status(201).json({ ok: true });
  const where = [a.city ? String(a.city).trim() : "", a.date].filter(Boolean).join(", ");
  pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `🧾 Reimbursement claim: ${escHtml(m.name)} — ₹${amount.toLocaleString("en-IN")} for ${escHtml(what)} (${escHtml(a.client_name)}, ${escHtml(where)})${req.file ? " · slip attached" : " · no slip"}. Approve or deny it in Team Manager → Claims.`, now]).catch(() => {});
  logActivity({ user: null }, `Reimbursement claimed by ${m.name}: ₹${amount.toLocaleString("en-IN")} — ${what}`, a.lead_id);
  sendPushToAll("🧾 Reimbursement to check", `${m.name} — ₹${amount.toLocaleString("en-IN")} for ${what}`, "/login", { adminOnly: true }).catch(() => {});
});

// Check in for a journey: a photo at the station/airport (from the app, or from the my-events link).
app.post("/api/my/checkins/:legId", requireAuth, upload.single("photo"), async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member." });
  const r = await saveCheckin(req.user.team_id, String(req.params.legId), req.file);
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r);
});
app.post("/api/public/me/:token/checkins/:legId", upload.single("photo"), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." });
  const r = await saveCheckin(p.member.id, String(req.params.legId), req.file);
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r);
});
// Rate the team after an event (app login or the my-events link).
app.post("/api/my/ratings", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member." });
  const r = await saveRatings(req.user.team_id, req.body || {});
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r);
});
// Chat from the personal link page (no login): the same two chats the app has — with Team TOL, and each event's group chat.
async function tokenMember(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) { res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." }); return null; }
  return p.member;
}
app.get("/api/public/me/:token/messages", async (req, res) => {
  const m = await tokenMember(req, res); if (!m) return;
  const rows = (await pool.query("SELECT id, from_admin, author_name, body, created_at FROM team_messages WHERE team_id = $1 ORDER BY created_at ASC", [m.id])).rows;
  res.json(rows.slice(-200));
});
app.post("/api/public/me/:token/messages", async (req, res) => {
  const m = await tokenMember(req, res); if (!m) return;
  const body = String((req.body || {}).body || "").trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: "Message can't be empty" });
  const now = new Date().toISOString(), id = uuid();
  await pool.query("INSERT INTO team_messages (id, team_id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,NULL,false,$3,$4,$5)", [id, m.id, m.name, body, now]);
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `💬 ${escHtml(m.name)}: "${escHtml(body)}" · Reply in Team Manager → Chat.`, now]);
  res.status(201).json({ id, from_admin: false, author_name: m.name, body, created_at: now });
});
async function tokenOnEvent(m, leadId) {
  return !!(await pool.query("SELECT 1 FROM event_assignments WHERE lead_id = $1 AND team_id = $2", [leadId, m.id])).rows[0];
}
app.get("/api/public/me/:token/events/:leadId/messages", async (req, res) => {
  const m = await tokenMember(req, res); if (!m) return;
  if (!(await tokenOnEvent(m, req.params.leadId))) return res.status(403).json({ error: "Not part of this event" });
  res.json((await pool.query("SELECT id, author_name, body, created_at, from_admin FROM event_messages WHERE lead_id = $1 ORDER BY created_at ASC", [req.params.leadId])).rows);
});
app.post("/api/public/me/:token/events/:leadId/messages", async (req, res) => {
  const m = await tokenMember(req, res); if (!m) return;
  if (!(await tokenOnEvent(m, req.params.leadId))) return res.status(403).json({ error: "Not part of this event" });
  const body = String((req.body || {}).body || "").trim().slice(0, 4000);
  if (!body) return res.status(400).json({ error: "Message can't be empty" });
  const id = uuid(), now = new Date().toISOString();
  await pool.query("INSERT INTO event_messages (id, lead_id, author_name, body, created_at, from_admin) VALUES ($1,$2,$3,$4,$5,false)", [id, req.params.leadId, m.name, body, now]);
  const lead = (await pool.query("SELECT name FROM leads WHERE id = $1", [req.params.leadId])).rows[0];
  const snippet = body.length > 60 ? `${body.slice(0, 60)}…` : body;
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, created_at) VALUES ($1,$2,NULL,$3)",
    [uuid(), `${escHtml(m.name)} messaged in ${escHtml(lead?.name || "an event")}: "${escHtml(snippet)}" · Reply in Team Manager → Chat.`, now]);
  res.status(201).json({ id, author_name: m.name, body, created_at: now, from_admin: false });
});

// ---------- Chats for every team login (and the link page): Team TOL, people, and event group chats ----------
// "team" = the person's chat with Team TOL (team_messages); "pm:<userId>" = a direct chat with a teammate who has a
// CRM login (peer_messages); "ev:<leadId>" = an event's group chat. Admins use Team Manager → Chat instead.
// who = { user (users row or null), teamId, name }
async function chatWho(user) {
  let name = user.username;
  if (user.team_id) { const t = (await pool.query("SELECT name FROM team WHERE id = $1", [user.team_id])).rows[0]; if (t) name = t.name; }
  return { user, teamId: user.team_id || null, name };
}
const chatReader = (who) => (who.user ? "u:" + who.user.id : "t:" + who.teamId);
async function myChatThreads(who) {
  const reader = chatReader(who), me = who.user ? who.user.id : null;
  const reads = Object.fromEntries((await pool.query("SELECT thread, read_at FROM chat_reads_user WHERE reader = $1", [reader])).rows.map((r) => [r.thread, r.read_at]));
  const fresh = new Date(Date.now() - 3 * 864e5).toISOString(); // before this, nothing counts as unread
  const readAt = (t) => reads[t] || fresh;
  const threads = [];
  // Team TOL
  const tm = (await pool.query(`SELECT from_admin, author_name, body, created_at FROM team_messages
    WHERE ($1::text IS NOT NULL AND team_id = $1) OR ($2::text IS NOT NULL AND user_id = $2) ORDER BY created_at ASC`, [who.teamId, me])).rows;
  const tl = tm[tm.length - 1];
  threads.push({ id: "team", type: "team", title: "Team TOL", sub: "Prakriti & Ashwin",
    last: tl ? { body: tl.body, at: tl.created_at, mine: !tl.from_admin, by: tl.author_name } : null,
    unread: tm.filter((m) => m.from_admin && m.created_at > readAt("team")).length });
  // People: anyone else with a CRM login (admins are reached through Team TOL)
  let people = [];
  if (me) {
    const us = (await pool.query(`SELECT u.id, u.username, u.access_level, t.name, t.role, t.instruments, t.kind FROM users u LEFT JOIN team t ON t.id = u.team_id
      WHERE u.access_level <> 'admin' AND u.id <> $1`, [me])).rows;
    people = us.map((u) => ({ id: u.id, name: u.name || u.username, sub: u.instruments || u.role || (u.kind === "social" ? "Social media" : u.access_level === "staff" ? "Team" : "Artist") }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const pm = (await pool.query("SELECT from_user, to_user, body, created_at FROM peer_messages WHERE from_user = $1 OR to_user = $1 ORDER BY created_at ASC", [me])).rows;
    const byOther = {};
    for (const m of pm) { const o = m.from_user === me ? m.to_user : m.from_user; (byOther[o] ||= []).push(m); }
    for (const [o, list] of Object.entries(byOther)) {
      const p = people.find((x) => x.id === o); if (!p) continue;
      const l = list[list.length - 1];
      threads.push({ id: "pm:" + o, type: "pm", key: o, title: p.name, sub: p.sub, last: { body: l.body, at: l.created_at, mine: l.from_user === me, by: l.from_user === me ? who.name : p.name },
        unread: list.filter((m) => m.to_user === me && m.created_at > readAt("pm:" + o)).length });
    }
  }
  // Events: the ones they're on (accepted), plus — for staff who run events — every confirmed one. Upcoming and the last 45 days.
  const since = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
  const u = who.user;
  const broad = u && u.access_level === "staff" && !isScopedManager(u) && (userHasSection(u, "leads") || userHasSection(u, "assign_team"));
  const showClient = u && u.access_level === "staff" && (userHasSection(u, "leads") || userHasSection(u, "assign_team")); // managers, never artists
  const evRows = (await pool.query(`SELECT DISTINCT l.id, l.name, l.venue, l.city, l.date, l.event_type FROM leads l
    LEFT JOIN event_assignments ea ON ea.lead_id = l.id AND ea.team_id = $1 AND ea.status = 'accepted'
    WHERE COALESCE(l.date, '') >= $2 AND (ea.id IS NOT NULL OR ($3 AND l.stage IN ('Confirmed','Completed')))`, [who.teamId, since, !!broad])).rows;
  if (evRows.length) {
    const em = (await pool.query("SELECT lead_id, from_admin, author_name, body, created_at FROM event_messages WHERE lead_id = ANY($1) ORDER BY created_at ASC", [evRows.map((r) => r.id)])).rows;
    for (const l of evRows) {
      const list = em.filter((m) => m.lead_id === l.id), last = list[list.length - 1];
      const mine = (m) => !m.from_admin && m.author_name === who.name;
      threads.push({ id: "ev:" + l.id, type: "event", key: l.id, title: showClient ? (l.name || placeOf(l)) : placeOf(l), place: placeOf(l), date: l.date, eventType: l.event_type,
        last: last ? { body: last.body, at: last.created_at, mine: mine(last), by: last.author_name } : null,
        unread: list.filter((m) => !mine(m) && m.created_at > readAt("ev:" + l.id)).length });
    }
  }
  return { me: who.name, threads, people };
}
async function markChatRead(who, thread) {
  if (!/^(team|pm:[\w-]+|ev:[\w-]+)$/.test(String(thread || ""))) return false;
  await pool.query(`INSERT INTO chat_reads_user (reader, thread, read_at) VALUES ($1,$2,$3)
    ON CONFLICT (reader, thread) DO UPDATE SET read_at = EXCLUDED.read_at`, [chatReader(who), thread, new Date().toISOString()]);
  return true;
}
async function peerThread(meId, otherId) {
  return (await pool.query(`SELECT id, from_user, body, created_at FROM peer_messages
    WHERE (from_user = $1 AND to_user = $2) OR (from_user = $2 AND to_user = $1) ORDER BY created_at ASC`, [meId, otherId])).rows;
}
async function peerSend(who, otherId, body) {
  const other = (await pool.query("SELECT id, team_id, access_level FROM users WHERE id = $1", [otherId])).rows[0];
  if (!other || other.access_level === "admin" || other.id === who.user.id) return { status: 404, error: "Can't message this person" };
  const text = String(body || "").trim().slice(0, 4000);
  if (!text) return { status: 400, error: "Message can't be empty" };
  const id = uuid(), now = new Date().toISOString();
  await pool.query("INSERT INTO peer_messages (id, from_user, to_user, body, created_at) VALUES ($1,$2,$3,$4,$5)", [id, who.user.id, other.id, text, now]);
  await markChatRead(who, "pm:" + other.id);
  if (other.team_id) addTeamNotification(other.team_id, `💬 ${who.name}: "${text.length > 120 ? text.slice(0, 120) + "…" : text}" · Reply in Chats.`, now).catch(() => {});
  return { row: { id, mine: true, author_name: who.name, body: text, created_at: now } };
}
const peerRows = (rows, meId, meName, otherName) => rows.map((m) => ({ id: m.id, mine: m.from_user === meId, author_name: m.from_user === meId ? meName : otherName, body: m.body, created_at: m.created_at }));
async function peerName(id) {
  const r = (await pool.query("SELECT u.username, t.name FROM users u LEFT JOIN team t ON t.id = u.team_id WHERE u.id = $1", [id])).rows[0];
  return r ? r.name || r.username : "";
}
app.get("/api/my/chat", requireAuth, async (req, res) => {
  if (req.user.access_level === "admin") return res.json({ me: "", threads: [], people: [] });
  res.json(await myChatThreads(await chatWho(req.user)));
});
app.post("/api/my/chat/read", requireAuth, async (req, res) => {
  const ok = await markChatRead(await chatWho(req.user), (req.body || {}).thread);
  res.status(ok ? 200 : 400).json({ ok });
});
app.get("/api/my/dm/:userId", requireAuth, async (req, res) => {
  const who = await chatWho(req.user);
  res.json(peerRows(await peerThread(req.user.id, req.params.userId), req.user.id, who.name, await peerName(req.params.userId)));
});
app.post("/api/my/dm/:userId", requireAuth, async (req, res) => {
  const r = await peerSend(await chatWho(req.user), req.params.userId, (req.body || {}).body);
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r.row);
});
// The same from the personal link page: they chat as their own login when they have one.
async function tokenWho(req, res) {
  const m = await tokenMember(req, res); if (!m) return null;
  const user = (await pool.query("SELECT * FROM users WHERE team_id = $1 AND access_level <> 'admin' ORDER BY created_at ASC LIMIT 1", [m.id])).rows[0] || null;
  return { user, teamId: m.id, name: m.name };
}
app.get("/api/public/me/:token/chat", async (req, res) => {
  const who = await tokenWho(req, res); if (!who) return;
  res.json(await myChatThreads(who));
});
app.post("/api/public/me/:token/chat/read", async (req, res) => {
  const who = await tokenWho(req, res); if (!who) return;
  const ok = await markChatRead(who, (req.body || {}).thread);
  res.status(ok ? 200 : 400).json({ ok });
});
app.get("/api/public/me/:token/dm/:userId", async (req, res) => {
  const who = await tokenWho(req, res); if (!who) return;
  if (!who.user) return res.json([]);
  res.json(peerRows(await peerThread(who.user.id, req.params.userId), who.user.id, who.name, await peerName(req.params.userId)));
});
app.post("/api/public/me/:token/dm/:userId", async (req, res) => {
  const who = await tokenWho(req, res); if (!who) return;
  if (!who.user) return res.status(400).json({ error: "Direct chats need a TOL login — ask Team TOL." });
  const r = await peerSend(who, req.params.userId, (req.body || {}).body);
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r.row);
});

app.post("/api/public/me/:token/ratings", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." });
  const r = await saveRatings(p.member.id, req.body || {});
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(201).json(r);
});
// Admin: every artist's averages, their recent events and anonymous notes, and who still has to rate.
app.get("/api/ratings", requireAuth, requireAdmin, async (req, res) => {
  const founders = await founderTeamIds();
  const rows = (await pool.query(`SELECT r.rater_team_id, r.ratee_team_id, r.lead_id, r.performance, r.punctuality, r.attitude, r.note, l.date, l.venue, l.city, t.name, t.role
    FROM artist_ratings r JOIN leads l ON l.id = r.lead_id JOIN team t ON t.id = r.ratee_team_id ORDER BY l.date DESC`)).rows;
  const f = (x) => Math.round(x * 10) / 10;
  const avg = (list, k) => list.reduce((s, r) => s + Number(r[k]), 0) / list.length;
  const by = new Map();
  for (const r of rows) { if (!by.has(r.ratee_team_id)) by.set(r.ratee_team_id, []); by.get(r.ratee_team_id).push(r); }
  const artists = [...by.entries()].map(([teamId, list]) => {
    const events = new Map();
    for (const r of list) { if (!events.has(r.lead_id)) events.set(r.lead_id, []); events.get(r.lead_id).push(r); }
    const sc = (l) => ({ performance: f(avg(l, "performance")), punctuality: f(avg(l, "punctuality")), attitude: f(avg(l, "attitude")), overall: f((avg(l, "performance") + avg(l, "punctuality") + avg(l, "attitude")) / 3) });
    return { teamId, name: list[0].name, role: list[0].role || "", count: list.length, ...sc(list),
      events: [...events.values()].map((l) => ({ date: l[0].date, place: placeOf(l[0]), n: l.length, ...sc(l) })),
      // notes never carry the rater
      notes: list.filter((r) => r.note).map((r) => ({ date: r.date, place: placeOf(r), note: r.note, fromTeamTol: founders.has(r.rater_team_id) })),
      byTeamTol: list.filter((r) => founders.has(r.rater_team_id)).length };
  }).sort((a, b) => b.overall - a.overall || b.count - a.count);
  const pending = [];
  const today = todayIST(), launch = await ratingsLaunch();
  const raters = (await pool.query(`SELECT DISTINCT t.id, t.name FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id JOIN team t ON t.id = ea.team_id
    WHERE ea.status = 'accepted' AND l.stage IN ('Confirmed', 'Completed') AND l.date >= $1 AND l.date < $2`, [launch, today])).rows;
  for (const t of raters) for (const d of await ratingsDueFor(t.id, founders)) pending.push({ teamId: t.id, name: t.name, place: d.place, date: d.date, lastDate: d.lastDate });
  pending.sort((a, b) => String(a.lastDate).localeCompare(String(b.lastDate)));
  const me = req.user.team_id || null;
  res.json({ artists, pending, launch, minToShow: RATING_MIN_TO_SHOW, canRate: !!me, adminDue: me ? await adminRatingsDue(me, founders) : [] });
});
// Team TOL (an admin) rates the line-up of any event played since ratings started (at most the last 120 days). Optional — rate who you like, skip the rest.
async function adminRatingsDue(raterTeamId, founders) {
  founders = founders || await founderTeamIds();
  const today = todayIST(), launch = await ratingsLaunch(), back = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const since = launch > back ? launch : back; // nothing before ratings started
  const evs = (await pool.query(`SELECT id, date, combo_group_id FROM leads WHERE stage IN ('Confirmed', 'Completed') AND date >= $1 AND date < $2 ORDER BY date DESC`, [since, today])).rows;
  const seen = new Set(), out = [];
  for (const e of evs) {
    const g = e.combo_group_id || e.id; if (seen.has(g)) continue; seen.add(g);
    const dates = e.combo_group_id
      ? (await pool.query("SELECT id, date, name, venue, city FROM leads WHERE combo_group_id = $1 AND stage IN ('Confirmed', 'Completed') ORDER BY date ASC, id ASC", [e.combo_group_id])).rows
      : (await pool.query("SELECT id, date, name, venue, city FROM leads WHERE id = $1", [e.id])).rows;
    if (!dates.length || dates[dates.length - 1].date >= today) continue;
    const key = dates[0].id;
    if ((await pool.query("SELECT 1 FROM artist_ratings WHERE lead_id = $1 AND rater_team_id = $2 LIMIT 1", [key, raterTeamId])).rows.length) continue;
    const people = (await pool.query(`SELECT DISTINCT t.id, t.name, t.role FROM event_assignments ea JOIN team t ON t.id = ea.team_id
      WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined' AND ea.team_id <> $2 ORDER BY t.name`, [dates.map((d) => d.id), raterTeamId])).rows
      .filter((p) => !founders.has(p.id)).map((p) => ({ teamId: p.id, name: p.name, role: p.role || "" }));
    if (!people.length) continue;
    out.push({ leadId: key, place: placeOf(dates[0]), client: dates[0].name || "", date: dates[0].date, lastDate: dates[dates.length - 1].date, people });
  }
  return out;
}
app.post("/api/ratings/admin", requireAuth, requireAdmin, async (req, res) => {
  if (!req.user.team_id) return res.status(400).json({ error: "Your login isn't linked to a team member, so it can't rate." });
  const ev = (await adminRatingsDue(req.user.team_id)).find((d) => d.leadId === String((req.body || {}).leadId || ""));
  if (!ev) return res.status(404).json({ error: "Nothing to rate for that event — it may already be done." });
  const list = Array.isArray(req.body.ratings) ? req.body.ratings : [];
  const star = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };
  const rows = [];
  for (const p of ev.people) {
    const r = list.find((x) => x && x.teamId === p.teamId); if (!r) continue;
    const s = [star(r.performance), star(r.punctuality), star(r.attitude)];
    if (s.every((x) => !x)) continue;
    if (!s.every(Boolean)) return res.status(400).json({ error: `Give ${p.name} all three, or leave all three empty to skip.` });
    rows.push([p.teamId, ...s, cleanText(r.note, 500) || null]);
  }
  if (!rows.length) return res.status(400).json({ error: "Rate at least one person." });
  const now = new Date().toISOString();
  for (const [ratee, pf, pu, at, note] of rows)
    await pool.query(`INSERT INTO artist_ratings (id, lead_id, rater_team_id, ratee_team_id, performance, punctuality, attitude, note, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (lead_id, rater_team_id, ratee_team_id) DO NOTHING`, [uuid(), ev.leadId, req.user.team_id, ratee, pf, pu, at, note, now]);
  res.status(201).json({ ok: true, rated: rows.length });
});
// For the event's Travel plan: every journey that needs a check-in, each traveller's photo and any penalty.
app.get("/api/leads/:id/checkins", requireAuth, requireCapability("assign_team"), async (req, res) => {
  if (!(await leadInManagerScope(req.user, req.params.id))) return scopeDeny(res);
  const launch = await checkinLaunchMs(), founders = await founderTeamIds();
  const legs = (await pool.query("SELECT tl.* FROM travel_legs tl WHERE " + COMBO_LEG_WHERE("tl.") + " AND tl.mode IN ('flight','train','bus')", [req.params.id])).rows;
  const ids = legs.map((l) => l.id);
  if (!ids.length) return res.json([]);
  const [members, cis, pens] = await Promise.all([
    pool.query("SELECT m.leg_id, m.booked, t.id AS team_id, t.name FROM travel_leg_members m JOIN team t ON t.id = m.team_id WHERE m.leg_id = ANY($1) ORDER BY t.name", [ids]).then((r) => r.rows),
    pool.query("SELECT id, leg_id, team_id, taken_at, late FROM travel_checkins WHERE leg_id = ANY($1)", [ids]).then((r) => r.rows),
    pool.query("SELECT * FROM travel_penalties WHERE leg_id = ANY($1)", [ids]).then(async (r) => { const on = await penaltiesSince(); return r.rows.filter((x) => on || x.status === "applied"); }),
  ]);
  const isAdmin = req.user.access_level === "admin";
  const out = [];
  for (const l of legs.sort((a, b) => (legDepartMs(a) || 0) - (legDepartMs(b) || 0))) {
    const people = members.filter((m) => m.leg_id === l.id && !founders.has(m.team_id)).map((m) => {
      const ci = cis.find((c) => c.leg_id === l.id && c.team_id === m.team_id) || null;
      const info = checkinInfo(l.status === "not_booked" && m.booked ? { ...l, status: "booked" } : l, ci, launch);
      if (!info) return null;
      const pen = pens.find((x) => x.leg_id === l.id && x.team_id === m.team_id);
      return { teamId: m.team_id, name: m.name, ...info, photoId: ci ? ci.id : null,
        penalty: pen ? { id: pen.id, kind: pen.kind, status: pen.status, minutesLate: pen.minutes_late, decidedBy: pen.decided_by, decidedAt: pen.decided_at, canDecide: isAdmin } : null };
    }).filter(Boolean);
    if (people.length) out.push({ legId: l.id, what: legWhat(l), date: String(l.departure_at || "").slice(0, 10), time: l.departure_time, people });
  }
  res.json(out);
});
app.get("/api/checkins/:id/photo", requireAuth, requireCapability("assign_team"), async (req, res) => {
  const c = (await pool.query("SELECT c.mime_type, c.photo, tl.lead_id FROM travel_checkins c JOIN travel_legs tl ON tl.id = c.leg_id WHERE c.id = $1", [req.params.id])).rows[0];
  if (!c) return res.status(404).send("Not found");
  if (!(await leadInManagerScope(req.user, c.lead_id))) return scopeDeny(res);
  res.setHeader("Content-Type", c.mime_type || "image/jpeg");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.send(c.photo);
});
// Apply a penalty (the artist's travel reimbursements for that trip are withheld and new claims blocked) or waive it.
app.get("/api/penalty-setting", requireAuth, requireAdmin, async (req, res) => {
  const c = (await pool.query("SELECT COUNT(*) FILTER (WHERE status = 'applied')::int AS applied, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending FROM travel_penalties")).rows[0];
  const since = await penaltiesSince();
  res.json({ on: !!since, since: since ? new Date(since).toISOString() : null, ...c });
});
app.put("/api/penalty-setting", requireAuth, requireAdmin, async (req, res) => {
  const on = req.body.on === true, was = !!(await penaltiesSince());
  if (on !== was) {
    await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('checkin_penalties', $1, $2) ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2", [on ? new Date().toISOString() : "off", new Date().toISOString()]);
    logActivity(req, `Check-in penalties switched ${on ? "on" : "off"}`, null);
  }
  res.json({ on });
});
app.patch("/api/travel-penalties/:id", requireAuth, requireAdmin, async (req, res) => {
  const pen = (await pool.query("SELECT p.*, t.name FROM travel_penalties p JOIN team t ON t.id = p.team_id WHERE p.id = $1", [req.params.id])).rows[0];
  if (!pen) return res.status(404).json({ error: "Not found" });
  const action = req.body.action;
  if (!["apply", "waive"].includes(action)) return res.status(400).json({ error: "Choose apply or waive." });
  if (action === "apply" && !(await penaltiesSince())) return res.status(400).json({ error: "Check-in penalties are switched off in Settings." });
  const leg = (await pool.query("SELECT * FROM travel_legs WHERE id = $1", [pen.leg_id])).rows[0];
  const ids = pen.lead_id ? await comboLeadIds(pen.lead_id) : [];
  const who = await actorName(req.user), now = new Date().toISOString();
  if (action === "apply") {
    await pool.query("UPDATE travel_penalties SET status = 'applied', decided_at = $2, decided_by = $3 WHERE id = $1", [pen.id, now, who]);
    const held = (await pool.query(`UPDATE expenses SET withheld_by = $1 WHERE team_id = $2 AND lead_id = ANY($3) AND category = 'reimbursement'
      AND head NOT LIKE 'Amount owed%' AND head NOT LIKE 'Bonus%' AND paid = 0 AND COALESCE(paid_amount, 0) = 0 AND withheld_by IS NULL RETURNING amount`, [pen.id, pen.team_id, ids])).rows;
    const sum = held.reduce((s, r) => s + Number(r.amount), 0);
    await addTeamNotification(pen.team_id, `Your check-in for ${leg ? legWhat(leg) : "your journey"} was ${pen.kind === "late" ? "late" : "missed"}, so travel reimbursement for this trip is withheld${sum ? ` (${"₹" + sum.toLocaleString("en-IN")})` : ""}. Please check in at least 1 hour before departure.`);
    logActivity(req, `Check-in penalty applied for ${pen.name}${sum ? ` — ₹${sum.toLocaleString("en-IN")} reimbursement withheld` : ""}`, pen.lead_id);
    return res.json({ ok: true, withheld: sum });
  }
  await pool.query("UPDATE travel_penalties SET status = 'waived', decided_at = $2, decided_by = $3 WHERE id = $1", [pen.id, now, who]);
  await pool.query("UPDATE expenses SET withheld_by = NULL WHERE withheld_by = $1", [pen.id]);
  if (pen.status === "applied") await addTeamNotification(pen.team_id, `Good news — the check-in penalty for ${leg ? legWhat(leg) : "your journey"} was waived. Your travel reimbursement for this trip is back.`);
  logActivity(req, `Check-in penalty waived for ${pen.name}`, pen.lead_id);
  res.json({ ok: true });
});

app.post("/api/public/me/:token/claims", upload.single("file"), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).json({ error: "This link isn't valid — ask Team TOL for a fresh one." });
  const row = p.rows.find((r) => r.confirm_token && r.confirm_token === String(req.body.confirmToken || ""));
  if (!row) return res.status(404).json({ error: "That event isn't on your list." });
  if (row.status === "declined") return res.status(400).json({ error: "You declined this event." });
  if (await claimBlockedByPenalty(p.member.id, row.lead_id)) return res.status(400).json({ error: "Travel reimbursement for this trip is withheld because of a late or missed check-in. Talk to Team TOL if you think this is wrong." });
  const amount = Math.round(Number(String(req.body.amount || "").replace(/[,₹\s]/g, "")));
  if (!(amount > 0 && amount <= 500000)) return res.status(400).json({ error: "Enter the amount you spent." });
  const what = String(req.body.what || "").trim().slice(0, 200);
  if (!what) return res.status(400).json({ error: "Say what it was for — e.g. cab to the venue." });
  if (req.file && !RECEIPT_MIMES.test(req.file.mimetype || "")) return res.status(400).json({ error: "Please attach a photo (JPG/PNG) or a PDF of the slip." });
  const waiting = (await pool.query("SELECT COUNT(*)::int AS c FROM expenses WHERE category = 'reimbursement' AND team_id = $1 AND approved = 0 AND denied_at IS NULL", [p.member.id])).rows[0].c;
  if (waiting >= 20) return res.status(400).json({ error: "You have a lot of claims waiting — please wait for Team TOL to check them first." });
  const id = uuid(), now = new Date().toISOString();
  await pool.query(`INSERT INTO expenses (id, lead_id, team_id, head, amount, paid, notes, created_at, category, approved, requested_by)
    VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'reimbursement', 0, $8)`, [id, row.lead_id, p.member.id, `Reimbursement — ${p.member.name}`, amount, what, now, p.member.name]);
  if (req.file) {
    await pool.query("INSERT INTO reimbursement_receipts (id, expense_id, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [uuid(), id, (req.file.originalname || "slip").slice(0, 200), req.file.mimetype, req.file.buffer, now]);
  }
  res.status(201).json({ ok: true });
  // Let admin know straight away — in the app's alerts and as a push.
  const where = [row.city ? String(row.city).trim() : "", row.date].filter(Boolean).join(", ");
  pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `🧾 Reimbursement claim: ${escHtml(p.member.name)} — ₹${amount.toLocaleString("en-IN")} for ${escHtml(what)} (${escHtml(row.client_name)}, ${escHtml(where)})${req.file ? " · slip attached" : " · no slip"}. Approve or deny it in Team Manager → Claims.`, now]).catch(() => {});
  logActivity({ user: null }, `Reimbursement claimed by ${p.member.name}: ₹${amount.toLocaleString("en-IN")} — ${what}`, row.lead_id);
  sendPushToAll("🧾 Reimbursement to check", `${p.member.name} — ₹${amount.toLocaleString("en-IN")} for ${what}`, "/login", { adminOnly: true }).catch(() => {});
});

app.get("/api/public/me/:token/ticket/:docId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = await loadArtistPortal(req.params.token);
  if (!p) return res.status(404).send("Link no longer available");
  const d = (await pool.query(`SELECT original_name, mime_type, file_data FROM documents WHERE id = $1 AND travel_leg_id IN (SELECT leg_id FROM travel_leg_members WHERE team_id = $2)`, [req.params.docId, p.member.id])).rows[0];
  if (!d || !d.file_data) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.send(d.file_data);
});
app.get("/me/:token", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(__dirname, "public", "me.html"), { acceptRanges: false });
});

// IDs + travel plan of one travel-share link, as HTML cards (file links go through that link's token).
// Where the team's travel for one booking stands, from the travel schedule. "Booked" is only said when every ticket is
// booked AND everyone who has to travel is on journeys both ways — otherwise it's "so far". Journeys that belong to the
// next event, or that we book ourselves, are shown but aren't the client's to book.
const TICKET_MODES = new Set(["flight", "train", "bus"]);
async function travelStatusFor(leadId) {
  const combo = await comboLeadIds(leadId);
  const all = (await pool.query("SELECT id, lead_id, leg_type, rooms, meals, stay_note, booked_by, mode, status, from_city, to_city, departure_at, arrival_at, departure_time, arrival_time, preferred_service, travel_class, group_id, trip_order, return_ticket FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)", [combo])).rows;
  const mem = all.length ? (await pool.query("SELECT leg_id, team_id, booked FROM travel_leg_members WHERE leg_id = ANY($1)", [all.map((l) => l.id)])).rows : [];
  const leads = (await pool.query("SELECT id, city, stage FROM leads WHERE id = ANY($1) AND stage <> 'Cancelled'", [combo])).rows;
  const crew = (await pool.query("SELECT DISTINCT t.id, t.base_city FROM event_assignments ea JOIN team t ON t.id = ea.team_id WHERE ea.lead_id = ANY($1) AND ea.status <> 'declined'", [leads.map((l) => l.id)])).rows;
  const norm = (c) => String(c || "").trim().toLowerCase(), done = (l) => ["booked", "self_arranged"].includes(l.status);
  const legs = orderLegs(all.filter((l) => l.mode !== "stay")).map((l) => ({ ...l, return_at: l.mode !== "stay" && String(l.arrival_at || "").length >= 10 && !String(l.leg_type || "").startsWith("return") ? String(l.arrival_at).slice(0, 10) : null, departure_time: l.departure_time || String(l.departure_at || "").slice(11, 16) || null, arrival_time: l.arrival_time || String(l.arrival_at || "").slice(11, 16) || null, theirs: combo.includes(l.lead_id) && l.booked_by !== "other" && l.booked_by !== "tol", byTol: combo.includes(l.lead_id) && l.booked_by === "tol", done: done(l), people: mem.filter((m) => m.leg_id === l.id).length, got: mem.filter((m) => m.leg_id === l.id && m.booked).length }));
  const own = legs.filter((l) => TICKET_MODES.has(l.mode) && combo.includes(l.lead_id) && !["other", "artist"].includes(l.booked_by));
  const trips = {};
  legs.forEach((l) => mem.filter((m) => m.leg_id === l.id).forEach((m) => (trips[m.team_id] = (trips[m.team_id] || 0) + (l.arrival_at && String(l.arrival_at).slice(0, 10) > String(l.departure_at || "").slice(0, 10) && !l.group_id ? 2 : 1))));
  const local = (c) => norm(c.base_city) && leads.some((l) => norm(l.city) && (norm(l.city).includes(norm(c.base_city)) || norm(c.base_city).includes(norm(l.city))));
  const waiting = crew.filter((c) => !local(c) && (trips[c.id] || 0) < 2).length;
  const stays = all.filter((l) => l.mode === "stay" && combo.includes(l.lead_id) && leads.some((x) => norm(x.city) && (norm(l.to_city || l.from_city).includes(norm(x.city)) || norm(x.city).includes(norm(l.to_city || l.from_city) || "\u0000"))));
  const b = own.filter((l) => l.done).length;
  const stayList = all.filter((l) => l.mode === "stay" && combo.includes(l.lead_id)).sort((x, y) => String(x.departure_at || "").localeCompare(String(y.departure_at || ""))).map((l) => ({ ...l, people: mem.filter((m) => m.leg_id === l.id).length, done: done(l) }));
  return { stays: stayList, legs, tickets: own.length, booked: b, all: own.length > 0 && b === own.length && waiting === 0, waiting, stayBooked: stays.length > 0 && stays.every(done), stay: stays[0] ? stays[0].preferred_service || "" : "" };
}
const journeys = (n) => `${n} journey${n === 1 ? "" : "s"}`;
// One line for the client, or "" when there's nothing in the schedule yet.
const travelLine = (t) => (!t.tickets ? "" : t.all ? `All tickets are booked (${journeys(t.tickets)}).` : `${t.booked} of ${journeys(t.tickets)} booked so far${t.booked === t.tickets ? "; some of the team's travel is still to be added" : ""}.`);
// Everything the pre-event confirmation needs that the browser doesn't already have. Opening it makes the client's link if there isn't one.
const TECH_KEY = "tech_manager";
app.get("/api/leads/:id/prep", requireAuth, requireAdmin, async (req, res) => {
  const id = await comboMainId(req.params.id);
  const lead = (await pool.query("SELECT id, name, stage FROM leads WHERE id = $1", [id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  if (!canSeeMoney(req.user)) return res.status(403).json({ error: "Accounts access needed" });
  const combo = await comboLeadIds(id);
  const [t, page, rider, saved] = await Promise.all([travelStatusFor(id),
    pool.query("SELECT token FROM client_pages WHERE lead_id = $1 AND revoked = 0 ORDER BY created_at DESC LIMIT 1", [id]),
    pool.query("SELECT token, data FROM tech_riders WHERE lead_id = ANY($1) ORDER BY (lead_id = $2) DESC LIMIT 1", [combo, id]),
    savedTechManager()]);
  let tech = saved || { name: "", phone: "" };
  if (!saved) {
    let c = riderLib.DEFAULT_CONTACTS;
    if (rider.rows[0] && !isEventRider(rider.rows[0].data)) { try { c = riderLib.sanitize(JSON.parse(rider.rows[0].data)).contacts || c; } catch { /* default */ } }
    if (c[0]) tech = { name: "", phone: c[0].contact };
  }
  res.json({ travel: { tickets: t.tickets, booked: t.booked, all: t.all, stayBooked: t.stayBooked, stay: t.stay, line: travelLine(t),
      legs: t.legs.map((l) => ({ mode: l.mode, from: l.from_city, to: l.to_city, date: String(l.departure_at || "").slice(0, 10), depart: l.departure_time, arrive: l.arrival_time, people: l.people, got: l.got, done: l.done, theirs: l.theirs, ticket: TICKET_MODES.has(l.mode) })) },
    token: page.rows[0] ? page.rows[0].token : null, rider: rider.rows[0] ? rider.rows[0].token : null, tech });
});
app.post("/api/leads/:id/prep-sent", requireAuth, requireAdmin, async (req, res) => {
  const id = await comboMainId(req.params.id), lead = (await pool.query("SELECT id, name, stage FROM leads WHERE id = $1", [id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Event not found" });
  const dates = (await pool.query("SELECT date FROM leads WHERE id = ANY($1) AND stage <> 'Cancelled' ORDER BY date", [await comboLeadIds(id)])).rows.map((r) => r.date).join(",");
  const prep = `${new Date().toISOString()}|${dates}`;
  await pool.query("UPDATE leads SET prep_sent = $1 WHERE id = $2", [prep, id]);
  logActivity(req, `Sent the pre-event confirmation to ${lead.name}`, id);
  res.json({ prep_sent: prep });
});
async function savedTechManager() {
  const r = (await pool.query("SELECT template FROM message_templates WHERE key = $1", [TECH_KEY])).rows[0];
  if (r) { try { const t = JSON.parse(r.template); return { name: t.name || "", phone: t.phone || "" }; } catch { /* the default below */ } }
  return null;
}
app.get("/api/tech-manager", requireAuth, requireAdmin, async (req, res) => {
  res.json(await savedTechManager() || { name: "", phone: riderLib.DEFAULT_CONTACTS[0].contact });
});
app.put("/api/tech-manager", requireAuth, requireAdmin, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 60), phone = String(req.body.phone || "").trim().slice(0, 30);
  await pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET template = $2, updated_at = $3", [TECH_KEY, JSON.stringify({ name, phone }), new Date().toISOString()]);
  res.json({ name, phone });
});
app.get("/api/leads/:id/travel-status", requireAuth, requireAdmin, async (req, res) => {
  const t = await travelStatusFor(req.params.id);
  res.json({ tickets: t.tickets, booked: t.booked, all: t.all, stayBooked: t.stayBooked, line: travelLine(t) });
});
// A journey card that opens: a summary line, then Going and Return in full, then the passengers numbered.
const LEG_ICON = { train: "🚆", flight: "✈️", bus: "🚌", car: "🚗", cab: "🚕" };
const legModeName = (l) => (l.mode ? l.mode[0].toUpperCase() + l.mode.slice(1) : "Travel");
const legDay = (d) => (d ? fmtWall(String(d).slice(0, 10)) : "");
const LEG_CSS = `<link rel="stylesheet" href="/trips.css"><style>details.leg{padding:0}details.leg>summary{list-style:none;cursor:pointer;padding:14px 16px;display:flex;gap:10px;align-items:flex-start;justify-content:space-between}
details.leg>summary::-webkit-details-marker{display:none}details.leg .chev{display:inline-block;transition:transform .2s;color:#A6432B;font-weight:700;margin-left:6px}details.leg[open] .chev{transform:rotate(90deg)}
details.leg>summary{display:block;padding:0 0 12px}details.leg{overflow:hidden;border-color:#EAD9BE}details.leg .td-top,details.leg .td-route,details.leg .td-back,details.leg .pl{padding-left:16px;padding-right:16px}details.leg .pl{display:flex;justify-content:space-between;gap:10px;padding-top:10px}details.leg .lb{border-top:1px dashed #EAD9BE}details.leg .tap{font-size:12px;color:#A6432B}details.leg[open] .tap{display:none}details.leg .lb{padding:0 16px 14px}
.lg{border:1px solid #EDE3D2;border-radius:10px;padding:10px 12px;margin-top:10px;background:#FFFCF6}.lg h4{margin:0 0 6px;font-size:14px;letter-spacing:.3px}
.lg table{width:100%;border-collapse:collapse;font-size:14px}.lg td{padding:3px 0;vertical-align:top}.lg td:first-child{color:#7a6a58;width:38%;padding-right:8px}
ol.pax{margin:4px 0 0;padding-left:24px;font-size:15px}ol.pax li{padding:3px 0}ol.pax .bk{color:#1C7A80;font-size:13px}ol.pax .tb{color:#A6432B;font-size:13px}</style>`;
const TICKET_UP_CSS = `<style>form.tkup button{margin-top:8px;padding:10px 16px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:14px;cursor:pointer}.tkq{font-weight:700;font-size:13px;margin:8px 0 2px}.tkr{display:block;font-size:14px;padding:3px 0}.tkr input{margin-right:6px}</style>`;
const TICKET_UP_JS = `<script>document.querySelectorAll("form.tkup").forEach(function(f){f.addEventListener("submit",function(e){e.preventDefault();
var st=f.querySelector(".tks"),btn=f.querySelector("button"),file=f.querySelector("input[type=file]").files[0];
if(!file){st.textContent="Choose the ticket file first.";return;}
var ppl=[].slice.call(f.querySelectorAll("input[name=p]")),picked=ppl.filter(function(x){return x.checked}).map(function(x){return x.value});
if(ppl.length&&!picked.length){st.textContent="Tick at least one passenger.";return;}
var d=f.querySelector("input[name=dir]:checked"),fd=new FormData();fd.append("file",file);fd.append("legId",f.dataset.leg);
if(d)fd.append("dir",d.value);fd.append("people",JSON.stringify(picked));fd.append("label","Ticket");
btn.disabled=true;st.textContent="Uploading…";
fetch(location.pathname.replace(/\\/+$/,"")+"/upload",{method:"POST",body:fd}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Upload failed");})})
.then(function(){st.textContent="✓ Uploaded — thank you! It's now in our travel plan.";setTimeout(function(){location.hash="travel";location.reload();},1500);})
.catch(function(err){st.textContent=err.message;btn.disabled=false;});});});</script>`;
function legTable(rows) {
  rows = rows.filter(([, v]) => v);
  return rows.length ? `<table>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table>` : `<div class="m">Details to be confirmed</div>`;
}
// o: { retDate, book (client books it), booked, note (html shown above the blocks) }
function legDetailBlocks(l, o) {
  const rt = l.return_ticket || {};
  const svcLabel = o.booked ? "Booked on" : o.book ? "Please book" : "Train / flight";
  const going = legTable([
    ["From → to", `${escHtml(l.from_city || "?")} → ${escHtml(l.to_city || "?")}`],
    ["Date", escHtml(legDay(l.departure_at)) || "To be confirmed"],
    ["Departs", escHtml(fmt12(l.departure_time))],
    ["Arrives", escHtml(fmt12(l.arrival_time))],
    [svcLabel, l.preferred_service ? `<b>${escHtml(l.preferred_service)}</b>` : ""],
    ["Class", escHtml(l.travel_class || "")],
    ["Food", l.food_included === "included" ? "Included" : l.food_included === "not_included" ? "Not included" : ""],
  ]);
  const ret = o.retDate ? legTable([
    ["From → to", `${escHtml(l.to_city || "?")} → ${escHtml(l.from_city || "?")}`],
    ["Date", escHtml(legDay(o.retDate))],
    ["Departs", escHtml(fmt12(rt.dep))],
    ["Arrives", escHtml(fmt12(rt.arr))],
    [svcLabel, rt.service ? `<b>${escHtml(rt.service)}</b>` : ""],
    ["Class", escHtml(rt.cls || l.travel_class || "")],
  ]) : "";
  return `${o.note || ""}<div class="lg"><h4>➡️ Going</h4>${going}</div>${ret ? `<div class="lg"><h4>↩️ Return</h4>${ret}</div>` : ""}`;
}
function legSummary(l, retDate, right, count) {
  const rt = l.return_ticket || {};
  const city = (c, t, r) => `<div class="td-city${r ? " r" : ""}"><b>${escHtml(c || "?")}</b><span>${escHtml(fmt12(t))}</span></div>`;
  return `<summary><div class="td-top"><span>${LEG_ICON[l.mode] || "🧳"} ${escHtml(legDay(l.departure_at) || "Date to be confirmed")}</span><span style="white-space:nowrap">${right}</span></div>
    <div class="td-route">${city(l.from_city, l.departure_time)}<div class="td-line"><span>${l.mode === "flight" ? "✈" : "•"}</span></div>${city(l.to_city, l.arrival_time, true)}</div>
    ${retDate ? `<div class="td-back">⇄ Return ${escHtml(legDay(retDate))}${rt.dep ? " · " + escHtml(fmt12(rt.dep)) : ""}</div>` : ""}
    <div class="pl"><span class="m">${escHtml([legModeName(l), count ? `${count} ${count === 1 ? "passenger" : "passengers"}` : ""].filter(Boolean).join(" · "))}</span><span><span class="tap">Full details</span><span class="chev">›</span></span></div></summary>`;
}
// The schedule as the client sees it: routes, dates, times and whether each is booked. No names, IDs, PNRs or tickets —
// those go only through the travel details we choose to send.
const planHtml = (t) => (t.legs.length ? LEG_CSS : "") + t.legs.map((l) => {
  const right = `<b style="color:${l.done ? "#1C7A80" : "#A6432B"}">${l.done ? "✓ Booked" : l.got ? `${l.got} of ${l.people} booked` : l.theirs && TICKET_MODES.has(l.mode) ? "To be booked" : "Not booked yet"}</b>`;
  const note = !l.theirs ? `<div class="m" style="margin-top:4px;color:#1C7A80"><b>${l.byTol ? "Booked by Team Together, Out Loud" : "Arranged separately — no need to book"}</b></div>` : "";
  return `<details class="c leg">${legSummary(l, l.return_at, right, l.people)}<div class="lb">${legDetailBlocks(l, { retDate: l.return_at, book: l.theirs && !l.done, booked: l.done, note })}
    <div class="lg"><h4>👥 Passengers</h4><div class="m">${l.people ? `${l.people} ${l.people === 1 ? "person" : "people"}` : "Travellers to be confirmed"}</div></div></div></details>`;
}).join("");
// The stay plan as the client sees it: where, when, rooms, meals at the hotel. Names only on the travel-details link.
const MEAL_NAMES = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner" };
const mealsText = (m) => { const l = String(m || "").split(",").filter((x) => MEAL_NAMES[x]).map((x) => MEAL_NAMES[x]); return l.length ? l.join(", ") : ""; };
const nightsOf = (a, b) => { const x = Date.parse(String(a || "").slice(0, 10)), y = Date.parse(String(b || "").slice(0, 10)); return x && y && y > x ? Math.round((y - x) / 864e5) : 0; };
function stayPlanHtml(stays, namesOf, ownRoomOf) {
  return stays.map((l) => {
    const n = nightsOf(l.departure_at, l.arrival_at), names = namesOf ? namesOf(l) : null, people = names ? names.length : l.people;
    const own = ownRoomOf ? ownRoomOf(l) : []; // people who get a room of their own
    const rooms = l.rooms || (people ? own.length + Math.ceil((people - own.length) / 2) : 0), done = ["booked", "self_arranged"].includes(l.status);
    return `<div class="c"><div style="display:flex;justify-content:space-between;gap:10px"><b>🏨 ${escHtml(l.to_city || l.from_city || "Stay")}${l.preferred_service ? ` — ${escHtml(l.preferred_service)}` : ""}</b><span style="white-space:nowrap;color:${done ? "#1C7A80" : "#A6432B"}"><b>${done ? "✓ Booked" : "To be booked"}</b></span></div>
      ${l.departure_at ? `<div class="m">Check-in: ${escHtml(fmtWall(String(l.departure_at).slice(0, 10)))}${l.arrival_at ? ` · Check-out: ${escHtml(fmtWall(String(l.arrival_at).slice(0, 10)))}` : ""}${n ? ` (${n} night${n > 1 ? "s" : ""})` : ""}</div>` : `<div class="m">Dates to be confirmed</div>`}
      ${rooms ? `<div class="m">Rooms: <b>${rooms}</b>${l.rooms || own.length ? "" : " (double sharing)"}${people ? ` for ${people} ${people === 1 ? "person" : "people"}` : ""}${own.length ? ` · own room: ${escHtml(own.join(", "))}` : ""}</div>` : ""}
      ${mealsText(l.meals) ? `<div class="m">Meals at the hotel: <b>${escHtml(mealsText(l.meals))}</b></div>` : ""}
      ${l.stay_note ? `<div class="m">Note: ${escHtml(l.stay_note)}</div>` : ""}
      ${names && names.length ? `<div style="margin-top:6px">Staying: ${names.map(escHtml).join(", ")}</div>` : ""}</div>`;
  }).join("");
}
// Product rule: Prakriti Modi's name always comes before Ashwin's (both lead every list; everyone else keeps their order).
const nameRank = (n) => (/^Prakriti/i.test(String(n || "")) ? 0 : /^Ashwin/i.test(String(n || "")) ? 1 : 2);
const prakritiFirst = (rows, nameOf = (r) => r.name) => rows.map((r, i) => [r, i]).sort((a, b) => nameRank(nameOf(a[0])) - nameRank(nameOf(b[0])) || a[1] - b[1]).map((x) => x[0]);
// Team ID copies are shown to the client only while the client still has tickets to book for that person.
// Once every client-booked journey of theirs is booked (or they have none), their ID leaves the page and its link stops working.
async function idsStillNeeded(s) {
  const combo = await comboLeadIds(s.lead_id);
  const legs = (await pool.query(`SELECT id, lead_id, booked_by, status, mode FROM travel_legs WHERE (lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)) AND mode <> 'stay'`, [combo])).rows
    .filter((l) => combo.includes(l.lead_id) && !["other", "tol", "artist"].includes(l.booked_by) && !["booked", "self_arranged"].includes(l.status));
  if (!legs.length) return new Set();
  const open = (await pool.query("SELECT team_id FROM travel_leg_members WHERE leg_id = ANY($1) AND booked = 0", [legs.map((l) => l.id)])).rows.map((r) => r.team_id);
  const need = new Set(open);
  // Guests (old-style extra musicians) aren't on legs: their ID stays while any of the client's tickets is still to book.
  for (const x of JSON.parse(s.team_ids || "[]")) if (String(x).startsWith("g:")) need.add(String(x));
  return need;
}
async function tripPartsHtml(s) {
  const tok = encodeURIComponent(s.token);
  const allIds = JSON.parse(s.team_ids || "[]");
  const teamIds = allIds.filter((x) => !String(x).startsWith("g:"));
  const combo = await comboLeadIds(s.lead_id); // a combo is one trip
  const trav = await loadTravellers(combo, allIds);
  const ticketDocs = s.include_tickets ? (await pool.query("SELECT id, original_name, mime_type, travel_leg_id FROM documents WHERE travel_leg_id IN (SELECT id FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1)) ORDER BY uploaded_at ASC", [combo])).rows : [];
  const [legs, members] = await Promise.all([
    pool.query("SELECT id, lead_id, booked_by, mode, status, from_city, to_city, departure_at, arrival_at, preferred_service, travel_class, food_included, departure_time, arrival_time, group_id, trip_order, return_ticket FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1) ORDER BY departure_at ASC NULLS LAST, created_at ASC", [combo]),
    pool.query("SELECT travel_leg_members.leg_id, travel_leg_members.booked, team.id AS team_id, team.name, team.own_room, team.reg_details FROM travel_leg_members JOIN team ON team.id = travel_leg_members.team_id WHERE leg_id IN (SELECT id FROM travel_legs WHERE lead_id = ANY($1) OR to_lead_id = ANY($1) OR from_lead_id = ANY($1))", [combo]),
  ]);
  const tripDate = (await pool.query("SELECT MIN(date) AS d FROM leads WHERE id = ANY($1)", [combo])).rows[0]?.d || null;
  members.rows.forEach((m) => { m.sexAge = sexAgeText(sexAge(m.reg_details, tripDate)); delete m.reg_details; });
  legs.rows = orderLegs(legs.rows.filter((l) => l.mode !== "stay"));
  members.rows = prakritiFirst(members.rows);
  const sent = (await pool.query("SELECT d.travel_leg_id, d.original_name, f.uploaded_at FROM travel_share_files f JOIN documents d ON d.id = f.document_id WHERE f.lead_id = ANY($1) ORDER BY f.uploaded_at ASC", [combo])).rows;
  trav.team = prakritiFirst(trav.team || []);
  const notYours = (l) => !combo.includes(l.lead_id) || ["other", "tol", "artist"].includes(l.booked_by);
  const legCards = legs.rows.map((l) => {
    const who = members.rows.filter((m) => m.leg_id === l.id && teamIds.includes(m.team_id)).map((m) => m.name);
    if (who.length === 0) return "";
    const isBooked = ["booked", "self_arranged"].includes(l.status);
    const on = members.rows.filter((m) => m.leg_id === l.id && teamIds.includes(m.team_id));
    const partly = !isBooked && on.some((m) => m.booked);
    const right = isBooked ? `<b style="color:#1C7A80">✓ Booked</b>` : notYours(l) ? `<b style="color:#1C7A80">No need to book</b>` : `<b style="color:#A6432B">${partly ? `${on.filter((m) => m.booked).length} of ${on.length} booked` : "To be booked"}</b>`;
    const note = notYours(l) && !isBooked ? `<div class="m" style="margin-top:4px;color:#1C7A80"><b>No need to book this one</b> — ${l.booked_by === "tol" && combo.includes(l.lead_id) ? "Team Together, Out Loud is booking it." : "it is being booked separately, so please skip it to avoid double booking."}</div>` : "";
    const pax = `<div class="lg"><h4>👥 Passengers (${on.length})</h4><ol class="pax">${on.map((m) => `<li>${escHtml(m.name)}${m.sexAge ? ` <span class="m">· ${escHtml(m.sexAge)}</span>` : ""}${partly ? (m.booked ? ' <span class="bk">✓ booked</span>' : ' <span class="tb">to be booked</span>') : ""}</li>`).join("")}</ol></div>`;
    const tickets = ticketDocs.filter((d) => d.travel_leg_id === l.id).map((d) => { const url = `/trip/${tok}/ticket/${d.id}`; return `<div style="margin-top:8px"><span class="m">\ud83c\udfab ${escHtml(d.original_name)}</span>${/^image\//i.test(d.mime_type || "") && !/hei[cf]/i.test(d.mime_type) ? `<br><img src="${url}" alt="Ticket">` : ""}<br><a href="${url}" target="_blank" rel="noopener">Open ticket</a></div>`; }).join("");
    const mine = sent.filter((x) => x.travel_leg_id === l.id);
    const isRet = !!String(l.arrival_at || "").trim();
    const upBox = notYours(l) ? "" : `<div class="lg"><h4>📤 Upload a ticket</h4>
      ${mine.length ? `<div class="m" style="margin-bottom:6px">Already sent: ${mine.map((x) => `✓ ${escHtml(x.original_name)}`).join("<br>")}</div>` : `<div class="m" style="margin-bottom:6px">Booked it? Send us the ticket here and we'll add it to our travel plan.</div>`}
      <form class="tkup" data-leg="${escHtml(l.id)}">
        ${isRet ? `<div class="tkq">This ticket is for:</div><label class="tkr"><input type="radio" name="dir" value="going" checked> Going (${escHtml(l.from_city || "?")} → ${escHtml(l.to_city || "?")})</label><label class="tkr"><input type="radio" name="dir" value="return"> Return (${escHtml(l.to_city || "?")} → ${escHtml(l.from_city || "?")})</label><label class="tkr"><input type="radio" name="dir" value="both"> Both ways (one ticket)</label>` : ""}
        ${on.length > 1 ? `<div class="tkq">Passengers on this ticket:</div>${on.map((m, i) => `<label class="tkr"><input type="checkbox" name="p" value="${escHtml(m.team_id)}" checked> ${i + 1}. ${escHtml(m.name)}</label>`).join("")}` : ""}
        <input type="file" name="file" accept="application/pdf,image/jpeg,image/png,image/webp,image/heic" required style="margin-top:8px;max-width:100%">
        <div style="margin-top:8px"><button class="btn" type="submit">Upload ticket</button> <span class="tks m"></span></div>
      </form></div>`;
    return `<details class="c leg">${legSummary(l, l.arrival_at, right, on.length)}<div class="lb">${legDetailBlocks(l, { retDate: l.arrival_at, book: !notYours(l) && !isBooked, booked: isBooked, note })}${pax}${tickets ? `<div class="lg"><h4>🎫 Tickets</h4>${tickets}</div>` : ""}${upBox}</div></details>`;
  }).join("");
  const legCardsHtml = legCards ? LEG_CSS + TICKET_UP_CSS + legCards + TICKET_UP_JS : "";
  const need = await idsStillNeeded(s);
  const showIds = [...trav.team.filter((t) => need.has(t.id)), ...trav.guests.filter((g) => need.has(g.key))];
  const doneNames = [...trav.team.filter((t) => !need.has(t.id)), ...trav.guests.filter((g) => !need.has(g.key))].map((t) => t.name);
  const hiddenNote = doneNames.length
    ? `<div class="c"><div>✓ No tickets left to book for: <b>${doneNames.map(escHtml).join(", ")}</b></div><div class="m" style="margin-top:4px">🔒 Their ID copies have been removed from this page for their privacy. Thank you!</div></div>` : "";
  const idCards = hiddenNote + showIds.map((t) => `<div class="c"><b>${escHtml(t.name)}</b>
      ${t.docs.length === 0 ? `<div class="m" style="color:#A6432B">ID not available — we'll send it separately.</div>` : t.docs.map((d) => {
        const url = `/trip/${tok}/id/${d.id}`;
        return `<div style="margin-top:8px"><span class="m">${escHtml(d.label || d.original_name)}</span>${/^image\//i.test(d.mime_type || "") && !/hei[cf]/i.test(d.mime_type) ? `<br><img src="${url}" alt="ID">` : ""}<br><a href="${url}" target="_blank" rel="noopener">Open / download</a></div>`;
      }).join("")}</div>`).join("");
  const stayRows = (await pool.query("SELECT * FROM travel_legs WHERE lead_id = ANY($1) AND mode = 'stay' ORDER BY departure_at ASC NULLS LAST", [combo])).rows;
  const stayCards = stayPlanHtml(stayRows.filter((l) => members.rows.some((m) => m.leg_id === l.id && teamIds.includes(m.team_id))), (l) => members.rows.filter((m) => m.leg_id === l.id && teamIds.includes(m.team_id)).map((m) => m.name),
    (l) => members.rows.filter((m) => m.leg_id === l.id && teamIds.includes(m.team_id) && m.own_room).map((m) => String(m.name).split(" ")[0]));
  return { stayCards, idCards, legCards: legCardsHtml, people: trav.team.length + trav.guests.length, hubLegs: legs.rows.filter((l) => members.rows.some((m) => m.leg_id === l.id && teamIds.includes(m.team_id))) };
}

app.get("/trip/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const s = await loadTravelShare(req.params.token);
  const shell = (body, head = "") => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Travel details — Together, Out Loud</title>${head}
<link rel="stylesheet" href="/feel.css"><style>body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px}.w{max-width:640px;margin:0 auto}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:22px 0 8px;text-transform:uppercase;letter-spacing:.06em;color:#8A5A1F}.c{background:#fff;border:1px solid #E9DFCF;border-radius:12px;padding:12px 14px;margin-bottom:10px}.m{color:#7A6A58;font-size:13px}img{max-width:100%;border-radius:8px;border:1px solid #E9DFCF;margin-top:8px}a{color:#B5541C}</style></head><body><div class="w">${body}</div></body></html>`;
  if (!s) return res.status(404).send(shell(`<h1>This link is no longer available</h1><p class="m">It may have expired or been replaced. Please ask Together, Out Loud for a fresh link.</p>`));
  const lead = (await pool.query("SELECT name, date, city, event_type, occasion FROM leads WHERE id = $1", [s.lead_id])).rows[0];
  const parts = await tripPartsHtml(s);
  const ogHost = `https://${req.headers["x-forwarded-host"] || req.get("host")}`;
  const ogImg = `${ogHost}/trip-card/${encodeURIComponent(req.params.token)}.png`;
  const ogTitle = `Travel details \u2014 ${lead ? lead.name : "your event"}`;
  const ogDesc = "Team IDs and travel plan, shared by Together, Out Loud for booking tickets.";
  const ogHead = `<meta property="og:type" content="website"><meta property="og:site_name" content="Together, Out Loud"><meta property="og:title" content="${escHtml(ogTitle)}"><meta property="og:description" content="${escHtml(ogDesc)}"><meta property="og:image" content="${ogImg}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${ogImg}">`;
  res.send(shell(`<h1>Travel details & IDs</h1><div class="m">${escHtml(lead ? `${lead.name}${lead.city ? " · " + lead.city : ""}${lead.date ? " · " + fmtWall(lead.date) : ""}` : "")}</div>
    <div class="m" style="margin-top:6px">Shared by Together, Out Loud for booking tickets. This link stays open until the event date (${escHtml(new Date(s.expires_at).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" }))}) — use it any time to send us your itinerary, tickets or questions.</div>
    ${s.note ? `<div class="c" style="margin-top:12px;border-left:4px solid #C1602B"><b>Note from Together, Out Loud</b><div style="margin-top:4px;white-space:pre-wrap">${escHtml(s.note)}</div></div>` : ""}
    <h2>Team travelling (${parts.people})</h2>${parts.idCards}
    <h2>Travel plan</h2>${parts.legCards || `<div class="c m">Travel plan will be shared shortly.</div>`}${parts.stayCards ? `<h2>Stay plan</h2>${parts.stayCards}` : ""}
    ${clientHubHtml(req.params.token, parts.hubLegs)}`, ogHead));
});
app.get("/trip/:token/ticket/:docId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const s = await loadTravelShare(req.params.token);
  if (!s || !s.include_tickets) return res.status(404).send("Link no longer available");
  const d = (await pool.query(`SELECT original_name, mime_type, file_data FROM documents WHERE id = $1 AND travel_leg_id IN (SELECT id FROM travel_legs WHERE lead_id = ANY($2) OR to_lead_id = ANY($2) OR from_lead_id = ANY($2))`, [req.params.docId, await comboLeadIds(s.lead_id)])).rows[0];
  if (!d || !d.file_data) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.send(d.file_data);
});
app.get("/trip/:token/id/:docId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const s = await loadTravelShare(req.params.token);
  if (!s) return res.status(404).send("Link no longer available");
  const trav = await loadTravellers(await comboLeadIds(s.lead_id), JSON.parse(s.team_ids || "[]"));
  const need = await idsStillNeeded(s);
  const allowed = new Set([...trav.team.filter((t) => need.has(t.id)), ...trav.guests.filter((g) => need.has(g.key))].flatMap((t) => t.docs.map((x) => x.id)));
  const d = allowed.has(req.params.docId) ? (await pool.query("SELECT original_name, mime_type, file_data FROM team_id_docs WHERE id = $1", [req.params.docId])).rows[0] : null;
  if (!d || !d.file_data) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.send(d.file_data);
});

// ---------- Artist self-registration link ----------
// One reusable link the admin shares. Submissions never create a team member by
// themselves — they wait in a pending list until an admin approves (or rejects).
const regAttempts = new Map(); // ip -> [timestamps]
const regRateOk = (ip) => {
  const now = Date.now();
  const list = (regAttempts.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 8) { regAttempts.set(ip, list); return false; }
  list.push(now); regAttempts.set(ip, list); return true;
};
async function getRegLink() {
  return (await pool.query("SELECT * FROM member_reg_link LIMIT 1")).rows[0] || null;
}
app.get("/api/member-registration", requireAuth, requireAdmin, async (req, res) => {
  const link = await getRegLink();
  const pending = (await pool.query("SELECT COUNT(*) AS c FROM member_registrations WHERE status = 'pending'")).rows[0].c;
  res.json({ token: link ? link.token : null, enabled: !!(link && link.enabled), pending: Number(pending) });
});
app.post("/api/member-registration/enable", requireAuth, requireAdmin, async (req, res) => {
  const link = await getRegLink();
  const regenerate = !!req.body.regenerate;
  if (!link) {
    await pool.query("INSERT INTO member_reg_link (id, token, enabled, created_at) VALUES ($1,$2,1,$3)", [uuid(), crypto.randomBytes(18).toString("base64url"), new Date().toISOString()]);
  } else if (regenerate) {
    await pool.query("UPDATE member_reg_link SET token = $1, enabled = 1 WHERE id = $2", [crypto.randomBytes(18).toString("base64url"), link.id]);
  } else {
    await pool.query("UPDATE member_reg_link SET enabled = 1 WHERE id = $1", [link.id]);
  }
  const fresh = await getRegLink();
  res.json({ token: fresh.token, enabled: true });
});
app.post("/api/member-registration/disable", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("UPDATE member_reg_link SET enabled = 0");
  res.json({ ok: true });
});

const REG_LABELS = ["Aadhaar", "Passport", "PAN card", "Driving licence", "Voter ID", "Other document"];
const SOCIAL_ROLES = ["Content creator", "Video editor", "Photographer", "Videographer", "Social media manager", "Graphic designer", "Reels / shorts editor", "Copywriter"];
// One registration form; the person picks what they're joining as. team: artist | support | social (social = Employee).
const SUPPORT_TYPES_BASE = ["Sound Engineer", "Light Operator", "LED Operator", "Photographer", "Videographer", "Content Creator", "Video Editor", "Drone Operator", "Stage Manager"];
const EMPLOYEE_ROLES = ["Social media manager", "Content creator", "Video editor", "Graphic designer", "Manager", "Office / admin", "Accounts"];
const REG_TEAMS = { artist: "Artist", support: "Support team", social: "Employee" };
const regTeamOf = (v) => (v === "support" || v === "social" ? v : "artist");
async function regFormPage(req, res, ok) {
  res.setHeader("Cache-Control", "no-store");
  const pre = regTeamOf(req.query.team); // a link can pre-pick the category (?team=support / ?team=social)
  const css = `.tt{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.tc{display:flex!important;gap:8px;align-items:flex-start;border:1px solid #DDD5C4;border-radius:10px;padding:10px;margin:0!important;cursor:pointer;background:#fff;color:#3A2A1A!important}.tc input{width:auto;margin-top:3px}.tc>span{display:flex;flex-direction:column;gap:2px}.tc.on{border-color:#B5541C;background:#FFF4E8;box-shadow:0 0 0 1px #B5541C inset}@media(max-width:520px){.tt{grid-template-columns:1fr}}body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px}.w{max-width:560px;margin:0 auto}h1{font-size:23px;margin:0 0 4px}.m{color:#7A6A58;font-size:13px}label{display:block;font-size:13px;color:#7A6A58;margin:14px 0 4px}input,select,textarea{width:100%;box-sizing:border-box;padding:11px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;background:#fff}.r2{display:grid;grid-template-columns:1fr 1fr;gap:10px}.c{background:#fff;border:1px solid #E9DFCF;border-radius:12px;padding:12px 14px;margin-top:12px}button{margin-top:20px;width:100%;padding:13px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:16px;cursor:pointer}button:disabled{opacity:.6}.hp{position:absolute;left:-9999px}#err{color:#A6432B;margin-top:12px;font-size:14px}`;
  if (!ok) return res.status(404).send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Registration</title><link rel="stylesheet" href="/feel.css"><style>${css}</style></head><body><div class="w"><h1>This link isn't active</h1><p class="m">Please ask Together, Out Loud for a fresh registration link.</p></div></body></html>`);
  const BASE_INST = ["Vocals", "Keyboard", "Tabla", "Drummer", "Bass Guitar", "Guitar", "Flute", "Octopad", "Dholak", "Violin", "Harmonium", "Percussion", "Sound Engineer"];
  // Musicians only: never the social media team's roles (photo, video, content…).
  const NOT_MUSIC = /photo|video|social|content|copy|graphic|reel|editor|designer|camera|drone|admin|manager/i;
  const instRows = (await pool.query("SELECT instruments FROM team WHERE instruments IS NOT NULL AND COALESCE(kind, '') NOT IN ('social', 'support')")).rows.flatMap((r) => r.instruments.split(",").map((x) => x.trim()).filter(Boolean).map((x) => x.replace(/ player$/i, "")));
  const uniq = (xs) => [...new Map(xs.filter(Boolean).map((x) => [x.toLowerCase(), x])).values()];
  let supRoles = [];
  try { supRoles = JSON.parse((await pool.query("SELECT template FROM message_templates WHERE key = 'support_roles'")).rows[0]?.template || "[]").map((r) => r.name); } catch (e) { supRoles = []; }
  const lists = {
    support: uniq([...SUPPORT_TYPES_BASE, ...supRoles]),
    social: uniq([...EMPLOYEE_ROLES, ...SOCIAL_ROLES]),
  };
  lists.artist = [...new Map([...BASE_INST, ...instRows].filter((i) => i && !NOT_MUSIC.test(i)).map((i) => [i.toLowerCase(), i])).values()].sort((a, b) => (/^vocals?$/i.test(b) - /^vocals?$/i.test(a)) || a.localeCompare(b)).filter((i) => !/^sound engineer$/i.test(i));
  const TXT = {
    artist: { pick: "Instrument(s) * <span class=\"m\">(pick all that you play)</span>", search: "Search instruments, e.g. tabla", other: "e.g. Sarod", fee: "Your fee expectation per performance, if any (optional)", feePh: "e.g. ₹5,000 per show, or leave blank", need: "Please pick at least one instrument." },
    support: { pick: "What you do * <span class=\"m\">(pick all that apply — you can pick more than one)</span>", search: "Search, e.g. sound", other: "e.g. Make-up artist", fee: "Your fee expectation per event, if any (optional)", feePh: "e.g. ₹4,000 per event, or leave blank", need: "Please pick at least one thing you do." },
    social: { pick: "Role * <span class=\"m\">(pick all that apply)</span>", search: "Search roles", other: "e.g. Podcast editor", fee: "Expected monthly salary, if any (optional)", feePh: "e.g. ₹20,000 a month, or leave blank", need: "Please pick at least one role." },
  };
  const grid = (k) => `<div class="ig" data-team="${k}" style="padding:10px 12px;display:${k === pre ? "grid" : "none"};grid-template-columns:1fr 1fr;gap:8px 10px;max-height:260px;overflow:auto">${lists[k].map((i) => `<label data-q="${escHtml(i.toLowerCase())}" style="display:flex;gap:8px;align-items:center;margin:0;color:#3A2A1A"><input type="checkbox" name="inst" value="${escHtml(i)}" style="width:auto"> ${escHtml(i)}</label>`).join("")}</div>`;
  const cityRows = (await pool.query("SELECT DISTINCT base_city AS city FROM team WHERE base_city IS NOT NULL")).rows.map((r) => r.city);
  const cityList = [...new Map(cityRows.filter(Boolean).map((c) => [c.toLowerCase(), c])).values()].sort((a, b) => a.localeCompare(b));
  const slot = (n, req_, title) => `<div class="c"><div style="font-weight:700">${title}${req_ ? " *" : ""}</div>
    <label>Document type</label><select name="label${n}">${REG_LABELS.map((l, i) => `<option ${(n === 2 && i === 1) || (n === 3 && i === 5) ? "selected" : ""}>${l}</option>`).join("")}</select>
    <label>Photo or PDF</label><input type="file" name="file${n}" accept="image/*,application/pdf" ${req_ ? "required" : ""}></div>`;
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Join Together, Out Loud</title><link rel="stylesheet" href="/feel.css"><style>${css}</style></head><body><div class="w">
<div style="text-align:center;margin-bottom:14px"><img src="/logo.png?v=3" alt="" width="64" height="64" style="object-fit:contain"><div style="letter-spacing:.16em;font-size:12px;font-weight:700;color:#B5541C;margin-top:4px">TOGETHER, OUT LOUD</div></div>
<h1>Join Together, Out Loud</h1><p class="m">Please fill this in once — your details go only to our team and are used for bookings and travel.</p>
<form id="f" autocomplete="on">
<div class="hp"><label>Website</label><input name="website" tabindex="-1" autocomplete="off"></div>
<label>I'm joining as *</label><div class="tt">${Object.entries({ artist: ["🎵", "Artist", "Musician, paid per show"], support: ["🛠", "Support team", "Sound, lights, photos, video…"], social: ["💼", "Team member", "Monthly role (social media, office…)"] }).map(([k, [ic, t, d]]) => `<label class="tc${k === pre ? " on" : ""}"><input type="radio" name="team" value="${k}" ${k === pre ? "checked" : ""}><span><b>${ic} ${t}</b><span class="m">${d}</span></span></label>`).join("")}</div>
<label>Full name (exactly as on your ID) *</label><input name="name" required maxlength="120">
<div class="r2"><div><label>WhatsApp number *</label><input name="phone" type="tel" required maxlength="20"></div><div><label>Email *</label><input name="email" type="email" required maxlength="120" placeholder="you@example.com"></div></div>
<label id="pickLbl">${TXT[pre].pick}</label>
<details id="instDd" class="c" style="margin-top:4px;padding:0"><summary style="cursor:pointer;list-style:none;padding:11px 12px;display:flex;justify-content:space-between;gap:8px;align-items:center"><span id="instSel" style="color:#7A6A5A">Choose from the list</span><span aria-hidden="true">&#9662;</span></summary>
<div style="border-top:1px solid #E6D9C4;padding:10px 12px 0"><input id="instQ" type="search" placeholder="${TXT[pre].search}" autocomplete="off" style="margin:0"></div>
<div id="instGrid">${grid("artist")}${grid("support")}${grid("social")}</div><div id="instNone" class="m" style="display:none;padding:0 12px 12px">No match. Type it under 'Not in the list?' below.</div></details>
<label>Not in the list? (optional, comma-separated)</label><input name="otherInst" maxlength="80" placeholder="${TXT[pre].other}">
<label>Base city *</label><input name="city" required maxlength="80" list="cities" autocomplete="off" placeholder="Start typing and pick your city"><datalist id="cities">${cityList.map((c) => `<option value="${escHtml(c)}"></option>`).join("")}</datalist>
<div class="r2"><div><label>Date of birth</label><input name="dob" type="date"></div><div><label>Gender (for ticket booking)</label><select name="gender"><option value="">—</option><option>Male</option><option>Female</option><option>Other</option></select></div></div>
<div class="r2"><div><label>Emergency contact name</label><input name="emName" maxlength="80"></div><div><label>Emergency contact phone</label><input name="emPhone" type="tel" maxlength="20"></div></div>
<div id="feeTwo" style="display:${pre === "social" ? "none" : "block"}"><label style="margin-bottom:0">Your fee per event, if any (optional)</label><div class="m" style="margin:2px 0 0">In ₹. Outstation = an event outside your base city (travel and stay are arranged by us).</div>
<div class="r2"><div><label>Local event (₹)</label><input name="feeLocal" inputmode="numeric" maxlength="12" placeholder="e.g. 5000"></div><div><label>Outstation event (₹)</label><input name="feeOut" inputmode="numeric" maxlength="12" placeholder="e.g. 8000"></div></div></div>
<div id="feeOne" style="display:${pre === "social" ? "block" : "none"}"><label id="feeLbl">${TXT.social.fee}</label><input name="fee" maxlength="120" placeholder="${TXT.social.feePh}"></div>
<label>Instagram (optional)</label><input name="instagram" maxlength="80" placeholder="@handle">
<div id="pfBox" style="display:${pre === "artist" ? "none" : "block"}"><label>Portfolio / sample work link (optional)</label><input name="portfolio" maxlength="200" placeholder="Drive, Behance, YouTube…"></div>
<label>Anything else we should know (optional)</label><textarea name="notes" rows="3" maxlength="600"></textarea>
<h3 style="margin:22px 0 0">Documents</h3><p class="m" style="margin:2px 0 0">A government ID is needed so we can book your tickets. Photos or PDFs, up to 8 MB each.</p>
${slot(1, true, "ID card")}${slot(2, false, "Second ID (optional)")}${slot(3, false, "Other document (optional)")}
<label style="display:flex;gap:10px;align-items:flex-start;margin-top:18px"><input type="checkbox" name="consent" required style="width:auto;margin-top:3px"> <span>I agree to share these details and documents with Together, Out Loud for event bookings and travel.</span></label>
<div id="err"></div><button id="go" type="submit">Submit registration</button></form>
<div id="done" style="display:none"><h1>Thank you!</h1><p>Your details have been received. The Together, Out Loud team will review them and get in touch.</p></div>
</div><script src="/phone.js"></script><script>
const f=document.getElementById('f');const TXT=${JSON.stringify(TXT)};const team=()=>(f.querySelector('input[name=team]:checked')||{}).value||'artist';
f.querySelectorAll('input[name=team]').forEach((r)=>r.addEventListener('change',()=>{const t=team();f.querySelectorAll('.tc').forEach((l)=>l.classList.toggle('on',l.querySelector('input').checked));f.querySelectorAll('.ig').forEach((g)=>{const on=g.dataset.team===t;g.style.display=on?'grid':'none';if(!on)g.querySelectorAll('input').forEach((c)=>{c.checked=false})});document.getElementById('pickLbl').innerHTML=TXT[t].pick;document.getElementById('feeTwo').style.display=t==='social'?'none':'block';document.getElementById('feeOne').style.display=t==='social'?'block':'none';f.otherInst.placeholder=TXT[t].other;document.getElementById('instQ').placeholder=TXT[t].search;document.getElementById('pfBox').style.display=t==='artist'?'none':'block';if(window.updSel)updSel()}));
const iq=document.getElementById('instQ');iq.addEventListener('input',()=>{const q=iq.value.trim().toLowerCase();let n=0;document.querySelectorAll('.ig[data-team="'+team()+'"] [data-q]').forEach((l)=>{const on=!q||l.dataset.q.includes(q);l.style.display=on?'flex':'none';if(on)n++});document.getElementById('instNone').style.display=n?'none':'block'});iq.addEventListener('keydown',(e)=>{if(e.key==='Enter')e.preventDefault()});const instSel=document.getElementById('instSel');window.updSel=()=>{const v=[...f.querySelectorAll('input[name=inst]:checked')].map(x=>x.value);instSel.textContent=v.length?v.join(', '):'Choose from the list';instSel.style.color=v.length?'#2B2420':'#7A6A5A'};f.addEventListener('change',(e)=>{if(e.target.name==='inst'){const v=[...f.querySelectorAll('input[name=inst]:checked')].map(x=>x.value);instSel.textContent=v.length?v.join(', '):'Choose from the list';instSel.style.color=v.length?'#2B2420':'#7A6A5A'}});f.addEventListener('submit',async(e)=>{e.preventDefault();const b=document.getElementById('go'),er=document.getElementById('err');er.textContent='';
for(const n of [1,2,3]){const fl=f['file'+n].files[0];if(fl&&fl.size>8*1024*1024){er.textContent='Each file must be under 8 MB.';return}}
if(!f.querySelector('.ig[data-team="'+team()+'"] input[name=inst]:checked')&&!f.otherInst.value.trim()){er.textContent=TXT[team()].need;return}
b.disabled=true;b.textContent='Uploading…';
try{const r=await fetch(location.pathname,{method:'POST',body:new FormData(f)});const j=await r.json().catch(()=>({}));
if(!r.ok)throw new Error(j.error||'Something went wrong — please try again.');f.style.display='none';document.querySelector('.m').style.display='none';document.querySelector('h1').style.display='none';document.getElementById('done').style.display='block';window.scrollTo(0,0)}
catch(x){er.textContent=x.message;b.disabled=false;b.textContent='Submit registration'}});
</script></body></html>`);
}
app.get("/join/:token", async (req, res) => {
  const link = await getRegLink();
  regFormPage(req, res, !!(link && link.enabled && link.token === req.params.token));
});
// Public entry point for the website's "Join the band" button. Open whenever the
// registration link is switched on (turning it off in the Team tab closes this too).
app.get("/join-us", async (req, res) => {
  let link = await getRegLink();
  if (!link) {
    await pool.query("INSERT INTO member_reg_link (id, token, enabled, created_at) VALUES ($1,$2,1,$3)", [uuid(), crypto.randomBytes(18).toString("base64url"), new Date().toISOString()]);
    link = await getRegLink();
  }
  regFormPage(req, res, !!link.enabled);
});
const regUpload = [upload.fields([{ name: "file1", maxCount: 1 }, { name: "file2", maxCount: 1 }, { name: "file3", maxCount: 1 }]), (req, res, next) => { req.body = harmless({ ...req.body }); next(); }];
// ---------- "Complete your details" link for people already on the team ----------
// Uses the member's own link token (team.portal_token). The page asks ONLY for what we don't have yet.
const PROFILE_FIELDS = [
  { k: "email", label: "Email" }, { k: "phone", label: "WhatsApp number" }, { k: "legalName", label: "Name as on ID" },
  { k: "dob", label: "Date of birth" }, { k: "gender", label: "Gender" }, { k: "address", label: "Home address" },
  { k: "emergencyName", label: "Emergency contact name" }, { k: "emergencyPhone", label: "Emergency contact phone" },
  { k: "nearestStation", label: "Nearest railway station" }, { k: "nearestAirport", label: "Nearest airport" }, { k: "foodPref", label: "Food preference" },
  { k: "idDoc", label: "ID document" }, { k: "bank", label: "Bank / UPI details" },
];
function profileGaps(m, idCount) {
  const d = parseJson(m.reg_details), b = parseJson(m.bank);
  const have = { email: m.email, phone: String(m.phone || "").replace(/\D/g, "").length >= 10, idDoc: idCount > 0, bank: (b.account && b.ifsc) || b.upi };
  return PROFILE_FIELDS.filter((x) => !(x.k in have ? have[x.k] : d[x.k])).map((x) => x.k);
}
// An admin fills in someone's personal details by hand (✏️ Edit details on their card, or Complete details → ✏️ Fill in).
// Only the fields sent change; bank details only for admins who can see money.
app.patch("/api/team/:id/personal", requireAuth, requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name, phone, email, reg_details, bank FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Person not found" });
  const b = req.body || {};
  const email = b.email !== undefined ? cleanText(b.email, 120) : m.email;
  const phone = b.phone !== undefined ? cleanText(b.phone, 20) : m.phone;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "That email address doesn't look right." });
  if (phone && phone.replace(/\D/g, "").length < 10) return res.status(400).json({ error: "That phone number looks too short." });
  const details = { ...parseJson(m.reg_details) };
  const inD = b.details || {};
  for (const [k, n] of Object.entries(PROFILE_KEYS)) if (inD[k] !== undefined) details[k] = cleanText(inD[k], n) || "";
  if (details.dob && !isDayString(details.dob)) return res.status(400).json({ error: "Please pick a valid date of birth." });
  let bank = parseJson(m.bank);
  if (b.bank && canSeeMoney(req.user)) {
    const r = cleanBank(b.bank);
    if (r.error) return res.status(400).json({ error: r.error });
    bank = r.bank;
  }
  const hasBank = Object.values(bank || {}).some(Boolean);
  await pool.query("UPDATE team SET phone = $1, email = $2, reg_details = $3, bank = $4 WHERE id = $5",
    [phone || null, email || null, JSON.stringify(details), hasBank ? JSON.stringify(bank) : null, m.id]);
  logActivity(req, `Filled in personal details for ${m.name}`, null);
  res.json({ id: m.id, phone: phone || null, email: email || null, reg_details: JSON.stringify(details), ...(canSeeMoney(req.user) ? { bank: hasBank ? bank : null } : {}) });
});
app.get("/api/team/profile-gaps", requireAuth, requireAdmin, async (req, res) => {
  const rows = (await pool.query("SELECT id, name, kind, phone, email, reg_details, bank, portal_token, profile_updated_at FROM team ORDER BY name")).rows;
  const ids = (await pool.query("SELECT team_id, count(*)::int n FROM team_id_docs GROUP BY team_id")).rows;
  const idMap = Object.fromEntries(ids.map((r) => [r.team_id, r.n]));
  res.json({ fields: PROFILE_FIELDS, people: rows.map((m) => ({ id: m.id, name: m.name, kind: m.kind, phone: m.phone, email: m.email, hasLink: !!m.portal_token, updatedAt: m.profile_updated_at, missing: profileGaps(m, idMap[m.id] || 0) })) });
});
// Make (or reuse) the member's link and return the complete-details URL.
app.post("/api/team/:id/complete-link", requireAuth, requireAdmin, async (req, res) => {
  const m = (await pool.query("SELECT id, name, phone, email, portal_token FROM team WHERE id = $1", [req.params.id])).rows[0];
  if (!m) return res.status(404).json({ error: "Not found" });
  let token = m.portal_token;
  if (!token) { token = crypto.randomBytes(18).toString("base64url"); await pool.query("UPDATE team SET portal_token = $1 WHERE id = $2", [token, m.id]); }
  const url = `${SITE}/complete/${token}`;
  if (req.body && req.body.email) {
    if (!looksLikeEmail(m.email)) return res.status(400).json({ error: `There's no email for ${m.name} yet. Send the link on WhatsApp instead.` });
    const row = (await pool.query("SELECT template FROM message_templates WHERE key = 'profile_complete_ask'")).rows[0];
    const text = (row && row.template ? row.template : PROFILE_ASK_DEFAULT).replace(/\{name\}/g, String(m.name || "").trim().split(/\s+/)[0]).replace(/\{link\}/g, url);
    const sent = await sendOutsideEmail({ to: m.email.trim(), subject: "Together, Out Loud — please complete your details", text });
    if (!sent) return res.status(400).json({ error: "Email isn't set up. Connect Gmail in Settings → Connections & data." });
    logActivity(req, `Emailed ${m.name} the complete-your-details link`, null);
  }
  res.json({ url, name: m.name, phone: m.phone, email: m.email });
});
const PROFILE_ASK_DEFAULT = "Hi {name}, this is Team TOL. We're updating our records so that bookings, travel and payments go smoothly. Please take two minutes to fill in the details we don't have yet: {link}\n\nIt only asks for what's missing. Thank you!";
async function completeMember(token) {
  if (String(token || "").length < 16) return null;
  return (await pool.query("SELECT * FROM team WHERE portal_token = $1", [String(token)])).rows[0] || null;
}
app.get("/complete/:token", async (req, res) => {
  const m = await completeMember(req.params.token);
  const n = (await pool.query("SELECT count(*)::int n FROM team_id_docs WHERE team_id = $1", [m ? m.id : ""])).rows[0].n;
  const css = `body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px}.w{max-width:560px;margin:0 auto}h1{font-size:23px;margin:0 0 4px}h3{margin:22px 0 0;font-size:16px}.m{color:#7A6A58;font-size:13px}label{display:block;font-size:13px;color:#7A6A58;margin:14px 0 4px}input,select,textarea{width:100%;box-sizing:border-box;padding:11px;border:1px solid #DDD5C4;border-radius:8px;font:inherit;font-size:16px;background:#fff}.r2{display:grid;grid-template-columns:1fr 1fr;gap:10px}@media(max-width:480px){.r2{grid-template-columns:1fr}}.c{background:#fff;border:1px solid #E9DFCF;border-radius:12px;padding:12px 14px;margin-top:12px}button{margin-top:20px;width:100%;padding:13px;border:0;border-radius:10px;background:#B5541C;color:#fff;font:inherit;font-size:16px;cursor:pointer}button:disabled{opacity:.6}#err{color:#A6432B;margin-top:12px;font-size:14px}.ok{background:#EAF4EC;border:1px solid #CFE6D4;color:#2E6B3E;border-radius:10px;padding:10px 12px;font-size:14px;margin-top:12px}`;
  const head = (t) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${t}</title><link rel="stylesheet" href="/feel.css"><style>${css}</style></head><body><div class="w"><div style="text-align:center;margin-bottom:14px"><img src="/logo.png?v=3" alt="" width="64" height="64" style="object-fit:contain"><div style="letter-spacing:.16em;font-size:12px;font-weight:700;color:#B5541C;margin-top:4px">TOGETHER, OUT LOUD</div></div>`;
  if (!m) return res.status(404).send(head("Link not active") + `<h1>This link isn't active</h1><p class="m">Please ask Team TOL for a fresh link.</p></div></body></html>`);
  res.setHeader("Cache-Control", "no-store");
  const miss = new Set(profileGaps(m, n));
  const first = escHtml(String(m.name || "").trim().split(/\s+/)[0]);
  if (!miss.size) return res.send(head("All done") + `<h1>Thank you, ${first}!</h1><p class="m">We already have all your details. If something has changed, you can update it any time in your app under 👤 My Profile.</p></div></body></html>`);
  const d = parseJson(m.reg_details);
  const f = (k, html) => (miss.has(k) ? html : "");
  const pair = (a, b) => (a && b ? `<div class="r2"><div>${a}</div><div>${b}</div></div>` : a || b);
  res.send(head("Complete your details") + `<h1>Hi ${first}, please complete your details</h1>
<p class="m">This asks only for what Team TOL doesn't have yet (${miss.size} item${miss.size === 1 ? "" : "s"}). Your details go only to our team and are used for bookings, travel and payments.</p>
<form id="f" novalidate>
${pair(f("email", `<label>Email *</label><input name="email" type="email" maxlength="120" required>`), f("phone", `<label>WhatsApp number *</label><input name="phone" type="tel" maxlength="20" required>`))}
${f("legalName", `<label>Full name exactly as on your ID *</label><input name="legalName" maxlength="120" required value="${escHtml(m.name || "")}">`)}
${pair(f("dob", `<label>Date of birth *</label><input name="dob" type="date" required>`), f("gender", `<label>Gender (for ticket booking) *</label><select name="gender" required><option value="">—</option><option>Male</option><option>Female</option><option>Other</option></select>`))}
${f("address", `<label>Home address *</label><textarea name="address" rows="3" maxlength="300" required></textarea>`)}
${pair(f("emergencyName", `<label>Emergency contact name *</label><input name="emergencyName" maxlength="80" required>`), f("emergencyPhone", `<label>Emergency contact phone *</label><input name="emergencyPhone" type="tel" maxlength="20" required>`))}
${pair(f("nearestStation", `<label>Nearest railway station *</label><input name="nearestStation" maxlength="120" required placeholder="e.g. NJP">`), f("nearestAirport", `<label>Nearest airport *</label><input name="nearestAirport" maxlength="120" required placeholder="e.g. Bagdogra">`))}
${pair(f("foodPref", `<label>Food preference *</label><select name="foodPref" required><option value="">—</option><option>Vegetarian</option><option>Jain</option><option>Eggetarian</option><option>Non-vegetarian</option><option>Vegan</option></select>`))}
${!d.medical ? `<label>Any medical condition or allergy we should know about (optional)</label><input name="medical" maxlength="300">` : ""}
${!d.instagram ? `<label>Instagram (optional)</label><input name="instagram" maxlength="80" placeholder="@handle">` : ""}
${f("idDoc", `<h3>ID document *</h3><p class="m" style="margin:2px 0 0">A government ID so we can book your tickets. Photo or PDF, up to 8 MB.</p><div class="c"><label style="margin-top:0">Document type</label><select name="label1">${REG_LABELS.map((l) => `<option>${l}</option>`).join("")}</select><label>Photo or PDF</label><input type="file" name="file1" accept="image/*,application/pdf" required></div>`)}
${f("bank", `<h3>Bank details (for your payments)</h3><p class="m" style="margin:2px 0 0">Fill in your bank account, or just a UPI ID.</p><div class="c"><label style="margin-top:0">Account holder name</label><input name="holder" maxlength="120"><div class="r2"><div><label>Account number</label><input name="account" inputmode="numeric" maxlength="24"></div><div><label>IFSC</label><input name="ifsc" maxlength="11" placeholder="e.g. SBIN0001234" style="text-transform:uppercase"></div></div><div class="r2"><div><label>Bank name</label><input name="bankName" maxlength="120"></div><div><label>UPI ID</label><input name="upi" maxlength="80" placeholder="name@bank"></div></div><label>PAN (optional)</label><input name="pan" maxlength="10" style="text-transform:uppercase"></div>`)}
<label style="display:flex;gap:10px;align-items:flex-start;margin-top:18px"><input type="checkbox" name="consent" style="width:auto;margin-top:3px"> <span>I agree to share these details with Together, Out Loud for event bookings, travel and payments.</span></label>
<div id="err"></div><button id="go" type="submit">Save my details</button></form>
<div id="done" style="display:none"><h1>Thank you, ${first}!</h1><p>Your details are saved. You can update them any time in your app under 👤 My Profile.</p></div>
</div><script src="/phone.js"></script><script>
const f=document.getElementById('f');
f.addEventListener('submit',async(e)=>{e.preventDefault();const er=document.getElementById('err'),b=document.getElementById('go');er.textContent='';
for(const el of f.querySelectorAll('[required]')){if(!String(el.type==='file'?(el.files.length?'x':''):el.value).trim()){const lb=(el.previousElementSibling&&el.previousElementSibling.tagName==='LABEL')?el.previousElementSibling:el.parentElement.querySelector('label');er.textContent='Please fill in: '+(lb?lb.textContent:el.name).replace(' *','');el.focus();return}}
if(f.bank===undefined&&f.account&&!(f.account.value.trim()&&f.ifsc.value.trim())&&!f.upi.value.trim()){er.textContent='Please add your bank account and IFSC, or a UPI ID.';return}
if(f.file1&&f.file1.files[0]&&f.file1.files[0].size>8*1024*1024){er.textContent='The file must be under 8 MB.';return}
if(!f.consent.checked){er.textContent='Please tick the box to agree.';return}
b.disabled=true;b.textContent='Saving…';
try{const r=await fetch(location.pathname,{method:'POST',body:new FormData(f)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Something went wrong. Please try again.');f.style.display='none';document.getElementById('done').style.display='block';window.scrollTo(0,0)}
catch(x){er.textContent=x.message;b.disabled=false;b.textContent='Save my details'}});
</script></body></html>`);
});
app.post("/complete/:token", regUpload, async (req, res) => {
  const m = await completeMember(req.params.token);
  if (!m) return res.status(404).json({ error: "This link isn't active. Please ask Team TOL for a fresh one." });
  const b = req.body || {};
  const ids = (await pool.query("SELECT count(*)::int n FROM team_id_docs WHERE team_id = $1", [m.id])).rows[0].n;
  const miss = new Set(profileGaps(m, ids));
  const sets = [], vals = [];
  const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (miss.has("email")) { const e = cleanText(b.email, 120); if (!looksLikeEmail(e)) return res.status(400).json({ error: "Please enter a valid email address." }); set("email", e); }
  if (miss.has("phone")) { const p = cleanText(b.phone, 20); if (!p || p.replace(/\D/g, "").length < 10) return res.status(400).json({ error: "Please enter a valid WhatsApp number." }); set("phone", p); }
  const details = parseJson(m.reg_details);
  for (const [k, n] of Object.entries(PROFILE_KEYS)) {
    const v = cleanText(b[k], n);
    if (miss.has(k) && !v) return res.status(400).json({ error: "Please fill in: " + (PROFILE_FIELDS.find((x) => x.k === k) || { label: k }).label });
    if (v && (miss.has(k) || ((k === "medical" || k === "instagram") && !details[k]))) details[k] = v;
  }
  if (details.dob && !isDayString(details.dob)) return res.status(400).json({ error: "Please pick a valid date of birth." });
  set("reg_details", JSON.stringify(details));
  if (miss.has("bank")) {
    const { bank, error } = cleanBank(b);
    if (error) return res.status(400).json({ error });
    if (!((bank.account && bank.ifsc) || bank.upi)) return res.status(400).json({ error: "Please add your bank account and IFSC, or a UPI ID." });
    set("bank", JSON.stringify(bank));
  }
  let file = null;
  if (miss.has("idDoc")) {
    file = req.files && req.files.file1 && req.files.file1[0];
    if (!file) return res.status(400).json({ error: "Please upload an ID document." });
    if (!ID_DOC_MIMES.test(file.mimetype || "") || file.size > 8 * 1024 * 1024) return res.status(400).json({ error: "Please upload a photo (JPG/PNG) or a PDF under 8 MB." });
  }
  const now = new Date().toISOString();
  set("profile_updated_at", now);
  vals.push(m.id);
  await pool.query(`UPDATE team SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
  if (file) {
    const label = REG_LABELS.includes(String(b.label1)) ? String(b.label1) : "Other document";
    await pool.query("INSERT INTO team_id_docs (id, team_id, label, original_name, mime_type, file_data, uploaded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [uuid(), m.id, label, file.originalname, file.mimetype, file.buffer, now]);
  }
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), escHtml(`✅ ${m.name} completed their details (${miss.size} item${miss.size === 1 ? "" : "s"}: ${[...miss].map((k) => (PROFILE_FIELDS.find((x) => x.k === k) || { label: k }).label).join(", ")}).`), now]).catch(() => {});
  res.json({ ok: true });
});

app.post("/join-us", regUpload, async (req, res) => {
  const link = await getRegLink();
  if (!link || !link.enabled) return res.status(404).json({ error: "Registrations are currently closed." });
  return regSubmit(req, res);
});
app.post("/join/:token", regUpload, async (req, res) => {
  const link = await getRegLink();
  if (!link || !link.enabled || link.token !== req.params.token) return res.status(404).json({ error: "This registration link is no longer active." });
  return regSubmit(req, res);
});
function regRole(body) {
  const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x).trim()).filter(Boolean);
  const all = [...arr(body.inst), ...String(body.otherInst || "").split(",").map((x) => x.trim()).filter(Boolean)];
  return [...new Set(all)].join(", ").slice(0, 160);
}
// Artists and support team give a local and an outstation fee (whole rupees); employees give one salary line.
function regFeePair(body) {
  if (regTeamOf(body.team) === "social") return {};
  const n = (v) => { const d = String(v || "").replace(/[^\d]/g, "").slice(0, 9); return d ? String(Number(d)) : ""; };
  const feeLocal = n(body.feeLocal), feeOut = n(body.feeOut);
  if (!feeLocal && !feeOut) return { fee: "" };
  const r = (x) => "₹" + Number(x).toLocaleString("en-IN");
  return { feeLocal, feeOut, fee: [feeLocal ? `Local ${r(feeLocal)}` : "", feeOut ? `Outstation ${r(feeOut)}` : ""].filter(Boolean).join(" · ") };
}
async function regSubmit(req, res) {
  if (req.body.website) return res.json({ ok: true }); // honeypot — bots fill hidden fields
  if (!regRateOk(String(req.headers["x-forwarded-for"] || req.ip).split(",")[0].trim())) return res.status(429).json({ error: "Too many submissions — please try again later." });
  const t = (k, max = 200) => String(req.body[k] || "").trim().slice(0, max);
  const data = {
    name: t("name", 120), phone: t("phone", 20), email: t("email", 120), role: regRole(req.body), city: t("city", 80),
    dob: t("dob", 12), gender: t("gender", 12), emName: t("emName", 80), emPhone: t("emPhone", 20),
    instagram: t("instagram", 80), fee: t("fee", 120), notes: t("notes", 600),
    ...regFeePair(req.body),
    team: regTeamOf(req.body.team), ...(regTeamOf(req.body.team) !== "artist" ? { portfolio: t("portfolio", 200) } : {}),
  };
  if (!data.name || !data.role || !data.city) return res.status(400).json({ error: "Please fill in name, role and base city." });
  if (data.phone.replace(/\D/g, "").length < 10) return res.status(400).json({ error: "Please enter a valid WhatsApp number." });
  if (!looksLikeEmail(data.email)) return res.status(400).json({ error: "Please enter a valid email address. We send your event and travel updates there." });
  if (!req.body.consent) return res.status(400).json({ error: "Please tick the consent box." });
  const files = [1, 2, 3].map((n) => ({ n, f: (req.files?.["file" + n] || [])[0] })).filter((x) => x.f);
  if (!files.length || !files.some((x) => x.n === 1)) return res.status(400).json({ error: "Please attach a photo or PDF of your ID." });
  for (const { f } of files) {
    if (!ID_DOC_MIMES.test(f.mimetype || "")) return res.status(400).json({ error: "Documents must be photos (JPG/PNG) or PDFs." });
    if (f.size > 8 * 1024 * 1024) return res.status(400).json({ error: "Each file must be under 8 MB." });
  }
  const id = uuid();
  await pool.query("INSERT INTO member_registrations (id, data, status, created_at) VALUES ($1,$2,'pending',$3)", [id, JSON.stringify(data), new Date().toISOString()]);
  for (const { n, f } of files) {
    const label = REG_LABELS.includes(String(req.body["label" + n])) ? String(req.body["label" + n]) : "Other document";
    await pool.query("INSERT INTO member_registration_files (id, registration_id, label, original_name, mime_type, file_data) VALUES ($1,$2,$3,$4,$5,$6)", [uuid(), id, label, f.originalname, f.mimetype, f.buffer]);
  }
  res.status(201).json({ ok: true });
  // Tell the admins: an alert in the CRM (Dashboard + pop-up) and a phone push.
  try {
    const who = REG_TEAMS[data.team] || "Artist";
    const msg = `📝 New registration: ${data.name} (${who} · ${data.role} · ${data.city}). Review it in Team Manager.`;
    await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), escHtml(msg), new Date().toISOString()]);
    sendPushToAll(`📝 New ${who.toLowerCase()} registration`, `${data.name} · ${data.role} · ${data.city}`, "/login", { adminOnly: true }).catch(() => {});
  } catch (e) { console.error("registration alert:", e.message); }
}

app.get("/api/member-registrations", requireAuth, requireAdmin, async (req, res) => {
  const regs = (await pool.query("SELECT * FROM member_registrations WHERE status = 'pending' ORDER BY created_at ASC")).rows;
  const files = regs.length ? (await pool.query("SELECT id, registration_id, label, original_name, mime_type FROM member_registration_files WHERE registration_id = ANY($1)", [regs.map((r) => r.id)])).rows : [];
  const team = (await pool.query("SELECT id, name, phone FROM team")).rows;
  const last10 = (v) => (v || "").replace(/\D/g, "").slice(-10);
  res.json(regs.map((r) => {
    const data = JSON.parse(r.data);
    const dup = team.find((m) => last10(m.phone) && last10(m.phone) === last10(data.phone));
    return { id: r.id, createdAt: r.created_at, data, duplicateOf: dup ? { id: dup.id, name: dup.name } : null,
      files: files.filter((f) => f.registration_id === r.id).map((f) => ({ ...f, url: `/api/member-registrations/${r.id}/file/${f.id}` })) };
  }));
});
app.get("/api/member-registrations/:id/file/:fid", requireAuth, requireAdmin, async (req, res) => {
  const d = (await pool.query("SELECT original_name, mime_type, file_data FROM member_registration_files WHERE id = $1 AND registration_id = $2", [req.params.fid, req.params.id])).rows[0];
  if (!d) return res.status(404).send("File not found");
  res.setHeader("Content-Type", d.mime_type || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.original_name)}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(d.file_data);
});
app.post("/api/member-registrations/:id/approve", requireAuth, requireAdmin, async (req, res) => {
  const reg = (await pool.query("SELECT * FROM member_registrations WHERE id = $1", [req.params.id])).rows[0];
  if (!reg) return res.status(404).json({ error: "This registration isn't there any more — it may have been rejected. If they were added already, they're in Team Manager → Artists." });
  // Tapped twice, or the first tap's answer never reached the phone: they're already in the team, so say so.
  if (reg.status === "approved") {
    const m = reg.team_id ? (await pool.query("SELECT id, name FROM team WHERE id = $1", [reg.team_id])).rows[0] : null;
    return res.json({ teamId: m ? m.id : null, name: m ? m.name : null, already: true });
  }
  const b = req.body || {};
  // The admin may correct any detail before approving; what they send replaces what was submitted.
  const d = JSON.parse(reg.data);
  const EDITABLE = { email: 120, dob: 12, gender: 12, emName: 80, emPhone: 20, instagram: 80, fee: 120, notes: 600, portfolio: 200 };
  for (const [k, max] of Object.entries(EDITABLE)) if (typeof b[k] === "string") d[k] = b[k].trim().slice(0, max);
  const name = (b.name || d.name || "").trim();
  if (!name) return res.status(400).json({ error: "Name is required" });
  const teamId = uuid();
  // Match existing spellings (case-insensitive) so the city/instrument filters group them correctly.
  const knownCities = (await pool.query("SELECT DISTINCT base_city AS c FROM team WHERE base_city IS NOT NULL")).rows.map((r) => r.c);
  const knownInst = [...new Set((await pool.query("SELECT instruments FROM team WHERE instruments IS NOT NULL")).rows.flatMap((r) => r.instruments.split(",").map((x) => x.trim()).filter(Boolean)))];
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
  const canon = (v, known) => { const n = norm(v); return known.find((k) => norm(k) === n) || String(v || "").trim(); };
  const INST_ALIAS = { drum: "drummer", drums: "drummer", vocal: "vocals", singer: "vocals", vocalist: "vocals", keys: "keyboard", keyboardist: "keyboard", guitarist: "guitar", "bass": "bass guitar", bassist: "bass guitar" };
  const canonInst = (v) => canon(INST_ALIAS[norm(v)] || v, knownInst);
  const instruments = [...new Set(String((b.role ?? d.role) || "").split(",").map((x) => x.trim()).filter(Boolean).map(canonInst))].join(", ");
  const regTeam = regTeamOf(b.team ?? d.team), social = regTeam === "social";
  const details = { legalName: d.name, dob: d.dob, gender: d.gender, emergencyName: d.emName, emergencyPhone: d.emPhone, instagram: d.instagram, feeExpectation: d.fee, ...(d.feeLocal ? { feeExpectationLocal: d.feeLocal } : {}), ...(d.feeOut ? { feeExpectationOutstation: d.feeOut } : {}), notes: d.notes, ...(regTeam !== "artist" && d.portfolio ? { portfolio: d.portfolio } : {}), ...(social ? { salaryExpectation: d.fee } : {}) };
  const notes = [d.fee ? `${social ? "Salary expectation" : "Fee expectation"}: ${d.fee}` : "", d.instagram ? `Instagram: ${d.instagram}` : "", regTeam !== "artist" && d.portfolio ? `Portfolio: ${d.portfolio}` : "", d.notes || ""].filter(Boolean).join(" \u00b7 ");
  const feeOk = !social && canSeeMoney(req.user);
  const lf = feeOk ? cleanFee(b.localFee) : null, of = feeOk ? cleanFee(b.outstationFee) : null;
  // All in one go: either they're added with their documents and the registration is closed, or nothing changes.
  const db = await pool.connect();
  try {
  await db.query("BEGIN");
  // Locks the registration, so two taps at once can't add the person twice.
  const still = (await db.query("SELECT status FROM member_registrations WHERE id = $1 FOR UPDATE", [reg.id])).rows[0];
  if (!still || still.status !== "pending") { await db.query("ROLLBACK"); return res.json({ teamId: null, already: true }); }
  await db.query(`INSERT INTO team (id, name, role, phone, email, specialty, base_city, reg_details, kind, instruments, notes, local_fee, outstation_fee)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$11,$9,$10,$12,$13)`,
    [teamId, name, instruments || (social ? "Employee" : regTeam === "support" ? "Support team" : "Musician"), (b.phone ?? d.phone) || null, d.email || null, instruments || null,
     canon((b.baseCity ?? d.city) || "", knownCities) || null, JSON.stringify(details), instruments || null, notes || null, social ? "social" : regTeam === "support" ? "support" : "freelance", lf ?? null, of ?? null]);
  const drop = new Set(Array.isArray(b.dropFiles) ? b.dropFiles.map(String) : []);
  // Documents are copied inside the database (no file bytes pass through the app), which keeps this quick.
  const keepIds = (await db.query("SELECT id FROM member_registration_files WHERE registration_id = $1", [reg.id])).rows.map((r) => r.id).filter((id) => !drop.has(id));
  for (const fid of keepIds) {
    await db.query(`INSERT INTO team_id_docs (id, team_id, label, original_name, mime_type, file_data, uploaded_at)
      SELECT $1, $2, label, original_name, mime_type, file_data, $3 FROM member_registration_files WHERE id = $4`, [uuid(), teamId, new Date().toISOString(), fid]);
  }
  await db.query("DELETE FROM member_registration_files WHERE registration_id = $1", [reg.id]);
  await db.query("UPDATE member_registrations SET status = 'approved', team_id = $1 WHERE id = $2", [teamId, reg.id]);
  await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    console.error("Registration approve failed:", err);
    return res.status(500).json({ error: "Couldn't add them — nothing was changed. Please try again." });
  } finally { db.release(); }
  logActivity(req, `${REG_TEAMS[regTeam]} registration approved into Team: ${name}`, null);
  // Answer straight away; the welcome email goes out after (it can be slow, and the phone shouldn't wait for it).
  res.json({ teamId, name, emailed: b.notify !== false && !!String(d.email || "").trim() });
  if (b.notify !== false) sendRegistrationEmail("approved", { ...d, name, role: instruments || d.role }, { category: REG_TEAMS[regTeam] }).catch((e) => console.error("Registration email failed:", e.message));
});
app.post("/api/member-registrations/:id/reject", requireAuth, requireAdmin, async (req, res) => {
  const reg = (await pool.query("SELECT data FROM member_registrations WHERE id = $1 AND status = 'pending'", [req.params.id])).rows[0];
  await pool.query("DELETE FROM member_registrations WHERE id = $1 AND status = 'pending'", [req.params.id]);
  let emailed = false;
  if (reg && req.body?.notify !== false) { const d = JSON.parse(reg.data); emailed = await sendRegistrationEmail("rejected", d).catch((e) => { console.error("Registration email failed:", e.message); return false; }); }
  res.json({ ok: true, emailed: !!emailed });
});
// Emails to someone who registered: accepted / not taken forward. Wording is editable in Settings → Messages.
const REG_EMAIL_DEFAULTS = {
  reg_approved_email: "Hi {name},\n\nThank you for registering with Together, Out Loud. We're happy to tell you that your registration as {category} ({role}) has been accepted, and you're now part of our team.\n\nWe'll get in touch when there's an event for you. You'll also get an email here whenever we add you to an event or plan your travel.\n\nWarm regards,\nTeam TOL\nTogether, Out Loud",
  reg_rejected_email: "Hi {name},\n\nThank you for your interest in Together, Out Loud and for taking the time to register.\n\nAfter going through it, we're not able to take your registration forward right now. This isn't a reflection of your work, and we'd be glad to hear from you again in the future.\n\nWishing you all the very best,\nTeam TOL\nTogether, Out Loud",
};
async function sendRegistrationEmail(kind, d, extra = {}) {
  const key = kind === "approved" ? "reg_approved_email" : "reg_rejected_email";
  const row = (await pool.query("SELECT template FROM message_templates WHERE key = $1", [key])).rows[0];
  const vars = { name: String(d.name || "").trim().split(/\s+/)[0] || "there", fullName: d.name || "", role: d.role || "", category: extra.category || REG_TEAMS[regTeamOf(d.team)] || "Artist" };
  const text = (row && row.template ? row.template : REG_EMAIL_DEFAULTS[key]).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  return sendOutsideEmail({ to: String(d.email || "").trim(), subject: kind === "approved" ? "Welcome to Together, Out Loud — registration accepted" : "Your registration with Together, Out Loud", text });
}

// ---------- Personalised event cards (link preview for confirmation messages) ----------
// WhatsApp can't open a specific chat AND attach an image, so the card is hosted at
// an unguessable link; WhatsApp turns that link into a rich preview (the wide image).
const cardUpload = upload.fields([{ name: "portrait", maxCount: 1 }, { name: "wide", maxCount: 1 }]);
app.post("/api/event-cards", requireAuth, requireAnySection(["leads"]), cardUpload, async (req, res) => {
  const portrait = req.files?.portrait?.[0], wide = req.files?.wide?.[0];
  if (!portrait || !wide) return res.status(400).json({ error: "Card images missing" });
  if (![portrait, wide].every((f) => /^image\/(png|jpeg)$/i.test(f.mimetype))) return res.status(400).json({ error: "Card must be an image" });
  const token = crypto.randomBytes(16).toString("base64url");
  await pool.query("INSERT INTO event_cards (token, portrait, wide, title, description, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
    [token, portrait.buffer, wide.buffer, String(req.body.title || "").slice(0, 120), String(req.body.description || "").slice(0, 240), new Date().toISOString()]);
  res.status(201).json({ token });
});
app.get("/card/:token/:which(portrait|wide).png", async (req, res) => {
  const row = (await pool.query(`SELECT ${req.params.which} AS img FROM event_cards WHERE token = $1`, [req.params.token])).rows[0];
  if (!row || !row.img) return res.status(404).send("Not found");
  res.setHeader("Content-Type", row.img[0] === 0xff ? "image/jpeg" : "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(row.img);
});
app.get("/card/:token", async (req, res) => {
  const row = (await pool.query("SELECT title, description FROM event_cards WHERE token = $1", [req.params.token])).rows[0];
  if (!row) return res.status(404).send("Not found");
  const host = `https://${req.headers["x-forwarded-host"] || req.get("host")}`;
  const t = encodeURIComponent(req.params.token);
  const img = `${host}/card/${t}/wide.png`;
  res.setHeader("Cache-Control", "no-store");
  res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(row.title)} — Together, Out Loud</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="Together, Out Loud"><meta property="og:title" content="${escHtml(row.title)}"><meta property="og:description" content="${escHtml(row.description)}">
<meta property="og:image" content="${img}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="${host}/card/${t}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${img}">
<style>body{margin:0;background:#FBF6EC;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}body{flex-direction:column;gap:14px;font-family:Georgia,serif}img{max-width:100%;max-height:84vh;border-radius:14px;box-shadow:0 8px 30px rgba(60,40,20,.18)}.f{font-size:14px;color:#7a5a3a}.f a{color:#C1602B;text-decoration:none;margin:0 6px}</style></head>
<body><img src="${host}/card/${t}/portrait.png" alt="${escHtml(row.title)}"><div class="f"><a href="https://www.instagram.com/togetheroutloudclub">Instagram</a>·<a href="https://www.togetheroutloud.in">togetheroutloud.in</a></div></body></html>`);
});

// ---------- Stage introduction ----------
// What the host or emcee announces before we come on stage. No client details on it, so one link per experience.
async function stageIntroText(eventType) {
  const own = { shraddhanjali: "stage_intro_shraddhanjali", pheras: "stage_intro_pheras", satsang: "stage_intro_satsang" };
  const row = (await pool.query("SELECT template FROM message_templates WHERE key = $1", [own[eventType] || "stage_intro"])).rows[0];
  const experience = eventType === "jam_pheras_both" ? "Bhajan Jamming and Musical Pheras" : (PACKAGES.find((p) => p.id === eventType)?.name || "a live musical experience");
  if (!row || !row.template) return null; // a draft until an admin reads it and presses Save in Settings
  return row.template.replace(/\{experience\}/g, () => experience);
}
app.get(["/stage-intro", "/stage-intro/:type"], async (req, res) => {
  const text = await stageIntroText(String(req.params.type || ""));
  if (!text) return res.status(404).send("Not available yet.");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Stage introduction — Together, Out Loud</title>
<style>body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:22px 18px}.w{max-width:640px;margin:0 auto}h1{font-size:22px;margin:0 0 6px}.m{color:#7A6A58;font-size:14px}.t{background:#fff;border:1px solid #E9DFCF;border-radius:12px;padding:18px;margin:16px 0;font-size:21px;line-height:1.55;white-space:pre-wrap}button{background:#C1602B;color:#fff;border:0;border-radius:10px;padding:11px 18px;font:inherit;font-size:16px;margin-right:8px;cursor:pointer}@media print{button,.m{display:none}body{background:#fff}.t{border:0;padding:0}}</style></head>
<body><div class="w"><h1>Stage introduction — Together, Out Loud</h1><div class="m">Please have your host or emcee read this aloud just before we come on stage.</div>
<div class="t" id="t">${escHtml(text)}</div><button id="c">Copy text</button><button id="p">Print</button></div>
<script>document.getElementById("c").onclick=function(){var b=this;navigator.clipboard.writeText(document.getElementById("t").textContent).then(function(){b.textContent="Copied ✓"},function(){b.textContent="Press and hold the text to copy"})};document.getElementById("p").onclick=function(){window.print()};</script></body></html>`);
});

// ---------- Dashboard ----------
// ---------- Message templates — self-service wording for Follow-up / Tentative / Confirmed / Document-share messages ----------
app.get("/api/message-templates", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT key, template FROM message_templates");
  const map = {};
  rows.forEach((r) => (map[r.key] = r.template));
  // Pricing matrix and bank/UPI details are commercial — only for people who quote or handle money.
  if (!userHasSection(req.user, "leads") && !userHasSection(req.user, "quotation") && !canSeeMoney(req.user)) {
    ["pricing_matrix", "rate_card", "bank_details", "bank_qr_document_id"].forEach((k) => delete map[k]);
    // Support roles: they keep the names (for grouping the lineup) but not what the client is charged.
    if (map.support_roles) { try { map.support_roles = JSON.stringify(JSON.parse(map.support_roles).map((r) => ({ name: r.name, quote: r.quote, auto: r.auto, fee: 0 }))); } catch (e) { delete map.support_roles; } }
  }
  res.json(map);
});

app.patch("/api/message-templates/:key", requireAuth, requireAdmin, async (req, res) => {
  const { template } = req.body;
  if (typeof template !== "string" || !template.trim()) return res.status(400).json({ error: "Template text is required" });
  await pool.query(`
    INSERT INTO message_templates (key, template, updated_at) VALUES ($1, $2, $3)
    ON CONFLICT (key) DO UPDATE SET template = $2, updated_at = $3
  `, [req.params.key, template, new Date().toISOString()]);
  res.json({ key: req.params.key, template });
});

app.get("/api/activity", requireAuth, requireAdmin, async (req, res) => {
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const { rows } = await pool.query(
    "SELECT * FROM activity_log WHERE created_at >= $1 ORDER BY created_at DESC",
    [startOfToday.toISOString()]
  );
  res.json(rows);
});

// Full, read-only activity history (no delete) — a genuine audit trail as
// opposed to the dashboard's "Today's activity" widget, which is meant to be
// clearable like a to-do list. Capped at 300 rows, newest first.
app.get("/api/activity/history", requireAuth, requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM activity_log ORDER BY created_at DESC LIMIT 300");
  res.json(rows);
});

app.delete("/api/activity/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM activity_log WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

app.delete("/api/activity", requireAuth, requireAdmin, async (req, res) => {
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  await pool.query("DELETE FROM activity_log WHERE created_at >= $1", [startOfToday.toISOString()]);
  res.status(204).end();
});

// ---------- Sticky note — personal, per-login scratchpad on the Dashboard ----------
app.get("/api/my/sticky-note", requireAuth, async (req, res) => {
  const row = (await pool.query("SELECT content FROM sticky_notes WHERE user_id = $1", [req.user.id])).rows[0];
  res.json({ content: row?.content || "" });
});

app.put("/api/my/sticky-note", requireAuth, async (req, res) => {
  const { content } = req.body;
  await pool.query(`
    INSERT INTO sticky_notes (user_id, content, updated_at)
    VALUES ($1, $2, $3)
    ON CONFLICT (user_id) DO UPDATE SET content = $2, updated_at = $3
  `, [req.user.id, content || "", new Date().toISOString()]);
  res.json({ ok: true });
});

// ---------- To-dos — personal, on the Today screen; every route only touches the signed-in person's own ----------
const todoDate = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : null);
app.get("/api/my/todos", requireAuth, async (req, res) => {
  const since = new Date(Date.now() - 86400e3).toISOString(); // ticked ones stay a day, so a slip can be undone
  res.json((await pool.query("SELECT id, title, due_date, done_at FROM todos WHERE user_id = $1 AND (done_at IS NULL OR done_at > $2) ORDER BY due_date ASC NULLS LAST, created_at ASC", [req.user.id, since])).rows);
});
// Adds one or more. `fromNote`: these lines came from the sticky note, and leave it in the same step.
app.post("/api/my/todos", requireAuth, async (req, res) => {
  const items = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 100)
    .map((i) => ({ title: String(i?.title || "").trim().slice(0, 300), due: todoDate(i?.dueDate) })).filter((i) => i.title);
  if (!items.length) return res.status(400).json({ error: "Write what needs doing first." });
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const now = Date.now();
    for (const [n, i] of items.entries()) await db.query("INSERT INTO todos (id, user_id, title, due_date, created_at) VALUES ($1, $2, $3, $4, $5)", [uuid(), req.user.id, i.title, i.due, new Date(now + n).toISOString()]);
    if (Array.isArray(req.body.fromNote) && req.body.fromNote.length) {
      const note = (await db.query("SELECT content FROM sticky_notes WHERE user_id = $1 FOR UPDATE", [req.user.id])).rows[0];
      const lines = String(note?.content || "").split("\n");
      req.body.fromNote.forEach((l) => { const at = lines.findIndex((x) => x.trim() === String(l).trim()); if (at >= 0) lines.splice(at, 1); });
      await db.query("UPDATE sticky_notes SET content = $2, updated_at = $3 WHERE user_id = $1", [req.user.id, lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), new Date().toISOString()]);
    }
    await db.query("COMMIT");
  } catch (err) { await db.query("ROLLBACK").catch(() => {}); throw err; } finally { db.release(); }
  res.status(201).json({ ok: true, added: items.length });
});
app.patch("/api/my/todos/:id", requireAuth, async (req, res) => {
  const b = req.body, set = [], vals = [req.params.id, req.user.id];
  const put = (col, val) => { vals.push(val); set.push(`${col} = $${vals.length}`); };
  if (b.title !== undefined) { const t = String(b.title).trim().slice(0, 300); if (!t) return res.status(400).json({ error: "Write what needs doing first." }); put("title", t); }
  if (b.dueDate !== undefined) put("due_date", todoDate(b.dueDate));
  if (b.done !== undefined) put("done_at", b.done ? new Date().toISOString() : null);
  if (!set.length) return res.status(400).json({ error: "Nothing to update" });
  const r = await pool.query(`UPDATE todos SET ${set.join(", ")} WHERE id = $1 AND user_id = $2`, vals);
  if (!r.rowCount) return res.status(404).json({ error: "That to-do is gone." });
  res.json({ ok: true });
});
app.delete("/api/my/todos/:id", requireAuth, async (req, res) => {
  await pool.query("DELETE FROM todos WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
  res.status(204).end();
});

// ---------- Tech rider (5 / 6 / 7 pcs) from the editable template in Settings → 🎛 Tech rider ----------
const riderDoc = require("./rider-doc");
const riderEvent = require("./rider-event");
const isEventRider = (data) => { try { return JSON.parse(data).v === 2; } catch (e) { return false; } };
async function riderTemplate() {
  let row = (await pool.query("SELECT template, updated_at FROM message_templates WHERE key = 'tech_rider_template'")).rows[0];
  // A saved template still asking for one stage size and 3 wedges for every band size: switch those lines to the per-size wording.
  if (row && riderDoc.RIDER_TEXT_UPDATES.some(([o]) => row.template.includes(JSON.stringify(o).slice(1, -1)))) {
    let t = row.template;
    for (const [o, n] of riderDoc.RIDER_TEXT_UPDATES) t = t.split(JSON.stringify(o).slice(1, -1)).join(JSON.stringify(n).slice(1, -1));
    try { JSON.parse(t); await pool.query("UPDATE message_templates SET template = $1 WHERE key = 'tech_rider_template'", [t]); row = { ...row, template: t }; } catch (e) { /* leave it */ }
  }
  if (row) { try { return { template: JSON.parse(row.template), isDefault: false, updatedAt: row.updated_at }; } catch (e) { /* fall back */ } }
  return { template: riderDoc.DEFAULT_TEMPLATE, isDefault: true, updatedAt: null };
}
app.get("/api/tech-rider-template", requireAuth, requireAdmin, async (req, res) => {
  const t = await riderTemplate();
  res.json({ ...t, placeholders: riderDoc.PLACEHOLDERS, sizes: riderDoc.SIZES });
});
app.put("/api/tech-rider-template", requireAuth, requireAdmin, async (req, res) => {
  let tpl;
  try { tpl = riderDoc.cleanTemplate(req.body && req.body.template); } catch (e) { return res.status(400).json({ error: e.message }); }
  const now = new Date().toISOString();
  await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('tech_rider_template', $1, $2)
    ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2`, [JSON.stringify(tpl), now]);
  logActivity(req, "Tech rider template updated");
  res.json({ template: tpl, isDefault: false, updatedAt: now });
});
app.delete("/api/tech-rider-template", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM message_templates WHERE key = 'tech_rider_template'");
  logActivity(req, "Tech rider template reset to the standard one");
  res.json({ template: riderDoc.DEFAULT_TEMPLATE, isDefault: true, updatedAt: null });
});
// Preview of unsaved changes from the editor (admin only).
app.post("/api/tech-rider-template/preview/:pcs", requireAuth, requireAdmin, async (req, res) => {
  let tpl;
  try { tpl = riderDoc.cleanTemplate(req.body && req.body.template); } catch (e) { return res.status(400).send(e.message); }
  res.type("html").send(riderDoc.renderRiderPage(tpl, Number(req.params.pcs), { toolbar: false }));
});
// The rider itself: public (shared with organisers and sound vendors), nothing private in it.
app.get("/tech-rider/:pcs", async (req, res) => {
  const n = Number(req.params.pcs);
  if (!riderEvent.STANDARD[n]) return res.redirect("/tech-rider/7");
  const { template } = await riderTemplate();
  res.set("Cache-Control", "no-cache").type("html").send(riderDoc.renderRiderPage(template, n));
});

// ---------- Tech rider for one event (rider-event.js) — riders made in the old builder (rider.js) still open from their links ----------
const riderLib = require("./rider");
const canBuildRider = (user) => userHasSection(user, "leads") && !isScopedManager(user);
const riderEventLine = (lead) => ({ date: lead && lead.date ? new Date(lead.date + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "", place: lead ? [lead.venue, lead.city].filter(Boolean).join(", ").slice(0, 160) : "" });
app.post("/api/tech-rider/preview", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const data = riderEvent.clean(req.body && req.body.data), problem = riderEvent.problem(data), pcs = data.players.length + data.custom.length;
  const lead = req.body && req.body.leadId ? (await pool.query("SELECT date, city, venue FROM leads WHERE id = $1", [req.body.leadId])).rows[0] : null;
  res.json({ pcs, problem, html: problem ? "" : riderDoc.renderEventRider((await riderTemplate()).template, data, riderEventLine(lead), { toolbar: false }) });
});
// Ready riders with their own title (e.g. "Musical Pheras"), made once: sent on their own, or picked as the start of an event's rider.
async function riderSets() {
  const row = (await pool.query("SELECT template FROM message_templates WHERE key = 'rider_sets'")).rows[0];
  try { const l = JSON.parse(row.template); return Array.isArray(l) ? l : []; } catch (e) { return []; }
}
const saveRiderSets = (list) => pool.query("INSERT INTO message_templates (key, template, updated_at) VALUES ('rider_sets', $1, $2) ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2", [JSON.stringify(list), new Date().toISOString()]);
app.get("/api/rider-sets", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  res.json({ sets: await riderSets(), players: riderEvent.PLAYERS.map((p) => ({ id: p.id, label: p.label })), standard: riderEvent.standardData(5).players });
});
app.post("/api/rider-sets", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const data = { ...riderEvent.clean(req.body && req.body.data), loadIn: "", soundcheck: "", showTime: "" }, problem = riderEvent.problem(data);
  if (!data.title) return res.status(400).json({ error: "Give the rider a title, e.g. Musical Pheras." });
  if (problem) return res.status(400).json({ error: problem });
  const list = await riderSets(), id = req.body.id || null, twin = list.find((x) => x.id !== id && x.data.title.toLowerCase() === data.title.toLowerCase());
  if (twin) return res.status(400).json({ error: `You already have a ready rider called "${twin.data.title}". Use another title, or edit that one in Settings → 🎛 Tech rider.` });
  let set = list.find((x) => x.id === id);
  if (id && !set) return res.status(404).json({ error: "That rider was deleted" });
  if (set) set.data = data;
  else { if (list.length >= 30) return res.status(400).json({ error: "That's 30 ready riders. Please delete one first." }); set = { id: uuid(), token: crypto.randomBytes(18).toString("base64url"), data }; list.push(set); }
  await saveRiderSets(list);
  logActivity(req, `Ready tech rider "${data.title}" ${id ? "updated" : "created"}`);
  res.json(set);
});
app.delete("/api/rider-sets/:id", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const list = await riderSets(), set = list.find((x) => x.id === req.params.id);
  if (set) { await saveRiderSets(list.filter((x) => x !== set)); logActivity(req, `Ready tech rider "${set.data.title}" deleted`); }
  res.json({ ok: true });
});
app.get("/api/leads/:id/tech-rider", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const lead = (await pool.query("SELECT pcs FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const sets = await riderSets();
  const row = (await pool.query("SELECT token, data, updated_at FROM tech_riders WHERE lead_id = $1", [req.params.id])).rows[0];
  const old = !!row && !isEventRider(row.data);
  res.json({ sets, token: row?.token || null, old, updatedAt: row?.updated_at || null, data: !row ? null : old ? riderEvent.fromOld(riderLib.sanitize(JSON.parse(row.data))) : riderEvent.clean(JSON.parse(row.data)),
    players: riderEvent.PLAYERS.map((p) => ({ id: p.id, label: p.label })), standard: riderEvent.standardData(lead.pcs).players });
});
app.put("/api/leads/:id/tech-rider", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  const lead = (await pool.query("SELECT id, name FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  const data = riderEvent.clean(req.body && req.body.data), problem = riderEvent.problem(data);
  if (problem) return res.status(400).json({ error: problem });
  const now = new Date().toISOString();
  const existing = (await pool.query("SELECT token FROM tech_riders WHERE lead_id = $1", [lead.id])).rows[0];
  const token = existing?.token || crypto.randomBytes(18).toString("base64url");
  await pool.query(`INSERT INTO tech_riders (id, lead_id, token, data, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$5)
    ON CONFLICT (lead_id) DO UPDATE SET data = $4, updated_at = $5`, [uuid(), lead.id, token, JSON.stringify(data), now]);
  logActivity(req, `Tech rider ${existing ? "updated" : "created"} for ${lead.name} (${data.players.length + data.custom.length} pcs)`, lead.id);
  res.json({ token });
});
app.delete("/api/leads/:id/tech-rider", requireAuth, async (req, res) => {
  if (!canBuildRider(req.user)) return res.status(403).json({ error: "You don't have access to leads" });
  await pool.query("DELETE FROM tech_riders WHERE lead_id = $1", [req.params.id]);
  res.status(204).end();
});
app.get("/rider/:token", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const row = (await pool.query("SELECT lead_id, data FROM tech_riders WHERE token = $1", [req.params.token])).rows[0];
  const set = row ? null : (await riderSets()).find((x) => x.token === req.params.token);
  if (set) return res.send(riderDoc.renderEventRider((await riderTemplate()).template, set.data));
  if (!row) return res.status(404).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:Georgia,serif;padding:24px;background:#FBF6EC;color:#3A2A1A"><h2>This rider link is no longer available</h2><p>Please ask Together, Out Loud for a fresh link.</p></body>`);
  const lead = (await pool.query("SELECT name, date, city, venue, event_type, occasion FROM leads WHERE id = $1", [row.lead_id])).rows[0];
  if (isEventRider(row.data)) return res.send(riderDoc.renderEventRider((await riderTemplate()).template, JSON.parse(row.data), riderEventLine(lead)));
  res.send(riderLib.renderRiderPage({ lead: lead || {}, data: riderLib.sanitize(JSON.parse(row.data)) }));
});

// ---------- Note for Admin — a living note on a team member's dashboard; the admin can reply under it ----------
async function noteReplies(userId) {
  return (await pool.query("SELECT id, from_admin, author_name, body, created_at FROM admin_note_replies WHERE user_id = $1 ORDER BY created_at ASC", [userId])).rows;
}
app.get("/api/my/admin-note", requireAuth, async (req, res) => {
  const row = (await pool.query("SELECT content, updated_at FROM admin_notes WHERE user_id = $1", [req.user.id])).rows[0];
  res.json({ content: row?.content || "", updatedAt: row?.updated_at || null, replies: await noteReplies(req.user.id) });
});
app.put("/api/my/admin-note", requireAuth, async (req, res) => {
  const content = String((req.body || {}).content || "").slice(0, 5000);
  await pool.query(`INSERT INTO admin_notes (user_id, content, updated_at) VALUES ($1,$2,$3)
    ON CONFLICT (user_id) DO UPDATE SET content = $2, updated_at = $3`, [req.user.id, content, new Date().toISOString()]);
  res.json({ ok: true });
});
// A reply under the note — from the team member (here) or from the admin (below).
app.post("/api/my/admin-note/replies", requireAuth, async (req, res) => {
  if (req.user.access_level === "admin") return res.status(400).json({ error: "Reply from the admin dashboard." });
  const body = String((req.body || {}).body || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "Reply can't be empty" });
  const who = await actorName(req.user), now = new Date().toISOString();
  await pool.query("INSERT INTO admin_note_replies (id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,false,$3,$4,$5)", [uuid(), req.user.id, who, body, now]);
  await pool.query("UPDATE admin_notes SET updated_at = $2 WHERE user_id = $1", [req.user.id, now]);
  await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
    [uuid(), `📝 ${escHtml(who)} replied on their note: "${escHtml(body.length > 100 ? body.slice(0, 100) + "…" : body)}"`, now]);
  res.status(201).json({ replies: await noteReplies(req.user.id) });
});
app.get("/api/admin/team-notes", requireAuth, requireAdmin, async (req, res) => {
  const rows = (await pool.query(`
    SELECT n.user_id, n.content, n.updated_at, u.username, t.name
    FROM admin_notes n JOIN users u ON u.id = n.user_id LEFT JOIN team t ON t.id = u.team_id
    WHERE TRIM(COALESCE(n.content, '')) <> '' ORDER BY n.updated_at DESC`)).rows;
  const reps = (await pool.query("SELECT user_id, id, from_admin, author_name, body, created_at FROM admin_note_replies WHERE user_id = ANY($1) ORDER BY created_at ASC", [rows.map((r) => r.user_id)])).rows;
  res.json(rows.map((r) => ({ userId: r.user_id, name: r.name || r.username, content: r.content, updatedAt: r.updated_at, replies: reps.filter((x) => x.user_id === r.user_id) })));
});
// Clear a note and everything under it — the team member their own, the admin anyone's.
async function clearAdminNote(userId) {
  await pool.query("DELETE FROM admin_note_replies WHERE user_id = $1", [userId]);
  await pool.query("UPDATE admin_notes SET content = '', updated_at = $2 WHERE user_id = $1", [userId, new Date().toISOString()]);
}
app.delete("/api/my/admin-note", requireAuth, async (req, res) => { await clearAdminNote(req.user.id); res.json({ ok: true }); });
app.delete("/api/admin/team-notes/:userId", requireAuth, requireAdmin, async (req, res) => { await clearAdminNote(req.params.userId); res.json({ ok: true }); });
app.post("/api/admin/team-notes/:userId/reply", requireAuth, requireAdmin, async (req, res) => {
  const u = (await pool.query("SELECT id, team_id FROM users WHERE id = $1", [req.params.userId])).rows[0];
  if (!u) return res.status(404).json({ error: "Not found" });
  const body = String((req.body || {}).body || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "Reply can't be empty" });
  const who = await actorName(req.user), now = new Date().toISOString();
  await pool.query("INSERT INTO admin_note_replies (id, user_id, from_admin, author_name, body, created_at) VALUES ($1,$2,true,$3,$4,$5)", [uuid(), u.id, who, body, now]);
  if (u.team_id) addTeamNotification(u.team_id, `📝 ${who} replied to your note: "${body.length > 120 ? body.slice(0, 120) + "…" : body}"`, now).catch(() => {});
  res.status(201).json({ replies: await noteReplies(u.id) });
});

// ---------- My revenue — a team member's OWN fees only, past and upcoming ----------
// Never exposes anyone else's fee or any client payment. "Received" counts when the admin has
// marked it paid OR the member has confirmed receipt themselves.
const FEE_HEAD = "Artist fee — %";
app.get("/api/my/revenue", requireAuth, async (req, res) => {
  if (!req.user.team_id) return res.json({ items: [] });
  const { rows } = await pool.query(`
    SELECT ea.id AS assignment_id, ea.status, l.id AS lead_id, l.name AS lead_name, l.venue, l.date, l.city, l.stage, l.occasion,
      ex.id AS expense_id, ex.amount, ex.paid, ex.member_received, ex.member_received_at, ex.payment_date, ex.payment_mode
    FROM event_assignments ea
    JOIN leads l ON l.id = ea.lead_id
    LEFT JOIN LATERAL (
      SELECT * FROM expenses e WHERE e.lead_id = ea.lead_id AND e.team_id = ea.team_id AND e.head LIKE $2 AND e.approved = 1
      ORDER BY e.created_at ASC LIMIT 1) ex ON TRUE
    WHERE ea.team_id = $1 AND ea.status <> 'declined' AND l.stage IN ('Confirmed','Completed')
    ORDER BY l.date ASC`, [req.user.team_id, FEE_HEAD]);
  res.json({ items: rows.map((r) => ({ ...r, lead_name: placeOf({ venue: r.venue, city: r.city }), received: !!(r.paid || r.member_received) })) });
});
app.post("/api/my/revenue/:expenseId/received", requireAuth, async (req, res) => {
  const ex = (await pool.query("SELECT * FROM expenses WHERE id = $1", [req.params.expenseId])).rows[0];
  if (!ex || !req.user.team_id || ex.team_id !== req.user.team_id || !String(ex.head).startsWith("Artist fee — ")) {
    return res.status(404).json({ error: "Not found" });
  }
  if (ex.paid) return res.json({ ok: true, alreadyPaid: true });
  const on = !!(req.body || {}).received;
  await pool.query("UPDATE expenses SET member_received = $1, member_received_at = $2 WHERE id = $3",
    [on ? 1 : 0, on ? new Date().toISOString() : null, ex.id]);
  res.json({ ok: true });
  if (on) {
    try {
      const lead = (await pool.query("SELECT name, date FROM leads WHERE id = $1", [ex.lead_id])).rows[0];
      const member = (await pool.query("SELECT name FROM team WHERE id = $1", [ex.team_id])).rows[0];
      if (lead && member) {
        await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)",
          [uuid(), `💰 ${escHtml(member.name)} marked their fee received for ${escHtml(lead.name)} (${escHtml(lead.date)}) — ${ex.amount != null ? "₹" + Number(ex.amount).toLocaleString("en-IN") + " — " : ""}you haven't marked it paid yet. Please check Accounts.`, new Date().toISOString()]);
        await sendPushToAll("💰 Fee marked received", `${member.name} — ${lead.name} (${lead.date}). Not yet marked paid on your side.`, "/login", { adminOnly: true });
      }
    } catch (err) { console.error("revenue received notify failed (not fatal):", err.message); }
  }
});

// ---------- Private cash manager — strictly the logged-in user's own entries ----------
const CASH_KINDS = ["income", "expense", "investment", "savings"];
app.get("/api/my/cash", requireAuth, async (req, res) => {
  res.json((await pool.query("SELECT id, kind, title, amount, entry_date, notes FROM personal_cash WHERE user_id = $1 ORDER BY entry_date DESC, created_at DESC", [req.user.id])).rows);
});
app.post("/api/my/cash", requireAuth, async (req, res) => {
  const { kind, title, amount, date, notes } = req.body || {};
  const amt = Math.round(Number(amount));
  if (!CASH_KINDS.includes(kind)) return res.status(400).json({ error: "Pick a type" });
  if (!String(title || "").trim()) return res.status(400).json({ error: "Add a short title" });
  if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: "Enter an amount above 0" });
  const d = /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : todayIST();
  const id = uuid();
  await pool.query("INSERT INTO personal_cash (id, user_id, kind, title, amount, entry_date, notes, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [id, req.user.id, kind, String(title).trim().slice(0, 120), amt, d, String(notes || "").slice(0, 500) || null, new Date().toISOString()]);
  res.status(201).json({ id });
});
app.delete("/api/my/cash/:id", requireAuth, async (req, res) => {
  await pool.query("DELETE FROM personal_cash WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
  res.status(204).end();
});

app.get("/api/dashboard", requireAuth, async (req, res) => {
  const today = todayIST();
  const weekAhead = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  // No Leads access (e.g. a manager): no pipeline, no totals, no outstanding —
  // just their own upcoming events and tasks.
  if (!userHasSection(req.user, "leads") || isScopedManager(req.user)) {
    const mineIds = (userHasSection(req.user, "assign_team") && !isScopedManager(req.user)) ? null : await assignedLeadIdSet(req.user);
    const upcomingAll = (await pool.query(`SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed') AND date >= $1 ORDER BY date ASC`, [today])).rows
      .filter((l) => !mineIds || mineIds.has(l.id));
    const allTasks = (await pool.query(`SELECT * FROM tasks WHERE done = 0 AND (due_date <= $1 OR due_date IS NULL) ORDER BY due_date ASC LIMIT 8`, [weekAhead])).rows;
    return res.json({
      upcomingEvents: upcomingAll.slice(0, 5).map(restrictedLeadView),
      upcomingEventsCount: upcomingAll.length,
      pendingFollowUps: [],
      tasksDueSoon: userHasSection(req.user, "tasks") ? allTasks : allTasks.filter((t) => req.user.team_id && t.assigned_to === req.user.team_id),
      newLeadsCount: 0,
      tentativeBookings: [],
      interestedLeads: [],
      outstanding: 0,
      stageCounts: {},
    });
  }

  const [upcomingRes, upcomingCountRes, followUpsRes, accountsRes, paymentsRes, dueReimbursementRes, tasksRes, newLeadsRes, tentativeRes, interestedRes, stageCountsRes] = await Promise.all([
    pool.query(`SELECT * FROM leads WHERE stage IN ('Confirmed', 'Completed') AND date >= $1 ORDER BY date ASC LIMIT 5`, [today]),
    pool.query(`SELECT COUNT(*) AS c FROM leads WHERE stage IN ('Confirmed', 'Completed') AND date >= $1`, [today]),
    pool.query(`SELECT * FROM leads WHERE stage = 'Follow-up' AND (snooze_until IS NULL OR snooze_until <= $1) ORDER BY last_followup_at ASC NULLS FIRST, created_at ASC`, [today]),
    pool.query(`SELECT id, final_amount, quote_amount FROM leads WHERE stage IN ('Confirmed', 'Completed')`),
    // Fee payments only — see the matching comment in /api/leads. Reimbursement
    // money, once received, must stay out of this or Outstanding goes
    // negative by the reimbursed amount even though nothing is actually owed.
    pool.query(`SELECT COALESCE(SUM(p.amount), 0) AS total FROM payments p JOIN leads l ON l.id = p.lead_id WHERE p.status = 'received' AND p.type = 'payment' AND l.stage IN ('Confirmed', 'Completed')`),
    pool.query(`SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE type = 'client_reimbursement' AND status = 'due'`),
    pool.query(`SELECT * FROM tasks WHERE done = 0 AND (due_date <= $1 OR due_date IS NULL) ORDER BY due_date ASC LIMIT 8`, [weekAhead]),
    pool.query(`SELECT COUNT(DISTINCT COALESCE(combo_group_id, id)) AS c FROM leads WHERE stage = 'New'`),
    pool.query(`SELECT * FROM leads WHERE stage = 'Tentative' ORDER BY date ASC`),
    pool.query(`SELECT * FROM leads WHERE stage = 'Interested' ORDER BY date ASC`),
    // Powers the pipeline funnel on the dashboard — one query, grouped, rather
    // than five separate COUNT(*) calls for each stage.
    pool.query(`SELECT stage, COUNT(*) AS c FROM leads WHERE stage != 'Cancelled' GROUP BY stage`),
  ]);

  const totalQuoted = accountsRes.rows.reduce((s, l) => s + (l.final_amount || l.quote_amount || 0), 0);
  const totalReceived = Number(paymentsRes.rows[0].total);
  const totalReimbursementDue = Number(dueReimbursementRes.rows[0].total);
  const stageCounts = {};
  stageCountsRes.rows.forEach((r) => { stageCounts[r.stage] = Number(r.c); });

  const money = canSeeMoney(req.user);
  const sm = (rows) => rows.map((l) => stripLeadMoney(l, req.user));
  res.json({
    upcomingEvents: sm(upcomingRes.rows),
    upcomingEventsCount: Number(upcomingCountRes.rows[0].c),
    pendingFollowUps: sm(followUpsRes.rows),
    tasksDueSoon: tasksRes.rows,
    newLeadsCount: Number(newLeadsRes.rows[0].c),
    tentativeBookings: sm(tentativeRes.rows),
    interestedLeads: sm(interestedRes.rows),
    outstanding: money ? totalQuoted - totalReceived + totalReimbursementDue : 0,
    stageCounts,
  });
});

// Confirmed events move themselves to Completed once the event date has passed —
// runs at boot and every hour after. No cron infra needed for this volume of data.
async function autoCompletePastEvents() {
  try {
    // India's date, not UTC's, so an event moves to Completed at midnight IST rather than 5:30 AM.
    await pool.query(`UPDATE leads SET stage = 'Completed' WHERE stage = 'Confirmed' AND date < $1`, [todayIST()]);
  } catch (err) {
    console.error("autoCompletePastEvents failed:", err.message);
  }
}

// A lead that's still undecided (New/Follow-up/Interested — never actually
// booked) with an event date 2 days away or closer just isn't realistic to
// pull off anymore, so auto-close it as Not Interested rather than let it
// linger in the active pipeline. Deliberately excludes Tentative — that
// stage means a date is already provisionally held for them, so it needs a
// human call rather than a silent auto-close. Runs at boot and hourly.
// Evening-before reminder: from 5 pm India time the day before, each artist who accepted gets one note with where to be and when.
// A flag per assignment (app_flags) guarantees it is sent once, even across restarts.
async function sendDayBeforeReminders() {
  try {
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
    if (ist.getUTCHours() < Number(process.env.REMINDER_FROM_HOUR || 17)) return;
    const tomorrow = new Date(ist.getTime() + 86400000).toISOString().slice(0, 10);
    const { rows } = await pool.query(`
      SELECT ea.id AS aid, ea.team_id, l.id AS lead_id, l.date, l.venue, l.city, l.event_time, l.soundcheck_time
      FROM event_assignments ea JOIN leads l ON l.id = ea.lead_id
      WHERE l.date = $1 AND l.stage = 'Confirmed' AND ea.status = 'accepted'`, [tomorrow]);
    for (const r of rows) {
      const won = await pool.query("INSERT INTO app_flags (key, done_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key", [`remind:${r.aid}`, new Date().toISOString()]);
      if (!won.rows.length) continue;
      const bits = [r.soundcheck_time ? `Sound check ${fmt12(r.soundcheck_time)}` : "", r.event_time ? `Event ${fmt12(r.event_time)}` : ""].filter(Boolean).join(" · ");
      await addTeamNotification(r.team_id, `Tomorrow: ${await artistEventPhrase(r.lead_id)}.${bits ? " " + bits + "." : ""} Open the app for travel and details.`);
    }
  } catch (err) { console.error("sendDayBeforeReminders failed (not fatal):", err.message); }
}

// Closes enquiries that had all their follow-ups and stayed quiet for the last waiting time (Settings → Follow-up behavior).
async function closeQuietLeads() {
  try {
    const set = Object.fromEntries((await pool.query("SELECT key, template FROM message_templates WHERE key IN ('auto_close_after_followups','auto_close_followup_threshold')")).rows.map((r) => [r.key, r.template]));
    if (set.auto_close_after_followups !== undefined && set.auto_close_after_followups !== "true") return;
    const n = parseInt(set.auto_close_followup_threshold, 10), limit = Number.isInteger(n) && n > 0 ? n : 5, today = todayIST();
    const { rows } = await pool.query("SELECT * FROM leads WHERE stage IN ('New','Follow-up') AND COALESCE(followup_count,0) >= $1", [limit]);
    for (const l of rows.filter((x) => FollowPlan.shouldClose(x, limit, today))) {
      const note = `[Auto] Moved to Not Interested — ${l.followup_count} follow-ups sent with no response (as of ${today}).`;
      await pool.query("UPDATE leads SET stage = 'Not Interested', not_interested_reason = COALESCE(NULLIF(not_interested_reason,''), 'No response after follow-ups'), notes = $2 WHERE id = $1 AND stage IN ('New','Follow-up')", [l.id, l.notes ? `${note}\n${l.notes}` : note]);
      logActivity({ user: null }, `${l.name}: ${l.stage} → Not Interested (auto — no response after ${l.followup_count} follow-ups)`, l.id);
    }
  } catch (err) { console.error("closeQuietLeads failed:", err.message); }
}

// Second chance: writing again to a closed enquiry whose date is still free. The lead stays closed until they reply.
app.post("/api/leads/:id/second-chance", requireAuth, async (req, res) => {
  if (!userHasSection(req.user, "leads")) return res.status(403).json({ error: "You don't have access to leads" });
  const SET = { sent: "second_chance_at = $2, second_chance_count = COALESCE(second_chance_count,0) + 1", undo: "second_chance_count = GREATEST(COALESCE(second_chance_count,0) - 1, 0), second_chance_at = CASE WHEN COALESCE(second_chance_count,0) > 1 THEN second_chance_at END", off: "second_chance_off = 1", on: "second_chance_off = 0" }[req.body.action];
  if (!SET) return res.status(400).json({ error: "Nothing to update" });
  const lead = (await pool.query("SELECT * FROM leads WHERE id = $1", [req.params.id])).rows[0];
  if (!lead) return res.status(404).json({ error: "Lead not found" });
  if (lead.stage !== "Not Interested") return res.status(409).json({ error: "This enquiry is open again, so follow it up from Leads." });
  const { rows } = await pool.query(`UPDATE leads SET ${SET} WHERE (id = $1 OR (combo_group_id IS NOT NULL AND combo_group_id = (SELECT combo_group_id FROM leads WHERE id = $1))) AND stage = 'Not Interested' RETURNING id, second_chance_at, second_chance_count, second_chance_off`, req.body.action === "sent" ? [lead.id, new Date().toISOString()] : [lead.id]);
  if (req.body.action === "sent") logActivity(req, `Second-chance message sent to ${lead.name}`, lead.id);
  res.json({ leads: rows });
});

async function autoCloseNearDateLeads() {
  try {
    const cutoff = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const { rows } = await pool.query(
      `SELECT id, name, date, stage FROM leads WHERE stage IN ('New', 'Follow-up', 'Interested') AND date <= $1`,
      [cutoff]
    );
    for (const lead of rows) {
      const autoNote = `[Auto] Moved to Not Interested — event date (${lead.date}) is 2 days away or closer and it never progressed past ${lead.stage}.`;
      await pool.query(
        `UPDATE leads SET stage = 'Not Interested', not_interested_reason = COALESCE(not_interested_reason, 'Went cold — date passed without progress'), notes = CASE WHEN notes IS NULL OR notes = '' THEN $1 ELSE $1 || chr(10) || notes END WHERE id = $2`,
        [autoNote, lead.id]
      );
      logActivity({ user: null }, `${lead.name}: ${lead.stage} → Not Interested (auto — event date imminent, never confirmed)`, lead.id);
    }
  } catch (err) {
    console.error("autoCloseNearDateLeads failed:", err.message);
  }
}

// ---------- Daily data backup ----------
// A full export of every table, emailed to the admin so there's always an
// off-app copy of everything captured — not just leads, but payments,
// expenses, team, quotes, assignments, tasks, documents metadata, and the
// activity log. `users` is deliberately excluded (password hashes).
const BACKUP_TABLES = [
  ["Leads", "SELECT * FROM leads ORDER BY created_at DESC"],
  ["Payments", "SELECT * FROM payments ORDER BY payment_date DESC"],
  ["Expenses", "SELECT * FROM expenses ORDER BY created_at DESC"],
  ["Team", "SELECT * FROM team ORDER BY name ASC"],
  ["Quotes", "SELECT * FROM quotes ORDER BY created_at DESC"],
  ["EventAssignments", "SELECT * FROM event_assignments ORDER BY created_at DESC"],
  ["TempArtists", "SELECT * FROM temp_artists ORDER BY created_at DESC"],
  ["Tasks", "SELECT * FROM tasks ORDER BY created_at DESC"],
  ["Documents", "SELECT id, lead_id, original_name, notes, uploaded_at FROM documents ORDER BY uploaded_at DESC"],
  ["ActivityLog", "SELECT * FROM activity_log ORDER BY created_at DESC"],
  ["Announcements", "SELECT * FROM announcements ORDER BY created_at DESC"],
];

async function buildBackupWorkbook() {
  const wb = XLSX.utils.book_new();
  for (const [sheetName, query] of BACKUP_TABLES) {
    try {
      const { rows } = await pool.query(query);
      const ws = XLSX.utils.json_to_sheet(rows);
      XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
    } catch (err) {
      console.error(`Backup: failed to export ${sheetName}:`, err.message);
    }
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

function getMailTransport() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    // Railway's network can't route to some mail providers (e.g. Gmail) over
    // IPv6 -- every send was failing with ENETUNREACH until this was forced.
    family: 4,
  });
}

// Railway blocks outbound SMTP, so mail goes through Resend's HTTPS API when RESEND_API_KEY is set,
// with SMTP only as a fallback. Attachments: [{ filename, content: Buffer }].
async function sendMailSmart({ to, subject, text, attachments = [] }) {
  const errs = [];
  if (process.env.RESEND_API_KEY) {
    try {
      const r = await fetch(process.env.RESEND_API_URL || "https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: process.env.RESEND_FROM || "Together Out Loud <onboarding@resend.dev>",
          to: Array.isArray(to) ? to : [to], subject, text,
          attachments: attachments.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString("base64") })),
        }),
      });
      if (r.ok) return "resend";
      errs.push(`Resend: ${r.status} ${(await r.text()).slice(0, 200)}`);
    } catch (e) { errs.push(`Resend: ${e.message}`); }
  }
  const transport = getMailTransport();
  if (transport) {
    try {
      await transport.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text, attachments });
      return "smtp";
    } catch (e) { errs.push(`SMTP: ${e.message}`); }
  }
  throw new Error(errs.length ? errs.join(" | ") : "Email isn't configured (set RESEND_API_KEY, or SMTP_HOST/SMTP_USER/SMTP_PASS).");
}

async function sendNewLeadEmail(lead) {
  if (!process.env.RESEND_API_KEY && !getMailTransport()) return; // email not configured — the in-app notification still covers it
  const to = process.env.TEAM_NOTIFY_EMAIL || process.env.BACKUP_EMAIL || "togetheroutloudclub@gmail.com";
  const lines = [
    `Name: ${lead.name}`,
    lead.phone ? `Phone: ${lead.phone}` : null,
    lead.email ? `Email: ${lead.email}` : null,
    `Format: ${packageName(lead.event_type)}`,
    lead.city ? `City: ${lead.city}` : null,
    `Date wanted: ${lead.date}`,
    lead.occasion ? `Occasion: ${lead.occasion}` : null,
    lead.guest_range ? `Guests: ${lead.guest_range}` : null,
    lead.budget ? `Budget: ₹${Number(lead.budget).toLocaleString("en-IN")}` : null,
    lead.details ? `\nTheir notes: ${lead.details}` : null,
  ].filter(Boolean);
  await sendMailSmart({
    to,
    subject: `New query — ${lead.name} (${packageName(lead.event_type)})`,
    text: lines.join("\n"),
  });
}

async function sendBackupEmail(recipient) {
  const to = recipient || process.env.BACKUP_EMAIL || "togetheroutloudclub@gmail.com";
  if (!to) throw new Error("No recipient email configured.");
  const buffer = await buildBackupWorkbook();
  const today = todayIST();
  const attachments = [{ filename: `tol-backup-${today}.xlsx`, content: buffer }];
  // The complete, restorable copy (every table; uploaded files left out here to keep the email small).
  try {
    const full = await buildFullBackup(pool, { includeFiles: false });
    if (full.length < 15 * 1024 * 1024) attachments.push({ filename: `tol-full-backup-${today}.json.gz`, content: full });
  } catch (err) { console.error("Full backup attachment skipped:", err.message); }
  await sendMailSmart({
    to,
    subject: `Together, Out Loud — data backup (${today})`,
    text: "Attached: a spreadsheet of leads, payments, expenses, team, quotes, assignments, tasks and activity, plus the full restorable backup (.json.gz) with every table.",
    attachments,
  });
}

// Emailed EVERY DAY (checked hourly, sent after 10 PM IST so the day's work is in it). A flag in
// message_templates stops a double-send across restarts, and a failed attempt retries on the next hourly
// check. If a day's backup is still failing, the admin gets one in-app alert so it never fails silently.
async function runDailyBackupCheck() {
  try {
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
    const dayKey = ist.toISOString().slice(0, 10); // IST calendar day, "2026-10-23"
    if (ist.getUTCHours() < Number(process.env.BACKUP_HOUR_IST || 22)) return; // wait for 10 PM IST (override with BACKUP_HOUR_IST)
    const flag = (await pool.query("SELECT template FROM message_templates WHERE key = 'last_backup_sent_day'")).rows[0];
    if (flag?.template === dayKey) return; // already sent today
    try {
      await sendBackupEmail();
    } catch (err) {
      console.error("Daily backup failed (will retry next hour):", err.message);
      const warned = (await pool.query("SELECT template FROM message_templates WHERE key = 'backup_fail_warned_day'")).rows[0];
      if (warned?.template !== dayKey) {
        await pool.query("INSERT INTO admin_notifications (id, message, assignment_id, audience, created_at) VALUES ($1,$2,NULL,'admin',$3)", [uuid(), `\u26a0\ufe0f Today's data backup email didn't go out (${String(err.message).slice(0, 120)}). It will keep retrying every hour.`, new Date().toISOString()]).catch(() => {});
        await pool.query(`INSERT INTO message_templates (key, template, updated_at) VALUES ('backup_fail_warned_day', $1, $2) ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2`, [dayKey, new Date().toISOString()]);
      }
      return;
    }
    await pool.query(`
      INSERT INTO message_templates (key, template, updated_at) VALUES ('last_backup_sent_day', $1, $2)
      ON CONFLICT (key) DO UPDATE SET template = $1, updated_at = $2
    `, [dayKey, new Date().toISOString()]);
    console.log(`Daily backup emailed for ${dayKey}`);
  } catch (err) {
    console.error("Daily backup check failed:", err.message);
  }
}

app.get("/api/admin/backup", requireAuth, requireAdmin, async (req, res) => {
  try {
    const buffer = await buildBackupWorkbook();
    const today = todayIST();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="tol-backup-${today}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Everything, including uploaded files — restorable with scripts/restore-backup.js.
// The desktop auto-backup script has no browser login, so this one read-only route also accepts
// a long secret (BACKUP_TOKEN in Railway Variables) as "Authorization: Bearer <token>".
function backupTokenOrAdmin(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  const want = process.env.BACKUP_TOKEN || "";
  if (m && want.length >= 32) {
    const a = Buffer.from(m[1]), b = Buffer.from(want);
    if (a.length === b.length && require("crypto").timingSafeEqual(a, b)) return next();
    return res.status(401).json({ error: "Invalid backup token" });
  }
  return requireAuth(req, res, () => requireAdmin(req, res, next));
}
app.get("/api/admin/backup/full", backupTokenOrAdmin, async (req, res) => {
  try {
    const buffer = await buildFullBackup(pool, { includeFiles: true });
    const today = todayIST();
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="tol-full-backup-${today}.json.gz"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/admin/snapshots", requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, created_at, commit_sha, size_bytes FROM data_snapshots ORDER BY id DESC");
    res.json(rows);
  } catch { res.json([]); }
});
app.get("/api/admin/snapshots/:id/download", requireAuth, requireAdmin, async (req, res) => {
  const row = (await pool.query("SELECT created_at, data FROM data_snapshots WHERE id = $1", [req.params.id])).rows[0];
  if (!row) return res.status(404).json({ error: "Snapshot not found" });
  res.setHeader("Content-Type", "application/gzip");
  res.setHeader("Content-Disposition", `attachment; filename="tol-snapshot-${row.created_at.slice(0, 10)}-${req.params.id}.json.gz"`);
  res.send(row.data);
});

app.post("/api/admin/backup/email", requireAuth, requireAdmin, async (req, res) => {
  try {
    await sendBackupEmail(req.body?.email);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// Anything unmatched by an API route or a static file gets a branded 404
// instead of Express's bare "Cannot GET /..." — API paths still get JSON so
// client-side error handling isn't affected.
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found" });
  res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
});

// Any failure ends here: a plain message for the person, the details in the log.
app.use((err, req, res, next) => {
  const code = err.code === "LIMIT_FILE_SIZE" ? 413 : err.status && err.status < 500 ? err.status : err.code && /^LIMIT_/.test(err.code) ? 400 : 500;
  if (code >= 500) console.error(`${req.method} ${req.path} failed:`, err);
  if (res.headersSent) return next(err);
  const msg = code === 413 ? "That file is too big — the limit is 15 MB." : code >= 500 ? "Something went wrong on our side. Nothing was lost — please try again." : "That request couldn't be read.";
  if (req.path.startsWith("/api/") || req.method !== "GET") return res.status(code).json({ error: msg });
  res.status(code).send(msg);
});

const PORT = process.env.PORT || 3300;
ready.then(async () => {
  try { await loadPayDays(); } catch (err) { console.error("Pay days not loaded:", err.message); }
  sweepLeftoverFees().then((n) => n && console.log(`Removed ${n} leftover unpaid fee(s).`));
  setInterval(() => sweepLeftoverFees(), 60 * 60 * 1000);
  app.listen(PORT, () => console.log(`TOL workflow app running on http://localhost:${PORT}`));
  autoCompletePastEvents();
  setInterval(autoCompletePastEvents, 60 * 60 * 1000);
  autoCloseNearDateLeads();
  setInterval(autoCloseNearDateLeads, 60 * 60 * 1000);
  closeQuietLeads();
  setInterval(closeQuietLeads, 60 * 60 * 1000);
  watchHotDates();
  setInterval(watchHotDates, 60 * 60 * 1000);
  sendDayBeforeReminders();
  setInterval(sendDayBeforeReminders, 30 * 60 * 1000);
  upgradeOldTravelAlerts().catch((e) => console.error("Upgrading old travel alerts failed (not fatal):", e.message));
  sendTravelReminders();
  setInterval(sendTravelReminders, 30 * 60 * 1000);
  sendContentReminders();
  setInterval(sendContentReminders, 30 * 60 * 1000);
  setInterval(() => runCheckinWatch().catch((err) => console.error("Check-in watch failed (not fatal):", err.message)), 10 * 60 * 1000);
  // One-time catch-up: revisions saved before "apply to already-assigned events" existed only changed the suggested
  // rate. Apply them once to unpaid fees of events on/after each artist's earliest revision date.
  (async () => {
    try {
      const done = (await pool.query("SELECT 1 FROM app_flags WHERE key = 'fee_revisions_catchup'")).rows[0];
      if (done) return;
      const revs = (await pool.query("SELECT team_id, MIN(effective_from) AS d FROM team_fee_history WHERE COALESCE(note,'') <> 'Original rate' AND effective_from <> '1970-01-01' GROUP BY team_id")).rows;
      for (const r of revs) {
        const out = await applyRateToAssignedEvents(r.team_id, r.d);
        if (out.updated.length) console.log(`Fee catch-up: ${r.team_id} → ${out.updated.length} event(s) updated`);
      }
      await pool.query("INSERT INTO app_flags (key, done_at) VALUES ('fee_revisions_catchup', $1) ON CONFLICT DO NOTHING", [new Date().toISOString()]);
    } catch (err) { console.error("Fee catch-up failed (not fatal):", err.message); }
  })();
  syncAllFees();
  setInterval(syncAllFees, 60 * 60 * 1000);
  runDailyBackupCheck();
  setInterval(runDailyBackupCheck, 60 * 60 * 1000);
  // Pre-warm the map's geocode cache in the background right after startup,
  // rather than waiting for the first visitor to trigger it. A cold cache
  // (e.g. right after a migration clears it) can take 20-30s+ to resolve
  // serially against Nominatim's rate limit — long enough that a visitor's
  // browser gives up before it finishes, and the map silently never
  // appears even though the data resolves fine moments later.
  buildEventLocationsData()
    .then((data) => { eventLocationsCache = { data, fetchedAt: Date.now() }; })
    .catch((err) => console.error("Startup map cache warm-up failed (will retry on first request):", err.message));
});
