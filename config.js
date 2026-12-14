// Shared business config — edit these to change pricing, stages, formats, or team.

const STAGES = ["New", "Follow-up", "Interested", "Tentative", "Confirmed", "Completed", "Not Interested", "Cancelled"];

const PACKAGES = [
  { id: "jam", name: "Bhajan Jamming", rate: 60000 },
  { id: "club", name: "Bhajan Clubbing", rate: 120000 },
  { id: "pheras", name: "Musical Pheras", rate: 100000 },
  { id: "bollywood", name: "Bollywood Jamming", rate: 80000 },
  { id: "bolly_fusion", name: "Bhajan Bolly Fusion", rate: 60000 },
  { id: "satsang", name: "Devotional Satsang", rate: 55000 },
  { id: "shraddhanjali", name: "Shraddhanjali Satsang", rate: 50000 },
  { id: "jam_pheras_both", name: "Combo (Bhajan Jamming & Musical Pheras)", rate: 150000 },
];

const ADDONS = [
  { id: "sound", name: "Sound & PA", rate: 15000 },
  { id: "lights", name: "Lighting", rate: 12000 },
  { id: "stage", name: "Stage setup", rate: 18000 },
  { id: "travel", name: "Travel & accommodation", rate: null, note: "billed at actuals" },
];

// Fixed pricing by format + number of musicians (Pcs). Used to auto-fill the
// Performance Charges field in the Quotation builder — still editable by hand
// for anything outside these standard combinations.
const PRICING = {
  pheras: { 6: 150000 },
  jam: { 4: 140000, 5: 150000 },
  bolly_fusion: { 4: 140000, 5: 150000 },
  bollywood: { 4: 140000, 5: 150000 },
  satsang: { 4: 140000, 5: 150000 },
  shraddhanjali: { 4: 75000, 5: 85000 },
};

const TEAM = [
  { id: "t1", name: "Ashwin", role: "Lead & Performer" },
  { id: "t2", name: "Divya", role: "Client Relations" },
  { id: "t3", name: "Karan", role: "Logistics & Sound" },
  { id: "t4", name: "Neha", role: "Accounts" },
];

// Options specific to the public enquiry form -- derived directly from
// PACKAGES so the two can never drift out of sync (they used to be two
// separate lists, which caused the combo package to have mismatched ids
// between the public form and the admin app).
// What the public enquiry forms offer: the four website formats, Bollywood Jamming, Bhajan Bolly Fusion and the wedding combo.
// The CRM still has every package (old leads keep their format and price).
const PUBLIC_FORMATS = ["pheras", "jam", "jam_pheras_both", "satsang", "shraddhanjali", "bollywood", "bolly_fusion"];
const EXPERIENCES = PUBLIC_FORMATS.map((id) => PACKAGES.find((p) => p.id === id)).filter(Boolean).map((p) => ({ id: p.id, name: p.name }));

const OCCASIONS = [
  "Wedding", "Engagement", "Sangeet", "Reception", "Housewarming", "Birthday",
  "New Born Celebration", "Corporate Event", "Spiritual Gathering / Satsang", "Temple Event", "Private Celebration", "Other",
];

const GUEST_RANGES = ["Upto 100", "100–300", "300–500", "500–1000", "More than 1000"];

const HOW_HEARD = [
  "Instagram", "Facebook", "YouTube", "Google", "Linktree", "Friend/Family", "Previous Event", "Wedding Planner", "Other",
];

// The thank-you sent after an event. Must match TEMPLATE_META.thank_you.default in public/app.js.
const THANK_YOU_DEFAULT_V2 = "Hi {firstName}! 🎶\n\nThank you for letting us be part of your {occasion} on {date}{cityClause}. Singing with you, your family and your guests was truly special for all of us.{reviewAsk}\n\nWith love,\nPrakriti, Ashwin & the Together, Out Loud band";

