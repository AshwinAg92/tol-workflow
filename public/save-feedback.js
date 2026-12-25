// Tells you, on every screen, what happened to a save: "Saving…", then a green "Saved", or a red "Not saved" with the reason.
// It watches the app's own requests, so a new button gets it without any extra code. It never claims "Saved" unless the
// server accepted every request the click made.
(function () {
  const realFetch = window.fetch.bind(window);
  // Background work that isn't someone saving something (reading marks, generated links/files, sign-in, push).
  const SILENT = [/\/api\/auth\//, /\/api\/push\//, /\/client-thread\/read$/, /\/confirmation-pdf$/, /\/feedback-link$/, /\/portal-link$/, /\/api\/event-cards/,
    /\/cancellation-message-sent$/, /\/travel-send\/[^/]+\/mark$/, /\/api\/my\/nav-favorites/, /\/api\/my\/sticky-note/, /\/api\/my\/admin-note/, /\/tech-rider\/auto$/, /\/thread\/read$/];
  const MESSAGES = [/\/messages(\/|$)/, /\/client-thread\/reply$/, /\/api\/announcements$/, /\/backup\/email$/];
  const ACTION_MS = 4000;

  const css = document.createElement("style");
  css.textContent = `#saveNote{position:fixed;left:50%;top:max(14px,env(safe-area-inset-top));transform:translateX(-50%);z-index:100001;display:none;align-items:center;gap:9px;padding:12px 20px;border-radius:14px;color:#fff;font:600 16px/1.35 Inter,system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.28);max-width:calc(100vw - 32px);width:max-content;box-sizing:border-box;pointer-events:none}
#saveNote .sn-x{display:none;margin-left:6px;opacity:.8;font-size:18px;line-height:1}#saveNote.bad .sn-x{display:inline}
#saveNote.bad{touch-action:none;transition:transform .2s ease,opacity .2s ease}#saveNote.drag{transition:none}
#saveNote.on{display:flex}#saveNote.busy{background:#5B4A3A}#saveNote.ok{background:#1B7F4B}#saveNote.bad{background:#B3261E;pointer-events:auto;cursor:pointer}#saveNote.info{background:#5B4A3A}
button.save-ok,button.save-ok:disabled{background:#1B7F4B!important;color:#fff!important;border-color:#1B7F4B!important;opacity:1!important}
button.save-ok::after{content:" ✓"}`;
  document.head.appendChild(css);
  let hideTimer = null;
  function hide(el) { el.className = ""; el.style.transform = ""; el.style.opacity = ""; }
  function note(kind, text, ms) {
    let el = document.getElementById("saveNote");
    if (!el) {
      el = document.createElement("div"); el.id = "saveNote"; el.setAttribute("role", "status"); el.setAttribute("aria-live", "polite");
      el.addEventListener("click", () => { if (!el.dataset.swiped) hide(el); });
      // Swipe it away (up, left or right), like a notification on a phone.
      let sx = 0, sy = 0, dx = 0, dy = 0, on = false;
      const pos = (x, y, o) => { el.style.transform = `translate(calc(-50% + ${x}px), ${y}px)`; el.style.opacity = o; };
      el.addEventListener("pointerdown", (e) => { if (!el.classList.contains("bad")) return; on = true; sx = e.clientX; sy = e.clientY; dx = dy = 0; delete el.dataset.swiped; el.classList.add("drag"); try { el.setPointerCapture(e.pointerId); } catch (err) { /* old browser */ } });
      el.addEventListener("pointermove", (e) => { if (!on) return; dx = e.clientX - sx; dy = Math.min(0, e.clientY - sy); pos(dx, dy, Math.max(0.2, 1 - (Math.abs(dx) + Math.abs(dy)) / 220)); });
      const end = () => {
        if (!on) return; on = false; el.classList.remove("drag");
        if (Math.abs(dx) > 50 || dy < -25) { el.dataset.swiped = "1"; pos(Math.abs(dx) > 50 ? Math.sign(dx) * window.innerWidth : 0, Math.abs(dx) > 50 ? 0 : -160, 0); setTimeout(() => hide(el), 200); }
        else if (Math.abs(dx) > 6 || dy < -6) { el.dataset.swiped = "1"; pos(0, 0, 1); setTimeout(() => delete el.dataset.swiped, 50); }
        else pos(0, 0, 1);
      };
      el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
      document.body.appendChild(el);
    }
    clearTimeout(hideTimer);
    el.style.transform = ""; el.style.opacity = ""; delete el.dataset.swiped;
    el.className = "on " + kind; el.textContent = "";
    const t = document.createElement("span"); t.textContent = text; el.appendChild(t);
    const x = document.createElement("span"); x.className = "sn-x"; x.setAttribute("aria-hidden", "true"); x.textContent = "✕"; el.appendChild(x);
    if (kind === "bad") el.title = "Tap or swipe to close";
    if (ms) hideTimer = setTimeout(() => { el.className = ""; }, ms);
  }

  // What the person last did: a click on a button, or changing a tick-box, list or field.
  let action = null;
  function acted(e) {
    if (!e.isTrusted && !window.__saveFeedbackTest) return;
    const el = e.target && e.target.closest ? (e.type === "click" ? e.target.closest("button, a, label, input, select, [data-id], [role=button]") : e.target) : null;
    const btn = el && el.tagName === "BUTTON" ? el : null;
    action = { at: Date.now(), btn, id: btn && btn.id, label: btn ? btn.textContent.trim() : "", wrote: false, spoke: false };
    if (btn && /^(✓ )?save\b/i.test(action.label) && !/pdf|image|card|photo|contact to/i.test(action.label)) {
      const mine = action;
      // Pressed Save, but nothing went to the server (nothing changed, or something is missing): say that, don't stay silent.
      const check = (tries) => { if (mine.wrote || mine.spoke || action !== mine) return; if (inFlight && tries) return setTimeout(() => check(tries - 1), 300); note("info", "Nothing new to save — everything is already saved", 3000); };
      setTimeout(() => check(20), 500);
    }
  }
  ["click", "change", "submit"].forEach((t) => document.addEventListener(t, acted, true));
  // A pop-up message or question counts as an answer, and the time spent in it doesn't count against the click.
  ["alert", "confirm", "prompt"].forEach((k) => {
    const real = window[k].bind(window);
    window[k] = function () { const mine = action; if (mine) mine.spoke = true; const r = real.apply(null, arguments); if (mine) mine.at = Date.now(); return r; };
  });

  let inFlight = 0, batch = null;
  function finish() {
    const b = batch; if (!b) return;
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      if (batch !== b) return;
      if (inFlight || b.pending) { if (!b.pending && Date.now() - b.last > 2500) return done(b); return finish(); }
      done(b);
    }, 200);
  }
  function done(b) {
    batch = null; clearTimeout(b.busy);
    const errors = Object.values(b.failed);
    if (errors.length) return note("bad", (b.okCount ? "Some changes were not saved" : "Not saved") + " — " + errors[0], 9000);
    note("ok", b.removed === b.okCount ? "✓ Removed" : b.sent === b.okCount ? "✓ Sent" : "✓ Saved", 3000);
    const btn = b.btn && b.btn.isConnected ? b.btn : b.id ? document.getElementById(b.id) : null;
    if (btn && btn.tagName === "BUTTON" && btn.classList.contains("btn-primary")) { btn.classList.add("save-ok"); setTimeout(() => btn.classList.remove("save-ok"), 2500); }
  }

  window.fetch = async function (input, opts) {
    const req = input instanceof Request ? input : null;
    const method = String((opts && opts.method) || (req && req.method) || "GET").toUpperCase();
    const url = new URL(req ? req.url : String(input), location.href);
    const mutating = method !== "GET" && method !== "HEAD" && url.origin === location.origin && url.pathname.startsWith("/api/") && !SILENT.some((r) => r.test(url.pathname));
    const mine = mutating && (batch || (action && Date.now() - action.at < ACTION_MS));
    let b = null;
    if (mine) {
      if (!batch) { batch = { pending: 0, okCount: 0, removed: 0, sent: 0, failed: {}, last: Date.now(), btn: action && action.btn, id: action && action.id, timer: null, busy: null }; const nb = batch; nb.busy = setTimeout(() => { if (batch === nb) note("busy", "Saving…"); }, 150); }
      if (action) action.wrote = true;
      b = batch; b.pending += 1;
    }
    inFlight += 1;
    const key = method + url.pathname;
    try {
      const res = await realFetch(input, opts);
      if (b) {
        if (res.ok) { b.okCount += 1; if (method === "DELETE") b.removed += 1; if (MESSAGES.some((r) => r.test(url.pathname))) b.sent += 1; delete b.failed[key]; }
        else { let m = ""; try { m = (await res.clone().json()).error; } catch { /* not JSON */ } b.failed[key] = m || `the server refused it (${res.status})`; }
      }
      return res;
    } catch (err) {
      if (b) b.failed[key] = "check your internet connection and try again";
      throw err;
    } finally {
      inFlight -= 1;
      if (b) { b.pending -= 1; b.last = Date.now(); if (batch === b) finish(); }
      if (action && mutating) action.at = Date.now();
    }
  };
})();
