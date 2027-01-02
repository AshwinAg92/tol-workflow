// How often an enquiry is followed up, by how far away its event is, and when one with no reply is closed.
// Used by the CRM (who is due) and the server (closing), so both always agree.
(function (root, make) { if (typeof module === "object" && module.exports) module.exports = make(); else root.FollowPlan = make(); })(typeof self !== "undefined" ? self : this, function () {
  // Days to wait after the quote, then after each follow-up. The last wait is also the time left to reply before closing.
  const PLANS = [
    { upTo: 10, first: 1, gaps: [1, 2, 2, 2, 2] },
    { upTo: 30, first: 1, gaps: [2, 3, 4, 5, 5] },
    { upTo: 90, first: 2, gaps: [3, 5, 8, 12, 14] },
    { upTo: Infinity, first: 2, gaps: [4, 10, 18, 25, 30] },
  ];
  const DAY = 864e5;
  const ymd = (iso) => { const s = String(iso || ""); if (/^\d{4}-\d\d-\d\d$/.test(s)) return s; const t = Date.parse(s); return isNaN(t) ? "" : new Date(t + 19800000).toISOString().slice(0, 10); };
  const add = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
  const between = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
  // The day the next follow-up is due ("" = straight away). Held dates (Tentative) are checked every 3 days.
  function nextDue(lead, today) {
    const last = ymd(lead.last_followup_at), from = last || ymd(lead.last_quoted_at) || ymd(lead.created_at);
    if (!from || (!last && lead.stage === "New")) return "";
    if (lead.stage === "Tentative") return last ? add(last, 3) : "";
    const left = lead.date ? between(today, lead.date) : 999, p = PLANS.find((x) => left <= x.upTo);
    return add(from, last ? p.gaps[Math.min(Math.max((lead.followup_count || 1) - 1, 0), p.gaps.length - 1)] : p.first);
  }
  const isDue = (lead, today) => nextDue(lead, today) <= today;
  const shouldClose = (lead, limit, today) => ["New", "Follow-up"].includes(lead.stage) && (lead.followup_count || 0) >= limit && !!lead.last_followup_at
    && !(lead.snooze_until && lead.snooze_until > today) && isDue(lead, today);
  return { nextDue, isDue, shouldClose, ymd, add, between };
});
