/* layout3d.js — Dựng mô hình 3D từ ảnh mặt bằng camera (chạy trong overlay Camera Layout).
 *
 * Cách làm (hoàn toàn trên trình duyệt, không cần file CAD):
 *   1. Quét ảnh mặt bằng theo dải ngang (không nạp cả ảnh vào RAM một lần), phân loại điểm ảnh:
 *        - nét xanh lá + gạch hồng  -> tường / vách        (đùn lên thành khối 3D)
 *        - ô vuông đỏ rỗng          -> cột bê tông         (đùn lên thành cột)
 *   2. Làm sạch bằng phép đóng/mở hình thái học, bỏ nét mảnh (băng chuyền, đường kích thước),
 *      rồi tách thành các hình chữ nhật -> InstancedMesh.
 *   3. Tỉ lệ mét/pixel lấy từ khoảng cách giữa các cột (mặc định nhịp cột = config.bayMeters).
 *   4. Sàn = chính ảnh mặt bằng làm texture. Camera = mô hình nhỏ gắn trần, hướng theo
 *      direction / fov / view_range của ghim 2D, màu theo trạng thái (cùng bảng màu 2D).
 *
 * Dùng:  const v = create(hostElement, { onSelect(id), onNote(text), getLang() });
 *        await v.load(plan, imgElement, markers, selId, namesOn);  v.show();
 */
import * as THREE from 'three';
import { OrbitControls } from '/vendor/three/OrbitControls.js';

export const config = {
  wallH: 5.5,          // chiều cao tường / cột (m)
  lowWallH: 1.2,       // chiều cao tường ở chế độ "Thấp"
  blockH: 2.0,         // chiều cao khối đặc (máy, thiết bị) (m)
  camH: 4.6,           // độ cao lắp camera (m)
  bayMeters: 9,        // khoảng cách thực giữa 2 cột liền kề theo phương ngang (m) -> suy ra tỉ lệ
  fallbackWidthM: 195, // chiều rộng thực của mặt bằng (m) nếu không đo được cột
  texMax: 6144,        // cạnh dài tối đa của texture sàn (px)
  gridCells: 2000      // số ô lưới phân tích theo chiều ngang
};

var DICT = {
  vi: { reset: 'Góc nhìn chung', top: 'Nhìn từ trên', walls: 'Tường', full: 'Cao', low: 'Thấp', off: 'Ẩn', cones: 'Vùng nhìn', pov: 'Xem từ camera', exitPov: 'Thoát góc nhìn camera',
        hint: 'Chuột trái: xoay · Chuột phải: dời · Lăn: zoom · Click camera để xem chi tiết', building: 'Đang dựng mô hình 3D…', fail: 'Không dựng được 3D: ',
        stats: '{n} camera · {w} tường · {c} cột · {s} m/px' },
  en: { reset: 'Overview', top: 'Top view', walls: 'Walls', full: 'Full', low: 'Low', off: 'Hidden', cones: 'Coverage', pov: 'Camera view', exitPov: 'Exit camera view',
        hint: 'Left drag: orbit · Right drag: pan · Wheel: zoom · Click a camera for details', building: 'Building 3D model…', fail: 'Could not build 3D: ',
        stats: '{n} cameras · {w} walls · {c} columns · {s} m/px' },
  zh: { reset: '总览', top: '俯视', walls: '墙体', full: '高', low: '矮', off: '隐藏', cones: '视野', pov: '摄像头视角', exitPov: '退出摄像头视角',
        hint: '左键旋转 · 右键平移 · 滚轮缩放 · 点击摄像头查看详情', building: '正在生成 3D 模型…', fail: '无法生成 3D：',
        stats: '{n} 台摄像头 · {w} 面墙 · {c} 根柱 · {s} 米/像素' }
};

/* ───────────────────────── 1. Phân tích ảnh mặt bằng ───────────────────────── */

function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

