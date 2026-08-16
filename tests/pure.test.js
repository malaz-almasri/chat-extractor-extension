/**
 * اختبارات الدوال النقية — تعمل بـ Node مباشرة:
 *   node tests/pure.test.js
 */
'use strict';

const assert = require('node:assert/strict');
const P = require('../content/pure.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ❌ ${name}\n     ${e.message}`);
  }
}

console.log('\n— parsePrePlain —');

test('إنجليزي وارد: وقت ثم يوم/شهر/سنة + اسم', () => {
  const r = P.parsePrePlain('[14:30, 16/08/2026] Ahmed: ', { monthFirst: false });
  assert.equal(r.sender, 'Ahmed');
  assert.equal(r.iso, '2026-08-16T14:30:00');
});

test('عربي وارد: أرقام عربية وفاصلة عربية', () => {
  const r = P.parsePrePlain('[١٤:٣٠، ١٦/٠٨/٢٠٢٦] أحمد: ', { monthFirst: false });
  assert.equal(r.sender, 'أحمد');
  assert.equal(r.iso, '2026-08-16T14:30:00');
});

test('صادر: بلا اسم (ينتهي بـ "] ")', () => {
  const r = P.parsePrePlain('[09:05, 03/02/2026] ', { monthFirst: false });
  assert.equal(r.sender, null);
  assert.equal(r.iso, '2026-02-03T09:05:00');
});

test('en-US: الشهر قبل اليوم + PM', () => {
  const r = P.parsePrePlain('[9:05 PM, 8/16/2026] John: ', { monthFirst: true });
  assert.equal(r.sender, 'John');
  assert.equal(r.iso, '2026-08-16T21:05:00');
});

test('AM مع 12 صباحاً → 00 (monthFirst: 5/3 = مايو 3)', () => {
  const r = P.parsePrePlain('[12:10 AM, 5/3/2026] X: ', { monthFirst: true });
  assert.equal(r.iso, '2026-05-03T00:10:00');
});

test('اسم يحتوي نقطتين', () => {
  const r = P.parsePrePlain('[10:00, 01/02/2026] Team: Lead: ', { monthFirst: false });
  assert.equal(r.sender, 'Team: Lead');
  assert.equal(r.iso, '2026-02-01T10:00:00');
});

test('التباس يوم/شهر يُحل بالسنة المختصرة الكبيرة؟ (13/02 → يوم 13)', () => {
  const r = P.parsePrePlain('[08:00, 13/02/2026] A: ', { monthFirst: true });
  // 13 لا يصلح شهراً → قلب تلقائي: يوم=13 شهر=2
  assert.equal(r.iso, '2026-02-13T08:00:00');
});

test('فردي/فردي بلا خيار → يعتمد اللغة (غير محدد لكن لا يفشل)', () => {
  const r = P.parsePrePlain('[10:00, 03/04/2026] A: ');
  assert.ok(r.iso === '2026-04-03T10:00:00' || r.iso === '2026-03-04T10:00:00');
});

test('مدخل فارغ → null', () => {
  assert.equal(P.parsePrePlain(''), null);
  assert.equal(P.parsePrePlain(null), null);
  assert.equal(P.parsePrePlain('نص عشوائي بلا أقواس'), null);
});

test('أرقام فارسية ۰-۹', () => {
  const r = P.parsePrePlain('[۲۰:۴۵، ۰۱/۰۲/۲۰۲۶] سعيد: ', { monthFirst: false });
  assert.equal(r.iso, '2026-02-01T20:45:00');
});

console.log('\n— isDateDivider —');

test('كلمات الفواصل (عربي/إنجليزي)', () => {
  assert.equal(P.isDateDivider('اليوم'), true);
  assert.equal(P.isDateDivider('أمس'), true);
  assert.equal(P.isDateDivider('TODAY'), true);
  assert.equal(P.isDateDivider('Yesterday'), true);
});

test('تواريخ رقمية', () => {
  assert.equal(P.isDateDivider('16/08/2026'), true);
  assert.equal(P.isDateDivider('١٦/٠٨/٢٠٢٦'), true);
});

test('تاريخ باسم الشهر (16 أغسطس 2026)', () => {
  assert.equal(P.isDateDivider('16 أغسطس 2026'), true);
  assert.equal(P.isDateDivider('١٦ أغسطس ٢٠٢٦'), true);
});

test('أيام الأسبوع', () => {
  assert.equal(P.isDateDivider('Monday'), true);
  assert.equal(P.isDateDivider('الاثنين'), true);
});

