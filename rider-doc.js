// Tech rider (5 / 6 / 7 pcs) built from an editable template (Settings → 🎛 Tech rider).
// The template is plain data: sections of tables, rows that can be limited to some band sizes ("s": "6,7"),
// and {placeholders} filled per size. The stage drawing follows the band size and isn't part of the template.
// Served at /tech-rider/:pcs (Save as PDF from the browser). Stored in message_templates key 'tech_rider_template'.
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmt = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
const EV = require("./rider-event");
const SIZES = [5, 6, 7];
const R = (c, s) => (s ? { c, s } : { c });

const DEFAULT_TEMPLATE = {
  v: 1,
  contact: "Ashwin (TOL Sound Coordinator) · +91 98323 02004",
  header: {
    title: "TECHNICAL RIDER",
    versionLine: "Version 3 · December 2026",
    formats: "Bhajan Jamming · Musical Pheras · Devotional Satsang · Shraddhanjali Satsang",
    note: "Please confirm all details with the band before the event.",
  },
  labels: { 5: "5 pcs", 6: "6 pcs (with Octopad)", 7: "7 pcs (with Octopad + Flute)" },
  partHeads: {
    A: { title: "PART A · ORGANISER REQUIREMENTS", sub: "for the event manager" },
    B: { title: "PART B · SOUND REQUIREMENTS", sub: "for the sound vendor. The organiser arranges stage, chowkis, drum kit, riser, shield, LED, lights and fans; the sound vendor supplies sound only" },
  },
  sections: [
    { part: "top", title: "At a glance", tables: [{ head: ["Item", "Detail"], rows: [
      R(["Band", "{label}: {bandList}"]),
      R(["Travelling team", "{team} people ({pcs} performers + 2 crew)"]),
      R(["Stage", "{stage}, 3 ft high. Minimum {stageMin}"]),
      R(["LED wall", "**Mandatory**, as per stage size (full width of the back of the stage)"]),
      R(["Sound", "{channels} input channels, {pcs} stereo IEM mixes + {wedges} wedges"]),
      R(["Soundcheck", "60 minutes, uninterrupted"]),
      R(["Contact", "{contact}"]),
      R(["How to read this", "**Part A**: for the event manager / organiser. **Part B**: for the sound vendor. **Last page**: stage layout. Please read all of it"]),
    ] }] },
    { part: "A", title: "Stage", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Size", "**{stage}**. Nothing smaller than {stageMin}. Smaller venue? Tell us the stage size you have and we'll confirm if it works"]),
      R(["Height", "3 ft. 2 ft is fine for small halls (under about 150 guests); 4 ft for lawns or crowds over 500. Firm, level, no wobble"]),
      R(["Floor / cover", "Fully carpeted, clean and clear before TOL arrives. Outdoor stages need a roof or canopy against rain and direct sun"]),
      R(["Access", "Side steps or ramp for loading gear. No steps on the performing area"]),
    ] }] },
    { part: "A", title: "Positions on stage", tables: [
      { head: ["Who", "Where (as seen from the audience)", "Needs"], rows: [
        R(["Tabla", "Left, seated", "Tabla chowki, 6 × 3 ft"]),
        R(["Male vocal + guitar, female vocal", "Centre front, seated", "Lead chowki (one, shared), 8 × 4 ft"]),
        R(["Keyboard", "Right, **standing**", "No chowki; keyboard stand at standing height"]),
        R(["Octopad", "Beside the keyboard, **standing**", "No chowki; TOL brings the octopad and its stand"], "6"),
        R(["Octopad", "Behind the tabla, **standing**", "No chowki; TOL brings the octopad and its stand"], "7"),
        R(["Flute", "Behind the keyboard, **standing**", "No chowki; mic on a boom stand"], "7"),
        R(["Drums", "Back right corner, behind the keyboard", "Drum riser (section 3)"]),
      ] },
      { head: ["Item", "Requirement"], rows: [
        R(["Chowkis", "2 chowkis (tabla, lead), about 1 ft high, plain rug or cloth on top, no rocking or sliding"]),
        R(["Front edge", "Only wedges, 2 ambience mics and 2 IEM antennas"]),
        R(["Bass guitar", "Optional. If TOL adds a bass player, they stand beside the drum riser; TOL confirms in advance"]),
      ] },
    ] },
    { part: "A", title: "Drums", tag: "Organiser provides", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Kit", "Full 5-piece acoustic kit, good condition, fresh heads: kick, snare, 2 rack toms, 1 floor tom, hi-hat, 2 crash, 1 ride. All stands, kick pedal, hi-hat pedal, drum key"]),
      R(["Riser", "**8 ft (W) × 7 ft (D) × 1 ft (H)**, in the **back right corner** of the stage (as seen from the audience), behind the keyboard, with drum rug"]),
      R(["Throne", "Padded, height-adjustable"]),
      R(["Shield", "Clear acrylic, at least 5 ft high, covering the front and both sides of the kit, no gaps"]),
      R(["TOL brings", "Drum sticks"], "5"),
      R(["TOL brings", "Drum sticks, octopad, its stand and power adapter"], "6,7"),
    ] }] },
    { part: "A", title: "Power and fans", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Audio power", "Separate 16 A+, 230 V audio line, not shared with lights, LED or AC (details in Part B)"]),
      R(["Lights power", "Separate circuit sized for the full lighting rig"]),
      R(["LED power", "On its own circuit, not the audio line"]),
      R(["Fans", "4 quiet BLDC fans (16 in pedestal / tower): F1 behind tabla, F2 behind the centre of the lead chowki, F3 beside the keyboard, F4 beside the drum riser"]),
      R(["Fan setting", "At least 3 ft from any mic, aimed at the performer's chest, speed 1–2, no oscillation. Test with mics open; if noise is heard, lower or move the fan"]),
      R(["Hall AC", "Quiet mode, vents not aimed at the stage"]),
    ] }] },
    { part: "A", title: "Lighting", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Stage wash", "Full-stage wash in warm or neutral tones that suit a devotional setting"]),
      R(["Accent lights", "LED par cans or moving heads on the vocalists, DMX controlled (optional)"]),
      R(["Operator", "Lighting operator present at soundcheck"]),
    ] }] },
    { part: "A", title: "LED wall", tag: "Mandatory", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Required", "**Mandatory for every show**"]),
      R(["Size", "**As per stage size**: the full width of the back of the stage ({stageW} ft for a {stageW} ft stage), as high as the venue allows"]),
      R(["Depth", "No deeper than 6 in, so it stays within the 16 ft stage depth"]),
      R(["Content", "Plays video from TOL's laptop. TOL confirms pixel pitch and video feed in advance"]),
      R(["Operator", "LED operator at FOH or a side position. Private talkback with the female vocalist (see Part B)"]),
    ] }] },
    { part: "A", title: "SFX", tables: [{ head: ["Effect", "Rule"], rows: [
      R(["Haze, fog, cold pyro, confetti", "Allowed **only if TOL agrees in advance**. Tell TOL what is planned and when"]),
      R(["Flame or hot pyro", "Not allowed"]),
      R(["Anything that sets off smoke alarms or irritates voices", "Not allowed"]),
    ] }] },
    { part: "A", title: "Hospitality, hotel, travel and food", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Team size", "**{team} people** ({pcs} performers + 2 crew)"]),
      R(["Hotel", "Rooms on **double sharing** for all {team}, **at the event venue (preferred)**, otherwise as close as possible. Quiet rooms, check-in ready on arrival"]),
      R(["Travel", "Flights for all {team}, with allowance for instruments and gear (extra baggage or cabin as needed). TOL shares names and dates after booking"]),
      R(["Local transfers", "Comfortable cars with space for instruments: airport, hotel and venue, both ways. Driver's number shared in advance"]),
      R(["Food", "Pure vegetarian breakfast, lunch and dinner (as per show timing), plus tea or coffee and snacks at soundcheck"]),
      R(["Water", "Hot and cold water on stage and in the green room"]),
      R(["Green room", "Private room near the stage: seating, fan or AC, mirror, charging points, secure for instrument cases"]),
      R(["Conduct", "No alcohol, smoking or hookah during the event. Keep the stage area quiet during the performance"]),
    ] }] },
    { part: "A", title: "Before TOL arrives", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Ready on stage", "Stage, 2 chowkis, keyboard stand, drum riser, kit, shield and throne in place; fans, lights, LED wall and SFX ready; power and green room ready"]),
      R(["Soundcheck", "**60 minutes, uninterrupted**, with nobody else on stage"]),
      R(["Timings", "Call, load-in and soundcheck times are shared when the booking is confirmed"]),
    ] }] },
    { part: "B", title: "Band", tables: [
      { kind: "band", head: ["IEM", "Performer", "Plays", "Vocal mic"], rows: [
        R(["Tabla", "Tabla (talkback mic only), seated on the tabla chowki", "No"]),
        R(["Male vocal", "Lead vocal + acoustic-electric guitar, seated on the lead chowki", "Yes"]),
        R(["Female vocal", "Lead vocal + laptop (lyrics only, no audio), seated on the lead chowki", "Yes"]),
        R(["Keyboard", "Keyboard + supporting vocals, standing", "Yes"]),
        R(["Drums", "Acoustic kit (organiser) + supporting vocals, on the drum riser", "Yes"]),
        R(["Octopad", "Octopad (TOL brings), standing beside the keyboard, no vocal", "No"], "6"),
        R(["Octopad", "Octopad (TOL brings), standing behind the tabla, no vocal", "No"], "7"),
        R(["Flute", "Flute, standing behind the keyboard, no vocal", "No"], "7"),
      ] },
      { head: ["Position", "Who"], rows: [
        R(["Left", "Tabla, seated on the tabla chowki"], "5,6"),
        R(["Left", "Tabla, seated on the tabla chowki; octopad standing behind the tabla"], "7"),
        R(["Centre front", "Male vocal (left) and female vocal (right), seated on the shared lead chowki"]),
        R(["Right", "Keyboard, standing (no chowki)"], "5"),
        R(["Right", "Keyboard, standing (no chowki); octopad standing beside the keyboard"], "6"),
        R(["Right", "Keyboard, standing (no chowki); flute standing behind the keyboard"], "7"),
        R(["Back right corner", "Drums on the riser, behind the keyboard"]),
      ] },
    ] },
    { part: "B", title: "Inputs ({channels} channels)", tables: [
      { kind: "inputs", head: ["Ch", "Source", "Mic / DI", "Stand"], rows: [
        R(["1", "Male vocal", "Shure Beta 58A", "Boom"]),
        R(["1", "Female vocal", "Shure Beta 58A", "Boom"]),
        R(["1", "Keyboard vocal", "Shure Beta 58A or SM58", "Boom"]),
        R(["1", "Drummer vocal", "Shure Beta 58A", "Boom"]),
        R(["1", "Acoustic guitar", "Active DI", "—"]),
        R(["2", "Keyboard L / R", "2 active DIs", "—"]),
        R(["2", "Tabla dayan / bayan", "**Samson C02** condenser pair (pencil, cardioid)", "**Tall boom**"]),
        R(["1", "Tabla talkback", "Shure SM58", "Boom"]),
        R(["1", "Kick", "Shure Beta 52A or Audix D6", "—"]),
        R(["1", "Snare", "Shure SM57", "Rim clip / short boom"]),
        R(["2", "Overheads", "Matched condenser pair", "Tall boom"]),
        R(["2", "Ambience L / R", "Matched condenser pair, cardioid", "Boom"]),
        R(["2", "Octopad L / R", "2 active DIs", "—"], "6,7"),
        R(["1", "Flute", "Small condenser, cardioid (Shure SM81 or equal)", "Boom"], "7"),
        Object.assign(R(["1", "Bass guitar (optional, only if TOL adds bass)", "Active DI", "—"]), { opt: 1 }),
        Object.assign(R(["4", "Hi-hat + 3 toms (optional)", "Condenser; 3 clip-on (e604)", "Short boom / clips"]), { opt: 1 }),
      ] },
      { head: ["Item", "Detail"], rows: [
        R(["Phantom", "48 V needed"]),
        R(["Spares at stage box", "2 vocal mics + 1 SM57"]),
        R(["DI boxes", "BSS AR-133 / Radial J48 or equal (3 total: guitar 1, keyboard 2)"], "5"),
        R(["DI boxes", "BSS AR-133 / Radial J48 or equal (5 total: guitar 1, keyboard 2, octopad 2)"], "6,7"),
      ] },
    ] },
    { part: "B", title: "IEM, wedges and talkback", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["IEM systems", "**{pcs} stereo wireless systems + 1 spare bodypack** (Sennheiser ew IEM G4 / Shure PSM 300 or equal, legal frequencies, scanned)"]),
      R(["Earphones", "**Every bodypack comes with good-quality in-ear earphones**"]),
      R(["Antennas", "Combiner + 2 antennas on stands at the stage front, about 6 ft. Rack beside the stage box"]),
      R(["Batteries", "2 AA per pack + {batteries} spare"]),
      R(["Mixes", "{pcs} stereo mixes ({iemOut} outputs). Vocals pre-fader. Ambience mics (Ch 15–16) in every mix. If bass is added: +1 IEM and +1 DI"], "5"),
      R(["Mixes", "{pcs} stereo mixes ({iemOut} outputs). Vocals pre-fader. Ambience mics (Ch 15–16) in every mix. Octopad has no vocal mic. If bass is added: +1 IEM and +1 DI"], "6"),
      R(["Mixes", "{pcs} stereo mixes ({iemOut} outputs). Vocals pre-fader. Ambience mics (Ch 15–16) in every mix. Octopad and Flute have no vocal mic. If bass is added: +1 IEM and +1 DI"], "7"),
      R(["Wedges", "{wedges} powered wedges, 12\" 2-way, 400 W or more: one at the front of each performer except the drummer ({wedgeList})"]),
      R(["Wedge mix", "One shared mix: **kick + ambience only**, no vocals"]),
      R(["Talkback (engineer)", "Engineer to all {pcs} IEM mixes, never to PA or wedges"]),
      R(["Talkback (band)", "Musicians to engineer through the vocal mics + Ch 10, heard on closed-back headphones"]),
      R(["Talkback (LED)", "**Private two-way line** between the female vocalist and the LED operator (intercom, or console into her IEM). Tell TOL which"]),
    ] }] },
    { part: "B", title: "Console, PA and FOH", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Console", "Digital, **32 inputs minimum**, 16 or more stereo-capable mix buses ({pcs} IEM stereo = {iemOut}, plus the wedge mix), 48 V on all inputs, built-in talkback, reverb and delay (X32 / M32, SQ, Yamaha QL / CL or equal)"]),
      R(["Stage box", "24 in / 16 out or more, at the stage side. Cable reaches FOH with 10 m spare"]),
      R(["FOH position", "Stage centre line, clear view, not under a balcony. 6 ft table"]),
      R(["Engineer", "Stays from load-in to the end, with IEM experience. Closed-back headphones"]),
      R(["Recording", "Multitrack by USB preferred, else clean stereo. Tell TOL which in advance"]),
      R(["PA up to 150 people", "2 × 15\" tops + 1 × 18\" sub"]),
      R(["PA 150–500 people", "4 tops or a small line array + 2 subs"]),
      R(["PA over 500 people", "Line array (3+ modules a side) + 2–4 subs, delays if deep; send TOL a system plan"]),
      R(["PA coverage", "Even to the last row. Rung out before TOL arrives"]),
      R(["Spares", "1 vocal mic, XLRs, gaffer tape, batteries"]),
    ] }] },
    { part: "B", title: "Stands, cables and power", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Mic stands", "7 boom, 1 short boom (snare), 4 tall boom (2 overheads + **2 for tabla**), 3 spare (2 boom + 1 tall). 16 clips. Quiet clutches, round or compact bases"], "5,6"),
      R(["Mic stands", "8 boom, 1 short boom (snare), 4 tall boom (2 overheads + **2 for tabla**), 3 spare (2 boom + 1 tall). 16 clips. Quiet clutches, round or compact bases"], "7"),
      R(["Guitar stand", "Lead chowki, male side"]),
      R(["Keyboard stand", "Heavy double-braced X, at **standing height** (TOL confirms height)"]),
      R(["Laptop stand", "Small, adjustable (lead chowki, female side)"]),
      R(["Cables", "{channels} XLR + 4 spare (5–10 m), {iemOut} short XLR (rack), {wedges} XLR for wedges, 2 cable ramps. Label both ends. Run along the hall edge; tape down in the cable lane behind the performers"]),
      R(["Audio power", "Dedicated 230 V, 16 A+ line, separate from lights / LED / AC. Earth-neutral under 3 V. Generator far from the stage, stable 230 V. 1 kVA UPS optional"]),
      R(["Power boards", "4 boards (4+ sockets, ISI): P1 behind tabla, P2 behind the lead chowki, P3 beside the keyboard, P4 on the drum riser. Plus a 6-way board at the rack and at FOH"], "5"),
      R(["Power boards", "4 boards (4+ sockets, ISI): P1 behind tabla, P2 behind the lead chowki, P3 beside the keyboard (keyboard + octopad), P4 on the drum riser. Plus a 6-way board at the rack and at FOH"], "6"),
      R(["Power boards", "5 boards (4+ sockets, ISI): P1 behind tabla, P2 behind the lead chowki, P3 beside the keyboard, P4 on the drum riser, P5 behind the tabla (octopad). Plus a 6-way board at the rack and at FOH"], "7"),
    ] }] },
    { part: "B", title: "Before TOL arrives and at soundcheck", tables: [{ head: ["Item", "Requirement"], rows: [
      R(["Ready before TOL arrives", "PA rung out, FOH set, stage box and rack placed, all mics and DIs set, {pcs} IEMs on clear frequencies, wedges placed, talkback working (including female vocal to LED operator), power and earth tested, cables taped, recording ready"]),
      R(["Soundcheck", "**60 minutes, uninterrupted**: line check, each performer sets their IEM mix, wedges low with no feedback, fans on with mics open, talkback both ways, recording test"]),
      R(["Please confirm to TOL", "Console model and recording method · IEM system and LED-operator talkback method · PA list for the crowd size"]),
      R(["Timings", "Call, load-in and soundcheck times are shared when the booking is confirmed"]),
    ] }] },
  ],
  layout: {
    size: "STAGE SIZE: {stageW} FT (W) × {stageD} FT (D) × 3 FT (H) · MIN. {stageMinW} × {stageMinD} FT",
    keynotes: [
      R(["Tabla and lead vocals seated on chowkis (1 ft high)"]),
      R(["Keyboard stands – no chowki"], "5"),
      R(["Keyboard, octopad stand – no chowki"], "6"),
      R(["Keyboard, octopad, flute stand – no chowki"], "7"),
      R(["Drums back right, riser with acrylic shield"]),
      R(["LED wall full stage width – mandatory"]),
      R(["Lights, SFX & LED content as per show design"]),
    ],
    boxes: [
      { title: "BY THE ORGANISER", color: "blue", rows: [
        R(["Acoustic drum kit with cymbals"]), R(["Drum throne + acrylic shield"]), R(["Drum riser 8 × 7 ft + 2 chowkis"]),
        R(["LED wall, lights, 4 fans"]), R(["All mics, DIs, stands, cables"]), R(["{pcs} IEMs + 1 spare, {wedges} wedges"]),
        R(["Keyboard (standing height), guitar & laptop stands"]),
      ] },
      { title: "POWER", color: "green", rows: [
        R(["Dedicated 16 A+, 230 V audio line"]), R(["Separate circuits for lights and LED"]),
        R(["4 boards on stage (P1–P4), 4+ sockets each"], "5,6"), R(["5 boards on stage (P1–P5), 4+ sockets each"], "7"),
        R(["6-way board at rack and FOH"]),
      ] },
      { title: "NOTES", color: "orange", rows: [
        R(["Soundcheck: 60 min, uninterrupted"]), R(["Every performer: 1 IEM with earphones"]), R(["Stage clean, carpeted, free of obstructions"]),
        R(["Tabla: 2 × Samson C02 on tall booms"]), R(["Bass guitar optional (TOL confirms)"]),
      ] },
    ],
    bar: "STAGE {stageW} × {stageD} FT (MIN. {stageMinW} × {stageMinD})  |  LED WALL MANDATORY, AS PER STAGE SIZE  |  CONTACT: {contact}",
  },
};