function dil3(a, w, h) {
  var t = new Uint8Array(w * h), o = new Uint8Array(w * h), x, y, i;
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; t[i] = a[i] | (x > 0 ? a[i - 1] : 0) | (x < w - 1 ? a[i + 1] : 0); }
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; o[i] = t[i] | (y > 0 ? t[i - w] : 0) | (y < h - 1 ? t[i + w] : 0); }
  return o;
}
function ero3(a, w, h) {
  var t = new Uint8Array(w * h), o = new Uint8Array(w * h), x, y, i;
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; t[i] = a[i] & (x > 0 ? a[i - 1] : 0) & (x < w - 1 ? a[i + 1] : 0); }
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) { i = y * w + x; o[i] = t[i] & (y > 0 ? t[i - w] : 0) & (y < h - 1 ? t[i + w] : 0); }
  return o;
}
/* Gán nhãn thành phần liên thông (8 hướng). Trả về { lab, n, boxes[] } với boxes[k] = {x0,y0,x1,y1,area} */
function components(mask, w, h) {
  var lab = new Int32Array(w * h), boxes = [null], n = 0, stack = new Int32Array(w * h), i, sp, p, x, y, b, dx, dy, nx, ny, q;
  for (i = 0; i < w * h; i++) {
    if (!mask[i] || lab[i]) continue;
    n++; b = { x0: w, y0: h, x1: -1, y1: -1, area: 0 }; boxes.push(b);
    sp = 0; stack[sp++] = i; lab[i] = n;
    while (sp) {
      p = stack[--sp]; x = p % w; y = (p / w) | 0; b.area++;
      if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      for (dy = -1; dy <= 1; dy++) for (dx = -1; dx <= 1; dx++) {
        nx = x + dx; ny = y + dy; if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        q = ny * w + nx; if (mask[q] && !lab[q]) { lab[q] = n; stack[sp++] = q; }
      }
    }
  }
  return { lab: lab, n: n, boxes: boxes };
}
/* Tách mặt nạ nhị phân thành các hình chữ nhật (tham lam, theo hàng) */
function toRects(mask, w, h) {
  var used = new Uint8Array(w * h), out = [], x, y, i, rw, rh, j, k, yy, ok;
  for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
    i = y * w + x; if (!mask[i] || used[i]) continue;
    rw = 1; while (x + rw < w && mask[i + rw] && !used[i + rw]) rw++;
    rh = 1; ok = true;
    while (ok && y + rh < h) {
      j = (y + rh) * w + x;
      for (k = 0; k < rw; k++) if (!mask[j + k] || used[j + k]) { ok = false; break; }
      if (ok) rh++;
    }
    for (yy = 0; yy < rh; yy++) for (k = 0; k < rw; k++) used[(y + yy) * w + x + k] = 1;
    out.push([x, y, rw, rh]);
  }
  return out;
}

async function analyze(img, progress, size) {
  var nw = img.naturalWidth || (size && size.w) || img.width, nh = img.naturalHeight || (size && size.h) || img.height;
  if (!nw || !nh) throw new Error('image not loaded');
  var S = Math.max(1, Math.round(nw / config.gridCells));
  var GW = Math.floor(nw / S), GH = Math.floor(nh / S);
  var wallCnt = new Uint16Array(GW * GH), redCnt = new Uint16Array(GW * GH);
  var STRIP = S * 32, cv = document.createElement('canvas');
  cv.width = GW * S; cv.height = STRIP;
  var cx = cv.getContext('2d', { willReadFrequently: true });
  var total = GH * S, y0, h, d, y, x, p, r, g, b, row, gx;

  for (y0 = 0; y0 < total; y0 += STRIP) {
    h = Math.min(STRIP, total - y0);
    cx.clearRect(0, 0, cv.width, STRIP);
    cx.drawImage(img, 0, y0, cv.width, h, 0, 0, cv.width, h);
    d = cx.getImageData(0, 0, cv.width, h).data;
    for (y = 0; y < h; y++) {
      row = (((y0 + y) / S) | 0) * GW; p = y * cv.width * 4;
      for (x = 0; x < cv.width; x++, p += 4) {
        r = d[p]; g = d[p + 1]; b = d[p + 2];
        gx = (x / S) | 0;
        if (g > 170 && r < 110 && b < 110) wallCnt[row + gx]++;                                   // xanh lá
        else if (r > 200 && g > 85 && g < 170 && b > 140 && b < 235 && r - g > 60) wallCnt[row + gx]++; // gạch hồng
        else if (r > 190 && g < 90 && b < 90) redCnt[row + gx]++;                                  // đỏ
      }
    }
    progress && progress(0.75 * (y0 + h) / total);
    await tick();
  }

  /* ── Tường: ngưỡng -> đóng -> mở -> bỏ mảnh nhỏ ── */
  var wallMask = new Uint8Array(GW * GH), i, thr = 0.18 * S * S;
  for (i = 0; i < wallMask.length; i++) wallMask[i] = wallCnt[i] >= thr ? 1 : 0;
  wallMask = ero3(dil3(wallMask, GW, GH), GW, GH);   // đóng (lấp khe hatch)
  wallMask = dil3(ero3(wallMask, GW, GH), GW, GH);   // mở  (bỏ nét mảnh < 3 ô)
  progress && progress(0.82); await tick();
  var cc = components(wallMask, GW, GH);
  var keep = new Uint8Array(GW * GH);
  for (i = 0; i < keep.length; i++) { var L = wallMask[i] ? cc.lab[i] : 0; if (L && cc.boxes[L].area >= 60) keep[i] = 1; }
  var rects = toRects(keep, GW, GH), walls = [], k, rc;
  for (k = 0; k < rects.length && walls.length < 30000; k++) {
    rc = rects[k]; if (rc[2] * rc[3] < 4) continue;
    walls.push({ x: rc[0] * S, y: rc[1] * S, w: rc[2] * S, h: rc[3] * S, block: Math.min(rc[2], rc[3]) >= 7 });
  }
  progress && progress(0.9); await tick();

  /* ── Cột: ô vuông đỏ rỗng ── */
  var redMask = new Uint8Array(GW * GH); thr = 0.25 * S * S;
  for (i = 0; i < redMask.length; i++) redMask[i] = redCnt[i] >= thr ? 1 : 0;
  var rcmp = components(redMask, GW, GH), exp = 0.0046 * GW, cols = [], bx, bw, bh;
  for (k = 1; k <= rcmp.n; k++) {
    bx = rcmp.boxes[k]; bw = bx.x1 - bx.x0 + 1; bh = bx.y1 - bx.y0 + 1;
    if (bw < exp * 0.55 || bw > exp * 1.6 || bh < exp * 0.55 || bh > exp * 1.6) continue;
    if (bw / bh < 0.75 || bw / bh > 1.33) continue;
    var fill = bx.area / (bw * bh); if (fill < 0.2 || fill > 0.8) continue;
    cols.push({ x: (bx.x0 + bx.x1 + 1) / 2 * S, y: (bx.y0 + bx.y1 + 1) / 2 * S, s: (bw + bh) / 2 * S });
  }

  /* ── Tỉ lệ: khoảng cách ngang thường gặp giữa các cột = config.bayMeters ── */
  var gaps = [], byRow = {};
  cols.forEach(function (c) { var key = Math.round(c.y / (S * 3)); (byRow[key] = byRow[key] || []).push(c.x); });
  Object.keys(byRow).forEach(function (key) {
    var xs = byRow[key].sort(function (a, b) { return a - b; });
    for (var j = 1; j < xs.length; j++) { var gp = xs[j] - xs[j - 1]; if (gp > nw * 0.02 && gp < nw * 0.07) gaps.push(gp); }
  });
  var mpp, measured = false;
  if (gaps.length >= 6) { gaps.sort(function (a, b) { return a - b; }); mpp = config.bayMeters / gaps[gaps.length >> 1]; measured = true; }
  else mpp = config.fallbackWidthM / nw;

  progress && progress(1);
  return { nw: nw, nh: nh, S: S, mpp: mpp, measured: measured, walls: walls, cols: cols };
}

