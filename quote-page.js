// The client's quotation page (/quote/:token): price and band options, conditions, a look at us, and "Hold my date".
// The greeting and the conditions are read from the quote's own text, so the page always says what the quote says.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");
const plain = (s) => s.replace(/[*_]/g, "").trim();
const heading = (l) => { const m = /^\*([^*]+)\*$/.exec(l.trim()); return m && m[1] === m[1].toUpperCase() && /[A-Z]{3}/.test(m[1]) ? m[1].trim() : ""; };

// "*EXCLUSIONS*\n• Stage\n…" → [{ title, items }]. Everything up to the price is shown by the page itself.
function readQuote(body) {
  const lines = String(body || "").replace(/\r/g, "").split("\n");
  const hello = lines.find((l) => /^\s*(hi|hello|dear|namaste)\b/i.test(l));
  const sections = []; let cur = null;
  lines.forEach((l) => {
    const h = heading(l);
    if (h) { cur = /QUOTATION|PERFORMANCE DETAILS/.test(h) ? null : { title: h, items: [], gap: false }; if (cur) sections.push(cur); return; }
    if (!cur) return;
    const t = plain(l).replace(/^(?:[•\-–]|\d\uFE0F?\u20E3|\d+[.)])\s*/, "");
    if (!t) { cur.gap = cur.items.length > 0; return; }
    if (/performance charges/i.test(t)) { cur = null; return; }
    if (cur.gap) { (cur.after = cur.after || []).push(t); return; }
    cur.items.push(t);
  });
  // Text after a blank line belongs to the section only when another heading follows (the last one is the sign-off).
  sections.forEach((s, i) => { if (s.after && i < sections.length - 1) s.items.push(...s.after); });
  return { hello: hello ? plain(hello) : "", sections: sections.filter((s) => s.items.length).map(({ title, items }) => ({ title, items })) };
}
const niceTitle = (t) => ({ EXCLUSIONS: "Not included", TERMS: "Terms", NOTE: "Note", "SESSION CONDITIONS": "During the session" })[t] || t.charAt(0) + t.slice(1).toLowerCase();

// Only known fields with sane values are kept from what the CRM sends.
function cleanData(d) {
  const t = (v, n = 200) => String(v ?? "").trim().slice(0, n), num = (v) => { const n = Math.round(Number(v)); return n > 0 && n < 1e8 ? n : null; };
  const options = (Array.isArray(d?.options) ? d.options : []).slice(0, 4).map((o) => ({ pcs: num(o.pcs), amount: num(o.amount), b2b: num(o.b2b), main: !!o.main })).filter((o) => o.amount);
  return { format: t(d?.format), location: t(d?.location), date: t(d?.date), guests: t(d?.guests, 60), occasion: t(d?.occasion, 80), duration: t(d?.duration, 60), isB2b: !!d?.isB2b,
    crew: (Array.isArray(d?.crew) ? d.crew : []).slice(0, 6).map((c) => t(c, 60)).filter(Boolean), types: (Array.isArray(d?.types) ? d.types : []).slice(0, 6).map((c) => t(c, 40)),
    days: Array.isArray(d?.days) ? d.days.slice(0, 8).map((x) => ({ format: t(x.format), date: t(x.date) })) : null, options };
}

