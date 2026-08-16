/**
 * WA Chat Extractor — دوال نقية (بلا أي DOM)
 *
 * تُحمَّل قبل content.js وتُستخدم منه، وقابلة للاختبار مباشرة بـ Node:
 *   node tests/pure.test.js
 */
(function (global) {
  'use strict';

  const AR_DIGITS = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  };
  const normalizeDigits = (s) => (s || '').replace(/[٠-٩۰-۹]/g, (d) => AR_DIGITS[d] ?? d);

  /** هل لغة المتصفح تعرض الشهر قبل اليوم (مثل en-US: 8/16/2026)؟ */
  function detectMonthFirstLocale() {
    try {
      const parts = new Intl.DateTimeFormat(
        (typeof navigator !== 'undefined' && navigator.language) || 'en',
        { year: 'numeric', month: 'numeric', day: 'numeric' }
      ).formatToParts(new Date(2026, 0, 2));
      return parts.findIndex((p) => p.type === 'month') === 0;
    } catch {
      return false;
    }
  }

  /**
   * يفكك data-pre-plain-text مثل:
   *   "[14:30, 16/08/2026] أحمد: "     رسالة واردة
   *   "[١٤:٣٠، ١٦/٠٨/٢٠٢٦] "           رسالة صادرة — بلا اسم
   *   "[9:05 PM, 8/16/2026] John: "    لغة en-US
   * يعيد { sender, iso } أو null.
   *
   * @param {string} pre النص الخام من السمة
   * @param {{monthFirst?: boolean}} [opts] لفرض ترتيب الشهر/اليوم في الاختبارات
   */
  function parsePrePlain(pre, opts = {}) {
    if (!pre) return null;
    const norm = normalizeDigits(pre).replace(/،/g, ',');
    const m = norm.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (!m) return null;

    let sender = null;
    const namePart = (m[2] || '').trim();
    if (namePart.endsWith(':')) sender = namePart.slice(0, -1).trim() || null;

    const parts = m[1].split(',').map((p) => p.trim()).filter(Boolean);
    let time = null;
    let date = null;
    for (const p of parts) {
      if (/^\d{1,2}:\d{2}(:\d{2})?\s*([APap][Mm])?$/.test(p)) time = p;
      else if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(p)) date = p;
    }

    let iso = null;
    if (time && date) {
      const monthFirst = opts.monthFirst != null ? opts.monthFirst : detectMonthFirstLocale();
      let [a, b, y] = date.split(/[/.-]/).map(Number);
      let day = a;
      let month = b;
      if (monthFirst && b <= 12) { month = a; day = b; }
      if (month > 12) { [day, month] = [month, day]; } // حماية من الالتباس

      const tm = time.match(/(\d{1,2}):(\d{2})/);
      let hh = Number(tm[1]);
      if (/pm/i.test(time) && hh < 12) hh += 12;
      if (/am/i.test(time) && hh === 12) hh = 0;
      const year = y < 100 ? 2000 + y : y;
      const pad = (n) => String(n).padStart(2, '0');
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        iso = `${year}-${pad(month)}-${pad(day)}T${pad(hh)}:${pad(Number(tm[2]))}:00`;
      }
    }
    return { sender, iso };
  }

  const DIVIDER_RE = /^(today|yesterday|this week|last week|اليوم|أمس|امس|هذا الأسبوع|الأسبوع الماضي)$/i;
  const WEEKDAY_RE = /^(mon|tue|wed|thu|fri|sat|sun|الاثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|السبت|الأحد)/i;

  /** هل النص فاصل تاريخ (يوم/تاريخ) وليس رسالة نظامية؟ */
  function isDateDivider(text) {
    const t = (text || '').trim();
    const n = normalizeDigits(t);
    if (DIVIDER_RE.test(t)) return true;
    if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(n)) return true;   // 16/08/2026
    if (/^\d{1,2}\s+\S+\s+\d{4}$/.test(n)) return true;              // 16 أغسطس 2026
    if (WEEKDAY_RE.test(t)) return true;                             // Monday / الاثنين
    return false;
  }

  const MEDIA_LABEL = {
    image: 'صورة',
    video: 'فيديو',
    voice: 'رسالة صوتية',
    audio: 'ملف صوتي',
    sticker: 'ملصق',
    document: 'ملف',
    location: 'موقع',
    contact: 'جهة اتصال',
    poll: 'استطلاع',
    deleted: 'رسالة محذوفة',
  };

  /**
   * تطبيع عناوين المحادثات للمقارنة: يحذف محارف الاتجاه الخفية (bidi marks)
   * التي تختلف بين الشريط الجانبي والترويسة مع أرقام الهواتف في صفحة RTL
   */
  function normTitle(s) {
    return String(s || '')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function titlesMatch(a, b) {
    const na = normTitle(a);
    return na !== '' && na === normTitle(b);
  }

  function sanitizeName(n) {
    return (n || 'محادثة')
      .replace(/[\\/:*?"<>|#^[\]]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .slice(0, 80);
  }

  function mdTimestamp(iso) {
    if (!iso) return '';
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!m) return String(iso);
    return `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`;
  }

  /** يبني نص JSON الكامل */
  function buildJson(data, nowIso) {
    const payload = {
      chatName: data.chatName,
      extractedAt: nowIso || new Date().toISOString(),
      messageCount: data.messages.length,
      truncated: !!data.truncated,
      stoppedEarly: !!data.stopped,
      messages: data.messages.map((m, i) => ({
        index: i + 1,
        id: m.id,
        fromMe: m.fromMe,
        sender: m.sender,
        timestamp: m.timestamp,
        timestampApprox: m.timestampApprox || undefined,
        type: m.type,
        text: m.text,
      })),
    };
    return JSON.stringify(payload, null, 2);
  }

  /** يبني نص Markdown الكامل */
  function buildMd(data) {
    const lines = [];
    lines.push(`# 💬 محادثة: ${data.chatName}`);
    lines.push('');
    lines.push(`- **عدد الرسائل:** ${data.messages.length}`);
    lines.push(`- **تاريخ الاستخراج:** ${mdTimestamp(new Date().toISOString())}`);
    if (data.truncated) lines.push('- ⚠️ **مقتطعة:** بلغت الحد الأقصى للرسائل — ارفع السقف وأعد المحاولة');
    if (data.stopped) lines.push('- ⏹️ **أُوقفت يدوياً قبل بداية المحادثة**');
    lines.push('');
    lines.push('---');
    lines.push('');

    for (const m of data.messages) {
      if (m.type === 'system') {
        lines.push(`> 🔔 ${m.text}`);
        lines.push('');
        continue;
      }
      const who = m.fromMe ? 'أنا' : (m.sender || '؟');
      const when = m.timestamp
        ? ` ${m.timestampApprox ? '~' : ''}\`${mdTimestamp(m.timestamp)}\``
        : '';
      lines.push(`**${who}** —${when}`);
      lines.push('');
      lines.push(m.text || '');
      lines.push('');
      lines.push('---');
      lines.push('');
    }
    return lines.join('\n');
  }

  const WAPure = {
    normalizeDigits,
    detectMonthFirstLocale,
    parsePrePlain,
    isDateDivider,
    MEDIA_LABEL,
    normTitle,
    titlesMatch,
    sanitizeName,
    mdTimestamp,
    buildJson,
    buildMd,
  };

  global.WAPure = WAPure;
  if (typeof module !== 'undefined' && module.exports) module.exports = WAPure;
})(typeof window !== 'undefined' ? window : globalThis);
