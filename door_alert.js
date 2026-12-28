/* door_alert.js — thanh cảnh báo ở đầu trang: vị trí, tên, ảnh camera gần nhất */
(function () {
  var POLL_MS = 2500, MAX_SHOW = 3;
  var box = null, cards = {}, hidden = {}, busy = false;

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
    var card = mk('div', 'display:flex;gap:12px;align-items:center;padding:8px 14px;background:#b91c1c;color:#fff;' +
      'border-bottom:2px solid #fff;font:14px Arial,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35)');
    var pic = mk('div', 'width:160px;height:90px;flex:0 0 160px;background:#0f172a;display:flex;' +
      'align-items:center;justify-content:center;font-size:12px', 'Đang tải ảnh…');

    var info = mk('div', 'flex:1;min-width:0;line-height:1.55');
    var title = mk('div', 'font-size:18px;font-weight:700');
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
      hidden[key] = true;
      card.remove();
      delete cards[key];
    };

    [pic, info, go, close].forEach(function (n) { card.appendChild(n); });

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
        window.LayoutViewer.open({
          lang: typeof CURRENT_LANG !== 'undefined' ? CURRENT_LANG : 'vi',
          locate: { ip: cam.marker.ip, name: cam.marker.name, nvr: cam.nvr, ch: cam.ch }
        });
      };
    }).catch(function () { pic.textContent = 'Không tải được ảnh'; });

    return card;
  }

  function render(alarms) {
    if (!box) {
      box = mk('div', 'position:fixed;top:0;left:0;right:0;z-index:9600;max-height:50vh;overflow:auto');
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