// NOTE: the live rider now comes from rider-doc.js (editable in Settings → 🎛 Tech rider, served at /tech-rider/:pcs).
// This script only makes the fixed PDF copies kept in the Documents library.
// Builds the standard 5 / 6 / 7 pcs Technical Riders (Part A organiser + Part B sound vendor + stage layout)
// as HTML, then prints each to PDF with headless Edge/Chrome into seed/riders.
// Run:  node scripts/riders/build-riders.js            (PDFs)
//       node scripts/riders/build-riders.js --html     (also keeps the HTML next to the PDFs, for checking)
// After changing the PDFs, bump the 'tech_rider_pdfs_vN' flag in db.js so the library copies are replaced.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const OUT = path.join(__dirname, "..", "..", "seed", "riders");
const CONTACT = "Ashwin (TOL Sound Coordinator) · +91 98323 02004";
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// **bold** inside cell text
const fmt = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

// Positions, as seen from the audience: tabla chowki left, lead chowki centre front, keyboard right (standing, no chowki),
// drums on a riser in the back right corner behind the keyboard. 6 pcs: octopad stands beside the keyboard.
// 7 pcs: flute stands behind the keyboard; octopad stands behind the tabla. Bass guitar is an optional add-on.
function band(n) {
  const octo = n >= 6, flute = n >= 7;
  const riserW = 8;
  const performers = [
    { who: "Tabla", plays: "Tabla (talkback mic only), seated on the tabla chowki", vocal: "No" },
    { who: "Male vocal", plays: "Lead vocal + acoustic-electric guitar, seated on the lead chowki", vocal: "Yes" },
    { who: "Female vocal", plays: "Lead vocal + laptop (lyrics only, no audio), seated on the lead chowki", vocal: "Yes" },
    { who: "Keyboard", plays: "Keyboard + supporting vocals, standing", vocal: "Yes" },
    { who: "Drums", plays: "Acoustic kit (organiser) + supporting vocals, on the drum riser", vocal: "Yes" },
  ];
  if (octo) performers.push({ who: "Octopad", plays: `Octopad (TOL brings), standing ${flute ? "behind the tabla" : "beside the keyboard"}, no vocal`, vocal: "No" });
  if (flute) performers.push({ who: "Flute", plays: "Flute, standing behind the keyboard, no vocal", vocal: "No" });
  performers.forEach((p, i) => { p.iem = i + 1; });
  const inputs = [
    ["1", "Male vocal", "Shure Beta 58A", "Boom"],
    ["2", "Female vocal", "Shure Beta 58A", "Boom"],
    ["3", "Keyboard vocal", "Shure Beta 58A or SM58", "Boom"],
    ["4", "Drummer vocal", "Shure Beta 58A", "Boom"],
    ["5", "Acoustic guitar", "Active DI", "—"],
    ["6–7", "Keyboard L / R", "2 active DIs", "—"],
    ["8–9", "Tabla dayan / bayan", "**Samson C02** condenser pair (pencil, cardioid)", "**Tall boom**"],
    ["10", "Tabla talkback", "Shure SM58", "Boom"],
    ["11", "Kick", "Shure Beta 52A or Audix D6", "—"],
    ["12", "Snare", "Shure SM57", "Rim clip / short boom"],
    ["13–14", "Overheads", "Matched condenser pair", "Tall boom"],
    ["15–16", "Ambience L / R", "Matched condenser pair, cardioid", "Boom"],
  ];
  let next = 17;
  if (octo) { inputs.push([`${next}–${next + 1}`, "Octopad L / R", "2 active DIs", "—"]); next += 2; }
  if (flute) { inputs.push([`${next}`, "Flute", "Small condenser, cardioid (Shure SM81 or equal)", "Boom"]); next += 1; }
  const channels = next - 1;
  inputs.push([`${next}`, "Bass guitar (optional, only if TOL adds bass)", "Active DI", "—"]);
  inputs.push([`${next + 1}–${next + 4}`, "Hi-hat + 3 toms (optional)", "Condenser; 3 clip-on (e604)", "Short boom / clips"]);
  const dis = 3 + (octo ? 2 : 0);
  const extra = [octo && "Octopad", flute && "Flute"].filter(Boolean);
  const silent = [octo && "Octopad", flute && "Flute"].filter(Boolean); // no vocal mic
  return { n, octo, flute, riserW, performers, inputs, channels, dis, travel: n + 2, extra, silent,
    label: `${n} pcs${extra.length ? ` (with ${extra.join(" + ")})` : ""}`,
    boards: flute ? 5 : 4 };
}

