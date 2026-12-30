/**
 * youtube_bridge.js: ISOLATED world, https://www.youtube.com/* (top frame).
 *
 * Registered statically in manifest.json, so YouTube auto-mode works without
 * the popup ever being opened. This is the only content script that runs
 * automatically, and only on www.youtube.com.
 *
 * It exists because the MAIN-world script (youtube_inject.js) can call
 * YouTube's player API but cannot use chrome.* APIs. The bridge:
 *   - reads synced toggles and session-only speed/quality from extension storage and hands them to
 *     youtube_inject.js through window.postMessage (INIT), and again
 *     whenever they change (SETTINGS_UPDATED), so open YouTube tabs react
 *     immediately when a toggle is flipped in the popup;
 *   - forwards popup messages (SET_SPEED / SET_QUALITY / GET_STATE) to
 *     youtube_inject.js and relays the reply back to the popup.
 *
 * Non-YouTube sites, including music.youtube.com, are handled by
 * content.js, which the popup injects on demand.
 *
 * Messages accepted from the popup (chrome.tabs.sendMessage):
 *   { type: 'SET_SPEED',   value: <number> }
 *   { type: 'SET_QUALITY', value: 'hd1080' | 'hd720' | ... }
 *   { type: 'GET_STATE' }
 *
 * Storage keys: autoYouTubeEnabled and smartMusicEnabled are synced;
 * defaultSpeed and defaultQuality live only for the current Chrome session.
 */
(() => {
  'use strict';

  const IS_TOP_FRAME = window === window.top;
  const IS_EMBED = window.location.pathname.startsWith('/embed/');
  if (!IS_TOP_FRAME && !IS_EMBED) return; // top frame or /embed/ iframes only
  if (window.__vscBridgeLoaded) return;
  window.__vscBridgeLoaded = true;

  // --------------------------------------------------------------------
  // Constants
  // --------------------------------------------------------------------

  const DEFAULT_SETTINGS = Object.freeze({
    autoYouTubeEnabled: true,
    smartMusicEnabled: true,
    defaultSpeed: 1.5,
    defaultQuality: 'hd1080',
  });

  // Envelope tags for the window.postMessage bridge (content <-> MAIN world).
  const MSG_FROM_CONTENT = 'VSC_CONTENT';
  const MSG_FROM_PAGE = 'VSC_PAGE';
  const PAGE_REPLY_TIMEOUT_MS = 1500;

  const pending = new Map(); // requestId -> resolver
  let settingsPushRevision = 0;

  // --------------------------------------------------------------------
  // Bridge to youtube_inject.js
  // --------------------------------------------------------------------

  function postToPage(type, payload, requestId) {
    // Exact origin instead of '*' so the message cannot leak to other frames.
    window.postMessage(
      { source: MSG_FROM_CONTENT, type, requestId, payload },
      window.location.origin
    );
  }

  /** Sends a request to the MAIN-world script and resolves with its reply. */
  function askPage(type, payload) {
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, error: 'PAGE_SCRIPT_TIMEOUT' });
      }, PAGE_REPLY_TIMEOUT_MS);

      pending.set(requestId, (response) => {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(response);
      });
      postToPage(type, payload, requestId);
    });
  }

  async function loadSettings() {
    // Wake the service worker and wait until session storage is available to
    // content scripts before reading the session preferences.
    try {
      await chrome.runtime.sendMessage({ type: 'VSC_SESSION_READY' });
    } catch (_) {
      // Defaults below still make the player usable if the worker is starting.
    }
    const [synced, session] = await Promise.all([
      chrome.storage.sync
        .get({ autoYouTubeEnabled: true, smartMusicEnabled: true })
        .catch(() => ({})),
      chrome.storage.session
        .get({ defaultSpeed: 1.5, defaultQuality: 'hd1080' })
        .catch(() => ({})),
    ]);
    // The MAIN-world script validates values before using them.
    return { ...DEFAULT_SETTINGS, ...synced, ...session };
  }

  /** type is 'INIT' (handshake) or 'SETTINGS_UPDATED' (storage changed). */
  async function pushSettings(type) {
    const revision = ++settingsPushRevision;
    const settings = await loadSettings();
    if (revision === settingsPushRevision) postToPage(type, settings);
  }

  function onPageMessage(event) {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== MSG_FROM_PAGE) return;

    if (msg.type === 'READY') {
      // The page script announced itself (covers the case where it loaded
      // after our first INIT). Send the settings again.
      pushSettings('INIT');
    } else if (msg.type === 'RESPONSE') {
      const resolve = pending.get(msg.requestId);
      if (resolve) resolve(msg.payload);
    }
  }

  // --------------------------------------------------------------------
  // Entry point
  // --------------------------------------------------------------------

  window.addEventListener('message', onPageMessage);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    switch (msg.type) {
      case 'SET_SPEED':
      case 'SET_QUALITY':
      case 'GET_STATE':
        // Validation happens in youtube_inject.js, next to the player API.
        askPage(msg.type, { value: msg.value }).then((res) => {
          const hasActivePlayer =
            res && res.ok && (msg.type !== 'GET_STATE' || res.playerFound !== false);
          if (IS_TOP_FRAME || hasActivePlayer) {
            sendResponse(res);
          } else {
            // Give frames that actually have a player a chance to reply first,
            // while still beating top-frame passive content.js's 200 ms delay.
            setTimeout(() => sendResponse(res), 100);
          }
        });
        return true; // async response
      default:
        return false;
    }
  });

  // Push saved settings to the MAIN world now, and again on any change.
  pushSettings('INIT');
  chrome.storage.onChanged.addListener((changes, area) => {
    const relevantKeys =
      area === 'sync'
        ? ['autoYouTubeEnabled', 'smartMusicEnabled']
        : area === 'session'
          ? ['defaultSpeed', 'defaultQuality']
          : [];
    if (relevantKeys.some((key) => key in changes)) {
      pushSettings('SETTINGS_UPDATED');
    }
  });
})();
