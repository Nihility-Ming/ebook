/*!
 * 阅读器全屏切换
 *
 * 背景：reader.js 依赖 libs/screenfull.min.js v1.1.0，它调用
 *      el.requestFullscreen(ALLOW_KEYBOARD_INPUT)，而 ALLOW_KEYBOARD_INPUT
 *      早已从浏览器移除，实际传进去的是 false。现代浏览器只接受
 *      FullscreenOptions 对象或不传参，于是必抛
 *      TypeError: The provided value is not of type 'FullscreenOptions'，
 *      全屏完全无法进入。另外它 toggle 的 $("#container") 在页面中并不存在。
 *
 * 做法：在 #fullscreen 上用捕获阶段接管点击，优先调用原生全屏（不传参数）；
 *      不支持元素全屏的环境（iOS Safari、部分内嵌浏览器）退化为 CSS 全屏，
 *      隐藏标题栏、让正文区域占满整屏，效果一致。
 * 用法：在 reader.js 之后引入本脚本与 css/reader-fullscreen.css。
 */
(function (global, document) {
  "use strict";

  var CSS_CLASS = "reader-fs";

  var btn = null;
  var cssActive = false;
  var resizeTimers = [];

  /* ------------------------------------------------------------------ */
  /* 浏览器 API                                                          */
  /* ------------------------------------------------------------------ */

  function fullscreenElement() {
    return document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      document.msFullscreenElement ||
      null;
  }

  function requestFn(el) {
    return el.requestFullscreen ||
      el.webkitRequestFullscreen ||
      el.mozRequestFullScreen ||
      el.msRequestFullscreen ||
      null;
  }

  function exitFn() {
    return document.exitFullscreen ||
      document.webkitExitFullscreen ||
      document.mozCancelFullScreen ||
      document.msExitFullscreen ||
      null;
  }

  // 关键：不向 requestFullscreen 传任何参数。
  // 传 false / true 在现行标准里都会 TypeError。
  function enterNative() {
    var el = document.documentElement;
    var fn = requestFn(el);
    if (!fn) return null;

    var result;
    try {
      result = fn.call(el);
    } catch (err) {
      return null;
    }

    if (result && typeof result.then === "function") return result;
    return Promise.resolve();
  }

  function exitNative() {
    var fn = exitFn();
    if (!fn) return null;
    try {
      var result = fn.call(document);
      return result && typeof result.then === "function" ? result : Promise.resolve();
    } catch (err) {
      return null;
    }
  }

  function isNative() {
    return !!fullscreenElement();
  }

  /* ------------------------------------------------------------------ */
  /* 界面同步                                                            */
  /* ------------------------------------------------------------------ */

  function isOn() {
    return isNative() || cssActive;
  }

  function syncButton() {
    if (!btn) return;
    var on = isOn();
    btn.classList.toggle("icon-resize-small", on);
    btn.classList.toggle("icon-resize-full", !on);
  }

  // 尺寸变了要让 epub.js 重新分栏，否则文字会按旧栏宽排列、图片错位
  function refreshReader(delays) {
    for (var i = 0; i < resizeTimers.length; i++) clearTimeout(resizeTimers[i]);
    resizeTimers.length = 0;

    var steps = delays || [0, 120, 360];
    for (var k = 0; k < steps.length; k++) {
      (function (delay) {
        resizeTimers.push(setTimeout(function () {
          var reader = global.reader;
          if (!reader || !reader.rendition) return;
          try {
            if (typeof reader.rendition.resize === "function") reader.rendition.resize();
          } catch (err) {
            /* ignore */
          }
        }, delay));
      })(steps[k]);
    }
  }

  /* ------------------------------------------------------------------ */
  /* CSS 全屏（退化方案）                                                */
  /* ------------------------------------------------------------------ */

  function setCss(on) {
    if (cssActive === on) return;
    cssActive = on;

    var root = document.documentElement;
    if (on) root.classList.add(CSS_CLASS);
    else root.classList.remove(CSS_CLASS);

    syncButton();
    refreshReader();
  }

  /* ------------------------------------------------------------------ */
  /* 切换                                                                */
  /* ------------------------------------------------------------------ */

  function toggle() {
    // 原生全屏中：退出
    if (isNative()) {
      var exiting = exitNative();
      if (exiting && exiting.then) {
        exiting.then(syncButton, syncButton);
      } else {
        syncButton();
      }
      return;
    }

    // CSS 全屏中：退出
    if (cssActive) {
      setCss(false);
      return;
    }

    // 进入：优先原生全屏
    var pending = enterNative();

    if (!pending) {
      // 浏览器不支持元素全屏（iOS Safari 等）
      setCss(true);
      return;
    }

    pending.then(function () {
      // 原生全屏接管后不需要额外的 CSS 类
      if (cssActive) setCss(false);
      syncButton();
      refreshReader();
    }, function () {
      // 被拒绝（权限策略 / 非用户手势 / 画中画占用等）就退化为 CSS 全屏
      setCss(true);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 事件                                                                */
  /* ------------------------------------------------------------------ */

  function onFullscreenChange() {
    if (isNative()) {
      // 进入了原生全屏，清掉 CSS 全屏标记
      if (cssActive) setCss(false);
    }
    syncButton();
    refreshReader();
  }

  // 图片预览弹层是否正开着。开着的 Esc 应该只关预览，不退出全屏。
  function lightboxOpen() {
    var dialog = document.getElementById("image-zoom");
    return !!(dialog && dialog.open);
  }

  function onKeydown(e) {
    if (!cssActive) return;
    if (e.key !== "Escape" && e.keyCode !== 27) return;

    // 先让图片预览自己处理 Esc（它注册在 dialog 上，捕获阶段在本函数之后）
    if (lightboxOpen()) return;

    e.stopImmediatePropagation();
    setCss(false);
  }

  var CHANGE_EVENTS = [
    "fullscreenchange",
    "webkitfullscreenchange",
    "mozfullscreenchange",
    "MSFullscreenChange"
  ];

  function bindEvents() {
    if (!btn || btn.__readerFullscreenBound) return;
    btn.__readerFullscreenBound = true;

    // 捕获阶段接管，拦住 reader.js 里旧版 screenfull（它调用
    // requestFullscreen(false) 必抛 TypeError，全屏从未真正生效）
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggle();
    }, true);

    for (var i = 0; i < CHANGE_EVENTS.length; i++) {
      document.addEventListener(CHANGE_EVENTS[i], onFullscreenChange, false);
    }

    document.addEventListener("keydown", onKeydown, true);

    // 转屏 / 改窗口大小时重新分栏
    var resizeTimer = null;
    global.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (isOn()) refreshReader([0]);
      }, 200);
    });
  }

  // 把 window.screenfull 换成安全实现，避免其它代码路径
  // （书签面板、快捷键、控制栏等）仍旧调用会抛异常的旧版方法
  function patchScreenfull() {
    var legacy = global.screenfull;
    if (!legacy || legacy.__readerPatched) return;

    legacy.request = function () {
      return toggle() || Promise.resolve();
    };
    legacy.exit = function () {
      if (isNative()) return exitNative();
      setCss(false);
      return Promise.resolve();
    };
    legacy.toggle = function () {
      return toggle();
    };
    legacy.__readerPatched = true;
  }

  function boot() {
    btn = document.getElementById("fullscreen");
    patchScreenfull();
    bindEvents();
    syncButton();

    // 元素若晚于本脚本生成，短暂轮询补挂
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (!btn) {
        btn = document.getElementById("fullscreen");
        bindEvents();
        syncButton();
      }
      patchScreenfull();
      if (btn || tries > 50) clearInterval(timer);
    }, 200);
  }

  global.ReaderFullscreen = {
    toggle: toggle,
    enter: function () { if (!isOn()) toggle(); },
    exit: function () {
      if (isNative()) exitNative();
      else if (cssActive) setCss(false);
    },
    isFullscreen: isOn,
    useCss: function (on) { setCss(!!on); }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, false);
  } else {
    boot();
  }
})(window, document);
