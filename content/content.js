/**
 * WA Chat Extractor — content script
 *
 * كل منطق التعامل مع DOM واتساب ويب معزول في هذا الملف.
 * واتساب يغيّر كلاساتـه باستمرار، لذلك نعتمد على السمات المستقرة:
 *   - div[data-id]             → صف الرسالة (data-id = "{fromMe}_{chatJid}_{msgId}")
 *   - .copyable-text           → نص الرسالة، مع data-pre-plain-text يحمل [الوقت، التاريخ] المرسل:
 *   - #pane-side               → قائمة المحادثات
 *   - div[data-tab="3"]        → خانة البحث في الشريط الجانبي
 * وكل محدد له بدائل احتياطية.
 */

(() => {
  if (window.__waChatExtractorLoaded) return;
  window.__waChatExtractorLoaded = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // الدوال النقية (تحليل تواريخ/بناء ملفات) تعيش في pure.js المحمّلة قبل هذا الملف
  const WAPure = window.WAPure;

  // حالة تُحدَّث باستمرار حتى يستطيع الـ popup إعادة الاتصال لو أُغلق أثناء الاستخراج
  const state = {
    running: false,
    phase: 'idle', // idle | scanning | opening | scrolling | generating | done | error
    count: 0,
    cap: 0,
    error: null,
    lastResult: null, // { chatName, messageCount, files, truncated, stopped }
  };

  let stopRequested = false;

  /** إشعار تقدم آمن — لا يرمي لو كان الـ popup مغلقاً */
  function notifyProgress(p) {
    try {
      const maybePromise = chrome.runtime.sendMessage({ type: 'progress', ...p });
      if (maybePromise && typeof maybePromise.catch === 'function') maybePromise.catch(() => {});
    } catch { /* الـ popup مغلق — لا بأس */ }
  }

  // ============================================================
  // محددات DOM (متعددة الاحتياطات)
  // ============================================================

  const SEL = {
    chatList: '#pane-side',
    chatItems: [
      '#pane-side div[role="listitem"]',
      '#pane-side [data-testid="chat-list-item"]',
      '#pane-side div[role="gridcell"]',
    ],
    main: ['#main', 'div[data-testid="conversation-panel"]'],
    messages: [
      '#main div[data-id]',
      'div[data-id]',
    ],
    searchBox: [
      '#side div[data-tab="3"][contenteditable="true"]',
      'div[data-tab="3"][contenteditable="true"]',
      '#side div[contenteditable="true"]',
    ],
  };

  function queryAll(selectorList, root = document) {
    for (const sel of selectorList) {
      const els = root.querySelectorAll(sel);
      if (els.length) return [...els];
    }
    return [];
  }

  function queryOne(selectorList, root = document) {
    for (const sel of selectorList) {
      const el = root.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  /** يصعد من عنصر حتى أول سلف قابل للتمرير عمودياً (بدون أي حراسة) */
  function findScrollableAncestor(start) {
    let node = start;
    while (node && node !== document.body && node !== document.documentElement) {
      const st = getComputedStyle(node);
      if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight) return node;
      node = node.parentElement;
    }
    return null;
  }

  /** هل هذه الحاوية هي الشريط الجانبي أو داخله أو تحتويه؟ (حاويات مشتركة تُحرّك الاثنين معاً) */
  function isSidebarRelated(node) {
    const pane = document.querySelector(SEL.chatList); // #pane-side
    if (!pane || !node) return false;
    return node === pane || pane.contains(node) || node.contains(pane);
  }

  /** حاوية تمرير الشريط الجانبي (للحفظ والاسترجاع عند الاضطرار لتحريكها) */
  function findSidebarScroller() {
    const firstItem = queryAll(SEL.chatItems)[0];
    if (!firstItem) return null;
    const scroller = findScrollableAncestor(firstItem);
    return scroller && !scroller.contains(document.querySelector('#main')) ? scroller : null;
  }

  /**
   * حاوية تمرير المحادثة — بأمان:
   * 1) نصعد من أول رسالة ونرفض فوراً أي حاوية تمس الشريط الجانبي
   * 2) بديل: أكبر حاوية قابلة للتمرير داخل لوحة المحادثة نفسها وتحتوي رسائل
   * هذا يمنع تحريك تمرير الشريط الجانبي أثناء الاستخراج.
   */
  function findConversationScroller() {
    const start = queryOne(SEL.messages);
    let node = start;
    while (node && node !== document.body && node !== document.documentElement) {
      const st = getComputedStyle(node);
      if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight) {
        if (!isSidebarRelated(node)) return node;
        break; // حاوية مشتركة — كل السلفاء الأعلى أسوأ، انتقل للبديل
      }
      node = node.parentElement;
    }

    const mainEl = queryOne(SEL.main);
    if (!mainEl) return null;
    let best = null;
    for (const el of mainEl.querySelectorAll('div')) {
      const st = getComputedStyle(el);
      if (!/(auto|scroll)/.test(st.overflowY) || el.scrollHeight <= el.clientHeight) continue;
      if (isSidebarRelated(el)) continue;
      if (!el.querySelector('div[data-id]')) continue; // يجب أن تحتوي رسائل
      if (!best || el.scrollHeight > best.scrollHeight) best = el;
    }
    return best;
  }

  /** استرجاع موضع تمرير بعد تحريكه قسراً (مع إعادة المحاولة لقوائم virtualized) */
  async function restoreScroll(scroller, top) {
    if (!scroller) return false;
    for (let i = 0; i < 3; i++) {
      scroller.scrollTop = top;
      await sleep(150);
      if (Math.abs(scroller.scrollTop - top) < 3) return true;
    }
    return false;
  }

  /**
   * عنصر المحادثة المحددة حالياً في القائمة الجانبية (المفتوحة فعلاً).
   * واتساب يعلّمها بـ aria-selected أو aria-current حسب الإصدار.
   */
  function getSelectedChatItem() {
    return (
      queryAll(SEL.chatItems).find(
        (it) =>
          it.getAttribute('aria-selected') === 'true' ||
          it.getAttribute('aria-current') != null ||
          !!it.closest('[aria-selected="true"], [aria-current="true"], [aria-current="page"]')
      ) || null
    );
  }

  /**
   * عنوان المحادثة المفتوحة — متعدد الاستراتيجيات:
   * 1) المحادثة المحددة (aria-selected/current) في الشريط الجانبي — الأوثق
   * 2) عنصر [title] داخل الترويسة يحمل نصاً ظاهراً (مع تجاهل تلميحات أزرار UI مثل "Profile details")
   * 3) عنوان heading داخل الترويسة
   */
  function getChatTitle() {
    // 1) المحددة في القائمة الجانبية
    const sel = getSelectedChatItem();
    if (sel) {
      const n = chatItemName(sel);
      if (n) return n;
    }

    const header =
      document.querySelector('#main header') ||
      document.querySelector('div[data-testid="conversation-header"]') ||
      document.querySelector('#main');
    if (header) {
      const titled = [...header.querySelectorAll('[title]')]
        .map((el) => ({ el, t: (el.getAttribute('title') || '').trim() }))
        .filter((x) => x.t && !UI_TITLE_BLACKLIST.test(x.t));
      const withText = titled.find((x) => (x.el.innerText || '').trim().length > 0);
      if (withText) return withText.t;
      const heading = header.querySelector('h1, [role="heading"]');
      if (heading && (heading.innerText || '').trim()) return heading.innerText.trim();
      if (titled.length) return titled[0].t;
    }
    return null;
  }

  // التطبيع والمطابقة (محارف الاتجاه الخفية) تعيش في pure.js وتُختبر هناك
  const { titlesMatch, normTitle } = WAPure;

  /** تلميحات أزرار الواجهة داخل الترويسة — ليست أسماء محادثات */
  const UI_TITLE_BLACKLIST =
    /^(profile details|contact info|group info|chat info|search|menu|call|video call|voice call|mute|unmute|new chat|status|communities|settings|chats|select messages|more|delete|reply|forward|star|معلومات جهة الاتصال|معلومات المجموعة|بيانات المحادثة|بحث|القائمة|اتصال|مكالمة صوتية|مكالمة فيديو|كتم|إلغاء الكتم|محادثة جديدة|الحالة|المجتمعات|الإعدادات|المحادثات|تحديد الرسائل|المزيد|حذف|رد|إعادة توجيه)$/i;

  /** نقرة واقعية (تسلسل أحداث كامل) — بعض مكونات React تتجاهل click() المجرد */
  function realClick(el) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      try {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      } catch { /* non-fatal */ }
    }
  }

  /** تشخيص مختصر يُدمج في رسائل الأخطاء (JSON.stringify يفضح المحارف الخفية) */
  function diagInfo() {
    return `العنوان الحالي: ${JSON.stringify(getChatTitle())}، رسائل ظاهرة: ${queryAll(SEL.messages).length}`;
  }  // ============================================================
  // تحليل الرسائل
  // ============================================================

  const { MEDIA_LABEL, parsePrePlain, isDateDivider } = WAPure;

  function detectMedia(el) {
    if (el.querySelector('[data-testid="sticker"]')) return 'sticker';
    if (el.querySelector(
      'div[data-testid="image-thumb"], img.image-pointer, [data-testid="media-image"], img[src^="blob:"], img[src^="data:"]'
    )) return 'image';
    if (el.querySelector('video, [data-testid="media-video"]')) return 'video';
    if (el.querySelector(
      'audio, [data-testid*="audio"], [data-icon="audio-play"], [data-icon="ptt"], [data-testid="voice-note"]'
    )) return 'voice';
    if (el.querySelector('[data-icon="document"], [data-testid*="document"], [data-icon="doc"]')) return 'document';
    if (el.querySelector('[data-icon="map-marker"], [data-icon="pin"], [data-testid*="location"]')) return 'location';
    if (el.querySelector('[data-icon="new-contact"], [data-testid*="contact"]')) return 'contact';
    if (el.querySelector('[data-testid*="poll"], [data-icon="poll"]')) return 'poll';
    if (el.querySelector('[data-icon="recalled"]')) return 'deleted';
    return null;
  }

  /** يحلل صف رسالة واحد → كائن رسالة أو null (تجاهل) */
  function parseMessageEl(el, chatTitle) {
    const id = el.getAttribute('data-id') || '';
    const fromMe = id
      ? id.startsWith('true_')
      : !!(el.closest('.message-out') || el.querySelector('.message-out'));

    // النص الأساسي: نفضل copyable-text الذي يحمل data-pre-plain-text (جسم الرسالة وليس اقتباساً)
    let copyable = el.querySelector('.copyable-text[data-pre-plain-text]');
    if (!copyable) copyable = el.querySelector('.copyable-text');

    let text = '';
    let pre = '';
    if (copyable) {
      text = (copyable.innerText || '').trim();
      pre = copyable.getAttribute('data-pre-plain-text') || '';
    }
    const parsed = parsePrePlain(pre);
    const media = detectMedia(el);

    // صف بلا نص وبلا وسائط → رسالة نظامية (انضمام/مغادرة/تشفير) أو فاصل تاريخ
    if (!copyable && !media) {
      const t = (el.innerText || '').trim();
      if (!t) return null;
      if (isDateDivider(t)) return null;
      return { id, fromMe: null, sender: null, timestamp: null, type: 'system', text: t };
    }

    let type = media || 'text';
    if (media === 'deleted') {
      type = 'deleted';
      text = ''; // نص "هذه الرسالة محذوفة" يعرضه النوع نفسه
    }

    const finalText = media ? `[${MEDIA_LABEL[media]}]${text ? ' ' + text : ''}` : text;

    let sender = parsed?.sender || null;
    if (!sender) sender = fromMe ? 'أنا' : (chatTitle || null);

    return { id, fromMe, sender, timestamp: parsed?.iso || null, type, text: finalText };
  }

  // ============================================================
  // قائمة المحادثات (الشريط الجانبي) — قراءة عميقة مع التمرير
  // ============================================================

  function chatItemName(item) {
    const t = item.querySelector('div[title]') || item.querySelector('[title]');
    const name = t ? (t.getAttribute('title') || '').trim() : '';
    if (name) return name;
    const aria = item.getAttribute('aria-label') || '';
    if (aria) return aria.split(':')[0].trim();
    return null;
  }

  /**
   * قراءة قائمة المحادثات:
   *  - خفيف (افتراضي): المحادثات الظاهرة في DOM فقط — لا يمس التمرير إطلاقاً
   *  - عميق (deep): يمرّر الشريط الجانبي لقراءة كل المحادثات ثم يسترجع الموضع —
   *    عند الطلب فقط لأنه يحرك تمرير القائمة مؤقتاً بالضرورة (قائمة virtualized)
   */
  async function scanChatList({ cap = 400, deep = false } = {}) {
    const pane = document.querySelector(SEL.chatList);
    if (!pane) throw new Error('لم يتم العثور على قائمة المحادثات — تأكد أن واتساب ويب مفتوح ومسجّل الدخول');

    const names = [];
    const seen = new Set();

    const absorb = () => {
      for (const item of queryAll(SEL.chatItems)) {
        const n = chatItemName(item);
        if (n && !seen.has(n)) {
          seen.add(n);
          names.push(n);
        }
      }
    };

    absorb(); // الظاهر حالياً — كافٍ غالباً (آخر ~20 محادثة)

    if (!deep) return names;

    // فحص عميق: تمرير تدريجي ثم استرجاع الموضع الأصلي
    const scroller = findSidebarScroller();
    if (!scroller) return names;

    const savedTop = scroller.scrollTop;
    let idle = 0;
    let cycles = 0;
    while (idle < 3 && cycles < 120 && names.length < cap) {
      const before = scroller.scrollTop;
      scroller.scrollTop = Math.min(
        scroller.scrollTop + scroller.clientHeight * 0.9,
        scroller.scrollHeight
      );
      await sleep(300);
      absorb();
      cycles++;
      if (Math.abs(scroller.scrollTop - before) < 2) idle++;
      else idle = 0;
    }

    // استرجاع موضع المستخدم في الشريط الجانبي (مع إعادة المحاولة)
    await restoreScroll(scroller, savedTop);

    if (!names.length) {
      throw new Error('قائمة المحادثات فارغة أو تغيّرت بنية واتساب — جرّب زر "المحادثة المفتوحة حالياً"');
    }
    return names;
  }

  // ============================================================
  // فتح محادثة عبر خانة بحث واتساب (أصلب طريقة ضد تغيّر DOM)
  // ============================================================

  function setSearchText(box, text) {
    box.focus();
    if (box.tagName === 'INPUT') {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
    }
  }

  /** معرّف آخر رسالة ظاهرة — يتغير عند فتح محادثة مختلفة */
  function lastMsgId() {
    const els = queryAll(SEL.messages);
    return els.length ? els[els.length - 1].getAttribute('data-id') : null;
  }

  /**
   * ينتظر فتح المحادثة — أي إشارة واحدة تكفي:
   * 1) العنوان (بأي استراتيجية قراءة) يطابق الاسم المطلوب
   * 2) عنصر القائمة المحدد (aria-selected/current) يطابق الاسم
   * 3) آخر رسالة تغيّرت عن خط الأساس = فُتحت محادثة جديدة (نقرنا عنصراً مطابقاً أصلاً)
   */
  async function waitForChat(name, timeoutMs = 9000, baselineLastId = undefined) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(250);
      // 1)
      if (titlesMatch(getChatTitle(), name)) return true;
      // 2)
      const sel = getSelectedChatItem();
      if (sel && titlesMatch(chatItemName(sel), name)) return true;
      // 3)
      if (
        baselineLastId !== undefined &&
        lastMsgId() !== null &&
        lastMsgId() !== baselineLastId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * يفتح محادثة بأقل تأثير ممكن على تمرير الشريط الجانبي:
   * 0) إن كانت مفتوحة أصلاً — انتهى فوراً
   * 1) نقرة مباشرة إذا كانت المحادثة ظاهرة في القائمة (الشائع)
   * 2) خانة بحث واتساب (للمحادثات البعيدة/المخفية) ثم استرجاع تمرير الشريط
   */
  async function openChatByName(name) {
    // 0) مفتوحة أصلاً؟
    if (titlesMatch(getChatTitle(), name)) return { ok: true, chatName: getChatTitle() || name };

    // 1) نقرة مباشرة — لا بحث ولا إعادة بناء للقائمة
    const direct = queryAll(SEL.chatItems).find(
      (it) => titlesMatch(chatItemName(it), name)
    );
    if (direct) {
      try { direct.scrollIntoView({ block: 'center' }); } catch { /* non-fatal */ }
      const baselineLastId = lastMsgId();
      realClick(direct);

      let ok = await waitForChat(name, 4000, baselineLastId);
      if (!ok) {
        // نقرة ثانية على الخلية الداخلية (بعض الإصدارات تتجاهل النقر على الحاوية)
        const cell = direct.querySelector('[role="gridcell"]') || direct;
        realClick(cell);
        ok = await waitForChat(name, 5000, baselineLastId);
      }
      if (!ok) {
        // قبول متساهل أخير: رسائل ظاهرة أصلاً — غالباً المحادثة مفتوحة
        // (كانت مفتوحة قبل النقرة ولم يتغير شيء، وقراءة العنوان معطلة في هذا الإصدار)
        if (queryAll(SEL.messages).length > 0) {
          return { ok: true, chatName: getChatTitle() || name };
        }
        throw new Error(`فشل فتح المحادثة: ${name} (${diagInfo()})`);
      }
      await sleep(500); // مهلة إضافية لرسم الرسائل
      return { ok: true, chatName: getChatTitle() || name };
    }

    // 2) البحث — نحفظ تمرير الشريط الجانبي ونسترجعه بعد الانتهاء
    const box = queryOne(SEL.searchBox);
    if (!box) {
      throw new Error(
        `المحادثة غير ظاهرة في القائمة وخانة البحث غير موجودة — افتح المحادثة يدوياً واستخدم زر "المحادثة المفتوحة حالياً" (${diagInfo()})`
      );
    }

    const sidebarScroller = findSidebarScroller();
    const savedTop = sidebarScroller ? sidebarScroller.scrollTop : 0;

    setSearchText(box, name);
    await sleep(1000);

    const items = queryAll(SEL.chatItems);
    const target =
      items.find((it) => titlesMatch(chatItemName(it), name)) ||
      items.find((it) => normTitle(chatItemName(it)).includes(normTitle(name)));

    if (!target) {
      setSearchText(box, '');
      if (sidebarScroller) await restoreScroll(sidebarScroller, savedTop);
      throw new Error(`لم يتم العثور على المحادثة: ${name} (${diagInfo()})`);
    }

    const baselineLastId = lastMsgId();
    realClick(target);
    let loaded = await waitForChat(name, 9000, baselineLastId);
    if (!loaded && queryAll(SEL.messages).length > 0) {
      // قبول متساهل: رسائل ظاهرة والنقر تم على نتيجة مطابقة
      loaded = true;
    }
    await sleep(700); // مهلة إضافية لرسم الرسائل

    // تفريغ خانة البحث ثم استرجاع تمرير الشريط الجانبي (البحث يعيد بناء القائمة)
    try { setSearchText(box, ''); } catch { /* non-fatal */ }
    await sleep(300);
    if (sidebarScroller) await restoreScroll(sidebarScroller, savedTop);

    if (!loaded) throw new Error(`فشل فتح المحادثة: ${name} (${diagInfo()})`);
    return { ok: true, chatName: getChatTitle() || name };
  }

  // ============================================================
  // الاستخراج: تمرير تلقائي + تجميع تدريجي
  // ============================================================

  async function extractChat({ cap = 10000, onProgress, titleFallback = null } = {}) {
    const anyMsg = queryOne(SEL.messages);
    if (!anyMsg) {
      throw new Error('لا توجد رسائل ظاهرة في اللوحة الرئيسية — افتح المحادثة المطلوبة في واتساب ثم أعد المحاولة');
    }
    // العنوان بأفضل جهد: الترويسة ← المحادثة المحددة في القائمة ← الاسم المطلوب من الـ popup
    const chatTitle = getChatTitle() || titleFallback || 'محادثة';
    // كاشف محروس: يستحيل أن تكون الحاوية الشريط الجانبي أو حاوية مشتركة معه
    // قد لا توجد حاوية تمرير إذا كانت المحادثة قصيرة (كلها ظاهرة بلا تمرير)
    const scroller = findConversationScroller();

    const seen = new Set();
    const result = []; // الأقدم في المقدمة
    let truncated = false;

    // يمتص كل الرسائل الظاهرة حالياً؛ الرسائل أحدث-أولاً بالدفعات، لذا unshift
    const absorb = () => {
      const fresh = [];
      for (const el of queryAll(SEL.messages)) {
        const id = el.getAttribute('data-id');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const msg = parseMessageEl(el, chatTitle);
        if (msg) fresh.push(msg);
      }
      if (fresh.length) result.unshift(...fresh);
      return fresh.length;
    };

    absorb();
    onProgress?.({ phase: 'scrolling', count: result.length, cap });

    let idle = 0;
    while (scroller && !stopRequested) {
      if (result.length >= cap) { truncated = true; break; }

      scroller.scrollTop = 0;
      await sleep(550);
      const added = absorb();
      onProgress?.({ phase: 'scrolling', count: result.length, cap });

      if (added === 0 && scroller.scrollTop <= 5) idle++;
      else idle = 0;
      if (idle >= 3) break; // وصلنا بداية المحادثة
    }

    // إعادة التمرير لآخر المحادثة
    try { if (scroller) scroller.scrollTop = scroller.scrollHeight; } catch { /* non-fatal */ }

    // تعويض الطوابع الزمنية المفقودة (وسائط بلا تسمية): وراثة من الرسالة السابقة
    let lastTs = null;
    for (const m of result) {
      if (m.timestamp) lastTs = m.timestamp;
      else if (lastTs) { m.timestamp = lastTs; m.timestampApprox = true; }
    }

    return {
      chatName: chatTitle,
      messages: result,
      truncated,
      stopped: stopRequested,
    };
  }

  // ============================================================
  // التصدير: JSON + Markdown (البناء في pure.js)
  // ============================================================

  const { sanitizeName, buildJson, buildMd } = WAPure;

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    // المسار الأساسي: خدمة التنزيل في الخلفية (مجلد فرعي + uniquify)
    chrome.runtime.sendMessage({ type: 'download', url, filename }, (resp) => {
      // احتياط: تنزيل مباشر من الصفحة لو فشل
      if (chrome.runtime.lastError || resp?.ok === false) {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename.split('/').pop();
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    });
  }

  async function runExtract({ cap = 10000, mode = 'current', chatName = null } = {}) {
    stopRequested = false;
    state.running = true;
    state.error = null;
    state.lastResult = null;

    try {
      if (mode === 'selected' && chatName) {
        state.phase = 'opening';
        const opened = await openChatByName(chatName);
        if (!opened.ok) throw new Error(`فشل فتح المحادثة: ${chatName}`);
      }

      state.phase = 'scrolling';
      state.cap = cap;

      const data = await extractChat({
        cap,
        // لو فشلت كل طرق قراءة العنوان، نستخدم الاسم الذي اختاره المستخدم
        titleFallback: mode === 'selected' ? chatName : null,
        onProgress: (p) => {
          state.phase = p.phase;
          state.count = p.count;
          state.cap = p.cap;
          notifyProgress(p);
        },
      });

      state.phase = 'generating';
      const base = `${sanitizeName(data.chatName)}_${new Date().toISOString().slice(0, 10)}`;
      const jsonStr = buildJson(data);
      const mdStr = buildMd(data);

      downloadFile(jsonStr, `chat-extractor/${base}.json`, 'application/json');
      await sleep(400);
      downloadFile(mdStr, `chat-extractor/${base}.md`, 'text/markdown');

      state.lastResult = {
        chatName: data.chatName,
        messageCount: data.messages.length,
        truncated: data.truncated,
        stopped: data.stopped,
        files: [`${base}.json`, `${base}.md`],
      };
      state.phase = 'done';
      return { ok: true, ...state.lastResult };
    } catch (e) {
      state.phase = 'error';
      state.error = String(e?.message || e);
      return { ok: false, error: state.error };
    } finally {
      state.running = false;
    }
  }

  // ============================================================
  // موجّه الرسائل من الـ popup
  // ============================================================

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        switch (msg?.cmd) {
          case 'ping':
            sendResponse({
              ok: true,
              ready: !!(document.querySelector('#main') || document.querySelector('#pane-side')),
              currentChat: getChatTitle(),
            });
            break;

          case 'getChats':
            state.phase = 'scanning';
            try {
              const chats = await scanChatList({ cap: msg.cap || 400, deep: !!msg.deep });
              state.phase = 'idle';
              sendResponse({ ok: true, chats });
            } catch (e) {
              state.phase = 'idle';
              sendResponse({ ok: false, error: String(e?.message || e) });
            }
            break;

          case 'status':
            sendResponse({ ok: true, ...state, running: state.running });
            break;

          case 'stop':
            stopRequested = true;
            sendResponse({ ok: true });
            break;

          case 'extract':
            // لا نسمح بتشغيل استخراجين معاً
            if (state.running) {
              sendResponse({ ok: false, error: 'استخراج جارٍ بالفعل' });
              break;
            }
            // تشغيل بلا انتظار: الاستخراج قد يمتد دقائق، والنتائج تصل
            // عبر رسائل progress أو استعلام status — لا نُبقي قناة الرسالة مفتوحة
            runExtract(msg).catch((e) => {
              state.phase = 'error';
              state.error = String(e?.message || e);
            });
            sendResponse({ ok: true, started: true });
            break;

          default:
            sendResponse({ ok: false, error: `أمر غير معروف: ${msg?.cmd}` });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true; // استجابة غير متزامنة
  });
})();
