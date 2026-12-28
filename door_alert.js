/* door_alert.js — hộp cảnh báo giữa màn hình: vị trí, tên, ảnh camera gần nhất */
(function () {
  var POLL_MS = 2500, MAX_SHOW = 3;
  var box = null, cards = {}, hidden = {}, busy = false;

  // Đèn báo động tự vẽ (SVG), nhấp nháy bằng CSS
  var BEACON = '<svg viewBox="0 0 120 120" width="100%" height="100%" aria-hidden="true">' +
    '<circle class="da-glow" cx="60" cy="62" r="50" fill="#fde047"/>' +
    '<g class="da-rays" stroke="#fde047" stroke-width="7" stroke-linecap="round">' +
    '<path d="M60 6V20M22 20L32 31M98 20L88 31M6 58H22M98 58H114"/></g>' +
    '<path d="M32 92V62a28 28 0 0 1 56 0v30Z" fill="#ef4444" stroke="#fff" stroke-width="3"/>' +
    '<circle class="da-lamp" cx="60" cy="68" r="14" fill="#fef08a"/>' +
    '<path d="M42 80V62a18 18 0 0 1 14-17" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" opacity=".7"/>' +
    '<rect x="22" y="90" width="76" height="20" rx="6" fill="#111827" stroke="#fff" stroke-width="3"/></svg>';

  var style = document.createElement('style');
  style.textContent = '.da-glow{animation:daGlow .7s steps(2,jump-none) infinite}' +
    '.da-rays,.da-lamp{animation:daBlink .7s steps(2,jump-none) infinite}' +
    '@keyframes daGlow{from{opacity:.55}to{opacity:0}}' +
    '@keyframes daBlink{from{opacity:1}to{opacity:.15}}';
  document.head.appendChild(style);

  function mk(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }
  function icon(name) {
    var i = mk('i');
    i.className = 'fas ' + name;
    return i;
  }
  function getJSON(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function same(a, b) {
    return String(a || '').toLowerCase() === String(b || '').toLowerCase();
  }

  // Camera gần vị trí báo động nhất trên cùng tầng
  function nearestCamera(a) {
    if (a.x == null || a.y == null) return Promise.resolve(null);
    return getJSON('/api/layout/maps').then(function (j) {
      var map = j.maps.filter(function (p) {
        return same(p.name, a.map_name) && same(p.building, a.map_building);
      })[0] || j.maps.filter(function (p) { return Number(p.id) === Number(a.map_id); })[0];
      if (!map) return null;
      return getJSON('/api/layout/' + map.id + '/markers').then(function (r) {
        var best = null;
        r.markers.forEach(function (m) {
          var ch = /(\d+\.\d+\.\d+\.\d+)\s+CH(\d+)/i.exec(String(m.channels || ''));
          if (!ch || m.planned) return;
          // tính theo tỉ lệ thật của bản vẽ
          var d = Math.hypot((m.x - a.x) * (map.width || 1), (m.y - a.y) * (map.height || 1));
          if (!best || d < best.d) best = { d: d, marker: m, nvr: ch[1], ch: ch[2] };
        });
        return best;
      });
    });
  }

  function createCard(a, key) {
    var card = mk('div', 'display:flex;flex-wrap:wrap;flex:0 0 auto;gap:16px;align-items:center;padding:18px;box-sizing:border-box;' +
      'width:min(900px,94vw);background:#b91c1c;color:#fff;border:3px solid #fff;border-radius:14px;' +
      'font:15px Arial,sans-serif;box-shadow:0 12px 50px rgba(0,0,0,.6)');
    var pic = mk('div', 'width:min(360px,100%);aspect-ratio:16/9;flex:0 0 auto;background:#0f172a;display:flex;' +
      'align-items:center;justify-content:center;font-size:12px', 'Đang tải ảnh…');

    var info = mk('div', 'flex:1;min-width:240px;line-height:1.7');
    var title = mk('div', 'font-size:22px;font-weight:700');
    title.appendChild(icon('fa-bell'));
    title.appendChild(document.createTextNode(' CẢNH BÁO: ' + (a.door_name || a.name || 'Zone ' + a.zone_no)));
    var place = [a.map_building, a.map_name, a.panel_name && 'Tủ ' + a.panel_name,
      a.zone_no != null && 'Zone ' + a.zone_no].filter(Boolean).join(' · ');
    var time = a.active_since ? new Date(a.active_since).toLocaleString() : '—';
    var camLine = mk('div', 'font-size:12px;opacity:.85');
    info.appendChild(title);
    info.appendChild(mk('div', null, 'Vị trí: ' + (place || 'chưa gắn trên mặt bằng')));
    info.appendChild(mk('div', null, 'Thời gian: ' + time));
    info.appendChild(camLine);

    var btnCss = 'border:0;border-radius:6px;padding:8px 12px;cursor:pointer;font-weight:700;';
    var go = mk('button', btnCss + 'background:#fff;color:#b91c1c;display:none', 'Xem vị trí');
    var close = mk('button', btnCss + 'background:transparent;color:#fff;font-size:22px', '×');
    go.type = close.type = 'button';
    close.title = 'Ẩn cảnh báo này (không tắt còi)';
    close.onclick = function () {
      dismiss(key);
    };

    var beacon = mk('div', 'width:110px;height:110px;flex:0 0 110px');
    beacon.innerHTML = BEACON;

    [beacon, pic, info, go, close].forEach(function (n) { card.appendChild(n); });

    nearestCamera(a).then(function (cam) {
      if (!cam) { pic.textContent = 'Không có camera'; return; }
      var src = '/api/camera-thumb?nvr_ip=' + encodeURIComponent(cam.nvr) + '&channel=' + cam.ch;
      var img = mk('img', 'width:100%;height:100%;object-fit:cover;cursor:pointer');
      img.alt = cam.marker.name || 'Camera';
      img.onclick = function () { window.open(src, '_blank', 'noopener'); };
      img.onerror = function () { pic.textContent = 'Không tải được ảnh'; };
      img.src = src;
      pic.textContent = '';
      pic.appendChild(img);
      camLine.textContent = 'Camera gần nhất: ' + (cam.marker.name || cam.nvr + ' CH' + cam.ch);
      go.style.display = '';
      go.onclick = function () {
        if (!window.LayoutViewer) return;
        Object.keys(cards).forEach(dismiss); // đóng hộp để thấy layout
        window.LayoutViewer.open({
          lang: typeof CURRENT_LANG !== 'undefined' ? CURRENT_LANG : 'vi',
          locate: { ip: cam.marker.ip, name: cam.marker.name, nvr: cam.nvr, ch: cam.ch }
        });
      };
    }).catch(function () { pic.textContent = 'Không tải được ảnh'; });

    return card;
  }

  function dismiss(key) {
    hidden[key] = true;
    if (cards[key]) cards[key].remove();
    delete cards[key];
    toggle();
  }
  function toggle() {
    if (box) box.style.display = Object.keys(cards).length ? 'flex' : 'none';
  }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !Object.keys(cards).length) return;
    e.stopImmediatePropagation();
    Object.keys(cards).forEach(dismiss);
  }, true);

  function render(alarms) {
    if (!box) {
      box = mk('div', 'position:fixed;inset:0;z-index:9600;display:none;flex-direction:column;align-items:center;' +
        'justify-content:safe center;gap:12px;padding:16px;overflow:auto;background:rgba(0,0,0,.65)');
      box.id = 'door-alert';
      document.body.appendChild(box);
    }
    var keep = {};
    alarms.forEach(function (a) {
      // lọc chỉ cửa từ đã liên kết: if (!a.linked_door_id) return;
      var key = a.id + ':' + (a.active_since || '');
      if (hidden[key] || Object.keys(keep).length >= MAX_SHOW) return;
      keep[key] = true;
      if (!cards[key]) {
        cards[key] = createCard(a, key);
        box.insertBefore(cards[key], box.firstChild);
      }
    });
    Object.keys(cards).forEach(function (key) {
      if (!keep[key]) { cards[key].remove(); delete cards[key]; }
    });
    toggle();
  }

  function poll() {
    if (busy) return;
    busy = true;
    getJSON('/api/security-map/state')
      .then(function (j) { render(j.active_alarms || []); })
      .catch(function () { /* giữ nguyên cảnh báo đang hiện */ })
      .finally(function () { busy = false; });
  }

  setInterval(poll, POLL_MS);
  poll();
})();