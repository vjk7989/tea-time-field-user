/* Field prototype: login, today page, working visit form (IndexedDB), detail sheet, finish work, optional GitHub sync. */
(function () {
  "use strict";
  var FA = window.FA, $ = FA.$, $$ = FA.$$;
  // sample login for the public prototype (approved to be hard-coded here)
  if (FA.initLogin({ user: "karthik.subramanian", pass: "demo-officer-2026", home: "today/index.html" })) return;

  var path = location.pathname.replace(/index\.html$/, "");
  var isToday = /\/today\/$/.test(path), isNew = /\/visits\/new\/$/.test(path);
  var FINISH_KEY = "fa-field-finished", TOKEN_KEY = "fa-gh-token";
  var OUT = "border border-border bg-background text-foreground hover:bg-muted", DEF = "bg-primary text-primary-foreground hover:bg-primary-hover";
  var KINDS = { shop_front: "Shop front", shop_banner: "Shop banner", shop_selfie: "Selfie with shopkeeper" };
  var data = { visits: [], officer: { id: null, name: "Karthik Subramanian" } };
  var token = function () { return localStorage.getItem(TOKEN_KEY) || ""; };

  /* ---------- IndexedDB (saved visits with photo data URLs) ---------- */
  var dbp;
  function db() {
    return dbp || (dbp = new Promise(function (res, rej) {
      var r = indexedDB.open("fa-field-demo", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("visits", { keyPath: "id" }); };
      r.onsuccess = function () { var d = r.result; d.onversionchange = function () { d.close(); dbp = null; }; res(d); };
      r.onerror = function () { rej(r.error); };
    }));
  }
  FA.closeDb = function () { if (dbp) dbp.then(function (d) { d.close(); }, function () {}); dbp = null; };
  function tx(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction("visits", mode), req = fn(t.objectStore("visits"));
        t.oncomplete = function () { res(req && req.result); };
        t.onerror = function () { rej(t.error); };
      });
    });
  }
  var store = { all: function () { return tx("readonly", function (s) { return s.getAll(); }); }, put: function (v) { return tx("readwrite", function (s) { return s.put(v); }); } };

  /* ---------- GitHub write (token on this device only) ---------- */
  function gh(url, opt) {
    opt = opt || {};
    opt.headers = Object.assign({ Accept: "application/vnd.github+json", Authorization: "Bearer " + token() }, opt.headers || {});
    return fetch(url, opt);
  }
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function put(p, content, msg) {
    var url = FA.GH.api + "/contents/" + p, body = { message: msg, content: content, branch: FA.GH.branch };
    function send() { return gh(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
    return send().then(function (r) {
      if (r.status !== 422) return r;
      return gh(url + "?ref=" + FA.GH.branch).then(function (g) { if (!g.ok) return r; return g.json().then(function (j) { body.sha = j.sha; return send(); }); });
    }).then(function (r) {
      if (r.ok) return;
      return r.json().catch(function () { return {}; }).then(function (j) { throw new Error("HTTP " + r.status + (j.message ? " " + j.message : "")); });
    });
  }
  function visitJson(v) {
    return {
      id: v.id, officer: v.officer, shop: v.shop, shopkeeper: v.shopkeeper, phone: v.phone, area: v.area, outcome: v.outcome, notes: v.notes, reason: v.reason, value: v.value, at: v.at, lat: v.lat, lng: v.lng, acc: v.acc, approximate: v.approximate,
      photos: v.photos.map(function (p) { return { kind: p.kind, label: p.label, file: "photos/" + v.id + "-" + p.kind + ".jpg", lat: p.lat, lng: p.lng, acc: p.acc, takenAt: p.takenAt, approximate: p.approximate }; }),
    };
  }
  /** Photos first, then the visit file (one file per visit, so no sha conflicts). */
  function pushVisit(v, progress) {
    var files = v.photos.map(function (p) { return { path: "photos/" + v.id + "-" + p.kind + ".jpg", content: p.src.split(",")[1] }; });
    var total = files.length + 1, i = 0;
    function next() {
      if (i < files.length) { var f = files[i++]; progress(i, total); return put(f.path, f.content, "demo photo " + v.id).then(next); }
      progress(total, total);
      return put("visits/" + v.id + ".json", b64(JSON.stringify(visitJson(v), null, 1)), "demo visit " + v.id);
    }
    return next();
  }

  /* ---------- visit views (seeded, saved here, synced from GitHub) ---------- */
  function lbItem(v, p) {
    return { src: p.src, label: p.label, officer: data.officer.name, shop: v.shop, takenAt: p.takenAt, lat: p.lat, lng: p.lng, acc: p.acc, approx: p.approximate, ref: v.ref || { lat: v.lat, lng: v.lng, label: "Visit location" } };
  }
  function seedView(s) {
    return { id: s.id, kind: "seed", shop: s.shop, shopkeeper: s.shopkeeper, area: s.area, outcome: s.outcome, notes: s.notes, value: s.value, at: s.at, lat: s.lat, lng: s.lng, ref: s.ref,
      photos: s.photos.map(function (p) { return { kind: p.kind, label: p.label, src: FA.root + p.img, lat: p.lat, lng: p.lng, acc: p.acc, takenAt: p.takenAt }; }) };
  }
  function ghView(g) {
    return Object.assign({}, g, { kind: "gh", ref: null, photos: (g.photos || []).map(function (p) { return Object.assign({}, p, { src: FA.photoUrl(g, p) }); }) });
  }

  /* ---------- sheet: visit detail ---------- */
  function closeSheet() { var s = $(".fa-sheet"); if (s) s.remove(); }
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeSheet(); });
  function rowKey(e, v) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openSheet(v); } }
  /** local | synced | failed (older records only carry synced/syncError) */
  function syncState(v) { return v.sync || (v.synced ? "synced" : v.syncError ? "failed" : "local"); }
  function openSheet(v) {
    closeSheet();
    var rows = [["Shopkeeper", v.shopkeeper], ["Area", v.area], ["Outcome", v.outcome === "order" ? "Order taken" : "Not converted"]];
    if (v.outcome === "order") { rows.push(["Order notes", v.notes]); rows.push(["Order value", v.value ? FA.inr(v.value) : "—"]); }
    else rows.push(["Reason", v.notes || v.reason || "—"]);
    rows.push(["Time", FA.istLong(v.at)]);
    if (v.kind === "local") rows.push(["Sync", syncState(v) === "synced" ? "Synced to GitHub" : syncState(v) === "failed" ? "Not synced" : "Saved on this device"]);
    var s = FA.el('<div class="fa-sheet" role="dialog" aria-modal="true" aria-label="Visit details"><div class="fa-sheet-bg"></div><div class="fa-sheet-card"><button type="button" class="fa-sheet-x" aria-label="Close">✕</button><h2></h2><dl></dl><div class="fa-sheet-photos"></div><div class="fa-sheet-actions"></div></div></div>');
    $("h2", s).textContent = v.shop;
    $("dl", s).innerHTML = rows.filter(function (r) { return r[1]; }).map(function (r) { return "<dt>" + FA.esc(r[0]) + "</dt><dd>" + FA.esc(r[1]) + "</dd>"; }).join("");
    var items = v.photos.map(function (p) { return lbItem(v, p); });
    v.photos.forEach(function (p, i) {
      var b = FA.el('<button type="button" class="fa-sheet-thumb"><img alt=""><span></span></button>');
      $("img", b).src = p.src; $("img", b).alt = p.label; $("span", b).textContent = p.label;
      b.addEventListener("click", function () { FA.openPhotos(items, i); });
      $(".fa-sheet-photos", s).appendChild(b);
    });
    if (!v.photos.length) $(".fa-sheet-photos", s).remove();
    if (v.kind === "local" && syncState(v) === "failed") {
      var rb = FA.el('<button type="button" class="fa-btn primary">Retry sync</button>');
      rb.addEventListener("click", function () { retry(v, rb); });
      $(".fa-sheet-actions", s).appendChild(rb);
    }
    s.addEventListener("click", function (e) { if (e.target.classList.contains("fa-sheet-bg") || e.target.closest(".fa-sheet-x")) closeSheet(); });
    document.body.appendChild(s);
    $(".fa-sheet-x", s).focus();
  }
  function retry(v, btn) {
    btn.disabled = true;
    pushVisit(v, function (i, n) { btn.textContent = "Uploading " + i + "/" + n + "…"; }).then(function () {
      v.synced = true; v.sync = "synced"; v.syncError = ""; return store.put(v).then(function () { FA.toast("Visit synced to GitHub"); closeSheet(); loadAndRender(); });
    }).catch(function (err) { v.sync = "failed"; v.syncError = err.message; store.put(v); btn.disabled = false; btn.textContent = "Retry sync"; FA.toast("Not synced: " + err.message, 5000); });
  }

  /* ---------- GitHub sync panel (opened from the banner) ---------- */
  function syncLabel() { var a = $("[data-demo-sync]"); if (a) a.textContent = "GitHub sync: " + (token() ? "on" : "off"); }
  function openSync() {
    var m = FA.el('<div class="fa-modal" role="dialog" aria-modal="true" aria-label="GitHub sync"><div class="fa-modal-card"><h2>GitHub sync</h2>' +
      "<p>Visits you save can be shared with the admin prototype and your other devices through a GitHub branch. Paste a fine-grained token limited to the one demo repository (Contents: read and write). It is kept in this browser only.</p>" +
      '<label for="fa-token">Token</label><input type="password" id="fa-token" autocomplete="off" placeholder="Paste token">' +
      '<div class="fa-row"><button type="button" class="fa-btn primary" data-a="save">Save</button><button type="button" class="fa-btn" data-a="test">Test</button><button type="button" class="fa-btn" data-a="off">Disconnect</button><button type="button" class="fa-btn" data-a="close">Close</button></div>' +
      '<p id="fa-sync-status" role="status"></p></div></div>');
    var inp = $("#fa-token", m), st = $("#fa-sync-status", m);
    if (token()) st.textContent = "A token is saved on this device.";
    m.addEventListener("click", function (e) {
      var a = e.target.closest("[data-a]");
      if (e.target === m || (a && a.dataset.a === "close")) { m.remove(); return; }
      if (!a) return;
      if (a.dataset.a === "save" || a.dataset.a === "test") { if (inp.value.trim()) { localStorage.setItem(TOKEN_KEY, inp.value.trim()); inp.value = ""; } syncLabel(); }
      if (a.dataset.a === "save") st.textContent = token() ? "Token saved on this device." : "Nothing to save.";
      if (a.dataset.a === "off") { localStorage.removeItem(TOKEN_KEY); syncLabel(); st.textContent = "Disconnected. Visits stay on this device."; }
      if (a.dataset.a === "test") {
        if (!token()) { st.textContent = "Paste a token first."; return; }
        st.textContent = "Testing…";
        gh(FA.GH.api).then(function (r) {
          if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { st.textContent = "Failed: HTTP " + r.status + (j.message ? " " + j.message : ""); });
          return r.json().then(function (j) {
            var push = j.permissions && j.permissions.push;
            return gh(FA.GH.api + "/branches/" + FA.GH.branch).then(function (b) { st.textContent = (push ? "OK: can write to " : "Connected, but no write access to ") + j.full_name + (b.ok ? ". Branch " + FA.GH.branch + " found." : ". Branch " + FA.GH.branch + " not found (HTTP " + b.status + ")."); });
          });
        }).catch(function (err) { st.textContent = "Failed: " + err.message; });
      }
    });
    document.body.appendChild(m);
  }
  document.addEventListener("click", function (e) { if (e.target.closest("[data-demo-sync]")) { e.preventDefault(); openSync(); } });
  syncLabel();

  /* ---------- today ---------- */
  var local = [], ghAll = [], seedLis = [], baseCounts = null;
  function counterB(label) {
    var sp = $$("span").filter(function (s) { return s.textContent.trim() === label && s.nextElementSibling && s.nextElementSibling.tagName === "B"; })[0];
    return sp ? sp.nextElementSibling : null;
  }
  function loadAndRender() { return store.all().then(function (a) { local = a || []; renderList(); }).catch(function () { renderList(); }); }

  function extras() {
    var seen = {}, out = [];
    local.forEach(function (v) { seen[v.id] = 1; out.push(Object.assign({ kind: "local" }, v)); });
    var today = FA.istDate(new Date().toISOString());
    ghAll.forEach(function (g) { if (!seen[g.id] && FA.istDate(g.at) === today) out.push(ghView(g)); });
    return out.sort(function (a, b) { return a.at < b.at ? 1 : -1; });
  }
  function renderList() {
    var h2 = $$("h2").filter(function (h) { return /Today's visits/.test(h.textContent); })[0];
    var ul = h2 && h2.nextElementSibling;
    if (!ul) return;
    if (!seedLis.length) {
      seedLis = $$("li", ul);
      seedLis.forEach(function (li, i) {
        var s = data.visits[i]; if (!s) return;
        var v = seedView(s); li.setAttribute("tabindex", "0"); li.setAttribute("role", "button"); li.style.cursor = "pointer";
        li.addEventListener("click", function () { openSheet(v); });
        li.addEventListener("keydown", function (e) { rowKey(e, v); });
      });
      baseCounts = { visits: seedLis.length, orders: 0, value: 0 };
      var vb = counterB("Visits"), ob = counterB("Orders"), pb = counterB("Order value");
      baseCounts.visits = vb ? Number(vb.textContent.replace(/\D/g, "")) : seedLis.length;
      baseCounts.orders = ob ? Number(ob.textContent.replace(/\D/g, "")) : 0;
      baseCounts.value = pb ? Number(pb.textContent.replace(/[^\d]/g, "")) : 0;
    }
    $$("li[data-fa]", ul).forEach(function (li) { li.remove(); });
    var ex = extras(), tpl = seedLis[0], first = seedLis[0] || null;
    ex.forEach(function (v) {
      if (!tpl) return;
      var li = tpl.cloneNode(true); li.setAttribute("data-fa", v.id);
      var b = $("b", li); b.textContent = v.shop;
      b.nextElementSibling.textContent = v.shopkeeper + " · " + FA.istHM(v.at) + (v.kind === "local" && syncState(v) === "failed" ? " · Not synced" : "");
      li.lastElementChild.textContent = v.outcome === "order" ? "Order " + FA.inr(v.value) : "Not converted";
      li.addEventListener("click", function () { openSheet(v); });
      li.addEventListener("keydown", function (e) { rowKey(e, v); });
      ul.insertBefore(li, first);
    });
    var orders = ex.filter(function (v) { return v.outcome === "order"; });
    var set = function (label, val) { var b = counterB(label); if (b) b.textContent = val; };
    set("Visits", String(baseCounts.visits + ex.length)); set("Orders", String(baseCounts.orders + orders.length));
    set("Order value", FA.inr(baseCounts.value + orders.reduce(function (s, v) { return s + (Number(v.value) || 0); }, 0)));
    h2.textContent = "Today's visits (" + (seedLis.length + ex.length) + ")";
    if (localStorage.getItem(FINISH_KEY)) renderFinished();
  }

  function pillEl() { return $$("span").filter(function (s) { return /Working/.test(s.textContent) && /location (on|off)/.test(s.textContent) && s.children.length <= 1; })[0]; }
  function locationOn() {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(function () {
      var p = pillEl(); if (!p) return;
      var w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT), n;
      while ((n = w.nextNode())) if (/location off/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace("location off", "location on");
    }, function () { /* stays off */ }, { timeout: 8000 });
  }
  function addButton() { return $$("button").filter(function (b) { return /^\s*Add shop visit\s*$/.test(b.textContent); })[0]; }
  function renderFinished() {
    var f; try { f = JSON.parse(localStorage.getItem(FINISH_KEY)); } catch (e) { f = null; }
    var pill = pillEl(), box = pill && pill.parentElement;
    if (!f || !box || $(".fa-card.done", box)) { if (box && f) { var d0 = $(".fa-card.done dl", box); if (d0) d0.innerHTML = doneRows(f); } return; }
    box.innerHTML = '<div class="fa-card done"><h3>Day finished · report sent ' + FA.istHM(f.at) + "</h3><p>Location sharing is off. See you tomorrow.</p><dl>" + doneRows(f) + "</dl></div>";
    var ab = addButton(); if (ab) ab.parentElement.remove();
  }
  function doneRows(f) {
    var ex = extras(), all = ex.map(function (v) { return v.at; }).concat(data.visits.map(function (s) { return s.at; })).sort();
    var cv = function (l) { var b = counterB(l); return b ? b.textContent : "—"; };
    var rows = [["Visits", cv("Visits")], ["Orders", cv("Orders")], ["Order value", cv("Order value")], ["Distance", "—"], ["First visit", all.length ? FA.istHM(all[0]) : "—"], ["Last visit", all.length ? FA.istHM(all[all.length - 1]) : "—"]];
    return rows.map(function (r) { return "<dt>" + r[0] + "</dt><dd>" + FA.esc(r[1]) + "</dd>"; }).join("");
  }
  function showFinishConfirm() {
    var host = $("#finish-confirm"); if (!host || host.firstChild) return;
    var ab = addButton(), cls = ab ? ab.className : "";
    host.innerHTML = '<div class="fa-card"><h3>Finish work for today?</h3><p>Your daily report will be sent to admin.</p><div class="fa-row"><button type="button" class="' + cls + ' fa-confirm" style="min-height:44px;width:auto">Confirm</button><button type="button" class="fa-btn fa-notyet">Not yet</button></div></div>';
    $(".fa-notyet", host).addEventListener("click", function () { host.innerHTML = ""; });
    $(".fa-confirm", host).addEventListener("click", function () {
      localStorage.setItem(FINISH_KEY, JSON.stringify({ at: new Date().toISOString() }));
      renderFinished(); FA.toast("Work finished. Daily report sent to admin.");
    });
  }

  function initToday() {
    locationOn();
    var ab = addButton();
    if (ab) { ab.disabled = false; ab.addEventListener("click", function () { location.href = FA.root + "visits/new/index.html"; }); }
    document.addEventListener("click", function (e) {
      var a = e.target.closest("a");
      if (a && /finish-confirm/.test(a.getAttribute("href") || "")) { e.preventDefault(); showFinishConfirm(); }
    });
    if (location.hash === "#finish-confirm") showFinishConfirm();
    var flash = sessionStorage.getItem("fa-flash");
    if (flash) { sessionStorage.removeItem("fa-flash"); FA.toast(flash, 5000); }
    loadAndRender();
    FA.syncStart(function (visits, fresh) {
      ghAll = visits; renderList();
      var mine = {}; local.forEach(function (v) { mine[v.id] = 1; });
      var today = FA.istDate(new Date().toISOString());
      fresh = fresh.filter(function (g) { return !mine[g.id] && FA.istDate(g.at) === today; });
      if (fresh.length) FA.toast("Synced " + fresh.length + " visit" + (fresh.length > 1 ? "s" : "") + " from GitHub");
    });
  }

  /* ---------- new visit ---------- */
  function istStamp(iso) {
    return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true }).format(new Date(iso)).replace(/ (am|pm)$/i, function (m) { return m.toUpperCase(); }) + " IST";
  }
  function getFix() {
    var fb = { lat: 11.0168, lng: 76.9558, acc: 15, approx: true };
    return new Promise(function (res) {
      if (!navigator.geolocation) return res(fb);
      navigator.geolocation.getCurrentPosition(function (p) { res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy), approx: false }); }, function () { res(fb); }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
    });
  }
  function loadBitmap(file) {
    if (window.createImageBitmap) return createImageBitmap(file).catch(function () { return viaImg(); });
    return viaImg();
    function viaImg() {
      return new Promise(function (res, rej) { var u = URL.createObjectURL(file), im = new Image(); im.onload = function () { res(im); }; im.onerror = rej; im.src = u; });
    }
  }
  /** Draws the photo (max 1280 px) with a GPS-camera style strip at the bottom; returns a JPEG data URL. */
  function stamp(file, fix, takenAt, shop) {
    return loadBitmap(file).then(function (bm) {
      var w0 = bm.width, h0 = bm.height, k = Math.min(1, 1280 / Math.max(w0, h0)), w = Math.round(w0 * k), h = Math.round(h0 * k);
      var c = document.createElement("canvas"); c.width = w; c.height = h;
      var g = c.getContext("2d"); g.drawImage(bm, 0, 0, w, h);
      var fs = Math.max(13, Math.round(Math.min(w, h) / 22)), sh = Math.round(fs * (shop ? 4.3 : 3.3));
      g.fillStyle = "rgba(10,12,16,0.72)"; g.fillRect(0, h - sh, w, sh);
      g.fillStyle = "#fff"; g.textBaseline = "top";
      var y = h - sh + Math.round(fs * 0.4), x = Math.round(fs * 0.6);
      if (shop) { g.font = "700 " + fs + "px system-ui, sans-serif"; g.fillText(shop, x, y); y += Math.round(fs * 1.15); }
      g.font = "500 " + Math.round(fs * 0.9) + "px system-ui, sans-serif";
      g.fillText("Lat " + fix.lat.toFixed(6) + "°  Long " + fix.lng.toFixed(6) + "°  ±" + fix.acc + " m" + (fix.approx ? " (approximate)" : ""), x, y);
      y += Math.round(fs * 1.1);
      g.font = "500 " + Math.round(fs * 0.8) + "px system-ui, sans-serif";
      g.fillText(istStamp(takenAt), x, y);
      return c.toDataURL("image/jpeg", 0.75);
    });
  }

  function initNew() {
    var form = $("main form");
    if (!form) return;
    var photos = {}, files = {}, outcome = "", reason = "", tpl = {};
    FA.data.then(function (d) { tpl = (d && d.templates) || {}; });
    var save = $$("button", form).filter(function (b) { return /Save visit/.test(b.textContent); })[0];
    save.type = "submit";
    $$("input[type=file][id^=photo]", form).forEach(function (i) { i.disabled = false; i.accept = "image/*"; });
    $$("[data-kind] button", form).forEach(function (b) { b.remove(); });
    $$("[data-kind] p[role=status]", form).forEach(function (p) { p.textContent = "Tap above to take a photo"; });
    var count = $$("span", form).filter(function (s) { return /of 3/.test(s.textContent); })[0];
    var mic = $("button[aria-label=Record]", form);
    if (mic) mic.addEventListener("click", function (e) { e.preventDefault(); FA.toast("Voice notes are not recorded in this prototype"); });

    $("#v-phone", form).maxLength = 12;
    var val = function (id) { var e = $("#" + id, form); return e ? e.value.trim() : ""; };
    var digits = function () { return val("v-phone").replace(/\D/g, ""); };
    function ready() {
      var ok = val("v-name") && val("v-owner") && digits().length === 10 && outcome && Object.keys(photos).length === 3;
      if (outcome === "order" && !($("#o-text", form) && $("#o-text", form).value.trim())) ok = false;
      save.disabled = !ok;
    }
    function setPressed(b, on) {
      b.setAttribute("aria-pressed", on ? "true" : "false");
      b.className = on ? b.className.replace(OUT, DEF) : b.className.replace(DEF, OUT);
    }
    $("#v-phone", form).addEventListener("input", function (e) {
      var d = e.target.value.replace(/\D/g, "").slice(0, 10);
      e.target.value = d.length > 5 ? d.slice(0, 5) + " " + d.slice(5) : d;
      var err = $("#v-perr", form); if (err) err.textContent = "";
      e.target.setAttribute("aria-invalid", "false");
    });
    $("#v-phone", form).addEventListener("blur", function (e) {
      if (digits().length && digits().length !== 10) { var err = $("#v-perr", form); if (err) err.textContent = "Enter a 10-digit mobile number."; e.target.setAttribute("aria-invalid", "true"); }
    });
    form.addEventListener("input", ready);

    form.addEventListener("change", function (e) {
      var inp = e.target; if (!(inp.type === "file" && /^photo/.test(inp.id))) return;
      var slot = inp.closest("[data-kind]"), kind = slot.getAttribute("data-kind"), file = inp.files && inp.files[0];
      if (!file) return;
      var st = $("p[role=status]", slot); st.textContent = "Getting location…";
      getFix().then(function (fix) {
        var takenAt = new Date().toISOString();
        return stamp(file, fix, takenAt, val("v-name")).then(function (url) {
          files[kind] = file;
          photos[kind] = { kind: kind, label: KINDS[kind], src: url, lat: fix.lat, lng: fix.lng, acc: fix.acc, takenAt: takenAt, approximate: fix.approx };
          st.textContent = (fix.approx ? "GPS approximate" : "GPS on") + " · ±" + fix.acc + " m";
          var old = $(".fa-thumb", slot); if (old) old.remove();
          var t = FA.el('<div class="fa-thumb"><img alt=""><div></div></div>');
          $("img", t).src = url; $("img", t).alt = KINDS[kind] + " photo";
          $("div", t).textContent = fix.lat.toFixed(5) + ", " + fix.lng.toFixed(5) + " ±" + fix.acc + " m" + (fix.approx ? " · approximate" : "");
          $("img", t).addEventListener("click", function () { FA.openPhotos([lbItem({ shop: val("v-name"), ref: null, lat: fix.lat, lng: fix.lng }, photos[kind])], 0); });
          slot.appendChild(t);
          if (count) count.textContent = Object.keys(photos).length + " of 3";
          ready();
        });
      }).catch(function () { st.textContent = "Could not read this photo. Try another."; });
    });

    $$('section[aria-label="Outcome"] .grid-cols-2 button', form).forEach(function (b, i) {
      b.addEventListener("click", function () {
        outcome = i === 0 ? "order" : "not_converted"; reason = "";
        $$('section[aria-label="Outcome"] .grid-cols-2 button', form).forEach(function (x, j) { setPressed(x, j === i); });
        var hid = $('input[name=outcome]', form); if (hid) hid.value = outcome;
        var old = $("[data-fa-sub]", form); if (old) old.remove();
        var sub = FA.el(tpl[i === 0 ? "order" : "notConverted"] || "<div></div>"); sub.setAttribute("data-fa-sub", "");
        $('section[aria-label="Outcome"] .grid-cols-2', form).insertAdjacentElement("afterend", sub);
        $$("button[aria-pressed]", sub).forEach(function (rb) {
          rb.type = "button";
          rb.addEventListener("click", function () {
            var on = rb.getAttribute("aria-pressed") !== "true";
            $$("button[aria-pressed]", sub).forEach(function (x) { setPressed(x, false); });
            setPressed(rb, on); reason = on ? rb.textContent.trim() : "";
          });
        });
        ready();
      });
    });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      restamp().then(submitNow);
    });
    /** redraw every strip with the shop name as typed now (it may have been entered after the photo) */
    function restamp() {
      return Promise.all(Object.keys(photos).map(function (k) {
        var p = photos[k];
        return stamp(files[k], { lat: p.lat, lng: p.lng, acc: p.acc, approx: !!p.approximate }, p.takenAt, val("v-name")).then(function (u) { p.src = u; }).catch(function () { /* keep the preview image */ });
      }));
    }
    function submitNow() {
      var first = photos.shop_front, ord = outcome === "order";
      var v = {
        id: FA.uuid(), officer: data.officer, shop: val("v-name"), shopkeeper: val("v-owner"), phone: digits(), area: val("v-area"), outcome: outcome,
        notes: ord ? val("o-text") : "", reason: ord ? "" : reason, value: ord ? Number(val("o-val").replace(/\D/g, "")) || null : null,
        at: new Date().toISOString(), lat: first.lat, lng: first.lng, acc: first.acc, approximate: !!first.approximate,
        photos: ["shop_front", "shop_banner", "shop_selfie"].map(function (k) { return photos[k]; }), synced: false, sync: "local", syncError: "",
      };
      save.disabled = true;
      var done = function (msg) { sessionStorage.setItem("fa-flash", msg); setTimeout(function () { location.href = FA.root + "today/index.html"; }, 500); };
      store.put(v).then(function () {
        if (!token()) { FA.toast("Visit saved"); return done("Visit saved on this device. Add a GitHub token (banner link) to share it with admin and other devices."); }
        FA.toast("Uploading 0/" + (v.photos.length + 1) + "…", 60000);
        return pushVisit(v, function (i, n) { FA.toast("Uploading " + i + "/" + n + "…", 60000); }).then(function () {
          v.synced = true; v.sync = "synced"; return store.put(v).then(function () { done("Visit saved and synced to GitHub."); });
        }).catch(function (err) {
          v.sync = "failed"; v.syncError = err.message; return store.put(v).then(function () { done("Visit saved on this device but not synced (" + err.message + "). Open it and tap Retry sync."); });
        });
      }).catch(function () { save.disabled = false; FA.toast("Could not save on this device. Try again."); });
    }
    ready();
  }

  FA.data.then(function (d) {
    data = Object.assign(data, d || {});
    if (isToday) initToday();
    if (isNew) initNew();
  });
})();