// The announcement the host or emcee reads before the band comes on stage (editable in Settings).
// The wording Ashwin approved on 30 Nov 2026 (the same text is the default in Settings, where it can be edited).
const STAGE_INTRO_DEFAULT = "Namaste, and a very warm welcome to everyone.\n\nIt is our privilege to present a band that has taken its music across India and around the world, performing in Europe, Thailand, Bhutan and Nepal.\n\nFounded by husband-wife duo Prakriti Modi, Chartered Accountant and musician, and Ashwin Agarwal, entrepreneur and musician, Together, Out Loud is an interactive live music collective with one mission: building communities through music.\n\nFrom bhajans to Bollywood and global music, they jam in the moment and shape every song around the people in the room, so no two shows are ever the same. They call it a \"Jam Without Toxics\": pure music, high energy and shared joy, and nothing else needed.\n\nAnd when it comes to weddings, they are known above all for their signature Vedic Musical Pheras, where the sacred vows come alive through live music, and songs written especially for the couple turn the ceremony into a story that every guest feels a part of.\n\nBut this moment belongs to all of you. They are here to break the line between artist and audience. So from here on there is no audience, only participants. Sing along, clap along, and let your hearts be out loud.\n\nLadies and gentlemen, please put your hands together and welcome on stage, for {experience}, Prakriti, Ashwin and the band: Together, Out Loud!";
const STAGE_INTRO_PHERAS_DEFAULT = "Namaste, and a very warm welcome to everyone.\n\nIt is our privilege to present a band that has taken its music across India and around the world, performing in Europe, Thailand, Bhutan and Nepal.\n\nFounded by husband-wife duo Prakriti Modi, Chartered Accountant and musician, and Ashwin Agarwal, entrepreneur and musician, Together, Out Loud is an interactive live music collective with one mission: building communities through music.\n\nThey are known above all for their signature Vedic Musical Pheras, where the sacred wedding vows come alive through live music, and songs written especially for the couple turn the ceremony into a story that every guest feels a part of.\n\nRooted in bhajans and devotional music, they shape every song around the people in the room, so no two gatherings are ever the same.\n\nThey are here to break the line between artist and audience. So from here on there is no audience, only participants. Sing along, clap along, and let your hearts be out loud.\n\nLadies and gentlemen, please put your hands together and welcome on stage, for {experience}, Prakriti, Ashwin and the band: Together, Out Loud!";
const STAGE_INTRO_SATSANG_DEFAULT = "Namaste, and a very warm welcome to everyone.\n\nIt is our privilege to present a band that has taken its music across India and around the world, performing in Europe, Thailand, Bhutan and Nepal.\n\nFounded by husband-wife duo Prakriti Modi, Chartered Accountant and musician, and Ashwin Agarwal, entrepreneur and musician, Together, Out Loud is an interactive live music collective with one mission: building communities through music.\n\nRooted in bhajans and devotional music, they shape every song around the people in the room, so no two gatherings are ever the same.\n\nAnd when it comes to weddings, they are known above all for their signature Vedic Musical Pheras, where the sacred vows come alive through live music, and songs written especially for the couple turn the ceremony into a story that every guest feels a part of.\n\nBut this moment belongs to all of you. They are here to break the line between artist and audience. So from here on there is no audience, only participants. Sing along, clap along, and let your hearts be out loud.\n\nLadies and gentlemen, please put your hands together and welcome on stage, for {experience}, Prakriti, Ashwin and the band: Together, Out Loud!";
const STAGE_INTRO_SHRADDHANJALI_DEFAULT = "Namaste, and thank you all for being here.\n\nWe have gathered to honour and remember a loved one, and to find comfort in prayer and music.\n\nWith us are Together, Out Loud, founded by husband-wife duo Prakriti Modi and Ashwin Agarwal, whose devotional music has been heard across India and in Europe, Thailand, Bhutan and Nepal. Their music invites everyone to sing together, gently and from the heart.\n\nWe request you to kindly be seated, keep your phones on silent, and join in the bhajans whenever you feel moved to.\n\nWith folded hands, we invite Prakriti, Ashwin and the band: Together, Out Loud.";

module.exports = { STAGE_INTRO_DEFAULT, STAGE_INTRO_PHERAS_DEFAULT, STAGE_INTRO_SATSANG_DEFAULT, STAGE_INTRO_SHRADDHANJALI_DEFAULT, STAGES, PACKAGES, ADDONS, PRICING, TEAM, EXPERIENCES, OCCASIONS, GUEST_RANGES, HOW_HEARD, THANK_YOU_DEFAULT_V2 };
