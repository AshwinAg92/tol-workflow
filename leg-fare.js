// The price of a journey we book IS its expense: one row in `expenses`, tied by travel_leg_id. Nothing is stored twice,
// so changing it on the journey or in the event's expenses changes the same entry.
const { randomUUID } = require("crypto");
const refunds = require("./refunds");
const MODES = { flight: "Flight", train: "Train", bus: "Bus", car: "Car" };
const fareHead = (l) => {
  const route = [l.from_city, l.to_city].map((c) => String(c || "").trim()).filter(Boolean).join(" → ");
  return [MODES[l.mode] || "Travel", route || String(l.label || "").trim()].filter(Boolean).join(" · ");
};
const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

// Adds `fare` (and `fare_split`, when the fare is shared between events) to each journey. Only for people who see money.
async function attachFares(db, legs) {
  const ids = legs.map((l) => l.id);
  if (!ids.length) return legs;
  const ex = (await db.query("SELECT e.id, e.travel_leg_id, e.amount, e.paid, e.payment_mode, e.account_id, e.refund_none, " + refunds.refundedSql("e") + " AS refunded, " + refunds.expectedSql("e") + " AS expected FROM expenses e WHERE e.travel_leg_id = ANY($1)", [ids])).rows;
  const owed = (await db.query("SELECT expense_id, status, amount FROM payments WHERE expense_id = ANY($1) AND type = 'client_reimbursement'", [ex.map((e) => e.id)])).rows;
  const sp = (await db.query(`SELECT s.id, s.leg_id, s.total, s.refund_none, COALESCE(s.paid_by, 'us') AS paid_by,
    (SELECT COALESCE(SUM(amount), 0) FROM expense_refunds r WHERE r.shared_cost_id = s.id AND r.status = 'received') AS refunded,
    (SELECT COALESCE(SUM(amount), 0) FROM expense_refunds r WHERE r.shared_cost_id = s.id AND r.status = 'due') AS expected FROM shared_travel_costs s WHERE s.leg_id = ANY($1)`, [ids])).rows;
  return legs.map((l) => {
    const e = ex.find((x) => x.travel_leg_id === l.id), s = sp.find((x) => x.leg_id === l.id), o = e && owed.find((x) => x.expense_id === e.id);
    return { ...l, fare: e ? { expenseId: e.id, amount: Number(e.amount), paid: !!e.paid, mode: e.payment_mode, accountId: e.account_id, billed: o ? o.status : null, billedAmount: o ? Number(o.amount) : null,
      refunded: Number(e.refunded), refundDue: Number(e.expected), noRefund: !!e.refund_none } : null, fare_split: s ? Number(s.total) : null,
      split_refund: s ? { sharedCostId: s.id, ours: s.paid_by === "us", amount: Number(s.total), refunded: Number(s.refunded), refundDue: Number(s.expected), noRefund: !!s.refund_none } : null };
  });
}

const OPEN_EXPENSE = `team_id IS NULL AND travel_leg_id IS NULL AND shared_cost_id IS NULL AND category = 'expense' AND approved = 1 AND denied_at IS NULL
  AND COALESCE(exp_type, 'other') IN ('travel', 'local', 'other') AND NOT EXISTS (SELECT 1 FROM temp_artists t WHERE t.expense_id = expenses.id)
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.expense_id = expenses.id AND p.payment_mode = 'Adjusted against fee')`;
// Costs already typed into the event that could be this ticket, so it can be tied to the journey instead of added again.
async function fareCandidates(db, leadIds) {
  return (await db.query(`SELECT id, head, amount, paid, payment_mode, account_id, payment_date, (SELECT p.status FROM payments p WHERE p.expense_id = expenses.id LIMIT 1) AS billed FROM expenses WHERE lead_id = ANY($1) AND ${OPEN_EXPENSE} ORDER BY created_at DESC LIMIT 40`, [leadIds])).rows
    .map((e) => ({ id: e.id, head: e.head, amount: Number(e.amount), paid: !!e.paid, mode: e.payment_mode, accountId: e.account_id, date: e.payment_date, billed: e.billed }));
}

