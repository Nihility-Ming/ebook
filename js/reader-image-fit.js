/*!
 * 阅读器正文图片排版修复
 *
 * 背景：epub.js 的 adjustImages 用「整栏宽度」限制图片（max-width: columnWidth），
 *      但图片常被包在带 padding/margin 的 blockquote / p 里，实际可用宽度更小，
 *      图片因此横向溢出到相邻分栏（看起来「漂到另一页」）；同时它的
 *      max-height 只给到页高 60%，长图会被裁掉一截。
 * 做法：在每次正文渲染后，按图片所在容器的真实内容宽度和分栏高度做一次等比收敛，
 *      并禁止图片跨页断开。只在图片确实溢出时介入，不影响正常的内联小图标。
 * 用法：在 reader.html 中于 reader.js 之后引入本脚本即可。
 */
(function (global, document) {
  "use strict";

  var HEIGHT_MARGIN = 16;   // 预留行盒 / 下沿空白
  var TOLERANCE = 0.5;      // 亚像素误差容忍

  var wiredRenditions = [];

  /* ------------------------------------------------------------------ */
  /* 尺寸计算                                                            */
  /* ------------------------------------------------------------------ */

  function num(value) {
    var n = parseFloat(value);
    return isFinite(n) ? n : 0;
  }

  // 元素内容盒宽度（不含 padding/border）
  function contentWidth(el, win) {
    if (!el) return 0;
    var cs = win.getComputedStyle(el);
    var w = el.clientWidth;
    if (!w) return 0;
    return w - num(cs.paddingLeft) - num(cs.paddingRight);
  }

  // 从图片往上找，取所有祖先里最窄的可用宽度
  function availableWidth(node, page, win) {
    var limit = page.width;
    var el = node.parentElement;
    var depth = 0;

    while (el && el !== el.ownerDocument.body && depth < 8) {
      var w = contentWidth(el, win);
      if (w > 0 && w < limit) limit = w;
      el = el.parentElement;
      depth++;
    }

    return Math.max(1, Math.round(limit));
  }

  // 图片左缘到各祖先内容盒右缘的剩余空间。
  // 有些书的图片带 text-indent / 居中偏移，仅看容器宽度仍会右侧越界。
  function remainingWidth(node, win) {
    var rect = node.getBoundingClientRect();
    var el = node.parentElement;
    var depth = 0;
    var remaining = Infinity;

    while (el && el !== el.ownerDocument.body && depth < 8) {
      var cs = win.getComputedStyle(el);
      var box = el.getBoundingClientRect();
      var contentRight = box.right - num(cs.paddingRight) - num(cs.borderRightWidth);
      var space = contentRight - rect.left;
      if (space > 0 && space < remaining) remaining = space;
      el = el.parentElement;
      depth++;
    }

    return remaining === Infinity ? 0 : Math.round(remaining);
  }

  function pageMetrics(doc, columnWidth) {
    var win = doc.defaultView;
    var body = doc.body;
    if (!win || !body) return null;

    var cs = win.getComputedStyle(body);
    var padL = num(cs.paddingLeft);
    var padR = num(cs.paddingRight);

    // 分栏模式下 body.clientWidth 可能是两栏之和，优先用渲染器给出的栏宽
    var column = columnWidth > 0 ? columnWidth : body.clientWidth;
    var availW = Math.max(0, column - padL - padR);

    // 分栏容器的高度就是单页可视高度
    var availH = (body.clientHeight || win.innerHeight || 0) - HEIGHT_MARGIN;
    if (availH <= 0) return null;

    return { width: availW, height: availH };
  }

  /* ------------------------------------------------------------------ */
  /* 图片收敛                                                            */
  /* ------------------------------------------------------------------ */

  function isSvgImage(node) {
    return node.tagName && node.tagName.toLowerCase() === "image";
  }

  function clampImage(node, page, win) {
    var rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;

    // 图片实际可用的宽度：取所有祖先里最窄的内容宽度
    var limitW = availableWidth(node, page, win);

    var overflowW = rect.width > limitW + TOLERANCE;
    var overflowH = rect.height > page.height + TOLERANCE;

    // 部分书用 HTML 的 width/height 属性把图片拉成非等比（变形/裁切）。
    // object-fit: contain/cover 是 epub.js 的默认样式，此时盒子比例和原图比例
    // 不一致属于正常letterbox，不算变形。
    var squashed = false;
    var fit = win.getComputedStyle(node).objectFit;
    if (fit !== "contain" && fit !== "cover" && node.naturalWidth && node.naturalHeight) {
      var shown = rect.width / rect.height;
      var real = node.naturalWidth / node.naturalHeight;
      squashed = Math.abs(shown - real) > 0.02;
    }

    // 真正越界时，用「左缘到容器右缘」的剩余空间再收一次，
    // 覆盖 text-indent / 缩进导致的偏移
    var room = remainingWidth(node, win);
    var overflowing = room > 0 && rect.width > room + TOLERANCE;
    if (overflowing && room < limitW) limitW = room;

    if (!overflowW && !overflowH && !squashed && !overflowing) {
      // 已经合适：确保不会被拆到两页
      node.style.setProperty("break-inside", "avoid", "important");
      node.style.setProperty("page-break-inside", "avoid", "important");
      return false;
    }

    if (isSvgImage(node)) {
      // SVG <image> 的尺寸由外层 <svg> 控制，交给下方 svg 规则处理
      return false;
    }

    // width/height 都回到 auto，交给两个 max-* 等比收敛，避免被 HTML 的
    // width/height 属性拉成非等比尺寸
    node.style.setProperty("width", "auto", "important");
    node.style.setProperty("height", "auto", "important");
    node.style.setProperty("max-width", limitW + "px", "important");
    node.style.setProperty("max-height", page.height + "px", "important");
    node.style.setProperty("break-inside", "avoid", "important");
    node.style.setProperty("page-break-inside", "avoid", "important");
    return true;
  }

  function clampSvgRoot(svg, page, win) {
    var rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;

    var limitW = availableWidth(svg, page, win);

    if (rect.width <= limitW + TOLERANCE && rect.height <= page.height + TOLERANCE) {
      return false;
    }

    // 只约束宽度，高度跟随 viewBox 等比缩放
    svg.style.setProperty("width", "auto", "important");
    svg.style.setProperty("height", "auto", "important");
    svg.style.setProperty("max-width", limitW + "px", "important");
    svg.style.setProperty("max-height", page.height + "px", "important");
    return true;
  }

  function fitDocument(doc, columnWidth) {
    if (!doc || !doc.body) return 0;

    var win = doc.defaultView;
    var page = pageMetrics(doc, columnWidth);
    if (!page) return 0;

    var changed = 0;

    var images = doc.querySelectorAll("img");
    for (var i = 0; i < images.length; i++) {
      var img = images[i];

      // 还没加载完的图先跳过，加载完成后再补一次
      if (!img.complete || !img.naturalWidth) {
        if (!img.__readerFitBound) {
          img.__readerFitBound = true;
          img.addEventListener("load", function () {
            fitDocument(doc, columnWidth);
          });
        }
        continue;
      }

      if (clampImage(img, page, win)) changed++;
    }

    // 图片外层常见的 blockquote / p 也不要跨页断开；
    // 但只处理高度放得进一页的块，否则会把整块推到下一页、留下大片空白
    var blocks = doc.querySelectorAll("blockquote, figure");
    for (var j = 0; j < blocks.length; j++) {
      var block = blocks[j];
      if (!block.querySelector("img, svg, image")) continue;
      if (block.getBoundingClientRect().height > page.height) continue;
      block.style.setProperty("break-inside", "avoid", "important");
      block.style.setProperty("page-break-inside", "avoid", "important");
    }

    var svgs = doc.querySelectorAll("svg");
    for (var k = 0; k < svgs.length; k++) {
      if (svgs[k].querySelector("image") && clampSvgRoot(svgs[k], page, win)) changed++;
    }

    // 收敛后版面会重排（图片变矮、排到别的栏），再跑一轮把残余越界收干净。
    // 最多迭代 3 次，避免排版抖动时死循环。
    if (changed && !doc.__readerFitPasses) doc.__readerFitPasses = 0;
    if (changed && doc.__readerFitPasses < 3) {
      doc.__readerFitPasses++;
      changed += fitDocument(doc, columnWidth);
    } else if (!changed) {
      doc.__readerFitPasses = 0;
    }

    return changed;
  }

  /* ------------------------------------------------------------------ */
  /* 挂接渲染器                                                          */
  /* ------------------------------------------------------------------ */

  function contentsDocument(contents) {
    if (!contents) return null;
    if (contents.nodeType === 9) return contents;
    if (contents.document) return contents.document;
    if (contents.contents && contents.contents.document) return contents.contents.document;
    if (contents.documentElement) return contents.documentElement.ownerDocument || null;
    return null;
  }

  function columnWidthOf(rendition) {
    var layout = rendition && rendition._layout;
    if (!layout) return 0;
    return num(layout.columnWidth) || num(layout.width) || 0;
  }

  function run(doc, rendition) {
    if (!doc) return;
    fitDocument(doc, columnWidthOf(rendition));
  }

  function runAll(rendition) {
    var list = null;
    try {
      list = rendition.getContents ? rendition.getContents() : null;
    } catch (err) {
      list = null;
    }
    if (!list || !list.length) return;
    for (var i = 0; i < list.length; i++) {
      run(contentsDocument(list[i]), rendition);
    }
  }

  function wireRendition(rendition) {
    if (!rendition || rendition.__readerImageFitWired) return;
    rendition.__readerImageFitWired = true;
    wiredRenditions.push(rendition);

    if (rendition.hooks && rendition.hooks.content) {
      rendition.hooks.content.register(function (contents) {
        run(contentsDocument(contents), rendition);
      });
    }

    if (typeof rendition.on === "function") {
      // 渲染完成后再校正一次：此时布局与图片尺寸都已确定
      rendition.on("rendered", function () {
        runAll(rendition);
      });
      // 翻页 / 尺寸变化后重新校正（栏宽可能变了）
      rendition.on("relocated", function () {
        runAll(rendition);
      });
      rendition.on("resized", function () {
        runAll(rendition);
      });
    }
  }

  function wireReader(reader) {
    if (!reader || !reader.rendition) return;
    if (!reader.__readerImageFitWired) {
      reader.__readerImageFitWired = true;
      wireRendition(reader.rendition);
    }
    wireRendition(reader.rendition);
  }

  function patchFactory() {
    var original = global.ePubReader;
    if (typeof original !== "function" || original.__readerImageFitPatched) return;

    var patched = function () {
      var instance = original.apply(this, arguments);
      try {
        wireReader(instance);
      } catch (err) {
        /* 不影响阅读主流程 */
      }
      return instance;
    };
    patched.__readerImageFitPatched = true;

    try {
      global.ePubReader = patched;
    } catch (err) {
      /* ignore */
    }
  }

  function boot() {
    patchFactory();
    wireReader(global.reader);

    // 阅读器实例若晚于本脚本创建，短暂轮询等待
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      patchFactory();
      wireReader(global.reader);
      if ((global.reader && global.reader.rendition && wiredRenditions.length) || tries > 75) {
        clearInterval(timer);
      }
    }, 200);

    // 旋转 / 改窗口大小后重新校正
    var resizeTimer = null;
    global.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        for (var i = 0; i < wiredRenditions.length; i++) runAll(wiredRenditions[i]);
      }, 200);
    });
  }

  global.ReaderImageFit = {
    fit: function (rendition) {
      if (rendition) runAll(rendition);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, false);
  } else {
    boot();
  }
})(window, document);