// state: open (can hold) | expired | taken | past | booked | closed | preview. held: what they already asked for.
function renderQuotePage({ data, body, state, held, validTill, token, host, card, phone, whatsapp, reviews, reels, city }) {
  const q = readQuote(body), d = data, wa = String(whatsapp || "").replace(/\D/g, ""), what = `${d.format}${d.days ? "" : d.date ? " on " + d.date : ""}`;
  const main = d.options.find((o) => o.main) || d.options[0], many = d.options.length > 1;
  const price = (o) => (d.isB2b && o.b2b ? `<b>${inr(o.b2b)}</b> <span class="m">B2B</span><div class="m">${inr(o.amount)} B2C</div>` : `<b>${inr(o.amount)}</b>`);
  const opt = (o) => `<label class="o${o === main ? " on" : ""}"><input type="radio" name="o" value="${o.pcs || ""}"${o === main ? " checked" : ""}><span class="on-t">${o.pcs ? `${o.pcs} musicians` : "Performance"}${o === main && many ? '<span class="tag">As we discussed</span>' : ""}</span><span class="pr">${price(o)}</span></label>`;
  const row = (k, v) => (v ? `<div class="r"><span class="m">${k}</span><b>${esc(v)}</b></div>` : "");
  const pages = [d.types.some((t) => /jam/.test(t)) && ["/bhajan-jamming", "Bhajan Jamming"], d.types.some((t) => /pheras/.test(t)) && ["/musical-pheras", "Musical Pheras"]].filter(Boolean);
  const canAsk = ["open", "expired", "closed", "preview"].includes(state), fresh = state === "expired", again = state === "closed";
  const cta = fresh ? "Ask for the latest price" : again ? "I'm still interested" : d.days ? "Hold my dates" : "Hold my date";
  const waLink = wa ? `https://wa.me/${wa}?text=${encodeURIComponent(`Hi, I have a question about my quotation for ${what}.`)}` : "";
  const note = { expired: `This price was valid till ${validTill}. Tap below and we'll confirm the latest one.`, taken: "This date has just been taken. Please message us, and we'll look at another date for you.", past: "This date has passed. If you have another one in mind, please message us.", booked: "You're booked with us. 🙏" }[state] || "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Your quotation — Together, Out Loud</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="Together, Out Loud"><meta property="og:title" content="Your quotation for ${esc(d.format)}"><meta property="og:description" content="Together, Out Loud${d.location ? " in " + esc(d.location) : ""}"><meta property="og:image" content="${card ? `${host}/card/${encodeURIComponent(card)}/wide.png` : `${host}/og-image.png?v=3`}"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/logo-icon.png"><link rel="stylesheet" href="/feel.css"><style>*{box-sizing:border-box}body{font-family:Georgia,serif;background:#FBF6EC;color:#3A2A1A;margin:0;padding:18px 18px 110px;font-size:16px;line-height:1.5}.w{max-width:600px;margin:0 auto}h1{font-size:25px;line-height:1.25;margin:20px 0 8px}h2{font-size:18px;margin:0 0 8px}.m{color:#7A6A55;font-size:14px;font-weight:normal}
.c{background:#fff;border:1px solid #E9DFCF;border-radius:16px;padding:16px;margin-top:14px}.r{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-bottom:1px solid #F3EADB}.r:last-child{border:0}.r b{text-align:right}
.o{display:flex;align-items:center;gap:12px;border:1.5px solid #E9DFCF;border-radius:12px;padding:13px 14px;margin-top:9px;cursor:pointer}.o.on{border-color:#C1602B;background:#FFF7EE}.o input{width:19px;height:19px;accent-color:#C1602B;margin:0;flex:none}.on-t{flex:1}.pr{text-align:right;font-size:19px;white-space:nowrap}.one .o input{display:none}.one .o{cursor:default}
.tag{display:table;font-size:12px;color:#1C7A80}ul{margin:0;padding-left:20px}li{margin:4px 0}.q{border-left:3px solid #F0A438;padding:2px 0 2px 12px;margin:12px 0}
.b{display:block;width:100%;text-align:center;text-decoration:none;background:#B5541C;color:#fff;border:0;border-radius:13px;padding:14px;font:inherit;font-size:17px;font-weight:bold;cursor:pointer}.b:disabled{opacity:.6}.g{background:#fff;color:#8F4519;border:1.5px solid #E0C9A6}.ln{color:#B5541C}
.bar{position:fixed;left:0;right:0;bottom:0;background:rgba(251,246,236,.93);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);border-top:1px solid #E9DFCF;padding:11px 18px calc(11px + env(safe-area-inset-bottom));}.bar>div{max-width:600px;margin:0 auto;display:flex;gap:10px}.bar .b{flex:1}.bar .g{flex:0 0 auto;width:auto;padding:14px 18px}
textarea{width:100%;font:inherit;padding:11px 12px;border:1px solid #D9C9AE;border-radius:10px;background:#FFFDF8;color:inherit;margin:10px 0}.v{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:10px}.v button{aspect-ratio:3/4;border:0;border-radius:12px;background:linear-gradient(160deg,#7A3E1C,#C1602B 60%,#F0A438);color:#fff;font:inherit;font-weight:bold;cursor:pointer}.v iframe{width:100%;height:440px;border:0;border-radius:12px;background:#fff;grid-column:1/-1}.ok{background:#EAF5EC;border-color:#BFE0C6}.n{background:#FFF3DC;border-color:#F0D9A8}[hidden]{display:none!important}</style></head><body><div class="w">
<div style="display:flex;gap:12px;align-items:center"><img src="/logo-icon.png" alt="" style="width:54px;height:54px;border-radius:13px"><div><b>Together, Out Loud</b><div class="m">Prakriti Modi &amp; Ashwin Agarwal</div><div style="font-size:13px;color:#1C7A80"><b>✓ Official quotation</b></div></div></div>
<h1>${esc(d.format)}</h1>${q.hello ? `<div>${esc(q.hello)}</div>` : ""}
${note ? `<div class="c ${state === "booked" ? "ok" : "n"}">${esc(note)}</div>` : ""}
<div class="c">${d.days ? d.days.map((x) => row(esc(x.format), x.date)).join("") : row("Date", d.date)}${row("Place", d.location)}${row("Occasion", d.occasion)}${row("Guests", d.guests)}${row("Duration", d.duration)}${d.crew.length ? row("Also with us", d.crew.join(", ")) : ""}</div>
${d.options.length ? `<div class="c${many ? "" : " one"}" id="opts"><h2>${many ? "Choose your band" : "Performance charges"}</h2>${d.options.map(opt).join("")}${state === "open" || state === "preview" ? `<div class="m" style="margin-top:10px">Price valid till ${esc(validTill)}</div>` : ""}</div>` : ""}
${q.sections.map((s) => `<div class="c"><h2>${esc(niceTitle(s.title))}</h2><ul>${s.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>`).join("")}
${reels.length || pages.length ? `<div class="c"><h2>See an evening with us</h2>${reels.length ? `<div class="v">${reels.map((r, i) => `<button type="button" data-v="${esc(r)}">▶<br>Play video${reels.length > 1 ? " " + (i + 1) : ""}</button>`).join("")}</div>` : ""}${pages.map(([h, t]) => `<div style="margin-top:12px"><a class="ln" href="${h}" target="_blank" rel="noopener">More about ${t}</a></div>`).join("")}</div>` : ""}
${d.types.includes("shraddhanjali") ? "" : `<div class="c"><h2>What people say</h2>${reviews.map((r) => `<div class="q">${esc(r)}</div>`).join("")}<a class="ln" href="/reviews" target="_blank" rel="noopener">See more reviews</a></div>`}
${canAsk ? `<div class="c" id="hold" hidden><h2>${cta}</h2><div class="m">${fresh || again ? "We'll get in touch with you." : "This tells us you'd like the date. It isn't booked yet: we'll get in touch, and it's yours once the advance is received."}</div><textarea id="hNote" rows="2" maxlength="500" placeholder="Anything you'd like us to know? (optional)" aria-label="Anything you'd like us to know?"></textarea><button class="b" id="hSend">${fresh || again ? "Send" : "Yes, I'd like this date"}</button><div id="hMsg" role="status" style="color:#A6432B;margin-top:8px"></div></div>` : ""}
<div class="c ok" id="done"${held ? "" : " hidden"}><b>🙏 Thank you, we've got your request.</b><div class="m">We'll get in touch with you soon.</div></div>
<p class="m">🔒 This is our own website, togetheroutloud.in. We never ask for an OTP, PIN or card details.${phone ? ` If you have any doubt, call us on <a class="ln" href="tel:+${esc(String(phone).replace(/\D/g, ""))}">+${esc(String(phone).replace(/\D/g, ""))}</a>.` : ""}</p></div>
${canAsk || waLink ? `<div class="bar"><div>${canAsk ? `<button class="b" id="cta"${held ? " hidden" : ""}>${cta}</button>` : ""}${waLink ? `<a class="b g" href="${esc(waLink)}"${canAsk && !held ? "" : ' style="flex:1"'} id="wa">💬 Ask us</a>` : ""}</div></div>` : ""}
${state === "preview" ? "" : `<script>(function(){var T=${JSON.stringify(`/quote/${encodeURIComponent(token)}`)},$=function(i){return document.getElementById(i)},kind=${JSON.stringify(fresh ? "fresh" : again ? "again" : "hold")};
function post(p,b){return fetch(T+p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Couldn't send. Please try again.");return j})})}
var told=false;function seen(){if(told||document.visibilityState!=="visible")return;told=true;post("/seen").catch(function(){})}setTimeout(seen,1500);document.addEventListener("visibilitychange",function(){setTimeout(seen,1500)});
document.querySelectorAll("#opts input").forEach(function(i){i.onchange=function(){document.querySelectorAll(".o").forEach(function(o){o.classList.toggle("on",o.contains(i))})}});
document.querySelectorAll("[data-v]").forEach(function(b){b.onclick=function(){var f=document.createElement("iframe");f.src=b.getAttribute("data-v");f.allow="autoplay; encrypted-media; picture-in-picture";f.allowFullscreen=true;f.title="Video";b.replaceWith(f)}});
if($("cta"))$("cta").onclick=function(){$("hold").hidden=false;$("hold").scrollIntoView({behavior:"smooth",block:"center"})};
if($("hSend"))$("hSend").onclick=function(){var b=this,o=document.querySelector("#opts input:checked");b.disabled=true;$("hMsg").textContent="";post("/hold",{pcs:o?o.value:"",note:$("hNote").value,kind:kind}).then(function(){$("hold").hidden=true;$("cta").hidden=true;if($("wa"))$("wa").style.flex="1";$("done").hidden=false;$("done").scrollIntoView({behavior:"smooth",block:"center"})}).catch(function(e){$("hMsg").textContent=e.message;b.disabled=false})};
})();</script>`}</body></html>`;
}
module.exports = { readQuote, cleanData, renderQuotePage };
