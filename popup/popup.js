/**
 * WA Chat Extractor — popup
 *
 * المسؤوليات:
 *  - التحقق من التبويب النشط (web.whatsapp.com) وحقن content script عند الحاجة
 *  - عرض قائمة المحادثات + بحث محلي
 *  - تشغيل الاستخراج (محادثة مختارة أو المفتوحة حالياً) ومتابعة التقدم
 *    عبر رسائل progress + استعلام دوري عن الحالة (يغطي إغلاق الـ popup وإعادة فتحه)
 */

const $ = (id) => document.getElementById(id);

const PHASE_TEXT = {
  scanning: 'جارٍ قراءة قائمة المحادثات…',
  opening: 'جارٍ فتح المحادثة…',
  scrolling: 'جارٍ التمرير واستخراج التاريخ…',
  generating: 'جارٍ توليد الملفات…',
  done: 'تم الاستخراج ✅',
  error: 'حدث خطأ',
  idle: 'جاهز',
};

const ui = {
  statusLine: $('statusLine'),
  statusDot: $('statusDot'),
  errorCard: $('errorCard'),
  errorText: $('errorText'),
  retryBtn: $('retryBtn'),
  mainUi: $('mainUi'),
  chatSearch: $('chatSearch'),
  chatList: $('chatList'),
  chatListHint: $('chatListHint'),
  refreshBtn: $('refreshBtn'),
  currentChatBtn: $('currentChatBtn'),
  currentChatName: $('currentChatName'),
  capInput: $('capInput'),
  extractBtn: $('extractBtn'),
  stopBtn: $('stopBtn'),
  progressWrap: $('progressWrap'),
  progressFill: $('progressFill'),
  progressText: $('progressText'),
  resultCard: $('resultCard'),
  resultText: $('resultText'),
};

const store = {
  tabId: null,
  chats: [],
  selected: null, // اسم المحادثة المختارة، أو null = المحادثة المفتوحة حالياً
  running: false,
  pollTimer: null,
  deepScanned: false, // هل تم الفحص العميق (كل المحادثات)؟
};

// ============================================================
// اتصال
// ============================================================

async function sendTab(payload, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error('انتهت مهلة الاتصال بالصفحة')); }
    }, timeoutMs);
    chrome.tabs.sendMessage(store.tabId, payload, (resp) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(resp);
    });
  });
}

async function ping() {
  const resp = await sendTab({ cmd: 'ping' }, { timeoutMs: 3000 });
  if (!resp?.ok) throw new Error('الصفحة لا تستجيب');
  return resp;
}

/** ping، وعند الفشل: حقن content script يدوياً ثم ping مرة أخرى */
async function ensureContent() {
  try {
    return await ping();
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId: store.tabId },
      files: ['content/content.js'],
    });
    return ping();
  }
}

// ============================================================
// التهيئة
// ============================================================

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !tab.url.includes('web.whatsapp.com')) {
    showError('هذه الإضافة تعمل على واتساب ويب فقط.<br>افتح <b>web.whatsapp.com</b> ثم اضغط أيقونة الإضافة.');
    return;
  }
  store.tabId = tab.id;

  try {
    const resp = await ensureContent();
    if (!resp.ready) {
      showError('واتساب ويب مفتوح لكن لا توجد محادثات بعد — سجّل الدخول وافتح قائمة المحادثات أولاً.');
      return;
    }
    hideError();
    ui.mainUi.classList.remove('hidden');
    ui.currentChatName.textContent = resp.currentChat ? `(${resp.currentChat})` : '';
    await loadChats();
    checkRunningOnAttach(); // لو كان استخراج جارياً قبل فتح الـ popup
  } catch (e) {
    showError(
      'تعذر التفاعل مع الصفحة. حدّث صفحة واتساب بالضغط على <b>F5</b> ثم أعد فتح هذه النافذة.' +
        `<br><span class="small muted">${String(e?.message || e)}</span>`
    );
  }
}

function showError(html) {
  ui.errorText.innerHTML = html;
  ui.errorCard.classList.remove('hidden');
  ui.mainUi.classList.add('hidden');
  setStatus('غير متصل', 'off');
}
function hideError() {
  ui.errorCard.classList.add('hidden');
  ui.mainUi.classList.remove('hidden');
}
function setStatus(text, dotState) {
  ui.statusLine.textContent = text;
  ui.statusDot.className = `dot dot-${dotState}`;
}

