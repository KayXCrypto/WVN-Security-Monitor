/* Camera Map regions ("vung") - CAD-style painted areas in layers.
 *
 * Loaded only for map editors (see the template). Sits between the plan picture
 * and the view cones as one SVG in plan pixels; pins stay above it. Geometry is
 * stored as fractions of the plan (lengths as fractions of its width); the server
 * counts the cameras inside each region, this file only draws and edits.
 *
 * Every edit is an entry on an undo stack AND is saved at once, through one
 * serial queue (so a create finishes before the edit that needs its id).
 */
(function () {
  "use strict";
  var K = window.CmapCore;
  if (!K || !K.C.canEdit) return;
  var C = K.C, T = (K.T.rg || {}), api = K.api, BASE = K.BASE, vp = K.vp, stage = K.stage;
  var NS = "http://www.w3.org/2000/svg";
  var UNDO_MAX = 200, GRID = 0.005, SNAP_PX = 10, VTX_MIN = { polygon: 3, stroke: 2 };
  var PALETTE = ["#e6194b", "#3cb44b", "#f58231", "#911eb4", "#008080", "#9a6324", "#f032e6", "#808000"];

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(s) {
    var a = arguments;
    return String(s).replace(/\{(\d)\}/g, function (_, i) { var v = a[+i + 1]; return v == null ? "" : v; });
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function el(tag, attrs, parent) {
    var n = document.createElementNS(NS, tag);
    for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function lsGet(key, dflt) { try { var v = localStorage.getItem(key); return v == null ? dflt : v; } catch (e) { return dflt; } }
  function lsSet(key, v) { try { localStorage.setItem(key, v); } catch (e) {} }

  // state
  var R = {
    layers: [], regions: [], selUid: null, tool: "select", snap: lsGet("cmap.reg.snap", "1") === "1",
    master: lsGet("cmap.reg.on", "1") !== "0", undo: [], redo: [], draft: null, active: 0,
    brush: 0.01, pending: 0, dirty: false
  };
  var hide = {};   // layerId -> true/false: this browser's show/hide choice (else the layer's default)
  try { hide = JSON.parse(lsGet("cmap.reg.hide", "{}")) || {}; } catch (e) { hide = {}; }
  var uidSeq = 0, D = null, spaceDown = false, reloadTimer = null;

  var svg = el("svg", { "class": "cmap-regions" });
  stage.insertBefore(svg, K.cones);
  var gShapes = el("g", {}, svg), gDraft = el("g", {}, svg), gHandles = el("g", {}, svg);

  function size() { return K.size(); }
  function editing() { return K.isEditing(); }
  function find(uid) { for (var i = 0; i < R.regions.length; i++) if (R.regions[i].uid === uid) return R.regions[i]; return null; }
  function layerOf(r) { for (var i = 0; i < R.layers.length; i++) if (R.layers[i].id === r.layer_id) return R.layers[i]; return null; }
  function colorOf(r) { var l = layerOf(r); return r.color || (l ? l.color : "#1f77b4"); }
  function layerShown(l) { return hide[l.id] === undefined ? l.visible_default : !hide[l.id]; }
  function shown(r) { var l = layerOf(r); return R.master && l && layerShown(l); }
  function sel() { return find(R.selUid); }
  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  // geometry helpers (plan pixels unless said otherwise)
  function centroid(r) {
    var S = size();
    if (r.kind === "circle") return [r.geom.center[0] * S.w, r.geom.center[1] * S.h];
    var pts = r.geom.points.map(function (p) { return [p[0] * S.w, p[1] * S.h]; });
    if (r.kind === "stroke") {         // the point halfway along the line
      var total = 0, i, seg = [];
      for (i = 0; i < pts.length - 1; i++) { seg.push(Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])); total += seg[i]; }
      var half = total / 2;
      for (i = 0; i < seg.length; i++) {
        if (half <= seg[i] || i === seg.length - 1) {
          var t = seg[i] ? Math.min(1, half / seg[i]) : 0;
          return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t];
        }
        half -= seg[i];
      }
    }
    var a = 0, cx = 0, cy = 0, n = pts.length;
    for (var j = 0; j < n; j++) {
      var p = pts[j], q = pts[(j + 1) % n], cr = p[0] * q[1] - q[0] * p[1];
      a += cr; cx += (p[0] + q[0]) * cr; cy += (p[1] + q[1]) * cr;
    }
    if (Math.abs(a) < 1e-6) {          // degenerate: plain average
      return [pts.reduce(function (s, p) { return s + p[0]; }, 0) / n, pts.reduce(function (s, p) { return s + p[1]; }, 0) / n];
    }
    return [cx / (3 * a), cy / (3 * a)];
  }
  function bbox(r) {                    // fractions
    var S = size(), xs, ys;
    if (r.kind === "circle") {
      var c = r.geom.center, rx = r.geom.r, ry = r.geom.r * S.w / S.h;
      return { x1: c[0] - rx, x2: c[0] + rx, y1: c[1] - ry, y2: c[1] + ry };
    }
    xs = r.geom.points.map(function (p) { return p[0]; }); ys = r.geom.points.map(function (p) { return p[1]; });
    var pad = r.kind === "stroke" ? r.geom.width / 2 : 0;
    return { x1: Math.min.apply(0, xs) - pad, x2: Math.max.apply(0, xs) + pad,
             y1: Math.min.apply(0, ys) - pad * S.w / S.h, y2: Math.max.apply(0, ys) + pad * S.w / S.h };
  }
  function translate(geom, kind, dx, dy) {
    var g = clone(geom);
    if (kind === "circle") { g.center = [g.center[0] + dx, g.center[1] + dy]; return g; }
    g.points = g.points.map(function (p) { return [p[0] + dx, p[1] + dy]; });
    return g;
  }
  function rectPoints(a, b) {
    var x1 = Math.min(a[0], b[0]), x2 = Math.max(a[0], b[0]), y1 = Math.min(a[1], b[1]), y2 = Math.max(a[1], b[1]);
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
  }

  // Snap to a nearby vertex of any shown region, else to the grid.
  function snapPt(p, skipUid) {
    var q = [clamp01(p.x), clamp01(p.y)];
    if (!R.snap) return q;
    var S = size(), tol = SNAP_PX / K.scale(), best = null, bd = tol;
    R.regions.forEach(function (r) {
      if (!shown(r) || r.uid === skipUid) return;
      var pts = r.kind === "circle" ? [r.geom.center] : r.geom.points;
      pts.forEach(function (v) {
        var d = Math.hypot((v[0] - q[0]) * S.w, (v[1] - q[1]) * S.h);
        if (d < bd) { bd = d; best = v; }
      });
    });
    if (R.draft && R.draft.points) R.draft.points.forEach(function (v) {
      var d = Math.hypot((v[0] - q[0]) * S.w, (v[1] - q[1]) * S.h);
      if (d < bd) { bd = d; best = v; }
    });
    if (best) return [best[0], best[1]];
    var gp = GRID * S.w;   // the grid is square in plan pixels
    return [clamp01(Math.round(q[0] * S.w / gp) * gp / S.w), clamp01(Math.round(q[1] * S.h / gp) * gp / S.h)];
  }

  // drawing
  function pts2str(points) {
    var S = size();
    return points.map(function (p) { return (p[0] * S.w) + "," + (p[1] * S.h); }).join(" ");
  }
  function shapeEl(r, parent, extra) {
    var S = size(), col = colorOf(r), l = layerOf(r), op = l ? l.opacity : 0.25, n;
    // Over a dense CAD drawing a thin coloured edge disappears: a white halo under
    // the outline and a fill a little stronger than the slider value keep it readable.
    var fillOp = Math.min(1, op * 1.6);
    if (r.kind !== "stroke") {
      var halo = r.kind === "circle"
        ? el("circle", { cx: r.geom.center[0] * S.w, cy: r.geom.center[1] * S.h, r: r.geom.r * S.w }, parent)
        : el("polygon", { points: pts2str(r.geom.points) }, parent);
      halo.setAttribute("class", "cr-halo");
      ["fill:none", "stroke:#fff", "stroke-width:5", "stroke-opacity:.85", "pointer-events:none"].forEach(function (d) {
        var kv = d.split(":"); halo.style.setProperty(kv[0], kv[1]);
      });
      halo.setAttribute("vector-effect", "non-scaling-stroke");
    }
    if (r.kind === "circle") {
      n = el("circle", { cx: r.geom.center[0] * S.w, cy: r.geom.center[1] * S.h, r: r.geom.r * S.w }, parent);
    } else if (r.kind === "stroke") {
      n = el("polyline", { points: pts2str(r.geom.points), fill: "none", stroke: col, "stroke-opacity": Math.max(op, 0.15),
        "stroke-width": r.geom.width * S.w, "stroke-linecap": "round", "stroke-linejoin": "round" }, parent);
      n.setAttribute("class", "cr-shape" + (extra || ""));
      return n;
    } else {
      n = el("polygon", { points: pts2str(r.geom.points) }, parent);
    }
    n.setAttribute("fill", col); n.setAttribute("fill-opacity", fillOp);
    n.setAttribute("stroke", col); n.setAttribute("stroke-width", 3); n.setAttribute("stroke-opacity", 1);
    n.setAttribute("vector-effect", "non-scaling-stroke");
    n.setAttribute("class", "cr-shape" + (extra || ""));
    return n;
  }
  function labelText(r) {
    var c = r.counts;
    return { name: r.name || "", count: c ? fmt(T.cnt, c.total, c.online) : "" };
  }

  function draw() {
    while (gShapes.firstChild) gShapes.removeChild(gShapes.firstChild);
    R.regions.forEach(function (r) {
      if (!shown(r)) return;
      var g = el("g", { "data-uid": r.uid }, gShapes);
      var s = shapeEl(r, g, r.uid === R.selUid ? " sel" : "");
      if (r.uid === R.selUid && r.kind === "stroke") {
        el("polyline", { points: pts2str(r.geom.points), "class": "cr-spine", fill: "none", "vector-effect": "non-scaling-stroke" }, g);
      }
      var t = labelText(r);
      if (t.name || t.count) {
        var c = centroid(r);
        var lg = el("g", { "class": "cr-lbl" }, g);
        lg.style.transform = "translate(" + c[0] + "px," + c[1] + "px) scale(var(--inv))";
        if (t.name) el("text", { "class": "cr-name", "text-anchor": "middle", y: t.count ? -3 : 4 }, lg).textContent = t.name;
        if (t.count) el("text", { "class": "cr-cnt", "text-anchor": "middle", y: t.name ? 11 : 4 }, lg).textContent = t.count;
      }
    });
    drawHandles();
    drawDraft();
  }

  function handleAt(parent, x, y, vi) {
    var g = el("g", {}, parent);
    g.style.transform = "translate(" + x + "px," + y + "px) scale(var(--inv))";
    el("circle", { r: 5.5, "class": "cr-vtx", "data-vi": vi }, g);
  }
  function drawHandles() {
    while (gHandles.firstChild) gHandles.removeChild(gHandles.firstChild);
    var r = sel(), S = size();
    if (!r || !shown(r) || !editing() || R.tool !== "select") return;
    if (r.kind === "circle") handleAt(gHandles, r.geom.center[0] * S.w + r.geom.r * S.w, r.geom.center[1] * S.h, 0);
    else r.geom.points.forEach(function (p, i) { handleAt(gHandles, p[0] * S.w, p[1] * S.h, i); });
  }

  function drawDraft() {
    while (gDraft.firstChild) gDraft.removeChild(gDraft.firstChild);
    var d = R.draft, S = size();
    if (!d) return;
    var col = (R.layers.filter(function (l) { return l.id === R.active; })[0] || { color: "#1f77b4" }).color;
    var common = { fill: col, "fill-opacity": 0.2, stroke: col, "stroke-width": 2, "stroke-dasharray": "6 4", "vector-effect": "non-scaling-stroke" };
    if (d.kind === "polygon") {
      var pts = d.points.concat(d.cursor ? [d.cursor] : []);
      el("polygon", Object.assign({ points: pts2str(pts) }, common), gDraft);
      handleAt(gDraft, d.points[0][0] * S.w, d.points[0][1] * S.h, 0);
    } else if (d.kind === "rect") {
      el("polygon", Object.assign({ points: pts2str(rectPoints(d.a, d.b)) }, common), gDraft);
    } else if (d.kind === "circle") {
      el("circle", Object.assign({ cx: d.a[0] * S.w, cy: d.a[1] * S.h, r: Math.hypot((d.b[0] - d.a[0]) * S.w, (d.b[1] - d.a[1]) * S.h) }, common), gDraft);
    } else if (d.kind === "stroke") {
      el("polyline", { points: pts2str(d.points), fill: "none", stroke: col, "stroke-opacity": 0.4, "stroke-width": R.brush * S.w,
        "stroke-linecap": "round", "stroke-linejoin": "round" }, gDraft);
    }
  }

  // saving: one serial queue, each step also an undo entry
  var queue = Promise.resolve();
  function enqueue(fn) {
    R.pending++;
    queue = queue.then(fn).catch(failed).then(function () {
      R.pending--;
      if (!R.pending && R.dirty) scheduleReload();
    });
  }
  function failed(err) {
    if (err && err.stale) K.planChanged(err.message);
    else if (err) K.note((T.saveFailed || "") + " " + err.message);
    R.dirty = true;
  }
  function rev() { return K.plan().image_rev; }
  function takeCounts(r, resp) { if (resp && resp.region) { r.counts = resp.region.counts; r.updated_by = resp.region.updated_by; } }

  function persistCreate(r) {
    var planId = K.plan().id;
    enqueue(function () {
      return api(BASE + "/" + planId + "/regions/add", {
        kind: r.kind, geom: r.geom, layer_id: r.layer_id, name: r.name, note: r.note, color: r.color, rev: rev()
      }).then(function (j) { r.id = j.id; takeCounts(r, j); draw(); fillPanel(); });
    });
  }
  function persistUpdate(r, fields) {
    enqueue(function () {
      if (!r.id) return null;      // creation failed; the reload will drop it
      return api(BASE + "/regions/" + r.id, Object.assign({ rev: rev() }, fields)).then(function (j) { takeCounts(r, j); draw(); fillPanel(); });
    });
  }
  function persistDelete(r) {
    enqueue(function () { return r.id ? api(BASE + "/regions/" + r.id + "/delete", { rev: rev() }) : null; });
  }

  function snapshot(r) {
    return { kind: r.kind, geom: clone(r.geom), layer_id: r.layer_id, name: r.name, note: r.note, color: r.color };
  }
  function pushCmd(c) {
    R.undo.push(c); if (R.undo.length > UNDO_MAX) R.undo.shift();
    R.redo.length = 0; syncToolbar();
  }
  function setFields(uid, fields) {
    var r = find(uid); if (!r) return;
    Object.keys(fields).forEach(function (k) { r[k] = fields[k]; });
    persistUpdate(r, fields);
    draw(); fillPanel();
  }
  function addRegion(snap, uid) {
    var r = Object.assign({ uid: uid || "n" + (++uidSeq), id: null, counts: null, updated_by: C.me }, clone(snap));
    R.regions.push(r);
    persistCreate(r);
    return r;
  }
  function removeRegion(uid) {
    var r = find(uid); if (!r) return;
    R.regions = R.regions.filter(function (x) { return x !== r; });
    if (R.selUid === uid) R.selUid = null;
    persistDelete(r);
    draw(); fillPanel();
  }

  function doUndo() {
    var c = R.undo.pop(); if (!c) return;
    if (c.type === "create") removeRegion(c.uid);
    else if (c.type === "delete") addRegion(c.snap, c.uid);
    else setFields(c.uid, c.before);
    R.redo.push(c); syncToolbar();
  }
  function doRedo() {
    var c = R.redo.pop(); if (!c) return;
    if (c.type === "create") addRegion(c.snap, c.uid);
    else if (c.type === "delete") removeRegion(c.uid);
    else setFields(c.uid, c.after);
    R.undo.push(c); syncToolbar();
  }

  // User-level operations
  function nextName() {
    var n = 0;
    R.regions.forEach(function (r) { var m = /^.* (\d+)$/.exec(r.name || ""); if (m && r.name === fmt(T.defName, m[1])) n = Math.max(n, +m[1]); });
    return fmt(T.defName, n + 1);
  }
  function createFromDraw(kind, geom) {
    if (!R.active && R.layers.length) R.active = R.layers[0].id;
    if (!R.active) { K.note(T.needLayer); return; }
    var snap = { kind: kind, geom: geom, layer_id: R.active, name: nextName(), note: "", color: null };
    var r = addRegion(snap);
    pushCmd({ type: "create", uid: r.uid, snap: snapshot(r) });
    R.selUid = r.uid;
    setTool("select");
    draw(); fillPanel();
  }
  function duplicateSel() {
    var r = sel(); if (!r) return;
    var b = bbox(r), d = 0.015, dx = b.x2 + d <= 1 ? d : -d, dy = b.y2 + d <= 1 ? d : -d;
    var snap = snapshot(r); snap.geom = translate(snap.geom, snap.kind, dx, dy); snap.name = fmt(T.copyName, r.name || "");
    var n = addRegion(snap);
    pushCmd({ type: "create", uid: n.uid, snap: snapshot(n) });
    R.selUid = n.uid; draw(); fillPanel();
  }
  function deleteSel() {
    var r = sel(); if (!r) return;
    pushCmd({ type: "delete", uid: r.uid, snap: snapshot(r) });
    removeRegion(r.uid);
  }
  function commitGeom(r, before) {
    var after = { kind: r.kind, geom: clone(r.geom) };
    pushCmd({ type: "update", uid: r.uid, before: before, after: after });
    persistUpdate(r, after);
  }
  function editFields(r, fields) {          // panel edits: one undo step each
    var before = {};
    Object.keys(fields).forEach(function (k) { before[k] = r[k]; });
    pushCmd({ type: "update", uid: r.uid, before: before, after: clone(fields) });
    setFields(r.uid, fields);
  }

  // tools / selection
  function select(uid) { R.selUid = uid; draw(); fillPanel(); }
  function setTool(t) {
    R.draft = null; R.tool = t; D = null; K.setBusy(false);
    vp.classList.toggle("cr-drawing", t !== "select");
    draw(); syncToolbar();
  }
  function showRegions() { if (!R.master) setMaster(true); }

  function evPlan(e) { return K.toPlan(e.clientX, e.clientY); }
  function nearFirst(d, e) {
    var S = size(), first = d.points[0], p = evPlan(e);
    return d.points.length >= 3 && Math.hypot((first[0] - p.x) * S.w, (first[1] - p.y) * S.h) * K.scale() < SNAP_PX;
  }

  function pointerDown(e) {
    if (!K.plan() || spaceDown || !editing() && R.tool !== "select") return false;
    var tool = editing() ? R.tool : "select";
    var onPin = e.target.closest && e.target.closest(".cmap-pin, .cmap-handle");
    if (tool !== "select") {
      showRegions();
      var p = evPlan(e);
      if (tool === "polygon") {
        var d = R.draft || (R.draft = { kind: "polygon", points: [] });
        if (nearFirst(d, e)) { finishPolygon(); }
        else {
          var q = snapPt(p), last = d.points[d.points.length - 1], S = size();
          // The second click of a double-click lands on the last point: not a new vertex.
          if (!last || Math.hypot((last[0] - q[0]) * S.w, (last[1] - q[1]) * S.h) * K.scale() > 3) d.points.push(q);
          d.cursor = q; drawDraft();
        }
      } else {
        var a = snapPt(p);
        D = tool === "stroke" || tool === "brush" ? { kind: "brush", points: [a] } : { kind: tool, a: a, b: a };
        R.draft = tool === "brush" ? { kind: "stroke", points: [a] } : { kind: tool, a: a, b: a };
        K.setBusy(true); drawDraft();
      }
      vp.setPointerCapture(e.pointerId); e.preventDefault();
      return true;
    }
    var vtx = e.target.closest && e.target.closest(".cr-vtx");
    var r = sel();
    if (vtx && r && editing()) {
      var vi = +vtx.dataset.vi;
      if (e.altKey) { deleteVertex(r, vi); e.preventDefault(); return true; }
      D = { kind: "vtx", uid: r.uid, vi: vi, before: { kind: r.kind, geom: clone(r.geom) }, moved: false,
            anchor: r.kind === "rect" ? r.geom.points[(vi + 2) % 4].slice() : null };
      K.setBusy(true); vp.setPointerCapture(e.pointerId); e.preventDefault();
      return true;
    }
    if (onPin) return false;
    var shp = e.target.closest && e.target.closest(".cr-shape");
    if (shp) {
      var uid = shp.parentNode.getAttribute("data-uid"), hit = find(uid);
      select(uid);
      if (editing() && hit) {
        D = { kind: "move", uid: uid, start: evPlan(e), before: { kind: hit.kind, geom: clone(hit.geom) }, moved: false, sx: e.clientX, sy: e.clientY };
        K.setBusy(true);
      }
      vp.setPointerCapture(e.pointerId); e.preventDefault();
      return true;
    }
    return false;
  }

  vp.addEventListener("pointermove", function (e) {
    if (R.draft && R.draft.kind === "polygon" && !D) {
      R.draft.cursor = snapPt(evPlan(e)); drawDraft(); return;
    }
    if (!D) return;
    var p = evPlan(e), r = find(D.uid), S = size();
    if (D.kind === "rect" || D.kind === "circle") { D.b = snapPt(p); R.draft.b = D.b; drawDraft(); }
    else if (D.kind === "brush") {
      var last = D.points[D.points.length - 1], q = [clamp01(p.x), clamp01(p.y)];
      if (Math.hypot((q[0] - last[0]) * S.w, (q[1] - last[1]) * S.h) * K.scale() > 3) { D.points.push(q); R.draft.points = D.points; drawDraft(); }
    } else if (D.kind === "move" && r) {
      if (!D.moved && Math.hypot(e.clientX - D.sx, e.clientY - D.sy) < 4) return;
      D.moved = true;
      var b = bbox({ kind: D.before.kind, geom: D.before.geom }), dx = p.x - D.start.x, dy = p.y - D.start.y;
      dx = Math.min(1 - b.x2, Math.max(-b.x1, dx)); dy = Math.min(1 - b.y2, Math.max(-b.y1, dy));
      r.geom = translate(D.before.geom, r.kind, dx, dy);
      draw();
    } else if (D.kind === "vtx" && r) {
      D.moved = true;
      var s = snapPt(p, r.uid);
      if (r.kind === "circle") r.geom.r = Math.min(1, Math.max(0.001, Math.hypot((s[0] - r.geom.center[0]) * S.w, (s[1] - r.geom.center[1]) * S.h) / S.w));
      else if (r.kind === "rect") r.geom.points = rectPoints(D.anchor, s);
      else r.geom.points[D.vi] = s;
      draw();
    }
  });

  function endDrag() {
    if (!D) return;
    var d = D, r = find(d.uid), S = size();
    D = null; K.setBusy(false);
    if (d.kind === "rect") {
      R.draft = null;
      if (Math.abs(d.b[0] - d.a[0]) * S.w * K.scale() > 6 && Math.abs(d.b[1] - d.a[1]) * S.h * K.scale() > 6) createFromDraw("rect", { points: rectPoints(d.a, d.b) });
      else drawDraft();
    } else if (d.kind === "circle") {
      R.draft = null;
      var rad = Math.hypot((d.b[0] - d.a[0]) * S.w, (d.b[1] - d.a[1]) * S.h) / S.w;
      if (rad * S.w * K.scale() > 6) createFromDraw("circle", { center: d.a, r: Math.min(1, rad) }); else drawDraft();
    } else if (d.kind === "brush") {
      R.draft = null;
      if (d.points.length >= 2) createFromDraw("stroke", { points: d.points, width: R.brush }); else drawDraft();
    } else if ((d.kind === "move" || d.kind === "vtx") && r && d.moved) {
      commitGeom(r, d.before); fillPanel();
    }
  }
  vp.addEventListener("pointerup", endDrag);
  vp.addEventListener("pointercancel", endDrag);

  function finishPolygon() {
    var d = R.draft; if (!d || d.kind !== "polygon") return;
    var pts = d.points.slice();
    R.draft = null;
    if (pts.length >= 3) createFromDraw("polygon", { points: pts }); else drawDraft();
  }
  // Double-click closes a polygon in progress; on a selected polygon/line it adds
  // a vertex on the edge that was clicked.
  vp.addEventListener("dblclick", function (e) {
    if (R.draft && R.draft.kind === "polygon") { finishPolygon(); e.preventDefault(); return; }
    var r = sel();
    if (!editing() || R.tool !== "select" || !r || !VTX_MIN[r.kind] || e.target.closest(".cr-ui, .cmap-pin")) return;   // (pointer capture retargets the click to the viewport, so no .cr-shape test)
    var S = size(), p = evPlan(e), pts = r.geom.points, n = pts.length, closed = r.kind === "polygon", best = -1, bd = 1e9, bq = null;
    for (var i = 0; i < (closed ? n : n - 1); i++) {
      var a = pts[i], b = pts[(i + 1) % n];
      var ax = a[0] * S.w, ay = a[1] * S.h, bx = b[0] * S.w, by = b[1] * S.h, px = p.x * S.w, py = p.y * S.h;
      var dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
      var d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d < bd) { bd = d; best = i; bq = [(ax + t * dx) / S.w, (ay + t * dy) / S.h]; }
    }
    if (best < 0 || bd * K.scale() > 12) return;
    var before = { kind: r.kind, geom: clone(r.geom) };
    r.geom.points.splice(best + 1, 0, bq);
    commitGeom(r, before); draw();
    e.preventDefault();
  });
  function deleteVertex(r, vi) {
    if (!VTX_MIN[r.kind] || r.geom.points.length <= VTX_MIN[r.kind]) { K.note(T.minVertices); return; }
    var before = { kind: r.kind, geom: clone(r.geom) };
    r.geom.points.splice(vi, 1);
    commitGeom(r, before); draw();
  }
  // Right-click on a vertex deletes it (Alt+click does too).
  svg.addEventListener("contextmenu", function (e) {
    var vtx = e.target.closest(".cr-vtx"), r = sel();
    if (!vtx || !r || !editing()) return;
    e.preventDefault(); e.stopPropagation();
    deleteVertex(r, +vtx.dataset.vi);
  });

  K.on("emptyclick", function () { if (R.selUid) select(null); });

  // keyboard
  function typing(t) { return t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable); }
  document.addEventListener("keydown", function (e) {
    if (typing(e.target) || !K.plan()) return;
    if (e.key === " " && editing()) { spaceDown = true; e.preventDefault(); return; }
    var k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") {
      if (R.draft) { R.draft = null; D = null; K.setBusy(false); drawDraft(); }
      else if (R.tool !== "select") setTool("select");
      else if (R.selUid) select(null);
      return;
    }
    if (!editing()) return;
    if (e.key === "Enter" && R.draft) { finishPolygon(); e.preventDefault(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && R.selUid && C.canDelete) { deleteSel(); e.preventDefault(); }
    else if (ctrl && k === "d") { duplicateSel(); e.preventDefault(); }
    else if (ctrl && k === "z" && !e.shiftKey) { doUndo(); e.preventDefault(); }
    else if (ctrl && (k === "y" || (k === "z" && e.shiftKey))) { doRedo(); e.preventDefault(); }
  });
  document.addEventListener("keyup", function (e) { if (e.key === " ") spaceDown = false; });
  window.addEventListener("blur", function () { spaceDown = false; });

  // loading
  function merge(list) {
    var byId = {};
    R.regions.forEach(function (r) { if (r.id) byId[r.id] = r; });
    // Regions still being created (no id yet) are not on the server's list; keep them.
    var unsaved = R.regions.filter(function (r) { return !r.id; });
    R.regions = list.map(function (n) { return Object.assign(byId[n.id] ? { uid: byId[n.id].uid } : { uid: "r" + n.id }, n); }).concat(unsaved);
    if (R.selUid && !find(R.selUid)) R.selUid = null;
  }
  function load() {
    var plan = K.plan(); if (!plan) return Promise.resolve();
    var id = plan.id;
    return api(BASE + "/" + id + "/regions").then(function (j) {
      if (!K.plan() || K.plan().id !== id) return;
      R.layers = j.layers;
      if (!R.layers.some(function (l) { return l.id === R.active; })) R.active = R.layers.length ? R.layers[0].id : 0;
      merge(j.regions); R.dirty = false;
      draw(); renderLayers(); fillPanel(); syncToolbar();
      if (K.refreshLayersUI) K.refreshLayersUI();
    }).catch(function () {});
  }
  function scheduleReload() {
    if (R.pending || D) { R.dirty = true; return; }
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(function () { if (R.pending || D) { R.dirty = true; return; } load(); }, 300);
  }
  K.on("plan", function (p) {
    R.regions = []; R.selUid = null; R.undo = []; R.redo = []; R.draft = null; D = null;
    svg.setAttribute("viewBox", "0 0 " + size().w + " " + size().h);
    draw(); fillPanel(); syncToolbar(); if (K.refreshLayersUI) K.refreshLayersUI(); load();
  });
  K.on("regions", scheduleReload);
  K.on("pins", scheduleReload);
  K.on("edit", function (on) { if (!on) { R.draft = null; D = null; K.setBusy(false); R.tool = "select"; vp.classList.remove("cr-drawing"); } draw(); syncToolbar(); });

  // toolbar
  var tools = $("cr-tools");
  function syncToolbar() {
    Array.prototype.forEach.call(tools.querySelectorAll("[data-tool]"), function (b) { b.classList.toggle("on", b.dataset.tool === R.tool); });
    $("cr-undo").disabled = !R.undo.length; $("cr-redo").disabled = !R.redo.length;
    $("cr-snap").classList.toggle("on", R.snap);
    $("cr-dup").disabled = $("cr-del").disabled = !R.selUid;
    $("cr-brush").value = Math.round(R.brush * 1000);
    var sl = $("cr-active");
    sl.innerHTML = R.layers.map(function (l) { return '<option value="' + l.id + '">' + esc(l.name) + "</option>"; }).join("");
    sl.value = String(R.active);
  }
  tools.addEventListener("click", function (e) {
    var b = e.target.closest("button"); if (!b) return;
    if (b.dataset.tool) setTool(b.dataset.tool);
    else if (b.id === "cr-undo") doUndo();
    else if (b.id === "cr-redo") doRedo();
    else if (b.id === "cr-dup") duplicateSel();
    else if (b.id === "cr-del") deleteSel();
    else if (b.id === "cr-snap") { R.snap = !R.snap; lsSet("cmap.reg.snap", R.snap ? "1" : "0"); syncToolbar(); }
  });
  $("cr-active").onchange = function () { R.active = +this.value; };
  $("cr-brush").oninput = function () { R.brush = +this.value / 1000; };

  // master toggle + layers panel
  function setMaster(on) {
    R.master = !!on; lsSet("cmap.reg.on", R.master ? "1" : "0");
    var rb = $("cmap-reg-btn");
    if (rb) rb.classList.toggle("on", R.master);
    draw(); fillPanel();
    if (K.refreshLayersUI) K.refreshLayersUI();
  }
  var regBtn = $("cmap-reg-btn");
  if (regBtn) { regBtn.onclick = function () { setMaster(!R.master); }; regBtn.classList.toggle("on", R.master); }
  var layersBtnEl = $("cmap-layers-btn");
  if (layersBtnEl) layersBtnEl.onclick = function () { $("cr-layers").classList.toggle("open"); };
  $("cr-layers-x").onclick = function () { $("cr-layers").classList.remove("open"); };

  if (K.registerLayer) {
    K.registerLayer({
      id: "regions",
      label: (K.T && K.T.layerRegions) || "Regions",
      icon: "fa-draw-polygon",
      order: 30,
      isVisible: function () { return R.master; },
      setVisible: setMaster,
      getCount: function () { return R.regions.length; },
      manageTitle: (K.T && K.T.manageRegionLayers) || "Manage region layers",
      onManage: function () { $("cr-layers").classList.add("open"); }
    });
  }

  function renderLayers() {
    var box = $("cr-layer-list");
    box.innerHTML = R.layers.map(function (l) {
      return '<div class="cr-layer" data-id="' + l.id + '">' +
        '<input type="checkbox" class="sh" title="' + esc(T.showHide) + '"' + (layerShown(l) ? " checked" : "") + '>' +
        '<input type="color" class="col" value="' + esc(l.color) + '" title="' + esc(T.colour) + '">' +
        '<span class="nm" title="' + esc(T.renameLayer) + '">' + esc(l.name) + ' <small>(' + l.used + ")</small></span>" +
        '<input type="range" class="op" min="0" max="100" value="' + Math.round(l.opacity * 100) + '" title="' + esc(T.opacity) + '">' +
        (C.canDelete ? '<button type="button" class="del" title="' + esc(T.deleteLayer) + '"><i class="fas fa-trash"></i></button>' : '') + "</div>";
    }).join("");
    syncToolbar(); fillPanelLayers();
  }
  function layerById(id) { for (var i = 0; i < R.layers.length; i++) if (R.layers[i].id === id) return R.layers[i]; return null; }
  function saveLayer(l) {
    return api(BASE + "/layers", { id: l.id, name: l.name, color: l.color, opacity: l.opacity, visible_default: l.visible_default })
      .then(function (j) { R.layers = j.layers; renderLayers(); draw(); })
      .catch(function (err) { K.note((T.saveFailed || "") + " " + err.message); load(); });
  }
  var layerBox = $("cr-layer-list");
  layerBox.addEventListener("change", function (e) {
    var row = e.target.closest(".cr-layer"); if (!row) return;
    var l = layerById(+row.dataset.id); if (!l) return;
    if (e.target.classList.contains("sh")) { hide[l.id] = !e.target.checked; lsSet("cmap.reg.hide", JSON.stringify(hide)); draw(); if (sel() && !shown(sel())) select(null); }
    else if (e.target.classList.contains("col")) { l.color = e.target.value; saveLayer(l); }
    else if (e.target.classList.contains("op")) { l.opacity = +e.target.value / 100; saveLayer(l); }
  });
  layerBox.addEventListener("input", function (e) {
    if (!e.target.classList.contains("op")) return;
    var l = layerById(+e.target.closest(".cr-layer").dataset.id);
    if (l) { l.opacity = +e.target.value / 100; draw(); }
  });
  layerBox.addEventListener("click", function (e) {
    var row = e.target.closest(".cr-layer"); if (!row) return;
    var l = layerById(+row.dataset.id); if (!l) return;
    if (e.target.closest(".del")) {
      if (!confirm(fmt(T.confirmLayer, l.name))) return;
      api(BASE + "/layers/" + l.id + "/delete", {}).then(function (j) { R.layers = j.layers; renderLayers(); draw(); })
        .catch(function (err) { K.note(err.message); });
    } else if (e.target.closest(".nm")) {
      var name = prompt(T.layerName, l.name);
      if (name && name.trim() && name.trim() !== l.name) { l.name = name.trim(); saveLayer(l); }
    }
  });
  $("cr-layer-add").onclick = function () {
    var name = prompt(T.layerName, "");
    if (!name || !name.trim()) return;
    api(BASE + "/layers", { name: name.trim(), color: PALETTE[R.layers.length % PALETTE.length], opacity: 0.25, visible_default: true })
      .then(function (j) { R.layers = j.layers; renderLayers(); })
      .catch(function (err) { K.note(err.message); });
  };

  // region panel
  var panel = $("cr-panel"), pName = $("cr-name"), pLayer = $("cr-layer"), pColor = $("cr-color"),
      pNote = $("cr-note"), pList = $("cr-cams"), pWidth = $("cr-width");
  function fillPanelLayers() {
    pLayer.innerHTML = R.layers.map(function (l) { return '<option value="' + l.id + '">' + esc(l.name) + "</option>"; }).join("");
    var r = sel(); if (r) pLayer.value = String(r.layer_id);
  }
  function fillPanel() {
    var r = sel();
    if (!r || !R.master) { panel.classList.remove("open"); return; }
    panel.classList.add("open");
    var ed = editing();
    [pName, pLayer, pColor, pNote, pWidth, $("cr-color-clear"), $("cr-pdup"), $("cr-pdel")].forEach(function (n) { n.disabled = !ed; });
    if (document.activeElement !== pName) pName.value = r.name || "";
    if (document.activeElement !== pNote) pNote.value = r.note || "";
    fillPanelLayers();
    pColor.value = colorOf(r);
    $("cr-color-state").textContent = r.color ? "" : T.layerColour;
    $("cr-width-row").style.display = r.kind === "stroke" ? "" : "none";
    if (r.kind === "stroke") pWidth.value = Math.round(r.geom.width * 1000);
    var c = r.counts;
    $("cr-count").textContent = c ? fmt(T.cnt, c.total, c.online) + (c.planned ? " · " + fmt(T.plannedN, c.planned) : "") : "…";
    pList.innerHTML = c && c.cameras.length ? c.cameras.map(function (m) {
      return '<div class="cr-cam" data-id="' + m.marker_id + '"><span class="cmap-dot st-' + esc(m.status || "missing") + '"></span><div>' +
        '<div class="nm">' + esc(m.name || "—") + '</div><div class="sub">' + esc(m.ip) + (m.channels ? " · " + esc(m.channels) : "") + "</div></div></div>";
    }).join("") : '<div class="cmap-find-empty">' + esc(T.noCams) + "</div>";
    syncToolbar();
  }
  pName.onchange = function () { var r = sel(); if (r && r.name !== pName.value.trim()) editFields(r, { name: pName.value.trim() }); };
  pNote.onchange = function () { var r = sel(); if (r && r.note !== pNote.value) editFields(r, { note: pNote.value }); };
  pLayer.onchange = function () { var r = sel(); if (r && r.layer_id !== +pLayer.value) editFields(r, { layer_id: +pLayer.value }); };
  pColor.onchange = function () { var r = sel(); if (r && r.color !== pColor.value) editFields(r, { color: pColor.value }); };
  $("cr-color-clear").onclick = function () { var r = sel(); if (r && r.color) editFields(r, { color: null }); };
  pWidth.onchange = function () {
    var r = sel(); if (!r || r.kind !== "stroke") return;
    var g = clone(r.geom); g.width = Math.max(0.001, +pWidth.value / 1000);
    editFields(r, { geom: g });
  };
  pWidth.oninput = function () { var r = sel(); if (r && r.kind === "stroke") { r.geom.width = Math.max(0.001, +pWidth.value / 1000); draw(); } };
  $("cr-pdup").onclick = duplicateSel;
  $("cr-pdel").onclick = deleteSel;
  $("cr-panel-x").onclick = function () { select(null); };
  pList.addEventListener("click", function (e) { var row = e.target.closest(".cr-cam"); if (row) K.pulse(+row.dataset.id); });

  // Already on a plan when this file ran (the page loads it first).
  if (K.plan()) { svg.setAttribute("viewBox", "0 0 " + size().w + " " + size().h); load(); }
  syncToolbar();

  // The "security" role edits but may not delete: hide the region-delete controls
  // (the delete routes already refuse it; this just removes the dead buttons).
  if (!C.canDelete) ["cr-del", "cr-pdel"].forEach(function (id) { var e = $(id); if (e) e.style.display = "none"; });

  window.CmapRegions = { pointerDown: pointerDown };
})();
