/* process.js
 * Hiển thị icon Network ở góc phải card Camera
 * Click để mở MONITOR_FLASK_URL
 */

(function () {
    'use strict';

    var MONITOR_URL = window.MONITOR_FLASK_URL || '';

    function $(id) {
        return document.getElementById(id);
    }

    function buildIcon() {

    var processBox = document.getElementById('pr-mini');

    // chờ ProcessPanel tạo xong
    if (!processBox || $('monitor-mini')) {
        return;
    }

    var box = document.createElement('div');
    box.id = 'monitor-mini';
    box.className = 'monitor-mini';

    box.innerHTML = `
        <svg viewBox="0 0 24 24"
             width="20"
             height="20"
             fill="none"
             stroke="currentColor"
             stroke-width="2"
             stroke-linecap="round"
             stroke-linejoin="round">
            <circle cx="12" cy="5" r="2"></circle>
            <circle cx="5" cy="18" r="2"></circle>
            <circle cx="19" cy="18" r="2"></circle>

            <line x1="12" y1="7" x2="12" y2="10"></line>
            <line x1="12" y1="10" x2="5" y2="16"></line>
            <line x1="12" y1="10" x2="19" y2="16"></line>
        </svg>
    `;

    box.title = 'Monitor Network';

    box.addEventListener('click', function (e) {
        e.stopPropagation();

        if (MONITOR_URL) {
            window.open(MONITOR_URL, '_blank');
        }
    });

    // tạo container chứa icon + process
    var wrapper = document.createElement('div');
    wrapper.className = 'top-tools';

    processBox.parentNode.insertBefore(wrapper, processBox);

    wrapper.appendChild(box);
    wrapper.appendChild(processBox);
}

    function addStyle() {
        if (document.getElementById('monitor-mini-style')) return;

        var style = document.createElement('style');
        style.id = 'monitor-mini-style';

        style.innerHTML = `
            .top-tools{
    position:absolute;
    top:2px;
    right:2px;

    display:flex;
    align-items:flex-start;
    gap:3px;

    z-index:1000;
}

.monitor-mini{
    width:36px;
    height:36px;

    display:flex;
    align-items:center;
    justify-content:center;

    background:#111827;
    border:1px solid #2e2e2e;
    border-radius:4px;

    color:#fff;
    cursor:pointer;
    flex-shrink:0;

    transition:all .2s ease;
}

.monitor-mini:hover{
    background:#1677ff;
    border-color:#69b1ff;
    transform:scale(1.05);
}

.monitor-mini svg{
    pointer-events:none;
}

/* bỏ định vị cũ của process */
.pr-mini{
    position:static !important;
    margin:0 !important;
    min-width:90px;
}
        `;

        document.head.appendChild(style);
    }

    function init() {

    addStyle();

    var timer = setInterval(function () {
        if (document.getElementById('pr-mini')) {
            clearInterval(timer);
            buildIcon();
        }
    }, 200);
}

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();