// ============================================================
// قائمة المحادثات
// ============================================================

async function loadChats({ deep = false } = {}) {
  ui.chatListHint.textContent = deep
    ? 'جارٍ قراءة كل المحادثات… سيُستعاد تمرير الشريط الجانبي بعدها'
    : 'جارٍ قراءة المحادثات الحالية…';
  ui.refreshBtn.disabled = true;
  setStatus(deep ? 'فحص عميق لكل المحادثات…' : PHASE_TEXT.scanning, 'busy');
  try {
    const resp = await sendTab({ cmd: 'getChats', deep }, { timeoutMs: deep ? 90000 : 20000 });
    if (!resp?.ok) throw new Error(resp?.error || 'فشل قراءة القائمة');
    store.chats = resp.chats;
    if (deep) store.deepScanned = true;
    renderChatList(ui.chatSearch.value.trim());
    setStatus(`تم العثور على ${store.chats.length} محادثة${deep ? ' (كلها)' : ''}`, 'on');
  } catch (e) {
    ui.chatListHint.textContent = `تعذّرت قراءة القائمة: ${String(e?.message || e)}`;
    setStatus('جاهز (استخدم زر المحادثة الحالية)', 'off');
  } finally {
    ui.refreshBtn.disabled = false;
  }
}

function renderChatList(filter) {
  const items = filter
    ? store.chats.filter((c) => c.includes(filter))
    : store.chats;

  ui.chatList.innerHTML = '';
  if (!store.chats.length) {
    ui.chatList.insertAdjacentHTML(
      'beforeend',
      `<li class="hint">لا محادثات ظاهرة — اضغط 🔄 تحديث لقراءة الكل</li>`
    );
    return;
  }
  if (!items.length) {
    ui.chatList.insertAdjacentHTML(
      'beforeend',
      `<li class="hint">لا نتائج مطابقة لـ «${escapeHtml(filter)}»</li>`
    );
    return;
  }
  for (const name of items) {
    const li = document.createElement('li');
    li.className = 'chat-item' + (store.selected === name ? ' selected' : '');
    li.setAttribute('role', 'option');
    li.innerHTML = `<span class="tick">✓</span><span class="name"></span>`;
    li.querySelector('.name').textContent = name;
    li.addEventListener('click', () => {
      store.selected = store.selected === name ? null : name;
      renderChatList(filter);
    });
    ui.chatList.appendChild(li);
  }
}

ui.chatSearch.addEventListener('input', async () => {
  const q = ui.chatSearch.value.trim();
  // لا نتيجة محلية؟ فحص عميق تلقائي مرة واحدة (يقرأ كل المحادثات)
  if (q.length >= 2 && !store.deepScanned && !store.running) {
    const hasLocal = store.chats.some((c) => c.includes(q));
    if (!hasLocal) {
      await loadChats({ deep: true });
      return; // loadChats يعيد الرسم بعد القراءة
    }
  }
  renderChatList(q);
});
ui.refreshBtn.addEventListener('click', () => loadChats({ deep: true }));

// ============================================================
// التشغيل والتقدم
// ============================================================

function phaseText(phase) {
  return PHASE_TEXT[phase] || phase;
}

function updateProgress({ phase, count, cap }) {
  ui.progressWrap.classList.remove('hidden');
  if (cap > 0) {
    ui.progressFill.style.width = `${Math.min(100, (count / cap) * 100)}%`;
  } else {
    ui.progressFill.style.width = '100%';
  }
  const extra = count != null ? ` — ${count} رسالة` : '';
  ui.progressText.textContent = phaseText(phase) + extra;
}

function setRunningUI(running) {
  store.running = running;
  ui.extractBtn.classList.toggle('hidden', running);
  ui.stopBtn.classList.toggle('hidden', !running);
  ui.extractBtn.disabled = running;
  ui.chatSearch.disabled = running;
  ui.refreshBtn.disabled = running;
  ui.currentChatBtn.disabled = running;
  ui.capInput.disabled = running;
  setStatus(running ? 'استخراج جارٍ…' : 'جاهز', running ? 'busy' : 'on');
}

