// Session storage is private to extension contexts by default. Expose it to
// the YouTube bridge content script so open YouTube tabs receive session
// speed and quality changes without requiring a permanent preference.
const sessionAccessReady = chrome.storage.session.setAccessLevel({
  accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== 'VSC_SESSION_READY') return false;

  sessionAccessReady.then(
    () => sendResponse({ ok: true }),
    () => sendResponse({ ok: false })
  );
  return true;
});
