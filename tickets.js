// Which of the people on a journey a ticket file is named after: "Ashwin.pdf", "prakriti_agarwal_boarding.png".
// First names only count when no one else on the journey shares them.
function peopleInName(fileName, people) {
  const words = new Set(String(fileName || "").replace(/\.[a-z0-9]{2,5}(?=\s|$)/gi, " ").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean));
  const first = (n) => String(n || "").trim().toLowerCase().split(/\s+/)[0];
  return people.filter((p) => { const f = first(p.name); return f.length >= 3 && words.has(f) && people.filter((q) => first(q.name) === f).length === 1; }).map((p) => p.id);
}
module.exports = { peopleInName };
