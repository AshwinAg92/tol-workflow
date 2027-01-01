// An artist's own trips as airline-style cards, used by the artist app and the personal link page so both always match.
// A trip has the shape /api/my/portal sends: { mode, from, to, departureAt, arrivalAt, departureTime, arrivalTime, status, ref, … }
(function () {
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const date = (d, o) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", o || { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const time = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t || ""); return m ? ((+m[1] % 12) || 12) + ":" + m[2] + " " + (+m[1] >= 12 ? "PM" : "AM") : ""; };
  const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const ICON = { flight: "✈", train: "🚆", bus: "🚌", car: "🚗", cab: "🚕", stay: "🏨" };
  const end = (l) => [l.departureAt || "", l.arrivalAt || ""].sort().pop();
  const bucket = (l) => (l.cancelled ? "cancelled" : end(l) && end(l) < today() ? "travelled" : "upcoming");
  function card(l, o) {
    o = o || {};
    const stay = l.mode === "stay", tab = bucket(l), rt = l.returnTicket || {};
    const next = l.departureAt && l.departureAt >= today() ? l.departureAt : l.arrivalAt;
    const left = tab === "upcoming" && next ? Math.round((Date.parse(next) - Date.parse(today())) / 864e5) : null;
    const badge = tab === "cancelled" ? ["off", "Cancelled"] : tab === "travelled" ? ["done", "Travelled"] : l.status === "booked" ? ["ok", "Confirmed"] : l.status === "self_arranged" ? ["ok", "Self-arranged"] : ["wait", "Not booked yet"];
    const city = (c, t, r) => '<div class="td-city' + (r ? " r" : "") + '"><b>' + esc(c || "Not set") + "</b><span>" + time(t) + "</span></div>";
    const info = [["PNR / Ref", l.ref], [stay ? "Hotel" : { flight: "Flight", train: "Train" }[l.mode] || "Service", l.service], ["Class", l.travelClass]].filter((x) => x[1]);
    const back = !stay && l.arrivalAt && l.arrivalAt !== l.departureAt ? "⇄ Return " + date(l.arrivalAt) + [time(rt.dep), rt.service, rt.cls].filter(Boolean).map((x) => " · " + esc(x)).join("") : "";
    const acts = (l.tickets || []).map((t) => '<a class="td-btn" href="' + esc(o.ticketUrl(t)) + '" target="_blank" rel="noopener">🎫 ' + esc(t.name) + "</a>").join("")
      + (o.openEvent && l.leadId ? '<button type="button" class="td-btn" data-trip-event="' + esc(l.leadId) + '">Open event</button>' : "");
    return '<article class="td-trip td-' + badge[0] + '"><div class="td-top"><span>' + (o.pos ? o.pos + ". " : "") + (ICON[l.mode] || "🧳") + " " + (l.departureAt ? date(l.departureAt) : "Date not set")
      + (left !== null && left >= 0 ? " <i>" + (left === 0 ? "Today" : left === 1 ? "Tomorrow" : "in " + left + " days") + "</i>" : "") + '</span><span class="td-badge">' + badge[1] + "</span></div>"
      + '<div class="td-route">' + (stay ? city(l.to || l.from) + '<div class="td-line"><em>' + (l.arrivalAt ? "until " + date(l.arrivalAt) : "") + "</em></div>"
        : city(l.from, l.departureTime) + '<div class="td-line"><span>' + (l.mode === "flight" ? "✈" : "•") + "</span></div>" + city(l.to, l.arrivalTime, true)) + "</div>"
      + (back ? '<div class="td-back">' + back + "</div>" : "")
      + (info.length ? '<div class="td-info">' + info.map((x) => "<div><span>" + x[0] + "</span><b>" + esc(x[1]) + "</b></div>").join("") + "</div>" : "")
      + (o.place !== false && l.place ? '<div class="td-people">📍 ' + esc(l.place) + "</div>" : "")
      + (tab === "cancelled" ? '<div class="td-note">' + esc(l.eventOff ? "The event was cancelled, so please don't travel on this." : "This trip was cancelled, so please don't travel on it.") + "</div>" : "")
      + '<div class="td-extra">' + (tab !== "cancelled" && o.extra ? o.extra(l) : "") + "</div>"
      + (acts ? '<div class="td-acts">' + acts + "</div>" : '<div style="height:12px"></div>') + "</article>";
  }
  let view = "upcoming";
  // Draws the three tabs and their cards into el. after() runs on every redraw, to wire check-in buttons.
  function mount(el, trips, o) {
    const by = { upcoming: [], travelled: [], cancelled: [] };
    (trips || []).forEach((l) => by[bucket(l)].push(l));
    const key = (l) => (l.departureAt || "9999") + (l.departureTime || (l.mode === "stay" ? "99" : ""));
    by.upcoming.sort((a, b) => key(a).localeCompare(key(b)));
    by.travelled.sort((a, b) => key(b).localeCompare(key(a))); by.cancelled.sort((a, b) => key(b).localeCompare(key(a)));
    const draw = () => {
      el.innerHTML = '<div class="td-head"><div class="td-tabs" role="tablist">' + [["upcoming", "Upcoming"], ["travelled", "Travelled"], ["cancelled", "Cancelled"]].map(([k, t]) => '<button type="button" role="tab" aria-selected="' + (k === view) + '" data-trip-tab="' + k + '">' + t + " <span>" + (by[k].length || "") + "</span></button>").join("") + "</div></div>"
        + (by[view].length ? '<div class="td-list">' + by[view].map((l) => card(l, o)).join("") + "</div>" : '<div class="td-empty">' + { upcoming: "No upcoming trips yet. They show here as soon as the team adds them.", travelled: "No past trips yet.", cancelled: "No cancelled trips." }[view] + "</div>");
      el.querySelectorAll("[data-trip-tab]").forEach((b) => b.addEventListener("click", () => { view = b.dataset.tripTab; draw(); }));
      el.querySelectorAll("[data-trip-event]").forEach((b) => b.addEventListener("click", () => o.openEvent(b.dataset.tripEvent)));
      if (o.after) o.after(el);
    };
    draw();
  }
  window.Trips = { card, mount };
})();
