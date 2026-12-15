/* layout.js — Camera Layout viewer, chạy thẳng trong dashboard (không iframe).
 * Dùng: LayoutViewer.open({ lang: 'zh'|'vi'|'en', q: '10.1.2.3' })
 *       LayoutViewer.open({ lang, locate: { ip, nvr, ch, name } })
 *       LayoutViewer.close(); LayoutViewer.setLang('vi');
 * Dữ liệu: GET /api/layout/maps, /:id/markers, /:id/image, /find?q=, /locate?ip=&nvr=&ch=&name=
 */
(function () {
  var API = '/api/layout', REFRESH_MS = 15000, SVGNS = 'http://www.w3.org/2000/svg';

  var L10N = {
    zh: {
      title: '摄像头布局图', plan: '楼层', find: '搜索摄像头：名称、IP、序号、NVR', names: '名称', online: '在线', offline: '离线', warning: '未知', missing: '无数据', planned: '规划中',
      noPlans: '尚未上传任何布局图', loadFail: '加载失败', noRes: '没有结果', ip: 'IP', ch: '通道', sw: '交换机', room: '机房', model: '型号', serial: '序列号', status: '状态', health: '画面',
      ok: '正常', pins: '个点位', fit: '适应窗口',
      picture_error: '画面异常',
      h: { offline: '离线', black: '黑屏', covered: '遮挡', frozen: '画面冻结', noir: '夜视异常', blurred: '模糊', moved: '位置移动', bright: '过亮', colour: '偏色', contrast: '对比度', noisy: '噪点', bwday: '白天黑白', suspect: '可疑', picture_error: '画面异常' }
    },
    vi: {
      title: 'Layout camera', plan: 'Mặt bằng', find: 'Tìm camera: tên, IP, serial, NVR', names: 'Tên', online: 'Online', offline: 'Offline', warning: 'Chưa rõ', missing: 'Không có dữ liệu', planned: 'Dự kiến',
      noPlans: 'Chưa có mặt bằng nào', loadFail: 'Tải thất bại', noRes: 'Không có kết quả', ip: 'IP', ch: 'Kênh', sw: 'Switch', room: 'Phòng', model: 'Model', serial: 'Serial', status: 'Trạng thái', health: 'Hình ảnh',
      ok: 'Bình thường', pins: 'camera', fit: 'Vừa khung',
      picture_error: 'Lỗi hình ảnh',
      h: { offline: 'Mất kết nối', black: 'Màn hình đen', covered: 'Bị che', frozen: 'Đứng hình', noir: 'Lỗi hồng ngoại', blurred: 'Mờ', moved: 'Bị xoay lệch', bright: 'Quá sáng', colour: 'Lệch màu', contrast: 'Tương phản', noisy: 'Nhiễu', bwday: 'Đen trắng ban ngày', suspect: 'Nghi ngờ', picture_error: 'Lỗi hình ảnh' }
    },
    en: {
      title: 'Camera layout', plan: 'Plan', find: 'Find a camera: name, IP, serial, NVR', names: 'Names', online: 'Online', offline: 'Offline', warning: 'Unknown', missing: 'No data', planned: 'Planned',
      noPlans: 'No floor plan uploaded yet', loadFail: 'Load failed', noRes: 'No results', ip: 'IP', ch: 'Channels', sw: 'Switch', room: 'Room', model: 'Model', serial: 'Serial', status: 'Status', health: 'Picture',
      ok: 'OK', pins: 'cameras', fit: 'Fit',
      picture_error: 'Picture Error',
      h: { offline: 'No connection', black: 'Black picture', covered: 'Covered', frozen: 'Frozen', noir: 'IR fault', blurred: 'Blurred', moved: 'Moved', bright: 'Too bright', colour: 'Colour cast', contrast: 'Contrast', noisy: 'Noisy', bwday: 'B/W by day', suspect: 'Suspect', picture_error: 'Picture Error' }
    }
  };

  var EXTRA = {
    zh: { pdf: '导出 PDF', pdfBusy: '正在生成 PDF（大图需要几秒）…', pdfFail: '无法生成 PDF：', next: '{0} 台摄像头异常', copyIp: '复制 IP', copied: '已复制' },
    vi: { pdf: 'Xuất PDF', pdfBusy: 'Đang tạo PDF (mặt bằng lớn mất vài giây)…', pdfFail: 'Không tạo được PDF:', next: '{0} camera lỗi', copyIp: 'Copy IP', copied: 'Đã copy' },
    en: { pdf: 'Export PDF', pdfBusy: 'Building the PDF (large plans take a few seconds)…', pdfFail: 'Could not build the PDF:', next: '{0} camera problems', copyIp: 'Copy IP', copied: 'Copied' }
  };

  Object.keys(EXTRA).forEach(function (k) {
    for (var f in EXTRA[k]) L10N[k][f] = EXTRA[k][f];
  });

  var EXTRA2 = {
    zh: { lg_normal: '正常', lg_offline: '离线', lg_covered: '遮挡', lg_customs: '海关', lg_rotated: '角度偏移', lg_black: '黑屏', lg_white: '白屏', updated: '资料更新时间' },
    vi: { lg_normal: 'Bình thường', lg_offline: 'Ngoại tuyến', lg_covered: 'Bị che', lg_customs: 'Hải quan', lg_rotated: 'Bị xoay lệch', lg_black: 'Màn hình đen', lg_white: 'Màn hình trắng', updated: 'Thời gian cập nhật' },
    en: { lg_normal: 'Normal', lg_offline: 'Offline', lg_covered: 'Covered', lg_customs: 'Customs', lg_rotated: 'Moved', lg_black: 'Black screen', lg_white: 'White screen', updated: 'Updated' }
  };

  Object.keys(EXTRA2).forEach(function (k) {
    for (var f in EXTRA2[k]) L10N[k][f] = EXTRA2[k][f];
  });

  var PDFT = {
    vi: { subject: 'Mặt bằng camera', listTitle: 'Danh sách camera', page: 'Trang', colCode: 'Mã', colName: 'Camera', colStatus: 'Trạng thái', colIp: 'IP', colChannel: 'NVR / kênh', colModel: 'Model', colSerial: 'Serial', colSwitch: 'Switch / port', colRoom: 'Phòng', colAim: 'Hướng / góc', sub: 'Xuất lúc {0} · {1} camera' },
    en: { subject: 'Camera floor plan', listTitle: 'Camera list', page: 'Page', colCode: 'Code', colName: 'Camera', colStatus: 'Status', colIp: 'IP', colChannel: 'NVR / channel', colModel: 'Model', colSerial: 'Serial', colSwitch: 'Switch / port', colRoom: 'Machine room', colAim: 'Direction / angle', sub: 'Exported {0} · {1} cameras' }
  };

  var HEALTH_BAD = {
    offline: 1,
    black: 1,
    covered: 1,
    suspect: 1,
    frozen: 1,
    noir: 1,
    picture_error: 1,
    blurred: 1,
    colour: 1,
    contrast: 1,
    noisy: 1
  };

  var HEALTH_WARN = {
    // moved: 1,
    // bright: 1,
    // bwday: 1,
  };

  var STATUSES = ['online', 'offline', 'warning', 'missing', 'planned'];

  function isCustoms(m) {
    return !m.planned && (
      m.customs === true ||
      m.customs === 1 ||
      m.customs === '1' ||
      m.customs === 'true'
    );
  }

  // Phân nhóm health -> nhóm hiển thị.
  var ROTATED_HEALTH = {
    //moved: 1
  };
  var BLACK_HEALTH = { black: 1 };
  var WHITE_HEALTH = { white: 1, bright: 1 };

  // Các nhóm được tính là camera lỗi.
  var BAD_CATS = {
    offline: 1,
    covered: 1,
    black: 1,
    white: 1,
    rotated: 1,
    picture_error: 1,
    moved: 1
  };

  function category(m) {
    if (m.planned) return 'planned';

    if (m.status === 'offline')
      return 'offline';

    const h = getHealth(m);

    var health = String(m.health || '').trim().toLowerCase();

    // Nhóm lỗi hình ảnh: Picture Error
    var PICTURE_ERROR = {
      blurred: 1,
      frozen: 1,
      colour: 1,
      contrast: 1,
      noisy: 1
    };
    if (h === 'ok' || h === 'normal' || h === 'online') {

      if (isCustoms(m))
        return 'customs';

      return 'normal';
    }

    if (['blurred', 'frozen', 'colour', 'contrast', 'noisy', 'picture_error'].includes(h)) {
      return 'picture_error';
    }

    if (PICTURE_ERROR[health] || health === 'picture_error')
      return 'picture_error';

    if (health === 'covered' || health === 'suspect')
      return 'covered';

    if (BLACK_HEALTH[health])
      return 'black';

    if (WHITE_HEALTH[health])
      return 'white';

    if (ROTATED_HEALTH[health])
      return 'rotated';

    if (isCustoms(m))
      return 'customs';

    if (m.status === 'online')
      return 'normal';

    return 'other';
  }

  var CAM_SVG =
    '<svg viewBox="0 0 24 24">' +
    '<path d="M17 10.5V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5l5 4v-11l-5 4z"/>' +
    '</svg>';

  var LG_FX = {
    off:
      '<svg class="lay-lg-fx" viewBox="0 0 20 20">' +
      '<line x1="16" y1="4" x2="4" y2="16" stroke="#7a0f08" stroke-width="3.4" stroke-linecap="round"/>' +
      '<line x1="16" y1="4" x2="4" y2="16" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>' +
      '</svg>',

    cov: '<svg class="lay-lg-fx" viewBox="0 0 20 20">' +
      [
        [17, 1.5, 3, 18.5],
        [10, 4.5, 4, 12],
        [16, 8, 10, 15.5]
      ].map(function (l) {
        return '<line x1="' + l[0] + '" y1="' + l[1] + '" x2="' + l[2] + '" y2="' + l[3] + '" stroke="rgba(0,0,0,.45)" stroke-width="2.6" stroke-linecap="round"/>' +
          '<line x1="' + l[0] + '" y1="' + l[1] + '" x2="' + l[2] + '" y2="' + l[3] + '" stroke="#fff" stroke-width="1.3" stroke-linecap="round"/>';
      }).join('') +
      '</svg>',

    rot:
      '<svg class="lay-lg-fx" viewBox="0 0 20 20">' +
      '<path d="M5.5,15.5 Q10,19.5 14.5,15.5" fill="none" stroke="rgba(0,0,0,.45)" stroke-width="2.6" stroke-linecap="round"/>' +
      '<path d="M5.5,15.5 Q10,19.5 14.5,15.5" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>' +
      '<polygon points="15.8,14.2 14.6,17.6 12.4,15.4" fill="#fff" stroke="rgba(0,0,0,.45)" stroke-width="1" stroke-linejoin="round"/>' +
      '</svg>',
    picerr:
      '<svg class="lay-lg-fx" viewBox="0 0 24 24">' +
      '<g transform="translate(12 12) scale(0.78) translate(-12 -12)">' +

      /* thân camera trắng */
      '<path d="M17 10.5V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5l5 4v-11l-5 4z" fill="#fff"/>' +

      /* ảnh bên trong camera: nền xám */
      '<rect x="4" y="7" width="11" height="10" rx="1" fill="#8a94a6"/>' +

      /* mặt trời + núi */
      '<circle cx="6.8" cy="9.8" r="1" fill="#e5e7eb"/>' +
      '<path d="M4 17 L7.6 12.6 L9.6 15 L11.4 13 L15 17 Z" fill="#e5e7eb"/>' +

      /* vết nứt zigzag chạy chéo: lõi tối, viền trắng */
      '<polyline points="12,7 9.8,10.4 11.4,11.8 8.8,14.4 10.4,15.4 9,17" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<polyline points="12,7 9.8,10.4 11.4,11.8 8.8,14.4 10.4,15.4 9,17" fill="none" stroke="#ffffff" stroke-width="0.9" stroke-linejoin="round" stroke-linecap="round"/>' +

      '</g>' +
      '</svg>'
  };

  var lang = 'zh', built = false, timer = null;
  var plans = [], plan = null, markers = [], doorMarkers = [], byId = {}, selId = null, namesOn = false;
  var doorMode = false, movingDoor = null;
  var W = 1, H = 1, view = { s: 1, tx: 0, ty: 0 }, fitS = 1, loadToken = 0;
  var updatedAt = '';
  var el = {};

  function T() {
    return L10N[lang] || L10N.en;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function mk(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function getHealth(m) {
    return String(m.health || '').trim().toLowerCase();
  }

  function getJSON(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function build() {
    if (built) return;
    built = true;

    var o = mk('div', 'lay-overlay');
    o.id = 'lay-overlay';

    o.innerHTML =
      '<div class="lay-box">' +
      '<div class="lay-head">' +
      '<span class="lay-title" id="lay-title"></span>' +
      '<div class="lay-dd" id="lay-plan">' +
      '<button type="button" class="lay-dd-btn" id="lay-plan-btn"></button>' +
      '<div class="lay-dd-list" id="lay-plan-list"></div>' +
      '</div>' +
      '<input id="lay-q" type="search" autocomplete="off">' +
      '<button class="lay-btn" id="lay-names"></button>' +
      '<button class="lay-btn" id="lay-pdf" disabled></button>' +
      '<button class="lay-btn" id="lay-upload" type="button">＋ New PDF Plan</button>' +
      '<button class="lay-btn" id="lay-door-mode" type="button" disabled>＋ Add Magnetic Door</button>' +
      '<input id="lay-pdf-file" type="file" accept="application/pdf,.pdf" hidden>' +
      '<button class="lay-btn lay-warnbtn" id="lay-next" hidden></button>' +
      '<div class="lay-legend" id="lay-legend"></div>' +
      '<span class="lay-updated" id="lay-updated"></span>' +
      '<button class="lay-close" id="lay-x" aria-label="Close">&times;</button>' +
      '</div>' +
      '<div class="lay-body">' +
      '<div class="lay-viewport" id="lay-vp">' +
      '<div class="lay-stage" id="lay-stage"><img id="lay-img" alt="">' +
      '<svg class="lay-cones" id="lay-cones"></svg><div id="lay-pins"></div></div>' +
      '</div>' +
      '<div class="lay-note" id="lay-note"></div>' +
      '<div class="lay-zoom"><button id="lay-zin">+</button><button id="lay-zout">&minus;</button><button id="lay-zfit" title="Fit">&#9974;</button></div>' +
      '<div class="lay-find" id="lay-find"></div>' +
      '<div class="lay-card" id="lay-card"></div>' +
      '</div>' +
      '</div>';

    document.body.appendChild(o);

    [
      'overlay', 'title', 'plan', 'q', 'names', 'legend', 'x',
      'vp', 'stage', 'img', 'cones', 'pins', 'note', 'zin',
      'zout', 'zfit', 'find', 'card', 'pdf', 'upload', 'door-mode', 'pdf-file', 'next', 'updated'
    ].forEach(function (k) {
      el[k] = $(k === 'overlay' ? 'lay-overlay' : 'lay-' + k);
    });

    el.planBtn = $('lay-plan-btn');
    el.planList = $('lay-plan-list');

    el.x.onclick = close;
    el.names.onclick = function () {
      namesOn = !namesOn;
      applyNames();
    };

    el.planBtn.onclick = function (e) {
      e.stopPropagation();
      el.planList.classList.toggle('open');
    };

    document.addEventListener('click', function () {
      el.planList.classList.remove('open');
    });

    el.zin.onclick = function () {
      zoomAt(1.4, el.vp.clientWidth / 2, el.vp.clientHeight / 2);
    };

    el.zout.onclick = function () {
      zoomAt(1 / 1.4, el.vp.clientWidth / 2, el.vp.clientHeight / 2);
    };

    el.zfit.onclick = function () {
      fit();
    };

    el.pdf.onclick = exportPdf;
    el.upload.onclick = function () { el['pdf-file'].value = ''; el['pdf-file'].click(); };
    el['pdf-file'].onchange = uploadNewDoorPlan;
    el['door-mode'].onclick = function () {
      if (!plan) return;
      if (doorMode) { cancelDoorPlacement(); return; }
      var run = function () {
        movingDoor = null;
        doorMode = true;
        el['door-mode'].classList.add('on');
        el['door-mode'].textContent = '✓ Chọn vị trí trên mặt bằng';
        el.vp.classList.add('lay-door-mode');
        flashNote('Chế độ thêm vị trí: nhấn vào mặt bằng để đặt cửa từ.');
      };
      if (window.requireLogin) window.requireLogin(run);
      else flashNote('Không tìm thấy chức năng đăng nhập LDAP.');
    };

    el.next.onclick = function () {
      var list = markers.filter(isBad);
      if (!list.length) return;

      badIdx = (badIdx + 1) % list.length;
      focusMarker(list[badIdx]);
    };

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && doorMode) { cancelDoorPlacement(); flashNote('Đã hủy thao tác đặt vị trí.'); return; }
      if (e.key === 'Escape' && el.overlay.classList.contains('active'))
        close();
    });

    window.addEventListener('resize', function () {
      if (el.overlay.classList.contains('active') && plan) {
        var f = fitScale();
        if (view.s < f) fit();
      }
    });

    el.vp.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = el.vp.getBoundingClientRect();
      zoomAt(
        e.deltaY < 0 ? 1.15 : 1 / 1.15,
        e.clientX - r.left,
        e.clientY - r.top
      );
    }, { passive: false });

    var drag = null, moved = false;

    el.vp.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;

      drag = {
        x: e.clientX,
        y: e.clientY,
        tx: view.tx,
        ty: view.ty
      };

      moved = false;
      el.vp.setPointerCapture(e.pointerId);
    });

    el.vp.addEventListener('pointermove', function (e) {
      if (!drag) return;

      var dx = e.clientX - drag.x;
      var dy = e.clientY - drag.y;

      if (Math.abs(dx) + Math.abs(dy) > 4) {
        moved = true;
        el.vp.classList.add('drag');
      }

      if (moved) {
        view.tx = drag.tx + dx;
        view.ty = drag.ty + dy;
        applyView();
      }
    });

    el.vp.addEventListener('pointerup', function (e) {
      var wasMoved = moved;
      drag = null;
      el.vp.classList.remove('drag');

      if (wasMoved) return;

      var r = el.vp.getBoundingClientRect();
      var mx = (e.clientX - r.left - view.tx) / view.s;
      var my = (e.clientY - r.top - view.ty) / view.s;

      // Pointer capture trên viewport có thể khiến click của button marker bị
      // retarget về viewport. Vì vậy hit-test cửa từ theo tọa độ giống camera.
      if (doorMode && plan) {
        if (movingDoor) updateDoorPosition(movingDoor, mx / W, my / H);
        else addDoorMarker(mx / W, my / H);
        return;
      }

      var doorBest = null, doorBestD = 26 / view.s;
      doorMarkers.forEach(function (m) {
        var d = Math.hypot(Number(m.x) * W - mx, Number(m.y) * H - my);
        if (d < doorBestD) {
          doorBestD = d;
          doorBest = m;
        }
      });
      if (doorBest) {
        showDoorCard(doorBest);
        return;
      }

      var best = null, bestD = 18 / view.s;

      markers.forEach(function (m) {
        var d = Math.hypot(m.x * W - mx, m.y * H - my);
        if (d < bestD) {
          bestD = d;
          best = m;
        }
      });

      select(best ? best.id : null);
    });

    var t;

    el.q.addEventListener('input', function () {
      clearTimeout(t);
      t = setTimeout(doFind, 250);
    });

    el.q.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        clearTimeout(t);
        doFind();
      }
    });

    el.q.addEventListener('focus', function () {
      if (el.find.children.length)
        el.find.classList.add('open');
    });

    el.vp.addEventListener('pointerdown', function () {
      el.find.classList.remove('open');
    });
  }

  function fitScale() {
    return Math.min(el.vp.clientWidth / W, el.vp.clientHeight / H) * 0.97;
  }

  function applyView() {
    el.stage.style.transform =
      'translate(' + view.tx + 'px,' + view.ty + 'px) scale(' + view.s + ')';

    el.stage.style.setProperty('--inv', 1 / view.s);
  }

  function fit() {
    fitS = fitScale();
    view.s = fitS;

    view.tx = (el.vp.clientWidth - W * view.s) / 2;
    view.ty = (el.vp.clientHeight - H * view.s) / 2;

    applyView();
  }

  function zoomAt(f, cx, cy) {
    var ns = Math.min(Math.max(view.s * f, fitS * 0.4), 14);

    view.tx = cx - (cx - view.tx) * ns / view.s;
    view.ty = cy - (cy - view.ty) * ns / view.s;
    view.s = ns;

    applyView();
  }

  function centerOn(m, scale) {
    view.s = Math.max(view.s, scale || 1);

    view.tx = el.vp.clientWidth / 2 - m.x * W * view.s;
    view.ty = el.vp.clientHeight / 2 - m.y * H * view.s;

    applyView();
  }

  function conePath(m) {
    var cx = m.x * W;
    var cy = m.y * H;
    var r = Math.max(1, m.view_range * W);

    if (m.fov >= 359) {
      return 'M' + (cx - r) + ',' + cy +
        ' a' + r + ',' + r + ' 0 1,0 ' + (2 * r) + ',0' +
        ' a' + r + ',' + r + ' 0 1,0 ' + (-2 * r) + ',0Z';
    }

    var a1 = (m.direction - m.fov / 2) * Math.PI / 180;
    var a2 = (m.direction + m.fov / 2) * Math.PI / 180;

    return 'M' + cx + ',' + cy +
      ' L' + (cx + r * Math.sin(a1)) + ',' + (cy - r * Math.cos(a1)) +
      ' A' + r + ',' + r + ' 0 ' + (m.fov > 180 ? 1 : 0) + ',1 ' +
      (cx + r * Math.sin(a2)) + ',' + (cy - r * Math.cos(a2)) + 'Z';
  }

  function healthProblem(m) {
    if (m.planned) return '';

    var health = String(m.health || '').trim().toLowerCase();

    if (health === 'suspect')
      health = 'covered';

    return (HEALTH_BAD[health] || HEALTH_WARN[health])
      ? health
      : '';
  }

  function stClass(m) {
    return 'st-' + (m.status || 'missing');
  }

  function drawAll() {
    el.pins.innerHTML = '';
    el.cones.innerHTML = '';

    el.cones.setAttribute('width', W);
    el.cones.setAttribute('height', H);

    byId = {};

    markers.forEach(function (m) {
      byId[m.id] = m;
      m.customs = isCustoms(m);
      m.cat = category(m);

      // Hải quan bình thường: ghim + vùng nhìn vàng.
      // Hải quan có lỗi: nền theo loại lỗi.
      var custBad = m.customs && !!BAD_CATS[m.cat];
      var yellow = m.customs && !BAD_CATS[m.cat];

      var covered = m.cat === 'covered';
      var rotated = m.cat === 'rotated';
      var h = healthProblem(m);

      var p = mk(
        'div',
        'lay-pin ' +
        stClass(m) +
        (m.planned ? ' planned' : '') +
        (h ? (HEALTH_BAD[h] ? ' hl-bad' : ' hl-warn') : '') +
        (yellow ? ' cust' : '') +
        (custBad ? ' cust-bad' : '') +
        (BAD_CATS[m.cat] ? ' blink' : '') +
        (m.cat === 'picture_error' ? ' picerr' : '') +
        (covered ? ' cov' : '') +
        (rotated ? ' rot' : '') +
        (m.cat === 'black' ? ' blk' : '') +
        (m.cat === 'white' ? ' wht' : '') +
        (m.id === selId ? ' sel' : '')
      );

      p.dataset.id = m.id;

      var fx = m.cat === 'offline'
        ? LG_FX.off
        : (m.cat === 'covered'
          ? LG_FX.cov
          : (rotated
            ? LG_FX.rot
            : (m.cat === 'picture_error' ? LG_FX.picerr : '')));

      p.innerHTML = CAM_SVG + fx.replace('lay-lg-fx', 'lay-pin-fx');

      p.style.left = (m.x * W) + 'px';
      p.style.top = (m.y * H) + 'px';

      // Tên camera hiển thị bên ngoài icon.
      p.appendChild(mk('span', 'lbl', m.name || m.ip || '?'));

      el.pins.appendChild(p);
      m._el = p;

      var c = document.createElementNS(SVGNS, 'path');

      c.setAttribute('d', conePath(m));

      c.setAttribute(
        'class',
        'lay-cone ' +
        stClass(m) +
        (yellow ? ' cust' : '') +
        (m.cat === 'black' ? ' blk' : '') +
        (m.cat === 'picture_error' ? ' picerr' : '') +
        (m.cat === 'white' ? ' wht' : '') +
        (m.id === selId ? ' sel' : '') +
        (m.planned ? ' planned' : '')
      );

      el.cones.appendChild(c);
    });

    if (selId && !byId[selId])
      select(null);

    if (plan) {
      var problems = markers.filter(isBad).length;

      plan.not_online = problems;

      var pe = plans.filter(function (x) {
        return x.id === plan.id;
      })[0];

      if (pe) pe.not_online = problems;

      fillPlanSelect();
    }

    renderLegend();
    updateNext();
  }

  function applyNames() {
    el.stage.classList.toggle('lay-labels', namesOn);
    el.names.classList.toggle('on', namesOn);
  }

  function renderLegend() {
    var t = T();

    var n = {
      normal: 0,
      customs: 0,
      offline: 0,
      covered: 0,
      rotated: 0,
      black: 0,
      white: 0,
      picture_error: 0
    };

    var hq = {};

    markers.forEach(function (m) {
      if (n[m.cat] !== undefined)
        n[m.cat]++;

      if (m.customs && BAD_CATS[m.cat])
        hq[m.cat] = true;
    });

    el.legend.innerHTML = '';

    [
      ['normal', '', t.lg_normal],
      ['customs', 'cust', t.lg_customs],
      ['offline', 'off', t.lg_offline],
      ['covered', 'cov', t.lg_covered],
      ['rotated', 'rot', t.lg_rotated],
      ['black', 'blk', t.lg_black],
      ['white', 'wht', t.lg_white],
      ['picture_error', 'picerr', t.picture_error]
    ].forEach(function (it) {
      var chip = mk('span', 'lay-lg');

      var ico = mk(
        'span',
        'lay-lg-ico ' + it[1] + (hq[it[0]] ? ' hq' : '')
      );

      // Dùng đúng SVG Picture Error trong Legend.
      ico.innerHTML = CAM_SVG + (LG_FX[it[1]] || '')

      chip.appendChild(ico);

      var countText = it[2] + ': ' + n[it[0]];
      if (hq[it[0]] > 0) {
        countText += ' (HQ: ' + hq[it[0]] + ')';
      }

      chip.appendChild(mk('span', 'lay-lg-text', countText));

      el.legend.appendChild(chip);
    });
  }

  function renderUpdated() {
    if (el.updated) {
      el.updated.textContent = T().updated + ': ' + (updatedAt || '--');
    }
  }

  function select(id) {
    var prev = byId[selId];

    selId = id;

    if (prev && prev._el)
      prev._el.classList.remove('sel');

    var m = byId[id];

    el.card.classList.toggle('open', !!m);

    if (!m) {
      drawSelCones();
      return;
    }

    m._el.classList.add('sel');

    drawSelCones();
    showCard(m);
  }

  function drawSelCones() {
    var paths = el.cones.children;

    markers.forEach(function (m, i) {
      if (paths[i])
        paths[i].classList.toggle('sel', m.id === selId);
    });
  }

  function showCard(m) {
    console.log('=== CAMERA ===');
    console.log('name=', m.name);
    console.log('ip=', m.ip);
    console.log('status=', m.status);
    console.log('health=', m.health);
    console.log('cat=', m.cat);
    var t = T();
    var h = healthProblem(m);

    var hText = h
      ? (
        (t.h[h] || h) +
        (m.health_reason ? ' — ' + m.health_reason : '') +
        (m.health_since
          ? ' (' + new Date(m.health_since * 1000).toLocaleString() + ')'
          : '')
      )
      : (m.planned ? '' : t.ok);

    el.card.innerHTML = '';

    var x = mk('button', 'x', '×');

    x.onclick = function () {
      select(null);
    };

    var head = mk('h4');

    head.appendChild(mk('i', 'lay-dot st-' + m.status));
    head.appendChild(document.createTextNode(' ' + (m.name || '—')));

    var tb = mk('table');

    [
      [t.status, t[m.status] || m.status],
      [t.health, hText, h ? (HEALTH_BAD[h] ? 'bad' : 'warn') : ''],
      [t.ip, m.ip],
      [t.ch, m.channels],
      [t.sw, m.switch_name
        ? m.switch_name + (m.switch_port ? ' · ' + m.switch_port : '')
        : ''],
      [t.room, m.room],
      [t.model, m.model],
      [t.serial, m.serial]
    ].forEach(function (r) {
      if (r[0] === t.health && !r[1])
        return;

      var tr = mk('tr');

      tr.appendChild(mk('td', null, r[0]));
      tr.appendChild(mk('td', r[2] || '', r[1] || '—'));

      tb.appendChild(tr);
    });

    el.card.appendChild(x);
    el.card.appendChild(head);
    el.card.appendChild(tb);

    if (m.ip) {
      var cp = mk('button', 'lay-btn lay-copy', t.copyIp);

      cp.onclick = function () {
        copyText(m.ip).then(function () {
          cp.textContent = '✓ ' + T().copied;

          setTimeout(function () {
            cp.textContent = T().copyIp;
          }, 1500);
        });
      };

      el.card.appendChild(cp);
    }
  }

  function doFind() {
    var q = el.q.value.trim();

    if (q.length < 2) {
      el.find.classList.remove('open');
      return Promise.resolve();
    }

    return getJSON(API + '/find?q=' + encodeURIComponent(q))
      .then(function (j) {
        el.find.innerHTML = '';

        if (!j.rows.length) {
          el.find.appendChild(
            mk('div', 'lay-find-row', T().noRes)
          );
        }

        j.rows.forEach(function (m) {
          var row = mk('div', 'lay-find-row st-' + m.status);

          row.appendChild(mk('i', 'lay-dot'));

          row.appendChild(
            mk('span', null, (m.name || m.label || '?') + ' · ' + (m.ip || ''))
          );

          row.appendChild(mk('small', null, m.map_name || ''));

          row.onclick = function () {
            el.find.classList.remove('open');
            jumpTo(m);
          };

          el.find.appendChild(row);
        });

        el.find.classList.add('open');

        return j.rows;
      })
      .catch(function () {
        el.find.innerHTML = '';

        el.find.appendChild(
          mk('div', 'lay-find-row', T().loadFail)
        );

        el.find.classList.add('open');
      });
  }

  function jumpTo(m) {
    var go = function () {
      var t = byId[m.id];

      if (!t) return;

      select(t.id);
      centerOn(t, Math.max(1, fitS * 3));

      t._el.classList.add('pulse');

      setTimeout(function () {
        t._el && t._el.classList.remove('pulse');
      }, 4200);
    };

    if (plan && plan.id === m.map_id) {
      go();
    } else {
      openPlan(m.map_id).then(go);
    }
  }

  function fillPlanLabel(node, p) {
    node.appendChild(
      document.createTextNode(p.name + ' (' + p.pins)
    );

    if (p.not_online) {
      node.appendChild(document.createTextNode(' · '));

      node.appendChild(
        mk('span', 'lay-warn', p.not_online + ' ⚠')
      );
    }

    node.appendChild(document.createTextNode(')'));
  }

  function setPlanBtn() {
    el.planBtn.innerHTML = '';

    var cur = plan &&
      (plans.filter(function (x) {
        return x.id === plan.id;
      })[0] || plan);

    if (cur)
      fillPlanLabel(el.planBtn, cur);

    el.planBtn.appendChild(
      mk('span', 'lay-dd-caret', ' ▾')
    );
  }

  function fillPlanSelect() {
    el.planList.innerHTML = '';

    var lastB = null;

    plans.forEach(function (p) {
      var b = p.building || '';

      if (b !== lastB) {
        lastB = b;

        if (b)
          el.planList.appendChild(mk('div', 'lay-dd-grp', b));
      }

      var it = mk(
        'div',
        'lay-dd-item' + (plan && plan.id === p.id ? ' sel' : '')
      );

      fillPlanLabel(it, p);

      it.onclick = function () {
        el.planList.classList.remove('open');
        openPlan(p.id);
      };

      el.planList.appendChild(it);
    });

    setPlanBtn();
  }

  function openPlan(id) {
    var p = plans.filter(function (x) { return x.id === id; })[0];

    if (!p)
      return Promise.resolve();

    plan = p;
    plan.kind = 'camera';
    doorMode = false;
    movingDoor = null;
    el['door-mode'].disabled = false;
    el['door-mode'].classList.remove('on');
    el['door-mode'].textContent = '＋ Add Magnetic Door';
    el.vp.classList.remove('lay-door-mode');
    doorMarkers = [];
    selId = null;
    var doorPlanActive = false;
    el.legend.style.display = '';
    el.q.disabled = false;
    el.names.disabled = false;
    el.next.hidden = false;

    el.card.classList.remove('open');

    fillPlanSelect();

    W = p.width;
    H = p.height;

    el.stage.style.width = W + 'px';
    el.stage.style.height = H + 'px';

    el.note.textContent = '…';

    var token = ++loadToken;

    el.img.onload = null;

    var imgReady = new Promise(function (res) {
      el.img.onload = res;
      el.img.onerror = res;
    });

    var markerApi = API + '/' + p.id + '/markers';
    el.img.src = API + '/' + p.id + '/image?v=' + p.version + '.' + p.image_rev;

    return Promise.all([getJSON(markerApi), getJSON('/api/doorlayout/' + p.id + '/markers'), imgReady]).then(function (r) {
      if (token !== loadToken) return;
      markers = r[0].markers || [];
      doorMarkers = r[1].markers || [];

      el.note.textContent = '';

      drawAll();
      renderDoorMarkers();
      fit();
      applyNames();

      el.pdf.disabled = false;
    }).catch(function (e) {
      el.note.textContent = T().loadFail + ': ' + e.message;
    });
  }


  function authRequest(url, options) {
    options = options || {};
    options.headers = Object.assign({}, options.headers || {}, { 'X-Auth-Token': window.getAuthToken ? window.getAuthToken() : '' });
    return fetch(url, options).then(async function (r) {
      var data = {};
      try { data = await r.json(); } catch (_) {}
      if (!r.ok) throw new Error(data.error || data.message || ('HTTP ' + r.status));
      return data;
    });
  }

  function uploadNewDoorPlan(event) {
    var file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) || (file.type && file.type !== 'application/pdf')) {
      flashNote('Chỉ hỗ trợ file PDF.');
      return;
    }
    var name = prompt('Tên mặt bằng mới:', file.name.replace(/\.pdf$/i, ''));
    if (!name || !name.trim()) return;
    var building = prompt('Tòa nhà / khu vực (có thể để trống):', plan && plan.building || '') || '';
    var run = async function () {
      try {
        el.note.textContent = 'Đang tải PDF và chuyển đổi trang đầu…';
        var url = '/api/doorlayout/upload?name=' + encodeURIComponent(name.trim()) + '&building=' + encodeURIComponent(building.trim()) + '&page=1&size=4000';
        var result = await authRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: file });
        await reload(false);
        await openPlan(result.id);
        flashNote('Đã tạo mặt bằng mới: ' + name.trim());
      } catch (err) {
        flashNote('Không tạo được mặt bằng: ' + err.message);
      }
    };
    if (window.requireLogin) window.requireLogin(run);
    else flashNote('Không tìm thấy chức năng đăng nhập LDAP.');
  }

  function addDoorMarker(x, y) {
    if (!plan) return;
    var run = async function () {
      var label = prompt('Tên hiển thị cửa từ:', 'Cửa từ ' + (doorMarkers.length + 1));
      if (!label || !label.trim()) return;
      var ref = prompt('IP address để mapping với itsec_magnetdoor_offline.ipaddress:', '');
      if (ref === null || !ref.trim()) { flashNote('Cần nhập IP address để mapping thông tin cửa từ.'); return; }
      var note = prompt('Ghi chú (không bắt buộc):', '') || '';
      try {
        await authRequest('/api/doorlayout/' + plan.id + '/markers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: label.trim(), door_ref: ref.trim(), note: note.trim(), x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) })
        });
        var data = await getJSON('/api/doorlayout/' + plan.id + '/markers');
        doorMarkers = data.markers || [];
        renderDoorMarkers();
        flashNote('Đã lưu vị trí cửa từ.');
      } catch (err) {
        flashNote('Không lưu được cửa từ: ' + err.message);
      }
    };
    if (window.requireLogin) window.requireLogin(run);
    else flashNote('Không tìm thấy chức năng đăng nhập LDAP.');
  }

  function cancelDoorPlacement() {
    doorMode = false;
    movingDoor = null;
    el['door-mode'].classList.remove('on');
    el['door-mode'].textContent = '＋ Add Magnetic Door';
    el.vp.classList.remove('lay-door-mode');
  }

  async function updateDoorPosition(m, x, y) {
    try {
      await authRequest('/api/doorlayout/markers/' + m.id, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: m.label || '', door_ref: m.door_ref || '',
          x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)),
          note: m.note || ''
        })
      });
      m.x = Math.max(0, Math.min(1, x));
      m.y = Math.max(0, Math.min(1, y));
      cancelDoorPlacement();
      renderDoorMarkers();
      el.card.classList.remove('open');
      flashNote('Đã cập nhật vị trí cửa từ.');
    } catch (err) {
      flashNote('Không cập nhật được vị trí cửa từ: ' + err.message);
    }
  }

  function renderDoorMarkers() {
    if (!el.pins) return;
    el.pins.querySelectorAll('.lay-door-pin').forEach(function (node) { node.remove(); });
    doorMarkers.forEach(function (m) {
      var status = m.status || 'unknown';
      var pin = mk('button', 'lay-door-pin door-' + status);
      pin.innerHTML =
        '<svg class="lay-door-icon" viewBox="0 0 100 100" aria-hidden="true" focusable="false">' +
          '<circle class="door-icon-outer" cx="50" cy="50" r="46"/>' +
          '<rect class="door-icon-frame" x="32" y="17" width="36" height="66" rx="5"/>' +
          '<path class="door-icon-bell" d="M50 36c-7 0-11 5-11 12v8c0 4-2 7-4 9h30c-2-2-4-5-4-9v-8c0-7-4-12-11-12z"/>' +
          '<path class="door-icon-bell" d="M46 65c1 3 2 5 4 5s3-2 4-5"/>' +
          '<path class="door-icon-bell" d="M46 36v-3a4 4 0 0 1 8 0v3"/>' +
          '<path class="door-icon-bell" d="M34 40c2-4 4-6 7-7M66 40c-2-4-4-6-7-7"/>' +
        '</svg>';
      pin.type = 'button';
      pin.style.left = (Number(m.x) * W) + 'px';
      pin.style.top = (Number(m.y) * H) + 'px';
      pin.title = [m.name || m.label || 'Magnetic Door', m.ipaddress || m.door_ref, status, m.hours ? m.hours + 'h' : ''].filter(Boolean).join(' · ');

      pin.addEventListener('click', function (e) {
        e.stopPropagation();
        showDoorCard(m);
      });
      el.pins.appendChild(pin);
    });
  }

  function showDoorCard(m) {
    if (!el.card) return;
    el.card.innerHTML = '';
    var head = mk('h4');
    var statusLabel = m.status === 'normal' ? 'Normal' : m.status === 'offline' ? 'Offline' : 'Unknown';
    head.appendChild(mk('i', 'lay-dot door-card-dot door-' + (m.status || 'unknown')));
    head.appendChild(document.createTextNode(' ' + (m.name || m.label || 'Magnetic Door')));
    var close = mk('button', 'x', '×');
    close.onclick = function () { el.card.classList.remove('open'); };
    var table = mk('table');
    [
      ['Status', statusLabel, m.status === 'offline' ? 'bad' : m.status === 'unknown' ? 'warn' : ''],
      ['Door name', m.name || m.label || '—'],
      ['IP address / Mapping key', m.ipaddress || m.door_ref || '—'],
      ['Offline duration', m.hours ? m.hours + ' hours' : '—'],
      ['Offline since', m.offlinetime || '—'],
      ['Last update', m.updatedate || '—'],
      ['Note', m.note || '—']
    ].forEach(function (item) {
      var tr = mk('tr');
      tr.appendChild(mk('td', null, item[0]));
      tr.appendChild(mk('td', item[2] || '', String(item[1])));
      table.appendChild(tr);
    });
    var move = mk('button', 'lay-btn', 'Update position');
    move.onclick = function () {
      var run = function () {
        movingDoor = m;
        doorMode = true;
        el['door-mode'].classList.add('on');
        el['door-mode'].textContent = '✓ Chọn vị trí mới';
        el.vp.classList.add('lay-door-mode');
        el.card.classList.remove('open');
        flashNote('Nhấn vị trí mới trên mặt bằng để di chuyển cửa từ.');
      };
      if (window.requireLogin) window.requireLogin(run);
      else flashNote('Không tìm thấy chức năng đăng nhập LDAP.');
    };
    var edit = mk('button', 'lay-btn', 'Edit mapping');
    edit.onclick = function () {
      var label = prompt('Tên hiển thị cửa từ:', m.label || m.name || '');
      if (label === null) return;
      var ref = prompt('IP address dùng để mapping (itsec_magnetdoor_offline.ipaddress):', m.door_ref || m.ipaddress || '');
      if (ref === null || !ref.trim()) return;
      var note = prompt('Ghi chú:', m.note || '') ;
      if (note === null) return;
      var run = async function () {
        try {
          await authRequest('/api/doorlayout/markers/' + m.id, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label: label.trim(), door_ref: ref.trim(), x: Number(m.x), y: Number(m.y), note: note.trim() })
          });
          await reload(false);
          var latest = doorMarkers.find(function (x) { return Number(x.id) === Number(m.id); });
          if (latest) showDoorCard(latest);
          flashNote('Đã cập nhật mapping cửa từ.');
        } catch (err) { flashNote('Mapping thất bại: ' + err.message); }
      };
      if (window.requireLogin) window.requireLogin(run); else run();
    };
    var del = mk('button', 'lay-btn danger', 'Delete door');
    del.onclick = function () {
      if (!confirm('Bạn chắc chắn muốn xóa vị trí cửa từ này?')) return;
      var run = async function () {
        try {
          await authRequest('/api/doorlayout/markers/' + m.id, { method: 'DELETE' });
          el.card.classList.remove('open');
          await reload(false);
          flashNote('Đã xóa cửa từ.');
        } catch (err) { flashNote('Không xóa được cửa từ: ' + err.message); }
      };
      if (window.requireLogin) window.requireLogin(run); else run();
    };
    el.card.appendChild(close);
    el.card.appendChild(head);
    el.card.appendChild(table);
    el.card.appendChild(move); el.card.appendChild(edit); el.card.appendChild(del); el.card.classList.add('open');
  }

  function reload(first) {
    return getJSON(API + '/maps').then(function (j) {
      plans = (j.maps || []).map(function (p) { return Object.assign({}, p, { kind: 'camera' }); });

      updatedAt = j.updated || updatedAt;
      renderUpdated();

      fillPlanSelect();

      if (!plans.length) {
        el.note.textContent = T().noPlans;
        el.stage.style.display = 'none';
        return;
      }

      el.stage.style.display = '';

      if (first || !plan)
        return openPlan(plans[0].id);

      var cur = plans.filter(function (x) { return x.id === plan.id; })[0];

      if (!cur)
        return openPlan(plans[0].id);

      if (
        cur.version !== plan.version ||
        cur.image_rev !== plan.image_rev
      ) {
        return openPlan(cur.id);
      }

      plan = cur;
      fillPlanSelect();

      var markerApi = API + '/' + cur.id + '/markers';
      return Promise.all([getJSON(markerApi), getJSON('/api/doorlayout/' + cur.id + '/markers')]).then(function (r) {
          markers = r[0].markers || [];
          doorMarkers = r[1].markers || [];

          drawAll();
          renderDoorMarkers();
          applyNames();

          if (selId && byId[selId])
            showCard(byId[selId]);
        });
    }).catch(function (e) {
      if (first)
        el.note.textContent = T().loadFail + ': ' + e.message;
    });
  }

  var badIdx = -1;

  // Camera lỗi = offline, bị che, màn hình đen/trắng,
  // bị xoay lệch và Picture Error.
  function isBad(m) {
    return !!BAD_CATS[m.cat];
  }

  function updateNext() {
    if (!el.next) return;

    var n = markers.filter(isBad).length;

    el.next.hidden = !n;
    badIdx = -1;

    el.next.textContent =
      '⚠ ' + T().next.replace('{0}', n);
  }

  function focusMarker(m) {
    var t = byId[m.id];

    if (!t) return;

    select(t.id);
    centerOn(t, Math.max(1, fitS * 3));

    t._el.classList.add('pulse');

    setTimeout(function () {
      t._el && t._el.classList.remove('pulse');
    }, 4200);
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext)
      return navigator.clipboard.writeText(text);

    var ta = document.createElement('textarea');

    ta.value = text;
    document.body.appendChild(ta);
    ta.select();

    try {
      document.execCommand('copy');
    } finally {
      ta.remove();
    }

    return Promise.resolve();
  }

  var pdfBusy = false;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (document.querySelector('script[data-src="' + src + '"]'))
        return resolve();

      var s = document.createElement('script');

      s.src = src;
      s.dataset.src = src;
      s.onload = resolve;

      s.onerror = function () {
        reject(new Error('load ' + src));
      };

      document.head.appendChild(s);
    });
  }

  function exportPdf() {
    if (!plan || pdfBusy) return;

    pdfBusy = true;
    el.pdf.disabled = true;

    var p = plan;
    var now = new Date();
    var t = T();
    var pt = PDFT[lang] || PDFT.en;

    var pad = function (n) {
      return String(n).padStart(2, '0');
    };

    var stamp =
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      '-' +
      pad(now.getHours()) +
      pad(now.getMinutes());

    var tr = {};

    STATUSES.forEach(function (s) {
      tr[s] = (lang === 'zh' ? L10N.en : t)[s];
    });

    for (var k in pt)
      tr[k] = pt[k];

    el.note.textContent = t.pdfBusy;

    loadScript('/vendor/jspdf/jspdf.umd.min.js')
      .then(function () {
        return loadScript('/js/layout_pdf.js?v=1');
      })
      .then(function () {
        return window.CmapPdf.build({
          title: p.building ? p.building + ' · ' + p.name : p.name,
          subtitle: pt.sub
            .replace('{0}', now.toLocaleString())
            .replace('{1}', markers.length),
          user: '',
          width: W,
          height: H,
          mime: p.mime,
          imageUrl: API + '/' + p.id + '/image?v=' + p.version + '.' + p.image_rev,
          fontUrl: '/vendor/jspdf/DejaVuSans.ttf',
          fontBoldUrl: '/vendor/jspdf/DejaVuSans-Bold.ttf',

          markers: markers.map(function (m) {
            return {
              x: m.x,
              y: m.y,
              direction: m.direction,
              fov: m.fov,
              view_range: m.view_range,
              status: m.status,
              planned: m.planned,
              name: m.name,
              ip: m.ip,
              channels: m.channels,
              model: m.model,
              serial: m.serial,
              switch_name: m.switch_name,
              switch_port: m.switch_port,
              room: m.room
            };
          }),

          t: tr
        });
      })
      .then(function (blob) {
        var a = document.createElement('a');

        a.href = URL.createObjectURL(blob);

        a.download =
          'CameraLayout_' +
          (
            String(p.name)
              .replace(/[\\/:*?"<>|\s]+/g, '_')
              .replace(/^_+|_+$/g, '') || 'plan'
          ) +
          '_' +
          stamp +
          '.pdf';

        document.body.appendChild(a);
        a.click();
        a.remove();

        setTimeout(function () {
          URL.revokeObjectURL(a.href);
        }, 60000);
      })
      .catch(function (err) {
        alert(t.pdfFail + ' ' + (err && err.message || err));
      })
      .then(function () {
        el.note.textContent = '';
        pdfBusy = false;
        el.pdf.disabled = !plan;
      });
  }

  function labels() {
    var t = T();

    el.title.textContent = t.title;
    el.q.placeholder = t.find;
    el.names.textContent = t.names;
    el.zfit.title = t.fit;
    el.pdf.textContent = '⬇ ' + t.pdf;
    if (el.upload) el.upload.textContent = lang === 'vi' ? '＋ Mặt bằng PDF mới' : (lang === 'zh' ? '＋ 新建 PDF 平面图' : '＋ New PDF Plan');
    if (el['door-mode']) el['door-mode'].textContent = doorMode
      ? (lang === 'vi' ? '✓ Nhấn bản vẽ để đặt cửa' : (lang === 'zh' ? '✓ 点击图纸放置门磁' : '✓ Click map to place door'))
      : (lang === 'vi' ? '＋ Đặt cửa từ' : (lang === 'zh' ? '＋ 添加门磁' : '＋ Add Magnetic Door'));

    updateNext();
    renderLegend();
    renderUpdated();

    if (selId && byId[selId])
      showCard(byId[selId]);
  }

  function flashNote(text, ms) {
    el.note.textContent = text;

    setTimeout(function () {
      if (el.note.textContent === text)
        el.note.textContent = '';
    }, ms || 4000);
  }

  function open(opts) {
    opts = opts || {};

    if (opts.lang)
      lang = opts.lang;

    build();
    labels();

    el.overlay.classList.add('active');

    plan = null;
    markers = [];
    selId = null;

    el.pdf.disabled = true;
    el.stage.style.display = 'none';
    el.note.textContent = '…';

    reload(true).then(function () {
      el.stage.style.display = plans.length ? '' : 'none';

      if (opts.locate) {
        var Lc = opts.locate;

        el.q.value = Lc.ip || Lc.name || '';

        var qs = ['ip', 'name', 'nvr', 'ch']
          .map(function (k) {
            return k + '=' + encodeURIComponent(Lc[k] || '');
          })
          .join('&');

        getJSON(API + '/locate?' + qs)
          .then(function (j) {
            var hit = j.rows && j.rows[0];

            if (hit)
              jumpTo(hit);
            else
              flashNote(T().noRes);
          })
          .catch(function () {
            flashNote(T().loadFail);
          });

      } else if (opts.q) {
        el.q.value = opts.q;

        doFind().then(function (rows) {
          if (rows && rows[0])
            jumpTo(rows[0]);
        });
      }
    });

    clearInterval(timer);

    timer = setInterval(function () {
      reload(false);
    }, REFRESH_MS);
  }

  function close() {
    if (!built) return;

    el.overlay.classList.remove('active');

    clearInterval(timer);
    timer = null;

    el.img.removeAttribute('src');
  }

  function setLang(l) {
    lang = l;

    if (built)
      labels();
  }

  window.LayoutViewer = {
    open: open,
    close: close,
    setLang: setLang
  };
})();