function table(head, rows, cls = "") {
  return `<table class="${cls}"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => `<td${i === 0 ? ' class="k"' : ""}>${fmt(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
const sec = (no, title, body, tag = "") => `<section><h3><span>${no}</span> ${esc(title)}${tag ? ` <em class="tag">${esc(tag)}</em>` : ""}</h3>${body}</section>`;

function partA(b) {
  const drumsRiser = `**${b.riserW} ft (W) × 7 ft (D) × 1 ft (H)**, in the **back right corner** of the stage (as seen from the audience), behind the keyboard, with drum rug`;
  return [
    sec(1, "Stage", table(["Item", "Requirement"], [
      ["Size", "**24 ft (W) × 16 ft (D)**. Nothing smaller than 20 × 16 ft (confirm with TOL first)"],
      ["Height", "At least 3 ft (4 ft better for large crowds). Firm, level, no wobble"],
      ["Floor / cover", "Fully carpeted, clean and clear before TOL arrives. Outdoor stages need a roof or canopy against rain and direct sun"],
      ["Access", "Side steps or ramp for loading gear. No steps on the performing area"],
    ])),
    sec(2, "Positions on stage", table(["Who", "Where (as seen from the audience)", "Needs"], [
      ["Tabla", "Left, seated", "Tabla chowki, 6 × 3 ft"],
      ["Male vocal + guitar, female vocal", "Centre front, seated", "Lead chowki (one, shared), 8 × 4 ft"],
      ["Keyboard", "Right, **standing**", "No chowki; keyboard stand at standing height"],
      ...(b.octo ? [["Octopad", b.flute ? "Behind the tabla, **standing**" : "Beside the keyboard, **standing**", "No chowki; TOL brings the octopad and its stand"]] : []),
      ...(b.flute ? [["Flute", "Behind the keyboard, **standing**", "No chowki; mic on a boom stand"]] : []),
      ["Drums", "Back right corner, behind the keyboard", "Drum riser (section 3)"],
    ]) + table(["Item", "Requirement"], [
      ["Chowkis", "2 chowkis (tabla, lead), about 1 ft high, plain rug or cloth on top, no rocking or sliding"],
      ["Front edge", "Only wedges, 2 ambience mics and 2 IEM antennas"],
      ["Bass guitar", "Optional. If TOL adds a bass player, they stand beside the drum riser; TOL confirms in advance"],
    ])),
    sec(3, "Drums", table(["Item", "Requirement"], [
      ["Kit", "Full 5-piece acoustic kit, good condition, fresh heads: kick, snare, 2 rack toms, 1 floor tom, hi-hat, 2 crash, 1 ride. All stands, kick pedal, hi-hat pedal, drum key"],
      ["Riser", drumsRiser],
      ["Throne", "Padded, height-adjustable"],
      ["Shield", "Clear acrylic, at least 5 ft high, covering the front and both sides of the kit, no gaps"],
      ["TOL brings", b.octo ? "Drum sticks, octopad, its stand and power adapter" : "Drum sticks"],
    ]), "Organiser provides"),
    sec(4, "Power and fans", table(["Item", "Requirement"], [
      ["Audio power", "Separate 16 A+, 230 V audio line, not shared with lights, LED or AC (details in Part B)"],
      ["Lights power", "Separate circuit sized for the full lighting rig"],
      ["LED power", "On its own circuit, not the audio line"],
      ["Fans", "4 quiet BLDC fans (16 in pedestal / tower): F1 behind tabla, F2 behind the centre of the lead chowki, F3 beside the keyboard, F4 beside the drum riser"],
      ["Fan setting", "At least 3 ft from any mic, aimed at the performer's chest, speed 1–2, no oscillation. Test with mics open; if noise is heard, lower or move the fan"],
      ["Hall AC", "Quiet mode, vents not aimed at the stage"],
    ])),
    sec(5, "Lighting", table(["Item", "Requirement"], [
      ["Stage wash", "Full-stage wash in warm or neutral tones that suit a devotional setting"],
      ["Accent lights", "LED par cans or moving heads on the vocalists, DMX controlled (optional)"],
      ["Operator", "Lighting operator present at soundcheck"],
    ])),
    sec(6, "LED wall", table(["Item", "Requirement"], [
      ["Required", "**Mandatory for every show**"],
      ["Size", "**As per stage size**: the full width of the back of the stage (24 ft for a 24 ft stage), as high as the venue allows"],
      ["Depth", "No deeper than 6 in, so it stays within the 16 ft stage depth"],
      ["Content", "Plays video from TOL's laptop. TOL confirms pixel pitch and video feed in advance"],
      ["Operator", "LED operator at FOH or a side position. Private talkback with the female vocalist (see Part B)"],
    ]), "Mandatory"),
    sec(7, "SFX", table(["Effect", "Rule"], [
      ["Haze, fog, cold pyro, confetti", "Allowed **only if TOL agrees in advance**. Tell TOL what is planned and when"],
      ["Flame or hot pyro", "Not allowed"],
      ["Anything that sets off smoke alarms or irritates voices", "Not allowed"],
    ])),
    sec(8, "Hospitality, hotel, travel and food", table(["Item", "Requirement"], [
      ["Team size", `**${b.travel} people** (${b.n} performers + 2 crew)`],
      ["Hotel", `Rooms on **double sharing** for all ${b.travel}, **at the event venue (preferred)**, otherwise as close as possible. Quiet rooms, check-in ready on arrival`],
      ["Travel", `Flights for all ${b.travel}, with allowance for instruments and gear (extra baggage or cabin as needed). TOL shares names and dates after booking`],
      ["Local transfers", "Comfortable cars with space for instruments: airport, hotel and venue, both ways. Driver's number shared in advance"],
      ["Food", "Pure vegetarian breakfast, lunch and dinner (as per show timing), plus tea or coffee and snacks at soundcheck"],
      ["Water", "Hot and cold water on stage and in the green room"],
      ["Green room", "Private room near the stage: seating, fan or AC, mirror, charging points, secure for instrument cases"],
      ["Conduct", "No alcohol, smoking or hookah during the event. Keep the stage area quiet during the performance"],
    ])),
    sec(9, "Before TOL arrives", table(["Item", "Requirement"], [
      ["Ready on stage", "Stage, 2 chowkis, keyboard stand, drum riser, kit, shield and throne in place; fans, lights, LED wall and SFX ready; power and green room ready"],
      ["Soundcheck", "**60 minutes, uninterrupted**, with nobody else on stage"],
      ["Timings", "Call, load-in and soundcheck times are shared when the booking is confirmed"],
    ])),
  ].join("");
}

function partB(b) {
  const layout = [
    ["Left", `Tabla, seated on the tabla chowki${b.flute ? "; octopad standing behind the tabla" : ""}`],
    ["Centre front", "Male vocal (left) and female vocal (right), seated on the shared lead chowki"],
    ["Right", `Keyboard, standing (no chowki)${b.octo && !b.flute ? "; octopad standing beside the keyboard" : ""}${b.flute ? "; flute standing behind the keyboard" : ""}`],
    ["Back right corner", "Drums on the riser, behind the keyboard"],
  ];
  return [
    sec(1, "Band", table(["IEM", "Performer", "Plays", "Vocal mic"], b.performers.map((p) => [String(p.iem), p.who, p.plays, p.vocal]))
      + table(["Position", "Who"], layout)),
    sec(2, `Inputs (${b.channels} channels)`, table(["Ch", "Source", "Mic / DI", "Stand"], b.inputs, "inputs")
      + table(["Item", "Detail"], [
        ["Phantom", "48 V needed"],
        ["Spares at stage box", "2 vocal mics + 1 SM57"],
        ["DI boxes", `BSS AR-133 / Radial J48 or equal (${b.dis} total: guitar 1, keyboard 2${b.octo ? ", octopad 2" : ""}${b.bass ? ", bass 1" : ""})`],
      ])),
    sec(3, "IEM, wedges and talkback", table(["Item", "Requirement"], [
      ["IEM systems", `**${b.n} stereo wireless systems + 1 spare bodypack** (Sennheiser ew IEM G4 / Shure PSM 300 or equal, legal frequencies, scanned)`],
      ["Earphones", "**Every bodypack comes with good-quality in-ear earphones**"],
      ["Antennas", "Combiner + 2 antennas on stands at the stage front, about 6 ft. Rack beside the stage box"],
      ["Batteries", `2 AA per pack + ${b.n * 2} spare`],
      ["Mixes", `${b.n} stereo mixes (${b.n * 2} outputs). Vocals pre-fader. Ambience mics (Ch 15–16) in every mix${b.silent.length ? `. ${b.silent.join(" and ")} ${b.silent.length > 1 ? "have" : "has"} no vocal mic` : ""}. If bass is added: +1 IEM and +1 DI`],
      ["Wedges", `3 powered wedges. W1, W2: 12" 2-way, 400 W or more, at the front (between the chowkis). W3: 15" on the drum riser`],
      ["Wedge mix", "One shared mix: **kick + ambience only**, no vocals"],
      ["Talkback (engineer)", `Engineer to all ${b.n} IEM mixes, never to PA or wedges`],
      ["Talkback (band)", "Musicians to engineer through the vocal mics + Ch 10, heard on closed-back headphones"],
      ["Talkback (LED)", "**Private two-way line** between the female vocalist and the LED operator (intercom, or console into her IEM). Tell TOL which"],
    ])),
    sec(4, "Console, PA and FOH", table(["Item", "Requirement"], [
      ["Console", `Digital, **32 inputs minimum**, 16 or more stereo-capable mix buses (${b.n} IEM stereo = ${b.n * 2}, plus the wedge mix), 48 V on all inputs, built-in talkback, reverb and delay (X32 / M32, SQ, Yamaha QL / CL or equal)`],
      ["Stage box", "24 in / 16 out or more, at the stage side. Cable reaches FOH with 10 m spare"],
      ["FOH position", "Stage centre line, clear view, not under a balcony. 6 ft table"],
      ["Engineer", "Stays from load-in to the end, with IEM experience. Closed-back headphones"],
      ["Recording", "Multitrack by USB preferred, else clean stereo. Tell TOL which in advance"],
      ["PA up to 150 people", `2 × 15" tops + 1 × 18" sub`],
      ["PA 150–500 people", "4 tops or a small line array + 2 subs"],
      ["PA over 500 people", "Line array (3+ modules a side) + 2–4 subs, delays if deep; send TOL a system plan"],
      ["PA coverage", "Even to the last row. Rung out before TOL arrives"],
      ["Spares", "1 vocal mic, XLRs, gaffer tape, batteries"],
    ])),
    sec(5, "Stands, cables and power", table(["Item", "Requirement"], [
      ["Mic stands", `${b.flute ? 8 : 7} boom, 1 short boom (snare), 4 tall boom (2 overheads + **2 for tabla**), 3 spare (2 boom + 1 tall). 16 clips. Quiet clutches, round or compact bases`],
      ["Guitar stand", "Lead chowki, male side"],
      ["Keyboard stand", "Heavy double-braced X, at **standing height** (TOL confirms height)"],
      ["Laptop stand", "Small, adjustable (lead chowki, female side)"],
      ["Cables", `${b.channels} XLR + 4 spare (5–10 m), ${b.n * 2} short XLR (rack), 3 XLR for wedges, 2 cable ramps. Label both ends. Run along the hall edge; tape down in the cable lane behind the performers`],
      ["Audio power", "Dedicated 230 V, 16 A+ line, separate from lights / LED / AC. Earth-neutral under 3 V. Generator far from the stage, stable 230 V. 1 kVA UPS optional"],
      ["Power boards", `${b.boards} boards (4+ sockets, ISI): P1 behind tabla, P2 behind the lead chowki, P3 beside the keyboard${b.octo && !b.flute ? " (keyboard + octopad)" : ""}, P4 on the drum riser${b.flute ? ", P5 behind the tabla (octopad)" : ""}. Plus a 6-way board at the rack and at FOH`],
    ])),
    sec(6, "Before TOL arrives and at soundcheck", table(["Item", "Requirement"], [
      ["Ready before TOL arrives", `PA rung out, FOH set, stage box and rack placed, all mics and DIs set, ${b.n} IEMs on clear frequencies, wedges placed, talkback working (including female vocal to LED operator), power and earth tested, cables taped, recording ready`],
      ["Soundcheck", "**60 minutes, uninterrupted**: line check, each performer sets their IEM mix, wedges low with no feedback, fans on with mics open, talkback both ways, recording test"],
      ["Please confirm to TOL", "Console model and recording method · IEM system and LED-operator talkback method · PA list for the crowd size"],
      ["Timings", "Call, load-in and soundcheck times are shared when the booking is confirmed"],
    ])),
  ].join("");
}

// ---------- Stage layout illustration (front view, as seen from the audience) ----------
function rng(seed) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }

function stageSvg(b) {
  const W = 1500, H = 930, cx = 750, cxL = cx + 18;
  const r = rng(7 + b.n);
  let stars = "";
  for (let i = 0; i < 170; i++) {
    const x = 70 + r() * 1360, y = 190 + r() * 250, s = r();
    stars += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(s * 1.8 + 0.4).toFixed(2)}" fill="#fff" opacity="${(0.35 + s * 0.6).toFixed(2)}"/>`;
  }
  // truss lattice
  let lattice = "";
  for (let x = 40; x < 1460; x += 22) lattice += `<path d="M${x} 150 L${x + 11} 172 L${x + 22} 150" stroke="#3a3a3a" stroke-width="2" fill="none"/>`;
  let towers = "";
  for (const tx of [30, 1440]) {
    towers += `<rect x="${tx}" y="150" width="30" height="430" fill="none" stroke="#2a2a2a" stroke-width="4"/>`;
    for (let y = 150; y < 580; y += 22) towers += `<path d="M${tx} ${y} L${tx + 30} ${y + 11} L${tx} ${y + 22}" stroke="#3a3a3a" stroke-width="2" fill="none"/>`;
    towers += `<rect x="${tx - 8}" y="572" width="46" height="14" fill="#222"/>`;
  }
  // lights + beams
  let lights = "";
  const lx = [120, 250, 380, 510, 990, 1120, 1250, 1380];
  lx.forEach((x, i) => {
    const toward = x < cx ? 1 : -1;
    lights += `<polygon points="${x - 8},186 ${x + 8},186 ${x + toward * 110 + 70},470 ${x + toward * 110 - 70},470" fill="url(#beam)" opacity="0.55"/>`;
    lights += `<rect x="${x - 16}" y="168" width="32" height="22" rx="5" fill="#1b1b1b"/><circle cx="${x}" cy="190" r="9" fill="#ffe9a8"/><circle cx="${x}" cy="190" r="4" fill="#fff"/>`;
  });
  [640, 860].forEach((x) => { lights += `<rect x="${x - 14}" y="168" width="28" height="20" rx="5" fill="#1b1b1b"/><circle cx="${x}" cy="188" r="8" fill="#9fb8ff"/><circle cx="${x}" cy="188" r="3.5" fill="#fff"/>`; });

  // generic box (riser / chowki) in slight perspective: top face + front face + label plate
  const box = (x, w, topY, depthPx, frontH, title, dims, sub) => {
    const inset = depthPx * 0.35;
    return `<polygon points="${x + inset},${topY} ${x + w - inset},${topY} ${x + w},${topY + depthPx} ${x},${topY + depthPx}" fill="url(#wood)" stroke="#4a3626" stroke-width="1.5"/>
      <rect x="${x}" y="${topY + depthPx}" width="${w}" height="${frontH}" fill="url(#skirt)"/>
      <g><rect x="${x + w / 2 - Math.min(w / 2 - 40, 170)}" y="${topY + depthPx + 8}" width="${Math.min(w - 80, 340)}" height="${sub ? 58 : 44}" rx="3" fill="#141414" stroke="#b9975b" stroke-width="1.2"/>
      <text x="${x + w / 2}" y="${topY + depthPx + 27}" text-anchor="middle" class="plate">${esc(title)}</text>
      <text x="${x + w / 2}" y="${topY + depthPx + 45}" text-anchor="middle" class="plate2">${esc(dims)}</text>
      ${sub ? `<text x="${x + w / 2}" y="${topY + depthPx + 60}" text-anchor="middle" class="plate3">${esc(sub)}</text>` : ""}</g>`;
  };
  // seated performer: torso + head + crossed legs, sitting on surface y
  const seated = (x, y, shirt = "#17171b") => `<ellipse cx="${x}" cy="${y - 10}" rx="52" ry="14" fill="#1f1f24"/>
      <path d="M${x - 30} ${y - 16} Q${x - 34} ${y - 70} ${x - 22} ${y - 92} L${x + 22} ${y - 92} Q${x + 34} ${y - 70} ${x + 30} ${y - 16} Z" fill="${shirt}"/>
      <rect x="${x - 6}" y="${y - 104}" width="12" height="14" fill="#b07a55"/>
      <circle cx="${x}" cy="${y - 116}" r="16" fill="#c08a62"/><path d="M${x - 16} ${y - 120} Q${x} ${y - 140} ${x + 16} ${y - 120} Q${x + 10} ${y - 130} ${x} ${y - 131} Q${x - 10} ${y - 130} ${x - 16} ${y - 120}" fill="#1a1210"/>`;
  const standing = (x, y) => `<rect x="${x - 15}" y="${y - 62}" width="12" height="62" fill="#1f1f24"/><rect x="${x + 3}" y="${y - 62}" width="12" height="62" fill="#1f1f24"/>
      <path d="M${x - 26} ${y - 60} Q${x - 30} ${y - 120} ${x - 20} ${y - 140} L${x + 20} ${y - 140} Q${x + 30} ${y - 120} ${x + 26} ${y - 60} Z" fill="#17171b"/>
      <rect x="${x - 6}" y="${y - 152}" width="12" height="14" fill="#b07a55"/><circle cx="${x}" cy="${y - 164}" r="15" fill="#c08a62"/>
      <path d="M${x - 15} ${y - 168} Q${x} ${y - 186} ${x + 15} ${y - 168} Q${x} ${y - 177} ${x - 15} ${y - 168}" fill="#1a1210"/>`;
  const micStand = (x, y, h, toX) => `<line x1="${x}" y1="${y}" x2="${x}" y2="${y - h}" stroke="#222" stroke-width="3"/><line x1="${x}" y1="${y - h}" x2="${toX}" y2="${y - h - 14}" stroke="#222" stroke-width="3"/>
      <rect x="${toX - 5}" y="${y - h - 22}" width="10" height="14" rx="4" fill="#333"/><path d="M${x - 16} ${y} L${x} ${y - 8} L${x + 16} ${y}" stroke="#222" stroke-width="3" fill="none"/>`;
  const wedge = (x, y, id, who) => `<polygon points="${x - 38},${y} ${x + 38},${y} ${x + 30},${y - 40} ${x - 30},${y - 40}" fill="#222" stroke="#000"/><rect x="${x - 22}" y="${y - 32}" width="44" height="24" rx="4" fill="#2e2e2e"/><circle cx="${x}" cy="${y - 20}" r="9" fill="#151515"/>
      <text x="${x}" y="${y + 20}" text-anchor="middle" class="tag">${id}</text>${who ? `<text x="${x}" y="${y + 35}" text-anchor="middle" class="tiny">${esc(who)}</text>` : ""}`;
  const iem = (x, y, nn) => `<g><circle cx="${x}" cy="${y}" r="13" fill="#6b4fa0"/><text x="${x}" y="${y + 4.5}" text-anchor="middle" class="badge">${nn}</text></g>`;
  const fan = (x, y, id) => `<g><line x1="${x}" y1="${y}" x2="${x}" y2="${y - 40}" stroke="#555" stroke-width="3"/><circle cx="${x}" cy="${y - 52}" r="15" fill="#e9eef3" stroke="#556" stroke-width="2"/><path d="M${x} ${y - 52} l0 -11 M${x} ${y - 52} l10 6 M${x} ${y - 52} l-10 6" stroke="#556" stroke-width="2"/><text x="${x}" y="${y - 72}" text-anchor="middle" class="tiny b">${id}</text></g>`;
  const power = (x, y, id) => `<g><rect x="${x - 14}" y="${y - 10}" width="28" height="12" rx="2" fill="#f2c94c" stroke="#8a6d1f"/><text x="${x}" y="${y + 16}" text-anchor="middle" class="tiny b">${id}</text></g>`;

  // positions (as seen from the audience)
  const riserPx = 340, riserX = 1070, kx = riserX + riserPx / 2; // drums: back right corner
  const sideY = 580, standY = 690, leadY = 700;
  let g = "";
  const label = (x, y, t1, t2, dark) => `<text x="${x}" y="${y}" text-anchor="middle" class="lbl${dark ? " d" : ""}">${t1}</text>${t2 ? `<text x="${x}" y="${y + 15}" text-anchor="middle" class="lbl2${dark ? " d" : ""}">${t2}</text>` : ""}`;
  const octoPad = (x, y) => `<rect x="${x - 32}" y="${y}" width="64" height="22" rx="3" fill="#2b2b2b" stroke="#888"/><rect x="${x - 27}" y="${y + 4}" width="54" height="14" fill="#444"/><line x1="${x}" y1="${y + 22}" x2="${x}" y2="${y + 95}" stroke="#333" stroke-width="3"/><path d="M${x - 20} ${y + 95} L${x} ${y + 80} L${x + 20} ${y + 95}" stroke="#333" stroke-width="3" fill="none"/>`;
  // drum riser, back right corner
  g += box(riserX, riserPx, 408, 24, 46, "DRUM RISER", `${b.riserW} FT (W) × 7 FT (D) × 1 FT (H)`);
  g += `<g>
    <rect x="${kx - 120}" y="282" width="62" height="148" fill="#cfe3f5" opacity="0.28" stroke="#9fc1dd"/><rect x="${kx - 58}" y="276" width="116" height="154" fill="#cfe3f5" opacity="0.22" stroke="#9fc1dd"/><rect x="${kx + 58}" y="282" width="62" height="148" fill="#cfe3f5" opacity="0.28" stroke="#9fc1dd"/>
    ${seated(kx, 400).replace(/ellipse[^/]*\/>/, "")}
    <ellipse cx="${kx - 70}" cy="330" rx="34" ry="6" fill="#c9a34a"/><line x1="${kx - 70}" y1="330" x2="${kx - 70}" y2="420" stroke="#333" stroke-width="2"/>
    <ellipse cx="${kx + 74}" cy="318" rx="38" ry="6" fill="#c9a34a"/><line x1="${kx + 74}" y1="318" x2="${kx + 74}" y2="420" stroke="#333" stroke-width="2"/>
    <ellipse cx="${kx - 30}" cy="352" rx="20" ry="13" fill="#202020" stroke="#777"/><ellipse cx="${kx + 30}" cy="352" rx="20" ry="13" fill="#202020" stroke="#777"/>
    <circle cx="${kx}" cy="394" r="34" fill="#1a1a1a" stroke="#b9975b" stroke-width="3"/><circle cx="${kx}" cy="394" r="22" fill="#262626"/>
    <rect x="${kx + 44}" y="372" width="36" height="44" rx="6" fill="#1f1f1f" stroke="#777"/><ellipse cx="${kx - 58}" cy="380" rx="18" ry="9" fill="#2a2a2a" stroke="#888"/>
    ${label(kx, 246, "ACOUSTIC DRUMS", "(WITH ACRYLIC SHIELD)")}
  </g>`;
  g += iem(kx + 26, 300, 5);
  g += wedge(riserX + 38, 428, "", "") + `<text x="${riserX + 38}" y="378" text-anchor="middle" class="tag w">W3</text>`;
  g += power(riserX + 20, 452, "P4");
  // flute (7 pcs): standing behind the keyboard
  if (b.flute) {
    const fx = 995, fy = 560;
    g += standing(fx, fy) + `<line x1="${fx - 8}" y1="${fy - 150}" x2="${fx + 62}" y2="${fy - 142}" stroke="#d9c27a" stroke-width="5" stroke-linecap="round"/>` + micStand(fx + 62, fy, 150, fx + 22)
      + label(fx, fy - 205, "FLUTE", "STANDING") + iem(fx + 28, fy - 150 - 30, 7);
  }
  g += fan(riserX + riserPx - 24, 432, "F4");
  // tabla chowki (left) and, in 7 pcs, the octopad standing behind the tabla
  const tabX = 90, tabW = 330, tX = tabX + tabW / 2;
  if (b.flute) {
    const ox = 385, oy = 560;
    g += standing(ox, oy) + octoPad(ox, oy - 92) + label(ox, oy - 205, "OCTOPAD", "STANDING") + iem(ox + 28, oy - 180, 6) + power(ox + 58, oy - 4, "P5");
  }
  g += fan(tabX + 40, sideY - 6, "F1");
  g += box(tabX, tabW, sideY, 22, 50, "TABLA CHOWKI", "6 FT × 3 FT × 1 FT (H)");
  g += seated(tX, sideY + 12) + `<g><path d="M${tX - 54} ${sideY - 4} Q${tX - 54} ${sideY - 40} ${tX - 30} ${sideY - 40} Q${tX - 8} ${sideY - 40} ${tX - 8} ${sideY - 4} Z" fill="#6e4423" stroke="#c9a34a" stroke-width="2"/><ellipse cx="${tX - 31}" cy="${sideY - 40}" rx="22" ry="6" fill="#e8d9b8"/><circle cx="${tX - 31}" cy="${sideY - 40}" r="5" fill="#222"/>
    <path d="M${tX + 10} ${sideY - 4} L${tX + 14} ${sideY - 36} L${tX + 42} ${sideY - 36} L${tX + 46} ${sideY - 4} Z" fill="#8a5a2b" stroke="#c9a34a" stroke-width="2"/><ellipse cx="${tX + 28}" cy="${sideY - 36}" rx="15" ry="5" fill="#e8d9b8"/><circle cx="${tX + 28}" cy="${sideY - 36}" r="4" fill="#222"/></g>`;
  g += micStand(tX - 92, sideY + 4, 128, tX - 40) + micStand(tX + 92, sideY + 4, 128, tX + 34); // tall booms
  g += label(tX - (b.flute ? 40 : 0), sideY - 180, "TABLA", "2 × SAMSON C02 · TALL BOOMS") + iem(tX + 34, sideY - 110, 1);
  g += power(tabX + tabW - 30, sideY + 4, "P1");
  // keyboard (right, standing, no chowki); in 6 pcs the octopad stands beside it
  const kbX = b.octo && !b.flute ? 1280 : 1250;
  if (b.octo && !b.flute) {
    const ox = 1095;
    g += standing(ox, standY) + octoPad(ox, standY - 92) + label(ox, standY + 22, "OCTOPAD", "STANDING", true) + iem(ox + 28, standY - 180, 6);
  }
  g += standing(kbX, standY) + `<g><rect x="${kbX - 80}" y="${standY - 98}" width="160" height="18" rx="3" fill="#1d1d1d" stroke="#666"/><rect x="${kbX - 72}" y="${standY - 92}" width="144" height="8" fill="#f4f4f4"/>
    ${Array.from({ length: 14 }, (_, i) => `<rect x="${kbX - 68 + i * 10}" y="${standY - 92}" width="5" height="5" fill="#111"/>`).join("")}
    <path d="M${kbX - 62} ${standY - 80} L${kbX + 62} ${standY} M${kbX + 62} ${standY - 80} L${kbX - 62} ${standY}" stroke="#333" stroke-width="4"/></g>`;
  g += micStand(kbX + 100, standY, 150, kbX + 24);
  g += label(kbX, standY + 22, "KEYBOARD", "STANDING · SUPPORTING VOCAL", true) + iem(kbX + 30, standY - 180, 4);
  g += power(kbX - 100, standY, "P3") + fan(1405, standY, "F3");
  // lead chowki centre front
  const lw = 420, lx0 = cx - lw / 2;
  g += box(lx0, lw, leadY, 24, 54, "LEAD CHOWKI (SHARED)", "8 FT × 4 FT × 1 FT (H)", "MALE VOCAL & GUITAR · FEMALE VOCAL & LAPTOP");
  const mX = cx - 110, fX = cx + 110;
  g += fan(cx + 62, leadY - 4, "F2");
  g += seated(mX, leadY + 14) + `<g><ellipse cx="${mX - 4}" cy="${leadY - 34}" rx="30" ry="22" fill="#c98a3c" stroke="#7a4a1c" stroke-width="2"/><ellipse cx="${mX + 18}" cy="${leadY - 46}" rx="20" ry="15" fill="#c98a3c" stroke="#7a4a1c" stroke-width="2"/>
    <circle cx="${mX + 6}" cy="${leadY - 38}" r="7" fill="#3a2410"/><path d="M${mX + 30} ${leadY - 54} L${mX + 78} ${leadY - 80}" stroke="#5a3a1c" stroke-width="7" stroke-linecap="round"/></g>`;
  g += micStand(mX - 70, leadY + 6, 110, mX - 4);
  g += seated(fX, leadY + 14, "#1b1b20") + `<path d="M${fX - 16} ${leadY - 128} Q${fX - 26} ${leadY - 90} ${fX - 20} ${leadY - 74} L${fX - 12} ${leadY - 112} Z" fill="#1a1210"/>`;
  g += micStand(fX + 70, leadY + 6, 110, fX + 4);
  g += `<g><line x1="${cxL}" y1="${leadY + 4}" x2="${cxL}" y2="${leadY - 44}" stroke="#222" stroke-width="3"/><rect x="${cxL - 22}" y="${leadY - 66}" width="44" height="26" rx="3" fill="#aeb4bb" stroke="#555"/><rect x="${cxL - 26}" y="${leadY - 42}" width="52" height="5" fill="#777"/>
    <text x="${cxL}" y="${leadY - 74}" text-anchor="middle" class="tiny b">LAPTOP</text></g>`;
  g += `<text x="${mX}" y="${leadY - 186}" text-anchor="middle" class="lbl d">MALE VOCAL</text><text x="${mX}" y="${leadY - 171}" text-anchor="middle" class="lbl2 d">+ ACOUSTIC GUITAR</text>` + iem(mX + 34, leadY - 112, 2);
  g += `<text x="${fX}" y="${leadY - 186}" text-anchor="middle" class="lbl d">FEMALE VOCAL</text><text x="${fX}" y="${leadY - 171}" text-anchor="middle" class="lbl2 d">LYRICS ON LAPTOP</text>` + iem(fX + 34, leadY - 112, 3);
  g += power(lx0 + 34, leadY + 4, "P2");
  // front edge: wedges, ambience mics, antennas
  const frontY = 870;
  g += wedge(lx0 - 70, frontY - 32, "W1", "") + wedge(lx0 + lw + 70, frontY - 32, "W2", "");
  g += `<g>${[[cx - 440, "A1"], [cx + 440, "A2"]].map(([x, id]) => `<line x1="${x}" y1="${frontY - 10}" x2="${x}" y2="${frontY - 76}" stroke="#222" stroke-width="3"/><rect x="${x - 4}" y="${frontY - 96}" width="8" height="22" rx="3" fill="#888"/><text x="${x}" y="${frontY + 8}" text-anchor="middle" class="tag">${id}</text>`).join("")}
    ${[[110, "ANT"], [1390, "ANT"]].map(([x]) => `<line x1="${x}" y1="${frontY - 6}" x2="${x}" y2="${frontY - 110}" stroke="#222" stroke-width="3"/><path d="M${x - 12} ${frontY - 120} L${x} ${frontY - 108} L${x + 12} ${frontY - 120}" stroke="#222" stroke-width="3" fill="none"/>`).join("")}
    <text x="110" y="${frontY + 10}" text-anchor="middle" class="tiny b">IEM ANTENNA</text><text x="1390" y="${frontY + 10}" text-anchor="middle" class="tiny b">IEM ANTENNA</text></g>`;
  g += `<text x="${cx}" y="${frontY + 44}" text-anchor="middle" class="aud">▼  AUDIENCE  ▼</text>`;

  return `<svg viewBox="0 125 ${W} ${H - 105}" xmlns="http://www.w3.org/2000/svg" class="stage">
  <defs>
    <radialGradient id="sky" cx="50%" cy="45%" r="75%"><stop offset="0" stop-color="#5b3aa8"/><stop offset="0.45" stop-color="#271a5c"/><stop offset="1" stop-color="#0b0b24"/></radialGradient>
    <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd773" stop-opacity="0.95"/><stop offset="1" stop-color="#ffd773" stop-opacity="0"/></linearGradient>
    <linearGradient id="wood" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6d5340"/><stop offset="1" stop-color="#4b3829"/></linearGradient>
    <linearGradient id="skirt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c1c1c"/><stop offset="1" stop-color="#050505"/></linearGradient>
    <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e9e9ec"/><stop offset="1" stop-color="#f8f8f9"/></linearGradient>
  </defs>
  <style>
    .plate{font:700 17px Arial,Helvetica,sans-serif;fill:#fff;letter-spacing:.5px}.plate2{font:600 14px Arial,Helvetica,sans-serif;fill:#fff}.plate3{font:600 11px Arial,Helvetica,sans-serif;fill:#e7d3a8}
    .lbl{font:700 15px Arial,Helvetica,sans-serif;fill:#fff;letter-spacing:.6px}.lbl2{font:600 12px Arial,Helvetica,sans-serif;fill:#e6e1ff}.d{fill:#1d1a18}
    .tag{font:800 17px Arial,Helvetica,sans-serif;fill:#111}.tiny{font:600 11px Arial,Helvetica,sans-serif;fill:#222;stroke:#fff;stroke-width:3px;paint-order:stroke}.tag.w{fill:#fff;stroke:#111;stroke-width:3px;paint-order:stroke}.b{font-weight:800}
    .badge{font:800 13px Arial,Helvetica,sans-serif;fill:#fff}.aud{font:800 15px Arial,Helvetica,sans-serif;fill:#8a7a66;letter-spacing:4px}
    .led{font:800 13px Arial,Helvetica,sans-serif;fill:#ffffff;letter-spacing:2px;opacity:.85}
  </style>
  <rect x="0" y="0" width="${W}" height="${H + 20}" fill="url(#floor)"/>
  <rect x="45" y="172" width="1410" height="300" fill="url(#sky)"/>${stars}
  <text x="${cx - 260}" y="208" text-anchor="middle" class="led">LED WALL — FULL STAGE WIDTH · MANDATORY</text>
  ${lights}
  <rect x="30" y="140" width="1440" height="34" fill="none" stroke="#2a2a2a" stroke-width="4"/>${lattice}${towers}
  <polygon points="45,472 1455,472 1480,${H - 12} 20,${H - 12}" fill="#efeff1" stroke="#d6d6da"/>
  ${g}
</svg>`;
}

function layoutPage(b) {
  const mixes = b.performers.map((p) => `<li><b>IEM ${p.iem}</b> · ${esc(p.who)}${p.who === "Male vocal" ? " & guitar" : p.who === "Drums" ? " + supporting vocal" : ""}</li>`).join("");
  return `<div class="layout">
  <div class="lhead"><div><div class="brand">TOGETHER, OUT LOUD</div><div class="set">${b.n} PCS SET – STAGE LAYOUT</div>
    <div class="size">STAGE SIZE: 24 FT (W) × 16 FT (D) × 3 FT (H) · MIN. 20 × 16 FT</div></div>
    <div class="keynotes"><b>KEY STAGE NOTES</b><ul><li>Tabla and lead vocals seated on chowkis (1 ft high)</li><li>Keyboard${b.octo ? ", octopad" : ""}${b.flute ? ", flute" : ""} stand – no chowki</li><li>Drums back right, riser with acrylic shield</li><li>LED wall full stage width – mandatory</li><li>Lights, SFX &amp; LED content as per show design</li></ul></div></div>
  ${stageSvg(b)}
  <p class="view">Front view, as seen from the audience. Not to scale.</p>
  <div class="boxes">
    <div class="bx"><b>LEGEND</b><ul class="leg"><li><i class="w"></i>W1–W3 stage wedge</li><li><i class="i">1</i>IEM mix number</li><li><i class="f"></i>F1–F4 quiet fan</li><li><i class="p"></i>P1–P${b.boards} power board</li><li><i class="a"></i>A1–A2 ambience mic</li></ul></div>
    <div class="bx v"><b>IEM MIXES (${b.n})</b><ul>${mixes}</ul><div class="small">Wedges W1–W3: kick + ambience only</div></div>
    <div class="bx bl"><b>BY THE ORGANISER</b><ul><li>Acoustic drum kit with cymbals</li><li>Drum throne + acrylic shield</li><li>Drum riser ${b.riserW} × 7 ft + 2 chowkis</li><li>LED wall, lights, 4 fans</li><li>All mics, DIs, stands, cables</li><li>${b.n} IEMs + 1 spare, 3 wedges</li><li>Keyboard (standing height), guitar &amp; laptop stands</li></ul></div>
    <div class="bx g"><b>POWER</b><ul><li>Dedicated 16 A+, 230 V audio line</li><li>Separate circuits for lights and LED</li><li>${b.boards} boards on stage (P1–P${b.boards}), 4+ sockets each</li><li>6-way board at rack and FOH</li></ul></div>
    <div class="bx o"><b>NOTES</b><ul><li>Soundcheck: 60 min, uninterrupted</li><li>Every performer: 1 IEM with earphones</li><li>Stage clean, carpeted, free of obstructions</li><li>Tabla: 2 × Samson C02 on tall booms</li><li>Bass guitar optional (TOL confirms)</li></ul></div>
  </div>
  <div class="bar">STAGE 24 × 16 FT (MIN. 20 × 16)  |  LED WALL MANDATORY, AS PER STAGE SIZE  |  CONTACT: ${esc(CONTACT.toUpperCase())}</div>
</div>`;
}

function page(b) {
  const glance = table(["Item", "Detail"], [
    ["Band", `${b.label}: ${b.performers.map((p) => p.who).join(", ")}`],
    ["Travelling team", `${b.travel} people (${b.n} performers + 2 crew)`],
    ["Stage", "24 ft (W) × 16 ft (D), at least 3 ft high. Minimum 20 × 16 ft"],
    ["LED wall", "**Mandatory**, as per stage size (full width of the back of the stage)"],
    ["Sound", `${b.channels} input channels, ${b.n} stereo IEM mixes + 3 wedges`],
    ["Soundcheck", "60 minutes, uninterrupted"],
    ["Contact", CONTACT],
    ["How to read this", "**Part A**: for the event manager / organiser. **Part B**: for the sound vendor. **Last page**: stage layout. Please read all of it"],
  ], "glance");
  return `<!doctype html><html><head><meta charset="utf-8"><title>TOL Technical Rider – ${b.n} pcs</title><style>
@page{size:A4;margin:12mm 11mm 14mm}
*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#1d1a18;font-size:10.6px;line-height:1.38;margin:0}
.cover{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #722F37;padding-bottom:8px;margin-bottom:10px}
.cover h1{font-family:Impact,"Arial Narrow",Arial,sans-serif;font-weight:400;font-size:34px;letter-spacing:1px;margin:0;color:#1d1a18}
.cover .s{font-size:13px;color:#722F37;font-weight:700;letter-spacing:.5px}.cover .r{text-align:right;font-size:10px;color:#6b5f55}
.cover .r b{display:block;font-size:12px;color:#1d1a18}
.note{background:#FFF4D6;border:1px solid #E4C66B;padding:6px 9px;font-weight:700;margin:0 0 10px;border-radius:3px}
h2{font-family:Impact,"Arial Narrow",Arial,sans-serif;font-weight:400;font-size:20px;letter-spacing:.8px;color:#fff;background:#722F37;padding:5px 10px;margin:14px 0 8px;border-radius:2px}
h2 small{font-family:Arial;font-size:10.5px;letter-spacing:0;opacity:.9;margin-left:8px}
section{break-inside:avoid;margin-bottom:9px}
h3{font-size:12.5px;margin:0 0 4px;color:#722F37;display:flex;align-items:center;gap:6px}h3 span{display:inline-flex;width:19px;height:19px;border-radius:50%;background:#C1602B;color:#fff;font-size:10.5px;align-items:center;justify-content:center}
h3 .tag{font-style:normal;font-size:9.5px;background:#C1602B;color:#fff;padding:1px 7px;border-radius:9px;letter-spacing:.4px;text-transform:uppercase}
table{width:100%;border-collapse:collapse;margin:0 0 5px;border:1px solid #E2D3CE}
th{background:#F3E4E1;color:#722F37;text-align:left;font-size:9.6px;text-transform:uppercase;letter-spacing:.5px;padding:4px 7px;border-bottom:1.5px solid #C9A9A2}
td{padding:4px 7px;vertical-align:top;border-bottom:1px solid #EFE4E0}tr:nth-child(even) td{background:#FCF8F6}
td.k{font-weight:700;width:27%;color:#2a2220}table.inputs td.k{width:9%;white-space:nowrap}table.glance td.k{width:22%}
.pb{break-before:page}
.layout{break-before:page}
.lhead{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:6px}
.brand{font-family:Impact,"Arial Narrow",Arial,sans-serif;font-size:30px;letter-spacing:1px;line-height:1}.set{font-family:Impact,"Arial Narrow",Arial,sans-serif;font-size:17px;margin:3px 0 5px}
.size{display:inline-block;background:#12172e;color:#fff;font-weight:700;font-size:10px;padding:4px 8px;border-radius:2px;letter-spacing:.3px}
.keynotes{border:1.5px solid #222;padding:5px 9px;font-size:9.2px;min-width:240px}.keynotes b{display:block;text-align:center;font-size:11px;letter-spacing:.5px}
.keynotes ul{margin:3px 0 0;padding-left:13px}
svg.stage{width:100%;height:auto;display:block;border:1px solid #ddd}
.view{font-size:9px;color:#6b5f55;text-align:right;margin:2px 0 6px}
.boxes{display:grid;grid-template-columns:1fr 1.15fr 1.3fr 1.15fr 1.2fr;gap:6px}
.bx{border:1.5px solid #333;padding:5px 7px;font-size:8.9px;border-radius:2px}.bx b{display:block;text-align:center;font-size:10px;margin-bottom:3px;letter-spacing:.3px}
.bx ul{margin:0;padding-left:12px}.bx li b{display:inline;text-align:left;font-size:inherit;margin:0}.bx li{margin:1px 0}.bx .small{font-size:8.3px;color:#555;margin-top:3px}
.bx.v{border-color:#6b4fa0}.bx.v b{color:#6b4fa0}.bx.bl{border-color:#2b5fa8}.bx.bl b{color:#2b5fa8}.bx.g{border-color:#2f7a47}.bx.g b{color:#2f7a47}.bx.o{border-color:#d0632b}.bx.o b{color:#d0632b}
ul.leg{list-style:none;padding:0}ul.leg i{display:inline-block;width:14px;height:10px;margin-right:5px;vertical-align:middle;font-style:normal}
ul.leg .w{background:#222;clip-path:polygon(10% 0,90% 0,100% 100%,0 100%)}ul.leg .i{background:#6b4fa0;color:#fff;border-radius:50%;width:12px;height:12px;font-size:8px;text-align:center;line-height:12px;font-weight:700}
ul.leg .f{border:2px solid #556;border-radius:50%;width:11px;height:11px;background:#e9eef3}ul.leg .p{background:#f2c94c;border:1px solid #8a6d1f}ul.leg .a{background:#888;width:5px;margin:0 9px 0 4px}
.bar{background:#12172e;color:#fff;font-weight:700;font-size:9.2px;text-align:center;padding:6px;margin-top:6px;letter-spacing:.3px}
</style></head><body>
<div class="cover"><div><h1>TECHNICAL RIDER</h1><div class="s">TOGETHER, OUT LOUD · ${esc(b.label.toUpperCase())}</div></div>
<div class="r"><b>Version 3 · December 2026</b>Bhajan Jamming · Musical Pheras · Devotional Satsang · Shraddhanjali Satsang</div></div>
<div class="note">Please confirm all details with the band before the event.</div>
${sec("i", "At a glance", glance)}
<h2>PART A · ORGANISER REQUIREMENTS <small>for the event manager</small></h2>
${partA(b)}
<h2 class="pb">PART B · SOUND REQUIREMENTS <small>for the sound vendor. The organiser arranges stage, chowkis, drum kit, riser, shield, LED, lights and fans; the sound vendor supplies sound only</small></h2>
${partB(b)}
${layoutPage(b)}
</body></html>`;
}

const browser = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find((p) => fs.existsSync(p));
const keepHtml = process.argv.includes("--html");
for (const n of [5, 6, 7]) {
  const b = band(n);
  const html = path.join(OUT, `Technical Rider_${n} pcs.html`), pdf = path.join(OUT, `Technical Rider_${n} pcs.pdf`);
  fs.writeFileSync(html, page(b));
  execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-pdf-header-footer", "--print-to-pdf-no-header", `--print-to-pdf=${pdf}`, "file:///" + html.replace(/\\/g, "/")], { stdio: "ignore" });
  if (!keepHtml) fs.unlinkSync(html);
  console.log(`${n} pcs → ${pdf} (${fs.statSync(pdf).size} bytes)`);
}
