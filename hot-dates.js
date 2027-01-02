// Which coming dates are in demand, so we hold our price on them. Everything is worked out afresh from the
// enquiries themselves (won, lost or open: someone asking is demand), so the marks move as the pattern does.
//   points = different people who asked + 1 wedding (muhurat) date + 1 early (most enquiries are still to come) + 1 if 3+ asked in the last 2 weeks
//   hot    = as many points as only our busiest 1 in 10 past dates reached; warm = within 2 of that
const DAY = 864e5;
const LAST_MINUTE = 10; // an empty date this close is better sold than held
const at = (ymd) => Date.parse(ymd + "T00:00:00Z");
const isYmd = (s) => /^\d{4}-\d\d-\d\d$/.test(String(s || "")) && !isNaN(at(s));
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null);
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function studyDates({ leads, muhurat = [], pins = {}, today }) {
  const wedding = new Set(muhurat), byDate = {}, t0 = at(today), ahead = [];
  for (const l of leads) {
    const who = String(l.whatsapp_number || l.phone || "").replace(/\D/g, "").slice(-10) || String(l.name || l.id).trim().toLowerCase();
    const made = Date.parse(l.created_at || "");
    for (const date of new Set([l.date, l.alt_date].filter(isYmd))) {
      const d = (byDate[date] = byDate[date] || { people: new Set(), open: new Set(), recent: new Set(), booked: 0, held: 0 });
      d.people.add(who);
      if (["New", "Follow-up", "Interested", "Tentative"].includes(l.stage)) d.open.add(who);
      if (made && t0 + DAY - made <= 14 * DAY) d.recent.add(who);
      if (date === l.date && ["Confirmed", "Completed"].includes(l.stage)) d.booked++;
      if (date === l.date && l.stage === "Tentative") d.held++;
    }
    if (isYmd(l.date) && made && at(l.date) >= made - DAY) ahead.push(Math.max(0, Math.round((at(l.date) - made) / DAY)));
  }
  // The last year of past dates sets the mark.
  const past = Object.keys(byDate).filter((d) => d < today && at(d) >= t0 - 365 * DAY);
  const finals = past.map((d) => byDate[d].people.size + (wedding.has(d) ? 1 : 0)).sort((a, b) => a - b);
  const mark = past.length >= 30 ? Math.max(5, quantile(finals, 0.9) + 1) : 6;
  const leadDays = ahead.length >= 30 ? quantile(ahead.sort((a, b) => a - b), 0.5) : 60;
  const perDay = WEEKDAYS.map(() => 0);
  Object.entries(byDate).forEach(([d, x]) => { perDay[new Date(at(d)).getUTCDay()] += x.people.size; });
  const dates = [];
  for (const date of new Set([...Object.keys(byDate), ...Object.keys(pins)])) {
    const days = Math.round((at(date) - t0) / DAY);
    if (!isYmd(date) || days <= LAST_MINUTE) continue;
    const x = byDate[date] || { people: new Set(), open: new Set(), recent: new Set(), booked: 0, held: 0 };
    const people = x.people.size, recent = x.recent.size, early = days > leadDays, muh = wedding.has(date), pin = pins[date] || null;
    const points = people + (muh ? 1 : 0) + (early ? 1 : 0) + (recent >= 3 ? 1 : 0);
    let level = people >= 3 && points >= mark ? "hot" : people >= 2 && points >= mark - 2 ? "warm" : null;
    if (pin === "hot") level = "hot";
    if (pin === "normal") level = null;
    if (!level && !pin) continue;
    dates.push({ date, level, pin, points, people, open: x.open.size, recent, early, muhurat: muh, booked: x.booked, held: x.held });
  }
  dates.sort((a, b) => a.date.localeCompare(b.date));
  return { dates, study: { enquiries: leads.length, pastDates: past.length, mark, leadDays, topDay: ahead.length ? WEEKDAYS[perDay.indexOf(Math.max(...perDay))] : null } };
}
module.exports = { studyDates };
