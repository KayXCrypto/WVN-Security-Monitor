/* Camera Map - floor plans with cameras pinned where they hang.
 *
 * The plan is drawn at its own pixel size inside a "stage" that is panned and
 * zoomed with one CSS transform. Pins sit in plan pixels and are counter-scaled
 * (--inv) so they stay the same size on screen at any zoom; view cones are drawn
 * in plan pixels so they keep covering the same floor area.
 *
 * Positions are stored as fractions of the plan (0..1), so a sharper export of
 * the same drawing keeps every pin in place.
 */
(function () {
  "use strict";
  var C = window.CMAPCFG || {}, T = C.t || {};
  var root = document.getElementById("cmap-root");
  if (!root) return;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(s) {   // fills {0}, {1}… in the translated strings
    var args = arguments;
    return String(s).replace(/\{(\d)\}/g, function (_, i) { var v = args[+i + 1]; return v == null ? "" : v; });
  }
  function debounce(fn, ms) {
    var t; return function () { var a = arguments, self = this; clearTimeout(t); t = setTimeout(function () { fn.apply(self, a); }, ms); };
  }
  function api(url, body, isForm) {
    var opt = { method: body === undefined ? "GET" : "POST", credentials: "same-origin",
                headers: { "X-CSRFToken": C.csrf || "", "X-Requested-With": "XMLHttpRequest" } };
    if (body !== undefined) {
      if (isForm) opt.body = body;
      else { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
    }
    return fetch(url, opt).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: "HTTP " + r.status }; })
        .then(function (j) {
          if (r.ok && j.ok !== false) return j;
          var err = new Error(j.error || ("HTTP " + r.status));
          err.stale = !!j.stale;   // the plan's picture changed under this page
          throw err;
        });
    });
  }
  var BASE = C.urls.base.replace(/\/$/, "");
  // Small event bus for the region layer (camera_map_regions.js), so this file
  // does not need to know how regions are drawn.
  var hooks = {};
  function emit(name, arg) { (hooks[name] || []).forEach(function (fn) { fn(arg); }); }

  // state
  var maps = C.maps || [];
  var plan = null;            // the map row being shown
  var W = 1, H = 1;           // plan size in its own pixels
  var markers = [], byId = {};
  var selId = null;
  var view = { s: 1, tx: 0, ty: 0, fit: 1 };
  var editing = false, busy = false;   // busy: a drag is in progress, skip refreshes
  var sliding = false;                 // an aim slider is being dragged, skip refreshes

  var vp = $("cmap-viewport"), stage = $("cmap-stage"), img = $("cmap-plan"),
      cones = $("cmap-cones"), pins = $("cmap-pins"), handle = $("cmap-handle"),
      sel = $("cmap-select"), tip = $("cmap-tip"), menu = $("cmap-menu");

  function mapById(id) { for (var i = 0; i < maps.length; i++) if (maps[i].id === id) return maps[i]; return null; }

  // pan / zoom
  function apply() {
    stage.style.transform = "translate(" + view.tx + "px," + view.ty + "px) scale(" + view.s + ")";
    stage.style.setProperty("--inv", 1 / view.s);
    emit("view");
  }
  function fit() {
    var vw = vp.clientWidth, vh = vp.clientHeight;
    view.fit = Math.min(vw / W, vh / H) * 0.98;
    view.s = view.fit;
    view.tx = (vw - W * view.s) / 2;
    view.ty = (vh - H * view.s) / 2;
    apply();
  }
  function zoomAt(factor, cx, cy) {
    var ns = Math.min(Math.max(view.s * factor, view.fit * 0.5), Math.max(view.fit * 40, 4));
    view.tx = cx - (cx - view.tx) * (ns / view.s);
    view.ty = cy - (cy - view.ty) * (ns / view.s);
    view.s = ns;
    apply();
  }
  function centerOn(px, py, s) {
    view.s = s;
    view.tx = vp.clientWidth / 2 - px * s;
    view.ty = vp.clientHeight / 2 - py * s;
    apply();
  }
  function toPlan(clientX, clientY) {   // screen point -> plan fraction
    var r = vp.getBoundingClientRect();
    return { x: (clientX - r.left - view.tx) / view.s / W, y: (clientY - r.top - view.ty) / view.s / H };
  }

  vp.addEventListener("wheel", function (e) {
    if (!plan) return;
    e.preventDefault();
    var r = vp.getBoundingClientRect();
    var d = Math.max(-300, Math.min(300, e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY));
    zoomAt(Math.exp(-d * 0.0015), e.clientX - r.left, e.clientY - r.top);
    hideTip();
  }, { passive: false });

  $("cmap-zin").onclick = function () { zoomAt(1.4, vp.clientWidth / 2, vp.clientHeight / 2); };
  $("cmap-zout").onclick = function () { zoomAt(1 / 1.4, vp.clientWidth / 2, vp.clientHeight / 2); };
  $("cmap-zfit").onclick = function () { if (plan) fit(); };

  // One pointer handler for the whole viewport: pan on empty plan, move a pin,
  // or aim with the handle. Pointer capture keeps the drag alive off the element.
  var drag = null;
  vp.addEventListener("pointerdown", function (e) {
    if (e.button !== 0 || !plan) return;
    if (e.target.closest(".cmap-zoom, .cmap-card, .cmap-door-drawer, .cmap-alarm-drawer, .cmap-pick-bar, .cr-ui, .cmap-hud-alerts, .cmap-legend-dock")) return;
    hideMenu();
    closePopovers();
    // A region tool (or a click on a region) takes the gesture; pins stay first otherwise.
    if (window.CmapRegions && window.CmapRegions.pointerDown(e)) return;
    if (window.CmapAlarms && window.CmapAlarms.pointerDown(e)) return;
    if (window.CmapDoors && window.CmapDoors.pointerDown(e)) return;
    var pinEl = e.target.closest(".cmap-pin");
    if (e.target === handle) {
      drag = { kind: "aim", m: byId[selId] };
    } else if (pinEl) {
      var m = byId[+pinEl.dataset.id];
      drag = { kind: editing ? "move" : "click", m: m, sx: e.clientX, sy: e.clientY, moved: false };
    } else {
      drag = { kind: "pan", sx: e.clientX, sy: e.clientY, tx: view.tx, ty: view.ty, moved: false };
      vp.classList.add("panning");
    }
    busy = true;
    vp.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  vp.addEventListener("pointermove", function (e) {
    if (!drag) return;
    if (drag.kind === "pan") {
      view.tx = drag.tx + (e.clientX - drag.sx);
      view.ty = drag.ty + (e.clientY - drag.sy);
      if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 3) drag.moved = true;
      apply();
    } else if (drag.kind === "move") {
      if (!drag.moved && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 4) return;
      drag.moved = true;
      var p = toPlan(e.clientX, e.clientY);
      drag.m.x = Math.min(1, Math.max(0, p.x));
      drag.m.y = Math.min(1, Math.max(0, p.y));
      drawMarker(drag.m);
      hideTip();
    } else if (drag.kind === "aim" && drag.m) {
      var q = toPlan(e.clientX, e.clientY);
      var dx = (q.x - drag.m.x) * W, dy = (q.y - drag.m.y) * H;
      var deg = Math.atan2(dx, -dy) * 180 / Math.PI;
      drag.m.direction = Math.round((deg + 360) % 360);
      drag.m.view_range = Math.min(0.5, Math.max(0.005, Math.sqrt(dx * dx + dy * dy) / W));
      drawMarker(drag.m);
      fillAim(drag.m);
    }
  });
  function endDrag() {
    if (!drag) return;
    var d = drag; drag = null; busy = false;
    vp.classList.remove("panning");
    if (d.kind === "move" && d.moved) {
      saveMarker(d.m, { x: d.m.x, y: d.m.y });
      select(d.m.id);
    } else if (d.kind === "move" || d.kind === "click") {
      select(d.m.id);
    } else if (d.kind === "aim" && d.m) {
      saveMarker(d.m, { direction: d.m.direction, view_range: d.m.view_range });
    } else if (d.kind === "pan" && !d.moved) {
      select(null);
      emit("emptyclick");
    }
  }
  vp.addEventListener("pointerup", endDrag);
  vp.addEventListener("pointercancel", endDrag);
  window.addEventListener("resize", debounce(function () { if (plan) fit(); }, 200));

  // drawing
  var SVGNS = "http://www.w3.org/2000/svg";
  function conePath(m) {
    var cx = m.x * W, cy = m.y * H, r = Math.max(1, m.view_range * W);
    if (m.fov >= 359) {
      return "M" + (cx - r) + "," + cy + " a" + r + "," + r + " 0 1,0 " + (2 * r) + ",0 a" + r + "," + r + " 0 1,0 " + (-2 * r) + ",0Z";
    }
    var a1 = (m.direction - m.fov / 2) * Math.PI / 180, a2 = (m.direction + m.fov / 2) * Math.PI / 180;
    var x1 = cx + r * Math.sin(a1), y1 = cy - r * Math.cos(a1);
    var x2 = cx + r * Math.sin(a2), y2 = cy - r * Math.cos(a2);
    return "M" + cx + "," + cy + " L" + x1 + "," + y1 + " A" + r + "," + r + " 0 " + (m.fov > 180 ? 1 : 0) + ",1 " + x2 + "," + y2 + "Z";
  }
  // A customs recorder's online cameras are yellow; every other state keeps its colour.
  function stClass(m) { return m.customs && m.status === "online" ? "st-customs" : "st-" + (m.status || "missing"); }
  // Camera Health (services/camhealth): what the picture check found on this camera
  var HEALTH_BAD = { offline: 1, black: 1, covered: 1, frozen: 1, noir: 1 },
      HEALTH_WARN = { blurred: 1, moved: 1, bright: 1, colour: 1, contrast: 1, noisy: 1, bwday: 1, suspect: 1 };
  function healthProblem(m) { return !m.planned && (HEALTH_BAD[m.health] || HEALTH_WARN[m.health]) ? m.health : ""; }
  function hlClass(m) { var h = healthProblem(m); return h ? (HEALTH_BAD[h] ? " hl-bad" : " hl-warn") : ""; }
  function healthText(m) { var h = healthProblem(m); return h ? ((T.health || {})[h] || h) : ""; }

  function drawMarker(m) {
    var el = m._el, cone = m._cone;
    if (!el) {
      el = m._el = document.createElement("div");
      el.dataset.id = m.id;
      el.innerHTML = '<i class="fas fa-video"></i><span class="lbl"></span><b class="hq">HQ</b>';
      pins.appendChild(el);
      cone = m._cone = document.createElementNS(SVGNS, "path");
      cones.appendChild(cone);
    }
    el.className = "cmap-pin " + stClass(m) + (m.id === selId ? " sel" : "") + (m.matched_by_ip ? " byip" : "") +
      (m.planned ? " planned" : "") + (m.customs ? " customs" : "") + hlClass(m);
    el.style.left = (m.x * W) + "px";
    el.style.top = (m.y * H) + "px";
    el.querySelector(".lbl").textContent = m.name || m.ip || "?";
    cone.setAttribute("d", conePath(m));
    cone.setAttribute("class", "cmap-cone " + stClass(m) + (m.id === selId ? " sel" : "") + (m.planned ? " planned" : ""));
    if (m.id === selId) placeHandle(m);
  }
  function placeHandle(m) {
    if (!m) { handle.classList.remove("show"); return; }
    var r = m.view_range * W, a = m.direction * Math.PI / 180;
    handle.style.left = (m.x * W + r * Math.sin(a)) + "px";
    handle.style.top = (m.y * H - r * Math.cos(a)) + "px";
    handle.classList.add("show");
  }
  function drawAll() {
    pins.innerHTML = "";
    while (cones.firstChild) cones.removeChild(cones.firstChild);
    markers.forEach(function (m) { m._el = null; m._cone = null; drawMarker(m); });
    if (!byId[selId]) select(null); else showCard(byId[selId]);
    refreshLayersUI();
  }

  // selection / card
  function select(id) {
    var prev = byId[selId];
    selId = id;
    if (prev) drawMarker(prev);
    var m = byId[id];
    if (m) { closePopovers(); drawMarker(m); showCard(m); emit("camselect", m); }
    else { $("cmap-card").classList.remove("open"); placeHandle(null); }
  }
  function showCard(m) {
    $("cmap-card-dot").className = "cmap-dot " + stClass(m);
    $("cmap-card-name").textContent = m.name || "—";
    $("cmap-card-status").textContent = T[m.status] || m.status;
    $("cmap-card-customs-row").style.display = m.customs ? "" : "none";
    var h = healthProblem(m), hc = $("cmap-card-health");
    $("cmap-card-health-row").style.display = m.health ? "" : "none";
    hc.className = h ? (HEALTH_BAD[h] ? "bad" : "warn") : "";
    hc.textContent = h ? healthText(m) + (m.health_reason ? " — " + m.health_reason : "") +
      (m.health_since ? " (" + fmt(T.healthSince, new Date(m.health_since * 1000).toLocaleString()) + ")" : "")
      : ((T.health || {}).ok || "OK");
    $("cmap-card-ip").textContent = m.ip || "—";
    $("cmap-card-ch").textContent = m.channels || "—";
    $("cmap-card-sw").textContent = m.switch_name ? (m.switch_name + (m.switch_port ? " · " + m.switch_port : "")) : "—";
    $("cmap-card-room").textContent = m.room || "—";
    $("cmap-card-model").textContent = m.model || "—";
    $("cmap-card-serial").textContent = m.serial || "—";
    // "Planned as" tells which drawn spot a camera filled; on a planned pin the
    // label is already the title.
    $("cmap-card-plan-row").style.display = m.label && !m.planned ? "" : "none";
    $("cmap-card-plan").textContent = m.label || "";
    var assign = $("cmap-assign");
    if (assign) assign.style.display = m.planned ? "" : "none";
    $("cmap-card-by").textContent = m.updated_by
      ? m.updated_by + " · " + new Date(m.updated_at * 1000).toLocaleString() : "—";
    var warn = m.planned ? T.plannedHelp : m.matched_by_ip ? T.byIp : (m.status === "missing" ? T.gone : "");
    $("cmap-card-warn").textContent = warn;
    $("cmap-card-warn").style.display = warn ? "block" : "none";
    fillAim(m);
    $("cmap-card").classList.add("open");
  }
  function fillAim(m) {
    $("cmap-dir").value = Math.round(m.direction); $("cmap-dir-v").textContent = Math.round(m.direction) + "°";
    $("cmap-fov").value = Math.round(m.fov); $("cmap-fov-v").textContent = Math.round(m.fov) + "°";
    $("cmap-rng").value = Math.round(m.view_range * 1000); $("cmap-rng-v").textContent = (m.view_range * 100).toFixed(1) + "%";
  }
  $("cmap-card-x").onclick = function () { select(null); };

  [["cmap-dir", "direction", 1], ["cmap-fov", "fov", 1], ["cmap-rng", "view_range", 1000]].forEach(function (s) {
    var input = $(s[0]);
    input.addEventListener("input", function () {
      var m = byId[selId]; if (!m) return;
      sliding = true;
      m[s[1]] = +input.value / s[2];
      drawMarker(m); fillAim(m);
    });
    input.addEventListener("change", function () {
      sliding = false;
      var m = byId[selId]; if (!m) return;
      var body = {}; body[s[1]] = m[s[1]];
      saveMarker(m, body);
    });
  });

  function saveMarker(m, body) {
    body.rev = plan.image_rev;
    api(BASE + "/markers/" + m.id, body).catch(function (err) {
      if (err.stale) return planChanged(err.message);
      alert(T.saveFailed + " " + err.message); refresh();
    });
  }
  function removeMarker(m) {
    if (!confirm(fmt(T.confirmRemove, m.name || m.ip))) return;
    api(BASE + "/markers/" + m.id + "/delete", {}).then(function () {
      if (m._el) m._el.remove();
      if (m._cone) m._cone.remove();
      markers = markers.filter(function (x) { return x !== m; });
      delete byId[m.id];
      if (selId === m.id) select(null);
      updateCount(plan);
      loadCams();
    }).catch(function (err) { alert(T.saveFailed + " " + err.message); });
  }
  if ($("cmap-unpin")) $("cmap-unpin").onclick = function () { var m = byId[selId]; if (m) removeMarker(m); };

  // hover tip + right-click menu
  function hideTip() { tip.style.display = "none"; }
  pins.addEventListener("pointerover", function (e) {
    var el = e.target.closest(".cmap-pin"); if (!el || drag) return;
    var m = byId[+el.dataset.id]; if (!m) return;
    tip.textContent = m.planned ? m.name + "  ·  " + T.planned
      : (m.name || "—") + "  ·  " + (m.ip || "") + "  ·  " + (T[m.status] || m.status) +
        (healthProblem(m) ? "  ·  ⚠ " + healthText(m) : "");
    tip.style.display = "block";
  });
  pins.addEventListener("pointermove", function (e) {
    if (tip.style.display === "block") { tip.style.left = (e.clientX + 14) + "px"; tip.style.top = (e.clientY + 14) + "px"; }
  });
  pins.addEventListener("pointerout", function (e) { if (e.target.closest(".cmap-pin")) hideTip(); });

  function hideMenu() { menu.style.display = "none"; }
  function openCameras(m) {
    var f = $("cmap-open-cameras");
    // The serial finds exactly this camera; an IP would also match .1 inside .118.
    f.querySelector("[name=q]").value = m.serial || m.ip || m.name;
    f.submit();
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    var ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } finally { ta.remove(); }
    return Promise.resolve();
  }
  function menuItem(act, icon, text, danger) {
    return '<div class="it' + (danger ? " danger" : "") + '" data-act="' + act + '"><i class="fas ' + icon + '"></i>' + esc(text) + "</div>";
  }
  function showMenu(e, items, onAct) {
    menu.innerHTML = items.join("");
    menu.style.display = "block";
    var x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
    var y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
    menu.style.left = x + "px"; menu.style.top = y + "px";
    menu.onclick = function (ev) {
      var it = ev.target.closest(".it"); if (!it) return;
      hideMenu();
      onAct(it.dataset.act);
    };
  }
  vp.addEventListener("contextmenu", function (e) {
    if (!plan || e.target.closest(".cmap-zoom, .cmap-card, .cmap-door-drawer, .cmap-alarm-drawer, .cr-ui, .cmap-hud-alerts, .cmap-legend-dock")) return;
    var el = e.target.closest(".cmap-pin");
    if (!el) {
      // Empty spot of the plan: in edit mode, draw a planned position here.
      var p = toPlan(e.clientX, e.clientY);
      if (!editing || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return;
      e.preventDefault();
      showMenu(e, [menuItem("plan", "fa-location-crosshairs", T.addPlanned)], function () { addPlanned(p); });
      return;
    }
    e.preventDefault();
    hideTip();
    var m = byId[+el.dataset.id]; if (!m) return;
    select(m.id);
    var items;
    if (m.planned) {
      items = ['<div class="hd">' + esc(m.name) + " · " + esc(T.planned) + "</div>"];
      if (editing) {
        items.push(menuItem("assign", "fa-link", T.assign));
        items.push(menuItem("rename", "fa-i-cursor", T.rename));
        items.push(menuItem("remove", "fa-trash", T.remove, true));
      }
    } else {
      items = ['<div class="hd">' + esc(m.name || "—") + " · " + esc(m.ip) + "</div>"];
      if (C.canOpenCameras) items.push(menuItem("open", "fa-video", T.openCameras));
      if (m.ip) items.push(menuItem("copy", "fa-copy", T.copyIp));
      if (editing) {
        items.push(menuItem("unassign", "fa-link-slash", T.unassign));
        items.push(menuItem("remove", "fa-trash", T.remove, true));
      }
    }
    showMenu(e, items, function (act) {
      if (act === "open") openCameras(m);
      else if (act === "copy") copyText(m.ip);
      else if (act === "remove") removeMarker(m);
      else if (act === "assign") openAssign(m);
      else if (act === "rename") renamePlanned(m);
      else if (act === "unassign") unassign(m);
    });
  });
  document.addEventListener("pointerdown", function (e) { if (!menu.contains(e.target)) hideMenu(); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      var hadPop = closePopovers();
      hideMenu(); closeFind(); closeAssign();
      if (!hadPop && activeFilter) setMapFilter(null);
    }
  });

  // loading a plan
  function setMarkers(list) {
    markers = list; byId = {};
    markers.forEach(function (m) { byId[m.id] = m; });
    drawAll();
  }
  function loadMarkers() {
    if (!plan) return Promise.resolve();
    var id = plan.id;
    return api(BASE + "/" + id + "/markers").then(function (j) {
      if (plan && plan.id === id) { setMarkers(j.markers); updateCount(plan); emit("pins"); }
    });
  }
  function refresh() { if (!busy) loadMarkers().catch(function () {}); }

  // Keep the picker's "(pins · not online ⚠)" in step with what is on the plan.
  function optText(m) {
    return m.name + " (" + m.pins + (m.not_online ? " · " + m.not_online + " ⚠" : "") +
      (m.planned ? " · " + fmt(T.plannedN, m.planned) : "") + ")";
  }
  function updateCount(m) {
    m.pins = markers.length;
    m.not_online = markers.filter(function (k) { return !k.planned && (k.status !== "online" || healthProblem(k)); }).length;
    updateHealthButton();
    m.planned = markers.filter(function (k) { return k.planned; }).length;
    var opt = sel.querySelector('option[value="' + m.id + '"]');
    if (opt) opt.textContent = optText(m);
  }

  // "N camera problems on this plan": each click goes to the next one
  var healthIdx = -1;
  function updateHealthButton() {
    var b = $("cmap-health-next"); if (!b) return;
    var n = markers.filter(healthProblem).length;
    b.hidden = !n;
    b.textContent = "⚠ " + fmt(T.healthNext, n);
  }
  $("cmap-health-next").onclick = function () {
    var list = markers.filter(healthProblem);
    if (!list.length) return;
    if (!camsVisible) setCamsVisible(true);
    if (activeFilter && activeFilter.indexOf("health:") !== 0) setMapFilter(null);
    healthIdx = (healthIdx + 1) % list.length;
    focus(list[healthIdx].id);
  };

  function loadMap(id, focusId) {
    var m = mapById(id);
    if (!m) return;
    plan = m;
    activeFilter = null;
    vp.classList.remove("is-filtered");
    W = m.width || 1000; H = m.height || 1000;
    stage.style.width = W + "px"; stage.style.height = H + "px";
    cones.setAttribute("viewBox", "0 0 " + W + " " + H);
    $("cmap-empty").style.display = "none";
    stage.style.display = "block";
    sel.value = String(id);
    if ($("cmap-plan-edit")) $("cmap-plan-edit").disabled = false;
    $("cmap-pdf").disabled = false;
    try { localStorage.setItem("cmap.last", String(id)); } catch (e) {}
    selId = null;
    last = null;
    setMarkers([]);
    fit();
    img.src = BASE + "/" + id + "/image?v=" + m.version;
    loadMarkers().then(function () { if (focusId) focus(focusId); });
    emit("plan", m);
  }
  sel.addEventListener("change", function () { if (sel.value) { loadMap(+sel.value); poll(); } });

  function focus(markerId) {
    var m = byId[markerId]; if (!m) return;
    centerOn(m.x * W, m.y * H, Math.max(view.s, view.fit * 4));
    select(m.id);
    m._el.classList.add("pulse");
    setTimeout(function () { if (m._el) m._el.classList.remove("pulse"); }, 4200);
  }

  setInterval(refresh, 60000);

  // live sync: see other people's edits within seconds
  // A tiny fingerprint is polled (no websocket: the web workers are synchronous
  // and a held-open connection would tie one up); real data is fetched only
  // when a fingerprint moves.
  var POLL_MS = 3000, last = null, polling = false, noteTimer = null;
  // One id per open tab, so the server counts tabs, not requests.
  var TAB = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  // "Also here: ie_layout editing · phu viewing (F1-2F)". Other people only;
  // the same person in a second tab is not news to them.
  function renderPeople(people) {
    var box = $("cmap-people"); if (!box) return;
    var others = (people || []).filter(function (p) { return p.username !== C.me; });
    if (plan) others.sort(function (a, b) { return (b.map_id === plan.id) - (a.map_id === plan.id); });
    box.classList.toggle("has", others.length > 0);
    box.innerHTML = others.length ? "<span>" + esc(T.onPage) + "</span>" + others.map(function (p) {
      var elsewhere = !plan || p.map_id !== plan.id, m = mapById(p.map_id);
      return '<span class="cmap-person' + (p.editing ? " edit" : "") + '"><i class="fas ' +
        (p.editing ? "fa-pen" : "fa-eye") + '"></i>' + esc(p.username) + " " +
        esc(p.editing ? T.isEditing : T.isViewing) +
        (elsewhere && m ? ' <span class="where">(' + esc(m.name) + ")</span>" : "") + "</span>";
    }).join("") : "";
  }

  // Reload pins and make the ones someone else just changed pulse once, so a
  // move by another editor is noticed, not just silently applied.
  function loadMarkersShowingChanges() {
    var before = {};
    markers.forEach(function (m) { before[m.id] = m.updated_at; });
    return loadMarkers().then(function () {
      markers.forEach(function (m) {
        if (m.updated_by !== C.me && before[m.id] !== m.updated_at && m._el) {
          m._el.classList.add("pulse");
          setTimeout(function () { if (m._el) m._el.classList.remove("pulse"); }, 4200);
        }
      });
    });
  }

  function note(msg) {
    var el = $("cmap-note"); if (!el) return;
    el.textContent = msg; el.classList.add("show");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { el.classList.remove("show"); }, 6000);
  }

  function renderSelect() {
    var keep = plan ? plan.id : null, groups = {}, order = [];
    maps.forEach(function (m) {
      var b = m.building || "";
      if (!groups[b]) { groups[b] = []; order.push(b); }
      groups[b].push(m);
    });
    sel.innerHTML = maps.length ? order.map(function (b) {
      return '<optgroup label="' + esc(b || T.other) + '">' + groups[b].map(function (m) {
        return '<option value="' + m.id + '">' + esc(optText(m)) + "</option>";
      }).join("") + "</optgroup>";
    }).join("") : '<option value="">' + esc(T.noPlans) + "</option>";
    if (keep && mapById(keep)) sel.value = String(keep);
  }

  // Re-read the plan list; reload the open plan when its picture moved on.
  function syncMaps() {
    return api(BASE + "/maps.json").then(function (j) {
      var oldRev = plan ? plan.image_rev : null, id = plan ? plan.id : null;
      maps = j.maps; renderSelect();
      if (id && !mapById(id)) {          // deleted by someone else
        plan = null; last = null;
        if (maps.length) loadMap(maps[0].id); else location.href = BASE;
        return;
      }
      if (id) {
        plan = mapById(id);
        if (plan.image_rev !== oldRev) loadMap(id);
      }
    });
  }

  function planChanged(msg) {
    note(msg || T.planChanged);
    return syncMaps().catch(function () {});
  }

  function poll() {
    if (polling || busy || sliding || document.hidden || !plan) return;
    polling = true;
    var id = plan.id;
    api(BASE + "/" + id + "/state", { tab: TAB, editing: editing }).then(function (s) {
      if (!plan || plan.id !== id) return;
      renderPeople(s.people);
      if (s.alarm_stamp !== undefined) emit("alarms", { alarm_stamp: s.alarm_stamp, active_alarms: s.active_alarms || [] });
      if (!plan || plan.id !== id) return;
      var prev = last; last = s;
      if (!prev) return;                                  // first sample: nothing to compare
      if (s.image_rev === null || s.image_rev !== plan.image_rev) {
        return planChanged(s.image_rev === null ? T.planGone : fmt(T.planChangedBy, s.updated_by || "?"));
      }
      var work = [];
      if (s.maps_stamp !== prev.maps_stamp) work.push(syncMaps());
      if (s.regions_stamp !== prev.regions_stamp) emit("regions");
      if (s.pins_stamp !== prev.pins_stamp) { work.push(loadMarkersShowingChanges()); loadCams(); }
      else if (s.health_stamp !== prev.health_stamp) work.push(loadMarkers());   // a camera's picture changed state
      return Promise.all(work);
    }).catch(function () {}).then(function () { polling = false; });
  }
  setInterval(poll, POLL_MS);
  // Coming back to the tab: catch up at once instead of waiting for the tick.
  document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });

  // find a pinned camera or door
  var findBox = $("cmap-find"), findOut = $("cmap-find-results"), findClear = $("cmap-find-clear"), findRows = [], findDoors = [];
  function closeFind() { findOut.classList.remove("open"); }
  function syncFindClear() { if (findClear) findClear.classList.toggle("show", !!findBox.value.trim()); }
  findBox.addEventListener("input", syncFindClear);
  if (findClear) findClear.onclick = function () { findBox.value = ""; syncFindClear(); closeFind(); findBox.focus(); };
  findBox.addEventListener("input", debounce(function () {
    var q = findBox.value.trim();
    if (!q) { closeFind(); return; }
    api(C.urls.search, { mode: "locate", q: q }).then(function (j) {
      findRows = j.rows || [];
      findDoors = j.doors || [];
      var td = T.doors || {};
      var html = "";
      if (findDoors.length) {
        if (findRows.length) html += '<div class="cmap-find-sec">' + esc(td.secDoors || "Doors") + "</div>";
        html += findDoors.map(function (d, i) {
          var cls = d.capture_enabled ? (d.camera_count ? " watched" : " watched-warn") : (d.source === "ocs" ? " src-ocs" : "");
          return '<div class="cmap-find-row" data-kind="door" data-i="' + i + '">' +
            '<span class="cmap-sdoor-dot' + cls + '"><i class="fas fa-door-closed"></i></span>' +
            '<div><div>' + esc(d.name || "—") + (d.capture_enabled ? ' <i class="fas fa-shield-halved" style="color:#0275b8;font-size:10px"></i>' : "") +
            '</div><div class="sub">' + esc(d.ext_ref) + " · " + esc(T.onPlan) + " <b>" + esc(d.map_name) + "</b></div></div></div>";
        }).join("");
      }
      if (findRows.length) {
        if (findDoors.length) html += '<div class="cmap-find-sec">' + esc(td.secCameras || "Cameras") + "</div>";
        html += findRows.map(function (r, i) {
          return '<div class="cmap-find-row" data-kind="cam" data-i="' + i + '"><span class="cmap-dot ' + stClass(r) + '"></span><div><div>' +
            esc(r.name || "—") + '</div><div class="sub">' + esc(r.ip) + " · " + esc(r.channels) + " · " + esc(T.onPlan) +
            " <b>" + esc(r.map_name) + "</b></div></div></div>";
        }).join("");
      }
      findOut.innerHTML = html || '<div class="cmap-find-empty">' + esc(T.noResults) + "</div>";
      findOut.classList.add("open");
    }).catch(function () {});
  }, 250));
  findBox.addEventListener("focus", function () { if (findOut.innerHTML) findOut.classList.add("open"); });
  findOut.addEventListener("click", function (e) {
    var row = e.target.closest(".cmap-find-row"); if (!row) return;
    closeFind();
    if (row.dataset.kind === "door") {
      var d = findDoors[+row.dataset.i];
      if (d && window.CmapDoors && window.CmapDoors.focusDoor) window.CmapDoors.focusDoor(d.map_id, d.id);
      return;
    }
    var r = findRows[+row.dataset.i];
    if (!r) return;
    if (!plan || plan.id !== r.map_id) loadMap(r.map_id, r.id); else focus(r.id);
  });
  document.addEventListener("pointerdown", function (e) { if (!e.target.closest(".cmap-find")) closeFind(); });

  // names toggle
  function setLabels(on) {
    root.classList.toggle("cmap-labels", on);
    $("cmap-labels").classList.toggle("on", on);
    try { localStorage.setItem("cmap.labels", on ? "1" : "0"); } catch (e) {}
  }
  $("cmap-labels").onclick = function () { setLabels(!root.classList.contains("cmap-labels")); };
  // Names are on unless this browser was told otherwise: a plan is read by
  // name, and hovering pin after pin to find one is what the map is meant to end.
  var labelsOn = true;
  try { labelsOn = localStorage.getItem("cmap.labels") !== "0"; } catch (e) {}
  setLabels(labelsOn);

  // black & white floor plan toggle
  function setBW(on) {
    root.classList.toggle("cmap-bw", on);
    $("cmap-bw").classList.toggle("on", on);
    try { localStorage.setItem("cmap.bw", on ? "1" : "0"); } catch (e) {}
  }
  $("cmap-bw").onclick = function () { setBW(!root.classList.contains("cmap-bw")); };
  // Colour is the default; the plan goes grey only when this browser asked for it.
  var bwOn = false;
  try { bwOn = localStorage.getItem("cmap.bw") === "1"; } catch (e) {}
  setBW(bwOn);

  // edit mode: cameras to place
  var camList = $("cmap-cam-list"), camRows = [], dragRow = null;
  function loadCams() {
    if (!editing || !camList) return;
    api(C.urls.search, { mode: "place", q: $("cmap-cam-q").value.trim(), unplaced: $("cmap-cam-unplaced").checked })
      .then(function (j) {
        camRows = j.rows;
        camList.innerHTML = j.rows.length ? j.rows.map(function (r, i) {
          return '<div class="cmap-cam" draggable="true" data-i="' + i + '"><span class="cmap-dot ' + stClass(r) + '"></span><div>' +
            '<div class="nm">' + esc(r.name || "—") + '</div><div class="sub">' + esc(r.ip) + " · " + esc(r.channels) + "</div>" +
            (r.map_id ? '<div class="placed"><i class="fas fa-location-dot"></i> ' + esc(r.map_name) + "</div>" : "") + "</div></div>";
        }).join("") : '<div class="cmap-find-empty">' + esc(T.noCams) + "</div>";
      }).catch(function () {});
  }
  if (camList) {
    $("cmap-cam-q").addEventListener("input", debounce(loadCams, 250));
    $("cmap-cam-unplaced").addEventListener("change", loadCams);
    camList.addEventListener("dragstart", function (e) {
      var row = e.target.closest(".cmap-cam"); if (!row) return;
      dragRow = camRows[+row.dataset.i];
      e.dataTransfer.setData("text/plain", dragRow.camera_key);
      e.dataTransfer.effectAllowed = "copyMove";
    });
    $("cmap-planned-chip").addEventListener("dragstart", function (e) {
      dragRow = { planned: true };
      e.dataTransfer.setData("text/plain", "planned");
      e.dataTransfer.effectAllowed = "copy";
    });
    function endRowDrag() { dragRow = null; vp.classList.remove("drop-ok"); markDropTarget(null); }
    camList.addEventListener("dragend", endRowDrag);
    $("cmap-planned-chip").addEventListener("dragend", endRowDrag);
    // A camera dragged over a planned position lights it up: dropping there
    // assigns the camera to it instead of pinning it beside it.
    var dropTarget = null;
    function markDropTarget(el) {
      if (dropTarget === el) return;
      if (dropTarget) dropTarget.classList.remove("drop-target");
      dropTarget = el;
      if (el) el.classList.add("drop-target");
    }
    vp.addEventListener("dragover", function (e) {
      if (!dragRow || !plan) return;
      e.preventDefault();
      vp.classList.add("drop-ok");
      markDropTarget(dragRow.planned ? null : e.target.closest(".cmap-pin.planned"));
    });
    vp.addEventListener("dragleave", function (e) { if (e.target === vp) vp.classList.remove("drop-ok"); });
    vp.addEventListener("drop", function (e) {
      vp.classList.remove("drop-ok");
      if (!dragRow || !plan) return;
      e.preventDefault();
      var r = dragRow; dragRow = null;
      markDropTarget(null);
      var p = toPlan(e.clientX, e.clientY);
      var slot = !r.planned && e.target.closest(".cmap-pin.planned");
      if (slot) return assignTo(byId[+slot.dataset.id], r);
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return;
      if (r.planned) return addPlanned(p);
      if (r.map_id && r.map_id !== plan.id && !confirm(fmt(T.moveHere, r.map_name))) return;
      api(BASE + "/markers", { map_id: plan.id, camera_key: r.camera_key, x: p.x, y: p.y, rev: plan.image_rev }).then(function (j) {
        return loadMarkers().then(function () { select(j.id); loadCams(); });
      }).catch(function (err) {
        if (err.stale) return planChanged(err.message);
        alert(T.saveFailed + " " + err.message);
      });
    });
  }

  // export to PDF
  // Built in the browser (the server has no PDF or imaging library), from the
  // plan's full-resolution picture plus the pins as vector graphics; jsPDF and
  // the builder are fetched only when someone exports.
  var pdfBtn = $("cmap-pdf"), pdfBusy = false;
  function fileSafe(s) { return String(s).replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^_+|_+$/g, "") || "plan"; }
  pdfBtn.onclick = function () {
    if (!plan || pdfBusy) return;
    pdfBusy = true; pdfBtn.disabled = true;
    note(T.pdfBuilding);
    var p = plan, now = new Date();
    var stamp = now.getFullYear() + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0") +
      "-" + String(now.getHours()).padStart(2, "0") + String(now.getMinutes()).padStart(2, "0");
    loadScript(C.urls.jspdf).then(function () { return loadScript(C.urls.pdfBuilder); }).then(function () {
      return window.CmapPdf.build({
        title: p.building ? p.building + " · " + p.name : p.name,
        subtitle: fmt(T.pdfSub, now.toLocaleString(), C.me || "", markers.length),
        user: C.me,
        width: W, height: H, mime: p.mime,
        imageUrl: BASE + "/" + p.id + "/image?v=" + p.version,
        fontUrl: C.urls.font, fontBoldUrl: C.urls.fontBold,
        markers: markers.map(function (m) {
          return { x: m.x, y: m.y, direction: m.direction, fov: m.fov, view_range: m.view_range,
                   status: m.status, customs: !!m.customs, planned: m.planned, name: m.name, ip: m.ip, channels: m.channels,
                   model: m.model, serial: m.serial, switch_name: m.switch_name, switch_port: m.switch_port,
                   room: m.room };
        }),
        t: T
      });
    }).then(function (blob) {
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "CameraMap_" + fileSafe(p.name) + "_" + stamp + ".pdf";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
      note(fmt(T.pdfDone, (blob.size / 1048576).toFixed(1)));
    }).catch(function (err) {
      alert(T.pdfFailed + " " + (err && err.message || err));
    }).then(function () { pdfBusy = false; pdfBtn.disabled = false; });
  };

  // planned positions
  // A pin drawn before its camera exists; once the camera is installed it is
  // assigned here and keeps the drawn position and aim.
  function nextLabel() {
    var n = 0;
    markers.forEach(function (m) { var k = /^P-(\d+)$/.exec(m.label || ""); if (k) n = Math.max(n, +k[1]); });
    return "P-" + (n < 9 ? "0" : "") + (n + 1);
  }
  function failed(err) {
    if (err.stale) return planChanged(err.message);
    alert(T.saveFailed + " " + err.message);
    refresh();
  }
  function addPlanned(p) {
    var label = prompt(T.plannedName, nextLabel());
    if (label === null || !label.trim()) return;
    api(BASE + "/planned", { map_id: plan.id, label: label.trim(), x: p.x, y: p.y, rev: plan.image_rev }).then(function (j) {
      return loadMarkers().then(function () { select(j.id); });
    }).catch(failed);
  }
  function renamePlanned(m) {
    var label = prompt(T.plannedName, m.label);
    if (label === null || !label.trim() || label.trim() === m.label) return;
    api(BASE + "/markers/" + m.id, { label: label.trim(), rev: plan.image_rev }).then(loadMarkers).catch(failed);
  }
  function assignTo(m, r) {
    if (!m || !m.planned) return;
    if (r.map_id && !confirm(fmt(T.assignMove, r.name || r.ip, r.map_name))) return;
    api(BASE + "/markers/" + m.id + "/assign", { camera_key: r.camera_key, rev: plan.image_rev }).then(function () {
      closeAssign();
      return loadMarkers().then(function () { select(m.id); loadCams(); });
    }).catch(failed);
  }
  function unassign(m) {
    if (!confirm(fmt(T.confirmUnassign, m.name || m.ip))) return;
    api(BASE + "/markers/" + m.id + "/unassign", { rev: plan.image_rev }).then(function () {
      return loadMarkers().then(function () { select(m.id); loadCams(); });
    }).catch(failed);
  }

  // The camera picker for "Assign camera…".
  var asOv = $("cmap-assign-ov"), asList = $("cmap-assign-list"), asRows = [], asSlot = null;
  function closeAssign() { if (asOv) asOv.classList.remove("open"); asSlot = null; }
  function loadAssign() {
    api(C.urls.search, { mode: "place", q: $("cmap-assign-q").value.trim(), unplaced: $("cmap-assign-unplaced").checked })
      .then(function (j) {
        asRows = j.rows;
        asList.innerHTML = j.rows.length ? j.rows.map(function (r, i) {
          return '<div class="cmap-cam pick" data-i="' + i + '"><span class="cmap-dot ' + stClass(r) + '"></span><div>' +
            '<div class="nm">' + esc(r.name || "—") + '</div><div class="sub">' + esc(r.ip) + " · " + esc(r.channels) +
            (r.serial ? " · " + esc(r.serial) : "") + "</div>" +
            (r.map_id ? '<div class="placed"><i class="fas fa-location-dot"></i> ' + esc(r.map_name) + "</div>" : "") + "</div></div>";
        }).join("") : '<div class="cmap-find-empty">' + esc(T.noCams) + "</div>";
      }).catch(function () {});
  }
  function openAssign(m) {
    if (!asOv) return;
    asSlot = m;
    $("cmap-assign-slot").textContent = m.name;
    asOv.classList.add("open");
    loadAssign();
    $("cmap-assign-q").focus();
  }
  if (asOv) {
    $("cmap-assign-q").addEventListener("input", debounce(loadAssign, 250));
    $("cmap-assign-unplaced").addEventListener("change", loadAssign);
    $("cmap-assign-cancel").onclick = closeAssign;
    asOv.addEventListener("click", function (e) { if (e.target === asOv) closeAssign(); });
    asList.addEventListener("click", function (e) {
      var row = e.target.closest(".cmap-cam"); if (!row || !asSlot) return;
      assignTo(asSlot, asRows[+row.dataset.i]);
    });
    $("cmap-assign").onclick = function () { var m = byId[selId]; if (m && m.planned) openAssign(m); };
  }

  var editBtn = $("cmap-edit");
  if (editBtn) editBtn.onclick = function () {
    editing = !editing;
    root.classList.toggle("cmap-editing", editing);
    editBtn.classList.toggle("on", editing);
    editBtn.querySelector("span").textContent = editing ? T.doneEditing : T.editMode;
    hideMenu();
    if (editing) loadCams();
    poll();   // tell the others straight away, not on the next tick
    if (selId) placeHandle(byId[selId]);
    emit("edit", editing);
    // The side panel takes width from the viewport; keep the plan's centre put.
    var cx = (vp.clientWidth / 2 - view.tx) / view.s, cy = (vp.clientHeight / 2 - view.ty) / view.s;
    requestAnimationFrame(function () { if (plan) centerOn(cx, cy, view.s); });
  };

  // plan upload (add / replace)
  var ov = $("cmap-plan-ov");
  var prepared = null;    // { blob, width, height, name } — what Save sends
  // The decoded file before any turn, so turning re-renders from the original
  // instead of stacking lossy re-encodes: { kind: "raster"|"svg", blob, w, h, name, keep }.
  var source = null;
  var turn = 0;           // clockwise degrees: 0 / 90 / 180 / 270
  var turnPins = false;   // source is this plan's current picture, so pins turn too
  var pdfDoc = null, pdfName = "";
  var planMode = "add";

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (document.querySelector('script[data-src="' + src + '"]')) return resolve();
      var s = document.createElement("script");
      s.src = src; s.dataset.src = src;
      s.onload = resolve; s.onerror = function () { reject(new Error("load " + src)); };
      document.head.appendChild(s);
    });
  }
  function canvasToPng(canvas) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) { b ? resolve(b) : reject(new Error(T.unreadable)); }, "image/png");
    });
  }
  function imageSize(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob), im = new Image();
      im.onload = function () { resolve({ w: im.naturalWidth, h: im.naturalHeight, img: im, url: url }); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error(T.unreadable)); };
      im.src = url;
    });
  }
  function baseName(name) { return name.replace(/\.[^.]+$/, ""); }
  function setErr(msg) { $("cmap-plan-err").textContent = msg || ""; }
  function setPreview(blob, msg) {
    var box = $("cmap-prev");
    box.innerHTML = "";
    if (blob) {
      var im = document.createElement("img");
      im.src = URL.createObjectURL(blob);
      box.appendChild(im);
    }
    if (msg) { var d = document.createElement("div"); d.className = "msg"; d.textContent = msg; box.appendChild(d); }
  }
  function done(blob, w, h, name) {
    if (blob.size > C.maxBytes) { prepared = null; setPreview(null, ""); setErr(T.tooBig); return; }
    prepared = { blob: blob, width: Math.round(w), height: Math.round(h), name: name };
    setErr("");
    setPreview(blob, name + " · " + Math.round(w) + " × " + Math.round(h) + " px · " + (blob.size / 1048576).toFixed(1) + " MB");
  }

  function setTurn(deg) {
    turn = ((deg % 360) + 360) % 360;
    $("cmap-rot-v").textContent = turn + "°";
    $("cmap-rot-hint").textContent = turn && turnPins ? T.turnPins : "";
  }

  // A plain picture turned on a canvas. JPEG stays JPEG so a photo-like plan
  // does not balloon past the upload limit as PNG.
  function turnRaster(src) {
    if (!turn && src.keep) return Promise.resolve(done(src.blob, src.w, src.h, src.name));
    return imageSize(src.blob).then(function (r) {
      var side = turn % 180 !== 0;
      var canvas = document.createElement("canvas");
      canvas.width = side ? r.h : r.w; canvas.height = side ? r.w : r.h;
      var ctx = canvas.getContext("2d");
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(turn * Math.PI / 180);
      ctx.drawImage(r.img, -r.w / 2, -r.h / 2);
      URL.revokeObjectURL(r.url);
      var jpeg = src.blob.type === "image/jpeg";
      var name = jpeg ? src.name : baseName(src.name) + ".png";
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (b) { b ? resolve(b) : reject(new Error(T.unreadable)); },
                      jpeg ? "image/jpeg" : "image/png", 0.92);
      }).then(function (b) { done(b, canvas.width, canvas.height, name); });
    });
  }

  // An SVG turned by wrapping it in an outer <svg> with a transform, so it
  // stays vector instead of being flattened to pixels.
  function turnSvg(src) {
    var k = 4000 / Math.max(src.w, src.h);   // see prepareFile: lay it out large
    if (!turn) return done(src.blob, src.w * k, src.h * k, src.name);
    var inner = src.svg.cloneNode(true);
    inner.setAttribute("width", src.w); inner.setAttribute("height", src.h);
    if (!inner.getAttribute("viewBox")) inner.setAttribute("viewBox", "0 0 " + src.w + " " + src.h);
    var side = turn % 180 !== 0, W = side ? src.h : src.w, H = side ? src.w : src.h;
    var move = { 90: src.h + ",0", 180: src.w + "," + src.h, 270: "0," + src.w }[turn];
    var text = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H +
      '" viewBox="0 0 ' + W + " " + H + '"><g transform="translate(' + move + ") rotate(" + turn + ')">' +
      new XMLSerializer().serializeToString(inner) + "</g></svg>";
    done(new Blob([text], { type: "image/svg+xml" }), W * k, H * k, src.name);
  }

  function renderTurn() {
    if (pdfDoc) return renderPdfPage();
    if (!source) return Promise.resolve();
    prepared = null;
    setPreview(null, T.reading);
    return Promise.resolve(source.kind === "svg" ? turnSvg(source) : turnRaster(source))
      .catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
  }

  // The plan's current picture as the source, for turning a plan in place.
  function loadCurrentPicture() {
    return fetch(BASE + "/" + plan.id + "/image?v=" + plan.version, { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then(function (blob) {
        var name = plan.file_name || plan.name;
        if (blob.type === "image/svg+xml") return blob.text().then(function (text) { return svgSource(text, name); });
        return { kind: "raster", blob: blob, w: plan.width, h: plan.height, name: name, keep: true };
      });
  }

  function svgSource(text, name) {
    if (/<script|javascript:|<foreignobject/i.test(text)) throw new Error("");
    var doc = new DOMParser().parseFromString(text, "image/svg+xml");
    var svg = doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== "svg") throw new Error("");
    var w = parseFloat(svg.getAttribute("width")), h = parseFloat(svg.getAttribute("height"));
    var vb = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(parseFloat);
    if (!(w > 0 && h > 0) && vb.length === 4) { w = vb[2]; h = vb[3]; }
    if (!(w > 0 && h > 0)) throw new Error("");
    return { kind: "svg", blob: new Blob([text], { type: "image/svg+xml" }), svg: svg, w: w, h: h, name: name };
  }

  function turnBy(delta) {
    setErr("");
    if (!source && !pdfDoc) {
      if (planMode !== "edit" || !plan) { setErr(T.chooseFile); return; }
      setPreview(null, T.reading);
      return loadCurrentPicture().then(function (src) {
        source = src; turnPins = true; setTurn(turn + delta); return renderTurn();
      }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
    }
    setTurn(turn + delta);
    return renderTurn();
  }

  function renderPdfPage() {
    var pageNo = +$("cmap-pdf-page").value || 1, target = +$("cmap-pdf-q").value || 6000;
    setPreview(null, fmt(T.rendering, pageNo)); prepared = null;
    return pdfDoc.getPage(pageNo).then(function (page) {
      // pdf.js turns the page itself, so a turned PDF is as sharp as an upright one.
      var rotation = (page.rotate + turn) % 360;
      var v1 = page.getViewport({ scale: 1, rotation: rotation });
      var scale = target / Math.max(v1.width, v1.height);
      // Browsers refuse canvases past roughly 2^26 pixels; stay under it.
      var area = v1.width * v1.height * scale * scale;
      if (area > 6.4e7) scale *= Math.sqrt(6.4e7 / area);
      var vp1 = page.getViewport({ scale: scale, rotation: rotation });
      var canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp1.width); canvas.height = Math.floor(vp1.height);
      var ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);   // PDFs are transparent
      return page.render({ canvasContext: ctx, viewport: vp1 }).promise.then(function () {
        return canvasToPng(canvas).then(function (b) {
          done(b, canvas.width, canvas.height, pdfName + (pdfDoc.numPages > 1 ? "-p" + pageNo : "") + ".png");
        });
      });
    }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
  }

  function prepareFile(file) {
    prepared = null; pdfDoc = null; source = null; turnPins = false; setErr(""); setTurn(0);
    $("cmap-pdf-opts").style.display = "none";
    setPreview(null, T.reading);
    var name = file.name || "plan", ext = (name.split(".").pop() || "").toLowerCase(), type = file.type || "";

    if (type === "application/pdf" || ext === "pdf") {
      pdfName = baseName(name);
      return loadScript(C.urls.pdfjs).then(function () {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = C.urls.pdfWorker;
        return file.arrayBuffer();
      }).then(function (buf) {
        return window.pdfjsLib.getDocument({ data: buf }).promise;
      }).then(function (doc) {
        pdfDoc = doc;
        var opts = [];
        for (var i = 1; i <= doc.numPages; i++) opts.push('<option value="' + i + '">' + esc(T.pages) + " " + i + "</option>");
        $("cmap-pdf-page").innerHTML = opts.join("");
        $("cmap-pdf-opts").style.display = "flex";
        return renderPdfPage();
      }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
    }

    if (ext === "tif" || ext === "tiff" || type === "image/tiff") {
      return loadScript(C.urls.pako).then(function () { return loadScript(C.urls.utif); })
        .then(function () { return file.arrayBuffer(); })
        .then(function (buf) {
          var ifds = window.UTIF.decode(buf);
          var page = ifds[0];
          window.UTIF.decodeImage(buf, page);
          var rgba = window.UTIF.toRGBA8(page);
          var canvas = document.createElement("canvas");
          canvas.width = page.width; canvas.height = page.height;
          canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer), page.width, page.height), 0, 0);
          return canvasToPng(canvas).then(function (b) {
            source = { kind: "raster", blob: b, w: page.width, h: page.height, name: baseName(name) + ".png", keep: true };
            return renderTurn();
          });
        }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
    }

    if (ext === "svg" || type === "image/svg+xml") {
      return file.text().then(function (text) {
        // Laid out at 4000 px in turnSvg: the browser rasterises an <img> at
        // its layout size, so a 600-unit SVG would blur once zoomed.
        source = svgSource(text, name);
        return renderTurn();
      }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
    }

    // Everything else the browser can decode: PNG/JPG/GIF/WEBP go up as they
    // are; BMP and the like are re-encoded as PNG so the server stores a web format.
    return imageSize(file).then(function (r) {
      URL.revokeObjectURL(r.url);
      source = { kind: "raster", blob: file, w: r.w, h: r.h, name: name,
                 keep: /^image\/(png|jpeg|gif|webp)$/.test(type) };
      return renderTurn();
    }).catch(function (err) { setErr(T.unreadable + " " + (err.message || "")); setPreview(null, ""); });
  }

  function openPlan(mode) {
    planMode = mode;
    var f = $("cmap-plan-form");
    f.reset(); prepared = null; pdfDoc = null; source = null; turnPins = false; setTurn(0);
    setErr(""); setPreview(null, "");
    $("cmap-pdf-opts").style.display = "none";
    $("cmap-plan-title").textContent = mode === "add" ? T.addPlan : T.editPlan;
    $("cmap-file-label").textContent = mode === "add" ? T.planFile : T.newFileOptional;
    if ($("cmap-plan-del")) $("cmap-plan-del").style.display = mode === "edit" ? "" : "none";
    if (mode === "edit" && plan) {
      f.elements.name.value = plan.name;
      f.elements.building.value = plan.building || "";
      f.elements.sort_order.value = plan.sort_order || 0;
    }
    ov.classList.add("open");
    f.elements.name.focus();
  }
  if (ov) {
    $("cmap-plan-add").onclick = function () { openPlan("add"); };
    $("cmap-plan-edit").onclick = function () { if (plan) openPlan("edit"); };
    $("cmap-plan-cancel").onclick = function () { ov.classList.remove("open"); };
    $("cmap-file").addEventListener("change", function () { if (this.files[0]) prepareFile(this.files[0]); });
    $("cmap-pdf-page").addEventListener("change", function () { if (pdfDoc) renderPdfPage(); });
    $("cmap-pdf-q").addEventListener("change", function () { if (pdfDoc) renderPdfPage(); });
    $("cmap-rot-l").onclick = function () { turnBy(-90); };
    $("cmap-rot-r").onclick = function () { turnBy(90); };

    $("cmap-plan-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var f = this;
      if (planMode === "add" && !prepared) { setErr(T.chooseFile); return; }
      var fd = new FormData();
      fd.append("name", f.elements.name.value.trim());
      fd.append("building", f.elements.building.value.trim());
      fd.append("sort_order", f.elements.sort_order.value || "0");
      if (prepared) {
        fd.append("file", prepared.blob, prepared.name);
        fd.append("file_name", prepared.name);
        fd.append("width", prepared.width);
        fd.append("height", prepared.height);
        if (turnPins && turn) fd.append("turn_pins", turn);
        if (plan && planMode === "edit") fd.append("image_rev", plan.image_rev);
      }
      var btn = $("cmap-plan-save");
      btn.disabled = true; setErr(T.saving);
      var url = planMode === "add" ? BASE + "/maps" : BASE + "/maps/" + plan.id;
      api(url, fd, true).then(function (j) {
        location.href = BASE + "?map=" + (planMode === "add" ? j.id : plan.id);
      }).catch(function (err) {
        // The plan was turned or replaced by someone else while this dialog
        // was open: what is in the preview was built from the old picture.
        if (err.stale) { ov.classList.remove("open"); btn.disabled = false; return planChanged(err.message); }
        setErr(T.saveFailed + " " + err.message); btn.disabled = false;
      });
    });

    // Only rendered for roles that may delete a plan ("mapper" may not).
    if ($("cmap-plan-del")) $("cmap-plan-del").onclick = function () {
      if (!plan || !confirm(fmt(T.confirmDelete, plan.name, markers.length))) return;
      api(BASE + "/maps/" + plan.id + "/delete", {}).then(function () {
        try { localStorage.removeItem("cmap.last"); } catch (e) {}
        location.href = BASE;
      }).catch(function (err) { setErr(T.saveFailed + " " + err.message); });
    };
  }

  // popovers (Layers & View, More actions, Legend & filter)
  var layersBtn = $("cmap-layers-toggle"), layersPop = $("cmap-layers-pop");
  var moreBtn = $("cmap-more-btn"), morePop = $("cmap-more-pop");
  var legendBtn = $("cmap-legend-toggle"), legendPop = $("cmap-legend-pop");
  function setPop(pop, btn, open) {
    if (!pop) return;
    pop.classList.toggle("open", open);
    if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  }
  function closePopovers(except) {
    var had = false;
    [[layersPop, layersBtn], [morePop, moreBtn], [legendPop, legendBtn]].forEach(function (pair) {
      if (pair[0] && pair[0] !== except && pair[0].classList.contains("open")) {
        setPop(pair[0], pair[1], false);
        had = true;
      }
    });
    return had;
  }
  if (layersBtn && layersPop) {
    layersBtn.onclick = function () {
      var open = !layersPop.classList.contains("open");
      closePopovers(layersPop);
      setPop(layersPop, layersBtn, open);
    };
  }
  if (moreBtn && morePop) {
    moreBtn.onclick = function () {
      var open = !morePop.classList.contains("open");
      closePopovers(morePop);
      setPop(morePop, moreBtn, open);
    };
    morePop.addEventListener("click", function (e) {
      if (e.target.closest(".cmap-pop-item")) closePopovers();
    });
  }
  if (legendBtn && legendPop) {
    legendBtn.onclick = function () {
      var open = !legendPop.classList.contains("open");
      closePopovers(legendPop);
      setPop(legendPop, legendBtn, open);
    };
  }
  if ($("cmap-legend-x")) $("cmap-legend-x").onclick = function () { setPop(legendPop, legendBtn, false); };
  document.addEventListener("pointerdown", function (e) {
    if (e.target.closest(".cmap-pop-wrap, .cmap-legend-dock")) return;
    closePopovers();
  });

  // pluggable multi-layer registry + live Legend & Click-to-Filter
  var layersList = [], layersById = {}, activeFilter = null;
  var camsVisible = true;
  try { camsVisible = localStorage.getItem("cmap.cams.on") !== "0"; } catch (e) {}
  function setCamsVisible(on) {
    camsVisible = !!on;
    root.classList.toggle("cmap-cams-off", !camsVisible);
    try { localStorage.setItem("cmap.cams.on", camsVisible ? "1" : "0"); } catch (e) {}
    if (!camsVisible && selId != null) select(null);
    refreshLayersUI();
  }
  root.classList.toggle("cmap-cams-off", !camsVisible);

  function cameraCounts() {
    var c = { online: 0, customs: 0, offline: 0, warning: 0, missing: 0, planned: 0, bad: 0, warn: 0 };
    markers.forEach(function (m) {
      if (m.planned) { c.planned++; return; }
      if (m.customs && m.status === "online") c.customs++;
      else if (m.status === "online") c.online++;
      else if (m.status === "offline") c.offline++;
      else if (m.status === "warning") c.warning++;
      else c.missing++;
      var h = healthProblem(m);
      if (h) { if (HEALTH_BAD[h]) c.bad++; else c.warn++; }
    });
    return c;
  }

  function applyActiveFilter() {
    var all = vp.querySelectorAll(".is-match");
    for (var i = 0; i < all.length; i++) all[i].classList.remove("is-match");
    vp.classList.toggle("is-filtered", !!activeFilter);
    if (!activeFilter) return;
    layersList.forEach(function (def) {
      if (def.applyFilter) def.applyFilter(activeFilter);
    });
  }

  function findFilterMeta(key) {
    for (var i = 0; i < layersList.length; i++) {
      var def = layersList[i];
      if (def.legendGroups) {
        var grps = def.legendGroups() || [];
        for (var g = 0; g < grps.length; g++) {
          var items = grps[g].items || [];
          for (var j = 0; j < items.length; j++) {
            if (items[j].key === key) return { layer: def, item: items[j] };
          }
        }
      }
      if (def.summaryItems) {
        var sums = def.summaryItems() || [];
        for (var s = 0; s < sums.length; s++) {
          if (sums[s].key === key) return { layer: def, item: sums[s] };
        }
      }
    }
    return null;
  }

  function setMapFilter(key) {
    if (!key || key === activeFilter) {
      activeFilter = null;
      applyActiveFilter();
      refreshLayersUI();
      return;
    }
    var meta = findFilterMeta(key);
    if (meta && meta.layer && meta.layer.isVisible && !meta.layer.isVisible() && meta.layer.setVisible) {
      meta.layer.setVisible(true);
    }
    activeFilter = key;
    applyActiveFilter();
    refreshLayersUI();
  }

  function refreshLayersUI() {
    // 1. Topbar Layers badge + toggle rows
    var rowsBox = $("cmap-layer-rows"), badge = $("cmap-layers-badge");
    var visCount = 0;
    layersList.forEach(function (d) { if (!d.isVisible || d.isVisible()) visCount++; });
    if (badge) badge.textContent = visCount + "/" + layersList.length;
    if (rowsBox) {
      rowsBox.innerHTML = layersList.map(function (d) {
        var on = !d.isVisible || d.isVisible();
        var cnt = d.getCount ? d.getCount() : null;
        var gear = d.onManage
          ? '<span class="gear" role="button" tabindex="0" data-manage="' + esc(d.id) + '" title="' + esc(d.manageTitle || T.manageRegionLayers || "Manage") + '"><i class="fas fa-sliders"></i></span>'
          : "";
        return '<button type="button" class="cmap-lrow' + (on ? " on" : "") + '" data-layer-id="' + esc(d.id) + '">' +
          '<span class="ico"><i class="fas ' + esc(d.icon || "fa-layer-group") + '"></i></span>' +
          '<span class="lbl">' + esc(d.label) + "</span>" +
          (cnt !== null ? '<span class="cnt">' + cnt + "</span>" : "") +
          gear +
          '<span class="cmap-sw" aria-hidden="true"></span></button>';
      }).join("");
    }

    // 2. Compact floating summary pills + expanded grouped Legend
    var sumBox = $("cmap-legend-summary"), sumDiv = $("cmap-legend-div"), body = $("cmap-legend-body");
    var sumHtml = "", legHtml = "";
    layersList.forEach(function (d) {
      if (d.isVisible && !d.isVisible()) return;
      if (d.summaryItems) {
        (d.summaryItems() || []).forEach(function (it) {
          if (!it || !it.count) return;
          var act = activeFilter === it.key ? " is-active" : "";
          sumHtml += '<button type="button" class="cmap-sum-pill' + act + '" data-fkey="' + esc(it.key) +
            '" title="' + esc(it.label + " · " + (T.clickToFilter || "")) + '">' +
            it.swatchHtml + "<span>" + it.count + "</span></button>";
        });
      }
      if (d.legendGroups) {
        (d.legendGroups() || []).forEach(function (grp) {
          if (!grp || !grp.items || !grp.items.length) return;
          legHtml += '<div class="cmap-leg-grp"><div class="cmap-leg-gtitle">' + esc(grp.title) + "</div>" +
            grp.items.map(function (it) {
              var act = activeFilter === it.key ? " is-active" : "";
              var zero = !it.count ? " is-zero" : "";
              return '<button type="button" class="cmap-leg-row' + act + zero + '" data-fkey="' + esc(it.key) + '">' +
                '<span class="sw">' + it.swatchHtml + "</span>" +
                '<span class="nm">' + esc(it.label) + "</span>" +
                '<span class="cnt">' + (it.count || 0) + "</span></button>";
            }).join("") + "</div>";
        });
      }
    });
    if (sumBox) sumBox.innerHTML = sumHtml;
    if (sumDiv) sumDiv.hidden = !sumHtml;
    if (body) body.innerHTML = legHtml || '<div class="cmap-find-empty">' + esc(T.noVisibleLayers || "") + "</div>";

    // 3. Active filter chip
    var chip = $("cmap-filter-chip"), chipLbl = $("cmap-filter-label");
    if (chip && chipLbl) {
      if (activeFilter) {
        var meta = findFilterMeta(activeFilter);
        chip.hidden = false;
        chipLbl.textContent = meta
          ? fmt(T.showingFilter || "Showing: {0} ({1})", meta.item.label, meta.item.count || 0)
          : activeFilter;
      } else {
        chip.hidden = true;
      }
    }

    // 4. Keep spotlight filter synced after redraws
    applyActiveFilter();
  }

  function registerLayer(def) {
    if (!def || !def.id) return;
    if (layersById[def.id]) {
      layersList = layersList.filter(function (x) { return x.id !== def.id; });
    }
    layersById[def.id] = def;
    layersList.push(def);
    layersList.sort(function (a, b) { return (a.order || 50) - (b.order || 50); });
    refreshLayersUI();
  }

  if ($("cmap-layer-rows")) {
    $("cmap-layer-rows").addEventListener("click", function (e) {
      var gear = e.target.closest(".gear");
      if (gear) {
        e.stopPropagation();
        var d = layersById[gear.dataset.manage];
        closePopovers();
        if (d && d.onManage) d.onManage();
        return;
      }
      var row = e.target.closest(".cmap-lrow");
      if (!row) return;
      var def = layersById[row.dataset.layerId];
      if (def && def.setVisible) def.setVisible(!(def.isVisible ? def.isVisible() : true));
    });
  }
  if ($("cmap-legend-body")) {
    $("cmap-legend-body").addEventListener("click", function (e) {
      var row = e.target.closest(".cmap-leg-row");
      if (row) setMapFilter(row.dataset.fkey);
    });
  }
  if ($("cmap-legend-summary")) {
    $("cmap-legend-summary").addEventListener("click", function (e) {
      var pill = e.target.closest(".cmap-sum-pill");
      if (pill) setMapFilter(pill.dataset.fkey);
    });
  }
  if ($("cmap-filter-clear")) $("cmap-filter-clear").onclick = function () { setMapFilter(null); };

  // Register built-in Cameras layer (order 10; Doors=20, Regions=30, future AP/Alarm=40+)
  registerLayer({
    id: "cameras",
    label: T.layerCameras || "Cameras",
    icon: "fa-video",
    order: 10,
    isVisible: function () { return camsVisible; },
    setVisible: setCamsVisible,
    getCount: function () { return markers.length; },
    summaryItems: function () {
      var c = cameraCounts();
      return [
        { key: "cam:online", label: T.online || "Online", swatchHtml: '<span class="cmap-sw-dot st-online"></span>', count: c.online },
        { key: "cam:customs", label: T.customs || "Customs (online)", swatchHtml: '<span class="cmap-sw-dot st-customs"></span>', count: c.customs },
        { key: "cam:offline", label: T.offline || "Offline", swatchHtml: '<span class="cmap-sw-dot st-offline"></span>', count: c.offline }
      ];
    },
    legendGroups: function () {
      var c = cameraCounts();
      return [
        {
          title: T.layerCameras || "Cameras",
          items: [
            { key: "cam:online", label: T.online || "Online", swatchHtml: '<span class="cmap-sw-dot st-online"></span>', count: c.online },
            { key: "cam:customs", label: T.customs || "Customs (online)", swatchHtml: '<span class="cmap-sw-dot st-customs"></span>', count: c.customs },
            { key: "cam:offline", label: T.offline || "Offline", swatchHtml: '<span class="cmap-sw-dot st-offline"></span>', count: c.offline },
            { key: "cam:warning", label: T.warning || "Unknown", swatchHtml: '<span class="cmap-sw-dot st-warning"></span>', count: c.warning },
            { key: "cam:missing", label: T.missing || "Not on any NVR", swatchHtml: '<span class="cmap-sw-dot st-missing"></span>', count: c.missing },
            { key: "cam:planned", label: T.planned || "Planned", swatchHtml: '<span class="cmap-sw-dot planned st-planned"></span>', count: c.planned }
          ]
        },
        {
          title: T.pictureHealth || "Picture health",
          items: [
            { key: "health:bad", label: T.pictureProblem || "Picture problem", swatchHtml: '<span class="cmap-sw-ring bad"></span>', count: c.bad },
            { key: "health:warn", label: T.pictureWarning || "Picture warning", swatchHtml: '<span class="cmap-sw-ring warn"></span>', count: c.warn }
          ]
        }
      ];
    },
    applyFilter: function (key) {
      if (key.indexOf("cam:") !== 0 && key.indexOf("health:") !== 0) return;
      markers.forEach(function (m) {
        var ok = false;
        if (key === "cam:planned") ok = !!m.planned;
        else if (key === "cam:customs") ok = !m.planned && !!m.customs && m.status === "online";
        else if (key === "cam:online") ok = !m.planned && !m.customs && m.status === "online";
        else if (key === "cam:offline") ok = !m.planned && m.status === "offline";
        else if (key === "cam:warning") ok = !m.planned && m.status === "warning";
        else if (key === "cam:missing") ok = !m.planned && (!m.status || m.status === "missing");
        else if (key === "health:bad") ok = !!HEALTH_BAD[healthProblem(m)];
        else if (key === "health:warn") ok = !!HEALTH_WARN[healthProblem(m)];
        if (ok) {
          if (m._el) m._el.classList.add("is-match");
          if (m._cone) m._cone.classList.add("is-match");
        }
      });
    }
  });

  // start
  var params = new URLSearchParams(location.search);
  var want = +params.get("map") || 0, focusId = +params.get("focus") || 0;
  if (!mapById(want)) {
    var last = 0;
    try { last = +localStorage.getItem("cmap.last") || 0; } catch (e) {}
    want = mapById(last) ? last : (sel.options.length && sel.value ? +sel.value : 0);
  }
  if (want) loadMap(want, focusId);
  else stage.style.display = "none";

  // What the region and door layers need from the page (read-only views + safe navigation).
  window.CmapCore = {
    C: C, T: T, api: api, BASE: BASE, vp: vp, stage: stage, cones: cones, handle: handle,
    on: function (name, fn) { (hooks[name] = hooks[name] || []).push(fn); },
    plan: function () { return plan; }, size: function () { return { w: W, h: H }; },
    scale: function () { return view.s; }, toPlan: toPlan, isEditing: function () { return editing; },
    markers: function () { return markers; }, note: note, planChanged: planChanged,
    setBusy: function (b) { busy = b; },
    loadMap: loadMap, focusMarker: focus, closeCamCard: function () { select(null); },
    centerOn: function (x, y, mult) { centerOn(x * W, y * H, Math.max(view.s, view.fit * (mult || 3.5))); },
    registerLayer: registerLayer, refreshLayersUI: refreshLayersUI,
    setMapFilter: setMapFilter, getMapFilter: function () { return activeFilter; },
    closePopovers: closePopovers,
    pulse: function (id) {
      var m = byId[id]; if (!m || !m._el) return;
      m._el.classList.add("pulse");
      setTimeout(function () { if (m._el) m._el.classList.remove("pulse"); }, 4200);
    }
  };
})();
