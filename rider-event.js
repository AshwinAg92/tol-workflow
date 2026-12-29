// The rider for one event: the same document as the standard one (rider-doc.js), fitted to whoever is playing.
// data = { v: 2, title (e.g. "Musical Pheras"), players: [ids], guitar, custom: [names], stageW, stageD, led, monitors: "iem"|"wedge", stay, loadIn, soundcheck, showTime, notes }
// A normal 5 / 6 / 7 pcs line-up keeps the template's own wording; any other line-up gets the line-up rows written for it.
const PLAYERS = [
  { id: "tabla", label: "Tabla", seat: 1 },
  { id: "male", label: "Male vocal" },
  { id: "female", label: "Female vocal" },
  { id: "keyboard", label: "Keyboard" },
  { id: "drums", label: "Drums" },
  { id: "octopad", label: "Octopad", plays: "Octopad (TOL brings)", power: 1, needs: "TOL brings the octopad and its stand" },
  { id: "flute", label: "Flute", plays: "Flute", needs: "mic on a boom stand" },
  { id: "bass", label: "Bass guitar", plays: "Bass guitar", power: 1, needs: "guitar stand", in: [["1", "Bass guitar", "Active DI", "—"]] },
  { id: "eguitar", label: "Electric guitar", plays: "Electric guitar", power: 1, needs: "guitar stand", in: [["1", "Electric guitar", "Active DI", "—"]] },
  { id: "violin", label: "Violin", plays: "Violin", needs: "clear space to bow", in: [["1", "Violin", "Active DI (pickup) or clip-on mic", "—"]] },
  { id: "cajon", label: "Cajon", plays: "Cajon", sits: 1, needs: "sits on the cajon", in: [["2", "Cajon front / back", "Shure Beta 52A or Beta 91A; SM57", "Short boom"]] },
  { id: "dholak", label: "Dholak", seat: 1, plays: "Dholak", in: [["2", "Dholak left / right", "2 × Shure SM57", "Short boom"]] },
  { id: "harmonium", label: "Harmonium", seat: 1, plays: "Harmonium", in: [["1", "Harmonium", "Small condenser, cardioid (Shure SM81 or equal)", "Short boom"]] },
];
const BY = Object.fromEntries(PLAYERS.map((p) => [p.id, p]));
const STANDARD = {
  2: ["male", "female"], 3: ["tabla", "male", "female"], 4: ["tabla", "male", "female", "keyboard"], 5: ["tabla", "male", "female", "keyboard", "drums"],
  6: ["tabla", "male", "female", "keyboard", "drums", "octopad"], 7: ["tabla", "male", "female", "keyboard", "drums", "octopad", "flute"],
  8: ["tabla", "male", "female", "keyboard", "drums", "octopad", "flute", "bass"],
};
const STAGES = { 2: [16, 12, 12, 10], 3: [16, 12, 12, 10], 4: [20, 14, 16, 12], 5: [20, 16, 16, 12], 6: [24, 16, 20, 12], 7: [28, 20, 24, 16], 8: [32, 20, 28, 16] };
const txt = (v, max) => String(v == null ? "" : v).replace(/[\r\t]/g, " ").replace(/[{}]/g, "").trim().slice(0, max);
const feet = (v) => { const n = Math.round(Number(v)); return n >= 6 && n <= 100 ? n : null; };

function clean(input) {
  const d = input || {}, players = PLAYERS.map((p) => p.id).filter((id) => Array.isArray(d.players) && d.players.includes(id));
  const w = feet(d.stageW), dp = feet(d.stageD);
  return {
    v: 2, title: txt(d.title, 60), players, guitar: players.includes("male") && d.guitar !== false,
    custom: (Array.isArray(d.custom) ? d.custom : []).map((x) => txt(x, 24)).filter(Boolean).slice(0, 3),
    stageW: w && dp ? w : null, stageD: w && dp ? dp : null, led: d.led !== false, monitors: d.monitors === "wedge" ? "wedge" : "iem", stay: d.stay !== false,
    loadIn: txt(d.loadIn, 30), soundcheck: txt(d.soundcheck, 30), showTime: txt(d.showTime, 30), notes: String(d.notes || "").replace(/\r/g, "").replace(/[{}]/g, "").trim().slice(0, 1500),
  };
}
const standardData = (n) => clean({ players: STANDARD[Math.min(8, Math.max(2, Number(n) || 5))] });
// Somebody's old rider, opened in the new window: the instruments it had, as far as they exist here.
const OLD = { vocal_lead: "male", vocal_2: "female", harmonium: "harmonium", flute: "flute", violin: "violin", guitar_el: "eguitar", keys: "keyboard", bass: "bass", dholak: "dholak", tabla: "tabla", percussion: "octopad", cajon: "cajon", drums: "drums" };
function fromOld(o) {
  const ins = (o && o.instruments) || [];
  return clean({ players: ins.map((e) => OLD[e.id]).filter(Boolean), guitar: ins.some((e) => e.id === "guitar_ac"), custom: ins.filter((e) => e.id === "custom").map((e) => e.label),
    stageW: o.stageW, stageD: o.stageD, monitors: o.monitoring, loadIn: o.arrival, soundcheck: o.soundcheck, showTime: o.showTime, notes: o.notes });
}

