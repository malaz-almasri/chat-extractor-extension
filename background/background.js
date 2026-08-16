/**
 * WA Chat Extractor — service worker
 *
 * مسؤولية واحدة: استقبال blob URLs من content script وتنزيلها
 * في مجلد فرعي chat-extractor/ داخل مجلد التنزيلات.
 * (في MV3 لا يتوفر URL.createObjectURL داخل service worker،
 *  لذلك ينشئ الـ content script الـ blob ويُرسل رابطه هنا.)
 */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'download' && msg.url && msg.filename) {
    chrome.downloads.download(
      {
        url: msg.url,
        filename: msg.filename, // مثال: chat-extractor/أحمد_2026-08-16.json
        saveAs: false,
        conflictAction: 'uniquify',
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      }
    );
    return true; // استجابة غير متزامنة
  }
  // رسائل progress تمر من هنا أيضاً — نتجاهلها
});