var ANALYSIS_CACHE = {};

/* ───────────────────────── 2. Cảnh 3D ───────────────────────── */

var COLORS = {
  normal: 0x1e9e57, customs: 0xf5c400, offline: 0xd93025, covered: 0x1e9e57, rotated: 0x1e9e57,
  black: 0x111111, white: 0xf3f4f6, planned: 0x5b6b82, other: 0xe69b00
};
var BADGE = { offline: '#d93025', covered: '#d93025', rotated: '#f5c400', black: '#111111', white: '#9aa5b5', other: '#e69b00' };

function badgeTexture(color) {
  var c = document.createElement('canvas'); c.width = c.height = 64;
  var g = c.getContext('2d');
  g.beginPath(); g.arc(32, 32, 28, 0, Math.PI * 2); g.fillStyle = color; g.fill();
  g.lineWidth = 5; g.strokeStyle = '#fff'; g.stroke();
  g.fillStyle = color === '#f5c400' || color === '#9aa5b5' ? '#1f2d3d' : '#fff';
  g.font = 'bold 38px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('!', 32, 34);
  var t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

export function create(host, ctx) {
  var lang = (ctx.getLang && ctx.getLang()) || 'vi';
  var D = function () { return DICT[lang] || DICT.en; };

  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0xdfe6ee, 1);
  renderer.domElement.className = 'lay-3dcanvas';
  host.appendChild(renderer.domElement);

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(45, 1, 0.5, 4000);
  var controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.09; controls.screenSpacePanning = false;
  controls.maxPolarAngle = Math.PI * 0.495; controls.minDistance = 4;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8794a8, 1.0));
  var sun = new THREE.DirectionalLight(0xffffff, 0.9); sun.position.set(-80, 140, 90); scene.add(sun);

  var labelLayer = document.createElement('div'); labelLayer.className = 'lay-3dlbls'; host.appendChild(labelLayer);
  var statsEl = document.createElement('div'); statsEl.className = 'lay-3dstats'; host.appendChild(statsEl);
  var hintEl = document.createElement('div'); hintEl.className = 'lay-3dhint'; host.appendChild(hintEl);
  var bar = document.createElement('div'); bar.className = 'lay-3dbar'; host.appendChild(bar);
  function mkBtn(id, onclick) { var b = document.createElement('button'); b.type = 'button'; b.id = 'lay-3d-' + id; b.onclick = onclick; bar.appendChild(b); return b; }

  var state = {
    visible: false, raf: 0, model: null, group: null, cams: [], byId: {}, sig: '', selId: null, hoverId: null,
    namesOn: false, wallMode: 'full', cones: true, pov: null, saved: null, tween: null, plan: null,
    info: null, extent: { w: 100, h: 60, d: 150 }, token: 0, wallsMesh: null, blocksMesh: null, colsMesh: null, wallMat: null
  };
  var badgeCache = {};

  /* ── Thanh công cụ ── */
  var bReset = mkBtn('reset', function () { exitPov(); resetView(false); });
  var bTop = mkBtn('top', function () { exitPov(); resetView(true); });
  var bWalls = mkBtn('walls', function () { state.wallMode = state.wallMode === 'full' ? 'low' : (state.wallMode === 'low' ? 'off' : 'full'); applyWalls(); labels(); });
  var bCones = mkBtn('cones', function () { state.cones = !state.cones; applyCones(); labels(); });
  var bPov = mkBtn('pov', function () { if (state.pov) exitPov(); else if (state.selId && state.byId[state.selId]) enterPov(state.byId[state.selId]); });

  function labels() {
    var t = D();
    bReset.textContent = '⟲ ' + t.reset; bTop.textContent = '⬒ ' + t.top;
    bWalls.textContent = '▥ ' + t.walls + ': ' + t[state.wallMode]; bCones.textContent = '◔ ' + t.cones;
    bCones.classList.toggle('on', state.cones);
    bPov.textContent = state.pov ? '✕ ' + t.exitPov : '🎥 ' + t.pov;
    bPov.classList.toggle('on', !!state.pov);
    bPov.disabled = !state.pov && !(state.selId && state.byId[state.selId]);
    hintEl.textContent = t.hint;
    if (state.info) statsEl.textContent = t.stats.replace('{n}', state.cams.length).replace('{w}', state.info.walls.length).replace('{c}', state.info.cols.length).replace('{s}', state.info.mpp.toFixed(4));
  }

  /* ── Tiện ích ── */
  function disposeObj(o) {
    o.traverse(function (n) {
      if (n.geometry) n.geometry.dispose();
      if (n.material) { (Array.isArray(n.material) ? n.material : [n.material]).forEach(function (m) { if (m.map && m.map !== null && !m.userData.keepMap) m.map.dispose(); m.dispose(); }); }
    });
  }
  function wx(m) { return (m.x - 0.5) * state.model.Wm; }
  function wz(m) { return (m.y - 0.5) * state.model.Hm; }
  function dirRad(m) { return ((m.direction || 0) * Math.PI) / 180; }
  function rangeM(m) { return Math.max(3, (m.view_range || 0.05) * state.model.Wm); }
  function pitchOf(m) { return Math.atan2(config.camH - 1.5, 0.55 * rangeM(m)); }
  function getBadge(color) { return badgeCache[color] || (badgeCache[color] = badgeTexture(color)); }

  /* ── Sàn, tường, cột ── */
  function buildFloorTexture(img) {
    var maxTex = Math.min(renderer.capabilities.maxTextureSize || 4096, config.texMax);
    var nw = img.naturalWidth || img.width, nh = img.naturalHeight || img.height;
    var sc = Math.min(1, maxTex / Math.max(nw, nh));
    var cv = document.createElement('canvas'); cv.width = Math.round(nw * sc); cv.height = Math.round(nh * sc);
    var g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, cv.width, cv.height);
    var tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter;
    return tex;
  }
  function instanced(list, geoBox, material, fnDims) {
    var mesh = new THREE.InstancedMesh(geoBox, material, Math.max(1, list.length)), mtx = new THREE.Matrix4(), q = new THREE.Quaternion(), pos = new THREE.Vector3(), sc = new THREE.Vector3();
    list.forEach(function (it, i) { var d = fnDims(it); pos.set(d[0], d[4] / 2, d[1]); sc.set(d[2], d[4], d[3]); mtx.compose(pos, q, sc); mesh.setMatrixAt(i, mtx); });
    mesh.count = list.length; mesh.instanceMatrix.needsUpdate = true; mesh.frustumCulled = false;
    return mesh;
  }
  function buildModel(info, img, plan) {
    var Wm = info.nw * info.mpp, Hm = info.nh * info.mpp, mpp = info.mpp;
    state.model = { Wm: Wm, Hm: Hm, mpp: mpp };
    var g = new THREE.Group();

    var tex = buildFloorTexture(img);
    var floorMat = new THREE.MeshBasicMaterial({ map: tex }); floorMat.userData.keepMap = false;
    var floor = new THREE.Mesh(new THREE.PlaneGeometry(Wm, Hm), floorMat);
    floor.rotation.x = -Math.PI / 2; g.add(floor);
    var slab = new THREE.Mesh(new THREE.BoxGeometry(Wm + 1.2, 0.8, Hm + 1.2), new THREE.MeshStandardMaterial({ color: 0x9aa7b8, roughness: 1 }));
    slab.position.y = -0.41; g.add(slab);

    var box = new THREE.BoxGeometry(1, 1, 1);
    var wallsOnly = info.walls.filter(function (w) { return !w.block; }), blocks = info.walls.filter(function (w) { return w.block; });
    function dims(it) {
      var w = Math.max(0.22, it.w * mpp), d = Math.max(0.22, it.h * mpp), h = it.block ? config.blockH : config.wallH;
      return [(it.x + it.w / 2 - info.nw / 2) * mpp, (it.y + it.h / 2 - info.nh / 2) * mpp, w, d, h];
    }
    state.wallMat = new THREE.MeshStandardMaterial({ color: 0xc9d3df, roughness: 0.95, transparent: true, opacity: 0.62, depthWrite: false });
    state.wallsMesh = instanced(wallsOnly, box, state.wallMat, dims); g.add(state.wallsMesh);
    state.blocksMesh = instanced(blocks, box, new THREE.MeshStandardMaterial({ color: 0x8fa1b8, roughness: 0.9 }), dims); g.add(state.blocksMesh);
    state.colsMesh = instanced(info.cols, box, new THREE.MeshStandardMaterial({ color: 0xa3afc0, roughness: 0.85 }), function (c) {
      var s = Math.max(0.5, c.s * mpp * 0.9);
      return [(c.x - info.nw / 2) * mpp, (c.y - info.nh / 2) * mpp, s, s, config.wallH];
    });
    g.add(state.colsMesh);
    return g;
  }
  function applyWalls() {
    if (!state.wallsMesh) return;
    var m = state.wallMode;
    state.wallsMesh.visible = m !== 'off';
    state.wallsMesh.scale.y = m === 'low' ? config.lowWallH / config.wallH : 1;
    state.wallMat.opacity = m === 'low' ? 0.95 : 0.62; state.wallMat.depthWrite = m === 'low';
    state.wallMat.needsUpdate = true;
    state.blocksMesh.visible = true;
  }
  function applyCones() { state.cams.forEach(function (c) { c.coneGrp.visible = state.cones; }); }

  /* ── Camera ── */
  function coneGeometry(r, fovDeg) {
    var full = fovDeg >= 359, a0 = full ? 0 : -fovDeg / 2, a1 = full ? 360 : fovDeg / 2, n = Math.max(6, Math.ceil((a1 - a0) / 5)), H = config.camH, F = 0.07;
    var pts = [], i, a;
    for (i = 0; i <= n; i++) { a = (a0 + (a1 - a0) * i / n) * Math.PI / 180; pts.push([r * Math.sin(a), -r * Math.cos(a)]); }
    var pos = [];
    function tri(a1_, a2_, a3_) { pos.push(a1_[0], a1_[1], a1_[2], a2_[0], a2_[1], a2_[2], a3_[0], a3_[1], a3_[2]); }
    var apex = [0, H, 0], ctr = [0, F, 0];
    for (i = 0; i < n; i++) {
      var p = [pts[i][0], F, pts[i][1]], q = [pts[i + 1][0], F, pts[i + 1][1]];
      tri(apex, p, q); tri(ctr, p, q);
    }
    if (!full) {
      var f = [pts[0][0], F, pts[0][1]], l = [pts[n][0], F, pts[n][1]];
      tri(apex, ctr, f); tri(apex, l, ctr);
    }
    var geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    var edge = [];
    if (full) { for (i = 0; i < n; i++) edge.push(pts[i][0], F, pts[i][1], pts[i + 1][0], F, pts[i + 1][1]); for (i = 0; i < 8; i++) edge.push(0, H, 0, pts[Math.floor(i * n / 8)][0], F, pts[Math.floor(i * n / 8)][1]); }
    else { edge.push(0, H, 0, pts[0][0], F, pts[0][1], 0, H, 0, pts[n][0], F, pts[n][1], 0, F, 0, pts[0][0], F, pts[0][1], 0, F, 0, pts[n][0], F, pts[n][1]); for (i = 0; i < n; i++) edge.push(pts[i][0], F, pts[i][1], pts[i + 1][0], F, pts[i + 1][1]); }
    var eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.Float32BufferAttribute(edge, 3));
    return { fill: geo, edge: eg };
  }
  function buildCameras(markers) {
    state.cams.forEach(function (c) { scene.remove(c.root); disposeObj(c.root); if (c.el) c.el.remove(); });
    state.cams = []; state.byId = {};
    var H = config.camH;
    markers.forEach(function (m) {
      var cat = m.cat || (m.planned ? 'planned' : 'normal'), col = COLORS[cat] !== undefined ? COLORS[cat] : COLORS.normal;
      var root = new THREE.Group(); root.position.set(wx(m), 0, wz(m));
      var opaque = m.planned ? 0.55 : 1, ghost = m.planned;

      // đường dẫn từ sàn lên camera + chấm sàn
      var lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute([0, 0.08, 0, 0, H, 0], 3));
      root.add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x6b7b92, transparent: true, opacity: 0.5 })));
      var dot = new THREE.Mesh(new THREE.CircleGeometry(0.55, 20), new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.9 }));
      dot.rotation.x = -Math.PI / 2; dot.position.y = 0.09; root.add(dot);

      // thân camera (trụ + ống kính), quay theo direction + nghiêng xuống
      var body = new THREE.Group(); body.position.y = H; body.rotation.order = 'YXZ'; body.rotation.y = -dirRad(m); body.rotation.x = -pitchOf(m);
      var stem = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.7, 8), new THREE.MeshStandardMaterial({ color: 0x5b6b82 })); stem.position.y = H + 0.45; root.add(stem);
      var cylGeo = new THREE.CylinderGeometry(0.27, 0.27, 1.0, 16); cylGeo.rotateX(Math.PI / 2);
      var bodyMat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.5, transparent: ghost, opacity: opaque });
      var cyl = new THREE.Mesh(cylGeo, bodyMat); body.add(cyl);
      var lensGeo = new THREE.CylinderGeometry(0.19, 0.19, 0.08, 16); lensGeo.rotateX(Math.PI / 2);
      var lens = new THREE.Mesh(lensGeo, new THREE.MeshStandardMaterial({ color: 0x0b0f14, roughness: 0.2, metalness: 0.4 })); lens.position.z = -0.52; body.add(lens);
      if (cat === 'covered' || cat === 'rotated') {  // vành màu giống 2D: bị che = đỏ, xoay lệch = vàng
        var ring = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.06, 8, 24), new THREE.MeshBasicMaterial({ color: cat === 'covered' ? 0xd93025 : 0xf5c400 }));
        ring.position.z = -0.1; body.add(ring);
      }
      root.add(body);

      // vùng nhìn: thể tích hình quạt + viền
      var fov = m.fov || 70, r = rangeM(m), cg = coneGeometry(r, fov);
      var coneGrp = new THREE.Group(); coneGrp.position.y = 0; coneGrp.rotation.y = -dirRad(m);
      var coneMat = new THREE.MeshBasicMaterial({ color: col === 0x111111 ? 0x333333 : col, transparent: true, opacity: ghost ? 0.06 : 0.12, side: THREE.DoubleSide, depthWrite: false });
      coneGrp.add(new THREE.Mesh(cg.fill, coneMat));
      var edgeMat = new THREE.LineBasicMaterial({ color: col === 0x111111 ? 0x333333 : col, transparent: true, opacity: ghost ? 0.3 : 0.65 });
      coneGrp.add(new THREE.LineSegments(cg.edge, edgeMat));
      root.add(coneGrp);

      // huy hiệu cảnh báo
      var badge = null;
      if (BADGE[cat] && !m.planned) {
        badge = new THREE.Sprite(new THREE.SpriteMaterial({ map: getBadge(BADGE[cat]), depthTest: false, transparent: true }));
        badge.scale.set(1.9, 1.9, 1); badge.position.y = H + 1.9; badge.renderOrder = 10; root.add(badge);
      }
      // vòng chọn
      var sel = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.45, 36), new THREE.MeshBasicMaterial({ color: 0x1f6fb2, side: THREE.DoubleSide, transparent: true, opacity: 0.95 }));
      sel.rotation.x = -Math.PI / 2; sel.position.y = 0.1; sel.visible = false; root.add(sel);

      scene.add(root);
      var c = { m: m, id: m.id, root: root, body: body, coneGrp: coneGrp, coneMat: coneMat, edgeMat: edgeMat, badge: badge, sel: sel, cat: cat,
                top: new THREE.Vector3(root.position.x, H + 0.9, root.position.z), el: null, baseOp: coneMat.opacity };
      state.cams.push(c); state.byId[m.id] = c;
    });
    applyCones(); paintSelection();
  }
  function sigOf(markers) { return markers.map(function (m) { return [m.id, m.cat, m.x, m.y, m.direction, m.fov, m.view_range, m.planned ? 1 : 0].join(','); }).join('|'); }

  function paintSelection() {
    state.cams.forEach(function (c) {
      var on = c.id === state.selId, hov = c.id === state.hoverId;
      c.sel.visible = on; c.body.scale.setScalar(on ? 1.35 : 1);
      c.coneMat.opacity = on ? 0.3 : (hov ? 0.2 : c.baseOp);
    });
  }
  function getLabel(c) {
    if (!c.el) { c.el = document.createElement('div'); c.el.className = 'lay-3dlbl'; c.el.textContent = c.m.name || c.m.ip || '?'; labelLayer.appendChild(c.el); }
    return c.el;
  }

  /* ── Góc nhìn ── */
  function fitDistance() {
    var R = Math.hypot(state.model.Wm, state.model.Hm) / 2, fv = camera.fov * Math.PI / 180, fh = 2 * Math.atan(Math.tan(fv / 2) * camera.aspect);
    return (R * 0.62) / Math.sin(Math.min(fv, fh) / 2);
  }
  function resetView(top, instant) {
    if (!state.model) return;
    var D0 = fitDistance(), el = top ? 89.5 : 48, az = 0, t = new THREE.Vector3(0, 0, 0);
    var pos = new THREE.Vector3(Math.sin(az) * Math.cos(el * Math.PI / 180), Math.sin(el * Math.PI / 180), Math.cos(az) * Math.cos(el * Math.PI / 180)).multiplyScalar(D0).add(t);
    controls.maxDistance = D0 * 2.2;
    if (instant) { state.tween = null; camera.position.copy(pos); controls.target.copy(t); controls.update(); }
    else flyTo(pos, t, 650);
  }
  function flyTo(pos, target, ms) {
    state.tween = { t0: performance.now(), ms: ms || 600, p0: camera.position.clone(), p1: pos, g0: controls.target.clone(), g1: target };
  }
  function focus(id) {
    var c = state.byId[id]; if (!c || state.pov) return;
    var t = new THREE.Vector3(c.root.position.x, 1.5, c.root.position.z);
    var off = camera.position.clone().sub(controls.target); off.y = Math.max(off.y, 1); off.setLength(34);
    if (off.y < 12) { var h = Math.hypot(off.x, off.z) || 1; off.set(off.x / h * 28, 18, off.z / h * 28); }
    flyTo(t.clone().add(off), t, 750);
  }
  function enterPov(c) {
    if (state.pov) exitPov();
    state.saved = { pos: camera.position.clone(), target: controls.target.clone(), fov: camera.fov };
    state.pov = c; controls.enabled = false; state.tween = null;
    c.body.visible = false; c.root.visible = true;
    state.cams.forEach(function (x) { x.coneGrp.visible = false; });   // bỏ vùng nhìn để không che tầm mắt camera
    var yaw = dirRad(c.m), pitch = pitchOf(c.m);
    var fwd = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    camera.position.set(c.root.position.x, config.camH - 0.1, c.root.position.z);
    camera.lookAt(camera.position.clone().add(fwd));
    povFov(c); labels();
  }
  function povFov(c) {
    var h = ((c.m.fov || 70) * Math.PI) / 180, v = 2 * Math.atan(Math.tan(Math.min(h, 2.4) / 2) / camera.aspect);
    camera.fov = Math.min(100, Math.max(25, (v * 180) / Math.PI)); camera.updateProjectionMatrix();
  }
  function exitPov() {
    if (!state.pov) return;
    state.pov.body.visible = true; state.pov = null; applyCones();
    if (state.saved) { camera.position.copy(state.saved.pos); controls.target.copy(state.saved.target); camera.fov = state.saved.fov; camera.updateProjectionMatrix(); }
    controls.enabled = true; controls.update(); labels();
  }

  /* ── Chọn / hover ── */
  function pick(clientX, clientY) {
    var r = renderer.domElement.getBoundingClientRect(), best = null, bestD = 20, v = new THREE.Vector3(), i, c, sx, sy, d;
    for (i = 0; i < state.cams.length; i++) {
      c = state.cams[i]; v.copy(c.top).project(camera); if (v.z > 1 || v.z < -1) continue;
      sx = (v.x * 0.5 + 0.5) * r.width; sy = (-v.y * 0.5 + 0.5) * r.height;
      d = Math.hypot(sx - (clientX - r.left), sy - (clientY - r.top));
      if (d < bestD) { bestD = d; best = c; }
    }
    return best;
  }
  var down = null, hoverPending = false, lastMove = null;
  renderer.domElement.addEventListener('pointerdown', function (e) { down = { x: e.clientX, y: e.clientY }; });
  renderer.domElement.addEventListener('pointerup', function (e) {
    if (!down) return; var moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5; down = null;
    if (moved || state.pov) return;
    var c = pick(e.clientX, e.clientY); ctx.onSelect && ctx.onSelect(c ? c.id : null);
  });
  renderer.domElement.addEventListener('pointermove', function (e) {
    lastMove = e; if (hoverPending || state.pov) return; hoverPending = true;
    requestAnimationFrame(function () {
      hoverPending = false; if (!lastMove || down) return;
      var c = pick(lastMove.clientX, lastMove.clientY), id = c ? c.id : null;
      renderer.domElement.style.cursor = c ? 'pointer' : '';
      if (id !== state.hoverId) { state.hoverId = id; paintSelection(); }
    });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.pov && state.visible) { e.stopPropagation(); exitPov(); } }, true);

  /* ── Vòng lặp ── */
  var tmp = new THREE.Vector3();
  function frame(now) {
    state.raf = state.visible ? requestAnimationFrame(frame) : 0;
    if (state.tween) {
      var tw = state.tween, k = Math.min(1, (now - tw.t0) / tw.ms), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      camera.position.lerpVectors(tw.p0, tw.p1, e); controls.target.lerpVectors(tw.g0, tw.g1, e);
      if (k >= 1) state.tween = null;
    }
    if (controls.enabled) controls.update();
    var s = 1 + 0.14 * Math.sin(now / 220);
    state.cams.forEach(function (c) { if (c.badge) c.badge.scale.set(1.9 * s, 1.9 * s, 1); });
    renderer.render(scene, camera);
    placeLabels();
  }
  function placeLabels() {
    var r = renderer.domElement.getBoundingClientRect();
    state.cams.forEach(function (c) {
      var show = state.namesOn || c.id === state.selId || c.id === state.hoverId;
      if (!show) { if (c.el) c.el.style.display = 'none'; return; }
      tmp.copy(c.top); tmp.y += 1.2; tmp.project(camera);
      var el = getLabel(c);
      if (tmp.z > 1) { el.style.display = 'none'; return; }
      el.style.display = 'block'; el.classList.toggle('sel', c.id === state.selId);
      el.style.transform = 'translate(-50%,-100%) translate(' + ((tmp.x * 0.5 + 0.5) * r.width) + 'px,' + ((-tmp.y * 0.5 + 0.5) * r.height) + 'px)';
    });
  }
  function resize() {
    var w = host.clientWidth, h = host.clientHeight; if (!w || !h) return;
    renderer.setSize(w, h, false); renderer.domElement.style.width = w + 'px'; renderer.domElement.style.height = h + 'px';
    camera.aspect = w / h; camera.updateProjectionMatrix(); if (state.pov) povFov(state.pov);
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(host); else window.addEventListener('resize', resize);

  /* ── API ── */
  function clearModel() {
    exitPov();
    if (state.group) { scene.remove(state.group); disposeObj(state.group); state.group = null; }
    state.cams.forEach(function (c) { scene.remove(c.root); disposeObj(c.root); if (c.el) c.el.remove(); });
    state.cams = []; state.byId = {}; state.sig = ''; state.model = null; state.info = null;
  }
  async function load(plan, img, markers, selId, namesOn) {
    var token = ++state.token, t = D();
    state.plan = plan; state.selId = selId || null; state.namesOn = !!namesOn;
    ctx.onNote && ctx.onNote(t.building + ' 0%');
    try {
      var key = plan.id + '.' + plan.version + '.' + plan.image_rev + '.' + (img.naturalWidth || 0);
      var info = ANALYSIS_CACHE[key];
      if (!info) {
        info = await analyze(img, function (p) { if (token === state.token) ctx.onNote && ctx.onNote(D().building + ' ' + Math.round(p * 100) + '%'); }, { w: plan.width, h: plan.height });
        ANALYSIS_CACHE[key] = info;
      }
      if (token !== state.token) return;
      clearModel(); resize();
      state.info = info; state.group = buildModel(info, img, plan); scene.add(state.group);
      applyWalls(); buildCameras(markers); state.sig = sigOf(markers);
      resetView(false, true);
      ctx.onNote && ctx.onNote('');
      labels();
    } catch (err) {
      ctx.onNote && ctx.onNote(D().fail + (err && err.message || err));
      throw err;
    }
  }
  function update(markers, selId) {
    if (!state.model) return;
    state.selId = selId || null;
    var s = sigOf(markers);
    if (s !== state.sig) { var povId = state.pov && state.pov.id; exitPov(); buildCameras(markers); state.sig = s; if (povId && state.byId[povId]) enterPov(state.byId[povId]); }
    else paintSelection();
    labels();
  }
  function setSelected(id) { state.selId = id || null; if (state.pov && (!id || state.pov.id !== id)) exitPov(); paintSelection(); labels(); }
  function show() {
    state.visible = true; resize();
    if (!state.raf) state.raf = requestAnimationFrame(frame);
    labels();
  }
  function hide() { state.visible = false; cancelAnimationFrame(state.raf); state.raf = 0; exitPov(); }
  function setLang(l) { lang = l; labels(); }
  function setNames(on) { state.namesOn = !!on; }
  function destroy() { hide(); clearModel(); renderer.dispose(); host.innerHTML = ''; }

  labels();
  return { load: load, update: update, setSelected: setSelected, focus: focus, show: show, hide: hide, setLang: setLang, setNames: setNames, destroy: destroy, resize: resize };
}