// Saves the price, then whether the client pays it back (fare.billClient; left out = leave as it is). Ticked, the same
// amount goes on the client's balance as a reimbursement linked to the expense. One the client already paid is never touched.
async function saveLegFare(db, legId, fare, opts = {}) {
  const r = await saveFareRow(db, legId, fare, opts);
  if ((r && r.error) || !fare || typeof fare.billClient !== "boolean") return r;
  const e = (await db.query("SELECT id, head, amount FROM expenses WHERE travel_leg_id = $1", [legId])).rows[0];
  if (!e) return r;
  const p = (await db.query("SELECT status FROM payments WHERE expense_id = $1 AND type = 'client_reimbursement'", [e.id])).rows[0];
  let billed = null;
  if (fare.billClient && !p) { if (await opts.bill(e.id)) billed = "on"; }
  else if (!fare.billClient && p && p.status === "due") { await opts.unbill(e.id); billed = "off"; }
  return billed ? { ...(r || {}), head: e.head, amount: Number(e.amount), billed } : r;
}
// fare = { amount, mode, accountId, useExpenseId }. A blank amount removes the entry. Returns what happened, for the activity log.
async function saveFareRow(db, legId, fare, { leadIds = [], before = null, accountOk = async (a) => a || null, unbill = async () => {} } = {}) {
  if (!fare || typeof fare !== "object") return null;
  const leg = (await db.query("SELECT * FROM travel_legs WHERE id = $1", [legId])).rows[0];
  if (!leg) return null;
  if ((await db.query("SELECT 1 FROM shared_travel_costs WHERE leg_id = $1", [legId])).rows.length) return null; // the split holds this fare
  const have = (await db.query("SELECT * FROM expenses WHERE travel_leg_id = $1", [legId])).rows[0];
  const amount = Math.round(Number(fare.amount) || 0);
  if (amount < 0) return { error: "The ticket price can't be below zero." };
  const back = have ? await refunds.enteredOn(db, have.id) : 0;
  if (back && amount < back) return { error: `A refund of ₹${back.toLocaleString("en-IN")} is entered on this ticket, so its price can't be less than that. Keep the price at what was paid; the refund is taken off by itself.` };
  if (back && !fare.mode) return { error: "A refund is entered on this ticket, so it can't be marked not paid. Remove the refund first." };
  if (!amount) {
    if (!have) return null;
    await unbill(have.id);
    await db.query("DELETE FROM expenses WHERE id = $1", [have.id]);
    return { did: "removed", head: have.head, amount: Number(have.amount) };
  }
  const mode = fare.mode ? String(fare.mode).slice(0, 60) : null, paid = mode ? 1 : 0;
  const account = paid ? await accountOk(fare.accountId) : null;
  let row = have, did = "changed";
  if (!row && fare.useExpenseId) {
    row = (await db.query(`SELECT * FROM expenses WHERE id = $1 AND lead_id = ANY($2) AND ${OPEN_EXPENSE}`, [String(fare.useExpenseId), leadIds])).rows[0];
    if (!row) return { error: "That expense can't be used for this journey any more. Open the journey and choose again." };
    did = "linked";
  }
  if (!row) {
    await db.query(`INSERT INTO expenses (id, lead_id, head, amount, paid, paid_amount, created_at, payment_date, payment_mode, account_id, category, exp_type, travel_leg_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'expense','travel',$11)`,
      [randomUUID(), leg.lead_id, fareHead(leg), amount, paid, paid ? amount : 0, new Date().toISOString(), paid ? today() : null, mode, account, legId]);
    return { did: "added", head: fareHead(leg), amount };
  }
  const head = have && before && have.head === fareHead(before) ? fareHead(leg) : row.head; // a name typed by hand is kept
  const same = have && Number(row.amount) === amount && Number(row.paid) === paid && (row.payment_mode || null) === mode && (row.account_id || null) === account;
  await db.query("UPDATE expenses SET head = $1, amount = $2, paid = $3, paid_amount = $4, payment_date = $5, payment_mode = $6, account_id = $7, travel_leg_id = $8, exp_type = CASE WHEN $10 THEN 'travel' ELSE exp_type END WHERE id = $9",
    [head, amount, paid, paid ? amount : 0, paid ? row.payment_date || today() : null, mode, account, legId, row.id, did === "linked"]);
  await db.query("UPDATE payments SET amount = $1, notes = CASE WHEN notes = $3 THEN $4 ELSE notes END WHERE expense_id = $2 AND status = 'due'", [amount, row.id, row.head, head]);
  if (back) await refunds.syncBills(db, { col: "expense_id", id: row.id });
  return same ? null : { did, head, amount };
}

