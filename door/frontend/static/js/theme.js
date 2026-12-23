/* Light / dark theme switch (header). The choice is per browser (localStorage);
 the <head> of base.html applies it before first paint so there is no flash.
 Pages that embed Grafana listen for "themechange" to follow along. */
(function () {
    var KEY = 'nm-theme';
    var root = document.documentElement;

    function apply(theme) {
        if (theme === 'dark') {
            root.setAttribute('data-theme', 'dark');
            root.setAttribute('data-bs-theme', 'dark');
        } else {
            root.removeAttribute('data-theme');
            root.removeAttribute('data-bs-theme');
        }
        try { localStorage.setItem(KEY, theme); } catch (e) { /* private mode: session only */ }
        document.dispatchEvent(new CustomEvent('themechange', { detail: { theme: theme } }));
    }

    window.currentTheme = function () {
        return root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    };

    document.addEventListener('DOMContentLoaded', function () {
        var box = document.getElementById('themeSwitch');
        if (!box) return;
        box.checked = window.currentTheme() === 'dark';
        var knob = document.querySelector('.theme-switch .ts-knob i');
        if (knob) knob.className = box.checked ? 'fas fa-moon' : 'fas fa-sun';
        box.addEventListener('change', function () {
            apply(box.checked ? 'dark' : 'light');
            var icon = document.querySelector('.theme-switch .ts-knob i');
            if (icon) icon.className = box.checked ? 'fas fa-moon' : 'fas fa-sun';
        });
    });
})();
