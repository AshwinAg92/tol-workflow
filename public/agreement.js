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
  // What we still need to hear from the client, worked out from what's already filled in.
  function missing(lead) {
    let list = []; try { list = JSON.parse(lead.contacts || "[]"); } catch { list = []; }
    if (!Array.isArray(list)) list = [];
    const has = inc(lead), got = (k, role) => list.some((c) => (c.kind === k || c.role === role) && (c.name || c.phone));
    return [
      !lead.venue && "Venue name and full address",
      !lead.event_time && "Event start time",
      !lead.soundcheck_time && "Soundcheck time",
      !list.some((c) => c.fromClient || /on-site/i.test(c.role || "")) && "Name and number of the person in charge on the day",
      !lead.no_travel && !has.includes("hotel") && !got("hotel", "Hotel") && "Hotel name, address and contact",
      !has.includes("local_transfers") && !got("driver", "Local driver") && "Driver's name and number",
      !got("sound", "Sound vendor") && "Sound vendor's name and number",
      !has.includes("food") && !lead.food_notes && "Food arrangements for the team",
    ].filter(Boolean);
  }
  const PAY_BY = "The full balance is to be paid on the day of the event, before the performance starts.";
  const CANCEL = [
    "If the Client cancels the event for any reason, including natural or unforeseen causes such as weather, illness, bereavement or government orders, the full performance fee remains payable to TOL.",
    "If TOL cancels the performance, TOL will refund the full amount received from the Client.",
  ];
  return { CANCEL, MEAL_RATE, inc, teamSize, foodOf, rows, missing, PAY_BY };
});
