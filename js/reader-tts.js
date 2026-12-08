/*!
 * 阅读器人声朗读（Web Speech API）
 *
 * 背景：正文由 epub.js 渲染在 iframe 里，并且是「分栏分页」排版，
 *      所以文章页那套「包一层 <span> 高亮 + window.scrollTo 跟随」的方案
 *      不能照搬：
 *        1. 往 iframe 文档里插 <span> 会改变文本节点结构，而 epub.js 用
 *           CFI（按元素/文本节点序号寻址）做书签、进度与定位，插完节点后
 *           CFI 全部错位，书签会跳到错误位置；
 *        2. 分栏排版下文字横向铺开，window.scrollTo 滚不动正文，真正翻页
 *           要调用 rendition.next() / prev()。
 *
 * 做法：
 *   - 只读不改：全程不往正文 DOM 里插入任何节点，句子位置用 Range +
 *     CSS Custom Highlight API 绘制高亮（注册表与 ::highlight 样式都注入到
 *     各自 iframe 文档里，因为每个 document 有独立的 CSS.highlights）。
 *     浏览器不支持该 API 时退化为「只朗读 + 自动翻页」，不再改 DOM。
 *   - 逐句朗读：按句末标点切句，逐句送入 speechSynthesis。
 *   - 自动跟随：当前句不在可见页内时调用 rendition.next()/prev() 翻页，
 *     跨章节时 rendition.display()，之后用 CFI 重新定位同一句继续朗读。
 *   - 点击句子可从该句开始朗读（与文章页一致）。
 *
 * 用法：在 reader.html 中于 reader.js 之后引入本脚本与 css/reader-tts.css。
 */