// ---------- Who stands where, and what that needs ----------
function plan(d) {
  const has = (id) => d.players.includes(id);
  const list = [...d.players.map((id) => ({ ...BY[id], name: BY[id].label })), ...d.custom.map((name) => ({ id: "custom", label: name, name, plays: name, needs: "TOL confirms what it needs", in: [["1", name, "Mic or DI, TOL confirms", "Boom"]] }))];
  const n = list.length, by = (id) => list.find((p) => p.id === id);
  const seated = list.filter((p) => p.seat);
  const chowkiX = { 1: [255], 2: [190, 330], 3: [190, 310, 430] }[seated.length] || [];
  seated.forEach((p, i) => { p.x = chowkiX[i]; });
  const leads = list.filter((p) => p.id === "male" || p.id === "female");
  if (leads.length === 2) { leads[0].x = 640; leads[1].x = 860; } else if (leads.length) leads[0].x = 750;
  // Standing players take the free spots, each from the one that suits them best.
  const S = { left: { x: 385, y: 560 }, right: { x: 995, y: 560 }, keys: { x: 1095, y: 690 }, midLeft: { x: 520, y: 560 }, back: { x: 1170, y: 560 } };
  const free = new Set(["left", "right", "keys", "midLeft", ...(has("drums") ? [] : ["back"])]);
  if (seated.length > 2) free.delete("left");
  const wants = { octopad: has("flute") ? ["left"] : ["keys", "left"], cajon: ["left", "midLeft", "right"], custom: ["left", "midLeft", "right"] };
  const standing = list.filter((p) => !p.seat && !["male", "female", "keyboard", "drums"].includes(p.id));
  let noRoom = 0;
  standing.forEach((p) => {
    const slot = [...(wants[p.id] || ["right", "midLeft"]), "right", "back", "midLeft", "left", "keys"].find((s) => free.has(s));
    if (!slot) { noRoom++; return; }
    free.delete(slot); p.slot = slot; Object.assign(p, S[slot]);
  });
  const kb = by("keyboard"), dr = by("drums");
  if (kb) kb.x = !free.has("keys") ? 1280 : 1250;
  if (dr) dr.x = 1240;
  list.forEach((p, i) => { p.no = i + 1; });
  const chowkiName = seated.length === 1 ? `${seated[0].name} chowki` : "Left chowki", chowkiFt = [0, "6 × 3 ft", "8 × 4 ft", "10 × 4 ft"][seated.length] || "";
  const lone = seated.length === 1 ? seated[0].name.toLowerCase() : "left chowki";
  const areas = [seated.length && { k: "chowki", at: `behind ${seated.length === 1 ? lone : "the left chowki"}`, on: `behind ${lone === "left chowki" ? "the left chowki" : lone}` },
    leads.length && { k: "lead", at: "behind the centre of the lead chowki", on: "behind the lead chowki" }, kb && { k: "keyboard", at: "beside the keyboard", on: "beside the keyboard" },
    dr && { k: "drums", at: "beside the drum riser", on: "on the drum riser" }].filter(Boolean);
  const whereOf = (p) => ({
    left: seated.length ? (seated.length === 1 ? `Behind the ${lone}` : "Behind the left chowki") : "Left", right: kb ? "Behind the keyboard" : "Right of centre", keys: kb ? "Beside the keyboard" : "Right",
    midLeft: "Left of centre, behind the front row", back: "Back right",
  }[p.slot] || "TOL confirms");
  const fans = areas.map((a, i) => ({ ...a, id: `F${i + 1}` })), boards = areas.map((a, i) => ({ ...a, id: `P${i + 1}`, who: [] }));
  standing.filter((p) => p.power && p.slot).forEach((p) => {
    const kbBoard = boards.find((b) => b.k === "keyboard");
    if (p.slot === "keys" && kbBoard) kbBoard.who.push(p.name.toLowerCase());
    else boards.push({ k: "own", id: `P${boards.length + 1}`, p, on: `${whereOf(p).toLowerCase()} (${p.name.toLowerCase()})`, who: [] });
  });
  const wedge = d.monitors === "wedge", front = list.filter((p) => p.id !== "drums" && p.x);
  const wedges = front.map((p) => ({ p, x: p.x })).sort((a, b) => a.x - b.x);
  wedges.forEach((w, i) => { if (i && w.x - wedges[i - 1].x < 80) w.x = wedges[i - 1].x + 80; w.id = `W${i + 1}`; });
  const st = STAGES[Math.min(8, Math.max(2, n))];
  const key = (x) => [...x].sort().join();
  const std = [5, 6, 7].find((k) => !d.custom.length && d.guitar && key(d.players) === key(STANDARD[k])) || null;
  return { d, n, std, base: std || (has("octopad") ? (has("flute") ? 7 : 6) : 5), list, by, has, seated, leads, standing, noRoom, fans, boards, wedge, wedges, wedgeCount: wedges.length + (wedge && dr ? 1 : 0),
    chowkiName, chowkiFt, whereOf, led: d.led, own: !!d.stageW, w: d.stageW || st[0], dp: d.stageD || st[1], mw: st[2], md: st[3] };
}
const problem = (d) => {
  const P = plan(d);
  if (!P.n) return "Tick who's playing.";
  if (P.noRoom) return `The stage plan can't fit ${P.noRoom === 1 ? "one of them" : `${P.noRoom} of them`}. Please untick someone.`;
  return "";
};

