/* Camera Map - Honeywell IP Alarm II live layer.
 *
 * - Distinct amber-orange diamond pins for standalone IP Alarm zones (separate from
 * round green Cameras and rounded-square Access Doors).
 * - True 1-pin merge when linked to an Access Door on the same plan: hides the
 * duplicate alarm pin and renders an amber bell badge on the door pin (flashing
 * crimson red in realtime when alarming).
 * - Full 3-tab right-hand Alarm Inspector Drawer for standalone alarm zones:
 * Cameras (map pick + FOV suggestions + AI Door ROI + SVG lines), Events, Evidence,
 * plus 1-click "Attach to door" nearest-door merge.
 * - Evidence capture is triggered exclusively by IP Alarm events (never by card swipes).
 */
(function () {
  "use strict";
  var K = window.CmapCore;
  if (!K) return;
  var C = K.C, T = (K.T.alarms || {}), TD = (K.T.doors || {});
  var api = K.api, BASE = K.BASE, vp = K.vp, stage = K.stage;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(s) {
    var a = arguments;
    return String(s == null ? "" : s).replace(/\{(\d)\}/g, function (_, i) {
      var v = a[+i + 1]; return v == null ? "" : v;
    });
  }
  function size() { return K.size(); }
  function editing() { return K.isEditing(); }
  function canEdit() { return !!C.canEdit; }
  function isAdmin() { return !!C.isAdmin; }
  function D() { return window.CmapDoors || {}; }

  // Stage layers: orange SVG alarm<->camera link lines under pins, diamond alarm pins above doors
  var linksSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  linksSvg.setAttribute("class", "cmap-alarm-links");
  stage.insertBefore(linksSvg, stage.firstChild ? stage.firstChild.nextSibling : null);

  var box = document.createElement("div");
  box.className = "cmap-alarms-layer";
  stage.appendChild(box);

  var catalog = { panels: [], zones: [] };
  var mapZones = [];       // standalone + door-linked zones relevant to current plan
  var activeAlarms = [];   // all active alarms across every plan (from /state poll)
  var byId = {};
  var selZoneId = null;
  var activeTab = "cams";
  var pickMode = false;
  var placingZoneId = null;
  var pendingFocusZoneId = null;
  var pendingFocusOpts = null;
  var alarmIdx = -1;
  var master = true;
  var autoFocus = true;
  var soundOn = true;
  var seenActive = {};
  var seenReady = false;
  var audioCtx = null;
  var sirenTimer = null;
  var sirenSilenced = false;
  var drag = null;
  var currentDoorId = null;

  try { master = localStorage.getItem("cmap.alarms.on") !== "0"; } catch (e) {}
  try { autoFocus = localStorage.getItem("cmap.alarms.autofocus") !== "0"; } catch (e) {}
  try { soundOn = localStorage.getItem("cmap.alarms.sound") !== "0"; } catch (e) {}
  document.getElementById("cmap-root").classList.toggle("cmap-alarms-off", !master);

  // Web Audio continuous alarm siren (loops until alarm clears or muted)
  function unlockAudio() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") {
        audioCtx.resume().then(function () { syncAlarmSiren(); }).catch(function () {});
      } else {
        syncAlarmSiren();
      }
    } catch (e) {}
  }
  document.addEventListener("pointerdown", unlockAudio, { passive: true });
  document.addEventListener("keydown", unlockAudio, { passive: true });

  function playAlertSound(shortChirp) {
    if (!soundOn) return;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(function () {});
      }
      if (audioCtx.state !== "running") return;
      var t0 = audioCtx.currentTime + 0.02;
      var tones = shortChirp
        ? [{ f: 880, s: 0, d: 0.11 }]
        : [
            { f: 880,  s: 0.00, d: 0.16 },
            { f: 1175, s: 0.18, d: 0.18 },
            { f: 880,  s: 0.44, d: 0.16 },
            { f: 1175, s: 0.62, d: 0.20 }
          ];
      tones.forEach(function (n) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(n.f, t0 + n.s);
        gain.gain.setValueAtTime(0.0001, t0 + n.s);
        gain.gain.exponentialRampToValueAtTime(0.22, t0 + n.s + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.s + n.d);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(t0 + n.s);
        osc.stop(t0 + n.s + n.d + 0.02);
      });
    } catch (e) {}
  }

  function stopAlarmSiren() {
    if (sirenTimer) {
      clearInterval(sirenTimer);
      sirenTimer = null;
    }
  }

  function syncAlarmSiren() {
    var hasActive = activeAlarms.length > 0;
    if (!hasActive) {
      sirenSilenced = false;
      stopAlarmSiren();
      updateMuteButton();
      return;
    }
    var shouldRing = soundOn && !sirenSilenced;
    if (shouldRing && !sirenTimer) {
      playAlertSound(false);
      sirenTimer = setInterval(function () {
        if (!soundOn || sirenSilenced || !activeAlarms.length) {
          stopAlarmSiren();
          updateMuteButton();
          return;
        }
        playAlertSound(false);
      }, 1600);
    } else if (!shouldRing) {
      stopAlarmSiren();
    }
    updateMuteButton();
  }

  function updateMuteButton() {
    var mb = $("cmap-alarm-mute");
    if (!mb) return;
    var show = activeAlarms.length > 0;
    mb.hidden = !show;
    if (!show) return;
    var muted = !soundOn || sirenSilenced;
    mb.classList.toggle("is-muted", muted);
    mb.title = muted ? (T.unmuteSiren || "Unmute alarm siren") : (T.muteSiren || "Mute alarm siren");
    mb.innerHTML = '<i class="fas ' + (muted ? "fa-volume-xmark" : "fa-volume-high") + '"></i> ' +
      esc(muted ? (T.unmuteSiren || "Unmute") : (T.muteSiren || "Mute"));
  }

  if ($("cmap-alarm-mute")) {
    $("cmap-alarm-mute").onclick = function () {
      if (!soundOn) {
        soundOn = true;
        sirenSilenced = false;
        try { localStorage.setItem("cmap.alarms.sound", "1"); } catch (e) {}
        syncDisplayToggles();
        unlockAudio();
      } else {
        sirenSilenced = !sirenSilenced;
      }
      syncAlarmSiren();
    };
  }

  function syncDisplayToggles() {
    var af = $("cmap-alarm-autofocus");
    if (af) af.classList.toggle("on", autoFocus);
    var sn = $("cmap-alarm-sound");
    if (sn) sn.classList.toggle("on", soundOn);
  }
  syncDisplayToggles();
  if ($("cmap-alarm-autofocus")) {
    $("cmap-alarm-autofocus").onclick = function () {
      autoFocus = !autoFocus;
      try { localStorage.setItem("cmap.alarms.autofocus", autoFocus ? "1" : "0"); } catch (e) {}
      syncDisplayToggles();
    };
  }
  if ($("cmap-alarm-sound")) {
    $("cmap-alarm-sound").onclick = function () {
      soundOn = !soundOn;
      if (soundOn) sirenSilenced = false;
      try { localStorage.setItem("cmap.alarms.sound", soundOn ? "1" : "0"); } catch (e) {}
      syncDisplayToggles();
      syncAlarmSiren();
      if (soundOn && !activeAlarms.length) { unlockAudio(); setTimeout(function () { playAlertSound(true); }, 60); }
    };
  }

  // Detect newly-triggered alarms and auto-switch floor + zoom (no drawer)
  function handleIncomingAlarms(list) {
    var nextSeen = {};
    var fresh = [];
    (list || []).forEach(function (a) {
      var sig = String(a.active_since || a.last_event_at || "1");
      nextSeen[a.id] = sig;
      if (seenReady && seenActive[a.id] !== sig) {
        fresh.push(a);
      }
    });
    seenActive = nextSeen;
    if (!seenReady) {
      seenReady = true;
      return;
    }
    if (!fresh.length) {
      syncAlarmSiren();
      return;
    }

    // A brand-new alarm overrides any prior per-incident mute and starts continuous siren.
    sirenSilenced = false;
    syncAlarmSiren();
    var top = fresh[0]; // active_alarms arrives sorted newest-first
    var where = top.map_name || top.panel_name || "";
    var label = top.name || ("Zone " + top.zone_no);

    if (!autoFocus) return;
    if (editing()) {
      K.note(fmt(T.autoFocusEditPaused || "ALARM: {0} ({1}) — click the red alarm banner to jump", label, where));
      return;
    }
    if (!top.map_id) {
      K.note(fmt(T.autoFocusUnplaced || "ALARM: {0} ({1}) — not placed on any plan yet", label, top.panel_name || ""));
      return;
    }

    // Clear any conflicting Legend filter so the flashing pin is never dimmed
    if (K.getMapFilter && K.getMapFilter() && K.getMapFilter().indexOf("alarm:") !== 0) {
      K.setMapFilter(null);
    }
    K.note(fmt(T.autoFocusJump || "ALARM: {0} ({1})", label, where));

    if (top.linked_door_id && D().focusDoor) {
      D().focusDoor(top.map_id, top.linked_door_id, { openDrawer: false, zoom: 3.5 });
    } else {
      focusZone(top.map_id, top.id, { openDrawer: false, zoom: 3.5 });
    }
  }

  function setMaster(on) {
    master = !!on;
    try { localStorage.setItem("cmap.alarms.on", master ? "1" : "0"); } catch (e) {}
    document.getElementById("cmap-root").classList.toggle("cmap-alarms-off", !master);
    if (!master) closeDrawer();
    draw();
  }

  function isMergedOnPlan(z, plan) {
    return !!(z && plan && z.linked_door_id && z.door_map_id === plan.id);
  }

  function findCatalogZone(zid) {
    for (var i = 0; i < catalog.zones.length; i++) if (catalog.zones[i].id === zid) return catalog.zones[i];
    return byId[zid] || null;
  }

  function zoneForDoor(doorId) {
    for (var i = 0; i < mapZones.length; i++) if (mapZones[i].linked_door_id === doorId) return mapZones[i];
    for (var j = 0; j < catalog.zones.length; j++) if (catalog.zones[j].linked_door_id === doorId) return catalog.zones[j];
    return null;
  }

  function hasDoorAlarm(doorId) { return !!zoneForDoor(doorId); }

  function setPlaceMode(zid) {
    placingZoneId = zid || null;
    if (placingZoneId) setPickMode(false);
    vp.classList.toggle("alarm-place", !!placingZoneId);
    if (placingZoneId) {
      var z = findCatalogZone(placingZoneId);
      K.note(fmt(T.placeHint || "Click on the plan to place alarm zone “{0}”. Esc cancels.", z ? z.name : "#" + placingZoneId));
    }
    renderSideAlarms();
  }

  // Apply bell corner badges & realtime crimson flashing to merged Door pins
  function syncDoorPinFlashing() {
    var linkedDoors = {};
    var alarmingDoors = {};
    var troubleDoors = {};
    mapZones.forEach(function (z) {
      if (z.linked_door_id) {
        linkedDoors[z.linked_door_id] = true;
        if (z.state === "alarm") alarmingDoors[z.linked_door_id] = true;
        else if (z.state === "trouble") troubleDoors[z.linked_door_id] = true;
      }
    });
    activeAlarms.forEach(function (a) {
      if (a.linked_door_id) {
        linkedDoors[a.linked_door_id] = true;
        alarmingDoors[a.linked_door_id] = true;
      }
    });

    var pins = stage.querySelectorAll(".cmap-door-pin");
    for (var i = 0; i < pins.length; i++) {
      var pin = pins[i];
      var did = +pin.dataset.id;
      var hasAl = !!linkedDoors[did];
      var isAl = !!alarmingDoors[did];
      var isTrb = !isAl && !!troubleDoors[did];
      pin.classList.toggle("has-alarm", hasAl);
      pin.classList.toggle("is-alarming", isAl);
      pin.classList.toggle("is-trouble", isTrb);
      var badge = pin.querySelector(".alarm-badge-mini");
      if (hasAl) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "alarm-badge-mini";
          pin.appendChild(badge);
        }
        var wantIcon = isTrb ? "fas fa-wrench" : "fas fa-bell";
        if (!badge.firstElementChild || badge.firstElementChild.className !== wantIcon) {
          badge.innerHTML = '<i class="' + wantIcon + '"></i>';
        }
      } else if (badge) {
        badge.remove();
      }
    }
    if (D().drawLinks) D().drawLinks();
    if (D().renderSideDoors) D().renderSideDoors();
  }

  function updateAlarmHud() {
    var btn = $("cmap-alarm-next");
    if (!btn) return;
    var n = activeAlarms.length;
    btn.hidden = !n;
    if (n) {
      var top = activeAlarms[0];
      var zLbl = (top && (top.name || ("Zone " + top.zone_no))) || "";
      var where = (top && (top.map_name || top.panel_name)) || "";
      var text = n === 1
        ? (zLbl + (where ? " · " + where : ""))
        : (fmt(T.activeCount || "{0} active alarms", n) + (zLbl ? " · " + zLbl : ""));
      btn.innerHTML = '<i class="fas fa-bell fa-shake"></i> ' + esc(text);
    }
    syncAlarmSiren();
  }

  if ($("cmap-alarm-next")) {
    $("cmap-alarm-next").onclick = function () {
      if (!activeAlarms.length) return;
      alarmIdx = (alarmIdx + 1) % activeAlarms.length;
      var a = activeAlarms[alarmIdx];
      if (!a) return;
      if (K.getMapFilter && K.getMapFilter() && K.getMapFilter().indexOf("alarm:") !== 0) {
        K.setMapFilter(null);
      }
      if (a.linked_door_id && a.map_id && D().focusDoor) {
        D().focusDoor(a.map_id, a.linked_door_id);
        return;
      }
      if (a.map_id) {
        focusZone(a.map_id, a.id);
      } else {
        K.note((a.panel_name || "") + " · " + (a.name || ("Zone " + a.zone_no)) + " — " + (a.last_cid_desc || "ALARM"));
      }
    };
  }

  // SVG orange connector lines for standalone alarm <-> camera links
  function clearAlarmCamHighlights() {
    (K.markers() || []).forEach(function (m) {
      if (m._el) m._el.classList.remove("alarm-linked");
    });
  }

  function drawLinks() {
    var S = size();
    linksSvg.setAttribute("viewBox", "0 0 " + S.w + " " + S.h);
    linksSvg.innerHTML = "";
    clearAlarmCamHighlights();
    if (!master || !D().findMarkerForLink) return;
    var plan = K.plan();
    if (!plan) return;
    var ns = "http://www.w3.org/2000/svg";

    mapZones.forEach(function (z) {
      if (isMergedOnPlan(z, plan) || z.map_id !== plan.id || z.x == null || z.y == null) return;
      var cams = z.cameras || [];
      if (!cams.length) return;
      var isSel = z.id === selZoneId;
      if (!isSel && z.state !== "alarm") return;
      cams.forEach(function (c) {
        var m = D().findMarkerForLink(c);
        if (!m) return;
        var x1 = z.x * S.w, y1 = z.y * S.h, x2 = m.x * S.w, y2 = m.y * S.h;
        var line = document.createElementNS(ns, "line");
        line.setAttribute("x1", x1); line.setAttribute("y1", y1);
        line.setAttribute("x2", x2); line.setAttribute("y2", y2);
        line.setAttribute("class", "al-line" + (isSel ? " active" : ""));
        linksSvg.appendChild(line);
        if (isSel) {
          var dot = document.createElementNS(ns, "circle");
          dot.setAttribute("cx", x2); dot.setAttribute("cy", y2); dot.setAttribute("r", "4");
          dot.setAttribute("class", "al-end");
          linksSvg.appendChild(dot);
          if (m._el) m._el.classList.add("alarm-linked");
        }
      });
    });
  }

  function draw() {
    box.innerHTML = "";
    var plan = K.plan();
    var S = size();
    mapZones.forEach(function (z) {
      z._el = null;
      if (!plan || z.map_id !== plan.id || z.x == null || z.y == null) return;
      // True 1-pin merge: hide standalone alarm pin when attached to a door on the same plan.
      if (isMergedOnPlan(z, plan)) return;
      var el = document.createElement("div");
      var stCls = z.state === "alarm" ? " st-alarm"
        : z.state === "trouble" ? " st-trouble"
        : z.state === "bypass" ? " st-bypass" : "";
      var hasCam = z.cameras && z.cameras.length > 0;
      var isTrb = z.state === "trouble";
      el.className = "cmap-alarm-pin" + stCls + (z.id === selZoneId ? " sel" : "");
      el.dataset.zid = z.id;
      el.style.left = (z.x * S.w) + "px";
      el.style.top = (z.y * S.h) + "px";
      el.innerHTML = '<span class="pin-diamond"></span><i class="fas ' + (isTrb ? "fa-wrench" : "fa-bell") + ' pin-ico"></i>' +
        (isTrb ? '<span class="fault-badge">!</span>' : "") +
        (hasCam ? '<span class="cam-badge"><i class="fas fa-video"></i></span>' : "") +
        '<span class="lbl"></span>';
      el.querySelector(".lbl").textContent = (isTrb ? "⚠ " : "") + (z.name || ("Z" + z.zone_no));
      box.appendChild(el);
      z._el = el;
    });
    drawLinks();
    syncDoorPinFlashing();
    updateAlarmHud();
    if (currentDoorId) renderDoorAlarmBar(currentDoorId);
    if (selZoneId && byId[selZoneId]) {
      if (isMergedOnPlan(byId[selZoneId], plan)) {
        closeDrawer();
      } else {
        renderDrawerHeader(byId[selZoneId]);
        renderDrawerStatus(byId[selZoneId]);
      }
    }
    if (K.refreshLayersUI) K.refreshLayersUI();
  }

  function loadMapZones() {
    var plan = K.plan();
    if (!plan) { mapZones = []; byId = {}; draw(); return Promise.resolve(); }
    var id = plan.id;
    return api(BASE + "/" + id + "/alarms").then(function (j) {
      if (!K.plan() || K.plan().id !== id) return;
      mapZones = j.zones || [];
      activeAlarms = j.active_alarms || [];
      if (!seenReady) {
        activeAlarms.forEach(function (a) { seenActive[a.id] = String(a.active_since || a.last_event_at || "1"); });
        seenReady = true;
      }
      byId = {};
      mapZones.forEach(function (z) {
        z.cameras = z.cameras || [];
        byId[z.id] = z;
      });
      draw();
      if (pendingFocusZoneId && byId[pendingFocusZoneId]) {
        var tid = pendingFocusZoneId;
        var fopts = pendingFocusOpts;
        pendingFocusZoneId = null;
        pendingFocusOpts = null;
        focusLocalZone(tid, fopts);
      } else if (selZoneId && byId[selZoneId]) {
        renderAlarmCamerasPane(byId[selZoneId]);
      }
    }).catch(function () {});
  }

  function loadCatalog() {
    return api(BASE + "/alarms/catalog").then(function (j) {
      catalog.panels = j.panels || [];
      catalog.zones = j.zones || [];
      var cntEl = $("cmap-side-acnt");
      if (cntEl) cntEl.textContent = catalog.zones.length ? "(" + catalog.zones.length + ")" : "";
      var psel = $("cmap-salarm-panel");
      if (psel) {
        var keep = psel.value;
        var counts = {};
        catalog.zones.forEach(function (z) { counts[z.panel_mac] = (counts[z.panel_mac] || 0) + 1; });
        psel.innerHTML = '<option value="">' + esc(T.allPanels || "All panels") + " (" + catalog.zones.length + ")</option>" +
          catalog.panels.map(function (p) {
            return '<option value="' + esc(p.panel_mac) + '">' + esc(p.name) + " (" + (counts[p.panel_mac] || 0) + ")</option>";
          }).join("");
        psel.value = keep;
      }
      renderSideAlarms();
      if (currentDoorId) renderDoorAlarmBar(currentDoorId);
    }).catch(function () {});
  }

  function focusLocalZone(zid, opts) {
    var z = byId[zid]; if (!z) return;
    var open = !opts || opts.openDrawer !== false;
    var plan = K.plan();
    if (isMergedOnPlan(z, plan) && D().focusDoor) {
      D().focusDoor(z.door_map_id, z.linked_door_id, opts);
      return;
    }
    if (!master) setMaster(true);
    if (z.x != null && z.y != null && K.centerOn) K.centerOn(z.x, z.y, (opts && opts.zoom) || 3.5);
    if (open) openDrawer(z);
    if (z._el) {
      z._el.classList.add("pulse");
      setTimeout(function () { if (z._el) z._el.classList.remove("pulse"); }, 2800);
    }
  }

  function focusZone(mapId, zid, opts) {
    var plan = K.plan();
    if (!plan || plan.id !== mapId) {
      pendingFocusZoneId = zid;
      pendingFocusOpts = opts || null;
      if (K.loadMap) K.loadMap(mapId);
    } else {
      focusLocalZone(zid, opts);
    }
  }

  function stateBadgeHtml(st) {
    var cls = st === "alarm" ? "alarm" : st === "trouble" ? "trouble" : st === "bypass" ? "bypass" : "norm";
    var lbl = st === "alarm" ? (T.stAlarm || "Alarming")
      : st === "trouble" ? (T.stTrouble || "Faulty (broken)")
      : st === "bypass" ? (T.stBypass || "Bypassed")
      : (T.stNormal || "Normal");
    return '<span class="cdd-alarm-badge ' + cls + '">' + esc(lbl) + "</span>";
  }

  // Fault diagnostics + maintenance guidance (shared by Alarm & Door Drawers)
  function faultDetails(z) {
    var cid = String((z && z.last_cid) || "").toUpperCase();
    if (cid === "CHECK") {
      return {
        code: "CHECK",
        msg: T.faultCheck || "Wiring break or sensor supervision fault",
        hint: T.faultCheckHint || "Check sensor cable, power supply, EOL resistor, or expander module."
      };
    }
    if (cid === "FAULT") {
      return {
        code: "FAULT",
        msg: T.faultOpen || "Open circuit — door contact or IR beam fault",
        hint: T.faultOpenHint || "Check door magnet alignment, whether door is stuck open, or IR beam obstruction."
      };
    }
    if (cid === "382" || cid === "381") {
      return {
        code: "CID " + cid,
        msg: T.faultSup || "Sensor supervision loss (no panel response)",
        hint: T.faultSupHint || "Sensor stopped responding to the panel. Check wiring, address module, or replace sensor."
      };
    }
    if (cid === "383") {
      return {
        code: "CID 383",
        msg: T.faultTamper || "Sensor tamper switch triggered",
        hint: T.faultTamperHint || "Sensor housing cover is open or the tamper switch is damaged."
      };
    }
    if (cid === "384") {
      return {
        code: "CID 384",
        msg: T.faultBat || "Wireless sensor battery low",
        hint: T.faultBatHint || "Replace the battery inside this wireless sensor."
      };
    }
    return {
      code: cid ? (/^\d+$/.test(cid) ? "CID " + cid : cid) : "FAULT",
      msg: (z && z.last_cid_desc) || T.faultGeneric || "Sensor trouble reported by panel",
      hint: T.faultGenericHint || "Inspect the sensor, wiring, and zone status on IP Alarm II."
    };
  }

  function renderFaultHtml(z) {
    if (!z) return "";
    var html = "";
    if (z.state === "trouble") {
      var fd = faultDetails(z);
      var meta = [];
      if (z.active_since) meta.push(fmt(T.faultSince || "Fault since: {0}", z.active_since));
      if (z.last_event_at && z.last_event_at !== z.active_since) {
        meta.push(fmt(T.faultLastSeen || "Last reported: {0}", z.last_event_at));
      }
      var rawSignal = (z.panel_name || z.panel_mac || "Panel") + " · Zone " + z.zone_no +
        " · " + fd.code + (z.last_cid_desc ? " — " + z.last_cid_desc : "");
      html += '<div class="cad-fault-box">' +
        '<div class="cad-fault-hd"><span><i class="fas fa-wrench"></i> ' +
        esc(T.faultTitle || "Sensor faulty — needs maintenance") + '</span>' +
        '<span class="cad-fault-code">' + esc(fd.code) + "</span></div>" +
        '<div class="cad-fault-msg">' + esc(fd.msg) + "</div>" +
        '<div class="cad-fault-hint">' + esc(fd.hint) + "</div>" +
        '<div class="cad-fault-raw">' + esc(rawSignal) + "</div>" +
        (meta.length ? '<div class="cad-fault-meta">' + meta.map(function (m) { return "<span>" + esc(m) + "</span>"; }).join("") + "</div>" : "") +
        "</div>";
    } else if (z.state === "bypass") {
      var bypRaw = (z.panel_name || z.panel_mac || "Panel") + " · Zone " + z.zone_no +
        " · CID " + (z.last_cid || "570") + (z.last_cid_desc ? " — " + z.last_cid_desc : "");
      html += '<div class="cad-fault-box is-bypass">' +
        '<div class="cad-fault-hd"><span><i class="fas fa-ban"></i> ' +
        esc(T.bypassTitle || "Zone bypassed (temporarily disabled)") + '</span>' +
        '<span class="cad-fault-code">CID ' + esc(z.last_cid || "570") + "</span></div>" +
        '<div class="cad-fault-msg">' + esc(T.bypassMsg || "This alarm zone is bypassed on IP Alarm II and will not trigger alarms.") + "</div>" +
        '<div class="cad-fault-hint">' + esc(T.bypassHint || "Usually bypassed when a door stays open or the sensor is faulty and awaiting repair.") + "</div>" +
        '<div class="cad-fault-raw">' + esc(bypRaw) + "</div>" +
        (z.last_event_at ? '<div class="cad-fault-meta"><span>' + esc(fmt(T.faultLastSeen || "Last reported: {0}", z.last_event_at)) + "</span></div>" : "") +
        "</div>";
    }
    if (z.panel_low_battery) {
      var pLabel = (z.panel_name || z.panel_mac) + (z.panel_ip ? " (" + z.panel_ip + ")" : "");
      html += '<div class="cad-panel-warn"><i class="fas fa-battery-quarter"></i><span>' +
        esc(fmt(T.panelLowBat || "Panel backup battery low (SYSTEM LOBAT) on {0}", pLabel)) + "</span></div>";
    }
    return html;
  }

  // Hover tooltip on standalone alarm pins (shows fault error at a glance)
  var tip = $("cmap-tip");
  if (tip) {
    box.addEventListener("pointerover", function (e) {
      var el = e.target.closest && e.target.closest(".cmap-alarm-pin");
      if (!el || drag) return;
      var z = byId[+el.dataset.zid];
      if (!z) return;
      var line = (z.name || ("Zone " + z.zone_no)) + "  ·  " + (z.panel_name || "");
      if (z.state === "trouble") {
        var fd = faultDetails(z);
        line += "  ·  ⚠ " + (T.stTrouble || "Faulty (broken)") + " (" + fd.code + ": " + fd.msg + ")";
      } else if (z.state === "alarm") {
        line += "  ·  🔔 " + (T.stAlarm || "Alarming") + (z.last_cid_desc ? " — " + z.last_cid_desc : "");
      } else if (z.state === "bypass") {
        line += "  ·  " + (T.stBypass || "Bypassed");
      }
      tip.textContent = line;
      tip.style.display = "block";
    });
    box.addEventListener("pointermove", function (e) {
      if (tip.style.display === "block") {
        tip.style.left = (e.clientX + 14) + "px";
        tip.style.top = (e.clientY + 14) + "px";
      }
    });
    box.addEventListener("pointerout", function (e) {
      if (e.target.closest && e.target.closest(".cmap-alarm-pin")) tip.style.display = "none";
    });
  }

  // Pick-camera-on-map mode for standalone Alarm Drawer
  var pickBar = $("cmap-pick-bar"), pickMsg = $("cmap-pick-msg");
  function setPickMode(on) {
    if (on && (!selZoneId || !byId[selZoneId] || !canEdit())) on = false;
    pickMode = on;
    vp.classList.toggle("alarm-pick", on);
    if (pickBar) pickBar.classList.toggle("open", on);
    if (on && pickMsg && byId[selZoneId]) {
      pickMsg.textContent = fmt(TD.pickBanner || "Click cameras on the map to link to “{0}”", byId[selZoneId].name || "—");
      setPlaceMode(null);
    }
    var btn = $("cad-pick-btn");
    if (btn) {
      btn.classList.toggle("active", on);
      btn.innerHTML = '<i class="fas fa-crosshairs"></i> ' + esc(on ? (TD.pickOnMapActive || "Picking on map…") : (TD.pickOnMap || "Pick camera on map"));
    }
  }
  if ($("cmap-pick-done")) {
    $("cmap-pick-done").addEventListener("click", function () { if (pickMode) setPickMode(false); });
  }

  function toggleAlarmCameraFromPin(m) {
    var z = byId[selZoneId]; if (!z || !D().parseChannels) return;
    var chs = D().parseChannels(m.channels);
    if (!chs.length) { K.note(TD.pickNoChannel || "This camera pin has no active NVR channel."); return; }
    var existing = null;
    for (var i = 0; i < (z.cameras || []).length; i++) {
      var c = z.cameras[i];
      for (var j = 0; j < chs.length; j++) {
        if (c.nvr_ip === chs[j].nvr_ip && +c.channel_id === chs[j].channel_id) { existing = c; break; }
      }
      if (existing) break;
    }
    if (existing) {
      api(BASE + "/alarm_cameras/" + existing.id + "/delete", {}).then(function () {
        K.note(fmt(TD.pickRemoved || "Unlinked “{0}” from “{1}”.", m.name || existing.nvr_ip, z.name));
        refreshAlarmCameras(z.id);
      }).catch(function (err) { K.note(err.message); });
      return;
    }
    var ch = chs[0];
    api(BASE + "/alarms/" + z.id + "/cameras", {
      nvr_ip: ch.nvr_ip, channel_id: ch.channel_id,
      camera_name: m.name || "", camera_ip: m.ip || ""
    }).then(function () {
      K.note(fmt(TD.pickAdded || "Linked “{0}” to “{1}”.", m.name || ch.nvr_ip, z.name));
      refreshAlarmCameras(z.id);
    }).catch(function (err) { K.note(err.message); });
  }

  // Full 3-Tab Standalone Alarm Inspector Drawer
  var drawer = $("cmap-alarm-drawer");

  function closeDrawer() {
    setPickMode(false);
    selZoneId = null;
    if (drawer) drawer.classList.remove("open");
    var pins = box.querySelectorAll(".cmap-alarm-pin.sel");
    for (var i = 0; i < pins.length; i++) pins[i].classList.remove("sel");
    drawLinks();
  }

  function switchTab(tab) {
    activeTab = tab;
    if (!drawer) return;
    drawer.querySelectorAll(".cdd-tab").forEach(function (b) {
      b.classList.toggle("on", b.dataset.cadTab === tab);
    });
    ["cams", "events", "evi"].forEach(function (p) {
      var el = $("cad-pane-" + p);
      if (el) el.classList.toggle("on", p === tab);
    });
  }
  if (drawer) {
    drawer.querySelectorAll(".cdd-tab").forEach(function (b) {
      b.onclick = function () { switchTab(b.dataset.cadTab); };
    });
    drawer.addEventListener("wheel", function (e) { e.stopPropagation(); }, { passive: true });
    if ($("cad-x")) $("cad-x").onclick = closeDrawer;
    if ($("cad-evi-refresh")) $("cad-evi-refresh").onclick = function () { if (selZoneId) loadAlarmEvidence(selZoneId); };
    if ($("cad-unplace")) $("cad-unplace").onclick = function () {
      if (!selZoneId) return;
      api(BASE + "/alarms/" + selZoneId + "/unplace", {}).then(function () {
        closeDrawer(); loadMapZones(); loadCatalog();
      }).catch(function (err) { K.note(err.message); });
    };
  }

  function renderDrawerHeader(z) {
    var hd = $("cad-head");
    if (hd) {
      hd.classList.toggle("is-alarm", z.state === "alarm");
      hd.classList.toggle("is-trouble", z.state === "trouble");
    }
    var ic = $("cad-icon");
    if (ic) {
      ic.className = "cad-icon" + (z.state === "alarm" ? " st-alarm" : z.state === "trouble" ? " st-trouble" : z.state === "bypass" ? " st-bypass" : "");
      ic.innerHTML = '<i class="fas ' + (z.state === "trouble" ? "fa-wrench" : "fa-bell") + '"></i>';
    }
    if ($("cad-name")) $("cad-name").innerHTML = esc(z.name || ("Zone " + z.zone_no)) + " " + stateBadgeHtml(z.state);
    if ($("cad-sub")) {
      $("cad-sub").textContent = (z.panel_name || z.panel_mac) + (z.panel_ip ? " (" + z.panel_ip + ")" : "") +
        " · Zone " + z.zone_no + (z.last_cid_desc && z.state !== "trouble" ? " · " + z.last_cid_desc : "");
    }
    var fh = $("cad-foot-hint");
    if (fh) fh.textContent = editing() ? (T.dragHintEdit || "Drag pin to move · Esc closes") : (T.dragHint || "Switch to Edit mode to move this pin");
    var cntCams = $("cad-cnt-cams"); if (cntCams) cntCams.textContent = String((z.cameras || []).length);
    var cntEvi = $("cad-cnt-evi");
    if (cntEvi) cntEvi.textContent = String((z.evidence_done || 0) + (z.evidence_pending || 0));
  }

  function renderDrawerStatus(z) {
    var fWrap = $("cad-fault-wrap");
    if (fWrap) {
      var fHtml = renderFaultHtml(z);
      fWrap.innerHTML = fHtml;
      fWrap.classList.toggle("is-bypass-only", z.state === "bypass" && !z.panel_low_battery);
      fWrap.hidden = !fHtml;
    }

    var capEl = $("cad-cap-strip");
    var nCams = (z.cameras || []).length;
    if (capEl) {
      if (nCams > 0) {
        capEl.innerHTML = '<div class="cdd-alarm-cap ready"><span><i class="fas fa-circle-check"></i> ' +
          esc(fmt(T.capReady || "Auto-capture on alarm: {0} camera(s) ready", nCams)) + "</span></div>";
      } else {
        capEl.innerHTML = '<div class="cdd-alarm-cap need"><span><i class="fas fa-camera"></i> ' +
          esc(T.capNeedCam || "Link a camera to auto-capture photos when this alarm triggers.") + "</span>" +
          (canEdit() ? '<button type="button" class="cmap-btn" id="cad-need-pick"><i class="fas fa-crosshairs"></i> ' + esc(TD.pickOnMap || "Pick") + "</button>" : "") +
          "</div>";
        if ($("cad-need-pick")) $("cad-need-pick").onclick = function () { switchTab("cams"); setPickMode(true); };
      }
    }

    var acts = $("cad-acts");
    if (acts) {
      var html = "";
      if (z.state === "alarm") {
        html += '<button type="button" class="cmap-btn" id="cad-ack"><i class="fas fa-check"></i> ' + esc(T.ack || "Acknowledge") + "</button>";
      }
      if (isAdmin()) {
        var nextSim = z.state !== "alarm";
        html += '<button type="button" class="cmap-btn sec" id="cad-sim" data-act="' + (nextSim ? "1" : "0") + '">' +
          '<i class="fas fa-bolt"></i> ' + esc(nextSim ? (T.testAlarm || "Test alarm") : (T.clearTest || "Clear test")) + "</button>";
      }
      acts.innerHTML = html;
      if ($("cad-ack")) $("cad-ack").onclick = function () { ackZone(z.id); };
      if ($("cad-sim")) $("cad-sim").onclick = function () { simulateZone(z.id, this.dataset.act === "1"); };
    }

    // Nearest-doors 1-click merge bar (only when editors & current plan has doors)
    var mergeEl = $("cad-merge");
    if (mergeEl) {
      var doors = canEdit() && D().getDoors ? D().getDoors() : [];
      if (!doors.length || z.x == null || z.y == null) {
        mergeEl.hidden = true;
        mergeEl.innerHTML = "";
      } else {
        var S = size();
        var ranked = doors.map(function (dr) {
          return { d: dr, dist: Math.hypot((dr.x - z.x) * S.w, (dr.y - z.y) * S.h) };
        }).sort(function (a, b) { return a.dist - b.dist; }).slice(0, 3);
        mergeEl.hidden = false;
        mergeEl.innerHTML = '<div class="cad-merge-ttl"><i class="fas fa-code-merge"></i> ' +
          esc(T.attachToDoor || "Attach to an access door on this plan (merges pins):") + "</div>" +
          '<div class="cad-merge-chips">' + ranked.map(function (it) {
            return '<button type="button" class="cad-merge-chip" data-did="' + it.d.id + '">' +
              '<i class="fas fa-door-closed"></i> ' + esc(it.d.name) + "</button>";
          }).join("") + "</div>";
        mergeEl.querySelectorAll(".cad-merge-chip").forEach(function (b) {
          b.onclick = function () {
            var did = +b.dataset.did;
            var targetDoor = doors.find(function (dr) { return dr.id === did; });
            b.disabled = true;
            api(BASE + "/alarms/" + z.id + "/link_door", { door_id: did })
              .then(function () {
                K.note(fmt(T.attachedDone || "Merged “{0}” into door “{1}”.", z.name, targetDoor ? targetDoor.name : "#" + did));
                closeDrawer();
                return Promise.all([loadMapZones(), loadCatalog(), D().refresh ? D().refresh() : Promise.resolve()]);
              })
              .then(function () {
                var pl = K.plan();
                if (pl && D().focusDoor) D().focusDoor(pl.id, did);
              })
              .catch(function (err) { b.disabled = false; K.note(err.message); });
          };
        });
      }
    }
  }

  function openDrawer(z, openTab) {
    if (!drawer || !z) return;
    if (K.closeCamCard) K.closeCamCard();
    if (D().closeDrawer) D().closeDrawer();
    if (selZoneId !== z.id) setPickMode(false);
    selZoneId = z.id;
    switchTab(openTab || activeTab);
    renderDrawerHeader(z);
    renderDrawerStatus(z);
    renderAlarmCamerasPane(z);
    drawer.classList.add("open");
    draw();
    refreshAlarmCameras(z.id);
    loadAlarmEvents(z.id);
    loadAlarmEvidence(z.id);
  }

  function refreshAlarmCameras(zid) {
    api(BASE + "/alarms/" + zid + "/cameras").then(function (j) {
      var z = byId[zid]; if (!z) return;
      z.cameras = j.cameras || [];
      draw();
      if (selZoneId === zid) {
        renderDrawerHeader(z);
        renderDrawerStatus(z);
        renderAlarmCamerasPane(z);
      }
    }).catch(function () {});
  }

  function renderAlarmCamerasPane(z) {
    var wrap = $("cad-cams"); if (!wrap) return;
    var cams = z.cameras || [];
    var thumbUrl = D().thumbUrl || function (n, c) { return "/cameras/thumb/" + encodeURIComponent(n) + "/" + encodeURIComponent(c); };
    var html = '<div class="cdd-sec-ttl"><span>' + esc(TD.cameras || "Linked cameras") + " (" + cams.length + ")</span></div>";
    if (cams.length) {
      html += cams.map(function (c) {
        var m = D().findMarkerForLink ? D().findMarkerForLink(c) : null;
        var nm = c.camera_name || (c.nvr_ip + " CH" + c.channel_id);
        var src = thumbUrl(c.nvr_ip, c.channel_id);
        var roiBadge = c.door_region
          ? '<span class="cdd-roi-badge set"><i class="fas fa-vector-square"></i> ' + esc(TD.roiSet || "AI door zone") + "</span>"
          : '<span class="cdd-roi-badge unset"><i class="fas fa-clock"></i> ' + esc(TD.roiUnset || "Time-based only") + "</span>";
        return '<div class="cdd-cam-item">' +
          '<div class="cdd-cam-thumb" data-preview-src="' + esc(src) + '" data-preview-title="' + esc(nm) + '" data-preview-sub="' + esc(c.nvr_ip + " · CH" + c.channel_id) + '">' +
          '<img loading="lazy" src="' + esc(src) + '" onerror="this.style.display=\'none\'">' +
          '<i class="fas fa-video"></i></div>' +
          '<div class="cdd-cam-info"><div class="cdd-cam-nm" title="' + esc(nm) + '">' + esc(nm) + "</div>" +
          '<div class="cdd-cam-sub">' + esc(c.nvr_ip) + " · CH" + esc(c.channel_id) + (c.camera_ip ? " · " + esc(c.camera_ip) : "") + "</div>" +
          roiBadge + "</div>" +
          '<div class="cdd-cam-acts">' +
          (canEdit() ? '<button type="button" class="cdd-ibtn cad-roi-cam" data-lid="' + c.id + '" title="' + esc(TD.roiBtn || "Draw door zone") + '" style="color:' + (c.door_region ? "#16a34a" : "var(--blue)") + '"><i class="fas fa-vector-square"></i></button>' : "") +
          (m ? '<button type="button" class="cdd-ibtn cad-loc-cam" data-mid="' + m.id + '" title="' + esc(TD.locateCam || "Locate on map") + '"><i class="fas fa-crosshairs"></i></button>' : "") +
          (canEdit() ? '<button type="button" class="cdd-ibtn cad-rm-cam" data-lid="' + c.id + '" title="' + esc(TD.unlinkBtn || "Unlink") + '" style="color:var(--danger)"><i class="fas fa-xmark"></i></button>' : "") +
          "</div></div>";
      }).join("");
    } else {
      html += '<div class="cmap-find-empty" style="padding:6px 2px">' + esc(TD.noCameras || "No camera linked yet.") + "</div>";
    }

    if (canEdit()) {
      html += '<button type="button" class="cmap-btn cdd-pick-btn' + (pickMode ? " active" : "") + '" id="cad-pick-btn">' +
        '<i class="fas fa-crosshairs"></i> ' + esc(pickMode ? (TD.pickOnMapActive || "Picking on map…") : (TD.pickOnMap || "Pick camera on map")) + "</button>";

      var sugs = (D().suggestCameras && z.x != null && z.y != null) ? D().suggestCameras(z, cams) : [];
      if (sugs.length) {
        html += '<div class="cdd-sec-ttl"><span>' + esc(TD.suggested || "Suggested nearby cameras") + "</span></div>";
        html += sugs.map(function (s, idx) {
          var m = s.marker, ch = s.channel;
          var nm = m.name || (ch.nvr_ip + " CH" + ch.channel_id);
          var src = thumbUrl(ch.nvr_ip, ch.channel_id);
          var badge = s.inCone
            ? '<span class="cdd-sug-badge">' + esc(TD.coversDoor || "Covers zone") + "</span>"
            : '<span class="cdd-sug-badge near">' + esc(TD.nearby || "Nearby") + "</span>";
          return '<div class="cdd-cam-item">' +
            '<div class="cdd-cam-thumb" data-preview-src="' + esc(src) + '" data-preview-title="' + esc(nm) + '" data-preview-sub="' + esc(ch.nvr_ip + " · CH" + ch.channel_id) + '">' +
            '<img loading="lazy" src="' + esc(src) + '" onerror="this.style.display=\'none\'">' +
            '<i class="fas fa-video"></i></div>' +
            '<div class="cdd-cam-info"><div class="cdd-cam-nm" title="' + esc(nm) + '">' + esc(nm) + "</div>" +
            '<div class="cdd-cam-sub">' + badge + esc(ch.nvr_ip) + " CH" + ch.channel_id + "</div></div>" +
            '<button type="button" class="cmap-btn sec cad-add-sug" data-sidx="' + idx + '" style="height:26px;padding:0 9px;font-size:11px"><i class="fas fa-plus"></i> ' + esc(TD.linkBtn || "Link") + "</button></div>";
        }).join("");
      }

      html += '<div class="cdd-sec-ttl"><span>' + esc(TD.manualSearch || "Or search all NVRs") + "</span></div>" +
        '<div class="cdd-search-box"><input type="text" id="cad-camq" autocomplete="off" placeholder="' +
        esc(TD.searchCamera || "Search any camera by name, IP or NVR…") + '"><div class="cdd-cam-opts" id="cad-cam-opts"></div></div>';
    }

    wrap.innerHTML = html;

    wrap.querySelectorAll(".cdd-cam-thumb").forEach(function (th) {
      th.onclick = function () {
        if (D().openLightbox) {
          D().openLightbox([{ src: th.dataset.previewSrc, title: th.dataset.previewTitle, sub: th.dataset.previewSub }], 0);
        }
      };
    });
    wrap.querySelectorAll(".cad-loc-cam").forEach(function (b) {
      b.onclick = function () {
        var mid = +b.dataset.mid;
        var m = (K.markers() || []).find(function (x) { return x.id === mid; });
        if (m && K.centerOn) { K.centerOn(m.x, m.y, 3.5); K.pulse(mid); }
      };
    });
    if (canEdit()) {
      if ($("cad-pick-btn")) $("cad-pick-btn").onclick = function () { setPickMode(!pickMode); };
      wrap.querySelectorAll(".cad-roi-cam").forEach(function (b) {
        b.onclick = function () {
          var cam = (z.cameras || []).find(function (x) { return x.id === +b.dataset.lid; });
          if (cam && D().openRegionModalFor) {
            D().openRegionModalFor(BASE + "/alarm_cameras/" + cam.id + "/region", cam, function () {
              refreshAlarmCameras(z.id);
            });
          }
        };
      });
      wrap.querySelectorAll(".cad-rm-cam").forEach(function (b) {
        b.onclick = function () {
          api(BASE + "/alarm_cameras/" + b.dataset.lid + "/delete", {})
            .then(function () { refreshAlarmCameras(z.id); })
            .catch(function (err) { K.note(err.message); });
        };
      });
      var sugsList = (D().suggestCameras && z.x != null && z.y != null) ? D().suggestCameras(z, cams) : [];
      wrap.querySelectorAll(".cad-add-sug").forEach(function (b) {
        b.onclick = function () {
          var s = sugsList[+b.dataset.sidx]; if (!s) return;
          b.disabled = true;
          api(BASE + "/alarms/" + z.id + "/cameras", {
            nvr_ip: s.channel.nvr_ip, channel_id: s.channel.channel_id,
            camera_name: s.marker.name || "", camera_ip: s.marker.ip || ""
          }).then(function () { refreshAlarmCameras(z.id); })
            .catch(function (err) { b.disabled = false; K.note(err.message); });
        };
      });
      wireAlarmCamSearch(z.id);
    }
  }

  function wireAlarmCamSearch(zid) {
    var q = $("cad-camq"), opts = $("cad-cam-opts"); if (!q || !opts) return;
    var tmr = null;
    q.oninput = function () {
      clearTimeout(tmr);
      var term = q.value.trim();
      if (term.length < 2) { opts.classList.remove("open"); opts.innerHTML = ""; return; }
      tmr = setTimeout(function () {
        var plan = K.plan();
        var qs = "q=" + encodeURIComponent(term) + (plan ? "&map_id=" + plan.id : "");
        api(BASE + "/camera_channels?" + qs).then(function (j) {
          var rows = j.cameras || [];
          opts.innerHTML = rows.length ? rows.map(function (c) {
            var badges = (c.on_this_map ? '<span class="cdd-pill map">' + esc(TD.onThisPlan || "This plan") + "</span> " : "") +
              '<span class="cdd-pill ' + (c.online ? "on" : "off") + '">' + (c.online ? "ON" : "OFF") + "</span>";
            return '<div class="opt" data-ip="' + esc(c.nvr_ip) + '" data-ch="' + c.channel_id +
              '" data-nm="' + esc(c.camera_name) + '" data-cip="' + esc(c.camera_ip || "") + '">' +
              '<div><div class="nm">' + esc(c.camera_name || "—") + '</div><div class="sub">' +
              esc(c.nvr_ip) + " CH" + c.channel_id + (c.camera_ip ? " · " + esc(c.camera_ip) : "") + "</div></div>" +
              '<div style="flex-shrink:0">' + badges + "</div></div>";
          }).join("") : '<div class="opt">' + esc(TD.noCameras || "No matching cameras") + "</div>";
          opts.classList.add("open");
          opts.querySelectorAll(".opt[data-ip]").forEach(function (o) {
            o.onclick = function () {
              api(BASE + "/alarms/" + zid + "/cameras", {
                nvr_ip: o.dataset.ip, channel_id: o.dataset.ch,
                camera_name: o.dataset.nm, camera_ip: o.dataset.cip
              }).then(function () { opts.classList.remove("open"); q.value = ""; refreshAlarmCameras(zid); })
                .catch(function (err) { K.note(err.message); });
            };
          });
        }).catch(function () {});
      }, 250);
    };
  }

  function loadAlarmEvents(zid) {
    var boxEv = $("cad-events"); if (!boxEv) return;
    boxEv.innerHTML = '<div class="cmap-find-empty">' + esc(TD.loading || "Loading…") + "</div>";
    api(BASE + "/alarms/" + zid + "/events").then(function (j) {
      if (selZoneId !== zid) return;
      var evs = j.events || [];
      boxEv.innerHTML = evs.length ? evs.map(function (ev) {
        var q = ev.qualifier === 1
          ? (ev.category === "alarm" ? "ALARM" : ev.category === "trouble" ? "FAULT" : "EVENT")
          : "RESTORE";
        var col = ev.qualifier === 1
          ? (ev.category === "alarm" ? "#dc2626" : ev.category === "trouble" ? "#d97706" : "var(--text-muted)")
          : "var(--text-muted)";
        return '<div class="cac-ev"><div><b style="color:' + col + '">' + esc(q) + "</b> " +
          esc(ev.description || ("CID " + ev.cid_code)) +
          (ev.simulated ? ' <small>(test)</small>' : "") +
          (ev.ack_by ? ' <small>✓ ' + esc(ev.ack_by) + "</small>" : "") +
          '</div><span class="t">' + esc(ev.occurred_at) + "</span></div>";
      }).join("") : '<div class="cmap-find-empty">' + esc(T.noEvents || "No alarm events recorded yet.") + "</div>";
    }).catch(function () {
      if (selZoneId === zid) boxEv.innerHTML = '<div class="cmap-find-empty">' + esc(T.noEvents || "No alarm events recorded yet.") + "</div>";
    });
  }

  function loadAlarmEvidence(zid) {
    var wrap = $("cad-evi"); if (!wrap) return;
    wrap.innerHTML = '<div class="cmap-find-empty">' + esc(TD.loading || "Loading…") + "</div>";
    api(BASE + "/alarms/" + zid + "/evidence?limit=30").then(function (j) {
      if (selZoneId !== zid) return;
      var rows = j.evidence || [];
      var z = byId[zid];
      if (z) {
        z.evidence_done = rows.filter(function (e) { return e.has_image; }).length;
        z.evidence_pending = rows.filter(function (e) { return !e.has_image && e.capture_state !== "failed"; }).length;
        renderDrawerHeader(z);
      }
      if (!rows.length) {
        wrap.innerHTML = '<div class="cmap-find-empty">' + esc(TD.noEvidence || "No evidence yet.") + "</div>";
        return;
      }
      var imgs = [];
      wrap.innerHTML = '<div class="cdd-evi-grid">' + rows.map(function (e) {
        if (e.has_image) {
          var src = BASE + "/evidence/" + e.id + "/image";
          var idx = imgs.length;
          imgs.push({
            src: src,
            title: (z ? z.name + " · " : "") + (e.person || "ALARM"),
            sub: e.event_time + " · " + e.nvr_ip + " CH" + e.channel_id
          });
          var ppl = e.people_seen != null ? '<span class="ppl"><i class="fas fa-user"></i> ' + esc(e.people_seen) + "</span>" : "";
          return '<div class="cdd-evi-card" data-eidx="' + idx + '">' +
            '<div class="img-wrap"><img loading="lazy" src="' + src + '">' + ppl + "</div>" +
            '<div class="cap"><div class="who">' + esc(e.person || "ALARM") +
            '</div><div class="tm">' + esc(e.event_time) + "</div></div></div>";
        }
        var fail = e.capture_state === "failed";
        return '<div class="cdd-evi-state' + (fail ? " fail" : "") + '"><span>' +
          esc(e.event_time) + " · <b>" + esc(e.person || "ALARM") + "</b></span><span>" +
          esc(fail ? (TD.capFailed || "capture failed") : (TD.capturing || "waiting for NVR (~10 min)…")) + "</span></div>";
      }).join("") + "</div>";
      wrap.querySelectorAll(".cdd-evi-card").forEach(function (cardEl) {
        cardEl.onclick = function () {
          if (D().openLightbox) D().openLightbox(imgs, +cardEl.dataset.eidx);
        };
      });
    }).catch(function () {
      if (selZoneId === zid) wrap.innerHTML = '<div class="cmap-find-empty">' + esc(TD.noEvidence || "No evidence yet.") + "</div>";
    });
  }

  function ackZone(zid) {
    return api(BASE + "/alarms/" + zid + "/ack", {}).then(function (j) {
      activeAlarms = j.active_alarms || [];
      return Promise.all([loadMapZones(), loadCatalog()]);
    }).catch(function (err) { K.note(err.message); });
  }

  function simulateZone(zid, active) {
    return api(BASE + "/alarms/" + zid + "/simulate", { active: active }).then(function (j) {
      activeAlarms = j.active_alarms || [];
      return Promise.all([loadMapZones(), loadCatalog()]);
    }).catch(function (err) { K.note(err.message); });
  }

  // Door Inspector Drawer: Integrated IP Alarm bar (replaces swipe-guard!)
  function renderDoorAlarmBar(doorId) {
    currentDoorId = doorId || null;
    var el = $("cdd-alarm");
    if (!el) return;
    if (!doorId) { el.innerHTML = ""; el.classList.remove("is-alarm", "is-trouble", "has-link"); return; }

    var z = zoneForDoor(doorId);
    var door = D().getDoor ? D().getDoor(doorId) : null;
    var nCams = door && door.cameras ? door.cameras.length : 0;
    var liveA = activeAlarms.find(function (a) { return a.linked_door_id === doorId; });
    var st = liveA ? "alarm" : (z ? z.state : null);
    el.classList.toggle("has-link", !!z);
    el.classList.toggle("is-alarm", st === "alarm");
    el.classList.toggle("is-trouble", st === "trouble");

    var html = '<div class="cdd-alarm-top">' +
      '<div class="cdd-alarm-lbl"><i class="fas ' + (st === "trouble" ? "fa-wrench" : "fa-bell") + '"></i> ' + esc(T.ipAlarm || "IP Alarm zone") + "</div>" +
      (z ? stateBadgeHtml(st) : '<span style="font-size:11px;color:var(--text-muted)">' + esc(T.notLinked || "Not linked") + "</span>") +
      "</div>";

    if (z) {
      html += '<div class="cdd-alarm-sub">' + esc(z.panel_name || z.panel_mac) + " · <b>" + esc(z.name) + "</b> (Zone " + z.zone_no + ")" +
        (z.last_cid_desc && st !== "trouble" ? " · " + esc(z.last_cid_desc) : "") + "</div>";
      html += renderFaultHtml(z);
      if (nCams > 0) {
        html += '<div class="cdd-alarm-cap ready"><span><i class="fas fa-circle-check"></i> ' +
          esc(fmt(T.capReady || "Auto-capture on alarm: {0} camera(s) ready", nCams)) + "</span></div>";
      } else {
        html += '<div class="cdd-alarm-cap need"><span><i class="fas fa-camera"></i> ' +
          esc(T.capNeedCam || "Link a camera to auto-capture photos when this alarm triggers.") + "</span>" +
          (canEdit() ? '<button type="button" class="cmap-btn" id="cdd-al-pick"><i class="fas fa-crosshairs"></i> ' + esc(TD.pickOnMap || "Pick") + "</button>" : "") +
          "</div>";
      }
      html += '<div class="cdd-alarm-acts">';
      if (st === "alarm") {
        html += '<button type="button" class="cmap-btn" id="cdd-alarm-ack"><i class="fas fa-check"></i> ' + esc(T.ack || "Acknowledge") + "</button>";
      }
      if (isAdmin()) {
        var nextSim = st !== "alarm";
        html += '<button type="button" class="cmap-btn sec" id="cdd-alarm-sim" data-act="' + (nextSim ? "1" : "0") + '">' +
          '<i class="fas fa-bolt"></i> ' + esc(nextSim ? (T.testAlarm || "Test alarm") : (T.clearTest || "Clear test")) + "</button>";
      }
      if (canEdit()) {
        html += '<button type="button" class="cmap-btn sec" id="cdd-alarm-unlink"><i class="fas fa-link-slash"></i> ' + esc(T.unlink || "Unlink") + "</button>";
      }
      html += "</div>";
    } else {
      html += '<div class="cdd-alarm-sub">' + esc(T.swipeNote || "Card/face swipes are logged in Swipes (photos capture on IP Alarm only).") + "</div>";
      if (canEdit()) {
        html += '<div class="cdd-alarm-pick">' +
          '<input type="text" id="cdd-alarm-q" autocomplete="off" placeholder="' + esc(T.linkPlaceholder || "Attach an IP Alarm zone to this door…") + '">' +
          '<div class="cdd-alarm-opts" id="cdd-alarm-opts"></div></div>';
      }
    }

    el.innerHTML = html;

    if (z) {
      if ($("cdd-al-pick")) $("cdd-al-pick").onclick = function () { if (D().startPickCamera) D().startPickCamera(); };
      if ($("cdd-alarm-ack")) $("cdd-alarm-ack").onclick = function () { ackZone(z.id); };
      if ($("cdd-alarm-sim")) $("cdd-alarm-sim").onclick = function () { simulateZone(z.id, this.dataset.act === "1"); };
      if ($("cdd-alarm-unlink")) $("cdd-alarm-unlink").onclick = function () {
        api(BASE + "/alarms/" + z.id + "/link_door", { door_id: null })
          .then(function () { return Promise.all([loadMapZones(), loadCatalog()]); })
          .catch(function (err) { K.note(err.message); });
      };
    } else if (canEdit()) {
      var q = $("cdd-alarm-q"), opts = $("cdd-alarm-opts");
      if (q && opts) {
        function renderOpts() {
          var term = q.value.trim().toLowerCase();
          var plan = K.plan();
          var S = size();
          var list = catalog.zones.filter(function (cz) {
            if (!term) return true;
            return (cz.name || "").toLowerCase().indexOf(term) !== -1 ||
              (cz.panel_name || "").toLowerCase().indexOf(term) !== -1 ||
              String(cz.zone_no).indexOf(term) !== -1;
          });
          // Sort: unlinked zones on this plan nearest to the door come first
          list.sort(function (a, b) {
            var aHere = plan && a.map_id === plan.id ? 0 : 1;
            var bHere = plan && b.map_id === plan.id ? 0 : 1;
            if (aHere !== bHere) return aHere - bHere;
            var aFree = a.linked_door_id ? 1 : 0;
            var bFree = b.linked_door_id ? 1 : 0;
            if (aFree !== bFree) return aFree - bFree;
            if (!aHere && door && a.x != null && b.x != null) {
              var da = Math.hypot((a.x - door.x) * S.w, (a.y - door.y) * S.h);
              var db = Math.hypot((b.x - door.x) * S.w, (b.y - door.y) * S.h);
              return da - db;
            }
            return (a.name || "").localeCompare(b.name || "");
          });
          opts.innerHTML = list.slice(0, 60).map(function (cz) {
            var linked = cz.door_name ? '<small>→ ' + esc(cz.door_name) + "</small>"
              : (plan && cz.map_id === plan.id ? '<small style="color:#ea580c">' + esc(TD.onThisPlan || "This plan") + "</small>" : "");
            return '<div class="cdd-alarm-opt" data-zid="' + cz.id + '"><span><b>' + esc(cz.name) +
              '</b> <small>(' + esc(cz.panel_name) + " · Z" + cz.zone_no + ")</small></span>" + linked + "</div>";
          }).join("") || '<div class="cdd-alarm-opt"><small>' + esc(T.noZones || "No matching zones") + "</small></div>";
          opts.classList.add("open");
          opts.querySelectorAll(".cdd-alarm-opt[data-zid]").forEach(function (o) {
            o.onclick = function () {
              opts.classList.remove("open");
              api(BASE + "/alarms/" + o.dataset.zid + "/link_door", { door_id: doorId })
                .then(function () { return Promise.all([loadMapZones(), loadCatalog(), D().refresh ? D().refresh() : Promise.resolve()]); })
                .catch(function (err) { K.note(err.message); });
            };
          });
        }
        q.onfocus = renderOpts;
        q.oninput = renderOpts;
      }
    }
  }

  // Edit-mode sidebar Alarms tab
  function renderSideAlarms() {
    var list = $("cmap-salarm-list");
    if (!list) return;
    var q = ($("cmap-salarm-q") ? $("cmap-salarm-q").value : "").trim().toLowerCase();
    var panelMac = $("cmap-salarm-panel") ? $("cmap-salarm-panel").value : "";
    var onlyUnplaced = $("cmap-salarm-unplaced") && $("cmap-salarm-unplaced").checked;
    var rows = catalog.zones.filter(function (z) {
      if (panelMac && z.panel_mac !== panelMac) return false;
      if (onlyUnplaced && (z.map_id || z.linked_door_id)) return false;
      if (!q) return true;
      return (z.name || "").toLowerCase().indexOf(q) !== -1 ||
        (z.panel_name || "").toLowerCase().indexOf(q) !== -1 ||
        String(z.zone_no).indexOf(q) !== -1;
    });

    list.innerHTML = rows.length ? rows.map(function (z) {
      var swCls = z.state === "alarm" ? "fire" : z.state === "trouble" ? "trb" : z.state === "bypass" ? "byp" : "norm";
      var swIco = z.state === "trouble" ? "fa-wrench" : "fa-bell";
      var tag = z.state === "alarm" ? '<span class="cmap-salarm-tag alarm">ALARM</span>'
        : z.state === "trouble" ? '<span class="cmap-salarm-tag trouble"><i class="fas fa-wrench"></i> ' + esc(T.tagFaulty || "FAULTY") + "</span>"
        : z.door_name ? '<span class="cmap-salarm-tag merged"><i class="fas fa-door-closed"></i> ' + esc(z.door_name) + "</span>"
        : z.map_name ? '<span class="cmap-salarm-tag placed">' + esc(z.map_name) + "</span>"
        : "";
      var subExtra = z.state === "trouble" ? " · " + faultDetails(z).code : "";
      return '<div class="cmap-salarm-row' + (placingZoneId === z.id ? " placing" : "") + '" data-zid="' + z.id + '">' +
        '<span class="alarm-sw ' + swCls + '"><i class="fas ' + swIco + '"></i></span>' +
        '<div class="meta"><div class="nm">' + esc(z.name) + '</div><div class="sub">' +
        esc(z.panel_name) + " · Zone " + z.zone_no + esc(subExtra) + "</div></div>" + tag + "</div>";
    }).join("") : '<div class="cmap-find-empty">' + esc(T.noZones || "No matching zones") + "</div>";

    list.querySelectorAll(".cmap-salarm-row").forEach(function (row) {
      row.onclick = function () {
        var zid = +row.dataset.zid;
        var z = findCatalogZone(zid);
        if (!z) return;
        if (z.linked_door_id && z.door_map_id && D().focusDoor) {
          D().focusDoor(z.door_map_id, z.linked_door_id);
        } else if (z.map_id && z.x != null && z.y != null) {
          focusZone(z.map_id, z.id);
        } else if (canEdit()) {
          setPlaceMode(placingZoneId === zid ? null : zid);
        }
      };
    });
  }
  if ($("cmap-salarm-q")) $("cmap-salarm-q").addEventListener("input", renderSideAlarms);
  if ($("cmap-salarm-panel")) $("cmap-salarm-panel").addEventListener("change", renderSideAlarms);
  if ($("cmap-salarm-unplaced")) $("cmap-salarm-unplaced").addEventListener("change", renderSideAlarms);
  if ($("cmap-salarm-sync")) {
    $("cmap-salarm-sync").onclick = function () {
      var btn = this; btn.disabled = true;
      api(BASE + "/alarms/sync", {}).then(function (j) {
        K.note(fmt(T.synced || "Synced {0} panels and {1} alarm zones.", j.panels, j.zones));
        return Promise.all([loadCatalog(), loadMapZones()]);
      }).catch(function (err) { K.note(err.message); })
        .then(function () { btn.disabled = false; });
    };
  }

  // Pointer handling for standalone alarm pins, map-pick & click-to-place
  function pointerDown(e) {
    if (!K.plan()) return false;
    if (pickMode && selZoneId != null) {
      var camPin = e.target.closest && e.target.closest(".cmap-pin");
      if (camPin) {
        var m = (K.markers() || []).find(function (x) { return x.id === +camPin.dataset.id; });
        if (m && !m.planned) toggleAlarmCameraFromPin(m);
        e.preventDefault();
        return true;
      }
      var aPin = e.target.closest && e.target.closest(".cmap-alarm-pin");
      if (aPin) { e.preventDefault(); return true; }
      return false; // allow pan while picking
    }
    var pin = e.target.closest && e.target.closest(".cmap-alarm-pin");
    if (placingZoneId && !pin) {
      var p = K.toPlan(e.clientX, e.clientY);
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
      var zid = placingZoneId;
      setPlaceMode(null);
      api(BASE + "/alarms/" + zid + "/place", { map_id: K.plan().id, x: p.x, y: p.y })
        .then(function () { return Promise.all([loadMapZones(), loadCatalog()]); })
        .then(function () { if (byId[zid]) openDrawer(byId[zid]); })
        .catch(function (err) { K.note(err.message); });
      e.preventDefault();
      return true;
    }
    if (!pin) return false;
    var z = byId[+pin.dataset.zid];
    if (!z) return false;
    if (editing() && canEdit()) {
      drag = { z: z, sx: e.clientX, sy: e.clientY, moved: false };
      K.setBusy(true);
      vp.setPointerCapture(e.pointerId);
    } else {
      openDrawer(z);
    }
    e.preventDefault();
    return true;
  }

  vp.addEventListener("pointermove", function (e) {
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 4) return;
    drag.moved = true;
    var p = K.toPlan(e.clientX, e.clientY);
    drag.z.x = Math.min(1, Math.max(0, p.x));
    drag.z.y = Math.min(1, Math.max(0, p.y));
    var S = size();
    if (drag.z._el) {
      drag.z._el.style.left = (drag.z.x * S.w) + "px";
      drag.z._el.style.top = (drag.z.y * S.h) + "px";
    }
    drawLinks();
  });
  function endDrag() {
    if (!drag) return;
    var d = drag; drag = null; K.setBusy(false);
    if (d.moved && K.plan()) {
      api(BASE + "/alarms/" + d.z.id + "/place", { map_id: K.plan().id, x: d.z.x, y: d.z.y })
        .then(function () { openDrawer(d.z); })
        .catch(function (err) { K.note(err.message); loadMapZones(); });
    } else {
      openDrawer(d.z);
    }
  }
  vp.addEventListener("pointerup", endDrag);
  vp.addEventListener("pointercancel", endDrag);

  // Register IP Alarms into CmapCore multi-layer registry
  function alarmCounts() {
    var c = { alarm: 0, trouble: 0, bypass: 0, normal: 0 };
    mapZones.forEach(function (z) {
      if (z.state === "alarm") c.alarm++;
      else if (z.state === "trouble") c.trouble++;
      else if (z.state === "bypass") c.bypass++;
      else c.normal++;
    });
    return c;
  }

  if (K.registerLayer) {
    K.registerLayer({
      id: "alarms",
      label: T.layerLabel || "IP Alarms",
      icon: "fa-bell",
      order: 25,
      isVisible: function () { return master; },
      setVisible: setMaster,
      getCount: function () { return mapZones.length; },
      summaryItems: function () {
        var c = alarmCounts();
        var items = [];
        if (c.alarm) {
          items.push({
            key: "alarm:alarm",
            label: T.stAlarm || "Alarming",
            swatchHtml: '<span class="alarm-sw fire"><i class="fas fa-bell"></i></span>',
            count: c.alarm
          });
        } else if (mapZones.length) {
          items.push({
            key: "alarm:all",
            label: T.layerLabel || "IP Alarms",
            swatchHtml: '<span class="alarm-sw norm"><i class="fas fa-bell"></i></span>',
            count: mapZones.length
          });
        }
        if (c.trouble) {
          items.push({
            key: "alarm:trouble",
            label: T.stTrouble || "Faulty (broken)",
            swatchHtml: '<span class="alarm-sw trb"><i class="fas fa-wrench"></i></span>',
            count: c.trouble
          });
        }
        return items;
      },
      legendGroups: function () {
        var c = alarmCounts();
        return [{
          title: T.layerLabel || "IP Alarms",
          items: [
            { key: "alarm:alarm", label: T.stAlarm || "Alarming", swatchHtml: '<span class="alarm-sw fire"><i class="fas fa-bell"></i></span>', count: c.alarm },
            { key: "alarm:trouble", label: T.stTrouble || "Faulty (broken)", swatchHtml: '<span class="alarm-sw trb"><i class="fas fa-wrench"></i></span>', count: c.trouble },
            { key: "alarm:bypass", label: T.stBypass || "Bypassed", swatchHtml: '<span class="alarm-sw byp"><i class="fas fa-bell"></i></span>', count: c.bypass },
            { key: "alarm:normal", label: T.stNormal || "Normal", swatchHtml: '<span class="alarm-sw norm"><i class="fas fa-bell"></i></span>', count: c.normal }
          ]
        }];
      },
      applyFilter: function (key) {
        if (key.indexOf("alarm:") !== 0) return;
        var want = key.slice(6);
        mapZones.forEach(function (z) {
          if (want !== "all" && z.state !== want) return;
          if (z._el) z._el.classList.add("is-match");
          if (z.linked_door_id) {
            var dp = stage.querySelector('.cmap-door-pin[data-id="' + z.linked_door_id + '"]');
            if (dp) dp.classList.add("is-match");
          }
        });
      }
    });
  }

  // React to page events, live /state poll & Escape
  var lastAlarmStamp = null;
  K.on("alarms", function (payload) {
    if (!payload) return;
    activeAlarms = payload.active_alarms || [];
    updateAlarmHud();
    syncDoorPinFlashing();
    var stampChanged = payload.alarm_stamp !== lastAlarmStamp;
    if (stampChanged) {
      lastAlarmStamp = payload.alarm_stamp;
      loadMapZones();
      if (editing()) loadCatalog();
    }
    handleIncomingAlarms(activeAlarms);
  });
  K.on("plan", function () { closeDrawer(); setPlaceMode(null); loadMapZones(); });
  K.on("pins", function () {
    drawLinks();
    if (selZoneId && byId[selZoneId]) renderAlarmCamerasPane(byId[selZoneId]);
  });
  K.on("emptyclick", function () { if (selZoneId && !pickMode) closeDrawer(); });
  K.on("camselect", function () { if (selZoneId && !pickMode) closeDrawer(); });
  K.on("edit", function (on) {
    if (!on) setPlaceMode(null);
    if (selZoneId && byId[selZoneId]) renderDrawerHeader(byId[selZoneId]);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      if (pickMode) { setPickMode(false); return; }
      if (placingZoneId) { setPlaceMode(null); return; }
      if (selZoneId != null) { closeDrawer(); }
    }
  });

  loadCatalog();
  if (K.plan()) loadMapZones();

  window.CmapAlarms = {
    pointerDown: pointerDown,
    renderDoorAlarmBar: renderDoorAlarmBar,
    syncDoorPinFlashing: syncDoorPinFlashing,
    renderSideAlarms: renderSideAlarms,
    hasDoorAlarm: hasDoorAlarm,
    closeDrawer: closeDrawer,
    focusZone: focusZone,
    isSirenLooping: function () { return !!sirenTimer; }
  };
})();
