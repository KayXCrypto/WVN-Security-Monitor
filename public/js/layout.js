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
  var plans = [], plan = null, markers = [], byId = {}, selId = null, namesOn = true;
  var securityDoors = [], securityZones = [], activeAlarms = [], lowBatteryPanels = [];
  var doorsVisible = true, alarmsVisible = true, securityStamp = '', securityStateReady = false;
  var securityTimer = null, sirenTimer = null, audioCtx = null, sirenMuted = false, securityLayerReady = false;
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
      '<button class="lay-btn" id="lay-doors-toggle" type="button">🚪 Doors</button>' +
      '<button class="lay-btn" id="lay-alarms-toggle" type="button">⚠ Alarms</button>' +
      '<button class="lay-btn lay-warnbtn" id="lay-next" hidden></button>' +
      '<div class="lay-legend" id="lay-legend"></div>' +
      '<span class="lay-updated" id="lay-updated"></span>' +
      '<button class="lay-close" id="lay-x" aria-label="Close">&times;</button>' +
      '</div>' +
      '<div class="lay-body">' +
      '<div class="lay-viewport" id="lay-vp">' +
      '<div class="lay-alarm-hud" id="lay-alarm-hud" hidden>' +
      '<button type="button" id="lay-alarm-next" class="lay-alarm-banner"></button>' +
      '<button type="button" id="lay-alarm-mute" class="lay-alarm-mute">Mute siren</button>' +
      '<span id="lay-panel-battery" class="lay-panel-battery" hidden></span>' +
      '</div>' +
      '<div class="lay-stage" id="lay-stage"><img id="lay-img" alt="">' +
      '<svg class="lay-cones" id="lay-cones"></svg><div id="lay-pins"></div><div id="lay-security-layer"></div></div>' +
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
      'zout', 'zfit', 'find', 'card', 'pdf', 'next', 'updated',
      'security-layer', 'doors-toggle', 'alarms-toggle', 'alarm-hud',
      'alarm-next', 'alarm-mute', 'panel-battery'
    ].forEach(function (k) {
      el[k] = $(k === 'overlay' ? 'lay-overlay' : 'lay-' + k);
    });

    el.planBtn = $('lay-plan-btn');
    el.planList = $('lay-plan-list');

    el.x.onclick = close;
    el['doors-toggle'].onclick = function () {
      doorsVisible = !doorsVisible;
      el['doors-toggle'].classList.toggle('on', doorsVisible);
      renderSecurityLayers();
    };
    el['alarms-toggle'].onclick = function () {
      alarmsVisible = !alarmsVisible;
      el['alarms-toggle'].classList.toggle('on', alarmsVisible);
      renderSecurityLayers();
    };
    el['alarm-next'].onclick = function () { if (activeAlarms[0]) focusActiveAlarm(activeAlarms[0]); };
    el['alarm-mute'].onclick = function () {
      sirenMuted = true;
      stopAlarmSiren();
      el['alarm-mute'].textContent = 'Siren muted';
    };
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

    el.next.onclick = function () {
      var list = markers.filter(isBad);
      if (!list.length) return;

      badIdx = (badIdx + 1) % list.length;
      focusMarker(list[badIdx]);
    };

    document.addEventListener('keydown', function (e) {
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
      if (e.target.closest && e.target.closest('.lay-security-door, .lay-security-alarm, .lay-alarm-hud')) return;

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
      if (e.target.closest && e.target.closest('.lay-security-door, .lay-security-alarm, .lay-alarm-hud')) {
        drag = null;
        moved = false;
        el.vp.classList.remove('drag');
        return;
      }
      var wasMoved = moved;
      drag = null;
      el.vp.classList.remove('drag');

      if (wasMoved) return;

      var r = el.vp.getBoundingClientRect();
      var mx = (e.clientX - r.left - view.tx) / view.s;
      var my = (e.clientY - r.top - view.ty) / view.s;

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

    // Chỉ tải ảnh snapshot khi camera đang ở trạng thái lỗi.
    // Camera bình thường không tạo request thumbnail.
    if (isBad(m)) {
      var cameraChannels = parseMarkerChannels(m.channels);
      if (cameraChannels.length) {
        var cameraChannel = cameraChannels[0];
        var preview = mk('div', 'lay-camera-error-preview');
        preview.appendChild(mk('div', 'lay-camera-error-preview-title', 'Ảnh camera lỗi'));
        var previewImage = mk('img', 'lay-camera-error-image');
        previewImage.alt = (m.name || m.ip || 'Camera') + ' snapshot';
        previewImage.loading = 'lazy';
        previewImage.src = cameraThumbUrl(cameraChannel.nvr_ip, cameraChannel.channel_id);
        previewImage.onerror = function () {
          preview.classList.add('is-missing');
          preview.appendChild(mk('div', 'lay-camera-error-preview-fallback',
            'Không tải được ảnh camera. Kiểm tra dịch vụ /cameras/thumb/.'));
          previewImage.remove();
        };
        preview.appendChild(previewImage);
        el.card.appendChild(preview);
      }
    }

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


  var securitySourceError = false, securityPollBusy = false, securityCardToken = 0;
  var seenAlarmKeys = {}, securityCardTab = 'cams', securityCardEntity = null;

  function alarmKey(a) { return String(a.id) + ':' + String(a.active_since || ''); }
  function secEsc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];
    });
  }
  function secTime(v) {
    if (!v) return '—';
    var d = new Date(v);
    return isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }
  function secStatus(state) {
    state = String(state || 'normal').toLowerCase();
    return state === 'alarm' ? 'Alarm' : state === 'trouble' ? 'Trouble' : state === 'bypass' ? 'Bypass' : 'Normal';
  }
  function securityRow(table, label, value) {
    var tr = mk('tr');
    tr.appendChild(mk('td', null, label));
    tr.appendChild(mk('td', null, value == null || value === '' ? '—' : String(value)));
    table.appendChild(tr);
  }
  function cameraThumbUrl(nvrIp, channelId) {
    return '/cameras/thumb/' + encodeURIComponent(nvrIp) + '/' + encodeURIComponent(channelId);
  }
  function parseMarkerChannels(raw) {
    var out = [], re = /([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)\s+CH(\d+)/gi, m;
    while ((m = re.exec(String(raw || ''))) !== null) out.push({ nvr_ip:m[1], channel_id:Number(m[2]) });
    return out;
  }
  function securityNearbyCameras(entity) {
    var x = Number(entity.x), y = Number(entity.y), linked = {};
    (entity.cameras || []).forEach(function(c){ linked[String(c.nvr_ip)+':'+String(c.channel_id)] = true; });
    return markers.filter(function(m){ return !m.planned && isFinite(Number(m.x)) && isFinite(Number(m.y)); })
      .map(function(m){
        var channels = parseMarkerChannels(m.channels);
        if (!channels.length) return null;
        var channel = channels[0], key = String(channel.nvr_ip)+':'+String(channel.channel_id);
        if (linked[key]) return null;
        var dx=Number(m.x)-x, dy=Number(m.y)-y;
        return { marker:m, channel:channel, distance:Math.sqrt(dx*dx+dy*dy) };
      }).filter(Boolean).sort(function(a,b){return a.distance-b.distance;}).slice(0,5);
  }
  function cameraCardHtml(camera, marker) {
    var nvr = camera.nvr_ip, ch = camera.channel_id;
    var name = camera.camera_name || (nvr + ' CH' + ch);
    var src = cameraThumbUrl(nvr, ch);
    return '<div class="lay-sec-camera">' +
      '<button type="button" class="lay-sec-camera-thumb" data-preview-src="' + secEsc(src) + '" data-preview-title="' + secEsc(name) + '" aria-label="Preview ' + secEsc(name) + '">' +
      '<img loading="lazy" src="' + secEsc(src) + '" alt="' + secEsc(name) + '" onerror="this.parentNode.classList.add(\'is-missing\');this.remove()">' +
      '<i class="fas fa-video"></i></button>' +
      '<div class="lay-sec-camera-info"><strong>' + secEsc(name) + '</strong><small>' + secEsc(nvr) + ' · CH' + secEsc(ch) + (camera.camera_ip ? ' · ' + secEsc(camera.camera_ip) : '') + '</small></div>' +
      (marker ? '<button type="button" class="lay-sec-locate" data-marker-id="' + secEsc(marker.id) + '" title="Locate camera"><i class="fas fa-crosshairs"></i></button>' : '') +
      '</div>';
  }
  function securityCameraPane(entity) {
    var cams = Array.isArray(entity.cameras) ? entity.cameras : [];
    var html = '<div class="lay-sec-section-title">LINKED CAMERAS (' + cams.length + ')</div>';
    if (!cams.length) html += '<div class="lay-sec-empty">No camera is linked to this door. Check suggested nearby cameras below.</div>';
    else html += cams.map(function(c){
      var m=markers.find(function(x){
        return parseMarkerChannels(x.channels).some(function(ch){return ch.nvr_ip===c.nvr_ip && Number(ch.channel_id)===Number(c.channel_id);});
      });
      return cameraCardHtml(c,m);
    }).join('');
    html += '<div class="lay-sec-section-title lay-sec-suggest-title">SUGGESTED NEARBY CAMERAS</div>';
    var near=securityNearbyCameras(entity);
    if (!near.length) html += '<div class="lay-sec-empty">No nearby camera channels found on this floor.</div>';
    else html += near.map(function(item){
      var c={nvr_ip:item.channel.nvr_ip,channel_id:item.channel.channel_id,camera_name:item.marker.name,camera_ip:item.marker.ip};
      return cameraCardHtml(c,item.marker);
    }).join('');
    return html;
  }
  function securityEventsPane(events) {
    if (!events || !events.length) return '<div class="lay-sec-empty">No event history available.</div>';
    return '<div class="lay-sec-section-title">RECENT EVENTS (' + events.length + ')</div>' +
      events.map(function(e) {
        var restore = Number(e.qualifier) === 0;
        return '<div class="lay-sec-event"><span class="lay-sec-event-icon ' + (restore?'restore':'') + '"><i class="fas ' + (restore?'fa-check':'fa-bolt') + '"></i></span>' +
          '<div class="lay-sec-event-body"><strong>' + secEsc(e.description || e.cid_code || 'Event') + '</strong>' +
          '<small>' + secEsc(e.cid_code || '') + (restore?' · Restore':'') + '</small></div><time>' + secEsc(secTime(e.occurred_at)) + '</time></div>';
      }).join('');
  }
  function switchSecurityCardTab(tab) {
    securityCardTab = tab;
    if (!el.card) return;
    el.card.querySelectorAll('[data-sec-tab]').forEach(function(b) {
      b.classList.toggle('active', b.dataset.secTab === tab);
    });
    el.card.querySelectorAll('[data-sec-pane]').forEach(function(p) {
      p.hidden = p.dataset.secPane !== tab;
    });
  }
  function openSecurityCard(entity, kind) {
    securityCardToken++;
    var token = securityCardToken;
    securityCardEntity = entity;
    securityCardTab = 'cams';
    var isDoor = kind === 'door';
    var zone = isDoor ? zoneForDoor(entity.id) : entity;
    var state = zone ? zone.state : 'normal';
    var icon = isDoor ? 'fa-door-closed' : (state === 'trouble' ? 'fa-wrench' : 'fa-bell');
    var title = isDoor ? (entity.name || 'Access door') : (entity.name || ('Zone ' + entity.zone_no));
    var sub = isDoor
      ? (String(entity.source || 'Security').toUpperCase() + ' · ' + (entity.ext_ref || 'No reader reference'))
      : ((entity.panel_name || 'IP Alarm panel') + ' · Zone ' + (entity.zone_no == null ? '—' : entity.zone_no) + ' · ' + (entity.panel_ip || entity.panel_mac || ''));
    var html = '<div class="lay-sec-head ' + (state==='alarm'?'is-alarm':state==='trouble'?'is-trouble':'') + '">' +
      '<div class="lay-sec-head-icon"><i class="fas ' + icon + '"></i></div><div class="lay-sec-head-title"><strong>' + secEsc(title) +
      '</strong><small>' + secEsc(sub) + '</small></div><span class="lay-sec-state ' + secEsc(state) + '">' + secEsc(secStatus(state)) +
      '</span><button type="button" class="lay-sec-close" aria-label="Close">×</button></div>';
    if (zone && zone.panel_low_battery) {
      html += '<div class="lay-sec-fault"><i class="fas fa-battery-quarter"></i><span>Panel backup battery low (SYSTEM LOBAT) on ' +
        secEsc(zone.panel_name || 'panel') + ' (' + secEsc(zone.panel_ip || zone.panel_mac || '') + ')</span></div>';
    }
    if (zone && (state === 'alarm' || state === 'trouble' || state === 'bypass')) {
      html += '<div class="lay-sec-alert"><i class="fas fa-triangle-exclamation"></i><div><strong>' + secEsc(secStatus(state)) +
        '</strong><small>' + secEsc(zone.last_cid_desc || 'Alarm state reported by panel') + '</small></div></div>';
    }
    html += '<div class="lay-sec-meta-grid">' +
      '<div><small>' + (isDoor?'ACCESS SYSTEM':'PANEL') + '</small><strong>' + secEsc(isDoor?String(entity.source||'—').toUpperCase():(entity.panel_name||'—')) + '</strong></div>' +
      '<div><small>' + (isDoor?'READER / REF':'PANEL IP') + '</small><strong>' + secEsc(isDoor?(entity.ext_ref||'—'):(entity.panel_ip||'—')) + '</strong></div>' +
      '<div><small>LAST EVENT</small><strong>' + secEsc(secTime(zone && zone.last_event_at)) + '</strong></div>' +
      '<div><small>LINKED CAMERAS</small><strong>' + secEsc(isDoor?(entity.camera_count||0):'—') + '</strong></div></div>';
    html += '<div class="lay-sec-tabs" role="tablist">' +
      '<button type="button" data-sec-tab="cams" class="active"><i class="fas fa-video"></i> Cameras <b>' + secEsc(isDoor?(entity.camera_count||0):0) + '</b></button>' +
      '<button type="button" data-sec-tab="events"><i class="fas fa-bolt"></i> Events</button>' +
      '<button type="button" data-sec-tab="evidence"><i class="fas fa-camera"></i> Evidence <b>0</b></button></div>' +
      '<div class="lay-sec-body"><section data-sec-pane="cams">' + securityCameraPane(entity) + '</section>' +
      '<section data-sec-pane="events" hidden><div class="lay-sec-loading">Loading event history…</div></section>' +
      '<section data-sec-pane="evidence" hidden><div class="lay-sec-empty"><i class="fas fa-camera"></i><strong>No evidence available</strong><small>Evidence records are not exposed by the current read-only Security Map API.</small></div></section></div>';
    el.card.innerHTML = html;
    el.card.classList.add('open','security-inspector');
    el.card.querySelector('.lay-sec-close').onclick = closeSecurityCard;
    el.card.querySelectorAll('[data-sec-tab]').forEach(function(b) {
      b.onclick = function(){ switchSecurityCardTab(b.dataset.secTab); };
    });
    el.card.querySelectorAll('.lay-sec-locate').forEach(function(b) {
      b.onclick = function() {
        var m=markers.find(function(x){ return String(x.id)===String(b.dataset.markerId); });
        if(m) { closeSecurityCard(); focusMarker(m); }
      };
    });
    el.card.querySelectorAll('.lay-sec-camera-thumb[data-preview-src]').forEach(function(b) {
      b.onclick = function() {
        var w = window.open(b.dataset.previewSrc, '_blank', 'noopener');
        if (!w) { b.classList.add('preview-blocked'); }
      };
    });
    if (zone && zone.id != null) {
      getJSON('/api/security-map/alarms/' + encodeURIComponent(zone.id) + '/events').then(function(j) {
        if (token !== securityCardToken || !el.card.classList.contains('open')) return;
        var pane=el.card.querySelector('[data-sec-pane="events"]');
        if(pane) pane.innerHTML=securityEventsPane(j.events || []);
      }).catch(function() {
        if(token !== securityCardToken) return;
        var pane=el.card.querySelector('[data-sec-pane="events"]');
        if(pane) pane.innerHTML='<div class="lay-sec-empty">Unable to load event history.</div>';
      });
    } else {
      var pane=el.card.querySelector('[data-sec-pane="events"]');
      if(pane) pane.innerHTML='<div class="lay-sec-empty">No alarm zone is linked to this door.</div>';
    }
    el.card.onwheel = function(e){ e.stopPropagation(); };
  }
  function closeSecurityCard() {
    securityCardToken++;
    if (el.card) {
      el.card.classList.remove('open','security-inspector');
      el.card.innerHTML='';
    }
    securityCardEntity = null;
  }
  function zoneForDoor(doorId) {
    for (var i = 0; i < securityZones.length; i++) {
      if (String(securityZones[i].linked_door_id) === String(doorId) && securityZones[i].merged_on_plan) return securityZones[i];
    }
    return null;
  }
  function showSecurityDoor(door) { openSecurityCard(door, 'door'); }
  function showSecurityZone(zone) { openSecurityCard(zone, 'zone'); }

  function renderSecurityLayers() {
    if (!el['security-layer']) return;
    var layer = el['security-layer'];
    layer.innerHTML = '';
    layer.style.display = (doorsVisible || alarmsVisible) ? 'block' : 'none';
    if (!plan) { updateAlarmHud(); return; }

    if (doorsVisible) {
      securityDoors.forEach(function (d) {
        var z = alarmsVisible ? zoneForDoor(d.id) : null;
        var state = z ? z.state : 'normal';
        var sourceClass = String(d.source || '').toLowerCase() === 'ocs' ? ' src-ocs' : '';
        var pin = mk('button', 'lay-security-door' + sourceClass + (z && z.state === 'alarm' ? ' is-alarming' : '') +
          (z && z.state === 'trouble' ? ' is-trouble' : '') + (z && z.state === 'bypass' ? ' is-bypass' : ''));
        pin.type = 'button';
        pin.dataset.doorId = d.id;
        pin.style.left = (Number(d.x) * W) + 'px';
        pin.style.top = (Number(d.y) * H) + 'px';
        pin.title = (d.name || 'Door') + (z ? ' · ' + z.state + ' · ' + (z.last_cid_desc || '') : '');
        pin.appendChild(mk('i', 'fas fa-door-closed lay-security-door-icon'));
        pin.appendChild(mk('span', 'lay-security-label', d.name || 'Door'));
        if (z) {
          var badge = mk('span', 'lay-security-badge alarm-badge-mini' +
            (z.state === 'alarm' ? ' badge-alarm' : z.state === 'trouble' ? ' badge-trouble' : ' badge-bypass'));
          badge.innerHTML = z.state === 'trouble'
            ? '<i class="fas fa-wrench"></i>'
            : '<svg class="lay-security-badge-bell" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
          pin.appendChild(badge);
        }
        pin.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); showSecurityDoor(d); });
        layer.appendChild(pin);
      });
    }

    if (alarmsVisible) {
      securityZones.forEach(function (z) {
        if ((z.merged_on_plan && doorsVisible) || z.x == null || z.y == null) return;
        var stateClass = z.state === 'alarm' ? ' st-alarm' : z.state === 'trouble' ? ' st-trouble' : z.state === 'bypass' ? ' st-bypass' : '';
        var pin = mk('button', 'lay-security-alarm' + stateClass);
        pin.type = 'button';
        pin.dataset.zoneId = z.id;
        pin.style.left = (Number(z.x) * W) + 'px';
        pin.style.top = (Number(z.y) * H) + 'px';
        pin.title = (z.name || 'Alarm zone') + ' · ' + z.state + ' · ' + (z.last_cid_desc || '');
        pin.appendChild(mk('span', 'lay-security-diamond'));
        if (z.state === 'trouble') {
          pin.appendChild(mk('i', 'fas fa-wrench lay-security-alarm-icon'));
        } else {
          var bell = mk('span', 'lay-security-alarm-icon');
          bell.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 21h4" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/><path d="M12 2v1" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>';
          pin.appendChild(bell);
        }
        if (z.state === 'trouble') pin.appendChild(mk('span', 'lay-security-fault', '!'));
        pin.appendChild(mk('span', 'lay-security-label', (z.state === 'trouble' ? '⚠ ' : '') + (z.name || ('Zone ' + z.zone_no))));
        pin.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); showSecurityZone(z); });
        layer.appendChild(pin);
      });
    }

    el['doors-toggle'].classList.toggle('on', doorsVisible);
    el['alarms-toggle'].classList.toggle('on', alarmsVisible);
    el['doors-toggle'].textContent = '🚪 Doors (' + securityDoors.length + ')';
    el['alarms-toggle'].textContent = '⚠ Alarms (' + securityZones.length + ')';
    updateAlarmHud();
  }

  function securityMapUrl(mapId, endpoint) {
    var qs = 'name=' + encodeURIComponent(plan && plan.name || '') +
      '&building=' + encodeURIComponent(plan && plan.building || '');
    return '/api/security-map/' + mapId + '/' + endpoint + '?' + qs;
  }

  function loadSecurityMapData(mapId) {
    if (!mapId) return Promise.resolve();
    return Promise.all([
      getJSON(securityMapUrl(mapId, 'doors')).catch(function () { securitySourceError = true; return { ok: false, doors: [] }; }),
      getJSON(securityMapUrl(mapId, 'alarms')).catch(function () { securitySourceError = true; return { ok: false, zones: [], low_battery_panels: [] }; })
    ]).then(function (r) {
      securityDoors = r[0].doors || [];
      securityZones = r[1].zones || [];
      if (r[0].ok !== false && r[1].ok !== false) securitySourceError = false;
      renderSecurityLayers();
    });
  }

  function updateAlarmHud() {
    if (!el['alarm-hud']) return;
    var count = activeAlarms.length;
    var lowCount = lowBatteryPanels.length;
    var show = count > 0 || lowCount > 0 || securitySourceError;
    el['alarm-hud'].hidden = !show;
    el['alarm-next'].hidden = count === 0;
    el['alarm-mute'].hidden = count === 0;
    if (count) {
      var top = activeAlarms[0];
      el['alarm-next'].textContent = '🚨 ' + count + ' active alarm(s) · ' + (top.door_name || top.name || ('Zone ' + top.zone_no)) + ' — ' + (top.map_name || top.panel_name || '');
      el['alarm-mute'].textContent = sirenMuted ? 'Siren muted' : 'Mute siren';
    }
    el['panel-battery'].hidden = lowCount === 0;
    el['panel-battery'].textContent = lowCount ? '⚠ Low battery: ' + lowBatteryPanels.map(function (p) { return p.name; }).join(', ') : '';
    if (securitySourceError && !count && !lowCount) {
      el['alarm-next'].hidden = false;
      el['alarm-next'].textContent = 'Security Map datasource unavailable';
      el['alarm-next'].disabled = true;
    } else {
      el['alarm-next'].disabled = false;
    }
  }

  function playAlarmTone() {
    if (sirenMuted || !activeAlarms.length || !audioCtx || audioCtx.state !== 'running') return;
    var t = audioCtx.currentTime + 0.02;
    [880, 1175].forEach(function (hz, i) {
      var osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(hz, t + i * 0.22);
      gain.gain.setValueAtTime(0.0001, t + i * 0.22);
      gain.gain.exponentialRampToValueAtTime(0.16, t + i * 0.22 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.22 + 0.2);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(t + i * 0.22); osc.stop(t + i * 0.22 + 0.22);
    });
  }

  function stopAlarmSiren() {
    if (sirenTimer) clearInterval(sirenTimer);
    sirenTimer = null;
  }

  function syncAlarmSiren() {
    if (!activeAlarms.length || sirenMuted) { stopAlarmSiren(); return; }
    if (!sirenTimer) {
      playAlarmTone();
      sirenTimer = setInterval(playAlarmTone, 1600);
    }
  }

  function unlockAlarmAudio() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().then(syncAlarmSiren).catch(function () {});
      else syncAlarmSiren();
    } catch (e) {}
  }

  function focusActiveAlarm(a) {
    if (!a || a.map_id == null || a.x == null || a.y == null) {
      el.note.textContent = 'ALARM: ' + (a && (a.name || a.door_name) || 'Zone') + ' — vị trí chưa được gắn trên mặt bằng.';
      return;
    }
    var go = function () {
      centerOn({ x: Number(a.x), y: Number(a.y) }, Math.max(1, fitS * 3.5));
      var pin = a.linked_door_id
        ? el['security-layer'].querySelector('[data-door-id="' + a.linked_door_id + '"]')
        : el['security-layer'].querySelector('[data-zone-id="' + a.id + '"]');
      if (pin) {
        pin.classList.add('alarm-focus');
        setTimeout(function () { pin.classList.remove('alarm-focus'); }, 5000);
      }
      el.note.textContent = '🚨 ALARM: ' + (a.door_name || a.name || ('Zone ' + a.zone_no)) + ' · ' + (a.map_name || a.panel_name || '');
    };
    var target = plans.filter(function (p) {
      return Number(p.id) === Number(a.map_id) ||
        (String(p.name || '').toLowerCase() === String(a.map_name || '').toLowerCase() &&
         String(p.building || '').toLowerCase() === String(a.map_building || '').toLowerCase());
    })[0];
    if (!target) {
      el.note.textContent = 'ALARM: ' + (a.door_name || a.name || 'Zone') + ' — không tìm thấy tầng tương ứng trong Camera Layout.';
      return;
    }
    if (Number(plan && plan.id) === Number(target.id)) go();
    else openPlan(target.id).then(go);
  }

  function pollSecurityState() {
    if (securityPollBusy || !el.overlay || !el.overlay.classList.contains('active')) return;
    securityPollBusy = true;
    getJSON('/api/security-map/state').then(function (j) {
      var next = j.active_alarms || [];
      var newAlarm = null;
      if (securityStateReady) {
        next.some(function (a) {
          var key = alarmKey(a);
          if (!seenAlarmKeys[key]) { newAlarm = a; return true; }
          return false;
        });
      }
      seenAlarmKeys = {};
      next.forEach(function (a) { seenAlarmKeys[alarmKey(a)] = true; });
      activeAlarms = next;
      lowBatteryPanels = j.low_battery_panels || [];
      securitySourceError = false;
      if (!securityStateReady) securityStateReady = true;
      if (newAlarm) sirenMuted = false;
      if (j.alarm_stamp !== securityStamp) {
        securityStamp = j.alarm_stamp || '';
        if (plan) loadSecurityMapData(plan.id);
      }
      syncAlarmSiren();
      updateAlarmHud();
      if (newAlarm) focusActiveAlarm(newAlarm);
    }).catch(function () {
      securitySourceError = true;
      updateAlarmHud();
    }).finally(function () { securityPollBusy = false; });
  }

  function openPlan(id) {
    var p = plans.filter(function (x) {
      return x.id === id;
    })[0];

    if (!p)
      return Promise.resolve();

    plan = p;
    selId = null;

    closeSecurityCard();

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

    el.img.src =
      API + '/' + p.id + '/image?v=' + p.version + '.' + p.image_rev;

    return Promise.all([
      getJSON(API + '/' + id + '/markers'),
      getJSON(securityMapUrl(id, 'doors')).catch(function () { securitySourceError = true; return { ok: false, doors: [] }; }),
      getJSON(securityMapUrl(id, 'alarms')).catch(function () { securitySourceError = true; return { ok: false, zones: [] }; }),
      imgReady
    ]).then(function (r) {
      if (token !== loadToken)
        return;

      markers = r[0].markers;
      securityDoors = r[1].doors || [];
      securityZones = r[2].zones || [];

      el.note.textContent = '';

      drawAll();
      fit();
      applyNames();
      renderSecurityLayers();

      el.pdf.disabled = false;
    }).catch(function (e) {
      el.note.textContent = T().loadFail + ': ' + e.message;
    });
  }

  function reload(first) {
    return getJSON(API + '/maps').then(function (j) {
      plans = j.maps;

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

      var cur = plans.filter(function (x) {
        return x.id === plan.id;
      })[0];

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

      return Promise.all([
        getJSON(API + '/' + cur.id + '/markers'),
        getJSON(securityMapUrl(cur.id, 'doors')).catch(function () { securitySourceError = true; return { ok: false, doors: [] }; }),
        getJSON(securityMapUrl(cur.id, 'alarms')).catch(function () { securitySourceError = true; return { ok: false, zones: [] }; })
      ]).then(function (r) {
        markers = r[0].markers;
        securityDoors = r[1].doors || [];
        securityZones = r[2].zones || [];

        drawAll();
        applyNames();
        renderSecurityLayers();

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
    clearInterval(securityTimer);
    document.removeEventListener('pointerdown', unlockAlarmAudio);
    document.removeEventListener('keydown', unlockAlarmAudio);
    document.addEventListener('pointerdown', unlockAlarmAudio, { passive: true });
    document.addEventListener('keydown', unlockAlarmAudio, { passive: true });

    timer = setInterval(function () {
      reload(false);
    }, REFRESH_MS);
    securityTimer = setInterval(pollSecurityState, 2500);
    pollSecurityState();
  }

  function close() {
    if (!built) return;

    el.overlay.classList.remove('active');

    clearInterval(timer);
    clearInterval(securityTimer);
    timer = null;
    securityTimer = null;
    stopAlarmSiren();
    document.removeEventListener('pointerdown', unlockAlarmAudio);
    document.removeEventListener('keydown', unlockAlarmAudio);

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