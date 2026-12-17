// Social media hub: the Drive link bank and content ideas.
// Used in three places with the same look: the CRM (admin, "Social media"), the social media app (login) and
// the social media link page (/me/:token). SocialHub.mount(el, { base, mode: "admin" | "social" }).
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const fmtDay = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || "")); return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : ""; };
  const fmtWhen = (iso) => { if (!iso) return ""; const d = new Date(new Date(iso).getTime() + 19800000).toISOString(); return fmtDay(d.slice(0, 10)); };
  const STATUS_STYLE = { new: ["#FCE9D9", "#A4521C", "🆕"], planned: ["#E5F1F2", "#1C6A70", "🗓"], shot: ["#EEE6F4", "#5C3A7A", "🎬"], posted: ["#E4F2E6", "#2C6B35", "📲"], skipped: ["#EFEBE6", "#6B6258", "✋"] };
  const CSS = `
  .sh { font-size:14px; color:#2B2420; }
  .sh * { box-sizing:border-box; }
  .sh-seg { display:flex; gap:6px; margin:0 0 12px; flex-wrap:wrap; }
  .sh-seg button, .sh-chip { border:1px solid #E2D2B8; background:#FFFDF8; color:#5A4A3E; border-radius:999px; padding:7px 14px; font:inherit; font-weight:600; cursor:pointer; }
  .sh-seg button.on, .sh-chip.on { background:#2B2420; color:#FFF6E8; border-color:#2B2420; }
  .sh-chip { padding:4px 11px; font-size:12.5px; font-weight:500; }
  .sh-chips { display:flex; gap:6px; flex-wrap:wrap; margin:0 0 12px; }
  .sh-card { background:#FFFDF8; border:1px solid #EAD9BE; border-radius:14px; padding:14px 15px; margin-bottom:10px; box-shadow:0 2px 10px rgba(43,36,32,.05); }
  .sh-top { display:flex; justify-content:space-between; gap:10px; align-items:flex-start; }
  .sh-title { font-weight:700; font-size:15px; overflow-wrap:anywhere; }
  .sh-mut { color:#8A7A6C; font-size:12.5px; }
  .sh-pill { display:inline-block; border-radius:999px; padding:3px 10px; font-size:12px; font-weight:600; white-space:nowrap; }
  .sh-links { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; }
  .sh-links a, .sh-btn { display:inline-flex; align-items:center; gap:4px; border:1px solid #E2D2B8; background:#fff; color:#2B2420; border-radius:10px; padding:6px 11px; font:inherit; font-size:13px; text-decoration:none; cursor:pointer; }
  .sh-btn.pri { background:#D8662A; border-color:#D8662A; color:#fff; font-weight:600; }
  .sh-btn.del { color:#A3322A; }
  .sh-what { white-space:pre-wrap; margin-top:8px; overflow-wrap:anywhere; }
  .sh-reply { margin-top:10px; background:#F4EEE4; border-radius:10px; padding:9px 11px; font-size:13.5px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .sh-form { background:#FFF8EE; border:1px dashed #D9C3A0; border-radius:14px; padding:14px; margin-bottom:14px; }
  .sh-form label { display:block; font-size:12.5px; font-weight:600; color:#5A4A3E; margin:10px 0 4px; }
  .sh-form label:first-child { margin-top:0; }
  .sh-form input[type=text], .sh-form input[type=url], .sh-form input[type=date], .sh-form select, .sh-form textarea, .sh textarea.sh-rep, .sh select.sh-st, .sh input.sh-search {
    width:100%; border:1px solid #DCCBB0; border-radius:10px; padding:9px 11px; font:inherit; font-size:14px; background:#fff; color:#2B2420; }
  .sh-form textarea, .sh textarea.sh-rep { min-height:74px; resize:vertical; }
  .sh-hint { font-size:12px; color:#8A7A6C; margin-top:3px; }
  .sh-who { display:flex; gap:10px; flex-wrap:wrap; }
  .sh-who label { display:inline-flex; gap:5px; align-items:center; font-weight:500; margin:0; }
  .sh-row { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; align-items:center; }
  .sh-grp { font-size:11.5px; letter-spacing:.06em; text-transform:uppercase; color:#8A7A6C; font-weight:700; margin:16px 0 8px; }
  .sh-err { color:#A3322A; font-size:13px; margin-top:8px; }
  .sh-empty { color:#8A7A6C; font-size:13.5px; padding:6px 2px 12px; }
  .sh-admin { margin-top:10px; border-top:1px solid #EFE4D2; padding-top:10px; }
  .sh-2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  @media (max-width:560px) { .sh-2 { grid-template-columns:1fr; } }
  `;
  function injectCss() {
    if (document.getElementById("socialHubCss")) return;
    const st = document.createElement("style"); st.id = "socialHubCss"; st.textContent = CSS; document.head.appendChild(st);
  }

  function mount(el, opts) {
    injectCss();
    const admin = opts.mode === "admin";
    const st = { tab: opts.tab || "ideas", data: null, form: null, editId: null, filter: admin ? "open" : "all", q: "", err: "" };
    const req = async (path, body) => {
      const r = await fetch(opts.base + path, body === undefined ? { credentials: "same-origin" } : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Something went wrong — try again.");
      return j;
    };
    const load = async () => { try { st.data = await req(""); st.err = ""; } catch (e) { st.err = e.message; } draw(); };

    const pill = (s) => { const [bg, fg, ic] = STATUS_STYLE[s] || STATUS_STYLE.new; const lab = (st.data.statuses.find((x) => x.key === s) || {}).label || s; return `<span class="sh-pill" style="background:${bg};color:${fg};">${ic} ${esc(lab)}</span>`; };

    function ideaForm(i) {
      const v = i || { title: "", refUrl: "", driveUrl: "", what: "", who: [], byDate: "" };
      return `<form class="sh-form" data-f="idea">
        <label>Reference link</label><input type="url" name="refUrl" value="${esc(v.refUrl)}" placeholder="https://www.instagram.com/reel/…" />
        <div class="sh-hint">The reel, short or post you'd like us to recreate.</div>
        <label>Short title</label><input type="text" name="title" maxlength="140" value="${esc(v.title)}" placeholder="e.g. Hook to camera, guitar behind" />
        <label>What do you want us to do?</label><textarea name="what" placeholder="Describe the shot, the song, the mood, the caption idea…">${esc(v.what)}</textarea>
        <label>Who's needed?</label><div class="sh-who">${st.data.whoOptions.map((w) => `<label><input type="checkbox" name="who" value="${esc(w)}" ${v.who.includes(w) ? "checked" : ""}/> ${esc(w)}</label>`).join("")}</div>
        <div class="sh-2">
          <div><label>Drive link (optional)</label><input type="url" name="driveUrl" value="${esc(v.driveUrl)}" placeholder="https://drive.google.com/…" /><div class="sh-hint">Footage, audio or files to use for this.</div></div>
          <div><label>Needed by (optional)</label><input type="date" name="byDate" value="${esc(v.byDate)}" /></div>
        </div>
        <div class="sh-row"><button type="submit" class="sh-btn pri">${i ? "Save changes" : "Send idea"}</button><button type="button" class="sh-btn" data-cancel>Cancel</button></div>
        <div class="sh-err" data-ferr></div></form>`;
    }
    function linkForm(l) {
      const v = l || { title: "", url: "", category: st.data.categories[0], note: "", refUrl: "" };
      return `<form class="sh-form" data-f="link">
        <label>Name</label><input type="text" name="title" maxlength="140" value="${esc(v.title)}" placeholder="e.g. Raw footage – Guwahati Bhajan Jamming" />
        <label>Drive link</label><input type="url" name="url" value="${esc(v.url)}" placeholder="https://drive.google.com/drive/folders/…" />
        <div class="sh-2">
          <div><label>Category</label><select name="category">${st.data.categories.map((c) => `<option ${c === v.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
          <div><label>Reference link (optional)</label><input type="url" name="refUrl" value="${esc(v.refUrl)}" placeholder="https://www.instagram.com/reel/…" /><div class="sh-hint">A reel or post showing how to use these files.</div></div>
        </div>
        <label>Note (optional)</label><textarea name="note" placeholder="What's inside, how to use it…">${esc(v.note)}</textarea>
        <div class="sh-row"><button type="submit" class="sh-btn pri">${l ? "Save changes" : "Add link"}</button><button type="button" class="sh-btn" data-cancel>Cancel</button></div>
        <div class="sh-err" data-ferr></div></form>`;
    }

    function ideasHtml() {
      const all = st.data.ideas;
      const open = (i) => i.status === "new" || i.status === "planned";
      const list = all.filter((i) => st.filter === "all" ? true : st.filter === "open" ? open(i) : i.status === st.filter);
      const count = (k) => all.filter((i) => k === "all" ? true : k === "open" ? open(i) : i.status === k).length;
      const chips = [["open", "Open"], ["all", "All"], ...st.data.statuses.map((s) => [s.key, s.label])];
      return `${admin ? "" : (st.form === "idea" && !st.editId ? ideaForm() : `<div class="sh-row" style="margin:0 0 12px;"><button class="sh-btn pri" data-new="idea">＋ New content idea</button></div>`)}
        <div class="sh-chips">${chips.map(([k, l]) => `<button class="sh-chip ${st.filter === k ? "on" : ""}" data-filter="${k}">${esc(l)} (${count(k)})</button>`).join("")}</div>
        ${list.length ? list.map((i) => st.editId === i.id ? ideaForm(i) : `<div class="sh-card" data-idea="${esc(i.id)}">
          <div class="sh-top"><div><div class="sh-title">${esc(i.title)}</div>
            <div class="sh-mut">${admin && i.by ? `From ${esc(i.by)} · ` : ""}${fmtWhen(i.createdAt)}${i.who.length ? ` · 👥 ${esc(i.who.join(", "))}` : ""}${i.byDate ? ` · ⏰ by ${fmtDay(i.byDate)}` : ""}</div></div>${pill(i.status)}</div>
          ${i.what && i.what !== i.title ? `<div class="sh-what">${esc(i.what)}</div>` : ""}
          ${i.refUrl || i.driveUrl ? `<div class="sh-links">${i.refUrl ? `<a href="${esc(i.refUrl)}" target="_blank" rel="noopener">▶ Reference</a>` : ""}${i.driveUrl ? `<a href="${esc(i.driveUrl)}" target="_blank" rel="noopener">📁 Drive</a>` : ""}</div>` : ""}
          ${!admin && i.reply ? `<div class="sh-reply"><b>Team TOL:</b> ${esc(i.reply)}</div>` : ""}
          ${admin ? `<div class="sh-admin"><div class="sh-2"><div><label class="sh-mut" style="display:block;margin-bottom:4px;">Status</label><select class="sh-st">${st.data.statuses.map((s) => `<option value="${s.key}" ${s.key === i.status ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select></div>
              <div><label class="sh-mut" style="display:block;margin-bottom:4px;">Reply to ${esc((i.by || "them").split(" ")[0])} (optional)</label><textarea class="sh-rep" placeholder="e.g. Let's shoot this on the 20th after soundcheck">${esc(i.reply)}</textarea></div></div>
            <div class="sh-row"><button class="sh-btn pri" data-save-idea>Save & let ${esc((i.by || "them").split(" ")[0])} know</button><button class="sh-btn del" data-del-idea>Delete</button><span class="sh-mut" data-msg></span></div></div>`
          : i.canEdit ? `<div class="sh-row"><button class="sh-btn" data-edit-idea>Edit</button><button class="sh-btn del" data-del-idea>Delete</button></div>` : ""}
        </div>`).join("") : `<div class="sh-empty">${all.length ? "Nothing here." : admin ? "No content ideas yet. When the social media team sends one, it shows up here." : "No ideas yet. Found a reel you'd like us to recreate? Tap “New content idea”."}</div>`}`;
    }

    function linksHtml() {
      const q = st.q.trim().toLowerCase();
      const all = st.data.links, list = all.filter((l) => !q || [l.title, l.note, l.category, l.addedBy].join(" ").toLowerCase().includes(q));
      const cats = st.data.categories.filter((c) => list.some((l) => l.category === c));
      const card = (l) => st.editId === l.id ? linkForm(l) : `<div class="sh-card" data-link="${esc(l.id)}">
        <div class="sh-title">📁 ${esc(l.title)}</div>
        <div class="sh-mut">${l.fromOffice ? "From Team TOL" : `Added by ${esc(l.addedBy)}`} · ${fmtWhen(l.createdAt)}</div>
        ${l.note ? `<div class="sh-what">${esc(l.note)}</div>` : ""}
        <div class="sh-links"><a href="${esc(l.url)}" target="_blank" rel="noopener">Open in Drive ↗</a><button class="sh-btn" data-copy="${esc(l.url)}">Copy link</button>${l.refUrl ? `<a href="${esc(l.refUrl)}" target="_blank" rel="noopener">▶ Reference</a>` : ""}
          ${l.canEdit ? `<button class="sh-btn" data-edit-link>Edit</button><button class="sh-btn del" data-del-link>Delete</button>` : ""}</div></div>`;
      return `${st.form === "link" && !st.editId ? linkForm() : `<div class="sh-row" style="margin:0 0 12px;"><button class="sh-btn pri" data-new="link">＋ Add a Drive link</button></div>`}
        ${all.length > 4 ? `<input class="sh-search" type="search" placeholder="Search links…" value="${esc(st.q)}" style="margin-bottom:6px;" />` : ""}
        ${list.length ? cats.map((c) => `<div class="sh-grp">${esc(c)}</div>${list.filter((l) => l.category === c).map(card).join("")}`).join("")
          : `<div class="sh-empty">${all.length ? "No links match." : "No Drive links yet. Add folders here so everyone can find them: logos, raw footage, edited reels, photos."}</div>`}`;
    }

    function draw() {
      if (!st.data) { el.innerHTML = `<div class="sh"><div class="sh-empty">${st.err ? esc(st.err) : "Loading…"}</div></div>`; return; }
      const newIdeas = st.data.ideas.filter((i) => i.status === "new").length;
      el.innerHTML = `<div class="sh">
        <div class="sh-seg"><button class="${st.tab === "ideas" ? "on" : ""}" data-tab="ideas">💡 Content ideas${admin && newIdeas ? ` (${newIdeas} new)` : ` (${st.data.ideas.length})`}</button><button class="${st.tab === "links" ? "on" : ""}" data-tab="links">📁 Drive link bank (${st.data.links.length})</button></div>
        ${st.tab === "ideas" ? ideasHtml() : linksHtml()}</div>`;
      wire();
    }

    function formValues(f) {
      const o = {}; new FormData(f).forEach((v, k) => { if (k === "who") (o.who = o.who || []).push(v); else o[k] = v; });
      o.who = o.who || []; return o;
    }
    function wire() {
      el.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => { st.tab = b.dataset.tab; st.form = null; st.editId = null; draw(); }));
      el.querySelectorAll("[data-filter]").forEach((b) => b.addEventListener("click", () => { st.filter = b.dataset.filter; draw(); }));
      el.querySelectorAll("[data-new]").forEach((b) => b.addEventListener("click", () => { st.form = b.dataset.new; st.editId = null; draw(); el.querySelector(".sh-form input")?.focus(); }));
      el.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => { st.form = null; st.editId = null; draw(); }));
      const search = el.querySelector(".sh-search");
      if (search) search.addEventListener("input", () => { st.q = search.value; const pos = search.selectionStart; draw(); const s2 = el.querySelector(".sh-search"); if (s2) { s2.focus(); s2.setSelectionRange(pos, pos); } });
      el.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied ✓"; } catch (e) { window.prompt("Copy this link:", b.dataset.copy); }
        setTimeout(() => { b.textContent = "Copy link"; }, 1800);
      }));
      el.querySelectorAll("form.sh-form").forEach((f) => f.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const btn = f.querySelector("[type=submit]"), errEl = f.querySelector("[data-ferr]"), kind = f.dataset.f;
        btn.disabled = true; errEl.textContent = "";
        try {
          const path = (kind === "idea" ? "/ideas" : "/links") + (st.editId ? "/" + encodeURIComponent(st.editId) : "");
          st.data = await req(path, formValues(f)); st.form = null; st.editId = null; draw();
        } catch (e) { btn.disabled = false; errEl.textContent = e.message; }
      }));
      el.querySelectorAll("[data-edit-idea]").forEach((b) => b.addEventListener("click", () => { st.editId = b.closest("[data-idea]").dataset.idea; st.form = null; draw(); }));
      el.querySelectorAll("[data-edit-link]").forEach((b) => b.addEventListener("click", () => { st.editId = b.closest("[data-link]").dataset.link; st.form = null; draw(); }));
      el.querySelectorAll("[data-del-idea]").forEach((b) => b.addEventListener("click", async () => {
        if (!confirm("Delete this idea?")) return;
        try { st.data = await req("/ideas/" + encodeURIComponent(b.closest("[data-idea]").dataset.idea), { remove: true }); draw(); } catch (e) { alert(e.message); }
      }));
      el.querySelectorAll("[data-del-link]").forEach((b) => b.addEventListener("click", async () => {
        if (!confirm("Remove this link from the bank? (The Drive folder itself isn't touched.)")) return;
        try { st.data = await req("/links/" + encodeURIComponent(b.closest("[data-link]").dataset.link), { remove: true }); draw(); } catch (e) { alert(e.message); }
      }));
      el.querySelectorAll("[data-save-idea]").forEach((b) => b.addEventListener("click", async () => {
        const card = b.closest("[data-idea]"), msg = card.querySelector("[data-msg]");
        b.disabled = true; msg.textContent = "Saving…";
        try { st.data = await req("/ideas/" + encodeURIComponent(card.dataset.idea), { status: card.querySelector(".sh-st").value, reply: card.querySelector(".sh-rep").value }); draw(); }
        catch (e) { b.disabled = false; msg.textContent = e.message; }
      }));
    }
    draw(); load();
    return { reload: load };
  }
  window.SocialHub = { mount };
})();