// Stage size by band size (ideal and minimum, in feet). Wedges: one per performer except the drummer.
const STAGE = { 5: { w: 20, d: 16, mw: 16, md: 12 }, 6: { w: 24, d: 16, mw: 20, md: 12 }, 7: { w: 28, d: 20, mw: 24, md: 16 } };
const WEDGE_FOR = { 5: ["tabla", "male vocal", "female vocal", "keyboard"], 6: ["tabla", "male vocal", "female vocal", "keyboard", "octopad"], 7: ["tabla", "male vocal", "female vocal", "keyboard", "octopad", "flute"] };
// Saved templates written before stage sizes and wedges followed the band size get the same update.
const RIDER_TEXT_UPDATES = [["24 ft (W) × 16 ft (D), at least 3 ft high. Minimum 20 × 16 ft","{stage}, 3 ft high. Minimum {stageMin}"],["{pcs} stereo IEM mixes + 3 wedges","{pcs} stereo IEM mixes + {wedges} wedges"],["**24 ft (W) × 16 ft (D)**. Nothing smaller than 20 × 16 ft (confirm with TOL first)","**{stage}**. Nothing smaller than {stageMin}. Smaller venue? Tell us the stage size you have and we'll confirm if it works"],["At least 3 ft (4 ft better for large crowds). Firm, level, no wobble","3 ft. 2 ft is fine for small halls (under about 150 guests); 4 ft for lawns or crowds over 500. Firm, level, no wobble"],["the full width of the back of the stage (24 ft for a 24 ft stage), as high as the venue allows","the full width of the back of the stage ({stageW} ft for a {stageW} ft stage), as high as the venue allows"],["3 powered wedges. W1, W2: 12\\\" 2-way, 400 W or more, at the front (between the chowkis). W3: 15\\\" on the drum riser","{wedges} powered wedges, 12\\\" 2-way, 400 W or more: one at the front of each performer except the drummer ({wedgeList})"],["{iemOut} short XLR (rack), 3 XLR for wedges","{iemOut} short XLR (rack), {wedges} XLR for wedges"],["STAGE SIZE: 24 FT (W) × 16 FT (D) × 3 FT (H) · MIN. 20 × 16 FT","STAGE SIZE: {stageW} FT (W) × {stageD} FT (D) × 3 FT (H) · MIN. {stageMinW} × {stageMinD} FT"],["{pcs} IEMs + 1 spare, 3 wedges","{pcs} IEMs + 1 spare, {wedges} wedges"],["STAGE 24 × 16 FT (MIN. 20 × 16)","STAGE {stageW} × {stageD} FT (MIN. {stageMinW} × {stageMinD})"]].map((p) => p.map((x) => x.replace(/\\"/g, "\"")));

