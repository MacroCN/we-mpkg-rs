/**
 * 主题引导：index.html 与 downloads.html 共用，必须在样式表之前同步引入。
 *
 * 职责（只有这三件，切换/持久化仍在各页面与原生层的逻辑里）：
 *   1. 在 CSS 生效前定好 data-theme / data-theme-mode，避免刷新时先闪一下反色；
 *   2. 同步 <meta name="theme-color">，让状态栏/地址栏底色跟首屏一致；
 *   3. 没有原生桥的页面（浏览器里的远程模式、独立下载页）自己监听系统深浅色变化。
 *
 * 主题模式的唯一权威来源是原生的 ui_prefs/theme（Compose 主界面与网页兜底共用一套），
 * 有桥就读它；浏览器模式才退回 localStorage。判定优先级：
 * 原生模式 > 原生 isNightMode > matchMedia > 深色。
 * 兜底取深色：所有 fallback 必须是同一个值，否则桥抛异常时会先按浅色画、
 * 再被 app.js 纠正成深色，正好是引导脚本想避免的那一次闪烁。
 */
(function () {
  var KEY = 'themeMode';
  var DARK_BG = '#0f1720';
  var LIGHT_BG = '#f4f5f7';

  function hasBridge() {
    return !!(window.Android && typeof window.Android.isNightMode === 'function');
  }

  function readMode() {
    if (window.Android && typeof window.Android.getThemeMode === 'function') {
      try {
        var m = window.Android.getThemeMode();
        if (/^(auto|light|dark)$/.test(m || '')) return m;
      } catch (e) { /* 桥异常退回 localStorage */ }
    }
    var mode = 'auto';
    try { mode = localStorage.getItem(KEY) || 'auto'; } catch (e) { /* 隐私模式 */ }
    return /^(auto|light|dark)$/.test(mode) ? mode : 'auto';
  }

  function systemDark() {
    if (hasBridge()) {
      try { return !!window.Android.isNightMode(); } catch (e) { /* 桥异常退回 matchMedia */ }
    }
    if (window.matchMedia) {
      try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { /* 兜底深色 */ }
    }
    return true;
  }

  function paint(mode) {
    var eff = mode === 'auto' ? (systemDark() ? 'dark' : 'light') : mode;
    var root = document.documentElement;
    root.setAttribute('data-theme', eff);
    root.setAttribute('data-theme-mode', mode);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', eff === 'dark' ? DARK_BG : LIGHT_BG);
    return eff;
  }

  window.__THEME_MODE = readMode();
  paint(window.__THEME_MODE);

  // 主界面（有原生桥）的运行时切换由 MainActivity 的配置变化回调 / app.js 负责，
  // 这里只给没有桥的页面挂监听，避免两处重复触发。
  if (!hasBridge() && window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onChange = function () { if (readMode() === 'auto') paint('auto'); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  // 给 app.js 一个「引导脚本已经挂过监听」的标记，initTheme 据此跳过重复注册
  window.__THEME_BOOT = true;
})();
