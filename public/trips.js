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
  // One event's whole trip: who and when on top, then a slim line for each journey and hotel in date order.
  // g: { day, days, title, sub, right, acts, rows, foot } and r: { cls, icon, day, title, time, sub, who, badge, links, more, note, extra }. Text comes in already escaped.
  const short = (d) => date(d, { weekday: "short" }) + "<b>" + date(d, { day: "numeric", month: "short" }) + "</b>";
  function row(r) {
    const main = '<div class="tv-day">' + (r.day ? short(r.day) : "Date<b>not set</b>") + '</div><div class="tv-ic">' + r.icon + '</div><div class="tv-main"><div class="tv-title">' + r.title + "</div>"
      + (r.time ? '<div class="tv-time">' + r.time + "</div>" : "") + (r.sub ? '<div class="tv-sub">' + r.sub + "</div>" : "") + '</div><div class="tv-who">' + (r.who || "") + '</div><div class="tv-end"><span class="td-badge">' + r.badge + "</span>" + (r.links || "") + "</div>";
    return '<div class="tv-row td-' + r.cls + '">' + (r.more ? '<details><summary class="tv-line">' + main + '<span class="tv-more" aria-hidden="true">⌄</span></summary><div class="tv-open">' + r.more + "</div></details>" : '<div class="tv-line">' + main + "</div>")
      + (r.note ? '<div class="td-note">' + r.note + "</div>" : "") + (r.extra ? '<div class="td-extra">' + r.extra + "</div>" : "") + "</div>";
  }
  const group = (g) => '<section class="tv-trip"><header class="tv-head">' + (g.day ? '<div class="tv-cal"><span>' + date(g.day, { month: "short" }) + "</span><b>" + (g.days || date(g.day, { day: "numeric" })) + "</b><span>" + date(g.day, { weekday: "short" }) + "</span></div>" : '<div class="tv-cal">🧳</div>')
    + '<div class="tv-name"><h4>' + g.title + "</h4><p>" + g.sub + "</p></div>" + (g.right ? '<div class="tv-prog">' + g.right + "</div>" : "") + (g.acts ? '<div class="tv-acts">' + g.acts + "</div>" : "") + "</header>" + g.rows + (g.foot ? '<div class="tv-foot">' + g.foot + "</div>" : "") + "</section>";
  const nights = (a, b) => { const n = a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 864e5) : 0; return n > 0 ? n + (n === 1 ? " night" : " nights") : ""; };
  const inDays = (d) => { const n = d ? Math.round((Date.parse(d) - Date.parse(today())) / 864e5) : -1; return n < 0 ? "" : n === 0 ? "today" : n === 1 ? "tomorrow" : "in " + n + " days"; };
  // One of the artist's own trips as a line.
  function myRow(l, o) {
    const stay = l.mode === "stay", tab = bucket(l), rt = l.returnTicket || {}, dot = (a) => a.filter(Boolean).map(esc).join(" · ");
    const b = tab === "cancelled" ? ["off", "Cancelled"] : tab === "travelled" ? ["done", "Travelled"] : l.status === "booked" ? ["ok", "✓ Booked"] : l.status === "self_arranged" ? ["ok", "Self-arranged"] : ["wait", "Not booked yet"];
    const ret = !stay && l.arrivalAt && l.arrivalAt !== l.departureAt ? "⇄ Return " + date(l.arrivalAt) + [time(rt.dep), rt.service, rt.cls].filter(Boolean).map((x) => " · " + esc(x)).join("") : "";
    return row({ cls: b[0], icon: ICON[l.mode] || "🧳", day: l.departureAt, badge: b[1],
      title: stay ? esc(l.service || "Hotel") : esc(l.from || "Not set") + ' <i>→</i> ' + esc(l.to || "Not set"),
      time: stay ? dot([l.to || l.from, l.arrivalAt ? "check-out " + date(l.arrivalAt) : "", nights(l.departureAt, l.arrivalAt)]) : [time(l.departureTime), time(l.arrivalTime)].filter(Boolean).join(" – "),
      sub: [dot([stay ? "" : l.service, l.travelClass, l.ref ? (stay ? "Booking " : "PNR ") + l.ref : ""]), ret].filter(Boolean).join("<br>"),
      links: (l.tickets || []).map((k) => '<a class="td-btn" href="' + esc(o.ticketUrl(k)) + '" target="_blank" rel="noopener" title="' + esc(k.name) + '">🎫 Ticket</a>').join(""),
      note: tab === "cancelled" ? esc(l.eventOff ? "The event was cancelled, so please don't travel on this." : "This trip was cancelled, so please don't travel on it.") : "", extra: tab !== "cancelled" && o.extra ? o.extra(l) : "" });
  }
  function myGroups(list, o) {
    const by = new Map();
    list.forEach((l) => { const k = l.leadId || (l.place || "") + "|" + (l.eventDate || l.departureAt || ""); if (!by.has(k)) by.set(k, []); by.get(k).push(l); });
    return [...by.values()].map((ls) => { const f = ls[0]; ls = ls.slice().sort((a, b) => ((a.departureAt || "9") + (a.mode === "stay" ? "99" : a.departureTime || "50")).localeCompare((b.departureAt || "9") + (b.mode === "stay" ? "99" : b.departureTime || "50")));
      return group({ day: f.eventDate || null, title: esc(f.place || "Travel"), sub: [f.experience, view === "upcoming" ? inDays(f.eventDate) : ""].filter(Boolean).map(esc).join(" · ") || "Your travel", rows: ls.map((l) => myRow(l, o)).join(""),
        acts: o.openEvent && f.leadId ? '<button type="button" class="td-btn" data-trip-event="' + esc(f.leadId) + '">Open event</button>' : "" }); }).join("");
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
        + (by[view].length ? '<div class="tv-list">' + myGroups(by[view], o) + "</div>" : '<div class="td-empty">' + { upcoming: "No upcoming trips yet. They show here as soon as the team adds them.", travelled: "No past trips yet.", cancelled: "No cancelled trips." }[view] + "</div>");
      el.querySelectorAll("[data-trip-tab]").forEach((b) => b.addEventListener("click", () => { view = b.dataset.tripTab; draw(); }));
      el.querySelectorAll("[data-trip-event]").forEach((b) => b.addEventListener("click", () => o.openEvent(b.dataset.tripEvent)));
      if (o.after) o.after(el);
    };
    draw();
  }
  window.Trips = { card, mount, row, group, nights, inDays };
})();
