// Money that comes back on something we paid for (a cancelled ticket, a hotel). The payment itself is never rewritten:
// a refund is its own row, tied to the expense or, for a fare shared between events, to the split (shared out in the
// same proportion). What counts as our cost = paid − refunds actually received. An expected refund changes nothing yet.
const { randomUUID } = require("crypto");
// Trips and events called off before refunds existed were settled by hand, so they aren't asked about.
const ASK_FROM = "2027-01-01";
const part = (e, status) => `(COALESCE((SELECT SUM(rf.amount) FROM expense_refunds rf WHERE rf.expense_id = ${e}.id AND rf.status = '${status}'), 0)
  + COALESCE((SELECT ROUND(SUM(rf.amount)::numeric * ${e}.amount / NULLIF(MAX(sc.total), 0)) FROM expense_refunds rf JOIN shared_travel_costs sc ON sc.id = rf.shared_cost_id
      WHERE rf.shared_cost_id = ${e}.shared_cost_id AND rf.status = '${status}'), 0))::int`;
const refundedSql = (e) => part(e, "received"), expectedSql = (e) => part(e, "due");
const cleanMode = (v) => (v ? String(v).slice(0, 60) : null);

// What a refund can be entered against: { expenseId } or { sharedCostId }. null = not something a refund comes back to us on.
async function target(db, ref, lock) {
  const f = lock ? " FOR UPDATE" : "";
  if (ref && ref.sharedCostId) {
    const s = (await db.query(`SELECT * FROM shared_travel_costs WHERE id = $1${f}`, [String(ref.sharedCostId)])).rows[0];
    if (!s || (s.paid_by && s.paid_by !== "us")) return null;
    const ex = (await db.query("SELECT lead_id, payment_mode, account_id FROM expenses WHERE shared_cost_id = $1 ORDER BY id LIMIT 1", [s.id])).rows[0] || {};
    return { col: "shared_cost_id", id: s.id, head: s.description, price: Number(s.total), none: !!s.refund_none, leadId: ex.lead_id || null, mode: ex.payment_mode || null, accountId: ex.account_id || null, shared: s };
  }
  const e = ref && ref.expenseId && (await db.query(`SELECT * FROM expenses WHERE id = $1${f}`, [String(ref.expenseId)])).rows[0];
  if (e && e.shared_cost_id) return target(db, { sharedCostId: e.shared_cost_id }, lock);
  if (!e || !e.paid || e.team_id || e.payout_id || e.category !== "expense" || e.payment_mode === "Adjusted against fee") return null;
  return { col: "expense_id", id: e.id, head: e.head, price: Number(e.amount), none: !!e.refund_none, leadId: e.lead_id, mode: e.payment_mode, accountId: e.account_id };
}
const rowsOf = async (db, t) => (await db.query(`SELECT * FROM expense_refunds WHERE ${t.col} = $1 ORDER BY created_at`, [t.id])).rows;
const sum = (rows, st) => rows.filter((r) => !st || r.status === st).reduce((a, r) => a + Number(r.amount), 0);
// The paid fare of a journey, whichever way it's held.
async function legTarget(db, legId) {
  const s = (await db.query("SELECT id FROM shared_travel_costs WHERE leg_id = $1", [legId])).rows[0];
  if (s) return target(db, { sharedCostId: s.id });
  const e = (await db.query("SELECT id FROM expenses WHERE travel_leg_id = $1", [legId])).rows[0];
  return e ? target(db, { expenseId: e.id }) : null;
}

// What a client who pays this back still owes: the price less what has come back. Bills already settled are left alone.
async function syncBills(db, t) {
  if (t.col === "expense_id") {
    await db.query(`UPDATE payments p SET amount = GREATEST(0, e.amount - ${refundedSql("e")}) FROM expenses e WHERE e.id = $1 AND p.expense_id = e.id AND p.type = 'client_reimbursement' AND p.status = 'due'`, [t.id]);
    return;
  }
  const back = sum(await rowsOf(db, t), "received");
  let shares = []; try { shares = JSON.parse(t.shared.shares || "[]"); } catch { /* an old split without shares */ }
  for (const s of shares) await db.query("UPDATE payments SET amount = $1 WHERE shared_cost_id = $2 AND lead_id = $3 AND type = 'client_reimbursement' AND status = 'due'",
    [Math.max(0, Number(s.amount) - Math.round(back * Number(s.amount) / t.price)), t.id, s.leadId]);
}

const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
// Checks one entry against the price. Returns { error } or the cleaned values.
function check(t, rows, b, today, skipId) {
  const amount = Math.round(Number(b.amount)), status = b.status === "received" ? "received" : "due";
  const left = t.price - sum(rows.filter((r) => r.id !== skipId));
  if (!(amount > 0)) return { error: "Enter the refund amount." };
  if (amount > left) return { error: left > 0 ? `Refunds can't be more than what was paid. ₹${left.toLocaleString("en-IN")} is the most that can still be entered.` : "The full amount is already entered as refunds." };
  const date = status === "received" ? day(b.date) || today : null;
  if (date && date > today) return { error: "The refund date can't be in the future." };
  return { amount, status, date, mode: status === "received" ? cleanMode(b.mode) : null, accountId: status === "received" ? b.accountId || null : null, note: b.note ? String(b.note).trim().slice(0, 200) : null };
}