function rng(seed) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }

// P = EV.plan(…): who is playing and where they stand.
function stageSvg(P) {
  const at = (id) => P.by(id), fanId = (k) => (P.fans.find((x) => x.k === k) || {}).id, boardId = (k) => (P.boards.find((x) => x.k === k) || {}).id;
  const W = 1500, H = 930, cx = 750, cxL = cx + 18;
  const r = rng(7 + P.n);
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
  if (at("drums")) {
  // drum riser, back right corner
  g += box(riserX, riserPx, 408, 24, 46, "DRUM RISER", `8 FT (W) × 7 FT (D) × 1 FT (H)`);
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
  g += iem(kx + 26, 300, at("drums").no);
  g += power(riserX + 20, 452, boardId("drums"));
  if (P.wedge) g += wedge(riserX + 60, 446, "", "") + `<text x="${riserX + 60}" y="400" text-anchor="middle" class="tiny b">W${P.wedgeCount}</text>`;
  }
  // standing players at the back (behind the chowki, behind the keyboard, …), then the ones level with the keyboard
  const stringed = (x, y, color) => `<ellipse cx="${x - 6}" cy="${y - 92}" rx="24" ry="17" fill="${color}" stroke="#222" stroke-width="2"/><path d="M${x + 12} ${y - 98} L${x + 64} ${y - 124}" stroke="#3a2a1c" stroke-width="6" stroke-linecap="round"/>`;
  const player = (p) => {
    const { x, y } = p, front = p.slot === "keys", name = esc(p.name.toUpperCase());
    let o = "";
    if (p.id === "cajon") return `<rect x="${x - 26}" y="${y - 48}" width="52" height="48" rx="3" fill="#8a5a2b" stroke="#4a2f16" stroke-width="2"/><circle cx="${x}" cy="${y - 24}" r="8" fill="#2a1a0c"/>` + seated(x, y - 38) + label(x, front ? y + 22 : y - 175, name, "SEATED", front) + iem(x + 32, y - 140, p.no);
    o += standing(x, y);
    if (p.id === "octopad") o += octoPad(x, y - 92);
    else if (p.id === "flute") o += `<line x1="${x - 8}" y1="${y - 150}" x2="${x + 62}" y2="${y - 142}" stroke="#d9c27a" stroke-width="5" stroke-linecap="round"/>` + micStand(x + 62, y, 150, x + 22);
    else if (p.id === "bass") o += stringed(x, y, "#7b1f2a");
    else if (p.id === "eguitar") o += stringed(x, y, "#c1602b");
    else if (p.id === "violin") o += `<ellipse cx="${x + 24}" cy="${y - 142}" rx="16" ry="8" fill="#8a4a1c" stroke="#3a1c08"/><path d="M${x + 38} ${y - 144} L${x + 60} ${y - 150}" stroke="#2a1a0c" stroke-width="4"/><path d="M${x - 2} ${y - 112} L${x + 48} ${y - 166}" stroke="#d9c27a" stroke-width="2.5"/>`;
    else o += micStand(x + 50, y, 140, x + 16);
    o += label(x, front ? y + 22 : y - 205, name, "STANDING", front) + iem(x + 28, y - 180, p.no);
    const own = P.boards.find((b) => b.p === p);
    return o + (own ? power(x + 58, y - 4, own.id) : "");
  };
  P.standing.filter((p) => p.slot && p.slot !== "keys" && p.x > 700).forEach((p) => { g += player(p); });
  if (at("drums")) g += fan(riserX + riserPx - 24, 432, fanId("drums"));
  P.standing.filter((p) => p.slot && p.slot !== "keys" && p.x <= 700).forEach((p) => { g += player(p); });
  // chowki on the left: tabla, dholak, harmonium
  const tabX = 90, tabW = P.seated.length > 2 ? 430 : 330;
  if (P.seated.length) {
    g += fan(tabX + 40, sideY - 6, fanId("chowki"));
    g += box(tabX, tabW, sideY, 22, 50, P.chowkiName.toUpperCase(), `${P.chowkiFt.replace(" ft", "").replace(/^(\d+)/, "$1 FT").replace(/(\d+)$/, "$1 FT")} × 1 FT (H)`);
    P.seated.forEach((p) => {
      const tX = p.x, solo = P.seated.length === 1;
      g += seated(tX, sideY + 12);
      if (p.id === "tabla") {
        g += `<g><path d="M${tX - 54} ${sideY - 4} Q${tX - 54} ${sideY - 40} ${tX - 30} ${sideY - 40} Q${tX - 8} ${sideY - 40} ${tX - 8} ${sideY - 4} Z" fill="#6e4423" stroke="#c9a34a" stroke-width="2"/><ellipse cx="${tX - 31}" cy="${sideY - 40}" rx="22" ry="6" fill="#e8d9b8"/><circle cx="${tX - 31}" cy="${sideY - 40}" r="5" fill="#222"/>
    <path d="M${tX + 10} ${sideY - 4} L${tX + 14} ${sideY - 36} L${tX + 42} ${sideY - 36} L${tX + 46} ${sideY - 4} Z" fill="#8a5a2b" stroke="#c9a34a" stroke-width="2"/><ellipse cx="${tX + 28}" cy="${sideY - 36}" rx="15" ry="5" fill="#e8d9b8"/><circle cx="${tX + 28}" cy="${sideY - 36}" r="4" fill="#222"/></g>`;
        if (solo) g += micStand(tX - 92, sideY + 4, 128, tX - 40) + micStand(tX + 92, sideY + 4, 128, tX + 34); // tall booms
      } else if (p.id === "dholak") g += `<g><rect x="${tX - 44}" y="${sideY - 34}" width="88" height="34" rx="12" fill="#8a5a2b" stroke="#c9a34a" stroke-width="2"/><ellipse cx="${tX - 44}" cy="${sideY - 17}" rx="7" ry="17" fill="#e8d9b8"/><ellipse cx="${tX + 44}" cy="${sideY - 17}" rx="7" ry="17" fill="#e8d9b8"/></g>`;
      else g += `<g><rect x="${tX - 42}" y="${sideY - 32}" width="84" height="30" rx="3" fill="#6e4423" stroke="#c9a34a" stroke-width="2"/><rect x="${tX - 36}" y="${sideY - 28}" width="72" height="8" fill="#f4f4f4"/>${Array.from({ length: 8 }, (_, i) => `<rect x="${tX - 32 + i * 9}" y="${sideY - 28}" width="4" height="5" fill="#111"/>`).join("")}</g>`;
      g += label(tX - (solo && P.standing.some((x) => x.slot === "left") ? 40 : 0), sideY - (solo ? 180 : 150), esc(p.name.toUpperCase()), solo && p.id === "tabla" ? "2 × SAMSON C02 · TALL BOOMS" : "") + iem(tX + 34, sideY - 110, p.no);
    });
    g += power(tabX + tabW - 30, sideY + 4, boardId("chowki"));
  }
  // right: standing beside the keyboard, then the keyboard itself (no chowki)
  P.standing.filter((p) => p.slot === "keys").forEach((p) => { g += player(p); });
  if (at("keyboard")) {
  const kbX = at("keyboard").x;
  g += standing(kbX, standY) + `<g><rect x="${kbX - 80}" y="${standY - 98}" width="160" height="18" rx="3" fill="#1d1d1d" stroke="#666"/><rect x="${kbX - 72}" y="${standY - 92}" width="144" height="8" fill="#f4f4f4"/>
    ${Array.from({ length: 14 }, (_, i) => `<rect x="${kbX - 68 + i * 10}" y="${standY - 92}" width="5" height="5" fill="#111"/>`).join("")}
    <path d="M${kbX - 62} ${standY - 80} L${kbX + 62} ${standY} M${kbX + 62} ${standY - 80} L${kbX - 62} ${standY}" stroke="#333" stroke-width="4"/></g>`;
  g += micStand(kbX + 100, standY, 150, kbX + 24);
  g += label(kbX, standY + 22, "KEYBOARD", "STANDING · SUPPORTING VOCAL", true) + iem(kbX + 30, standY - 180, at("keyboard").no);
  g += power(kbX - 100, standY, boardId("keyboard")) + fan(1405, standY, fanId("keyboard"));
  }
  // lead chowki centre front
  const male = at("male"), female = at("female"), two = male && female, gtr = P.d.guitar;
  const lw = two ? 420 : 300, lx0 = cx - lw / 2;
  if (male || female) {
    g += box(lx0, lw, leadY, 24, 54, two ? "LEAD CHOWKI (SHARED)" : "LEAD CHOWKI", `${two ? 8 : 5} FT × 4 FT × 1 FT (H)`, [male && `MALE VOCAL${gtr ? " & GUITAR" : ""}`, female && "FEMALE VOCAL & LAPTOP"].filter(Boolean).join(" · "));
    g += fan(cx + (two ? 62 : 120), leadY - 4, fanId("lead"));
  }
  if (male) {
  const mX = male.x;
  g += seated(mX, leadY + 14);
  if (gtr) g += `<g><ellipse cx="${mX - 4}" cy="${leadY - 34}" rx="30" ry="22" fill="#c98a3c" stroke="#7a4a1c" stroke-width="2"/><ellipse cx="${mX + 18}" cy="${leadY - 46}" rx="20" ry="15" fill="#c98a3c" stroke="#7a4a1c" stroke-width="2"/>
    <circle cx="${mX + 6}" cy="${leadY - 38}" r="7" fill="#3a2410"/><path d="M${mX + 30} ${leadY - 54} L${mX + 78} ${leadY - 80}" stroke="#5a3a1c" stroke-width="7" stroke-linecap="round"/></g>`;
  g += micStand(mX - 70, leadY + 6, 110, mX - 4);
  }
  if (female) {
  const fX = female.x, lapX = two ? cxL : fX - 80;
  g += seated(fX, leadY + 14, "#1b1b20") + `<path d="M${fX - 16} ${leadY - 128} Q${fX - 26} ${leadY - 90} ${fX - 20} ${leadY - 74} L${fX - 12} ${leadY - 112} Z" fill="#1a1210"/>`;
  g += micStand(fX + 70, leadY + 6, 110, fX + 4);
  g += `<g><line x1="${lapX}" y1="${leadY + 4}" x2="${lapX}" y2="${leadY - 44}" stroke="#222" stroke-width="3"/><rect x="${lapX - 22}" y="${leadY - 66}" width="44" height="26" rx="3" fill="#aeb4bb" stroke="#555"/><rect x="${lapX - 26}" y="${leadY - 42}" width="52" height="5" fill="#777"/>
    <text x="${lapX}" y="${leadY - 74}" text-anchor="middle" class="tiny b">LAPTOP</text></g>`;
  }
  if (male) g += `<text x="${male.x}" y="${leadY - 186}" text-anchor="middle" class="lbl d">MALE VOCAL</text>${gtr ? `<text x="${male.x}" y="${leadY - 171}" text-anchor="middle" class="lbl2 d">+ ACOUSTIC GUITAR</text>` : ""}` + iem(male.x + 34, leadY - 112, male.no);
  if (female) g += `<text x="${female.x}" y="${leadY - 186}" text-anchor="middle" class="lbl d">FEMALE VOCAL</text><text x="${female.x}" y="${leadY - 171}" text-anchor="middle" class="lbl2 d">LYRICS ON LAPTOP</text>` + iem(female.x + 34, leadY - 112, female.no);
  if (male || female) g += power(lx0 + 34, leadY + 4, boardId("lead"));
  // front edge: wedges, ambience mics, antennas
  const frontY = 870;
  P.wedges.forEach((w) => { g += wedge(w.x, frontY - 32, w.id, w.p.name.toUpperCase()); });
  const a1 = P.seated.length > 1 ? 141 : 165;
  g += `<g>${[[a1, "A1"], [1340, "A2"]].map(([x, id]) => `<line x1="${x}" y1="${frontY - 10}" x2="${x}" y2="${frontY - 76}" stroke="#222" stroke-width="3"/><rect x="${x - 4}" y="${frontY - 96}" width="8" height="22" rx="3" fill="#888"/><text x="${x}" y="${frontY + 8}" text-anchor="middle" class="tag">${id}</text>`).join("")}
    ${P.wedge ? "" : `${[[90, "ANT"], [1410, "ANT"]].map(([x]) => `<line x1="${x}" y1="${frontY - 6}" x2="${x}" y2="${frontY - 110}" stroke="#222" stroke-width="3"/><path d="M${x - 12} ${frontY - 120} L${x} ${frontY - 108} L${x + 12} ${frontY - 120}" stroke="#222" stroke-width="3" fill="none"/>`).join("")}
    <text x="90" y="${frontY + 10}" text-anchor="middle" class="tiny b">IEM ANTENNA</text><text x="1410" y="${frontY + 10}" text-anchor="middle" class="tiny b">IEM ANTENNA</text>`}</g>`;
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
  <rect x="45" y="172" width="1410" height="300" fill="${P.led ? "url(#sky)" : "#2b2622"}"/>${P.led ? stars : ""}
  <text x="${cx - 260}" y="208" text-anchor="middle" class="led">${P.led ? "LED WALL — FULL STAGE WIDTH · MANDATORY" : "BACKDROP"}</text>
  ${lights}
  <rect x="30" y="140" width="1440" height="34" fill="none" stroke="#2a2a2a" stroke-width="4"/>${lattice}${towers}
  <polygon points="45,472 1455,472 1480,${H - 12} 20,${H - 12}" fill="#efeff1" stroke="#d6d6da"/>
  ${g}
</svg>`;
}


// ---------- Template → page ----------
const BOX_COLORS = { blue: "bl", green: "g", orange: "o", purple: "v", grey: "" };
const fitsSize = (row, n) => {
  const s = String((row && row.s) || "").trim();
  if (!s) return true;
  return s.split(/[^0-9]+/).filter(Boolean).map(Number).includes(n);
};
const fill = (text, vars) => String(text == null ? "" : text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

function varsFor(tpl, n) {
  const tables = (tpl.sections || []).flatMap((s) => s.tables || []);
  const bandT = tables.find((t) => t.kind === "band");
  const inT = tables.find((t) => t.kind === "inputs");
  const performers = bandT ? bandT.rows.filter((r) => fitsSize(r, n)).map((r) => String(r.c[0] || "")) : [];
  const channels = inT ? inT.rows.filter((r) => fitsSize(r, n) && !r.opt).reduce((a, r) => a + (parseInt(r.c[0], 10) || 0), 0) : 0;
  return {
    pcs: n, team: n + 2, iemOut: n * 2, batteries: n * 2, channels,
    stage: `${STAGE[n].w} ft (W) × ${STAGE[n].d} ft (D)`, stageMin: `${STAGE[n].mw} × ${STAGE[n].md} ft`,
    stageW: STAGE[n].w, stageD: STAGE[n].d, stageMinW: STAGE[n].mw, stageMinD: STAGE[n].md,
    wedges: WEDGE_FOR[n].length, wedgeList: WEDGE_FOR[n].join(", "),
    label: (tpl.labels && tpl.labels[n]) || `${n} pcs`,
    bandList: performers.join(", "), contact: tpl.contact || "",
    _performers: performers,
  };
}

function tableHtml(t, n, vars) {
  let rows = (t.rows || []).filter((r) => fitsSize(r, n));
  if (t.kind === "inputs") rows = [...rows.filter((r) => !r.opt), ...rows.filter((r) => r.opt)]; // optional channels go last
  if (!rows.length) return "";
  let ch = 1, iem = 1;
  const body = rows.map((r) => {
    let cells = (r.c || []).map((c) => fill(c, vars));
    if (t.kind === "inputs") {
      const cnt = Math.max(0, parseInt(cells[0], 10) || 0);
      cells[0] = cnt <= 0 ? "—" : cnt === 1 ? String(ch) : `${ch}–${ch + cnt - 1}`;
      ch += cnt;
    } else if (t.kind === "band") {
      cells = [String(iem++), ...cells];
    }
    return `<tr>${cells.map((c, i) => `<td${i === 0 ? ' class="k"' : ""}>${fmt(c)}</td>`).join("")}</tr>`;
  }).join("");
  const cls = t.kind === "inputs" ? "inputs" : "";
  return `<table class="${cls}"><thead><tr>${(t.head || []).map((h) => `<th>${esc(fill(h, vars))}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table>`;
}

function sectionHtml(s, no, n, vars, cls) {
  const body = (s.tables || []).map((t) => tableHtml(t, n, vars)).join("");
  if (!body) return "";
  return `<section${cls ? ` class="${cls}"` : ""}><h3><span>${esc(no)}</span> ${esc(fill(s.title, vars))}${s.tag ? ` <em class="tag">${esc(fill(s.tag, vars))}</em>` : ""}</h3>${body}</section>`;
}

function layoutHtml(tpl, n, vars, P) {
  const L = tpl.layout || {};
  const li = (rows) => (rows || []).filter((r) => fitsSize(r, n)).map((r) => `<li>${fmt(fill(r.c[0], vars))}</li>`).join("");
  const mixes = vars._performers.map((w, i) => `<li><b>${P.wedge ? "Mix" : "IEM"} ${i + 1}</b> · ${esc(w)}</li>`).join("");
  const boxes = (L.boxes || []).map((bx) => `<div class="bx ${BOX_COLORS[bx.color] || ""}"><b>${esc(fill(bx.title, vars))}</b><ul>${li(bx.rows)}</ul></div>`).join("");
  return `<div class="layout">
  <div class="lhead"><div><div class="brand">TOGETHER, OUT LOUD</div><div class="set">${P.n} PCS SET – STAGE LAYOUT</div>
    ${L.size ? `<div class="size">${esc(fill(L.size, vars))}</div>` : ""}</div>
    ${(L.keynotes || []).some((r) => fitsSize(r, n)) ? `<div class="keynotes"><b>KEY STAGE NOTES</b><ul>${li(L.keynotes)}</ul></div>` : ""}</div>
  ${stageSvg(P)}
  <p class="view">Front view, as seen from the audience. Not to scale.</p>
  <div class="boxes" style="grid-template-columns:repeat(${2 + (L.boxes || []).length},1fr)">
    <div class="bx"><b>LEGEND</b><ul class="leg"><li><i class="w"></i>W1–W${vars.wedges} stage wedge</li><li><i class="i">1</i>${P.wedge ? "Monitor mix number" : "IEM mix number"}</li>${P.fans.length ? `<li><i class="f"></i>${P.fans.length > 1 ? `F1–F${P.fans.length}` : "F1"} quiet fan</li>` : ""}${P.boards.length ? `<li><i class="p"></i>${P.boards.length > 1 ? `P1–P${P.boards.length}` : "P1"} power board</li>` : ""}<li><i class="a"></i>A1–A2 ambience mic</li></ul></div>
    <div class="bx v"><b>${P.wedge ? "MONITOR" : "IEM"} MIXES (${vars._performers.length})</b><ul>${mixes}</ul><div class="small">${P.wedge ? "One floor wedge each, own mix" : `Wedges W1–W${vars.wedges}: ${P.has("drums") ? "kick + " : ""}ambience only`}</div></div>
    ${boxes}
  </div>
  ${L.bar ? `<div class="bar">${esc(fill(L.bar, vars).toUpperCase())}</div>` : ""}
</div>`;
}

const CSS = `@page{size:A4;margin:12mm 11mm 14mm}
*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#1d1a18;font-size:10.6px;line-height:1.38;margin:0}
.cover{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #722F37;padding-bottom:8px;margin-bottom:10px}
.cover h1{font-family:Impact,"Arial Narrow",Arial,sans-serif;font-weight:400;font-size:34px;letter-spacing:1px;margin:0;color:#1d1a18}
.cover .s{font-size:13px;color:#722F37;font-weight:700;letter-spacing:.5px}.cover .r{text-align:right;font-size:10px;color:#6b5f55}
.cover .r b{display:block;font-size:12px;color:#1d1a18}
.cover .ev{font-size:12.5px;font-weight:700;margin-top:3px}.evn{border:2px solid #C1602B;border-radius:3px;padding:7px 10px;margin:0 0 10px}.evn>b{color:#C1602B;letter-spacing:.5px}.evn ul{margin:3px 0 0;padding-left:16px}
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

.toolbar{position:sticky;top:0;z-index:5;background:#1d1a18;color:#fff;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;padding:9px 12px;font-size:13px}
.toolbar a,.toolbar button{background:#fff;color:#1d1a18;border:0;border-radius:999px;padding:7px 14px;font-weight:700;font-size:13px;cursor:pointer;text-decoration:none}
.toolbar a.on{background:#C1602B;color:#fff}.toolbar button.p{background:#C1602B;color:#fff}
@media screen{html{background:#e9e4de}.sheet{max-width:210mm;margin:14px auto;background:#fff;padding:12mm 11mm;box-shadow:0 2px 14px rgba(0,0,0,.15)}}
@media screen and (max-width:700px){.sheet{padding:10px;margin:0}.cover{flex-direction:column;align-items:flex-start;gap:6px}.cover .r{text-align:left}.cover h1{font-size:28px}table{display:block;overflow-x:auto}.boxes{grid-template-columns:1fr 1fr!important}.lhead{flex-direction:column}}
@media print{.toolbar{display:none}.sheet{padding:0}}`;

// The standard rider for a band size (2–8). 5, 6 and 7 use the template as it is.
function renderRiderPage(tpl, n, opts = {}) {
  n = EV.STANDARD[Number(n)] ? Number(n) : 7;
  const P = EV.plan(EV.standardData(n));
  if (SIZES.includes(n)) return renderDoc(tpl, n, varsFor(tpl, n), P, opts);
  const f = EV.fit(tpl, P);
  return renderDoc(f.tpl, n, f.vars, P, opts);
}
// The rider for one event. ev = { date, place }: never the client's name, since vendors get it.
function renderEventRider(tpl, data, ev = {}, opts = {}) {
  const P = EV.plan(EV.clean(data)), f = EV.fit(tpl, P);
  return renderDoc(f.tpl, P.n, f.vars, P, { ...opts, ev });
}
function renderDoc(tpl, n, vars, P, opts) {
  const H = tpl.header || {};
  const PH = tpl.partHeads || {};
  const parts = { top: [], A: [], B: [] };
  for (const s of tpl.sections || []) (parts[s.part] || parts.A).push(s);
  const num = (list) => list.map((s, i) => sectionHtml(s, String(i + 1), n, vars)).join("");
  const top = parts.top.map((s) => sectionHtml(s, "i", n, vars)).join("");
  const head = (p, pb) => (PH[p] && PH[p].title ? `<h2${pb ? ' class="pb"' : ""}>${esc(fill(PH[p].title, vars))}${PH[p].sub ? ` <small>${esc(fill(PH[p].sub, vars))}</small>` : ""}</h2>` : "");
  const ev = opts.ev, evLine = ev ? [ev.date, ev.place].filter(Boolean).join(" · ") : "", notes = ev ? P.d.notes.split("\n").map((x) => x.trim()).filter(Boolean) : [];
  const bar = opts.toolbar === false ? "" : `<div class="toolbar">${(ev ? [] : SIZES).map((k) => `<a href="/tech-rider/${k}" class="${k === n ? "on" : ""}">${k} pcs</a>`).join("")}<button class="p" onclick="window.print()">⬇ Save as PDF</button></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>TOL Technical Rider – ${ev && P.d.title ? `${esc(P.d.title)}, ` : ""}${n} pcs</title><link rel="icon" href="/logo-icon.png"><style>${CSS}</style></head><body>${bar}<div class="sheet">
<div class="cover"><div><h1>${esc(ev && P.d.title ? P.d.title.toUpperCase() : fill(H.title || "TECHNICAL RIDER", vars))}</h1><div class="s">TOGETHER, OUT LOUD · ${ev && P.d.title ? "TECHNICAL RIDER · " : ""}${esc(vars.label.toUpperCase())}</div>${evLine ? `<div class="ev">${esc(evLine)}</div>` : ""}</div>
<div class="r">${H.versionLine ? `<b>${esc(fill(H.versionLine, vars))}</b>` : ""}${ev && P.d.title ? "" : esc(fill(H.formats || "", vars))}</div></div>
${H.note ? `<div class="note">${fmt(fill(H.note, vars))}</div>` : ""}
${notes.length || (ev && vars._times) ? `<div class="evn"><b>${evLine ? "FOR THIS EVENT" : "PLEASE NOTE"}</b><ul>${vars._times ? `<li><b>${esc(vars._times)}</b></li>` : ""}${notes.map((x) => `<li>${fmt(x)}</li>`).join("")}</ul></div>` : ""}
${top}
${parts.A.length ? head("A") + num(parts.A) : ""}
${parts.B.length ? head("B", true) + num(parts.B) : ""}
${layoutHtml(tpl, n, vars, P)}
</div></body></html>`;
}

// ---------- Cleaning what the editor sends ----------
const str = (v, max = 600) => String(v == null ? "" : v).replace(/\r/g, "").slice(0, max);
function cleanRows(rows, cols) {
  return (Array.isArray(rows) ? rows : []).slice(0, 80).map((r) => {
    const c = Array.from({ length: cols }, (_, i) => str(r && r.c && r.c[i], 900));
    const out = { c };
    const s = str(r && r.s, 20).replace(/[^0-9,\s]/g, "").trim();
    if (s) out.s = s;
    if (r && r.opt) out.opt = 1;
    return out;
  });
}
function cleanTemplate(t) {
  if (!t || typeof t !== "object") throw new Error("Template missing");
  const H = t.header || {};
  const out = {
    v: 1,
    contact: str(t.contact, 200),
    header: { title: str(H.title, 80), versionLine: str(H.versionLine, 120), formats: str(H.formats, 200), note: str(H.note, 400) },
    labels: Object.fromEntries(SIZES.map((n) => [n, str((t.labels || {})[n], 60) || `${n} pcs`])),
    partHeads: Object.fromEntries(["A", "B"].map((p) => [p, { title: str(((t.partHeads || {})[p] || {}).title, 120), sub: str(((t.partHeads || {})[p] || {}).sub, 300) }])),
    sections: (Array.isArray(t.sections) ? t.sections : []).slice(0, 40).map((s) => ({
      part: ["top", "A", "B"].includes(s && s.part) ? s.part : "A",
      title: str(s && s.title, 120),
      ...(s && s.tag ? { tag: str(s.tag, 40) } : {}),
      tables: (Array.isArray(s && s.tables) ? s.tables : []).slice(0, 6).map((tb) => {
        const kind = ["band", "inputs"].includes(tb && tb.kind) ? tb.kind : "";
        const head = (Array.isArray(tb && tb.head) ? tb.head : []).slice(0, 6).map((h) => str(h, 60));
        if (!head.length) head.push("Item", "Detail");
        const cols = kind === "band" ? head.length - 1 : head.length;
        return { ...(kind ? { kind } : {}), head, rows: cleanRows(tb && tb.rows, Math.max(1, cols)) };
      }),
    })),
    layout: {
      size: str((t.layout || {}).size, 200),
      keynotes: cleanRows((t.layout || {}).keynotes, 1),
      boxes: ((t.layout || {}).boxes || []).slice(0, 4).map((b) => ({ title: str(b && b.title, 40), color: Object.keys(BOX_COLORS).includes(b && b.color) ? b.color : "grey", rows: cleanRows(b && b.rows, 1) })),
      bar: str((t.layout || {}).bar, 300),
    },
  };
  if (!out.sections.length) throw new Error("The rider needs at least one section");
  return out;
}

const PLACEHOLDERS = {
  pcs: "band size (5, 6 or 7)", team: "travelling team (band + 2 crew)", label: "the band name for that size, e.g. 6 pcs (with Octopad)",
  bandList: "performers in the Band table", channels: "input channels (counted from the Inputs table, optional rows left out)",
  iemOut: "IEM outputs (2 per performer)", batteries: "spare AA batteries (2 per performer)", contact: "the contact line",
  stage: "ideal stage size, e.g. 24 ft (W) × 16 ft (D)", stageMin: "smallest stage that works, e.g. 20 × 12 ft", stageW: "stage width in ft", stageD: "stage depth in ft",
  stageMinW: "minimum width in ft", stageMinD: "minimum depth in ft", wedges: "number of wedges (one per performer except the drummer)", wedgeList: "who gets a wedge",
};

module.exports = { renderEventRider, RIDER_TEXT_UPDATES, DEFAULT_TEMPLATE, renderRiderPage, cleanTemplate, PLACEHOLDERS, SIZES, varsFor };