// A paid ticket on a cancelled trip: what the client still owes for it. owes = { keep: "full" | "part" | "none", amount }.
async function settleCancelledFare(db, legId, owes, unbill) {
  const e = (await db.query("SELECT id FROM expenses WHERE travel_leg_id = $1 AND paid = 1", [legId])).rows[0];
  if (!e || !owes) return;
  if (owes.keep === "none") await unbill(e.id);
  if (owes.keep === "part") await db.query("UPDATE payments SET amount = $1 WHERE expense_id = $2 AND status = 'due'", [Math.round(Number(owes.amount)), e.id]);
}

// A ticket not paid yet on a cancelled trip, with a charge to pay for cancelling: only the charge is the cost.
async function chargeForCancel(db, legId, charge) {
  const e = (await db.query("SELECT id, head FROM expenses WHERE travel_leg_id = $1 AND paid = 0", [legId])).rows[0];
  if (!e) return false;
  await db.query("UPDATE expenses SET amount = $2, head = $3, paid_amount = 0 WHERE id = $1", [e.id, charge, `Cancellation charge · ${e.head}`]);
  await db.query("UPDATE payments SET amount = $2, notes = $3 WHERE expense_id = $1 AND status = 'due'", [e.id, charge, `Cancellation charge · ${e.head}`]);
  return true;
}
// A trip that's on again after its ticket was refunded or charged for: that ticket is finished, so it stays in the
// expenses on its own and the journey is free for a new price.
async function releaseUsedFare(db, legId) {
  const r = await db.query(`UPDATE expenses e SET travel_leg_id = NULL, notes = CONCAT_WS(' · ', NULLIF(e.notes, ''), 'Cancelled ticket') WHERE e.travel_leg_id = $1
    AND (e.head LIKE 'Cancellation charge%' OR EXISTS (SELECT 1 FROM expense_refunds r WHERE r.expense_id = e.id)) RETURNING id`, [legId]);
  const s = await db.query("UPDATE shared_travel_costs s SET leg_id = NULL WHERE s.leg_id = $1 AND EXISTS (SELECT 1 FROM expense_refunds r WHERE r.shared_cost_id = s.id) RETURNING id", [legId]);
  await db.query("UPDATE expenses SET refund_none = false WHERE travel_leg_id = $1", [legId]);
  await db.query("UPDATE shared_travel_costs SET refund_none = false WHERE leg_id = $1", [legId]);
  return r.rowCount + s.rowCount > 0;
}

// Deleting a journey: a fare not paid yet goes with it; one already paid was really spent, so it stays in the event's expenses.
async function dropUnpaidFare(db, legId, unbill) {
  const e = (await db.query("SELECT id FROM expenses WHERE travel_leg_id = $1 AND paid = 0", [legId])).rows[0];
  if (!e) return;
  await unbill(e.id);
  await db.query("DELETE FROM expenses WHERE id = $1", [e.id]);
}
module.exports = { fareHead, attachFares, fareCandidates, saveLegFare, dropUnpaidFare, settleCancelledFare, chargeForCancel, releaseUsedFare };
