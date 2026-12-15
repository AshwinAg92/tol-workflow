# Together, Out Loud (TOL) — CRM + website

Node/Express + PostgreSQL app with a vanilla-JS single-page CRM and the public marketing site.
Live at https://www.togetheroutloud.in · repo `AshwinAg92/tol-workflow` (branch `main`).
(README.md still describes an old SQLite version — this file is the current reference.)

## Layout
- `server.js` (~6k lines) — all API routes, auth, scheduled jobs (reminders, backups). `db.js` — schema + migrations. `config.js`, `rider.js`, `backup-core.js`, `scripts/restore-backup.js`.
- `public/app.js` (~13.6k lines) — the whole CRM SPA (module-level state, string-template rendering). `public/index.html` (CRM shell; `/login` serves it), `public/home.html` (marketing site), `lead-form.html` (public enquiry form), `me.html` (artist portal), `styles.css`.

## Run locally
- Needs PostgreSQL. `DATABASE_URL=postgres://user:pass@localhost:5432/db PORT=3111 ADMIN_USERNAME=admin ADMIN_PASSWORD=... node server.js` (first boot creates tables and the admin login). Use a throwaway database for testing, never production data.
- Optional env: `SESSION_SECRET`, `WINDSOR_API_KEY` (Instagram stats/reels), `GOOGLE_CLIENT_ID/SECRET` (Calendar + Analytics), `VAPID_*` (push), `SMTP_*` or `RESEND_*` (email), `BACKUP_*`, `REMINDER_FROM_HOUR`.
- Check syntax before committing: `node --check server.js && node --check public/app.js`.
- Browser tests: Playwright (`require('playwright')`). Log in by POSTing `/api/auth/login`, then load `/login`. Block external hosts (fonts/CDNs) with `page.route` or pages load slowly.

## Deploy
- Railway auto-deploys on push to `main`. After pushing, confirm the deployment reaches SUCCESS and the log shows "TOL workflow app running".
- Never use Railway "redeploy" to ship updates (it rebuilds the old commit) — push a new commit instead. If a build fails at the image-build step with no code error, it is a Railway platform issue; retry with an empty commit.
- Production DB is Railway PostgreSQL. Keep its public TCP proxy closed. Never commit secrets or tokens.

## Rules that have bitten before
- **Migrations:** `CREATE TABLE IF NOT EXISTS` never adds columns to an existing table. Every new column needs `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` in db.js (runs every boot).
- **Test before claiming done:** run the change against a local throwaway DB in a real browser and report what was tested and what still needs checking on the live site.
- Keep existing data intact; take a backup before major data changes.

## Product rules (final unless Ashwin says otherwise)
- Prakriti Modi's name always comes before Ashwin's.
- Managers never see any commercials (fees, rates, quotes, payments, invoices) or artist fees. Team tab and Musicians pool are admin-only.
- Musicians/freelancers see only an event's location (venue/city), never the client's name — in links, screens, notifications, messages.
- Client-facing ledger: simple — total and total due only; do not expose fee-vs-reimbursement allocation.
- Everything to do with artists' money (fees, reimbursement claims, advances, payments, ledgers) and the admin's chats with the team live in Team Manager (nav id `teampay`, formerly Team Pay; main tabs Payments / Chat / Artists — the old Team page is its Artists tab); claims can also be approved in the event's Team & Expenses modal. Accounts is being phased out, so add nothing artist-related there.
- A Combo (`jam_pheras_both`, Bhajan Jamming & Musical Pheras) is one booking but two shows for the artists: their fee is two shows (`showsFor`/`artistShows`).
- A Confirmed or Completed event's status changes only through the two-step check (`confirmStageChange`).
- Social media team = team kind `social` (own employees, e.g. Divya). Paid by a salary plan (`salary_plans`: Fixed, or Fixed + per event) set in Team Manager → Artists → 💼 Salary & access; each month is one `salary` expense (id `sal_<team>_<YYYY-MM>`, owed once the month ends, paid in Team Manager like fees). Per-event amount becomes their event fee. What they see is switched per person in `team.access` (allEvents on by default, clientNames off). `team.own_room` = needs a separate room (room suggestions use `roomsNeeded`). Salary is paid by the day: a plan starts on an exact date (the first one = joining date) and a part month pays only its days (`salaryForMonth`). Social media people who follow every event get notices when one is confirmed, changed or cancelled (`notifyScheduleWatchers`, place only).
- Artists keep their own details in ⚙️ Settings (`/api/my/profile`, `/api/my/login`, `/api/my/id-docs`): details in `team.reg_details`, bank in `team.bank` — bank is sent only to admins who can see money (never managers), and a bank change alerts admins. Passwords are bcrypt-hashed and never shown to anyone; admins reset them (🔐 Login on the card).
- Money accounts (`money_accounts`: bank / card / cash) — expenses, team payouts and client receipts carry `account_id` ("Paid from" / "Received in" dropdown, values "mode|accountId" via payFromOptions/splitPayFrom). Ledgers live in Accounts → 🏦 Bank, card & cash ledgers; card bills are settled with `card_settlements` (money out of the bank it was paid from). Expenses paid through a team payout count once, on the payout.
- Accounts → 🧾 Expenses is the expense register (category "expense" only: event costs + general/trip costs; artist fees, salaries, claims stay in Team Manager). `expenses.exp_type` (travel/local/stay/food/equipment/other) is guessed from the words when not given (guessExpType server + guessExpTypeClient). 🧮 Quote vs spent: `leads.travel_budget` (money field, on the combo main) vs costs whose type matches the rate inclusions (travel→travel, local_transfers→local, hotel→stay, food→food).
- A nav link is added whenever a new website section is added. Gallery captions show only what the admin wrote. India map uses real geocoding only.
- Lead form: email optional, WhatsApp separate from phone, confirmed dates blocked with a graceful alternative.
- Every message the CRM prepares (WhatsApp, share sheet) uses an editable template: add it to `TEMPLATE_META` (label, description naming the button, placeholders, default) and build the text with `tplText(key, vars)`. Never hard-code fixed wording. Long messages assembled from data (travel plan, pre-event confirmation, requirements, contact lists) are edited in their own window before sending.