test('ليست فواصل: رسائل نظامية حقيقية', () => {
  assert.equal(P.isDateDivider('أحمد انضم باستخدام رابط دعوة'), false);
  assert.equal(P.isDateDivider('الرسائل والمكالمات مشفرة طرف لطرف'), false);
  assert.equal(P.isDateDivider('You created group "Work"'), false);
});

console.log('\n— sanitizeName —');

test('إزالة رموز الملفات غير الصالحة (مع دمج المتتالي)', () => {
  assert.equal(P.sanitizeName('أحمد علي'), 'أحمد_علي');
  assert.equal(P.sanitizeName('a/b:c*d?"<>|'), 'a_b_c_d_');
  assert.equal(P.sanitizeName(null), 'محادثة');
});

test('قص الأسماء الطويلة إلى 80', () => {
  assert.equal(P.sanitizeName('x'.repeat(200)).length, 80);
});

console.log('\n— mdTimestamp —');

test('ISO → مقروء dd/mm/yyyy hh:mm', () => {
  assert.equal(P.mdTimestamp('2026-08-16T14:30:00'), '16/08/2026 14:30');
  assert.equal(P.mdTimestamp(''), '');
  assert.equal(P.mdTimestamp('garbage'), 'garbage');
});

console.log('\n— buildJson / buildMd —');

const sample = {
  chatName: 'مجموعة التجربة',
  truncated: false,
  stopped: false,
  messages: [
    { id: 'false_966@s.us_1', fromMe: false, sender: 'أحمد', timestamp: '2026-08-15T10:00:00', type: 'text', text: 'مرحبا بالجميع' },
    { id: 'true_966@s.us_2', fromMe: true, sender: 'أنا', timestamp: '2026-08-15T10:05:00', type: 'image', text: '[صورة] شاهد هذا' },
    { id: 'false_966@s.us_3', fromMe: false, sender: null, timestamp: null, type: 'system', text: 'سارة انضمت إلى المجموعة' },
    { id: 'true_966@s.us_4', fromMe: true, sender: 'أنا', timestamp: '2026-08-15T10:07:00', timestampApprox: true, type: 'voice', text: '[رسالة صوتية]' },
  ],
};

test('buildJson: بنية سليمة وعدد وتسلسل', () => {
  const obj = JSON.parse(P.buildJson(sample, '2026-08-16T00:00:00Z'));
  assert.equal(obj.chatName, 'مجموعة التجربة');
  assert.equal(obj.messageCount, 4);
  assert.equal(obj.extractedAt, '2026-08-16T00:00:00Z');
  assert.equal(obj.messages.length, 4);
  assert.equal(obj.messages[0].index, 1);
  assert.equal(obj.messages[1].type, 'image');
  assert.equal(obj.messages[3].timestampApprox, true);
  assert.equal(obj.messages[3].index, 4);
});

test('buildMd: ترويسة + مرسل + بديل وسائط + نظامي', () => {
  const md = P.buildMd(sample);
  assert.ok(md.includes('# 💬 محادثة: مجموعة التجربة'));
  assert.ok(md.includes('**أحمد** — `15/08/2026 10:00`'));
  assert.ok(md.includes('[صورة] شاهد هذا'));
  assert.ok(md.includes('> 🔔 سارة انضمت إلى المجموعة'));
  assert.ok(md.includes('~`15/08/2026 10:07`')); // طابع تقريبي
});

test('buildMd: أعلام الاقتطاع والإيقاف', () => {
  const md = P.buildMd({ ...sample, truncated: true, stopped: true });
  assert.ok(md.includes('مقتطعة'));
  assert.ok(md.includes('أُوقفت'));
});

console.log('\n— normTitle / titlesMatch —');

test('محارف الاتجاه الخفية لا تكسر المطابقة (رقم هاتف في RTL)', () => {
  const sidebarName = '+966\u200f 54 151 7559'; // مع RLM
  const headerName = '\u202a+966 54 151 7559\u202c'; // مع LRE/PDF
  assert.equal(P.titlesMatch(sidebarName, headerName), true);
});

test('مسافات متعددة وحروف كبيرة', () => {
  assert.equal(P.titlesMatch('Ahmed   Ali', 'ahmed ali'), true);
});

test('فراغ مقابل أي شيء → لا تطابق', () => {
  assert.equal(P.titlesMatch('', ''), false);
  assert.equal(P.titlesMatch(null, 'x'), false);
});

test('أسماء مختلفة فعلاً → لا تطابق', () => {
  assert.equal(P.titlesMatch('+966 54 151 7559', '+966 54 151 7560'), false);
});

console.log(`\nالنتيجة: ${passed} نجح، ${failed} فشل\n`);
process.exit(failed ? 1 : 0);
