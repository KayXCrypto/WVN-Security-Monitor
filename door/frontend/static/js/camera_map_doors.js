/* Camera Map - Security Map doors layer, Door Inspector Drawer, map-based
 * camera linking, SVG door<->camera links, guarded-door jumper, and evidence
 * lightbox.
 *
 * Hooks into camera_map.js via window.CmapCore / window.CmapDoors without
 * touching camera pin logic. Positions remain fractions of the plan (0..1).
 */
(function () {
  "use strict";
  var K = window.CmapCore;
  if (!K) return;
  var C = K.C, T = (K.T.doors || {}), api = K.api, BASE = K.BASE, vp = K.vp, stage = K.stage;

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

  // stage layers: SVG links below pins, door pins above floor plan
  var linksSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  linksSvg.setAttribute("class", "cmap-door-links");
  stage.insertBefore(linksSvg, stage.firstChild ? stage.firstChild.nextSibling : null);

  var box = document.createElement("div");
  box.className = "cmap-doors-layer";
  stage.appendChild(box);

  var doors = [], byId = {}, selId = null, activeTab = "cams";
  var addMode = false, pickMode = false, master = true, D = null, addAt = null;
  var pendingFocusDoorId = null, pendingFocusOpts = null;
  var histCache = [], eviCache = [];
  var readerCache = {}, curReaders = [];
  var lbItems = [], lbIdx = 0;

  try { master = localStorage.getItem("cmap.doors.on") !== "0"; } catch (e) {}

  function doorStateClass(d) {
    return d.source === "ocs" ? " src-ocs" : "";
  }
  function doorIconClass() {
    return "fa-door-closed";
  }

  // Parse "10.69.248.234 CH13, 10.69.248.233 CH13" -> [{nvr_ip, channel_id}]
  function parseChannels(chStr) {
    var out = [], re = /([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\s+CH(\d+)/gi, m;
    while ((m = re.exec(chStr || "")) !== null) {
      out.push({ nvr_ip: m[1], channel_id: +m[2] });
    }
    return out;
  }

  function findMarkerForLink(link) {
    var ms = K.markers() || [];
    var needle = link.nvr_ip + " CH" + link.channel_id;
    for (var i = 0; i < ms.length; i++) {
      var m = ms[i];
      if (m.planned) continue;
      if (m.channels && m.channels.indexOf(needle) !== -1) return m;
    }
    if (link.camera_ip) {
      for (var j = 0; j < ms.length; j++) {
        if (!ms[j].planned && ms[j].ip === link.camera_ip) return ms[j];
      }
    }
    return null;
  }

  function linkKey(nvrIp, chId) { return String(nvrIp) + ":" + String(chId); }

  function thumbUrl(nvrIp, chId) {
    return "/cameras/thumb/" + encodeURIComponent(nvrIp) + "/" + encodeURIComponent(chId);
  }

  // draw pins + SVG door<->camera link lines
  function clearCameraHighlights() {
    (K.markers() || []).forEach(function (m) {
      if (m._el) m._el.classList.remove("door-linked");
    });
  }

  function drawLinks() {
    var S = size();
    linksSvg.setAttribute("viewBox", "0 0 " + S.w + " " + S.h);
    linksSvg.innerHTML = "";
    clearCameraHighlights();
    if (!master) return;

    var ns = "http://www.w3.org/2000/svg";
    function addLine(d, m, isActive) {
      var x1 = d.x * S.w, y1 = d.y * S.h, x2 = m.x * S.w, y2 = m.y * S.h;
      var line = document.createElementNS(ns, "line");
      line.setAttribute("x1", x1); line.setAttribute("y1", y1);
      line.setAttribute("x2", x2); line.setAttribute("y2", y2);
      line.setAttribute("class", "dl-line" + (isActive ? " active" : "") + (d.capture_enabled ? " watched" : ""));
      linksSvg.appendChild(line);
      if (isActive) {
        var dot = document.createElementNS(ns, "circle");
        dot.setAttribute("cx", x2); dot.setAttribute("cy", y2); dot.setAttribute("r", "4");
        dot.setAttribute("class", "dl-end" + (d.capture_enabled ? " watched" : ""));
        linksSvg.appendChild(dot);
        if (m._el) m._el.classList.add("door-linked");
      }
    }

    doors.forEach(function (d) {
      var cams = d.cameras || [];
      if (!cams.length) return;
      var isSel = d.id === selId;
      var hasAlarm = window.CmapAlarms && window.CmapAlarms.hasDoorAlarm && window.CmapAlarms.hasDoorAlarm(d.id);
      if (!isSel && !hasAlarm) return;
      cams.forEach(function (c) {
        var m = findMarkerForLink(c);
        if (m) addLine(d, m, isSel);
      });
    });
  }

  function draw() {
    box.style.display = master ? "block" : "none";
    linksSvg.style.display = master ? "block" : "none";
    box.innerHTML = "";
    var cntEl = $("cmap-side-dcnt");
    if (cntEl) cntEl.textContent = doors.length ? "(" + doors.length + ")" : "";
    renderSideDoors();
    if (!master) { clearCameraHighlights(); if (K.refreshLayersUI) K.refreshLayersUI(); return; }
    var S = size();
    doors.forEach(function (d) {
      var el = document.createElement("div");
      var stCls = doorStateClass(d);
      el.className = "cmap-door-pin" + stCls + (d.id === selId ? " sel" : "");
      el.dataset.id = d.id;
      el.style.left = (d.x * S.w) + "px";
      el.style.top = (d.y * S.h) + "px";
      el.innerHTML = '<i class="fas ' + doorIconClass(d) + '"></i><span class="lbl"></span>';
      el.querySelector(".lbl").textContent = d.name || "?";
      box.appendChild(el);
      d._el = el;
    });
    drawLinks();
    if (window.CmapAlarms && window.CmapAlarms.syncDoorPinFlashing) window.CmapAlarms.syncDoorPinFlashing();
    if (K.refreshLayersUI) K.refreshLayersUI();
  }

  function load() {
    var plan = K.plan();
    if (!plan) { doors = []; byId = {}; draw(); return Promise.resolve(); }
    var id = plan.id;
    return api(BASE + "/" + id + "/doors").then(function (j) {
      if (!K.plan() || K.plan().id !== id) return;
      doors = j.doors || []; byId = {};
      doors.forEach(function (d) {
        d.cameras = d.cameras || [];
        byId[d.id] = d;
      });
      draw();
      if (pendingFocusDoorId && byId[pendingFocusDoorId]) {
        var tid = pendingFocusDoorId;
        var fopts = pendingFocusOpts;
        pendingFocusDoorId = null;
        pendingFocusOpts = null;
        focusLocalDoor(tid, fopts);
      } else if (selId && byId[selId]) {
        renderDrawerHeader(byId[selId]);
        updateDoorCounters(byId[selId]);
        renderCamerasPane(byId[selId]);
        if (window.CmapAlarms && window.CmapAlarms.renderDoorAlarmBar) window.CmapAlarms.renderDoorAlarmBar(selId);
      }
    }).catch(function () {});
  }

  // FOV cone & proximity camera suggestions (shared with Alarm Drawer)
  function suggestCameras(d, linkedOverride) {
    var ms = K.markers() || [], S = size();
    var linked = {};
    (linkedOverride || d.cameras || []).forEach(function (c) { linked[linkKey(c.nvr_ip, c.channel_id)] = true; });
    var scored = [];
    ms.forEach(function (m) {
      if (m.planned) return;
      var chs = parseChannels(m.channels);
      if (!chs.length) return;
      var ch = chs[0];
      if (linked[linkKey(ch.nvr_ip, ch.channel_id)]) return;
      var dx = (d.x - m.x) * S.w, dy = (d.y - m.y) * S.h;
      var dist = Math.hypot(dx, dy);
      var ang = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;
      var diff = Math.abs(((ang - (m.direction || 0) + 540) % 360) - 180);
      var rangePx = Math.max(40, (m.view_range || 0.05) * S.w * 1.35);
      var inCone = diff <= ((m.fov || 70) / 2 + 8) && dist <= rangePx;
      scored.push({
        marker: m, channel: ch, dist: dist, inCone: inCone,
        online: m.status === "online"
      });
    });
    scored.sort(function (a, b) {
      if (a.inCone !== b.inCone) return a.inCone ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.dist - b.dist;
    });
    return scored.slice(0, 3);
  }

  // Pick-camera-on-map mode
  var pickBar = $("cmap-pick-bar"), pickMsg = $("cmap-pick-msg");
  function setPickMode(on) {
    if (on && (!selId || !byId[selId] || !canEdit())) on = false;
    pickMode = on;
    vp.classList.toggle("door-pick", on);
    if (pickBar) pickBar.classList.toggle("open", on);
    if (on && pickMsg && byId[selId]) {
      pickMsg.textContent = fmt(T.pickBanner, byId[selId].name || "—");
      setAddMode(false);
    }
    var btn = $("cdd-pick-btn");
    if (btn) {
      btn.classList.toggle("active", on);
      btn.innerHTML = '<i class="fas fa-crosshairs"></i> ' + esc(on ? T.pickOnMapActive : T.pickOnMap);
    }
  }
  if ($("cmap-pick-done")) $("cmap-pick-done").onclick = function () { setPickMode(false); };

  function toggleCameraFromPin(m) {
    var d = byId[selId]; if (!d) return;
    var chs = parseChannels(m.channels);
    if (!chs.length) { K.note(T.pickNoChannel); return; }
    // Check if any channel of this marker is already linked -> unlink it.
    var existing = null;
    for (var i = 0; i < (d.cameras || []).length; i++) {
      var c = d.cameras[i];
      for (var j = 0; j < chs.length; j++) {
        if (c.nvr_ip === chs[j].nvr_ip && +c.channel_id === chs[j].channel_id) {
          existing = c; break;
        }
      }
      if (existing) break;
    }
    if (existing) {
      api(BASE + "/door_cameras/" + existing.id + "/delete", {}).then(function () {
        K.note(fmt(T.pickRemoved, m.name || existing.nvr_ip, d.name));
        refreshDoorCameras(d.id);
      }).catch(function (err) { alert(T.saveFailed + " " + err.message); });
      return;
    }
    var ch = chs[0];
    api(BASE + "/doors/" + d.id + "/cameras", {
      nvr_ip: ch.nvr_ip, channel_id: ch.channel_id,
      camera_name: m.name || "", camera_ip: m.ip || ""
    }).then(function () {
      K.note(fmt(T.pickAdded, m.name || ch.nvr_ip, d.name));
      refreshDoorCameras(d.id);
    }).catch(function (err) { alert(T.saveFailed + " " + err.message); });
  }

  // Door Inspector Drawer
  var drawer = $("cmap-door-drawer");

  function closeDrawer() {
    setPickMode(false);
    selId = null;
    if (drawer) drawer.classList.remove("open");
    var ef = $("cdd-edit-form"); if (ef) ef.classList.remove("open");
    draw();
  }

  function switchTab(tab) {
    activeTab = tab;
    if (!drawer) return;
    drawer.querySelectorAll(".cdd-tab").forEach(function (b) {
      b.classList.toggle("on", b.dataset.cddTab === tab);
    });
    ["cams", "hist", "evi"].forEach(function (p) {
      var el = $("cdd-pane-" + p);
      if (el) el.classList.toggle("on", p === tab);
    });
  }
  if (drawer) {
    drawer.querySelectorAll(".cdd-tab").forEach(function (b) {
      b.onclick = function () { switchTab(b.dataset.cddTab); };
    });
    // Keep wheel scrolling inside the drawer instead of zooming the floor plan.
    drawer.addEventListener("wheel", function (e) { e.stopPropagation(); }, { passive: true });
    $("cmap-door-x").onclick = closeDrawer;
    if ($("cmap-door-del")) $("cmap-door-del").onclick = function () { deleteDoor(selId, true); };
  }

  function renderDrawerHeader(d) {
    var icon = $("cdd-icon");
    if (icon) {
      icon.className = "cdd-icon" + doorStateClass(d);
      icon.innerHTML = '<i class="fas ' + doorIconClass(d) + '"></i>';
    }
    $("cmap-door-name").textContent = d.name || "—";
    var pillCls = d.source === "ocs" ? "ocs" : "wp";
    $("cmap-door-src").innerHTML = '<span class="cdd-pill ' + pillCls + '">' +
      esc(d.source === "ocs" ? T.ocs : T.winpak) + '</span><span>' + esc(d.ext_ref) + "</span>";
    var noteEl = $("cmap-door-note");
    if (noteEl) {
      noteEl.textContent = d.note || "";
      noteEl.hidden = !d.note;
    }
    var fh = $("cdd-foot-hint");
    if (fh) fh.textContent = editing() ? T.dragHintEdit : T.dragHint;
  }

  function updateDoorCounters(d) {
    var cntCams = $("cdd-cnt-cams"); if (cntCams) cntCams.textContent = String((d.cameras || []).length);
    var cntEvi = $("cdd-cnt-evi");
    if (cntEvi) cntEvi.textContent = String((d.evidence_done || 0) + (d.evidence_pending || 0));
  }

  // Inline door edit
  var editBtn = $("cmap-door-edit-btn"), editForm = $("cdd-edit-form");
  if (editBtn && editForm) {
    editBtn.onclick = function () {
      var d = byId[selId]; if (!d) return;
      var open = !editForm.classList.contains("open");
      editForm.classList.toggle("open", open);
      if (open) {
        $("cdd-edit-name").value = d.name || "";
        $("cdd-edit-ref").value = d.ext_ref || "";
        $("cdd-edit-note").value = d.note || "";
        $("cdd-edit-name").focus();
      }
    };
    $("cdd-edit-cancel").onclick = function () { editForm.classList.remove("open"); };
    editForm.onsubmit = function (e) {
      e.preventDefault();
      var d = byId[selId]; if (!d) return;
      var name = $("cdd-edit-name").value.trim(), ref = $("cdd-edit-ref").value.trim(), note = $("cdd-edit-note").value.trim();
      if (!name || !ref) return;
      var saveBtn = $("cdd-edit-save"); saveBtn.disabled = true;
      api(BASE + "/doors/" + d.id, { name: name, ext_ref: ref, note: note }).then(function () {
        saveBtn.disabled = false;
        d.name = name; d.ext_ref = ref; d.note = note || null;
        editForm.classList.remove("open");
        renderDrawerHeader(d);
        draw();
        loadHistory(d.id);
      }).catch(function (err) { saveBtn.disabled = false; alert(T.saveFailed + " " + err.message); });
    };
  }

  function showDrawer(d, openTab) {
    if (!drawer) return;
    if (K.closeCamCard) K.closeCamCard();
    if (window.CmapAlarms && window.CmapAlarms.closeDrawer) window.CmapAlarms.closeDrawer();
    if (selId !== d.id) setPickMode(false);
    selId = d.id;
    if (openTab) switchTab(openTab);
    else switchTab(activeTab);
    if (editForm) editForm.classList.remove("open");
    renderDrawerHeader(d);
    updateDoorCounters(d);
    renderCamerasPane(d);
    if (window.CmapAlarms && window.CmapAlarms.renderDoorAlarmBar) window.CmapAlarms.renderDoorAlarmBar(d.id);
    drawer.classList.add("open");
    draw();
    refreshDoorCameras(d.id);
    loadHistory(d.id);
    loadEvidence(d.id);
  }

  // Cameras pane: linked cards + map picker + FOV suggestions + search
  function refreshDoorCameras(id) {
    api(BASE + "/doors/" + id + "/cameras").then(function (j) {
      var d = byId[id]; if (!d) return;
      d.cameras = j.cameras || [];
      draw();
      if (selId === id) {
        renderDrawerHeader(d);
        updateDoorCounters(d);
        renderCamerasPane(d);
        if (window.CmapAlarms && window.CmapAlarms.renderDoorAlarmBar) window.CmapAlarms.renderDoorAlarmBar(id);
      }
    }).catch(function () {});
  }

  function renderCamerasPane(d) {
    var wrap = $("cmap-door-cams"); if (!wrap) return;
    var cams = d.cameras || [];
    var html = '<div class="cdd-sec-ttl"><span>' + esc(T.cameras) + " (" + cams.length + ")</span></div>";
    if (cams.length) {
      html += cams.map(function (c) {
        var m = findMarkerForLink(c);
        var nm = c.camera_name || (c.nvr_ip + " CH" + c.channel_id);
        var src = thumbUrl(c.nvr_ip, c.channel_id);
        var roiBadge = c.door_region
          ? '<span class="cdd-roi-badge set"><i class="fas fa-vector-square"></i> ' + esc(T.roiSet) + "</span>"
          : '<span class="cdd-roi-badge unset"><i class="fas fa-clock"></i> ' + esc(T.roiUnset) + "</span>";
        return '<div class="cdd-cam-item">' +
          '<div class="cdd-cam-thumb" data-preview-src="' + esc(src) + '" data-preview-title="' + esc(nm) + '" data-preview-sub="' + esc(c.nvr_ip + " · CH" + c.channel_id) + '">' +
          '<img loading="lazy" src="' + esc(src) + '" onerror="this.style.display=\'none\'">' +
          '<i class="fas fa-video"></i></div>' +
          '<div class="cdd-cam-info"><div class="cdd-cam-nm" title="' + esc(nm) + '">' + esc(nm) + "</div>" +
          '<div class="cdd-cam-sub">' + esc(c.nvr_ip) + " · CH" + esc(c.channel_id) + (c.camera_ip ? " · " + esc(c.camera_ip) : "") + "</div>" +
          roiBadge + "</div>" +
          '<div class="cdd-cam-acts">' +
          (canEdit() ? '<button type="button" class="cdd-ibtn cdd-roi-cam" data-lid="' + c.id + '" title="' + esc(T.roiBtn) + '" style="color:' + (c.door_region ? "#16a34a" : "var(--blue)") + '"><i class="fas fa-vector-square"></i></button>' : "") +
          (m ? '<button type="button" class="cdd-ibtn cdd-loc-cam" data-mid="' + m.id + '" title="' + esc(T.locateCam) + '"><i class="fas fa-crosshairs"></i></button>' : "") +
          (canEdit() ? '<button type="button" class="cdd-ibtn cdd-rm-cam" data-lid="' + c.id + '" title="' + esc(T.unlinkBtn) + '" style="color:var(--danger)"><i class="fas fa-xmark"></i></button>' : "") +
          "</div></div>";
      }).join("");
    } else {
      html += '<div class="cmap-find-empty" style="padding:6px 2px">' + esc(T.noCameras) + "</div>";
    }

    if (canEdit()) {
      html += '<button type="button" class="cmap-btn cdd-pick-btn' + (pickMode ? " active" : "") + '" id="cdd-pick-btn">' +
        '<i class="fas fa-crosshairs"></i> ' + esc(pickMode ? T.pickOnMapActive : T.pickOnMap) + "</button>";

      var sugs = suggestCameras(d);
      if (sugs.length) {
        html += '<div class="cdd-sec-ttl"><span>' + esc(T.suggested) + "</span></div>";
        html += sugs.map(function (s, idx) {
          var m = s.marker, ch = s.channel;
          var nm = m.name || (ch.nvr_ip + " CH" + ch.channel_id);
          var src = thumbUrl(ch.nvr_ip, ch.channel_id);
          var badge = s.inCone
            ? '<span class="cdd-sug-badge">' + esc(T.coversDoor) + "</span>"
            : '<span class="cdd-sug-badge near">' + esc(T.nearby) + "</span>";
          return '<div class="cdd-cam-item">' +
            '<div class="cdd-cam-thumb" data-preview-src="' + esc(src) + '" data-preview-title="' + esc(nm) + '" data-preview-sub="' + esc(ch.nvr_ip + " · CH" + ch.channel_id) + '">' +
            '<img loading="lazy" src="' + esc(src) + '" onerror="this.style.display=\'none\'">' +
            '<i class="fas fa-video"></i></div>' +
            '<div class="cdd-cam-info"><div class="cdd-cam-nm" title="' + esc(nm) + '">' + esc(nm) + "</div>" +
            '<div class="cdd-cam-sub">' + badge + esc(ch.nvr_ip) + " CH" + esc(ch.channel_id) + "</div></div>" +
            '<button type="button" class="cmap-btn sec cdd-add-sug" data-sidx="' + idx + '" style="height:26px;padding:0 9px;font-size:11px"><i class="fas fa-plus"></i> ' + esc(T.linkBtn) + "</button></div>";
        }).join("");
      }

      html += '<div class="cdd-sec-ttl"><span>' + esc(T.manualSearch) + "</span></div>" +
        '<div class="cdd-search-box"><input type="text" id="cmap-door-camq" autocomplete="off" placeholder="' +
        esc(T.searchCamera) + '"><div class="cdd-cam-opts" id="cmap-cam-opts"></div></div>';
    }

    wrap.innerHTML = html;

    // Preview lightbox on any camera thumbnail
    wrap.querySelectorAll(".cdd-cam-thumb").forEach(function (th) {
      th.onclick = function () {
        openLightbox([{ src: th.dataset.previewSrc, title: th.dataset.previewTitle, sub: th.dataset.previewSub }], 0);
      };
    });
    // Locate linked camera on map
    wrap.querySelectorAll(".cdd-loc-cam").forEach(function (b) {
      b.onclick = function () {
        var mid = +b.dataset.mid;
        var m = (K.markers() || []).find(function (x) { return x.id === mid; });
        if (m && K.centerOn) { K.centerOn(m.x, m.y, 3.5); K.pulse(mid); }
      };
    });
    if (canEdit()) {
      var pickBtn = $("cdd-pick-btn");
      if (pickBtn) pickBtn.onclick = function () { setPickMode(!pickMode); };

      wrap.querySelectorAll(".cdd-roi-cam").forEach(function (b) {
        b.onclick = function () {
          var cam = (d.cameras || []).find(function (x) { return x.id === +b.dataset.lid; });
          if (cam) openRegionModal(d.id, cam);
        };
      });

      wrap.querySelectorAll(".cdd-rm-cam").forEach(function (b) {
        b.onclick = function () {
          api(BASE + "/door_cameras/" + b.dataset.lid + "/delete", {})
            .then(function () { refreshDoorCameras(d.id); })
            .catch(function (err) { alert(T.saveFailed + " " + err.message); });
        };
      });

      var sugsList = suggestCameras(d);
      wrap.querySelectorAll(".cdd-add-sug").forEach(function (b) {
        b.onclick = function () {
          var s = sugsList[+b.dataset.sidx]; if (!s) return;
          b.disabled = true;
          api(BASE + "/doors/" + d.id + "/cameras", {
            nvr_ip: s.channel.nvr_ip, channel_id: s.channel.channel_id,
            camera_name: s.marker.name || "", camera_ip: s.marker.ip || ""
          }).then(function () { refreshDoorCameras(d.id); })
            .catch(function (err) { b.disabled = false; alert(T.saveFailed + " " + err.message); });
        };
      });

      wireCamSearch(d.id);
    }
  }

  function wireCamSearch(id) {
    var q = $("cmap-door-camq"), opts = $("cmap-cam-opts"); if (!q || !opts) return;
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
            var badges = (c.on_this_map ? '<span class="cdd-pill map">' + esc(T.onThisPlan) + "</span> " : "") +
              '<span class="cdd-pill ' + (c.online ? "on" : "off") + '">' + (c.online ? "ON" : "OFF") + "</span>";
            return '<div class="opt" data-ip="' + esc(c.nvr_ip) + '" data-ch="' + c.channel_id +
              '" data-nm="' + esc(c.camera_name) + '" data-cip="' + esc(c.camera_ip || "") + '">' +
              '<div><div class="nm">' + esc(c.camera_name || "—") + '</div><div class="sub">' +
              esc(c.nvr_ip) + " CH" + c.channel_id + (c.camera_ip ? " · " + esc(c.camera_ip) : "") + "</div></div>" +
              '<div style="flex-shrink:0">' + badges + "</div></div>";
          }).join("") : '<div class="opt">' + esc(T.noCameras) + "</div>";
          opts.classList.add("open");
          opts.querySelectorAll(".opt[data-ip]").forEach(function (o) {
            o.onclick = function () {
              api(BASE + "/doors/" + id + "/cameras", {
                nvr_ip: o.dataset.ip, channel_id: o.dataset.ch,
                camera_name: o.dataset.nm, camera_ip: o.dataset.cip
              }).then(function () { opts.classList.remove("open"); q.value = ""; refreshDoorCameras(id); })
                .catch(function (err) { alert(T.saveFailed + " " + err.message); });
            };
          });
        }).catch(function (err) {
          opts.innerHTML = '<div class="opt">' + esc(T.noCameras) + " (" + esc((err && err.message) || "error") + ")</div>";
          opts.classList.add("open");
        });
      }, 250);
    };
  }

  // Swipes pane
  function renderHistory() {
    var hist = $("cmap-door-hist"); if (!hist) return;
    var q = ($("cdd-hist-q") ? $("cdd-hist-q").value : "").trim().toLowerCase();
    var rows = !q ? histCache : histCache.filter(function (e) {
      return (e.person || "").toLowerCase().indexOf(q) !== -1 ||
             (e.emp_no || "").toLowerCase().indexOf(q) !== -1 ||
             (e.card || "").toLowerCase().indexOf(q) !== -1 ||
             (e.time || "").toLowerCase().indexOf(q) !== -1;
    });
    hist.innerHTML = rows.length ? rows.map(function (e) {
      return '<div class="cdd-hist-row"><span class="t">' + esc(e.time) + "</span>" +
        '<span class="nm" title="' + esc(e.person || "") + '">' + esc(e.person || "—") +
        (e.emp_no ? '<span class="emp">' + esc(e.emp_no) + "</span>" : "") + "</span>" +
        (e.direction ? '<span class="io ' + esc(e.direction) + '">' + esc(e.direction) + "</span>" : "") + "</div>";
    }).join("") : '<div class="cmap-find-empty">' + esc(T.noSwipes) + "</div>";
  }

  function loadHistory(id) {
    var hist = $("cmap-door-hist"); if (!hist) return;
    histCache = [];
    hist.innerHTML = '<div class="cmap-find-empty">' + esc(T.loading) + "</div>";
    api(BASE + "/doors/" + id + "/history?limit=40").then(function (j) {
      if (selId !== id) return;
      histCache = j.events || [];
      renderHistory();
    }).catch(function () {
      if (selId === id) hist.innerHTML = '<div class="cmap-find-empty">' + esc(T.noSwipes) + "</div>";
    });
  }
  if ($("cdd-hist-q")) $("cdd-hist-q").addEventListener("input", renderHistory);
  if ($("cdd-hist-refresh")) $("cdd-hist-refresh").onclick = function () { if (selId) loadHistory(selId); };

  // Evidence pane & Lightbox
  function loadEvidence(id) {
    var wrap = $("cmap-door-evi"); if (!wrap) return;
    wrap.innerHTML = '<div class="cmap-find-empty">' + esc(T.loading) + "</div>";
    api(BASE + "/doors/" + id + "/evidence?limit=30").then(function (j) {
      if (selId !== id) return;
      eviCache = j.evidence || [];
      var d = byId[id];
      if (d) {
        d.evidence_done = eviCache.filter(function (e) { return e.has_image; }).length;
        d.evidence_pending = eviCache.filter(function (e) { return !e.has_image && e.capture_state !== "failed"; }).length;
        updateDoorCounters(d);
      }
      if (!eviCache.length) {
        wrap.innerHTML = '<div class="cmap-find-empty">' + esc(T.noEvidence) + "</div>";
        return;
      }
      var imgs = [];
      var html = '<div class="cdd-evi-grid">' + eviCache.map(function (e) {
        if (e.has_image) {
          var src = BASE + "/evidence/" + e.id + "/image";
          var idx = imgs.length;
          imgs.push({
            src: src,
            title: (d ? d.name + " · " : "") + (e.person || "—") + (e.direction ? " (" + e.direction + ")" : ""),
            sub: e.event_time + " · " + e.nvr_ip + " CH" + e.channel_id
          });
          var ppl = e.people_seen != null ? '<span class="ppl"><i class="fas fa-user"></i> ' + esc(e.people_seen) + "</span>" : "";
          return '<div class="cdd-evi-card" data-eidx="' + idx + '">' +
            '<div class="img-wrap"><img loading="lazy" src="' + src + '">' + ppl + "</div>" +
            '<div class="cap"><div class="who">' + esc(e.person || "—") +
            (e.direction ? ' <span class="io ' + esc(e.direction) + '">' + esc(e.direction) + "</span>" : "") +
            '</div><div class="tm">' + esc(e.event_time) + "</div></div></div>";
        }
        var fail = e.capture_state === "failed";
        return '<div class="cdd-evi-state' + (fail ? " fail" : "") + '"><span>' +
          esc(e.event_time) + " · <b>" + esc(e.person || "—") + "</b></span><span>" +
          esc(fail ? T.capFailed : T.capturing) + "</span></div>";
      }).join("") + "</div>";
      wrap.innerHTML = html;
      wrap.querySelectorAll(".cdd-evi-card").forEach(function (cardEl) {
        cardEl.onclick = function () { openLightbox(imgs, +cardEl.dataset.eidx); };
      });
    }).catch(function () {
      if (selId === id) wrap.innerHTML = '<div class="cmap-find-empty">' + esc(T.noEvidence) + "</div>";
    });
  }
  if ($("cdd-evi-refresh")) $("cdd-evi-refresh").onclick = function () { if (selId) loadEvidence(selId); };

  // Lightbox
  var lb = $("cmap-evi-lb");
  function renderLightbox() {
    if (!lb || !lbItems.length) return;
    var item = lbItems[lbIdx];
    $("cmap-evi-lb-img").src = item.src;
    $("cmap-evi-lb-title").textContent = item.title || "";
    $("cmap-evi-lb-sub").textContent = item.sub || "";
    $("cmap-evi-lb-dl").href = item.src;
    var multi = lbItems.length > 1;
    $("cmap-evi-lb-prev").style.display = multi ? "" : "none";
    $("cmap-evi-lb-next").style.display = multi ? "" : "none";
    $("cmap-evi-lb-idx").textContent = multi ? ((lbIdx + 1) + " / " + lbItems.length) : "";
    $("cmap-evi-lb-prev").disabled = lbIdx <= 0;
    $("cmap-evi-lb-next").disabled = lbIdx >= lbItems.length - 1;
  }
  function openLightbox(items, idx) {
    if (!lb || !items.length) return;
    lbItems = items; lbIdx = Math.max(0, Math.min(idx || 0, items.length - 1));
    renderLightbox();
    lb.classList.add("open");
  }
  function closeLightbox() { if (lb) lb.classList.remove("open"); }
  if (lb) {
    $("cmap-evi-lb-close").onclick = closeLightbox;
    $("cmap-evi-lb-prev").onclick = function () { if (lbIdx > 0) { lbIdx--; renderLightbox(); } };
    $("cmap-evi-lb-next").onclick = function () { if (lbIdx < lbItems.length - 1) { lbIdx++; renderLightbox(); } };
    lb.addEventListener("click", function (e) { if (e.target === lb) closeLightbox(); });
  }

  // Door ROI drawing modal (MDF-style YOLOv4 person-tracking zone)
  var roiOv = $("cmap-region-ov"), roiStage = $("cmap-region-stage"), roiImg = $("cmap-region-img");
  var roiBox = $("cmap-region-box"), roiStatus = $("cmap-region-status"), roiErr = $("cmap-region-err");
  var roiCtx = null, roiRect = null, roiDrag = null;

  function parseRoiStr(str) {
    if (!str) return null;
    var p = String(str).split(",").map(function (v) { return parseFloat(v.trim()); });
    if (p.length !== 4 || p.some(isNaN)) return null;
    if (p[2] <= 1.0 && p[3] <= 1.0 && p[2] > p[0] && p[3] > p[1]) {
      return { x1: p[0], y1: p[1], x2: p[2], y2: p[3] };
    }
    return null;
  }

  function renderRoiBox() {
    if (!roiBox) return;
    if (!roiRect) {
      roiBox.classList.remove("on");
      return;
    }
    roiBox.style.left = (roiRect.x1 * 100) + "%";
    roiBox.style.top = (roiRect.y1 * 100) + "%";
    roiBox.style.width = ((roiRect.x2 - roiRect.x1) * 100) + "%";
    roiBox.style.height = ((roiRect.y2 - roiRect.y1) * 100) + "%";
    roiBox.classList.add("on");
    if (roiStatus) {
      var dim = Math.round((roiRect.x2 - roiRect.x1) * 100) + "% × " +
                Math.round((roiRect.y2 - roiRect.y1) * 100) + "%";
      roiStatus.textContent = fmt(T.roiReady, dim);
    }
  }

  function openRegionModalFor(saveUrl, cam, onSaved) {
    if (!roiOv) return;
    roiCtx = { saveUrl: saveUrl, cam: cam, onSaved: onSaved };
    roiRect = parseRoiStr(cam.door_region);
    roiDrag = null;
    roiErr.textContent = "";
    var nm = cam.camera_name || (cam.nvr_ip + " CH" + cam.channel_id);
    $("cmap-region-title").textContent = fmt(T.roiTitle, nm);
    roiStatus.textContent = T.loading;
    roiImg.onload = function () {
      roiStatus.textContent = roiRect ? "" : T.roiLoaded;
      renderRoiBox();
    };
    roiImg.onerror = function () {
      if (roiImg.dataset.fallback !== "1") {
        roiImg.dataset.fallback = "1";
        roiImg.src = thumbUrl(cam.nvr_ip, cam.channel_id);
      } else {
        roiStatus.textContent = T.roiImgFailed;
      }
    };
    roiImg.dataset.fallback = "0";
    roiImg.src = thumbUrl(cam.nvr_ip, cam.channel_id) + "?fresh=1&t=" + Date.now();
    renderRoiBox();
    roiOv.classList.add("open");
  }

  function openRegionModal(doorId, cam) {
    openRegionModalFor(BASE + "/door_cameras/" + cam.id + "/region", cam, function () {
      refreshDoorCameras(doorId);
    });
  }

  function closeRegionModal() {
    if (roiOv) roiOv.classList.remove("open");
    roiCtx = null; roiDrag = null;
  }

  if (roiOv && roiStage) {
    function stageFrac(e) {
      var r = roiStage.getBoundingClientRect();
      if (!r.width || !r.height) return { x: 0, y: 0 };
      return {
        x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
        y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))
      };
    }
    roiStage.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      var p = stageFrac(e);
      roiDrag = { x0: p.x, y0: p.y };
      roiStage.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    roiStage.addEventListener("pointermove", function (e) {
      if (!roiDrag) return;
      var p = stageFrac(e);
      var x1 = Math.min(roiDrag.x0, p.x), x2 = Math.max(roiDrag.x0, p.x);
      var y1 = Math.min(roiDrag.y0, p.y), y2 = Math.max(roiDrag.y0, p.y);
      if (x2 - x1 > 0.01 && y2 - y1 > 0.01) {
        roiRect = { x1: x1, y1: y1, x2: x2, y2: y2 };
        renderRoiBox();
      }
    });
    function endRoiDrag() { roiDrag = null; }
    roiStage.addEventListener("pointerup", endRoiDrag);
    roiStage.addEventListener("pointercancel", endRoiDrag);

    $("cmap-region-clear").onclick = function () {
      roiRect = null;
      renderRoiBox();
      roiStatus.textContent = T.roiCleared;
    };
    $("cmap-region-cancel").onclick = closeRegionModal;
    roiOv.addEventListener("click", function (e) { if (e.target === roiOv) closeRegionModal(); });
    $("cmap-region-save").onclick = function () {
      if (!roiCtx) return;
      var btn = $("cmap-region-save"); btn.disabled = true; roiErr.textContent = "";
      var spec = roiRect
        ? [roiRect.x1, roiRect.y1, roiRect.x2, roiRect.y2].map(function (v) { return v.toFixed(4); }).join(",")
        : "";
      api(roiCtx.saveUrl, { door_region: spec }).then(function () {
        var cb = roiCtx.onSaved;
        btn.disabled = false;
        closeRegionModal();
        if (cb) cb();
      }).catch(function (err) {
        roiErr.textContent = T.saveFailed + " " + err.message;
        btn.disabled = false;
      });
    };
  }

  // Focus / navigate to door (same plan or cross-plan)
  function focusLocalDoor(doorId, opts) {
    var d = byId[doorId]; if (!d) return;
    var open = !opts || opts.openDrawer !== false;
    if (!master) setMaster(true);
    if (K.centerOn) K.centerOn(d.x, d.y, (opts && opts.zoom) || 3.5);
    if (open) showDrawer(d);
    if (d._el) {
      d._el.classList.add("pulse");
      setTimeout(function () { if (d._el) d._el.classList.remove("pulse"); }, 2800);
    }
  }
  function focusDoor(mapId, doorId, opts) {
    var plan = K.plan();
    if (!plan || plan.id !== mapId) {
      pendingFocusDoorId = doorId;
      pendingFocusOpts = opts || null;
      if (K.loadMap) K.loadMap(mapId);
    } else {
      focusLocalDoor(doorId, opts);
    }
  }

  // Delete door (ALWAYS confirm to avoid losing links & evidence)
  function deleteDoor(id) {
    var d = byId[id]; if (!d) return;
    if (!confirm(fmt(T.confirmDel, d.name))) return;
    api(BASE + "/doors/" + d.id + "/delete", {}).then(function () { closeDrawer(); load(); })
      .catch(function (err) { alert(T.saveFailed + " " + err.message); });
  }

  // Edit-mode sidebar tabs (Cameras | Doors | Alarms | future layers)
  document.querySelectorAll(".cmap-side-tabs button").forEach(function (b) {
    b.onclick = function () {
      var tab = b.dataset.sideTab;
      document.querySelectorAll(".cmap-side-tabs button").forEach(function (x) { x.classList.toggle("on", x === b); });
      document.querySelectorAll(".cmap-side-pane").forEach(function (p) { p.classList.toggle("on", p.id === "cmap-side-" + tab); });
      if (tab === "doors") renderSideDoors();
      else if (tab === "alarms" && window.CmapAlarms && window.CmapAlarms.renderSideAlarms) window.CmapAlarms.renderSideAlarms();
    };
  });
  function renderSideDoors() {
    var list = $("cmap-sdoor-list"); if (!list) return;
    var q = ($("cmap-sdoor-q") ? $("cmap-sdoor-q").value : "").trim().toLowerCase();
    var onlyAlarm = $("cmap-sdoor-alarm") && $("cmap-sdoor-alarm").checked;
    var hasAlarmFn = function (id) { return !!(window.CmapAlarms && window.CmapAlarms.hasDoorAlarm && window.CmapAlarms.hasDoorAlarm(id)); };
    var rows = doors.filter(function (d) {
      if (onlyAlarm && !hasAlarmFn(d.id)) return false;
      if (!q) return true;
      return (d.name || "").toLowerCase().indexOf(q) !== -1 || (d.ext_ref || "").toLowerCase().indexOf(q) !== -1;
    });
    list.innerHTML = rows.length ? rows.map(function (d) {
      var nCams = (d.cameras || []).length;
      var hasAl = hasAlarmFn(d.id);
      return '<div class="cmap-sdoor-row' + (d.id === selId ? " sel" : "") + '" data-did="' + d.id + '">' +
        '<span class="cmap-sdoor-dot' + doorStateClass(d) + '"><i class="fas ' + doorIconClass(d) + '"></i></span>' +
        '<div class="cmap-sdoor-meta"><div class="nm">' + esc(d.name) + '</div><div class="sub">' +
        esc(d.ext_ref) + " · " + esc(fmt(T.camsCount, nCams)) + "</div></div>" +
        (hasAl ? '<i class="fas fa-bell" style="color:#ea580c"></i>' : "") +
        "</div>";
    }).join("") : '<div class="cmap-find-empty">' + esc(T.noDoorsOnPlan) + "</div>";
    list.querySelectorAll(".cmap-sdoor-row").forEach(function (row) {
      row.onclick = function () { focusLocalDoor(+row.dataset.did); };
    });
  }
  if ($("cmap-sdoor-q")) $("cmap-sdoor-q").addEventListener("input", renderSideDoors);
  if ($("cmap-sdoor-alarm")) $("cmap-sdoor-alarm").addEventListener("change", renderSideDoors);
  if ($("cmap-sdoor-add")) $("cmap-sdoor-add").onclick = function () { setAddMode(!addMode); };

  // Gesture hook (called by camera_map.js before its own pan/pin handling)
  function pointerDown(e) {
    if (!K.plan()) return false;
    // Pick-camera-on-map mode intercepts clicks on real camera pins while still allowing pan.
    if (pickMode && selId != null) {
      var camPin = e.target.closest && e.target.closest(".cmap-pin");
      if (camPin) {
        var m = (K.markers() || []).find(function (x) { return x.id === +camPin.dataset.id; });
        if (m && !m.planned) { toggleCameraFromPin(m); }
        e.preventDefault();
        return true;
      }
      var dPin = e.target.closest && e.target.closest(".cmap-door-pin");
      if (dPin) { e.preventDefault(); return true; }
      return false; // let camera_map.js pan the plan
    }

    var pinEl = e.target.closest && e.target.closest(".cmap-door-pin");
    if (addMode && !pinEl) {
      var p = K.toPlan(e.clientX, e.clientY);
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
      openAdd(p);
      vp.setPointerCapture(e.pointerId); e.preventDefault();
      return true;
    }
    if (!pinEl) return false;
    var d = byId[+pinEl.dataset.id]; if (!d) return false;
    D = editing() ? { d: d, sx: e.clientX, sy: e.clientY, moved: false } : { d: d, click: true };
    if (editing()) K.setBusy(true);
    vp.setPointerCapture(e.pointerId); e.preventDefault();
    return true;
  }
  vp.addEventListener("pointermove", function (e) {
    if (!D || D.click) return;
    if (!D.moved && Math.abs(e.clientX - D.sx) + Math.abs(e.clientY - D.sy) < 4) return;
    D.moved = true;
    var p = K.toPlan(e.clientX, e.clientY), S = size();
    D.d.x = Math.min(1, Math.max(0, p.x));
    D.d.y = Math.min(1, Math.max(0, p.y));
    if (D.d._el) { D.d._el.style.left = (D.d.x * S.w) + "px"; D.d._el.style.top = (D.d.y * S.h) + "px"; }
    drawLinks();
  });
  function endDrag() {
    if (!D) return;
    var d = D; D = null; K.setBusy(false);
    if (d.click || !d.moved) { showDrawer(d.d); return; }
    api(BASE + "/doors/" + d.d.id, { x: d.d.x, y: d.d.y })
      .catch(function (err) { alert(T.saveFailed + " " + err.message); load(); });
  }
  vp.addEventListener("pointerup", endDrag);
  vp.addEventListener("pointercancel", endDrag);

  // Searchable Add Door modal
  var ov = $("cmap-door-ov");
  function setAddMode(on) {
    addMode = on;
    var b = $("cmap-door-add"); if (b) b.classList.toggle("on", on);
    var sb = $("cmap-sdoor-add"); if (sb) sb.classList.toggle("on", on);
    vp.classList.toggle("door-add", on);
    if (on) { setPickMode(false); K.note(T.addHint); }
  }

  function renderReaderList() {
    var list = $("cmap-door-rlist"); if (!list) return;
    var q = ($("cmap-door-rq") ? $("cmap-door-rq").value : "").trim().toLowerCase();
    var chosen = $("cmap-door-reader").value;
    var filtered = !q ? curReaders : curReaders.filter(function (r) {
      return (r.name || "").toLowerCase().indexOf(q) !== -1 || (r.value || "").toLowerCase().indexOf(q) !== -1;
    });
    var slice = filtered.slice(0, 120);
    list.innerHTML = slice.length ? slice.map(function (r) {
      var placed = (r.placed_on && r.placed_on.length)
        ? '<span class="placed">' + esc(fmt(T.placedOn, r.placed_on.join(", "))) + "</span>" : "";
      return '<div class="cdd-reader-opt' + (r.value === chosen ? " sel" : "") + '" data-val="' + esc(r.value) + '" data-nm="' + esc(r.name) + '">' +
        '<span>' + esc(r.name) + (r.value !== r.name ? ' <small style="color:var(--text-muted)">(' + esc(r.value) + ")</small>" : "") + "</span>" +
        placed + "</div>";
    }).join("") : '<div class="cmap-find-empty">' + esc(T.noReaders) + "</div>";

    list.querySelectorAll(".cdd-reader-opt").forEach(function (opt) {
      opt.onclick = function () {
        $("cmap-door-reader").value = opt.dataset.val;
        var nameInput = $("cmap-door-dname");
        if (!nameInput.value.trim() || nameInput.dataset.auto === "1") {
          nameInput.value = opt.dataset.nm || opt.dataset.val;
          nameInput.dataset.auto = "1";
        }
        renderReaderList();
      };
    });
  }

  function loadReaders(source) {
    var list = $("cmap-door-rlist");
    $("cmap-door-reader").value = "";
    if (list) list.innerHTML = '<div class="cmap-find-empty">' + esc(T.loading) + "</div>";
    if (readerCache[source]) {
      curReaders = readerCache[source];
      renderReaderList();
      return;
    }
    api(BASE + "/door_readers?source=" + encodeURIComponent(source)).then(function (j) {
      curReaders = j.readers || [];
      readerCache[source] = curReaders;
      renderReaderList();
    }).catch(function () {
      curReaders = [];
      if (list) list.innerHTML = '<div class="cmap-find-empty">' + esc(T.noReaders) + "</div>";
    });
  }

  function openAdd(p) {
    if (!ov) return;
    addAt = p;
    $("cmap-door-err").textContent = "";
    $("cmap-door-dname").value = "";
    $("cmap-door-dname").dataset.auto = "1";
    if ($("cmap-door-dnote")) $("cmap-door-dnote").value = "";
    if ($("cmap-door-rq")) $("cmap-door-rq").value = "";
    $("cmap-door-source").value = "winpak";
    delete readerCache.winpak; delete readerCache.ocs;
    loadReaders("winpak");
    ov.classList.add("open");
    if ($("cmap-door-rq")) setTimeout(function () { $("cmap-door-rq").focus(); }, 30);
  }
  if (ov) {
    $("cmap-door-source").onchange = function () {
      if ($("cmap-door-rq")) $("cmap-door-rq").value = "";
      loadReaders(this.value);
    };
    if ($("cmap-door-rq")) $("cmap-door-rq").addEventListener("input", renderReaderList);
    $("cmap-door-dname").addEventListener("input", function () { this.dataset.auto = "0"; });
    $("cmap-door-cancel").onclick = function () { ov.classList.remove("open"); };
    ov.addEventListener("click", function (e) { if (e.target === ov) ov.classList.remove("open"); });
    $("cmap-door-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var source = $("cmap-door-source").value, ext = $("cmap-door-reader").value, name = $("cmap-door-dname").value.trim();
      var note = $("cmap-door-dnote") ? $("cmap-door-dnote").value.trim() : "";
      if (!ext || !name) { $("cmap-door-err").textContent = T.needReader; return; }
      var plan = K.plan(); if (!plan || !addAt) return;
      var btn = $("cmap-door-save"); btn.disabled = true;
      api(BASE + "/" + plan.id + "/doors", { x: addAt.x, y: addAt.y, name: name, source: source, ext_ref: ext, note: note })
        .then(function (j) {
          ov.classList.remove("open"); btn.disabled = false; setAddMode(false);
          return load().then(function () { if (byId[j.id]) showDrawer(byId[j.id], "cams"); });
        })
        .catch(function (err) { $("cmap-door-err").textContent = T.saveFailed + " " + err.message; btn.disabled = false; });
    });
  }
  var addBtn = $("cmap-door-add");
  if (addBtn) addBtn.onclick = function () { setAddMode(!addMode); };

  // Layer toggle & plugin registration
  function doorCounts() {
    var c = { card: 0, face: 0, withAlarm: 0 };
    var hasAl = function (id) { return !!(window.CmapAlarms && window.CmapAlarms.hasDoorAlarm && window.CmapAlarms.hasDoorAlarm(id)); };
    doors.forEach(function (d) {
      if (hasAl(d.id)) c.withAlarm++;
      if (d.source === "ocs") c.face++;
      else c.card++;
    });
    return c;
  }

  function setMaster(on) {
    master = !!on;
    try { localStorage.setItem("cmap.doors.on", master ? "1" : "0"); } catch (e) {}
    var tb = $("cmap-doors-btn");
    if (tb) tb.classList.toggle("on", master);
    if (!master) closeDrawer();
    draw();
  }
  var toggleBtn = $("cmap-doors-btn");
  if (toggleBtn) { toggleBtn.onclick = function () { setMaster(!master); }; toggleBtn.classList.toggle("on", master); }

  if (K.registerLayer) {
    K.registerLayer({
      id: "doors",
      label: K.T.layerDoors || "Access doors",
      icon: "fa-door-closed",
      order: 20,
      isVisible: function () { return master; },
      setVisible: setMaster,
      getCount: function () { return doors.length; },
      summaryItems: function () {
        if (!doors.length) return [];
        var c = doorCounts();
        var swCls = c.withAlarm ? "with-alarm" : (c.face && !c.card ? "ocs" : "wp");
        return [{
          key: "door:all",
          label: K.T.layerDoors || "Access doors",
          swatchHtml: '<span class="door-sw ' + swCls + '"><i class="fas fa-door-closed"></i></span>',
          count: doors.length
        }];
      },
      legendGroups: function () {
        var c = doorCounts();
        return [{
          title: K.T.layerDoors || "Access doors",
          items: [
            { key: "door:card", label: K.T.cardDoor || "Card door", swatchHtml: '<span class="door-sw wp"><i class="fas fa-door-closed"></i></span>', count: c.card },
            { key: "door:face", label: K.T.faceDoor || "Face door", swatchHtml: '<span class="door-sw ocs"><i class="fas fa-door-closed"></i></span>', count: c.face },
            { key: "door:alarm", label: K.T.doorWithAlarm || "Door + IP Alarm", swatchHtml: '<span class="door-sw with-alarm"><i class="fas fa-door-closed"></i></span>', count: c.withAlarm }
          ]
        }];
      },
      applyFilter: function (key) {
        if (key.indexOf("door:") !== 0) return;
        var hasAl = function (id) { return !!(window.CmapAlarms && window.CmapAlarms.hasDoorAlarm && window.CmapAlarms.hasDoorAlarm(id)); };
        doors.forEach(function (d) {
          var ok = false;
          if (key === "door:all") ok = true;
          else if (key === "door:alarm") ok = hasAl(d.id);
          else if (key === "door:face") ok = d.source === "ocs";
          else if (key === "door:card") ok = d.source !== "ocs";
          if (ok && d._el) d._el.classList.add("is-match");
        });
      }
    });
  }

  // React to page events & keyboard
  K.on("plan", function () {
    setPickMode(false);
    selId = null;
    if (drawer) drawer.classList.remove("open");
    load();
  });
  K.on("pins", function () {
    drawLinks();
    if (selId && byId[selId]) renderCamerasPane(byId[selId]);
  });
  K.on("emptyclick", function () { if (selId && !pickMode) closeDrawer(); });
  K.on("camselect", function () { if (selId && !pickMode) closeDrawer(); });
  K.on("edit", function (on) {
    if (!on) setAddMode(false);
    if (selId && byId[selId]) renderDrawerHeader(byId[selId]);
  });

  document.addEventListener("keydown", function (e) {
    if (lb && lb.classList.contains("open")) {
      if (e.key === "Escape") { closeLightbox(); e.preventDefault(); return; }
      if (e.key === "ArrowLeft" && lbIdx > 0) { lbIdx--; renderLightbox(); e.preventDefault(); return; }
      if (e.key === "ArrowRight" && lbIdx < lbItems.length - 1) { lbIdx++; renderLightbox(); e.preventDefault(); return; }
      return;
    }
    if (e.key === "Escape") {
      if (roiOv && roiOv.classList.contains("open")) { closeRegionModal(); return; }
      if (pickMode) { setPickMode(false); return; }
      if (addMode) { setAddMode(false); return; }
      if (selId != null) { closeDrawer(); return; }
      return;
    }
    var t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
    if ((e.key === "Delete" || e.key === "Backspace") && editing() && selId != null && C.canDelete) {
      deleteDoor(selId); e.preventDefault();
    }
  });

  if (K.plan()) load();

  window.CmapDoors = {
    pointerDown: pointerDown,
    focusDoor: focusDoor,
    closeDrawer: closeDrawer,
    getDoors: function () { return doors.slice(); },
    getDoor: function (id) { return byId[id] || null; },
    getSelectedDoorId: function () { return selId; },
    refresh: load,
    drawLinks: drawLinks,
    renderSideDoors: renderSideDoors,
    startPickCamera: function () { switchTab("cams"); setPickMode(true); },
    suggestCameras: suggestCameras,
    findMarkerForLink: findMarkerForLink,
    parseChannels: parseChannels,
    thumbUrl: thumbUrl,
    openLightbox: openLightbox,
    openRegionModalFor: openRegionModalFor
  };
})();