## Domain notes
- Leads: `first_name` (may be several words; used in greetings via `leadFirstName()`), `last_name`, `name` = full display name. Old leads may have only `name`.
- Combo events share `combo_group_id` (one travel plan, anchored on the earliest-date lead). Travel Desk groups them into one row.
- Travel Desk "next action" order: add travel → book → attach tickets → done. "No travel needed" is stored on `leads.no_travel`.
- Confirmation message template uses `{clientArrangements}` so it only asks the client to arrange what the fee doesn't include.
- Website contact numbers are editable in CRM → Website → Contact numbers (stored in `site_content`); the website's WhatsApp buttons use them.
- Reels on the website come from Windsor.ai (cached 6 h). Instagram reports reels as `VIDEO` with a `/reel/` link. Windsor can't tell trial reels apart, so the admin picks in CRM → Website → 🎬 Reels & videos (site_content key `reels`: `pheras` = shown on /musical-pheras, `jam` = shown on /bhajan-jamming, `hidden` = never shown anywhere). The Website tab is split into sections (`WEB_TABS`, cards carry `data-wgroup`).
- Social media content (Phase 2): table `event_content` per event — shoot brief (`brief`, `shots`, `refs`, written in the event window → 📸 Content & shoot brief) and the checklist the content person ticks (`steps`: footage / edited / posted, plus client when `client_copy`). No due dates. Office sees open ones on the Dashboard (📸 Content to finish, `/api/content/open`); the content person gets a To do tab + month view in the app and on me.html. Reminders (`sendContentReminders`) on days 1, 3, 7, 14, 21, 30 after the event while steps are open. `event_content.contacts` = photographers/videographers per event with their Drive link. The content person (works remotely) can open ANY confirmed/completed event from All events (app) or the All events tab (me.html) and edit the plan, photographers and checklist (`socialContentLead`, `/api/my/content/:leadId`, `/api/public/me/:token/content/:leadId`); events they started but aren't on come back as `contentOthers` for their To do. Two photographer teams per event: contacts carry `side` ours (TOL, optional) / client; checklist has "Footage from our photographer" (only when an ours contact exists) and "Footage from the client's photographer" (key `footage`); saving a contact's Drive link auto-ticks that footage step. Followers of every event (social with allEvents) get EVERY Confirmed/Completed event of the last 30 days (`CONTENT_ALL_DAYS`), never before `CONTENT_START` (2026-12-15 — the user didn't want past events), in their To do, reminders and the office Dashboard card; a 📝 nudge 3 days before an event with no plan; the new-event notice points them to All events. Saved photographers are suggested on later events (`contentDirectory`). "📨 Ask for the Drive link" WhatsApp uses template `photog_drive_ask` (server default `DRIVE_ASK_DEFAULT` must match TEMPLATE_META). Reels the content person ticked Posted (Instagram link) are flagged in CRM → Website → Reels (`fromEvent`, filter "📸 Posted from an event") — never auto-shown on the site. "Days I'm not available" is deliberately low-key: a small "Can't make a date? Tell the team" link, not a card.
- Wedding Dates (nav: panchang): Hindu vivah muhurat calendar. Seed data + no-wedding periods live in `panchang-data.js` (loaded once into table `panchang_dates`, then admin-editable in the CRM). Covers Nov 2026 – 14 Dec 2027; extend by adding rows in the CRM or updating the seed for new years (sources noted in the file).

## Portals stay in line with the admin CRM
- Chat everywhere uses the Team Manager → Chat look (`tc-*` classes). Admins: `drawTeamChat` (Team Manager → Chat and the Chats page). Everyone else: `drawArtistChat` (the Chats page for staff/managers, and the artist app Messages tab), fed by `/api/my/chat` — threads "team" (Team TOL), "pm:<userId>" (direct chat with any non-admin login, table `peer_messages`) and "ev:<leadId>" (event group chat); unread via `chat_reads_user`. Event window: `openEventChat`. The link page (public/me.html) has its own copy using `/api/public/me/:token/chat`, `/dm/:userId`, `/messages`, `/events/:leadId/messages` (direct chats work when the member has a login).
- No separate Chat tab anywhere else: chats live on the Chats page (CRM) and Messages (artist app).
- My Events (a manager/staff login who also plays) has tabs Upcoming · Played · Money. What used to be its Overview is the Dashboard's 🎤 My gigs card (managers/staff only, never on an admin dashboard) (`drawMyGigs`: needs you, next gig, money, days off, updates). "Rate your team" is one line however many gigs wait.
- Note for Admin (staff dashboard) has replies (`admin_note_replies`); the admin replies under each note in "Notes from the team".
- Ledgers: the artist app (Money tab + 📒 in the Team TOL chat), the link page (Money → 📒 Ledger) and admin all use `artistLedger()` on the server.
- "How the team rates you" sits in Events → Played (app) and Past (link page), never with money.
- Ratings: everyone on the line-up except founders and anyone who declined gets rated. Admins see everything on the Artist ratings page (nav `ratings`, also ⭐ under their name in the sidebar; `drawRatings`) and can rate any event of the last 120 days themselves (`adminRatingsDue`, `/api/ratings/admin`, optional per person; counted in averages, comments marked Team TOL). Artists never see comments.
- When an admin feature changes, make the same change in the artist app, me.html and the manager's My Events view.
