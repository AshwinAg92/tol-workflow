// Phone numbers, shared by the CRM, me.html, the website and the server-made pages (/event, /join, /complete).
// 1. phoneDigits(raw): digits for a wa.me link. A number saved with + (or 00) already has its country code;
//    a bare 10-digit number, or one typed with a leading 0, is Indian and gets 91.
// 2. A country picker in front of every phone box (India by default). The box itself always holds the full number
//    ("+65 91234567"), so whatever reads input.value saves the code too. A number nobody edited is never rewritten.
(function () {
  const CC = [["91", "🇮🇳", "India"], ["1", "🇺🇸", "USA/Canada"], ["44", "🇬🇧", "UK"], ["971", "🇦🇪", "UAE"], ["65", "🇸🇬", "Singapore"], ["977", "🇳🇵", "Nepal"],
    ["61", "🇦🇺", "Australia"], ["973", "🇧🇭", "Bahrain"], ["880", "🇧🇩", "Bangladesh"], ["975", "🇧🇹", "Bhutan"], ["86", "🇨🇳", "China"], ["33", "🇫🇷", "France"], ["49", "🇩🇪", "Germany"],
    ["852", "🇭🇰", "Hong Kong"], ["62", "🇮🇩", "Indonesia"], ["353", "🇮🇪", "Ireland"], ["39", "🇮🇹", "Italy"], ["81", "🇯🇵", "Japan"], ["254", "🇰🇪", "Kenya"], ["965", "🇰🇼", "Kuwait"],
    ["60", "🇲🇾", "Malaysia"], ["230", "🇲🇺", "Mauritius"], ["31", "🇳🇱", "Netherlands"], ["64", "🇳🇿", "New Zealand"], ["968", "🇴🇲", "Oman"], ["92", "🇵🇰", "Pakistan"], ["63", "🇵🇭", "Philippines"],
    ["974", "🇶🇦", "Qatar"], ["966", "🇸🇦", "Saudi Arabia"], ["27", "🇿🇦", "South Africa"], ["82", "🇰🇷", "South Korea"], ["34", "🇪🇸", "Spain"], ["94", "🇱🇰", "Sri Lanka"], ["41", "🇨🇭", "Switzerland"], ["66", "🇹🇭", "Thailand"]];
  const full = new Set(); // numbers known to carry their own code, though they look like a bare Indian mobile
  const clean = (v) => String(v == null ? "" : v).trim().replace(/^00(?=\d)/, "+");
  const digitsOf = (v) => v.replace(/\D/g, "");
  function phoneDigits(raw) {
    const t = clean(raw), d = digitsOf(t);
    if (t[0] === "+") { if (d.length === 10) full.add(d); return d; }
    if (d.length === 10) return "91" + d;
    if (d.length === 11 && d[0] === "0") return "91" + d.slice(1);
    return d;
  }
  const codeOf = (d) => (CC.map((c) => c[0]).filter((c) => d.startsWith(c)).sort((a, b) => b.length - a.length)[0] || "");
  // → { cc, rest }: cc is "" for a country that isn't in the list
  function split(raw) {
    const t = clean(raw), d = digitsOf(t);
    if (!d) return null;
    if (t[0] === "+" || d.length > 11) { const cc = codeOf(d); return { cc, rest: d.slice(cc.length) }; }
    return { cc: "91", rest: d.replace(/^0/, "") };
  }
  // What was typed + the chosen country → the number to save
  function format(raw, cc) {
    const t = clean(raw);
    let d = digitsOf(t);
    if (d.length < 6) return raw; // empty, or not finished
    if (t[0] === "+") { const s = split(t); return s.cc ? `+${s.cc} ${s.rest}` : `+${d}`; }
    if (cc === "") return `+${d}`;
    if (cc !== "39") d = d.replace(/^0+/, "");
    if (d.startsWith(cc) && (cc === "91" ? d.length === 12 : d.length - cc.length >= 8)) d = d.slice(cc.length);
    else if (cc === "91" && d.length > 10) { const o = codeOf(d); return o ? `+${o} ${d.slice(o.length)}` : `+${d}`; }
    return `+${cc} ${d}`;
  }
  window.phoneDigits = phoneDigits;
  window.PhoneCC = { split, format, hasOwnCode: (d) => full.has(d) };

  const BOXES = 'input[type="tel"], input[inputmode="tel"], #nmPhone, #emPhone, #rvPhone, #rv_emPhone, #bcPhone, #muPhone, #mPhone, #mWhatsapp, #qcPhone';
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  const live = new Set();
  function enhance(el) {
    if (el._cc || el.readOnly || el.hasAttribute("data-no-cc") || /^ct(Phone|Whatsapp)$/.test(el.id)) return;
    const sel = document.createElement("select");
    sel.className = "cc-pick"; sel.setAttribute("aria-label", "Country code"); sel.title = "Country code";
    sel.innerHTML = CC.map(([c, f, n]) => `<option value="${c}">${f} +${c} ${n}</option>`).join("") + '<option value="">🌐 Other: type + and the code</option>';
    const face = document.createElement("span"); face.className = "cc-face"; face.setAttribute("aria-hidden", "true");
    const wrap = document.createElement("span"), pick = document.createElement("span");
    wrap.className = "cc-wrap"; pick.className = "cc-box";
    const focused = document.activeElement === el;
    el.parentNode.insertBefore(wrap, el);
    pick.append(face, sel); wrap.append(pick, el);
    if (focused) el.focus();
    const st = { dirty: false };
    const show = () => { const c = CC.find((x) => x[0] === sel.value); face.textContent = c ? `${c[1]} +${c[0]} ▾` : "🌐 ▾"; };
    const sync = () => { const s = split(native.get.call(el)); if (s) sel.value = s.cc; show(); };
    const typed = (v) => { native.set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    st.settle = () => {
      if (!st.dirty) return;
      st.dirty = false;
      const now = native.get.call(el), next = format(now, sel.value);
      if (next !== now) { st.quiet = true; typed(next); st.quiet = false; }
      sync();
    };
    // Set from code (e.g. the form fills in a saved number): follow it, don't rewrite it.
    Object.defineProperty(el, "value", { configurable: true, get() { return native.get.call(this); }, set(v) { native.set.call(this, v); st.dirty = false; sync(); } });
    el.addEventListener("input", () => { if (st.quiet) return; st.dirty = true; if (/^\s*(\+|00)\d/.test(native.get.call(el))) sync(); });
    el.addEventListener("blur", st.settle);
    sel.addEventListener("change", () => {
      show();
      const s = split(native.get.call(el));
      if (s && s.rest && !el.disabled) { const v = sel.value === "" ? `+${s.rest}` : `+${sel.value} ${s.rest}`; st.dirty = false; st.quiet = true; typed(v); st.quiet = false; }
      el.focus();
    });
    el._cc = st; live.add(el);
    sync();
  }
  // Save buttons and Enter read the box straight away, so finish the number just before they run.
  const settleAll = () => live.forEach((el) => (el.isConnected ? el._cc.settle() : live.delete(el)));
  document.addEventListener("click", (e) => { if (!e.target.closest || !e.target.closest(".cc-wrap")) settleAll(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter") settleAll(); }, true);
  document.addEventListener("submit", settleAll, true);

  function start() {
    const css = document.createElement("style");
    css.textContent = ".cc-wrap{display:flex;gap:6px;align-items:stretch;width:100%;min-width:0}.cc-wrap>input{flex:1 1 0;min-width:0!important;width:auto!important}" +
      ".cc-box{position:relative;flex:0 0 auto;display:flex;align-items:center;border:1px solid #DDD5C4;border-radius:8px;background:#fff;color:#2A2620;padding:0 8px;font-size:13px;white-space:nowrap}" +
      ".cc-box:focus-within{outline:2px solid #C1602B;outline-offset:1px}.cc-box .cc-pick{position:absolute;inset:0;width:100%!important;height:100%;min-height:0;opacity:0;cursor:pointer;margin:0;padding:0;font-size:16px}";
    document.head.appendChild(css);
    document.querySelectorAll(BOXES).forEach(enhance);
    new MutationObserver((list) => {
      for (const m of list) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(BOXES)) enhance(n);
        n.querySelectorAll(BOXES).forEach(enhance);
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
