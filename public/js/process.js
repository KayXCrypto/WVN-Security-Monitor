/* process.js — Biểu đồ mini trạng thái xử lý (Not Start / Ongoing / Close) ở góc phải ô "Camera offline".
 * Bấm vào biểu đồ -> mở popup NHÚNG trang Flask camera_offline_record (iframe).
 * Việc đăng nhập khi bấm "chỉnh sửa" do chính trang Flask xử lý (dùng chung LDAP với server.js).
 *
 * Địa chỉ trang Flask: đặt trước khi nạp file này, ví dụ trong index.html:
 *     <script>window.PROCESS_FLASK_URL = '/camera_offline/';</script>
 * Mặc định: <cùng host>:5000
 * Số liệu biểu đồ: MQTT dashboard -> data.camera_process = { not_start, ongoing, close }
 */
(function () {
    'use strict';

    var FLASK_URL = window.PROCESS_FLASK_URL || (location.protocol + '//' + location.hostname + ':5002/');

    var STATUSES = [
        { key: 'not_start', value: 'Not Start', color: '#e83333' },
        { key: 'ongoing', value: 'On-going', color: '#faad14' },
        { key: 'close', value: 'Close', color: '#33aa33' }
    ];

    var I18N = {
        zh: {
            title: '处理进度', miniHint: '点击查看处理记录', popupTitle: '摄像头离线处理记录',
            not_start: '未开始', ongoing: '处理中', close: '已关闭'
        },
        vi: {
            title: 'Tiến độ xử lý', miniHint: 'Bấm để xem bản ghi xử lý', popupTitle: 'Bản ghi xử lý camera offline',
            not_start: 'Chưa làm', ongoing: 'Đang xử lý', close: 'Đã đóng'
        },
        en: {
            title: 'Handling progress', miniHint: 'Click to view handling records', popupTitle: 'Camera offline handling records',
            not_start: 'Not Start', ongoing: 'On-going', close: 'Closed'
        }
    };

    var lang = 'zh';
    try { lang = localStorage.getItem('lang') || 'zh'; } catch (e) { /* bỏ qua */ }

    var counts = { not_start: 0, ongoing: 0, close: 0 };
    // Số liệu lần trước (lưu trong trình duyệt) để vẽ biểu đồ ngay khi tải trang, không phải chờ MQTT
    try {
        var cached = JSON.parse(localStorage.getItem('pr_counts') || 'null');
        if (cached) counts = {
            not_start: Number(cached.not_start) || 0,
            ongoing: Number(cached.ongoing) || 0,
            close: Number(cached.close) || 0
        };
    } catch (e) { /* bỏ qua */ }
    var built = false, closeTimer = null;
    var el = {};

    function T() { return I18N[lang] || I18N.en; }
    function $(id) { return document.getElementById(id); }
    function mk(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }
    function statusByKey(k) {
        for (var i = 0; i < STATUSES.length; i++) if (STATUSES[i].key === k) return STATUSES[i];
        return null;
    }

    /* ───────────── Biểu đồ mini ở góc phải ô camera ───────────── */

    // Nơi đặt biểu đồ: trong .top-tools nếu đã có (do quick_link.js tạo), chưa có thì đặt tạm ở card
    function miniParent() {
        var card = document.querySelector('.card-camera');
        if (!card) return null;
        return card.querySelector('.top-tools') || card;
    }

    function placeMini() {
        if (!el.mini) return;
        var p = miniParent();
        if (p && el.mini.parentNode !== p) p.appendChild(el.mini);
    }

    // Biểu đồ được ẩn (visibility:hidden) cho tới khi vào đúng chỗ -> không thấy nó nhảy vị trí.
    // Hiện NGAY khi .top-tools đã có; nếu chưa có thì chờ nó xuất hiện (tối đa 300 ms), không chờ tải xong trang.
    function revealMini() {
        placeMini();
        if (el.mini) el.mini.classList.add('pr-ready');
    }

    function waitAndReveal() {
        var card = document.querySelector('.card-camera');
        if (!card || card.querySelector('.top-tools')) { revealMini(); return; }

        var done = false, mo = null;
        function finish() {
            if (done) return;
            done = true;
            if (mo) mo.disconnect();
            revealMini();
        }
        if (window.MutationObserver) {
            mo = new MutationObserver(function () {
                if (card.querySelector('.top-tools')) finish();
            });
            mo.observe(card, { childList: true, subtree: true });
        }
        setTimeout(finish, 300);
    }

    function buildMini() {
        var card = document.querySelector('.card-camera');
        if (!card || $('pr-mini')) return;

        var box = mk('div', 'pr-mini'); box.id = 'pr-mini'; box.dataset.status = 'all';
        box.innerHTML = '<div class="pr-mini-title"></div><div class="pr-bars"></div><div class="pr-labels"></div>';
        var bars = box.querySelector('.pr-bars'), labels = box.querySelector('.pr-labels');

        STATUSES.forEach(function (s) {
            var b = mk('div', 'pr-bar'); b.dataset.status = s.key;
            b.innerHTML = '<span class="pr-num" style="color:' + s.color + '">0</span>' +
                '<i class="pr-fill" style="background:' + s.color + '"></i>';
            bars.appendChild(b);
            var l = mk('span', 'pr-lbl'); l.dataset.status = s.key;
            labels.appendChild(l);
        });

        box.addEventListener('click', function (e) {
            var t = e.target.closest('[data-status]');
            openPopup(t ? t.dataset.status : 'all');
        });

        el.mini = box;
        (miniParent() || card).appendChild(box);   // đang ẩn nên chưa nhìn thấy
        renderMini();
        waitAndReveal();
    }

    function renderMini() {
        if (!el.mini) return;
        var t = T(), max = Math.max(1, counts.not_start, counts.ongoing, counts.close);
        el.mini.querySelector('.pr-mini-title').textContent = t.title;
        el.mini.title = t.miniHint;
        STATUSES.forEach(function (s) {
            var n = counts[s.key] || 0;
            var bar = el.mini.querySelector('.pr-bar[data-status="' + s.key + '"]');
            bar.querySelector('.pr-num').textContent = n;
            bar.querySelector('.pr-fill').style.height = Math.round(2 + 16 * n / max) + 'px';
            el.mini.querySelector('.pr-lbl[data-status="' + s.key + '"]').textContent = t[s.key];
        });
    }

    function update(c) {
        if (!c) return;
        counts = {
            not_start: Number(c.not_start) || 0,
            ongoing: Number(c.ongoing) || 0,
            close: Number(c.close) || 0
        };
        try { localStorage.setItem('pr_counts', JSON.stringify(counts)); } catch (e) { /* bỏ qua */ }
        renderMini();
    }

    // Lấy số liệu mới ngay (sau khi sửa ở popup), không chờ chu kỳ 30 giây của MQTT
    function refreshCounts() {
        return fetch('/api/process/counts', { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (j) { if (j && j.success) update(j.counts); })
            .catch(function () { /* giữ số cũ */ });
    }

    /* ───────────── Popup nhúng trang Flask ───────────── */
    function build() {
        if (built) return; built = true;

        var o = mk('div', 'overlay'); o.id = 'pr-overlay';
        o.innerHTML =
            '<div class="modal pr-modal">' +
            '<div class="modal-header">' +
            '<div class="modal-header-title" id="pr-title"></div>' +
            '<button class="modal-close-btn" id="pr-x" type="button">&times;</button>' +
            '</div>' +
            '<iframe class="pr-frame" id="pr-frame" title="camera offline record"></iframe>' +
            '</div>';
        document.body.appendChild(o);

        el.overlay = o; el.title = $('pr-title'); el.frame = $('pr-frame');
        $('pr-x').onclick = closePopup;
        el.title.textContent = T().popupTitle;

        document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape' && el.overlay.classList.contains('active')) closePopup();
        });

        // Tin nhắn từ trang Flask (chỉ nhận từ đúng iframe này)
        window.addEventListener('message', function (ev) {
            if (!el.frame || ev.source !== el.frame.contentWindow) return;
            if (ev.data && ev.data.type === 'process-updated') refreshCounts();
        });
    }

    function flaskUrl(statusValue) {
        var sep = FLASK_URL.indexOf('?') >= 0 ? '&' : '?';
        return FLASK_URL + sep + 'embed=1&status=' + encodeURIComponent(statusValue);
    }

    function openPopup(key) {
        build();
        clearTimeout(closeTimer);

        var topTools = document.querySelector('.top-tools');
        if (topTools) topTools.style.display = 'none';

        var s = statusByKey(key);
        el.title.textContent = T().popupTitle;
        el.frame.src = flaskUrl(s ? s.value : 'all');   // nạp lại mỗi lần mở để có dữ liệu mới
        el.overlay.classList.add('active');
    }

    function closePopup() {
        if (!built) return;
        el.overlay.classList.remove('active');

        var topTools = document.querySelector('.top-tools');
        if (topTools) topTools.style.display = 'flex';

        // Báo trang Flask đăng xuất (giống popup camera: đóng là đăng xuất), rồi dọn iframe
        try { el.frame.contentWindow.postMessage({ type: 'logout' }, '*'); } catch (e) { /* bỏ qua */ }
        closeTimer = setTimeout(function () { el.frame.src = 'about:blank'; }, 600);
        refreshCounts();
    }

    /* ───────────── Khởi tạo / API công khai ───────────── */
    function setLang(l) {
        lang = l;
        renderMini();
        if (built) el.title.textContent = T().popupTitle;
    }

    function init() { buildMini(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    window.ProcessPanel = { update: update, setLang: setLang, open: openPopup, refresh: refreshCounts };
})();