// Who arranges and who pays for what, for one event. The single source for the booking agreement, the requirements
// message and the client's event page, so the three can never say different things. Used by the browser and the server.
(function (root, make) { if (typeof module === "object" && module.exports) module.exports = make(); else root.Agreement = make(); })(typeof self !== "undefined" ? self : this, function () {
  const MEAL_RATE = 500;
  const inc = (lead) => {
    let list = [];
    try { list = JSON.parse(lead.rate_inclusions || "[]"); } catch { list = []; }
    if (!Array.isArray(list)) list = [];
    // Older bookings marked "inclusive" with nothing ticked meant travel and stay.
    if (!list.length && lead.rate_type === "inclusive") list = ["travel", "hotel"];
    return list;
  };
  // The riders' rule: the band plus 2 crew. No band size on the event = no number is claimed.
  const teamSize = (lead) => (/^\d+$/.test(String(lead.pcs || "").trim()) && Number(lead.pcs) > 0 ? Number(lead.pcs) + 2 : null);
  const foodOf = (payments) => { const p = (payments || []).find((x) => x.food); if (!p) return null; try { return { ...JSON.parse(p.food), amount: Number(p.amount), id: p.id }; } catch { return null; } };
  const rs = (n) => "Rs. " + Number(n).toLocaleString("en-IN");
  function rows(lead, food) {
    const has = inc(lead), n = teamSize(lead), all = n ? `all ${n} team members` : "the whole team";
    const us = { arranges: "TOL", pays: "TOL (in the fee)" }, you = { arranges: "Client", pays: "Client" };
    const out = [];
    if (!lead.no_travel) {
      out.push({ id: "travel", item: "Travel tickets", ...(has.includes("travel") ? us : you), detail: has.includes("travel") ? `Both ways, for ${all}. Arranged by TOL; nothing to be booked by the Client.` : `Both ways, for ${all}, from the team's previous city of performance. Include extra baggage for instruments. Please check dates and timings with TOL before booking.` });
      out.push({ id: "hotel", item: "Stay", ...(has.includes("hotel") ? us : you), detail: has.includes("hotel") ? `For ${all}. Arranged by TOL; nothing to be booked by the Client.` : `Rooms on double sharing for ${all}, at the venue or as close to it as possible, ready on arrival.` });
    }
    out.push({ id: "local_transfers", item: "Local cars", ...(has.includes("local_transfers") ? us : you), detail: has.includes("local_transfers") ? "Airport or station, hotel and venue, both ways. Arranged by TOL." : "Airport or station, hotel and venue, both ways, with space for instruments. Driver's number to be shared in advance." });
    out.push({ id: "food", item: "Food at the event city", ...(has.includes("food") ? us : you), detail: has.includes("food") ? `Meals for ${all}. Arranged by TOL; nothing to be arranged by the Client.` : `Pure vegetarian breakfast, lunch and dinner (as per timings) for ${all}, with tea or coffee and snacks at soundcheck.` });
    if (!lead.no_travel) {
      out.push(has.includes("food")
        ? { id: "travel_food", item: "Food while travelling", ...us, detail: "Included in the fee. Nothing extra is billed." }
        : { id: "travel_food", item: "Food while travelling", arranges: "TOL", pays: "Client", detail: `The team buys its meals on the way, both ways, and the Client pays the actual bills. Estimate: ${rs(food && food.rate ? food.rate : MEAL_RATE)} per person per meal.${food && !food.final ? ` For this event: ${food.people} people x ${food.meals} meals = ${rs(food.amount)} (estimate, replaced by the actual bills).` : food && food.final ? ` Actual bills for this event: ${rs(food.amount)}.` : ""}` });
    }
    out.push({ id: "stage", item: "Stage, sound, lights, LED", ...you, detail: "As per the technical rider, set up and tested before the team arrives. 60 minutes of uninterrupted soundcheck." });
    return out;
  }
  // ---- On-site contacts: the event's Overview and the client's link show the same people ----
  const KINDS = { driver: "Local driver", hotel: "Hotel", sound: "Sound vendor", manager: "Event manager" };
  const FITS = {
    sound: (r) => /\b(sound|audio)\b/.test(r),
    driver: (r) => /\b(driver|cab|taxi|local transport)\b/.test(r),
    hotel: (r) => /\b(hotel|resort|stay|accommodation)\b/.test(r),
    manager: (r) => /\b(event (manager|coordinator|co-ordinator|planner|organi[sz]er)|wedding planner|planner|coordinator|co-ordinator)\b/.test(r) && !/\btravel\b/.test(r),
  };
  const fits = (role, kind) => !!FITS[kind] && FITS[kind](String(role || "").toLowerCase());
  const isClient = (c) => !!c.fromClient || /^on-?\s?site contact$/i.test(String(c.role || "").trim());
  function listOf(lead) {
    let list = null;
    try { list = JSON.parse(lead.contacts || "null"); } catch { list = null; }
    if (Array.isArray(list)) return list.filter((c) => c && typeof c === "object");
    list = [];
    if (lead.sound_manager_name || lead.sound_manager_phone) list.push({ role: "Sound manager", name: lead.sound_manager_name || "", phone: lead.sound_manager_phone || "" });
    if (lead.coordinator_name || lead.coordinator_phone) list.push({ role: "Event coordinator", name: lead.coordinator_name || "", phone: lead.coordinator_phone || "" });
    return list;
  }
  // Which contact is which: the tagged one first, then the exact title, then a title that means the same ("Sound Vendor",
  // "sound manager"). Each contact is used once; everyone else is an extra, kept with whatever title they have.
  function split(list) {
    const used = new Set(), kinds = {};
    let client = list.findIndex((c) => c.fromClient);
    if (client < 0) client = list.findIndex(isClient);
    if (client >= 0) used.add(client);
    const ways = [(c, k) => c.kind === k, (c, k) => String(c.role || "").trim().toLowerCase() === KINDS[k].toLowerCase(), (c, k) => !c.kind && fits(c.role, k)];
    for (const w of ways) for (const k of Object.keys(KINDS)) if (kinds[k] === undefined) { const i = list.findIndex((c, n) => !used.has(n) && w(c, k)); if (i >= 0) { kinds[k] = i; used.add(i); } }
    return { kinds, client, extras: list.map((c, n) => n).filter((n) => !used.has(n) && (list[n].name || list[n].phone)) };
  }
  function logistics(list) { const s = split(list), out = {}; for (const k in s.kinds) { const c = list[s.kinds[k]]; out[k] = { name: c.name || "", phone: c.phone || "", address: c.address || "" }; } return out; }
  const clientOf = (list) => { const i = split(list).client; return i < 0 ? null : list[i]; };
  const extrasOf = (list) => split(list).extras.map((n) => ({ role: list[n].role || "", name: list[n].name || "", phone: list[n].phone || "" }));
  // A combo is one booking with several dates: people entered on any date count for all of them.
  function gather(leads) {
    const all = [];
    leads.forEach((l) => {
      const list = listOf(l), s = split(list), mine = split(all);
      if (s.client >= 0 && mine.client < 0) all.push(list[s.client]);
      for (const k in s.kinds) {
        const c = list[s.kinds[k]];
        if (mine.kinds[k] === undefined) all.push({ ...c, kind: k });
        else if (!all.some((x) => same(x, c))) { const { kind, ...rest } = c; all.push(rest); } // a different one on this date: shown too
      }
      s.extras.forEach((n) => { const c = list[n]; if (!all.some((x) => same(x, c))) all.push(c); });
    });
    return all;
  }
  const key = (c) => [c.role, c.name, String(c.phone || "").replace(/\D/g, "")].map((x) => String(x || "").replace(/["”‹›<>]/g, "").trim().toLowerCase()).join("|");
  const same = (a, b) => key(a) === key(b);
  // Blank boxes keep what's there; the title someone typed is kept too. known = what another date of the combo has.
  function merge(list, logi, known) {
    const out = list.map((c) => ({ ...c }));
    for (const k of Object.keys(KINDS)) {
      const v = logi && logi[k];
      if (!v || !(v.name || v.phone || v.address)) continue;
      const i = split(out).kinds[k], old = i === undefined ? {} : out[i], f = (i === undefined && known && known[k]) || {};
      const e = { ...old, role: old.role || KINDS[k], name: v.name || old.name || f.name || "", phone: v.phone || old.phone || f.phone || "", kind: k };
      if (k === "hotel" && (v.address || old.address || f.address)) e.address = v.address || old.address || f.address;
      if (i === undefined) out.push(e); else out[i] = e;
    }
    return out;
  }
  function setClient(list, p) {
    const out = list.map((c) => ({ ...c })), i = split(out).client;
    if (!p.name && !p.phone) return out.filter((c, n) => n !== i);
    const e = { role: "On-site contact", name: p.name || "", phone: p.phone || "", fromClient: true };
    if (i < 0) out.push(e); else out[i] = e;
    return out;
  }
  // Extras edited or added on the client's link: an edited one is found by what it was; blanks keep what's there.
  function setExtras(list, rows, addNew) {
    const out = list.map((c) => ({ ...c }));
    (rows || []).forEach((r) => {
      const next = { role: r.role, name: r.name, phone: r.phone };
      if (r.was) { const i = out.findIndex((c) => !c.fromClient && same(c, r.was)); if (i >= 0) out[i] = { ...out[i], role: next.role || out[i].role, name: next.name || out[i].name, phone: next.phone || out[i].phone }; return; }
      if (addNew && (next.name || next.phone) && out.length < 30 && !out.some((c) => same(c, { ...next, role: next.role || "Contact" }))) out.push({ ...next, role: next.role || "Contact", byHost: true });
    });
    return out;
  }
  // Three-way: what changed between base and mine, put onto the newest copy — so two people editing don't undo each other.
  function rebase(base, mine, latest) {
    const j = (c) => JSON.stringify([key(c), c.kind || "", !!c.fromClient, c.address || ""]);
    const b = base.map(j), m = mine.map(j);
    const removed = new Set(b.filter((x) => !m.includes(x)));
    const out = latest.filter((c) => !removed.has(j(c)));
    mine.forEach((c, n) => { if (!b.includes(m[n]) && !out.some((x) => j(x) === m[n])) out.push(c); });
    return out;
  }
  // Every detail the client gives us, and whether we have it. The one list behind the requirements message, the readiness
  // score and the client's short form. people = contacts across a combo's dates; home = no stay or local car needed.
  function needs(lead, { people, food, stayBooked, home } = {}) {
    const list = people || listOf(lead), L = logistics(list), who = clientOf(list);
    const has = inc(lead), got = (k) => !!L[k] && !!(L[k].name || L[k].phone);
    return [
      { id: "venue", short: "venue", label: "Venue name and full address", ok: !!lead.venue },
      { id: "start", short: "start time", label: "Event start time", ok: !!lead.event_time },
      { id: "soundcheck", short: "soundcheck time", label: "Soundcheck time", ok: !!lead.soundcheck_time },
      { id: "person", short: "person in charge", label: "Name and number of the person in charge on the day", ok: !!(who && (who.name || who.phone)) || got("manager") },
      !lead.no_travel && !home && !has.includes("hotel") && { id: "hotel", short: "hotel", label: "Hotel name, address and contact", ok: got("hotel") || !!stayBooked },
      !home && !has.includes("local_transfers") && { id: "driver", short: "driver", label: "Driver's name and number", ok: got("driver") },
      { id: "sound", short: "sound vendor", label: "Sound vendor's name and number", ok: got("sound") },
      !has.includes("food") && { id: "food", short: "food", label: "Food arrangements for the team", ok: !!(lead.food_notes || food) },
    ].filter(Boolean);
  }
  const missing = (lead) => needs(lead).filter((x) => !x.ok).map((x) => x.label);
  const PAY_BY = "The full balance is to be paid on the day of the event, before the performance starts.";
  const CANCEL = [
    "If the Client cancels the event for any reason, including natural or unforeseen causes such as weather, illness, bereavement or government orders, the full performance fee remains payable to TOL.",
    "If TOL cancels the performance, TOL will refund the full amount received from the Client.",
  ];
  return { KINDS, fits, isClient, listOf, split, logistics, clientOf, extrasOf, gather, merge, setClient, setExtras, rebase, same, CANCEL, MEAL_RATE, inc, teamSize, foodOf, rows, needs, missing, PAY_BY };
});