async function startExtraction() {
  if (store.running) return;
  const cap = Math.max(100, Math.min(100000, Number(ui.capInput.value) || 10000));
  const mode = store.selected ? 'selected' : 'current';

  ui.resultCard.classList.add('hidden');
  ui.resultCard.classList.remove('card-err');
  setRunningUI(true);
  updateProgress({ phase: mode === 'selected' ? 'opening' : 'scrolling', count: 0, cap });

  try {
    const resp = await sendTab({ cmd: 'extract', mode, chatName: store.selected, cap });
    if (!resp?.ok) throw new Error(resp?.error || 'فشل بدء الاستخراج');
    startPolling();
  } catch (e) {
    setRunningUI(false);
    ui.progressWrap.classList.add('hidden');
    showError(`فشل بدء الاستخراج: ${String(e?.message || e)}`);
  }
}

/** استعلام دوري عن الحالة — يبقى صحيحاً حتى لو أُغلق الـ popup وأُعيد فتحه */
function startPolling() {
  stopPolling();
  store.pollTimer = setInterval(async () => {
    try {
      const resp = await sendTab({ cmd: 'status' }, { timeoutMs: 4000 });
      if (!resp?.ok) return;
      const { running, phase, count, cap, error, lastResult } = resp;
      if (running) {
        updateProgress({ phase, count, cap });
        return;
      }
      // انتهى (أو أخطأ) أثناء استعلامنا
      stopPolling();
      setRunningUI(false);
      if (error) {
        // خطأ استخراج — نُبقي الواجهة ظاهرة (وليس "غير متصل": الاتصال سليم)
        ui.progressWrap.classList.add('hidden');
        ui.resultCard.classList.remove('hidden', 'card-ok');
        ui.resultCard.classList.add('card-err');
        ui.resultText.innerHTML = `❌ خطأ أثناء الاستخراج: ${escapeHtml(error)}`;
        setStatus('فشل الاستخراج — أعد المحاولة', 'off');
      } else if (lastResult) {
        const r = lastResult;
        let msg = `✅ تم استخراج «${escapeHtml(r.chatName)}» — ${r.messageCount} رسالة.`;
        if (r.truncated) msg += '<br>⚠️ المحادثة أطول من السقف — ارفع الحد الأقصى وأعد المحاولة.';
        if (r.stopped) msg += '<br>⏹️ أُوقفت يدوياً قبل بداية المحادثة.';
        msg += `<br><span class="small">📄 ${escapeHtml(r.files.join(' + '))}</span>`;
        ui.resultText.innerHTML = msg;
        ui.resultCard.classList.remove('hidden', 'card-err');
        ui.resultCard.classList.add('card-ok');
        ui.progressWrap.classList.add('hidden');
        setStatus('تم الاستخراج ✅', 'on');
      }
    } catch {
      /* انقطاع مؤقت — الدورة القادمة تعيد المحاولة */
    }
  }, 1200);
}

function stopPolling() {
  if (store.pollTimer) {
    clearInterval(store.pollTimer);
    store.pollTimer = null;
  }
}

/** رسائل تقدم فورية من content script */
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'progress') {
    if (store.running) updateProgress(msg);
  }
});

/** عند فتح الـ popup واستخراج جارٍ من قبل */
async function checkRunningOnAttach() {
  try {
    const resp = await sendTab({ cmd: 'status' }, { timeoutMs: 3000 });
    if (resp?.ok && resp.running) {
      setRunningUI(true);
      updateProgress({ phase: resp.phase, count: resp.count, cap: resp.cap });
      startPolling();
    } else if (resp?.ok && resp.lastResult && resp.phase === 'done') {
      // عرض نتيجة سابقة
      const r = resp.lastResult;
      ui.resultText.innerHTML =
        `✅ آخر استخراج: «${escapeHtml(r.chatName)}» — ${r.messageCount} رسالة.`;
      ui.resultCard.classList.remove('hidden');
    }
  } catch { /* تجاهل */ }
}

// ============================================================
// الأحداث
// ============================================================

ui.extractBtn.addEventListener('click', startExtraction);
ui.currentChatBtn.addEventListener('click', () => {
  store.selected = null;
  renderChatList(ui.chatSearch.value.trim());
  startExtraction();
});
ui.stopBtn.addEventListener('click', async () => {
  ui.stopBtn.disabled = true;
  ui.stopBtn.textContent = 'جارٍ الإيقاف…';
  try { await sendTab({ cmd: 'stop' }, { timeoutMs: 3000 }); } catch { /* تجاهل */ }
});
ui.retryBtn.addEventListener('click', () => {
  hideError();
  init();
});

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

document.addEventListener('DOMContentLoaded', init);