async function tx(pool, fn) {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query(r && r.error ? "ROLLBACK" : "COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
const add = (pool, ref, b, { today, by, accountOk }) => tx(pool, async (c) => {
  const t = await target(c, ref, true);
  if (!t) return { error: "A refund can only be entered on something we've paid for." };
  const v = check(t, await rowsOf(c, t), b, today);
  if (v.error) return v;
  await c.query(`INSERT INTO expense_refunds (id, ${t.col}, amount, status, refund_date, payment_mode, account_id, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [randomUUID(), t.id, v.amount, v.status, v.date, v.mode, await accountOk(v.accountId), v.note, by, new Date().toISOString()]);
  await setNone(c, t, false);
  await syncBills(c, t);
  return { t, ...v };
});
const ofRow = (r) => (r.expense_id ? { expenseId: r.expense_id } : { sharedCostId: r.shared_cost_id });
const change = (pool, id, b, { today, accountOk }) => tx(pool, async (c) => {
  const r = (await c.query("SELECT * FROM expense_refunds WHERE id = $1", [id])).rows[0];
  const t = r && await target(c, ofRow(r), true);
  if (!t) return { error: "This refund isn't there any more. Refresh the page." };
  const v = check(t, await rowsOf(c, t), { ...b, note: b.note === undefined ? r.note : b.note }, today, r.id);
  if (v.error) return v;
  await c.query("UPDATE expense_refunds SET amount = $2, status = $3, refund_date = $4, payment_mode = $5, account_id = $6, note = $7 WHERE id = $1", [r.id, v.amount, v.status, v.date, v.mode, await accountOk(v.accountId), v.note]);
  await syncBills(c, t);
  return { t, ...v };
});
const remove = (pool, id) => tx(pool, async (c) => {
  const r = (await c.query("SELECT * FROM expense_refunds WHERE id = $1", [id])).rows[0];
  if (!r) return { error: "This refund isn't there any more. Refresh the page." };
  const t = await target(c, ofRow(r), true);
  await c.query("DELETE FROM expense_refunds WHERE id = $1", [r.id]);
  if (t) await syncBills(c, t);
  return { t, amount: Number(r.amount) };
});
async function setNone(db, t, on) { await db.query(`UPDATE ${t.col === "expense_id" ? "expenses" : "shared_travel_costs"} SET refund_none = $2 WHERE id = $1`, [t.id, !!on]); }
// Everything entered against an expense, received or expected: its price can't go below this.
const enteredOn = async (db, expenseId) => Number((await db.query("SELECT COALESCE(SUM(amount), 0) AS n FROM expense_refunds WHERE expense_id = $1", [expenseId])).rows[0].n);

// Refunds to collect: `waiting` = expected and not in yet; `ask` = a paid ticket on a called-off trip or event with nothing noted.
async function pending(db, isTravel) {
  const ev = "l.id AS lead_id, l.name AS lead_name, l.date AS lead_date, l.city AS lead_city";
  const waiting = (await db.query(`SELECT r.id, r.amount, r.note, r.created_at, r.expense_id, r.shared_cost_id, COALESCE(e.head, s.description) AS head, COALESCE(e.amount, s.total) AS price, ${ev}
    FROM expense_refunds r LEFT JOIN expenses e ON e.id = r.expense_id LEFT JOIN shared_travel_costs s ON s.id = r.shared_cost_id
    LEFT JOIN leads l ON l.id = COALESCE(e.lead_id, (SELECT x.lead_id FROM expenses x WHERE x.shared_cost_id = s.id ORDER BY x.id LIMIT 1)) WHERE r.status = 'due' ORDER BY r.created_at`)).rows;
  const single = (await db.query(`SELECT e.id AS expense_id, e.head, e.notes, e.exp_type, e.amount AS price, tl.cancelled_at AS trip_off, ${ev}
    FROM expenses e LEFT JOIN travel_legs tl ON tl.id = e.travel_leg_id LEFT JOIN leads l ON l.id = e.lead_id
    WHERE e.paid = 1 AND e.approved = 1 AND e.team_id IS NULL AND e.category = 'expense' AND e.shared_cost_id IS NULL AND NOT e.refund_none AND COALESCE(e.payment_mode, '') <> 'Adjusted against fee'
      AND NOT EXISTS (SELECT 1 FROM expense_refunds r WHERE r.expense_id = e.id)
      AND (tl.cancelled_at >= $1 OR (l.stage = 'Cancelled' AND l.cancelled_at >= $1)) ORDER BY l.date`, [ASK_FROM])).rows.filter((e) => e.trip_off || isTravel(e));
  const shared = (await db.query(`SELECT s.id AS shared_cost_id, s.description AS head, s.total AS price, tl.cancelled_at AS trip_off, ${ev}
    FROM shared_travel_costs s JOIN travel_legs tl ON tl.id = s.leg_id LEFT JOIN leads l ON l.id = tl.cancelled_lead_id
    WHERE tl.cancelled_at >= $1 AND NOT s.refund_none AND COALESCE(s.paid_by, 'us') = 'us' AND NOT EXISTS (SELECT 1 FROM expense_refunds r WHERE r.shared_cost_id = s.id)`, [ASK_FROM])).rows;
  const shape = (x) => ({ id: x.id, amount: x.amount == null ? null : Number(x.amount), note: x.note || "", since: x.created_at || null, expenseId: x.expense_id || null, sharedCostId: x.shared_cost_id || null,
    head: x.head, price: Number(x.price), why: x.trip_off ? "Trip cancelled" : "Event cancelled", leadId: x.lead_id, leadName: x.lead_name, leadDate: x.lead_date, leadCity: x.lead_city });
  return { waiting: waiting.map(shape), ask: [...single, ...shared].map(shape) };
}
module.exports = { refundedSql, expectedSql, target, legTarget, rowsOf, sum, check, add, change, remove, setNone, syncBills, enteredOn, pending };
