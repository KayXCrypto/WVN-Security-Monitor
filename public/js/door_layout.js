/* door_layout.js — Layout cửa từ: xem vị trí + trạng thái; (đăng nhập) upload layout PDF, gắn / kéo / sửa / xóa cửa từ.
 * Dùng:  DoorLayout.open({ lang: 'zh'|'vi'|'en' })    DoorLayout.close()    DoorLayout.setLang('vi')
 * API:   /api/doorlayout/...  (xem doorLayoutApi.js).  Chỉnh sửa cần đăng nhập: dùng window.requireLogin() và
 *        window.getAuthToken() của index.html (cùng hộp đăng nhập LDAP với popup chi tiết).
 * Tự thêm nút "🗺 Layout" vào góc phải card cửa từ (id magnetdoor-abnormal) khi tải trang.
 */
(function () {
  'use strict';

  var API = '/api/doorlayout', REFRESH_MS = 15000;

  var L10N = {
    zh: {
      title: '门磁布局图', openShort: '布局图', openBtn: '查看门磁布局图', plan: '楼层', names: '名称', fit: '适应窗口',
      online: '正常', offline: '异常', unknown: '未知', pins: '个门磁', noPlans: '尚未上传任何布局图', loadFail: '加载失败',
      edit: '编辑', done: '完成', upload: '上传PDF', rename: '改名', delMap: '删除布局', replace: '用此PDF替换当前图',
      hint: '点击地图添加门磁，拖动图标移动位置，点击图标编辑',
      addTitle: '新增门磁', editTitle: '编辑门磁', label: '名称', doorRef: '门磁编号 / IP', note: '备注', status: '状态',
      save: '保存', cancel: '取消', del: '删除', saved: '已保存', needLabel: '请输入名称',
      upTitle: '上传布局图（PDF）', file: 'PDF 文件', name: '布局名称', building: '楼栋', page: '页码', doUpload: '上传',
      uploading: '正在转换 PDF（大图需要几秒）…', uploaded: '上传成功', needFile: '请选择 PDF 文件', needName: '请输入布局名称',
      tooBig: '文件超过 50 MB', loginAgain: '登录已过期，请重新登录', noPerm: '没有编辑权限',
      confirmDelMap: '确定删除此布局及其所有门磁位置？', confirmDelPin: '确定删除此门磁？', promptRename: '新的布局名称：'
    },
    vi: {
      title: 'Layout cửa từ', openShort: 'Layout', openBtn: 'Xem layout cửa từ', plan: 'Mặt bằng', names: 'Tên', fit: 'Vừa khung',
      online: 'Bình thường', offline: 'Bất thường', unknown: 'Chưa rõ', pins: 'cửa từ', noPlans: 'Chưa có layout nào', loadFail: 'Tải thất bại',
      edit: 'Chỉnh sửa', done: 'Xong', upload: 'Tải PDF', rename: 'Đổi tên', delMap: 'Xóa layout', replace: 'Thay ảnh layout hiện tại bằng PDF này',
      hint: 'Bấm vào bản đồ để thêm cửa từ, kéo biểu tượng để di chuyển, bấm biểu tượng để sửa',
      addTitle: 'Thêm cửa từ', editTitle: 'Sửa cửa từ', label: 'Tên', doorRef: 'Mã / IP cửa từ', note: 'Ghi chú', status: 'Trạng thái',
      save: 'Lưu', cancel: 'Hủy', del: 'Xóa', saved: 'Đã lưu', needLabel: 'Vui lòng nhập tên',
      upTitle: 'Tải layout (PDF)', file: 'File PDF', name: 'Tên layout', building: 'Tòa nhà', page: 'Trang', doUpload: 'Tải lên',
      uploading: 'Đang chuyển PDF (bản vẽ lớn mất vài giây)…', uploaded: 'Đã tải lên', needFile: 'Vui lòng chọn file PDF', needName: 'Vui lòng nhập tên layout',
      tooBig: 'File vượt quá 50 MB', loginAgain: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại', noPerm: 'Không có quyền chỉnh sửa',
      confirmDelMap: 'Xóa layout này cùng toàn bộ vị trí cửa từ?', confirmDelPin: 'Xóa cửa từ này?', promptRename: 'Tên layout mới:'
    },
    en: {
      title: 'Magnetic door layout', openShort: 'Layout', openBtn: 'View magnetic door layout', plan: 'Plan', names: 'Names', fit: 'Fit',
      online: 'Normal', offline: 'Abnormal', unknown: 'Unknown', pins: 'doors', noPlans: 'No layout uploaded yet', loadFail: 'Load failed',
      edit: 'Edit', done: 'Done', upload: 'Upload PDF', rename: 'Rename', delMap: 'Delete layout', replace: 'Replace the current plan image with this PDF',
      hint: 'Click the map to add a door, drag an icon to move it, click an icon to edit',
      addTitle: 'Add door', editTitle: 'Edit door', label: 'Name', doorRef: 'Door code / IP', note: 'Note', status: 'Status',
      save: 'Save', cancel: 'Cancel', del: 'Delete', saved: 'Saved', needLabel: 'Please enter a name',
      upTitle: 'Upload layout (PDF)', file: 'PDF file', name: 'Layout name', building: 'Building', page: 'Page', doUpload: 'Upload',
      uploading: 'Converting the PDF (large plans take a few seconds)…', uploaded: 'Uploaded', needFile: 'Please choose a PDF file', needName: 'Please enter a layout name',
      tooBig: 'File is larger than 50 MB', loginAgain: 'Session expired, please log in again', noPerm: 'No permission to edit',
      confirmDelMap: 'Delete this layout and all of its door positions?', confirmDelPin: 'Delete this door?', promptRename: 'New layout name:'
    }
  };

  var DOOR_SVG = '<svg viewBox="0 0 24 24"><path fill-rule="evenodd" d="M6 3h12a1 1 0 0 1 1 1v17h2v1H3v-1h2V4a1 1 0 0 1 1-1zm1 2v15h10V5H7zm7.5 8a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"/></svg>';

  var lang = 'zh', built = false, timer = null, editMode = false, namesOn = false;
  var plans = [], plan = null, markers = [], tmp = null, byId = {}, selId = null;
  var W = 1, H = 1, view = { s: 1, tx: 0, ty: 0 }, fitS = 1, loadToken = 0;
  var el = {};

  try { lang = localStorage.getItem('lang') || 'zh'; } catch (e) { /* bỏ qua */ }

  function T() { return L10N[lang] || L10N.en; }
  function $(id) { return document.getElementById(id); }
  function mk(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }
  function key(m) { return m.id == null ? 'new' : String(m.id); }
  function noEdit() { try { return typeof NO_EDIT !== 'undefined' && !!NO_EDIT; } catch (e) { return false; } }

  /* ───────────── Gọi API ───────────── */
  function api(method, path, body, raw) {
    var headers = {};
    var tok = typeof window.getAuthToken === 'function' ? window.getAuthToken() : '';
    if (tok) headers['X-Auth-Token'] = tok;
    var opt = { method: method, headers: headers, credentials: 'same-origin' };
    if (body !== undefined) {
      if (raw) { opt.body = body; headers['Content-Type'] = 'application/pdf'; }
      else { opt.body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    }
    return fetch(API + path, opt).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; }).then(function (j) {
        if (r.status === 401) { var e = new Error('401'); e.code = 401; throw e; }
        if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  function authFailed() {
    if (typeof window.resetLogin === 'function') window.resetLogin();
    flash(T().loginAgain, 4000);
    setEdit(false);
  }
  function fail(e) {
    if (e && e.code === 401) authFailed(); else flash((e && e.message) || T().loadFail, 4000);
  }
  function requireAuth(cb) {
    if (noEdit()) { flash(T().noPerm, 3000); return; }
    if (typeof window.requireLogin === 'function') window.requireLogin(cb);
    else flash(T().noPerm, 3000);
  }
  function flash(text, ms) {
    if (!el.note) return;
    el.note.textContent = text;
    el.note.classList.add('on');
    setTimeout(function () { if (el.note.textContent === text) { el.note.textContent = ''; el.note.classList.remove('on'); } }, ms || 2500);
  }

  /* ───────────── Dựng giao diện ───────────── */
  function build() {
    if (built) return; built = true;
    var o = mk('div', 'dl-overlay'); o.id = 'dl-overlay';
    o.innerHTML =
      '<div class="dl-box">' +
        '<div class="dl-head">' +
          '<span class="dl-title" id="dl-title"></span>' +
          '<select class="dl-select" id="dl-plan"></select>' +
          '<button class="dl-btn" id="dl-names" type="button"></button>' +
          '<button class="dl-btn dl-primary" id="dl-edit" type="button"></button>' +
          '<button class="dl-btn" id="dl-upload" type="button"></button>' +
          '<button class="dl-btn" id="dl-rename" type="button" hidden></button>' +
          '<button class="dl-btn dl-danger" id="dl-delmap" type="button" hidden></button>' +
          '<div class="dl-legend" id="dl-legend"></div>' +
          '<button class="dl-close" id="dl-x" type="button" aria-label="Close">&times;</button>' +
        '</div>' +
        '<div class="dl-body">' +
          '<div class="dl-viewport" id="dl-vp"><div class="dl-stage" id="dl-stage"><img id="dl-img" alt=""><div id="dl-pins"></div></div></div>' +
          '<div class="dl-note" id="dl-note"></div>' +
          '<div class="dl-hint" id="dl-hint"></div>' +
          '<div class="dl-zoom"><button id="dl-zin" type="button">+</button><button id="dl-zout" type="button">&minus;</button><button id="dl-zfit" type="button">&#9974;</button></div>' +
          '<div class="dl-card" id="dl-card"></div>' +
          '<div class="dl-dialog" id="dl-dialog"></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(o);

    ['overlay', 'title', 'plan', 'names', 'edit', 'upload', 'rename', 'delmap', 'legend', 'x', 'vp', 'stage', 'img', 'pins', 'note', 'hint', 'zin', 'zout', 'zfit', 'card', 'dialog']
      .forEach(function (k) { el[k] = $(k === 'overlay' ? 'dl-overlay' : 'dl-' + k); });

    el.x.onclick = close;
    el.plan.onchange = function () { openPlan(Number(el.plan.value)); };
    el.names.onclick = function () { namesOn = !namesOn; el.stage.classList.toggle('dl-labels', namesOn); el.names.classList.toggle('on', namesOn); };
    el.edit.onclick = function () { if (editMode) setEdit(false); else requireAuth(function () { setEdit(true); }); };
    el.upload.onclick = function () { requireAuth(showUploadDialog); };
    el.rename.onclick = renamePlan;
    el.delmap.onclick = deletePlan;
    el.zin.onclick = function () { zoomAt(1.4, el.vp.clientWidth / 2, el.vp.clientHeight / 2); };
    el.zout.onclick = function () { zoomAt(1 / 1.4, el.vp.clientWidth / 2, el.vp.clientHeight / 2); };
    el.zfit.onclick = fit;

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !el.overlay.classList.contains('active')) return;
      if (el.dialog.classList.contains('open')) closeDialog(); else close();
    });
    window.addEventListener('resize', function () {
      if (el.overlay.classList.contains('active') && plan && view.s < fitScale()) fit();
    });

    el.vp.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = el.vp.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });

    // Một bộ xử lý chung: kéo nền = di chuyển bản đồ; bấm = chọn / thêm; kéo biểu tượng (khi chỉnh sửa) = đổi vị trí
    var down = null, moved = false;
    el.vp.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var pinEl = e.target.closest ? e.target.closest('.dl-pin') : null;
      down = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, m: pinEl ? byId[pinEl.dataset.id] : null };
      moved = false;
      try { el.vp.setPointerCapture(e.pointerId); } catch (err) { /* bỏ qua */ }
    });
    el.vp.addEventListener('pointermove', function (e) {
      if (!down) return;
      var dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 4) { moved = true; el.vp.classList.add('drag'); }
      if (!moved) return;
      if (down.m && editMode) {
        var p = toNorm(e.clientX, e.clientY);
        down.m.x = p.x; down.m.y = p.y;
        if (down.m._el) { down.m._el.style.left = (p.x * W) + 'px'; down.m._el.style.top = (p.y * H) + 'px'; }
      } else {
        view.tx = down.tx + dx; view.ty = down.ty + dy; applyView();
      }
    });
    el.vp.addEventListener('pointerup', function (e) {
      var d = down, wasMoved = moved;
      down = null; el.vp.classList.remove('drag');
      if (!d) return;
      if (wasMoved) {
        if (d.m && editMode && d.m.id != null) saveMarker(d.m, null, true);   // kéo xong -> lưu vị trí mới
        return;
      }
      if (d.m) { select(key(d.m)); return; }
      if (editMode && plan) { var p = toNorm(e.clientX, e.clientY); addTemp(p.x, p.y); }
      else select(null);
    });

    labels();
  }

  function toNorm(cx, cy) {
    var r = el.vp.getBoundingClientRect();
    var x = (cx - r.left - view.tx) / view.s / W, y = (cy - r.top - view.ty) / view.s / H;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  }

  function labels() {
    if (!built) return;
    var t = T();
    el.title.textContent = t.title;
    el.names.textContent = t.names;
    el.upload.textContent = '⬆ ' + t.upload;
    el.rename.textContent = t.rename;
    el.delmap.textContent = t.delMap;
    el.zfit.title = t.fit;
    el.hint.textContent = editMode ? t.hint : '';
    el.edit.textContent = editMode ? '✔ ' + t.done : '✎ ' + t.edit;
    var hide = noEdit();
    el.edit.hidden = hide; el.upload.hidden = hide;
    renderLegend();
    if (selId && byId[selId]) showCard(byId[selId]);
  }

  /* ───────────── Khung nhìn (zoom / pan) ───────────── */
  function fitScale() { return Math.min(el.vp.clientWidth / W, el.vp.clientHeight / H) * 0.97; }
  function applyView() {
    el.stage.style.transform = 'translate(' + view.tx + 'px,' + view.ty + 'px) scale(' + view.s + ')';
    el.stage.style.setProperty('--inv', 1 / view.s);
  }
  function fit() {
    fitS = fitScale(); view.s = fitS;
    view.tx = (el.vp.clientWidth - W * view.s) / 2; view.ty = (el.vp.clientHeight - H * view.s) / 2;
    applyView();
  }
  function zoomAt(f, cx, cy) {
    var ns = Math.min(Math.max(view.s * f, fitS * 0.4), 14);
    view.tx = cx - (cx - view.tx) * ns / view.s; view.ty = cy - (cy - view.ty) * ns / view.s; view.s = ns;
    applyView();
  }

  /* ───────────── Vẽ cửa từ ───────────── */
  function drawAll() {
    el.pins.innerHTML = ''; byId = {};
    var list = markers.slice();
    if (tmp) list.push(tmp);
    list.forEach(function (m) {
      var k = key(m);
      byId[k] = m;
      var p = mk('div', 'dl-pin st-' + (m.status || 'unknown') + (m.id == null ? ' tmp' : '') + (k === selId ? ' sel' : ''));
      p.dataset.id = k;
      p.innerHTML = DOOR_SVG;
      p.style.left = (m.x * W) + 'px'; p.style.top = (m.y * H) + 'px';
      p.appendChild(mk('span', 'lbl', m.label || m.door_ref || '?'));
      el.pins.appendChild(p);
      m._el = p;
    });
    if (selId && !byId[selId]) { selId = null; el.card.classList.remove('open'); }
    renderLegend();
    applyView();
  }

  function renderLegend() {
    if (!el.legend) return;
    var t = T(), n = { online: 0, offline: 0, unknown: 0 };
    markers.forEach(function (m) { n[m.status || 'unknown']++; });
    el.legend.innerHTML = '';
    [['online', t.online], ['offline', t.offline], ['unknown', t.unknown]].forEach(function (it) {
      var chip = mk('span', 'dl-lg');
      var ico = mk('span', 'dl-lg-ico st-' + it[0]); ico.innerHTML = DOOR_SVG;
      chip.appendChild(ico);
      chip.appendChild(mk('span', null, it[1] + ' ' + n[it[0]]));
      el.legend.appendChild(chip);
    });
  }

  /* ───────────── Chọn + thẻ thông tin / form sửa ───────────── */
  function select(k) {
    if (selId && byId[selId] && byId[selId]._el) byId[selId]._el.classList.remove('sel');
    selId = k;
    var m = k ? byId[k] : null;
    if (!m) { el.card.classList.remove('open'); return; }
    m._el.classList.add('sel');
    showCard(m);
  }

  function field(labelText, input) {
    var row = mk('div', 'dl-field');
    row.appendChild(mk('label', null, labelText));
    row.appendChild(input);
    return row;
  }

  function showCard(m) {
    var t = T();
    el.card.innerHTML = '';
    var x = mk('button', 'x', '×'); x.type = 'button';
    x.onclick = function () { if (m.id == null) { tmp = null; drawAll(); } select(null); };
    el.card.appendChild(x);

    if (!editMode) {                                   // chỉ xem
      el.card.appendChild(mk('h4', null, m.label || m.door_ref || '—'));
      var tb = mk('table');
      [[t.doorRef, m.door_ref], [t.status, t[m.status || 'unknown']], [t.note, m.note]].forEach(function (r) {
        var tr = mk('tr'); tr.appendChild(mk('td', null, r[0])); tr.appendChild(mk('td', null, r[1] || '—')); tb.appendChild(tr);
      });
      el.card.appendChild(tb);
      el.card.classList.add('open');
      return;
    }

    el.card.appendChild(mk('h4', null, m.id == null ? t.addTitle : t.editTitle));   // đang chỉnh sửa
    var iLabel = mk('input'); iLabel.type = 'text'; iLabel.maxLength = 100; iLabel.value = m.label || '';
    var iRef = mk('input'); iRef.type = 'text'; iRef.maxLength = 100; iRef.value = m.door_ref || '';
    var iNote = mk('textarea'); iNote.rows = 3; iNote.maxLength = 500; iNote.value = m.note || '';
    el.card.appendChild(field(t.label, iLabel));
    el.card.appendChild(field(t.doorRef, iRef));
    el.card.appendChild(field(t.note, iNote));

    var row = mk('div', 'dl-actions');
    var bSave = mk('button', 'dl-btn dl-primary', t.save); bSave.type = 'button';
    bSave.onclick = function () {
      if (!iLabel.value.trim() && !iRef.value.trim()) { flash(t.needLabel); iLabel.focus(); return; }
      saveMarker(m, { label: iLabel.value, door_ref: iRef.value, note: iNote.value }, false);
    };
    row.appendChild(bSave);
    if (m.id != null) {
      var bDel = mk('button', 'dl-btn dl-danger', t.del); bDel.type = 'button';
      bDel.onclick = function () { if (confirm(t.confirmDelPin)) deleteMarker(m); };
      row.appendChild(bDel);
    }
    var bCancel = mk('button', 'dl-btn', t.cancel); bCancel.type = 'button';
    bCancel.onclick = function () { if (m.id == null) { tmp = null; selId = null; drawAll(); } select(null); if (m.id != null) loadMarkers(); };
    row.appendChild(bCancel);
    el.card.appendChild(row);
    el.card.classList.add('open');
    setTimeout(function () { try { iLabel.focus(); } catch (e) { /* bỏ qua */ } }, 0);
  }

  /* ───────────── Thêm / lưu / xóa cửa từ ───────────── */
  function addTemp(x, y) {
    tmp = { id: null, x: x, y: y, label: '', door_ref: '', note: '', status: 'unknown' };
    selId = 'new';
    drawAll();
    showCard(tmp);
    tmp._el.classList.add('sel');
  }

  // vals = null: chỉ lưu lại vị trí (sau khi kéo); moveOnly = true
  function saveMarker(m, vals, moveOnly) {
    if (vals) { m.label = vals.label.trim(); m.door_ref = vals.door_ref.trim(); m.note = vals.note.trim(); }
    var body = { x: m.x, y: m.y, label: m.label, door_ref: m.door_ref, note: m.note };
    var p = m.id == null ? api('POST', '/' + plan.id + '/markers', body) : api('PUT', '/markers/' + m.id, body);
    return p.then(function () {
      if (!moveOnly) { tmp = null; selId = null; el.card.classList.remove('open'); flash(T().saved, 1500); }
      return loadMarkers();
    }).catch(function (e) { fail(e); loadMarkers(); });
  }

  function deleteMarker(m) {
    api('DELETE', '/markers/' + m.id).then(function () {
      selId = null; el.card.classList.remove('open');
      return loadMarkers();
    }).catch(fail);
  }

  /* ───────────── Dữ liệu ───────────── */
  function fillSelect() {
    el.plan.innerHTML = '';
    var lastB = null, grp = null;
    plans.forEach(function (p) {
      var b = p.building || '';
      if (b !== lastB || !grp) {
        lastB = b;
        if (b) { grp = mk('optgroup'); grp.label = b; el.plan.appendChild(grp); } else grp = null;
      }
      var op = mk('option', null, p.name + ' (' + p.pins + ')'); op.value = p.id;
      (grp || el.plan).appendChild(op);
    });
    if (plan) el.plan.value = plan.id;
    var has = !!plan;
    el.rename.hidden = !(editMode && has); el.delmap.hidden = !(editMode && has);
  }

  function loadPlans(selectId) {
    return api('GET', '/maps').then(function (j) {
      plans = j.maps || [];
      if (!plans.length) {
        plan = null; markers = []; fillSelect();
        el.stage.style.display = 'none';
        el.note.textContent = T().noPlans; el.note.classList.add('on');
        return;
      }
      el.note.textContent = ''; el.note.classList.remove('on');
      el.stage.style.display = '';
      var want = plans.filter(function (p) { return p.id === (selectId || (plan && plan.id)); })[0] || plans[0];
      return openPlan(want.id);
    }).catch(function (e) { el.note.textContent = T().loadFail + ': ' + e.message; el.note.classList.add('on'); });
  }

  function openPlan(id) {
    var p = plans.filter(function (x) { return x.id === id; })[0];
    if (!p) return Promise.resolve();
    plan = p; selId = null; tmp = null; el.card.classList.remove('open');
    fillSelect();
    W = p.width; H = p.height;
    el.stage.style.width = W + 'px'; el.stage.style.height = H + 'px';
    var token = ++loadToken;
    // Chờ ảnh tải xong; dự phòng 10 giây phòng khi trình duyệt không báo load / error
    var ready = new Promise(function (res) { el.img.onload = res; el.img.onerror = res; setTimeout(res, 10000); });
    el.img.src = API + '/' + p.id + '/image?v=' + p.version + '.' + p.image_rev;
    return Promise.all([api('GET', '/' + id + '/markers'), ready]).then(function (r) {
      if (token !== loadToken) return;
      markers = r[0].markers || [];
      drawAll(); fit();
    }).catch(function (e) { el.note.textContent = T().loadFail + ': ' + e.message; el.note.classList.add('on'); });
  }

  function loadMarkers() {
    if (!plan) return Promise.resolve();
    var pid = plan.id;
    return api('GET', '/' + pid + '/markers').then(function (j) {
      if (!plan || plan.id !== pid) return;
      markers = j.markers || [];
      var cur = plans.filter(function (p) { return p.id === pid; })[0];
      if (cur) cur.pins = markers.length;
      fillSelect();
      drawAll();
      if (selId && byId[selId]) { if (!editMode) showCard(byId[selId]); byId[selId]._el.classList.add('sel'); }
    }).catch(function () { /* giữ dữ liệu cũ */ });
  }

  /* ───────────── Chế độ chỉnh sửa ───────────── */
  function setEdit(flag) {
    editMode = !!flag;
    el.overlay.classList.toggle('dl-editing', editMode);
    tmp = null; selId = null; el.card.classList.remove('open');
    labels(); fillSelect();
    if (plan) { drawAll(); if (!editMode) loadMarkers(); }
  }

  function renamePlan() {
    if (!plan) return;
    var name = window.prompt(T().promptRename, plan.name);
    if (!name || !name.trim()) return;
    api('PATCH', '/' + plan.id, { name: name.trim(), building: plan.building || '' })
      .then(function () { return loadPlans(plan.id); }).catch(fail);
  }

  function deletePlan() {
    if (!plan || !confirm(T().confirmDelMap)) return;
    api('DELETE', '/' + plan.id).then(function () { plan = null; return loadPlans(); }).catch(fail);
  }

  /* ───────────── Hộp thoại upload PDF ───────────── */
  function closeDialog() { el.dialog.classList.remove('open'); el.dialog.innerHTML = ''; }

  function showUploadDialog() {
    var t = T();
    el.dialog.innerHTML = '';
    var box = mk('div', 'dl-dialog-box');
    box.appendChild(mk('h3', null, t.upTitle));

    var iFile = mk('input'); iFile.type = 'file'; iFile.accept = 'application/pdf,.pdf';
    var iName = mk('input'); iName.type = 'text'; iName.maxLength = 100;
    var iBuilding = mk('input'); iBuilding.type = 'text'; iBuilding.maxLength = 100; iBuilding.value = plan ? (plan.building || '') : '';
    var iPage = mk('input'); iPage.type = 'number'; iPage.min = 1; iPage.max = 999; iPage.value = 1;
    box.appendChild(field(t.file, iFile));
    box.appendChild(field(t.name, iName));
    box.appendChild(field(t.building, iBuilding));
    box.appendChild(field(t.page, iPage));

    var cb = null;
    if (plan) {
      var wrap = mk('label', 'dl-check');
      cb = mk('input'); cb.type = 'checkbox';
      wrap.appendChild(cb); wrap.appendChild(document.createTextNode(' ' + t.replace + ' (' + plan.name + ')'));
      box.appendChild(wrap);
    }
    var msg = mk('div', 'dl-msg');
    box.appendChild(msg);

    iFile.onchange = function () {                      // gợi ý tên layout theo tên file
      if (iFile.files[0] && !iName.value) iName.value = iFile.files[0].name.replace(/\.pdf$/i, '');
    };

    var row = mk('div', 'dl-actions');
    var bGo = mk('button', 'dl-btn dl-primary', t.doUpload); bGo.type = 'button';
    var bNo = mk('button', 'dl-btn', t.cancel); bNo.type = 'button';
    bNo.onclick = closeDialog;
    bGo.onclick = function () {
      var f = iFile.files[0], replace = !!(cb && cb.checked);
      msg.className = 'dl-msg err';
      if (!f) { msg.textContent = t.needFile; return; }
      if (f.size > 50 * 1024 * 1024) { msg.textContent = t.tooBig; return; }
      if (!replace && !iName.value.trim()) { msg.textContent = t.needName; return; }

      var q = 'page=' + (parseInt(iPage.value, 10) || 1);
      q += replace ? '&replace=' + plan.id
                   : '&name=' + encodeURIComponent(iName.value.trim()) + '&building=' + encodeURIComponent(iBuilding.value.trim());
      bGo.disabled = true; bNo.disabled = true;
      msg.className = 'dl-msg'; msg.textContent = t.uploading;
      api('POST', '/upload?' + q, f, true).then(function (j) {
        closeDialog();
        flash(t.uploaded, 2000);
        return loadPlans(j.id);
      }).catch(function (e) {
        bGo.disabled = false; bNo.disabled = false;
        if (e && e.code === 401) { closeDialog(); authFailed(); return; }
        msg.className = 'dl-msg err'; msg.textContent = (e && e.message) || t.loadFail;
      });
    };
    row.appendChild(bGo); row.appendChild(bNo);
    box.appendChild(row);
    el.dialog.appendChild(box);
    el.dialog.classList.add('open');
  }

  /* ───────────── Mở / đóng ───────────── */
  function open(opts) {
    opts = opts || {};
    if (typeof hideTopTools === 'function') {
        hideTopTools();
    }
    if (opts.lang) lang = opts.lang;
    build(); labels();
    el.overlay.classList.add('active');
    editMode = false; el.overlay.classList.remove('dl-editing'); labels();
    plan = null; markers = []; tmp = null; selId = null;
    el.card.classList.remove('open'); closeDialog();
    el.stage.style.display = 'none';
    loadPlans();
    clearInterval(timer);
    timer = setInterval(function () { if (!editMode) loadMarkers(); }, REFRESH_MS);   // cập nhật trạng thái định kỳ
  }

  function close() {
    if (!built) return;
    if (typeof showTopTools === 'function') {
        showTopTools();
    }
    editMode = false; tmp = null;
    el.overlay.classList.remove('active'); el.overlay.classList.remove('dl-editing');
    closeDialog();
    clearInterval(timer); timer = null;
    el.img.removeAttribute('src');
    if (typeof window.resetLogin === 'function') window.resetLogin();   // đóng popup = đăng xuất (giống popup chi tiết)
  }

  function setLang(l) { lang = l; if (built) { labels(); fillSelect(); } updateOpenBtn(); }

  /* ───────────── Nút mở trên card cửa từ ───────────── */
  function updateOpenBtn() {
    var b = document.querySelector('.dl-open-btn');
    if (b) { b.textContent = '🗺 ' + T().openShort; b.title = T().openBtn; }
  }
  function injectOpenButton() {
    var ab = $('magnetdoor-abnormal');
    var card = ab && ab.closest ? ab.closest('.card') : null;
    if (!card || card.querySelector('.dl-open-btn')) return;
    var b = mk('button', 'dl-open-btn'); b.type = 'button';
    b.onclick = function (e) { e.stopPropagation(); open({ lang: lang }); };
    card.appendChild(b);
    updateOpenBtn();
  }

  function init() { injectOpenButton(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.DoorLayout = { open: open, close: close, setLang: setLang };
})();