(function (global, document) {
  "use strict";

  var synth = global.speechSynthesis;
  if (!synth || typeof global.SpeechSynthesisUtterance === "undefined") {
    return; // 浏览器不支持语音：按钮保持隐藏
  }

  /* ------------------------------------------------------------------ */
  /* 常量                                                                */
  /* ------------------------------------------------------------------ */

  var HIGHLIGHT_NAME = "reader-tts-sentence";
  var MAX_SENTENCE_LEN = 120;   // 超过则按逗号再细分，避免一句读太久
  var SUBCLAUSE_MIN = 60;       // 细分时每段至少字数
  var NAVIGATE_TIMEOUT_MS = 15000;
  var SPEAK_AFTER_CANCEL_MS = 60; // cancel() 后立刻 speak() 在 Chrome 上会丢句
  var MAX_SKIP_SECTIONS = 20;     // 封面/版权页/目录页没有正文，最多向后找这么多章节
  // 看门狗：Chrome 的 speechSynthesis 会偶发「onstart 触发后 onend 永不触发」，
  // 语音队列就此挂死（speaking 一直为 true），表现为朗读无声且不再前进。
  // 这里按字数估算一个宽松的时限，超时未结束就 cancel() 并推进到下一句。
  var WATCHDOG_MIN_MS = 4000;     // 短句最少给这么久
  // 实测中文语音约 260ms/字（1x），这里留足余量：
  // 宁可卡住时多等一会儿，也不能把正常朗读截断（那会听起来像漏读）。
  var WATCHDOG_PER_CHAR_MS = 420;
  var WATCHDOG_MAX_MS = 60000;
  var WATCHDOG_MAX_STRIKES = 3;   // 连续多句都超时则判定环境无法出声，停止朗读

  // 点击句子跳转朗读的手势判定：只有「原地轻点」才算，拖选/长按一律放行
  var CLICK_SLOP_PX = 6;          // 位移超过这个值视为拖动划选
  var LONG_PRESS_MS = 500;        // 按住超过这个时长视为长按（系统菜单/放大镜）
  var TOC_JUMP_TIMEOUT_MS = 20000; // 目录跳转的兜底时限：跳转失败时不要一直挂着标记

  // 整段跳过的标签
  var SKIP_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, IFRAME: 1, OBJECT: 1, EMBED: 1,
    IMG: 1, PICTURE: 1, FIGURE: 1, FIGCAPTION: 1, SVG: 1, MATH: 1,
    VIDEO: 1, AUDIO: 1, CANVAS: 1, SELECT: 1, INPUT: 1, TEXTAREA: 1,
    BUTTON: 1, HEAD: 1, TITLE: 1, LINK: 1, META: 1, NAV: 1
  };

  /* ------------------------------------------------------------------ */
  /* 状态                                                                */
  /* ------------------------------------------------------------------ */

  var reader = null;        // EPUBJS.Reader 实例
  var rendition = null;     // Rendition
  var controls = null;
  var toggleBtn = null;
  var stopBtn = null;
  var rateSel = null;

  var sentences = [];       // [{ text, cfi }]
  var sectionIndex = -1;    // 句子表覆盖的最小 spine 序号
  var lastSectionIndex = -1; // 句子表覆盖的最大 spine 序号
  var index = -1;           // 当前句下标
  var state = "idle";       // idle | playing | paused
  var genToken = 0;         // 防止 stop / 跳转后旧 utterance 回调误触发
  var voices = [];
  var watchdogTimer = null; // 当前句的看门狗定时器
  var watchdogStrikes = 0;  // 连续超时次数

  var busy = false;         // 正在翻页 / 加载章节
  var pendingToken = 0;
  var pendingTimer = null;

  var tocJumpPending = false; // 用户点了目录，rendition.display() 正在跳转
  var tocJumpTimer = null;

  var boundDocs = [];       // 已挂接点击监听的正文文档

  /* ------------------------------------------------------------------ */
  /* 小工具                                                              */
  /* ------------------------------------------------------------------ */

  function setLabel(btn, icon, text) {
    if (!btn) { return; }
    var ico = btn.querySelector(".tts-ico");
    var txt = btn.querySelector(".tts-txt");
    if (ico && txt) {
      ico.textContent = icon;
      txt.textContent = text;
    } else {
      btn.textContent = icon + " " + text;
    }
    btn.setAttribute("aria-label", text);
    btn.title = text;
  }

  function spinePosOf(cfi) {
    try {
      var CFI = global.ePub && global.ePub.CFI;
      if (!CFI || !cfi) { return -1; }
      var pos = new CFI(cfi).spinePos;
      return typeof pos === "number" ? pos : -1;
    } catch (err) {
      return -1;
    }
  }

  function isRTL() {
    try {
      return !!(rendition && rendition.settings && rendition.settings.direction === "rtl");
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 视图 / 文档访问                                                     */
  /* ------------------------------------------------------------------ */

  function renderedViews() {
    var out = [];
    if (!rendition) { return out; }
    try {
      var views = rendition.views ? rendition.views() : null;
      if (views && typeof views.forEach === "function") {
        views.forEach(function (v) {
          if (v && v.contents && v.contents.document) { out.push(v); }
        });
      }
    } catch (err) {
      /* ignore */
    }
    return out;
  }

  function visibleViews() {
    if (!rendition) { return []; }
    try {
      var list = rendition.manager && rendition.manager.visible
        ? rendition.manager.visible()
        : null;
      if (list && list.length) { return list.slice(); }
    } catch (err) {
      /* ignore */
    }
    return renderedViews();
  }

  function viewDocument(view) {
    return (view && view.contents && view.contents.document) || null;
  }

  function findViewBySection(idx) {
    var views = renderedViews();
    for (var i = 0; i < views.length; i++) {
      if (views[i].index === idx) { return views[i]; }
    }
    return null;
  }

  function findViewByDoc(doc) {
    var views = renderedViews();
    for (var i = 0; i < views.length; i++) {
      if (viewDocument(views[i]) === doc) { return views[i]; }
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* 切句                                                                */
  /* ------------------------------------------------------------------ */

  // 按句末标点切句，返回每句在整段文本中的 [起, 止) 区间
  function sentenceRanges(text) {
    var ranges = [];
    var re = /[^。！？!?；;…\n]+[。！？!?；;…]*/g;
    var m;
    while ((m = re.exec(text))) {
      var s = m.index;
      if (m[0].length > MAX_SENTENCE_LEN) {
        // 过长的句子按逗号再细分
        var sub = /[^，,：:]+[，,：:]?/g;
        var sm, bufStart = -1, bufEnd = -1;
        while ((sm = sub.exec(m[0]))) {
          if (bufStart < 0) { bufStart = sm.index; }
          bufEnd = sm.index + sm[0].length;
          if (bufEnd - bufStart >= SUBCLAUSE_MIN) {
            ranges.push([s + bufStart, s + bufEnd]);
            bufStart = -1;
          }
        }
        if (bufStart >= 0) { ranges.push([s + bufStart, s + bufEnd]); }
      } else {
        ranges.push([s, s + m[0].length]);
      }
    }
    return ranges;
  }

  function isSkipped(el, root) {
    while (el && el !== root) {
      if (SKIP_TAGS[el.tagName]) { return true; }
      if (el.getAttribute && el.getAttribute("aria-hidden") === "true") { return true; }
      var win = el.ownerDocument && el.ownerDocument.defaultView;
      if (win) {
        var style = win.getComputedStyle(el);
        if (style && (style.display === "none" || style.visibility === "hidden")) { return true; }
      }
      el = el.parentElement;
    }
    return false;
  }

  function isBlockEl(el, win) {
    var d = win.getComputedStyle(el).display;
    return d !== "inline" && d !== "inline-block" && d !== "inline-flex" &&
      d !== "inline-grid" && d !== "contents" && d !== "ruby" &&
      d !== "ruby-text" && d !== "ruby-base";
  }

  /* ------------------------------------------------------------------ */
  /* 句子采集                                                            */
  /* ------------------------------------------------------------------ */

  // 采集某个视图里的全部句子（按 DOM 顺序），返回 [{ text, cfi }]
  function collectSentences(view) {
    var doc = viewDocument(view);
    if (!doc || !doc.body) { return []; }

    var win = doc.defaultView;
    var root = doc.body;
    var out = [];
    var run = [];

    function flushRun() {
      if (!run.length) { return; }
      var nodes = run.slice();
      run = [];

      // 先快照文本节点（只读，不改动 DOM）
      var textNodes = [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n.nodeType === 3) {
          if (n.nodeValue) { textNodes.push(n); }
        } else {
          var walker = doc.createTreeWalker(n, NodeFilter.SHOW_TEXT, {
            acceptNode: function (node) {
              if (!node.nodeValue || !node.nodeValue.trim()) { return NodeFilter.FILTER_REJECT; }
              if (isSkipped(node.parentElement, root)) { return NodeFilter.FILTER_REJECT; }
              return NodeFilter.FILTER_ACCEPT;
            }
          });
          while (walker.nextNode()) { textNodes.push(walker.currentNode); }
        }
      }
      if (!textNodes.length) { return; }

      var full = "";
      var meta = [];
      for (var j = 0; j < textNodes.length; j++) {
        meta.push({ node: textNodes[j], base: full.length, len: textNodes[j].nodeValue.length });
        full += textNodes[j].nodeValue;
      }
      if (!full.trim()) { return; }

      var ranges = sentenceRanges(full);
      for (var r = 0; r < ranges.length; r++) {
        var s = ranges[r][0], e = ranges[r][1];
        var text = full.slice(s, e);
        if (!text.trim()) { continue; }

        // 定位该句覆盖的首尾文本节点与偏移
        var startSeg = null, endSeg = null;
        for (var k = 0; k < meta.length; k++) {
          var seg = meta[k];
          var a = Math.max(s, seg.base);
          var b = Math.min(e, seg.base + seg.len);
          if (a >= b) { continue; }
          if (!startSeg) { startSeg = { node: seg.node, offset: a - seg.base }; }
          endSeg = { node: seg.node, offset: b - seg.base };
        }
        if (!startSeg || !endSeg) { continue; }

        out.push({ text: text.trim(), cfi: cfiFromSentence(view, startSeg, endSeg) });
      }
    }

    function walk(parent) {
      for (var child = parent.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          if (child.nodeValue && child.nodeValue.trim()) { run.push(child); }
        } else if (child.nodeType === 1) {
          if (SKIP_TAGS[child.tagName] || isSkipped(child, root)) {
            flushRun();
            continue;
          }
          if (isBlockEl(child, win)) {
            flushRun();
            walk(child);
          } else {
            run.push(child);
          }
        }
      }
      flushRun();
    }

    walk(root);
    return out;
  }

  // 用首尾文本节点 + 偏移生成 CFI；失败返回 null（仍可朗读，只是无法跨渲染定位）
  function cfiFromSentence(view, startSeg, endSeg) {
    try {
      var doc = viewDocument(view);
      var range = doc.createRange();
      range.setStart(startSeg.node, startSeg.offset);
      range.setEnd(endSeg.node, endSeg.offset);
      return view.contents.cfiFromRange(range) || null;
    } catch (err) {
      return null;
    }
  }

  // CFI -> 当前已渲染视图里的 Range（视图被重新渲染后依然可用）
  function rangeFromCfi(cfi) {
    if (!cfi) { return null; }
    try {
      var CFI = global.ePub && global.ePub.CFI;
      if (!CFI) { return null; }
      var parsed = new CFI(cfi);
      var view = findViewBySection(parsed.spinePos);
      if (!view) { return null; }
      var doc = viewDocument(view);
      if (!doc) { return null; }
      var range = parsed.toRange(doc);
      if (!range) { return null; }
      return { range: range, view: view, doc: doc };
    } catch (err) {
      return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 高亮（只读 DOM：CSS Custom Highlight API）                          */
  /* ------------------------------------------------------------------ */

  // 每个 iframe 文档有独立的 CSS.highlights 注册表，样式也要注入到该文档
  function injectHighlightStyle(doc) {
    if (!doc || doc.__readerTtsStyled) { return; }
    doc.__readerTtsStyled = true;
    try {
      var style = doc.createElement("style");
      style.setAttribute("data-reader-tts", "1");
      // 与文章页保持一致：浅橙色底，不改文字颜色
      style.textContent =
        "::highlight(" + HIGHLIGHT_NAME + ") {" +
        " background-color: #ffedd5;" +
        " color: inherit;" +
        "}";
      (doc.head || doc.documentElement).appendChild(style);
    } catch (err) {
      /* ignore */
    }
  }

  function clearHighlight() {
    var views = renderedViews();
    for (var i = 0; i < views.length; i++) {
      var doc = viewDocument(views[i]);
      if (!doc) { continue; }
      try {
        var win = doc.defaultView;
        if (win && win.CSS && win.CSS.highlights && win.CSS.highlights.has(HIGHLIGHT_NAME)) {
          win.CSS.highlights.delete(HIGHLIGHT_NAME);
        }
      } catch (err) {
        /* ignore */
      }
    }
  }

  function applyHighlight(info) {
    clearHighlight();
    if (!info || !info.range || !info.doc) { return false; }
    try {
      var win = info.doc.defaultView;
      if (!win || !win.CSS || !win.CSS.highlights || typeof win.Highlight === "undefined") {
        return false; // 不支持则只朗读，绝不改 DOM
      }
      injectHighlightStyle(info.doc);
      win.CSS.highlights.set(HIGHLIGHT_NAME, new win.Highlight(info.range));
      return true;
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 可见性判断（分栏排版要按容器可视窗口，而不是 iframe 自身宽度）      */
  /* ------------------------------------------------------------------ */

  function visibleWindow() {
    var left = 0, top = 0;
    var right = global.innerWidth || document.documentElement.clientWidth || 0;
    var bottom = global.innerHeight || document.documentElement.clientHeight || 0;
    try {
      var container = rendition && rendition.manager && rendition.manager.container;
      if (container) {
        var c = container.getBoundingClientRect();
        if (c.width && c.height) {
          left = Math.max(left, c.left);
          top = Math.max(top, c.top);
          right = Math.min(right, c.right);
          bottom = Math.min(bottom, c.bottom);
        }
      }
    } catch (err) {
      /* ignore */
    }
    return { left: left, top: top, right: right, bottom: bottom };
  }

  function firstRect(range) {
    var rects = range.getClientRects();
    for (var i = 0; i < rects.length; i++) {
      if (rects[i].width > 0 || rects[i].height > 0) { return rects[i]; }
    }
    return null;
  }

  // 把句子首行矩形从 iframe 坐标系换算到宿主页面坐标系（兼容缩放）
  function sentenceRectInParent(info) {
    var iframe = info.view && info.view.iframe;
    if (!iframe) { return null; }
    var r = firstRect(info.range);
    if (!r) { return null; }
    var iRect = iframe.getBoundingClientRect();
    var scaleX = iframe.offsetWidth ? iRect.width / iframe.offsetWidth : 1;
    var scaleY = iframe.offsetHeight ? iRect.height / iframe.offsetHeight : 1;
    return {
      left: iRect.left + r.left * scaleX,
      top: iRect.top + r.top * scaleY,
      right: iRect.left + r.right * scaleX,
      bottom: iRect.top + r.bottom * scaleY
    };
  }

  // 返回 "visible" | "next" | "prev" | "unknown"
  function visibility(info) {
    if (!info || !info.range) { return "unknown"; }
    var rect = sentenceRectInParent(info);
    if (!rect) { return "unknown"; }
    var w = visibleWindow();
    if (w.right <= w.left || w.bottom <= w.top) { return "unknown"; }

    var inX = rect.right > w.left && rect.left < w.right;
    var inY = rect.bottom > w.top && rect.top < w.bottom;
    if (inX && inY) { return "visible"; }

    if (!inX) {
      var toRight = rect.left >= w.right;
      var toLeft = rect.right <= w.left;
      if (toRight || toLeft) {
        var forward = toRight;
        if (isRTL()) { forward = toLeft; }
        return forward ? "next" : "prev";
      }
    }
    if (!inY) {
      return rect.top >= w.bottom ? "next" : "prev";
    }
    return "visible";
  }

  /* ------------------------------------------------------------------ */
  /* 音色                                                                */
  /* ------------------------------------------------------------------ */

  function loadVoices() {
    try {
      voices = synth.getVoices() || [];
    } catch (err) {
      voices = [];
    }
    updateVoiceHint();
  }
  loadVoices();
  if (synth.addEventListener) {
    synth.addEventListener("voiceschanged", loadVoices);
  } else {
    synth.onvoiceschanged = loadVoices;
  }
  // Chrome / Edge 首次调用 getVoices() 常常返回空数组，稍后再取一次兜底
  setTimeout(loadVoices, 300);
  setTimeout(loadVoices, 1500);

  function pickVoice() {
    var zh = voices.filter(function (v) {
      return /^zh([-_]|$)/i.test(v.lang) || /Chinese|中文/i.test(v.name);
    });
    var prefer = ["Xiaoxiao", "晓晓", "Natural", "Google", "Tingting", "婷婷", "Huihui", "Microsoft"];
    for (var i = 0; i < prefer.length; i++) {
      for (var j = 0; j < zh.length; j++) {
        if (zh[j].name.indexOf(prefer[i]) !== -1) { return zh[j]; }
      }
    }
    return zh[0] || null;
  }

  function hasChineseVoice() {
    return pickVoice() !== null;
  }

  // 系统没有中文语音时朗读会没有声音（甚至完全不出声），
  // 把原因写在按钮 title 上，用户才知道该去装语音包而不是以为功能坏了。
  function updateVoiceHint() {
    if (!controls) { return; }
    var hint = hasChineseVoice()
      ? ""
      : "未检测到中文语音，朗读可能没有声音：请在系统「设置 → 时间和语言 → 语音」中添加中文语音包";
    if (hint) {
      controls.setAttribute("data-tts-warning", "1");
      controls.title = hint;
      if (toggleBtn) { toggleBtn.title = hint; }
    } else {
      controls.removeAttribute("data-tts-warning");
      controls.title = "";
      if (toggleBtn) { toggleBtn.title = "朗读"; }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 句子表管理                                                          */
  /* ------------------------------------------------------------------ */

  function buildSentences(preferView) {
    var views = visibleViews();
    if (!views.length) {
      sentences = [];
      sectionIndex = -1;
      lastSectionIndex = -1;
      return;
    }

    views.sort(function (a, b) { return a.index - b.index; });

    var list = [];
    var first = -1, last = -1;
    for (var i = 0; i < views.length; i++) {
      var v = views[i];
      if (preferView && v !== preferView && v.index !== preferView.index) { continue; }
      var part = collectSentences(v);
      if (!part.length) { continue; }
      if (first < 0 || v.index < first) { first = v.index; }
      if (last < 0 || v.index > last) { last = v.index; }
      list = list.concat(part);
    }

    // preferView 没有内容时退回全部可见视图
    if (!list.length && preferView) { return buildSentences(null); }

    sentences = list;
    sectionIndex = first;
    lastSectionIndex = last;
  }

  // 采集「已读到的章节之后」的可见视图，用于「读完了，往后找下一段正文」。
  // 不这样做的话，当前章节会被重复采集，导致同一章被无限重读。
  // 边界用 exclusive 参数区分：刚翻到新章节时要包含它（false），
  // 已经读过它之后再往后找时则要排除（true）。
  function buildSentencesAfter(fromIndex, exclusive) {
    var views = visibleViews();
    if (!views.length) {
      // 没有可见视图：必须清空，否则调用方会拿旧句子表把同一章反复重读
      sentences = [];
      sectionIndex = -1;
      lastSectionIndex = -1;
      return;
    }
    views.sort(function (a, b) { return a.index - b.index; });

    var list = [];
    var first = -1, last = -1;
    for (var i = 0; i < views.length; i++) {
      var v = views[i];
      if (exclusive ? v.index <= fromIndex : v.index < fromIndex) { continue; }
      var part = collectSentences(v);
      if (!part.length) { continue; }
      if (first < 0 || v.index < first) { first = v.index; }
      if (last < 0 || v.index > last) { last = v.index; }
      list = list.concat(part);
    }

    // 没找到也要覆盖旧表：保留旧句子表会让「读完的章节」被无限重读
    sentences = list;
    sectionIndex = first;
    lastSectionIndex = last;
  }

  // 重建句子表并把朗读位置映射回新表（按 CFI，其次按文本）
  function rebuildKeepingPosition() {
    var activeCfi = (index >= 0 && sentences[index]) ? sentences[index].cfi : null;
    var activeText = (index >= 0 && sentences[index]) ? sentences[index].text : null;
    buildSentences(null);

    if (activeCfi) {
      for (var i = 0; i < sentences.length; i++) {
        if (sentences[i].cfi === activeCfi) { index = i; return; }
      }
    }
    if (activeText) {
      for (var j = 0; j < sentences.length; j++) {
        if (sentences[j].text === activeText) { index = j; return; }
      }
    }
    if (index >= sentences.length) { index = sentences.length - 1; }
  }

  function spineLength() {
    try { return reader.book.spine.spineItems.length; } catch (err) { return 0; }
  }

  function sectionAt(i) {
    try { return reader.book.spine.get(i); } catch (err) { return null; }
  }

  // 当前可见的最小 spine 序号
  function currentSectionIndex() {
    var views = visibleViews();
    if (!views.length) { return -1; }
    var min = views[0].index;
    for (var i = 1; i < views.length; i++) {
      if (views[i].index < min) { min = views[i].index; }
    }
    return min;
  }

  // fromIndex 之后第一个线性章节，没有则返回 -1
  function nextLinearIndex(fromIndex) {
    var total = spineLength();
    for (var i = fromIndex + 1; i < total; i++) {
      var s = sectionAt(i);
      if (s && s.linear) { return i; }
    }
    return -1;
  }

  /* ------------------------------------------------------------------ */
  /* 导航：翻页 / 跨章节                                                 */
  /* ------------------------------------------------------------------ */

  function cancelPending() {
    pendingToken++;
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    busy = false;
  }

  function runNavigation(startFn, done) {
    busy = true;
    var myToken = pendingToken;
    var finished = false;

    function finish(ok) {
      if (finished) { return; }
      finished = true;
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      if (myToken === pendingToken) { busy = false; }
      done(ok);
    }

    pendingTimer = setTimeout(function () { finish(false); }, NAVIGATE_TIMEOUT_MS);

    var promise;
    try {
      promise = startFn();
    } catch (err) {
      finish(false);
      return;
    }
    if (!promise || typeof promise.then !== "function") {
      finish(false);
      return;
    }
    promise.then(function () { finish(true); }, function () { finish(false); });
  }

  function navigate(forward, done) {
    if (!rendition) { done(false); return; }
    runNavigation(function () {
      return forward ? rendition.next() : rendition.prev();
    }, done);
  }

  function goToSection(targetIndex, done) {
    if (!rendition || !reader) { done(false); return; }
    var section = null;
    try {
      section = reader.book.spine.get(targetIndex);
    } catch (err) {
      section = null;
    }
    if (!section) { done(false); return; }
    runNavigation(function () {
      return rendition.display(section.href);
    }, done);
  }

  /* ------------------------------------------------------------------ */
  /* 播放控制                                                            */
  /* ------------------------------------------------------------------ */

  function updateUI() {
    if (!toggleBtn) { return; }
    if (state === "playing") {
      setLabel(toggleBtn, "⏸", "暂停");
      toggleBtn.setAttribute("aria-pressed", "true");
      stopBtn.hidden = false;
    } else if (state === "paused") {
      setLabel(toggleBtn, "▶", "继续");
      toggleBtn.setAttribute("aria-pressed", "true");
      stopBtn.hidden = false;
    } else {
      setLabel(toggleBtn, "🔊", "朗读");
      toggleBtn.setAttribute("aria-pressed", "false");
      stopBtn.hidden = true;
    }
  }

  // ---------- 看门狗 ----------
  // Chrome 的 speechSynthesis 偶发 onstart 之后 onend 永不触发，语音队列挂死，
  // 表现为「朗读没声音、也不再往下走」。超时未结束就 cancel() 并推进下一句，
  // 保证朗读不会永久卡住；连续多次超时说明环境确实无法出声，直接停止。
  function watchdogTimeout(text, rate) {
    var len = (text || "").length;
    var r = rate > 0 ? rate : 1;
    var ms = Math.round((len * WATCHDOG_PER_CHAR_MS) / r);
    return Math.max(WATCHDOG_MIN_MS, Math.min(WATCHDOG_MAX_MS, ms));
  }

  function clearWatchdog() {
    if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; }
  }

  // 给当前句装上看门狗。onStall 由调用方提供（推进到下一句 / 停止）。
  function armWatchdog(text, rate, token, onStall) {
    clearWatchdog();
    watchdogTimer = setTimeout(function () {
      watchdogTimer = null;
      if (token !== genToken || state !== "playing") { return; }
      watchdogStrikes++;
      if (watchdogStrikes >= WATCHDOG_MAX_STRIKES) { finish(); return; }
      onStall();
    }, watchdogTimeout(text, rate));
  }

  function finish() {
    genToken++;
    cancelPending();
    state = "idle";
    index = -1;
    clearWatchdog();
    watchdogStrikes = 0;
    clearHighlight();
    updateUI();
  }

  function stop() {
    genToken++;
    synth.cancel();
    finish();
  }

  // 确保目标句在可见页内；需要时翻页 / 跨章节
  function revealSentence(i, token, callback) {
    if (i < 0 || i >= sentences.length) { callback(false); return; }

    var info = rangeFromCfi(sentences[i].cfi);
    if (info) {
      var v = visibility(info);
      if (v === "visible") { callback(true); return; }
      if (busy) { callback(false); return; }
      attempt(v === "prev" ? false : true);
      return;
    }

    // 句子所在章节没有渲染出来
    var pos = spinePosOf(sentences[i].cfi);
    if (pos >= 0 && sectionIndex >= 0 && (pos < sectionIndex || pos > lastSectionIndex)) {
      if (busy) { callback(false); return; }
      goToSection(pos, function (ok) {
        if (token !== genToken) { return; }
        callback(ok && !!rangeFromCfi(sentences[i] && sentences[i].cfi));
      });
      return;
    }

    // 同一章节却解析失败：重建句子表后再定位一次
    rebuildKeepingPosition();
    if (index >= 0 && index < sentences.length) {
      var again = rangeFromCfi(sentences[index].cfi);
      if (again) {
        var v2 = visibility(again);
        if (v2 === "visible") { callback(true); return; }
        if (busy) { callback(false); return; }
        attempt(v2 === "prev" ? false : true);
        return;
      }
    }
    callback(false);

    function attempt(forward) {
      navigate(forward, function (ok) {
        if (token !== genToken) { return; }
        if (!ok) { callback(false); return; }

        var cur = sentences[i] && rangeFromCfi(sentences[i].cfi);
        if (cur && visibility(cur) === "visible") { callback(true); return; }

        // 翻页没翻到目标章节：直接跳章节
        var p = spinePosOf(sentences[i] && sentences[i].cfi);
        var views = visibleViews();
        if (p >= 0 && views.length && views[0].index !== p) {
          goToSection(p, function (ok2) {
            if (token !== genToken) { return; }
            callback(ok2 && !!rangeFromCfi(sentences[i] && sentences[i].cfi));
          });
          return;
        }
        callback(!!cur);
      });
    }
  }

  function speakFrom(i) {
    if (i >= sentences.length) {
      // 当前章节读完了：往后找下一段正文，排除已读过的章节
      advanceUntilReadable(lastSectionIndex, genToken, MAX_SKIP_SECTIONS, true);
      return;
    }

    index = i;
    var token = genToken;
    clearWatchdog();

    revealSentence(i, token, function (visible) {
      if (token !== genToken || state !== "playing") { return; }

      var s = sentences[index];
      if (!s) { finish(); return; }

      var info = rangeFromCfi(s.cfi);
      if (visible && info) { applyHighlight(info); } else { clearHighlight(); }

      var u = new global.SpeechSynthesisUtterance(s.text);
      var voice = pickVoice();
      if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = "zh-CN"; }
      u.rate = parseFloat(rateSel && rateSel.value) || 1;

      var settled = false;
      function settle() {
        if (settled) { return false; }
        settled = true;
        clearWatchdog();
        return true;
      }

      u.onend = function () {
        if (!settle()) { return; }
        if (token !== genToken) { return; }
        watchdogStrikes = 0;
        speakFrom(index + 1);
      };
      u.onerror = function (e) {
        if (!settle()) { return; }
        if (token !== genToken) { return; }
        if (e && (e.error === "interrupted" || e.error === "canceled")) { return; }
        finish();
      };

      synth.speak(u);

      // 看门狗：超时仍未结束说明语音队列挂死，取消并推进到下一句
      armWatchdog(s.text, u.rate, token, function () {
        settled = true;
        synth.cancel();
        setTimeout(function () {
          if (token !== genToken || state !== "playing") { return; }
          speakFrom(index + 1);
        }, SPEAK_AFTER_CANCEL_MS);
      });
    });
  }

  // 从 fromIndex 起找第一个有正文的章节并从头朗读。
  // 封面、版权页、目录页往往只有图片，必须自动跳过，否则点「朗读」没反应。
  // exclusive=true 表示 fromIndex 这一章已经读完，要从它之后找。
  function advanceUntilReadable(fromIndex, token, triesLeft, exclusive) {
    if (token !== genToken || state !== "playing") { return; }

    // 只看 fromIndex 之后（未读过）的章节，避免把当前章节再读一遍
    buildSentencesAfter(fromIndex, exclusive);
    if (sentences.length) {
      speakFrom(0);
      return;
    }

    if (triesLeft <= 0) { finish(); return; }
    var next = nextLinearIndex(fromIndex);
    if (next < 0) { finish(); return; }

    goToSection(next, function (ok) {
      if (token !== genToken) { return; }
      if (!ok) { finish(); return; }
      // 已经跳到 next 这一章：它还没读过，所以要包含进来
      advanceUntilReadable(next, token, triesLeft - 1, false);
    });
  }

  // 重新开始朗读（cancel 之后要留一点间隔，否则 Chrome 会吞掉第一句）
  function begin(startFn) {
    genToken++;
    synth.cancel();
    cancelPending();
    state = "playing";
    updateUI();
    clearWatchdog();
    watchdogStrikes = 0;
    var token = genToken;
    setTimeout(function () {
      if (token !== genToken || state !== "playing") { return; }
      startFn(token);
    }, SPEAK_AFTER_CANCEL_MS);
  }

  function restartFrom(i) {
    begin(function () { speakFrom(i); });
  }

  // 当前可见页里最靠前的一句（用户先跳到某页再点朗读时，从这里开始念）。
  // 句子表按章节从开头排，但用户看到的只是当前这一页，所以要按可见性筛，
  // 而不能简单从 sentences[0] 开始 —— 那会跳回章节开头。
  //
  // 排序必须「先栏后行」：分栏排版下 iframe 横向铺开好几栏，
  // 左栏和右栏的 top 会交错，直接按 top 排序会选到右栏的句子。
  function firstVisibleSentenceIndex() {
    var w = visibleWindow();
    var best = -1;
    var bestPos = null;
    var columnWidth = 0;
    try {
      var layout = rendition && rendition._layout;
      columnWidth = (layout && layout.columnWidth) || 0;
    } catch (err) {
      columnWidth = 0;
    }

    for (var i = 0; i < sentences.length; i++) {
      var info = rangeFromCfi(sentences[i].cfi);
      if (!info) { continue; }
      var rect = sentenceRectInParent(info);
      if (!rect) { continue; }
      if (rect.right <= w.left || rect.left >= w.right ||
          rect.bottom <= w.top || rect.top >= w.bottom) {
        continue; // 不在当前页
      }
      // 栏位优先于行：先按栏序，再按行序（双栏时左栏整体在右栏之前）
      var column = columnWidth > 0
        ? Math.floor((rect.left - w.left) / columnWidth)
        : 0;
      var pos = column * 10000000 + rect.top * 1000 + rect.left;
      if (best < 0 || pos < bestPos) { best = i; bestPos = pos; }
    }
    return best;
  }

  function play() {
    begin(function (token) {
      // 先读当前页；若当前页没有正文（封面/版权页/目录页）再往后找
      buildSentences(null);
      if (sentences.length) {
        // 从当前可见页的第一句开始，而不是章节开头
        // （用户可能先翻了页 / 点了书签 / 点了目录，再按朗读）
        var start = firstVisibleSentenceIndex();
        speakFrom(start >= 0 ? start : 0);
        return;
      }
      // 当前页没有正文：从下一章开始找，章节本身不算读过
      advanceUntilReadable(currentSectionIndex(), token, MAX_SKIP_SECTIONS, true);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 点击句子跳转朗读                                                    */
  /* ------------------------------------------------------------------ */

  function sentenceIndexAtPoint(doc, x, y) {
    var node = null, offset = 0;
    try {
      if (doc.caretPositionFromPoint) {
        var pos = doc.caretPositionFromPoint(x, y);
        if (pos) { node = pos.offsetNode; offset = pos.offset; }
      } else if (doc.caretRangeFromPoint) {
        var r = doc.caretRangeFromPoint(x, y);
        if (r) { node = r.startContainer; offset = r.startOffset; }
      }
    } catch (err) {
      return -1;
    }
    if (!node) { return -1; }

    for (var i = 0; i < sentences.length; i++) {
      var info = rangeFromCfi(sentences[i].cfi);
      if (!info || info.doc !== doc) { continue; }
      try {
        if (info.range.isPointInRange(node, offset)) { return i; }
      } catch (err2) {
        /* 不同文档或节点已失效 */
      }
    }
    return -1;
  }

  function bindDocument(doc) {
    if (!doc || doc.__readerTtsBound) { return; }
    doc.__readerTtsBound = true;
    boundDocs.push(doc);

    // 记录按下位置：只有「原地轻点」才算跳转朗读，拖选/长按一律放行
    var downX = 0, downY = 0, downAt = 0, moved = false, pressed = false;

    doc.addEventListener("pointerdown", function (e) {
      downX = e.clientX;
      downY = e.clientY;
      downAt = Date.now();
      moved = false;
      pressed = true;
    }, true);

    doc.addEventListener("pointermove", function (e) {
      if (!pressed) { return; }
      // 触屏上哪怕手指轻微滑动也会触发 move，用阈值区分「点」与「拖」
      if (Math.abs(e.clientX - downX) > CLICK_SLOP_PX ||
          Math.abs(e.clientY - downY) > CLICK_SLOP_PX) {
        moved = true;
      }
    }, true);

    // 手势结束就复位，避免上一次的状态残留到下一次点击
    function release() { pressed = false; }
    doc.addEventListener("pointerup", release, true);
    doc.addEventListener("pointercancel", release, true);

    doc.addEventListener("click", function (e) {
      // 未开启朗读时，正文的点击/拖选完全交还给浏览器（选中、复制、翻页都不受影响）
      if (state !== "playing" && state !== "paused") { return; }

      // 拖动划选（复制文字）不触发跳转
      if (moved) { return; }

      // 长按（调出系统菜单/放大镜）不触发跳转
      if (downAt && Date.now() - downAt > LONG_PRESS_MS) { return; }

      // 链接、按钮等交互元素不劫持
      var target = e.target;
      var interactive = target && target.closest
        ? target.closest("a, button, select, input, textarea, [onclick], [epubcfi]")
        : null;
      if (interactive) { return; }

      // 仍有非空选区（例如双击选词、Shift+方向键扩展选区）时也不劫持
      try {
        var win = doc.defaultView;
        var sel = win && win.getSelection ? win.getSelection() : null;
        if (sel && !sel.isCollapsed && String(sel).trim()) { return; }
      } catch (err) {
        /* ignore */
      }

      var view = findViewByDoc(doc);
      if (!view) { return; }

      // 点的是句子表之外的章节：先切换句子表
      if (sectionIndex < 0 || view.index < sectionIndex || view.index > lastSectionIndex) {
        buildSentences(view);
        if (!sentences.length) { return; }
      }

      var idx = sentenceIndexAtPoint(doc, e.clientX, e.clientY);
      if (idx < 0) { return; }
      e.preventDefault();
      restartFrom(idx);
    }, false);
  }

  function bindVisibleDocuments() {
    var views = renderedViews();
    for (var i = 0; i < views.length; i++) {
      var doc = viewDocument(views[i]);
      if (doc) { bindDocument(doc); }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 事件绑定                                                            */
  /* ------------------------------------------------------------------ */

  function bindControls() {
    controls = document.getElementById("tts-controls");
    toggleBtn = document.getElementById("tts-toggle");
    stopBtn = document.getElementById("tts-stop");
    rateSel = document.getElementById("tts-rate");
    if (!controls || !toggleBtn || !stopBtn || !rateSel) { return false; }

    toggleBtn.addEventListener("click", function () {
      if (state === "idle") {
        play();
      } else if (state === "playing") {
        state = "paused";
        // 暂停期间看门狗不能触发，否则会把当前句当成「卡死」跳过去
        clearWatchdog();
        synth.pause();
        updateUI();
      } else {
        state = "playing";
        updateUI();
        if (synth.speaking || synth.pending) {
          synth.resume();
          // 恢复后重新装上看门狗：暂停期间它已被清掉
          var cur = sentences[index];
          if (cur) {
            var resumeToken = genToken;
            armWatchdog(cur.text, parseFloat(rateSel.value) || 1, resumeToken, function () {
              synth.cancel();
              setTimeout(function () {
                if (resumeToken !== genToken || state !== "playing") { return; }
                speakFrom(index + 1);
              }, SPEAK_AFTER_CANCEL_MS);
            });
          }
        } else {
          // 没有正在播的语音（暂停期间翻过页 / 跳转过）：
          // 优先从当前可见页的第一句继续，而不是回到暂停时的旧位置
          var resumeAt = firstVisibleSentenceIndex();
          if (resumeAt < 0) { resumeAt = Math.max(index, 0); }
          restartFrom(resumeAt);
        }
      }
    });

    stopBtn.addEventListener("click", stop);

    // 语速即时生效：从当前句重新朗读
    rateSel.addEventListener("change", function () {
      if (state === "idle") { return; }
      restartFrom(Math.max(index, 0));
    });

    updateUI();
    return true;
  }

  function wireRendition(inst) {
    if (!inst || !inst.rendition) { return; }
    reader = inst;
    rendition = inst.rendition;

    if (rendition.__readerTtsWired) { return; }
    rendition.__readerTtsWired = true;

    // 视图渲染完成后挂接点击监听（朗读定位始终用 CFI 重新解析，不依赖旧 Range）
    if (rendition.hooks && rendition.hooks.content) {
      rendition.hooks.content.register(function (contents) {
        var doc = contents && (contents.document || (contents.contents && contents.contents.document));
        if (doc) { bindDocument(doc); }
      });
    }

    if (typeof rendition.on === "function") {
      rendition.on("rendered", bindVisibleDocuments);
      rendition.on("displayed", bindVisibleDocuments);
      rendition.on("relocated", function () {
        bindVisibleDocuments();
        // 目录跳转落地：让朗读跟到新位置（自己的自动翻页不会置这个标记）
        if (tocJumpPending) { onTocJumpLanded(genToken); }
      });
    }

    bindTocJump();
    bindVisibleDocuments();
  }

  // 点击目录跳到指定章节后，朗读要跟着定位到那一页，而不是继续念旧位置。
  // 目录跳转走 rendition.display()，与朗读自身的自动翻页共用同一个队列，
  // 所以这里用「跳转进行中」标记区分二者，避免自己的翻页被误判成用户跳转。
  function bindTocJump() {
    var toc = document.getElementById("tocView");
    if (!toc || toc.__readerTtsTocBound) { return; }
    toc.__readerTtsTocBound = true;

    toc.addEventListener("click", function (e) {
      // 只认目录条目的链接；目录里的小箭头（展开/收起）不是跳转
      var link = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!link) { return; }
      if (link.classList && link.classList.contains("toc_toggle")) { return; }
      tocJumpPending = true;
      if (tocJumpTimer) { clearTimeout(tocJumpTimer); }
      // 兜底：跳转被取消或失败时不要一直挂着标记
      tocJumpTimer = setTimeout(function () {
        tocJumpPending = false;
        tocJumpTimer = null;
      }, TOC_JUMP_TIMEOUT_MS);
    }, true);
  }

  // 目录跳转落地后：丢弃旧章节的句子与正在播的语音，重新采集并从新页第一句开始。
  // 旧语音必须 cancel()，否则它的 onend 会拿旧句子表继续往下念。
  function onTocJumpLanded(token) {
    tocJumpPending = false;
    if (tocJumpTimer) { clearTimeout(tocJumpTimer); tocJumpTimer = null; }
    if (state !== "playing" && state !== "paused") { return; }

    genToken++;              // 让跳转前那一轮的回调全部失效
    synth.cancel();
    clearWatchdog();
    cancelPending();         // 朗读自身的翻页/跳章也不能再插队
    watchdogStrikes = 0;

    var wasPaused = state === "paused";

    buildSentences(null);
    if (!sentences.length) {
      // 跳到封面/版权页这类没有正文的页：往后找第一段正文
      if (wasPaused) { index = 0; clearHighlight(); updateUI(); return; }
      state = "playing";
      updateUI();
      advanceUntilReadable(currentSectionIndex(), genToken, MAX_SKIP_SECTIONS, true);
      return;
    }

    if (wasPaused) {
      // 暂停中跳转：只更新位置，保持暂停；点「继续」后从新页开始
      var pausedStart = firstVisibleSentenceIndex();
      index = pausedStart >= 0 ? pausedStart : 0;
      clearHighlight();
      updateUI();
      return;
    }

    state = "playing";
    updateUI();
    var newToken = genToken;
    var jumpStart = firstVisibleSentenceIndex();
    if (jumpStart < 0) { jumpStart = 0; }
    setTimeout(function () {
      if (newToken !== genToken || state !== "playing") { return; }
      speakFrom(jumpStart);
    }, SPEAK_AFTER_CANCEL_MS);
  }

  function boot() {
    if (!bindControls()) { return; }

    // 正文渲染出来之前先隐藏按钮，避免空书时误点
    controls.hidden = true;
    updateVoiceHint();

    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      var inst = global.reader;
      if (inst && inst.rendition) {
        clearInterval(timer);
        wireRendition(inst);
        controls.hidden = false;
        updateVoiceHint();
      } else if (tries > 150) {
        clearInterval(timer);
      }
    }, 200);

    global.addEventListener("beforeunload", function () { synth.cancel(); });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden && state === "playing") {
        synth.pause();
        state = "paused";
        updateUI();
      }
    });
  }

  global.ReaderTTS = {
    play: function () { if (state === "idle") { play(); } },
    pause: function () {
      if (state === "playing") { state = "paused"; synth.pause(); updateUI(); }
    },
    stop: stop,
    state: function () { return state; },
    sentences: function () { return sentences.slice(); }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, false);
  } else {
    boot();
  }
})(window, document);
