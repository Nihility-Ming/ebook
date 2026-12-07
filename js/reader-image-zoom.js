/*!
 * 阅读器图片放大预览组件
 * 功能：点击 EPUB 正文图片全屏预览，支持缩放、拖动、双击放大、双指缩放。
 * 用法：在 reader.html 中引入本脚本与 css/reader-image-zoom.css，
 *      脚本自动挂接 ePubReader 渲染出的所有正文文档（包括 iframe 内的图片）。
 */
(function (global, document) {
  "use strict";

  var MIN_SCALE = 1;
  var MAX_SCALE = 6;
  var BUTTON_STEP = 1.7;
  var DOUBLE_TAP_SCALE = 2.4;
  var TAP_MOVE_TOLERANCE = 10;
  var TAP_TIME_TOLERANCE = 400;
  var DOUBLE_TAP_GUARD = 260;
  // 关闭预览后屏蔽正文点击的时长：覆盖同一次手势合成的 click，
  // 又足够短，不会影响用户紧接着的操作
  var CLICK_SUPPRESS_MS = 500;

  var state = {
    scale: 1,
    tx: 0,
    ty: 0,
    pointers: {},
    pointerCount: 0,
    startScale: 1,
    startDist: 0,
    startTx: 0,
    startTy: 0,
    startMid: null,
    downTarget: null,
    downAt: 0,
    downX: 0,
    downY: 0,
    moved: false,
    lastTapAt: 0,
    opened: false,
    suppressClickUntil: 0,
    closeTimer: null
  };

  var dialog = null;
  var frame = null;
  var imgEl = null;
  var closeBtn = null;
  var wiredReaders = [];
  var wiredRenditions = [];

  /* ------------------------------------------------------------------ */
  /* DOM 构建                                                            */
  /* ------------------------------------------------------------------ */

  function buildDOM() {
    if (dialog) return dialog;

    dialog = document.getElementById("image-zoom");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "image-zoom";
      document.body.appendChild(dialog);
    }

    dialog.className = "image-zoom";
    dialog.setAttribute("closedby", "any");
    dialog.setAttribute("aria-label", "图片预览");
    // 自身可聚焦：打开时把焦点交给对话框，键盘用户可直接用 +/−/方向键缩放
    dialog.setAttribute("tabindex", "-1");
    dialog.innerHTML = "";

    frame = document.createElement("div");
    frame.className = "image-zoom__frame";

    imgEl = document.createElement("img");
    imgEl.className = "image-zoom__img";
    imgEl.alt = "";
    imgEl.decoding = "async";
    imgEl.draggable = false;

    frame.appendChild(imgEl);

    closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "image-zoom__close";
    closeBtn.setAttribute("aria-label", "关闭图片预览");
    closeBtn.textContent = "\u00d7";

    var toolbar = document.createElement("div");
    toolbar.className = "image-zoom__toolbar";
    toolbar.appendChild(makeButton("\u2212", "缩小", function () {
      zoomBy(1 / BUTTON_STEP);
    }));
    toolbar.appendChild(makeButton("\u21ba", "适应屏幕", function () {
      resetTransform(true);
    }));
    toolbar.appendChild(makeButton("+", "放大", function () {
      zoomBy(BUTTON_STEP);
    }));

    dialog.appendChild(frame);
    dialog.appendChild(closeBtn);
    dialog.appendChild(toolbar);

    closeBtn.addEventListener("click", function () {
      // 关闭按钮同样要挡住这次点击继续穿透到正文
      suppressClick();
      close();
    });
    frame.addEventListener("pointerdown", onPointerDown);
    frame.addEventListener("pointermove", onPointerMove);
    frame.addEventListener("pointerup", onPointerUp);
    frame.addEventListener("pointercancel", onPointerCancel);
    frame.addEventListener("wheel", onWheel, { passive: false });
    imgEl.addEventListener("load", function () {
      resetTransform(false);
    });
    imgEl.addEventListener("error", function () {
      close();
    });
    dialog.addEventListener("keydown", onDialogKeydown);

    // 关闭后统一复位；Esc、返回手势、closedby 轻触等平台关闭方式也会走到这里
    dialog.addEventListener("close", function () {
      cleanup();
      // 原生关闭路径（Esc / 遮罩轻触 / 返回手势）不会经过 handleTap，
      // 这里补一个抑制窗口，防止尾随的 click 落到正文图片上重新打开
      if (!clickSuppressed()) suppressClick();
    });

    // 不支持 closedby 的浏览器手动实现轻触关闭（按坐标判断，不依赖 event.target）
    if (!hasClosedBySupport()) {
      var pressedOutside = false;
      var isOutside = function (e) {
        var r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right ||
          e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener("pointerdown", function (e) {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener("pointerup", function (e) {
        var outside = pressedOutside && isOutside(e);
        pressedOutside = false;
        if (outside) {
          // 同 handleTap：推迟关闭并屏蔽随后的穿透点击
          suppressClick();
          closeDeferred();
        }
      });
    }

    return dialog;
  }

  function makeButton(label, aria, handler) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "image-zoom__btn";
    btn.setAttribute("aria-label", aria);
    btn.textContent = label;
    btn.addEventListener("click", handler);
    return btn;
  }

  function supportsModal() {
    return !!dialog && typeof dialog.showModal === "function";
  }

  function hasClosedBySupport() {
    return typeof HTMLDialogElement !== "undefined" &&
      "closedBy" in HTMLDialogElement.prototype;
  }

  /* ------------------------------------------------------------------ */
  /* 打开 / 关闭                                                         */
  /* ------------------------------------------------------------------ */

  function open(src, alt) {
    if (!src) return;
    buildDOM();

    state.scale = MIN_SCALE;
    state.tx = 0;
    state.ty = 0;
    state.pointers = {};
    state.pointerCount = 0;
    state.moved = false;
    state.lastTapAt = 0;

    imgEl.alt = alt || "";
    imgEl.style.transition = "";
    imgEl.style.transform = "translate(0px, 0px) scale(1)";
    imgEl.classList.remove("is-zoomed", "is-dragging");
    imgEl.setAttribute("src", src);

    if (supportsModal()) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
      document.addEventListener("keydown", onFallbackKeydown, false);
    }

    state.opened = true;

    try {
      dialog.focus({ preventScroll: true });
    } catch (err) {
      try {
        dialog.focus();
      } catch (err2) {
        /* ignore */
      }
    }

    // 图片可能已缓存，load 不会再次触发
    if (imgEl.complete && imgEl.naturalWidth) resetTransform(false);
  }

  function close() {
    if (!dialog || !state.opened) return;

    if (supportsModal()) {
      if (dialog.open) dialog.close();
      else cleanup();
    } else {
      dialog.removeAttribute("open");
      document.removeEventListener("keydown", onFallbackKeydown, false);
      cleanup();
    }
  }

  function cleanup() {
    state.opened = false;
    state.pointers = {};
    state.pointerCount = 0;
    state.moved = false;
    if (state.closeTimer) {
      clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
    imgEl.classList.remove("is-zoomed", "is-dragging");
    imgEl.style.transition = "";
    imgEl.style.transform = "";
    imgEl.removeAttribute("src");
  }

  function onFallbackKeydown(e) {
    if (e.key === "Escape" || e.keyCode === 27) close();
  }

  function onDialogKeydown(e) {
    // 焦点在按钮上时，方向键留给默认行为（Tab/Enter 等），避免与按钮操作冲突
    var tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : "";
    if (tag === "button") return;

    var key = e.key;
    var code = e.keyCode;
    var isArrow = key === "ArrowLeft" || key === "ArrowRight" ||
      key === "ArrowUp" || key === "ArrowDown" ||
      code === 37 || code === 38 || code === 39 || code === 40;
    var isPage = key === "PageUp" || key === "PageDown" || key === " " ||
      code === 33 || code === 34 || code === 32;

    if (!isArrow && !isPage) return;

    // 事件不往阅读器冒泡，避免预览时背景翻页
    e.stopPropagation();

    if (isPage) {
      e.preventDefault();
      return;
    }

    if (key === "ArrowUp" || key === "ArrowLeft" || code === 38 || code === 37) {
      zoomBy(1 / BUTTON_STEP);
    } else {
      zoomBy(BUTTON_STEP);
    }
    e.preventDefault();
  }

  /* ------------------------------------------------------------------ */
  /* 缩放与位移                                                          */
  /* ------------------------------------------------------------------ */

  function frameRect() {
    return frame.getBoundingClientRect();
  }

  function clampTransform() {
    var baseW = imgEl.offsetWidth || 0;
    var baseH = imgEl.offsetHeight || 0;
    var view = frameRect();

    if (state.scale <= MIN_SCALE + 0.001) {
      state.scale = MIN_SCALE;
      state.tx = 0;
      state.ty = 0;
      return;
    }

    var maxX = Math.max(0, (baseW * state.scale - view.width) / 2);
    var maxY = Math.max(0, (baseH * state.scale - view.height) / 2);
    state.tx = Math.min(maxX, Math.max(-maxX, state.tx));
    state.ty = Math.min(maxY, Math.max(-maxY, state.ty));
  }

  function apply(animate) {
    clampTransform();

    if (animate) {
      imgEl.style.transition = "transform .18s ease";
      setTimeout(function () {
        imgEl.style.transition = "";
      }, 220);
    }

    imgEl.style.transform = "translate(" + state.tx + "px," + state.ty + "px) scale(" + state.scale + ")";
    imgEl.classList.toggle("is-zoomed", state.scale > MIN_SCALE + 0.01);
  }

  function resetTransform(animate) {
    state.scale = MIN_SCALE;
    state.tx = 0;
    state.ty = 0;
    apply(animate);
  }

  function zoomAt(newScale, clientX, clientY) {
    if (newScale < MIN_SCALE) newScale = MIN_SCALE;
    if (newScale > MAX_SCALE) newScale = MAX_SCALE;
    if (Math.abs(newScale - state.scale) < 0.001) return;

    var view = frameRect();
    var cx = view.left + view.width / 2;
    var cy = view.top + view.height / 2;
    var ox = (clientX === undefined ? cx : clientX) - cx;
    var oy = (clientY === undefined ? cy : clientY) - cy;
    var ratio = newScale / state.scale;

    state.tx = ox - (ox - state.tx) * ratio;
    state.ty = oy - (oy - state.ty) * ratio;
    state.scale = newScale;
    apply(false);
  }

  function zoomBy(factor) {
    var view = frameRect();
    zoomAt(state.scale * factor, view.left + view.width / 2, view.top + view.height / 2);
  }

  /* ------------------------------------------------------------------ */
  /* 指针手势                                                            */
  /* ------------------------------------------------------------------ */

  function pointList() {
    var list = [];
    for (var id in state.pointers) {
      if (Object.prototype.hasOwnProperty.call(state.pointers, id)) {
        list.push(state.pointers[id]);
      }
    }
    return list;
  }

  function distance(a, b) {
    var dx = a.x - b.x;
    var dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function midpoint(a, b) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  function onPointerDown(e) {
    if (!state.opened) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    // 手势开始时立刻取消过渡，否则拖动会带上缓动
    imgEl.style.transition = "";

    if (frame.setPointerCapture) {
      try {
        frame.setPointerCapture(e.pointerId);
      } catch (err) {
        /* ignore */
      }
    }

    state.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    state.pointerCount = pointList().length;

    if (state.pointerCount === 1) {
      state.downTarget = e.target;
      state.downAt = Date.now();
      state.downX = e.clientX;
      state.downY = e.clientY;
      state.moved = false;
      state.startTx = state.tx;
      state.startTy = state.ty;
    } else if (state.pointerCount === 2) {
      var pts = pointList();
      state.startScale = state.scale;
      state.startDist = distance(pts[0], pts[1]) || 1;
      state.startMid = midpoint(pts[0], pts[1]);
      state.startTx = state.tx;
      state.startTy = state.ty;
      state.moved = true;
    }
  }

  function onPointerMove(e) {
    if (!state.opened || !state.pointers[e.pointerId]) return;

    state.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };

    var count = pointList().length;

    if (count >= 2) {
      var pts = pointList();
      var dist = distance(pts[0], pts[1]) || 1;
      var mid = midpoint(pts[0], pts[1]);
      var nextScale = state.startScale * (dist / state.startDist);

      if (nextScale < MIN_SCALE) nextScale = MIN_SCALE;
      if (nextScale > MAX_SCALE) nextScale = MAX_SCALE;

      var view = frameRect();
      var cx = view.left + view.width / 2;
      var cy = view.top + view.height / 2;
      var mid0x = state.startMid.x - cx;
      var mid0y = state.startMid.y - cy;
      var mid1x = mid.x - cx;
      var mid1y = mid.y - cy;

      // 双指中心处的图像内容跟手，缩放不漂移
      var contentX = (mid0x - state.startTx) / state.startScale;
      var contentY = (mid0y - state.startTy) / state.startScale;

      state.scale = nextScale;
      state.tx = mid1x - contentX * nextScale;
      state.ty = mid1y - contentY * nextScale;
      apply(false);
      e.preventDefault();
      return;
    }

    if (state.pointerCount === 1) {
      var dx = e.clientX - state.downX;
      var dy = e.clientY - state.downY;

      if (!state.moved && Math.abs(dx) + Math.abs(dy) > TAP_MOVE_TOLERANCE) {
        state.moved = true;
      }

      if (state.scale > MIN_SCALE) {
        state.tx = state.startTx + dx;
        state.ty = state.startTy + dy;
        apply(false);
        imgEl.classList.toggle("is-dragging", state.moved);
      }

      if (state.moved) e.preventDefault();
    }
  }

  function onPointerUp(e) {
    if (!state.pointers[e.pointerId]) return;

    delete state.pointers[e.pointerId];
    state.pointerCount = pointList().length;
    imgEl.classList.remove("is-dragging");

    if (state.pointerCount > 0) return;

    var quick = Date.now() - state.downAt < TAP_TIME_TOLERANCE;
    var still = Math.abs(e.clientX - state.downX) + Math.abs(e.clientY - state.downY) <= TAP_MOVE_TOLERANCE;

    if (quick && still && !state.moved) {
      handleTap(e.clientX, e.clientY, state.downTarget);
    }

    state.moved = false;
  }

  function onPointerCancel(e) {
    delete state.pointers[e.pointerId];
    state.pointerCount = pointList().length;
    imgEl.classList.remove("is-dragging");
    state.moved = false;
  }

  function handleTap(x, y, target) {
    if (target === frame) {
      // 点在图片外的空白处：关闭。
      // 注意：必须推迟到本次手势结束之后再关，否则弹层先消失、
      // 浏览器随后合成的 click 会落到下方正文图片上，把预览又打开一次，
      // 表现为「点黑色背景反而一直关不掉」。
      suppressClick();
      closeDeferred();
      return;
    }

    // 双击/连点只处理第一次，避免"放大→立刻还原"的抖动
    var now = Date.now();
    if (now - state.lastTapAt < DOUBLE_TAP_GUARD) return;
    state.lastTapAt = now;

    // 单击图片：放大 ↔ 还原
    if (state.scale > MIN_SCALE + 0.01) {
      resetTransform(true);
    } else {
      zoomAt(DOUBLE_TAP_SCALE, x, y);
    }
  }

  // 关闭后短时间内屏蔽正文的点击，防止同一次手势的合成 click 再次打开预览
  function suppressClick() {
    state.suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS;
  }

  function clickSuppressed() {
    return Date.now() < state.suppressClickUntil;
  }

  // 等这一轮事件派发完再关闭，保证 click 落在仍然存在的弹层上
  function closeDeferred() {
    if (state.closeTimer) return;
    state.closeTimer = setTimeout(function () {
      state.closeTimer = null;
      close();
    }, 0);
  }

  function onWheel(e) {
    if (!state.opened) return;
    e.preventDefault();
    zoomAt(state.scale * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }

  /* ------------------------------------------------------------------ */
  /* 挂接正文文档                                                        */
  /* ------------------------------------------------------------------ */

  function contentsDocument(contents) {
    if (!contents) return null;
    if (contents.nodeType === 9) return contents;
    if (contents.document) return contents.document;
    if (contents.contents && contents.contents.document) return contents.contents.document;
    if (contents.documentElement) return contents.documentElement.ownerDocument || null;
    return null;
  }

  function enableZoomCursor(doc) {
    if (!doc || doc.__readerImageZoomStyled) return;
    doc.__readerImageZoomStyled = true;

    var style = doc.createElement("style");
    style.setAttribute("data-reader-image-zoom", "1");
    style.textContent =
      "img, svg image { cursor: zoom-in; }" +
      "img { -webkit-user-drag: none; -webkit-touch-callout: none; }";
    (doc.head || doc.documentElement).appendChild(style);
  }

  function resolveImage(target) {
    if (!target || target.nodeType !== 1) return null;

    var tag = target.tagName ? target.tagName.toLowerCase() : "";
    if (tag === "img") return target;

    if (target.closest) {
      var found = target.closest("img");
      if (found) return found;
      found = target.closest("svg image");
      if (found) return found;
    }
    return null;
  }

  function imageSource(node, doc) {
    if (!node) return "";
    var tag = node.tagName ? node.tagName.toLowerCase() : "";
    var raw;

    if (tag === "img") {
      raw = node.currentSrc || node.src || node.getAttribute("data-src") || "";
    } else {
      raw = node.getAttribute("href") ||
        node.getAttributeNS("http://www.w3.org/1999/xlink", "href") || "";
    }

    if (!raw) return "";

    // SVG <image> 常是相对路径，按当前正文文档的 base 解析成绝对地址
    if (doc && doc.baseURI && raw.indexOf(":") === -1 && raw.charAt(0) !== "/") {
      try {
        return new URL(raw, doc.baseURI).href;
      } catch (err) {
        return raw;
      }
    }
    return raw;
  }

  function handleContents(contents) {
    var doc = contentsDocument(contents);
    if (!doc || doc.__readerImageZoomBound) return;

    doc.__readerImageZoomBound = true;
    enableZoomCursor(doc);

    doc.addEventListener("click", function (e) {
      // 刚关闭预览时，同一次手势的合成 click 还会落在这里，
      // 必须吃掉，否则会立刻把预览重新打开（点黑色背景关不掉的死循环）
      if (clickSuppressed()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      var node = resolveImage(e.target);
      if (!node) return;

      // 有文字选区（划线/选择）时不打断用户操作
      var win = doc.defaultView;
      var selection = win && win.getSelection ? win.getSelection() : null;
      if (selection && !selection.isCollapsed && String(selection).trim()) return;

      var src = imageSource(node, doc);
      if (!src) return;

      // 图片外层常包着 <a>，阻止 epub.js 的链接跳转与阅读器翻页
      e.preventDefault();
      e.stopPropagation();

      open(src, node.getAttribute("alt") || "");
    }, true);
  }

  function scanRendition(rendition) {
    var contents = null;
    try {
      contents = rendition.getContents ? rendition.getContents() : null;
    } catch (err) {
      contents = null;
    }
    if (contents && contents.length) {
      for (var i = 0; i < contents.length; i++) handleContents(contents[i]);
    }
  }

  function wireRendition(rendition) {
    if (!rendition) return;

    if (!rendition.__readerImageZoomWired) {
      rendition.__readerImageZoomWired = true;
      wiredRenditions.push(rendition);

      if (rendition.hooks && rendition.hooks.content) {
        rendition.hooks.content.register(function (contents) {
          handleContents(contents);
        });
      }

      if (typeof rendition.on === "function") {
        rendition.on("rendered", function (section, view) {
          if (view && view.contents) handleContents(view.contents);
          else if (view && view.document) handleContents(view.document);
        });
        rendition.on("displayed", function () {
          setTimeout(function () {
            scanRendition(rendition);
          }, 0);
        });
      }
    }

    scanRendition(rendition);
  }

  function wireReader(reader) {
    if (!reader || !reader.rendition) return;
    if (!reader.__readerImageZoomWired) {
      reader.__readerImageZoomWired = true;
      wiredReaders.push(reader);
    }
    wireRendition(reader.rendition);
  }

  /* ------------------------------------------------------------------ */
  /* 自动挂钩：拦截 ePubReader 工厂                                      */
  /* ------------------------------------------------------------------ */

  function patchFactory() {
    var original = global.ePubReader;
    if (typeof original !== "function" || original.__readerImageZoomPatched) return;

    var patched = function () {
      var instance = original.apply(this, arguments);
      try {
        wireReader(instance);
      } catch (err) {
        /* 不影响阅读主流程 */
      }
      return instance;
    };
    patched.__readerImageZoomPatched = true;

    try {
      global.ePubReader = patched;
    } catch (err) {
      /* ignore */
    }
  }

  function boot() {
    buildDOM();
    patchFactory();
    wireReader(global.reader);

    // 兜底：阅读器实例若晚于本脚本创建，短暂轮询等待
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      patchFactory();
      wireReader(global.reader);
      if ((wiredRenditions.length && global.reader) || tries > 75) clearInterval(timer);
    }, 200);

    global.addEventListener("resize", function () {
      if (state.opened) apply(false);
    });
  }

  global.ReaderImageZoom = {
    open: open,
    close: close,
    wire: wireReader
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, false);
  } else {
    boot();
  }
})(window, document);