// ---------- The template, rewritten for this event ----------
const ownerOf = (src) => {
  const s = String(src || "").toLowerCase();
  if (/^female/.test(s)) return "female"; if (/^male|^lead vocal/.test(s)) return "male"; if (/bass/.test(s)) return "bass"; if (/electric guitar/.test(s)) return "eguitar"; if (/guitar/.test(s)) return "guitar";
  if (/^keyboard/.test(s)) return "keyboard"; if (/drum|kick|snare|overhead|hi-?hat|\btoms?\b/.test(s)) return "drums"; if (/tabla/.test(s)) return "tabla"; if (/octopad/.test(s)) return "octopad"; if (/flute/.test(s)) return "flute";
  return null;
};
const join = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const fits = (r, n) => { const s = String((r && r.s) || "").trim(); return !s || s.split(/[^0-9]+/).filter(Boolean).map(Number).includes(n); };

function fit(tpl, P) {
  const { d, base, has, std } = P, T = JSON.parse(JSON.stringify(tpl)), all = tpl.sections.flatMap((s) => s.tables || []);
  const find = (re) => T.sections.find((s) => re.test(s.title || ""));
  const drop = (re) => { T.sections = T.sections.filter((s) => !re.test(s.title || "")); };
  // Every row with this name, in sections whose title matches: new text, or gone when the text is null.
  const row = (sec, name, value) => T.sections.filter((s) => sec.test(s.title || "")).forEach((s) => s.tables.forEach((t) => {
    if (t.kind) return;
    t.rows = t.rows.filter((r) => { if (!name.test(r.c[0] || "")) return true; if (value === null) return false; r.c[1] = typeof value === "function" ? value(r.c[1]) : value; return true; });
  }));
  const bandRows = (all.find((t) => t.kind === "band") || { rows: [] }).rows, inRows = (all.find((t) => t.kind === "inputs") || { rows: [] }).rows;
  T.sections.forEach((s) => s.tables.forEach((t) => { if (!t.kind) t.rows = t.rows.filter((r) => fits(r, base)).map((r) => ({ c: r.c })); }));
  const strip = (rows) => (rows || []).filter((r) => fits(r, base)).map((r) => ({ c: r.c }));
  T.layout.keynotes = strip(T.layout.keynotes); T.layout.boxes = (T.layout.boxes || []).map((b) => ({ ...b, rows: strip(b.rows) }));

  // Inputs: what each player needs, in the template's order, then the extras.
  const mine = (r) => { const o = ownerOf(r.c[1]); return o ? (o === "guitar" ? d.guitar : has(o)) : fits(r, base); };
  const extra = std ? [] : P.list.filter((p) => p.in && !inRows.some((r) => p.id !== "custom" && ownerOf(r.c[1]) === p.id)).flatMap((p) => p.in);
  const inputs = std ? inRows.filter((r) => fits(r, std)).map((r) => ({ c: r.c, ...(r.opt ? { opt: 1 } : {}) }))
    : [...inRows.filter(mine).map((r) => { const b = ownerOf(r.c[1]) === "bass"; return { c: b ? [r.c[0], "Bass guitar", ...r.c.slice(2)] : r.c, ...(r.opt && !b ? { opt: 1 } : {}) }; }), ...extra.map((c) => ({ c }))];
  let ch = 1; const live = inputs.filter((r) => !r.opt).map((r) => { const k = parseInt(r.c[0], 10) || 0, at = ch; ch += k; return { k, at, src: r.c[1], mic: r.c[2] || "", stand: String(r.c[3] || "").replace(/\*/g, "") }; });
  const chOf = (re) => { const x = live.find((r) => re.test(r.src)); return x ? (x.k > 1 ? `${x.at}–${x.at + x.k - 1}` : String(x.at)) : ""; };
  const channels = ch - 1;
  T.sections.forEach((s) => s.tables.forEach((t) => { if (t.kind === "inputs") t.rows = inputs; }));

  const label = std ? (tpl.labels && tpl.labels[std]) || `${std} pcs` : `${P.n} pcs`;
  const names = P.list.map((p) => p.name), wl = P.wedges.map((w) => w.p.name.toLowerCase());
  const boardText = (() => {
    const k = P.boards.length;
    return `${k} board${k === 1 ? "" : "s"} (4+ sockets, ISI): ${P.boards.map((b) => `${b.id} ${b.on}${b.who.length ? ` (keyboard + ${b.who.join(" + ")})` : ""}`).join(", ")}. Plus a 6-way board at the rack and at FOH`;
  })();

  if (!std) {
    const chowkis = [P.seated.length && `${P.chowkiName.toLowerCase()} ${P.chowkiFt}`, P.leads.length && `lead ${P.leads.length === 2 ? "8 × 4 ft" : "5 × 4 ft"}`].filter(Boolean);
    const cCount = chowkis.length, seats = join(P.seated.map((p) => p.name));
    const vox = P.leads.map((p) => (p.id === "male" && d.guitar ? "Male vocal + guitar" : p.name));
    const pos = [
      ...(P.seated.length ? [[seats, "Left, seated", `${P.chowkiName}, ${P.chowkiFt}${P.seated.length > 1 ? " (one, shared)" : ""}`]] : []),
      ...(vox.length ? [[vox.join(", "), "Centre front, seated", `Lead chowki${vox.length > 1 ? " (one, shared), 8 × 4 ft" : ", 5 × 4 ft"}`]] : []),
      ...(has("keyboard") ? [["Keyboard", "Right, **standing**", "No chowki; keyboard stand at standing height"]] : []),
      ...P.standing.map((p) => [p.name, `${P.whereOf(p)}, **${p.sits ? "seated" : "standing"}**`, `No chowki; ${p.needs}`]),
      ...(has("drums") ? [["Drums", `Back right corner${has("keyboard") ? ", behind the keyboard" : ""}`, "Drum riser (see Drums)"]] : []),
    ];
    const ps = find(/^positions/i);
    if (ps) ps.tables.forEach((t, i) => { if (i === 0 && t.head.length === 3) t.rows = pos.map((c) => ({ c })); });
    row(/^positions/i, /^chowkis?$/i, cCount ? `${cCount} chowki${cCount > 1 ? "s" : ""} (${chowkis.join(", ")}), about 1 ft high, plain rug or cloth on top, no rocking or sliding` : null);
    row(/^positions/i, /^bass/i, null);
    if (!has("drums")) drop(/^drums/i);
    else {
      if (!has("keyboard")) row(/^drums/i, /^riser/i, (x) => x.replace(", behind the keyboard", ""));
      row(/^drums/i, /^tol brings/i, has("octopad") ? "Drum sticks, octopad, its stand and power adapter" : "Drum sticks");
    }
    const f = P.fans.length;
    row(/^power/i, /^fans$/i, `${f} quiet BLDC fan${f === 1 ? "" : "s"} (16 in pedestal / tower): ${P.fans.map((x) => `${x.id} ${x.at}`).join(", ")}`);
    if (!has("female")) { row(/^led/i, /^operator/i, "LED operator at FOH or a side position. Talkback to the stage"); row(/^iem/i, /talkback \(led\)/i, null); }
    row(/^before tol arrives$/i, /^ready/i, `Stage${cCount ? `, ${cCount} chowki${cCount > 1 ? "s" : ""}` : ""}${has("keyboard") ? ", keyboard stand" : ""}${has("drums") ? ", drum riser, kit, shield and throne" : ""} in place; fans, lights, LED wall and SFX ready; power and green room ready`);
    // Part B
    const bs = find(/^band$/i);
    if (bs) bs.tables.forEach((t) => {
      if (t.kind === "band") t.rows = P.list.map((p) => {
        const own = bandRows.find((r) => String(r.c[0]).toLowerCase() === p.name.toLowerCase());
        if (own && !["octopad", "flute"].includes(p.id)) {
          let c = [...own.c];
          if (p.id === "male" && !d.guitar) c[1] = c[1].replace(/ \+ [^,]*guitar/i, "");
          if (p.id === "tabla" && P.seated.length > 1) c[1] = c[1].replace("tabla chowki", "left chowki");
          return { c };
        }
        return { c: [p.name, p.seat ? `${p.plays}, seated on the ${P.chowkiName.toLowerCase()}` : `${p.plays}, ${p.sits ? "seated" : "standing"} ${P.whereOf(p).replace(/^./, (x) => x.toLowerCase())}, no vocal`, "No"] };
      });
      else if (/position/i.test(t.head[0])) t.rows = pos.map((c) => ({ c: [c[1].split(",")[0].replace(/\*/g, ""), `${c[0]}${/seated/.test(c[1]) ? ", seated" : /standing/.test(c[1]) ? ", standing" : ", on the riser"}`] }));
    });
    const di = live.filter((r) => /\bDIs?\b/.test(r.mic) && !/or DI/.test(r.mic));
    row(/^inputs/i, /^di boxes/i, di.length ? `BSS AR-133 / Radial J48 or equal (${di.reduce((a, r) => a + r.k, 0)} total: ${di.map((r) => `${r.src.replace(/ L \/ R/i, "").toLowerCase()} ${r.k}`).join(", ")})` : null);
    row(/^inputs/i, /^spares/i, (x) => (live.some((r) => /SM57/.test(r.mic)) ? x : x.replace(/ \+ 1 SM57/, "")));
    const quiet = P.list.filter((p) => !["tabla", "male", "female", "keyboard", "drums"].includes(p.id)).map((p) => p.name);
    row(/^iem/i, /^mixes/i, `{pcs} stereo mixes ({iemOut} outputs). Vocals pre-fader. Ambience mics (Ch ${chOf(/ambience/i)}) in every mix.${quiet.length ? ` ${join(quiet)} ${quiet.length > 1 ? "have" : "has"} no vocal mic.` : ""}`);
    if (!has("drums")) { row(/^iem/i, /^wedges$/i, (x) => x.replace(" except the drummer", "")); row(/^iem/i, /^wedge mix/i, (x) => x.replace("kick + ambience", "ambience")); }
    const tb = chOf(/tabla talkback/i);
    row(/^iem/i, /talkback \(band\)/i, `Musicians to engineer through the vocal mics${tb ? ` + Ch ${tb}` : ""}, heard on closed-back headphones`);
    const cnt = (re) => live.filter((r) => re.test(r.stand)).reduce((a, r) => a + r.k, 0);
    const tall = cnt(/tall/i), short = cnt(/short/i), boom = cnt(/^boom/i), stands = [boom && `${boom} boom`, short && `${short} short boom`, tall && `${tall} tall boom`].filter(Boolean);
    row(/^stands/i, /^mic stands/i, `${stands.join(", ")}, 3 spare (2 boom + 1 ${tall ? "tall" : "short"}). A clip for every mic. Quiet clutches, round or compact bases`);
    if (!d.guitar) row(/^stands/i, /^guitar stand/i, null);
    if (!has("keyboard")) row(/^stands/i, /^keyboard stand/i, null);
    if (!has("female")) { row(/^stands/i, /^laptop stand/i, null); row(/at soundcheck/i, /./, (x) => x.replace(/ \(including female vocal to LED operator\)/i, "")); }
    row(/^stands/i, /^power boards/i, boardText);
    T.layout.keynotes = [cCount && `${join([seats, P.leads.length ? "lead vocals" : ""].filter(Boolean))} seated on chowkis (1 ft high)`,
      (has("keyboard") || P.standing.some((p) => !p.sits)) && `${join([has("keyboard") ? "Keyboard" : "", ...P.standing.filter((p) => !p.sits).map((p) => p.name)].filter(Boolean))}: standing, no chowki`,
      has("drums") && "Drums back right, riser with acrylic shield", "LED wall full stage width – mandatory", "Lights, SFX & LED content as per show design"].filter(Boolean).map((x) => ({ c: [x] }));
    const st = [has("keyboard") && "keyboard (standing height)", d.guitar && "guitar", has("female") && "laptop"].filter(Boolean);
    T.layout.boxes.forEach((b) => {
      if (/organiser/i.test(b.title)) b.rows = [has("drums") && "Acoustic drum kit with cymbals", has("drums") && "Drum throne + acrylic shield", [has("drums") && "Drum riser 8 × 7 ft", cCount && `${cCount} chowki${cCount > 1 ? "s" : ""}`].filter(Boolean).join(" + "),
        `LED wall, lights, ${f} fan${f === 1 ? "" : "s"}`, "All mics, DIs, stands, cables", "{pcs} IEMs + 1 spare, {wedges} wedges", st.length && `Stands: ${st.join(", ")}`].filter(Boolean).map((x) => ({ c: [x] }));
      else if (/power/i.test(b.title)) b.rows.forEach((r) => { if (/boards on stage/i.test(r.c[0])) r.c = [`${P.boards.length} board${P.boards.length === 1 ? "" : "s"} on stage (${P.boards.map((x) => x.id).join(", ")}), 4+ sockets each`]; });
      else b.rows = b.rows.filter((r) => !/^bass/i.test(r.c[0]) && (has("tabla") || !/tabla/i.test(r.c[0])));
    });
  }

  if (!P.led) {
    drop(/^led/i);
    row(/glance/i, /^led/i, "Not needed for this event"); row(/^power/i, /^led/i, null); row(/^iem/i, /\(led\)/i, null);
    const noLed = (x) => x.replace(/, LED wall and SFX/i, " and SFX").replace(/lights, LED or AC/i, "lights or AC").replace(/lights \/ LED \/ AC/i, "lights / AC").replace(/ \(including female vocal to LED operator\)/i, "").replace(/IEM system and LED-operator talkback method/i, "IEM system")
      .replace(/LED wall, lights/i, "Lights").replace(/lights and LED/i, "lights").replace(/ & LED content/i, "").replace(/\s*\|\s*LED WALL[^|]*/i, "  ").replace(/chowkis, drum kit, riser, shield, LED, lights/i, "chowkis, drum kit, riser, shield, lights");
    T.sections.forEach((s) => s.tables.forEach((t) => t.rows.forEach((r) => { r.c = r.c.map(noLed); })));
    T.layout.keynotes = T.layout.keynotes.filter((r) => !/^led wall/i.test(r.c[0])).map((r) => ({ c: r.c.map(noLed) }));
    T.layout.boxes.forEach((b) => { b.rows = b.rows.map((r) => ({ c: r.c.map(noLed) })); });
    T.layout.bar = noLed(T.layout.bar || ""); T.partHeads.B.sub = noLed(T.partHeads.B.sub || "");
  }
  if (!has("drums")) T.partHeads.B.sub = (T.partHeads.B.sub || "").replace(/ drum kit, riser, shield,/i, "");
  if (P.wedge) {
    const w = P.wedgeCount;
    row(/glance/i, /^sound$/i, `{channels} input channels, ${w} floor wedges on ${w} separate mixes`);
    [/^iem systems/i, /^earphones/i, /^antennas/i, /^batteries/i].forEach((re) => row(/^iem/i, re, null));
    row(/^iem/i, /^mixes/i, `${w} separate mono mixes, one for each performer. Vocals pre-fader`);
    row(/^iem/i, /^wedges$/i, `${w} powered wedges, 12" 2-way, 400 W or more: one for each performer (${[...wl, has("drums") ? "drums, on the riser" : ""].filter(Boolean).join(", ")})`);
    row(/^iem/i, /^wedge mix/i, "Each performer hears their own mix. Rung out before TOL arrives, no feedback");
    row(/^iem/i, /talkback \(engineer\)/i, "Engineer to the wedges, for soundcheck only");
    row(/^iem/i, /talkback \(led\)/i, "**Private two-way line** (intercom) between the female vocalist and the LED operator");
    const is = find(/^iem/i); if (is) is.title = "Wedges and talkback";
    row(/^console/i, /^console/i, `Digital, **24 inputs minimum**, at least ${w} separate mix buses for the wedges, 48 V on all inputs, built-in talkback, reverb and delay (X32 / M32, SQ, Yamaha QL / CL or equal)`);
    const noIem = (x) => x.replace(/, with IEM experience/i, ", with live monitor-mix experience").replace(/, \{iemOut\} short XLR \(rack\)/i, "").replace(/stage box and rack placed/i, "stage box placed").replace(/, \{pcs\} IEMs on clear frequencies/i, "").replace(/each performer sets their IEM mix, wedges low with no feedback/i, "each performer sets their wedge mix, no feedback")
      .replace(/IEM system and LED-operator/i, "LED-operator").replace(/ · IEM system(?= ·)/i, "").replace(/\{pcs\} IEMs \+ 1 spare, \{wedges\} wedges/i, "{wedges} wedges").replace(/^Every performer: 1 IEM.*$/i, "Every performer: own wedge mix").replace(/^Only wedges, 2 ambience mics and 2 IEM antennas$/i, "Only wedges and 2 ambience mics").replace(/6-way board at (the )?rack and( at)? FOH/i, "6-way board at FOH");
    T.sections.forEach((s) => s.tables.forEach((t) => { t.rows.forEach((r) => { r.c = r.c.map(noIem); }); if (t.kind === "band") t.head[0] = "Mix"; }));
    T.layout.boxes.forEach((b) => { b.rows = b.rows.map((r) => ({ c: r.c.map(noIem) })); });
  }
  if (!d.stay) { row(/^hospitality/i, /^(hotel|travel|local transfers)/i, null); const h = find(/^hospitality/i); if (h) h.title = "Hospitality and food"; }
  if (P.own) {
    row(/glance/i, /^stage$/i, "{stage}, 3 ft high, as agreed for this event");
    row(/^stage$/i, /^size$/i, "**{stage}**, as agreed for this event. Please tell us if this changes");
    T.layout.size = "STAGE SIZE: {stageW} FT (W) × {stageD} FT (D) × 3 FT (H)";
    T.layout.bar = (T.layout.bar || "").replace(/ \(MIN\.[^)]*\)/i, "");
  }
  row(/^led/i, /^depth/i, (x) => x.replace(/the 16 ft stage depth/i, "the {stageD} ft stage depth"));
  const times = [d.loadIn && `Load-in ${d.loadIn}`, d.soundcheck && `Soundcheck ${d.soundcheck}`, d.showTime && `Show ${d.showTime}`].filter(Boolean).join(" · ");
  if (times) {
    row(/^before tol arrives/i, /^timings/i, `**${times}**`);
    row(/glance/i, /^soundcheck/i, (x) => (d.soundcheck ? `**${d.soundcheck}**, ${x.replace(/^./, (y) => y.toLowerCase())}` : x));
  }
  const w = P.wedgeCount;
  return { tpl: T, vars: {
    pcs: P.n, team: P.n + 2, iemOut: P.n * 2, batteries: P.n * 2, channels, stage: `${P.w} ft (W) × ${P.dp} ft (D)`, stageMin: `${P.mw} × ${P.md} ft`, stageW: P.w, stageD: P.dp, stageMinW: P.mw, stageMinD: P.md,
    wedges: w, wedgeList: wl.join(", "), label, bandList: names.join(", "), contact: tpl.contact || "", _performers: names, _times: times,
  } };
}
module.exports = { PLAYERS, STANDARD, STAGES, clean, standardData, fromOld, plan, problem, fit };
