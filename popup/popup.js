/**
 * popup.js
 *
 * Responsibilities
 *   1. Detect the active tab and show the context badge:
 *        www.youtube.com          -> "YouTube Auto-Mode"
 *        anything else            -> "Manual Tab Control"
 *      (music.youtube.com is deliberately "Manual Tab Control".)
 *   2. YouTube defaults: two toggles saved to chrome.storage.sync.
 *      youtube_bridge.js listens to chrome.storage.onChanged in every open
 *      www.youtube.com tab and forwards the new settings to
 *      youtube_inject.js, so those tabs update immediately. The popup
 *      therefore does not need to message the tab for these toggles.
 *   3. On non-YouTube tabs, inject content.js on demand (opening the popup
 *      grants "activeTab"), since no content script runs there by default.
 *   4. Live controls: speed buttons and a quality dropdown that message the
 *      active tab through chrome.tabs.sendMessage (handled by
 *      youtube_bridge.js on YouTube, content.js elsewhere).
 *
 * Message contract (see content.js and youtube_bridge.js):
 *   { type: 'SET_SPEED',   value: <number> }
 *   { type: 'SET_QUALITY', value: 'hd1080' | ... }   (YouTube only)
 *   { type: 'GET_STATE' }
 */
(() => {
  'use strict';

  // --------------------------------------------------------------------
  // Constants
  // --------------------------------------------------------------------

  // Keep in sync with DEFAULT_SETTINGS in content.js.
  const DEFAULT_SETTINGS = Object.freeze({
    autoYouTubeEnabled: true,
    smartMusicEnabled: true,
    defaultSpeed: 1.5,
    defaultQuality: 'hd1080',
  });

  const QUALITY_LABELS = Object.freeze({
    hd2160: '2160p (4K)',
    hd1440: '1440p',
    hd1080: '1080p',
    hd720: '720p',
    large: '480p',
    medium: '360p',
    auto: 'Auto',
  });

  const ERROR_MESSAGES = Object.freeze({
    NO_RECEIVER: "Can't reach this page. Reload the tab and try again.",
    NO_RESPONSE: "Can't reach this page. Reload the tab and try again.",
    PAGE_SCRIPT_TIMEOUT: 'YouTube did not respond. Reload the tab and try again.',
    PLAYER_NOT_FOUND: 'No YouTube player here. Open a video first.',
    QUALITY_LIST_UNAVAILABLE: 'Quality list is not ready yet. Start the video and retry.',
    NO_SUITABLE_QUALITY: 'That quality (or a lower one) is not offered for this video.',
    QUALITY_NOT_SUPPORTED: 'Quality control available on YouTube only',
    INVALID_SPEED: 'That speed is not valid.',
    INVALID_QUALITY: 'That quality is not valid.',
  });

  // --------------------------------------------------------------------
  // State and DOM references
  // --------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);
  const els = {
    badge: $('mode-badge'),
    siteLine: $('site-line'),
    autoRow: $('auto-row'),
    autoToggle: $('auto-toggle'),
    autoDesc: $('auto-desc'),
    smartRow: $('smart-row'),
    smartToggle: $('smart-toggle'),
    speedGrid: $('speed-grid'),
    saveDefaultRow: $('save-default-row'),
    saveDefault: $('save-default'),
    quality: $('quality-select'),
    qualityNote: $('quality-note'),
    status: $('status'),
    embedRow: $('embed-row'),
    embedGrant: $('embed-grant'),
  };

  const ctx = {
    tabId: null,
    hostname: '',
    scriptable: false, // http(s) page that content scripts can run on
    isYouTube: false, // exactly www.youtube.com
    hasAllSites: false, // optional <all_urls> access has been granted
    topFrameOnly: false, // injection into sub-frames was not permitted
  };

  let settings = { ...DEFAULT_SETTINGS };
  const live = { speed: null, quality: null }; // what the page reported last
  let statusTimer = null;

  // --------------------------------------------------------------------
  // Formatting helpers
  // --------------------------------------------------------------------

  const fmtSpeed = (n) => (Number.isInteger(n) ? `${n.toFixed(1)}x` : `${n}x`);
  const qualityLabel = (q) => QUALITY_LABELS[q] || q;
  const sameSpeed = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 0.001;

  function describeDefaults() {
    const q = settings.defaultQuality;
    const quality = q === 'auto' ? 'automatic quality' : qualityLabel(q);
    return `${fmtSpeed(settings.defaultSpeed)} and ${quality}`;
  }

  function setStatus(text, kind = 'info', sticky = false) {
    clearTimeout(statusTimer);
    els.status.textContent = text;
    els.status.dataset.kind = kind;
    if (text && !sticky) {
      statusTimer = setTimeout(() => {
        els.status.textContent = '';
      }, 4000);
    }
  }

  function errorText(res) {
    return ERROR_MESSAGES[res && res.error] || 'Something went wrong. Reload the tab and try again.';
  }

  function showError(res, sticky = false) {
    setStatus(errorText(res), 'error', sticky);
  }

  // --------------------------------------------------------------------
  // Messaging
  // --------------------------------------------------------------------

  /** Sends a message to every frame of the active tab; never throws. */
  async function sendToTab(message) {
    if (ctx.tabId === null) return { ok: false, error: 'NO_RECEIVER' };
    try {
      const response = await chrome.tabs.sendMessage(ctx.tabId, message);
      return response || { ok: false, error: 'NO_RESPONSE' };
    } catch (_) {
      // No content script in the tab (tab opened before install, a
      // restricted page, or the page is still loading).
      return { ok: false, error: 'NO_RECEIVER' };
    }
  }

  // --------------------------------------------------------------------
  // Storage
  // --------------------------------------------------------------------

  async function saveSettings(patch, okMessage) {
    try {
      await chrome.storage.sync.set(patch);
      Object.assign(settings, patch);
      renderAll();
      if (okMessage) setStatus(okMessage, 'ok');
      return true;
    } catch (_) {
      setStatus('Could not save settings. Try again.', 'error');
      return false;
    }
  }

  // --------------------------------------------------------------------
  // Rendering
  // --------------------------------------------------------------------

  function renderHeader() {
    if (ctx.isYouTube) {
      els.badge.textContent = 'YouTube Auto-Mode';
      els.badge.dataset.mode = 'youtube';
      els.siteLine.textContent = settings.autoYouTubeEnabled
        ? `Auto-defaults on: ${describeDefaults()}`
        : 'Auto-defaults are off. Use the controls below.';
    } else {
      els.badge.textContent = 'Manual Tab Control';
      els.badge.dataset.mode = 'manual';
      els.siteLine.textContent = ctx.scriptable
        ? ctx.hostname
        : "Controls aren't available on this page.";
    }
  }

  function renderSettings() {
    els.autoToggle.checked = settings.autoYouTubeEnabled;
    els.smartToggle.checked = settings.smartMusicEnabled;
    els.autoDesc.textContent = `Apply ${describeDefaults()} on youtube.com`;

    // Smart music only matters while auto-defaults are on.
    els.smartToggle.disabled = !settings.autoYouTubeEnabled;
    els.smartRow.classList.toggle('is-disabled', !settings.autoYouTubeEnabled);
  }

  function renderSpeed() {
    for (const button of els.speedGrid.querySelectorAll('button[data-speed]')) {
      const rate = Number(button.dataset.speed);
      button.disabled = !ctx.scriptable;
      button.setAttribute('aria-pressed', String(sameSpeed(rate, live.speed)));
      button.classList.toggle('is-default', ctx.isYouTube && sameSpeed(rate, settings.defaultSpeed));
      button.title = button.classList.contains('is-default') ? 'Your YouTube default speed' : '';
    }
    els.saveDefaultRow.hidden = !ctx.isYouTube;
  }

  function renderQuality() {
    els.quality.disabled = !(ctx.isYouTube && ctx.scriptable);
    els.qualityNote.hidden = ctx.isYouTube;
    // Show what the player reports; fall back to the placeholder if unknown.
    els.quality.value = Object.prototype.hasOwnProperty.call(QUALITY_LABELS, live.quality)
      ? live.quality
      : '';
  }

  function renderAll() {
    renderHeader();
    renderSettings();
    renderSpeed();
    renderQuality();
  }

  // --------------------------------------------------------------------
  // Event handlers
  // --------------------------------------------------------------------

  async function onSpeedClick(rate) {
    const res = await sendToTab({ type: 'SET_SPEED', value: rate });
    const wantsSave = ctx.isYouTube && els.saveDefault.checked;

    if (res.ok) {
      live.speed = typeof res.speed === 'number' ? res.speed : rate;
      renderSpeed();
    }

    let saved = false;
    if (wantsSave) {
      saved = await saveSettings({ defaultSpeed: rate });
      if (!saved) return; // saveSettings already showed the error
    }

    if (res.ok) {
      if (res.mode === 'passive' && res.videoCount === 0) {
        setStatus(`No video found yet. ${fmtSpeed(rate)} will apply when one appears.`, 'info');
      } else {
        const text = `Speed set to ${fmtSpeed(live.speed)}`;
        setStatus(saved ? `${text} and saved as default.` : `${text}.`, 'ok');
      }
    } else if (saved) {
      setStatus(`Saved ${fmtSpeed(rate)} as default. ${errorText(res)}`, 'info');
    } else {
      showError(res);
    }
  }

  async function onQualityChange() {
    const value = els.quality.value;
    if (!value) return;

    if (value === 'auto') {
      // This extension does not force "Auto" on the current video. Instead
      // Auto is stored as the default, which means "stop forcing a quality",
      // and takes effect from the next video.
      const saved = await saveSettings({ defaultQuality: 'auto' });
      if (saved) {
        setStatus('Auto saved. YouTube picks the quality from the next video.', 'ok');
      }
      return;
    }

    const res = await sendToTab({ type: 'SET_QUALITY', value });
    const wantsSave = ctx.isYouTube && els.saveDefault.checked;

    if (res.ok) {
      live.quality = res.applied;
      renderQuality();
    }

    let saved = false;
    if (wantsSave) {
      // Save the requested level; the fallback rule runs again for each video.
      saved = await saveSettings({ defaultQuality: value });
      if (!saved) return;
    }

    if (res.ok) {
      const suffix = saved ? ' and saved as default' : '';
      if (res.fellBack) {
        setStatus(
          `${qualityLabel(value)} is not offered. Using ${qualityLabel(res.applied)}${suffix}.`,
          'info'
        );
      } else {
        setStatus(`Quality set to ${qualityLabel(res.applied)}${suffix}.`, 'ok');
      }
    } else if (saved) {
      setStatus(`Saved ${qualityLabel(value)} as default. ${errorText(res)}`, 'info');
    } else {
      showError(res);
      renderQuality(); // put the dropdown back to what the player reports
    }
  }

  function bindEvents() {
    els.autoToggle.addEventListener('change', () => {
      const on = els.autoToggle.checked;
      saveSettings(
        { autoYouTubeEnabled: on },
        on ? 'YouTube auto-defaults enabled.' : 'YouTube auto-defaults disabled.'
      );
    });

    els.smartToggle.addEventListener('change', () => {
      const on = els.smartToggle.checked;
      saveSettings(
        { smartMusicEnabled: on },
        on ? 'Music videos will play at 1.0x.' : 'Smart music slowdown disabled.'
      );
    });

    els.speedGrid.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-speed]');
      if (button && !button.disabled) onSpeedClick(Number(button.dataset.speed));
    });

    els.quality.addEventListener('change', onQualityChange);

    // Remember the "also save as default" choice for next time (UI-only
    // preference, so it lives in local storage rather than synced settings).
    els.saveDefault.addEventListener('change', () => {
      chrome.storage.local.set({ saveAsDefault: els.saveDefault.checked }).catch(() => {});
    });

    // Optional broad access, requested only on click: lets the extension
    // inject into cross-origin frames (embedded players) on any site.
    els.embedGrant.addEventListener('click', async () => {
      try {
        ctx.hasAllSites = await chrome.permissions.request({ origins: ['<all_urls>'] });
      } catch (_) {
        ctx.hasAllSites = false;
      }
      if (!ctx.hasAllSites) {
        setStatus('Access was not granted.', 'info');
        return;
      }
      els.embedRow.hidden = true;
      await ensureContentScript();
      await refreshLiveState();
      setStatus('Access granted. Embedded players are now covered.', 'ok');
    });

    // Keep the popup in step if settings change elsewhere.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      let touched = false;
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key in changes) {
          settings[key] = changes[key].newValue ?? DEFAULT_SETTINGS[key];
          touched = true;
        }
      }
      if (touched) renderAll();
    });
  }

  // --------------------------------------------------------------------
  // Startup
  // --------------------------------------------------------------------

  async function detectTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    ctx.tabId = tab && tab.id !== undefined ? tab.id : null;

    let url = null;
    try {
      url = tab && tab.url ? new URL(tab.url) : null;
    } catch (_) {
      url = null;
    }

    ctx.hostname = url ? url.hostname : '';
    ctx.scriptable = !!url && (url.protocol === 'http:' || url.protocol === 'https:');
    // Exact match: music.youtube.com and other hosts are manual-control tabs.
    ctx.isYouTube = ctx.scriptable && url.hostname === 'www.youtube.com';
  }

  /**
   * Non-YouTube pages get no content script until the popup opens. Opening
   * the popup counts as invoking the extension, which grants "activeTab" for
   * this tab, so content.js is injected on demand. Injecting repeatedly is
   * safe: the script guards against double-loading.
   */
  async function ensureContentScript() {
    if (ctx.isYouTube || !ctx.scriptable || ctx.tabId === null) return;

    const inject = (allFrames) =>
      chrome.scripting.executeScript({
        target: { tabId: ctx.tabId, allFrames },
        files: ['content/content.js'],
      });

    try {
      await inject(true);
      ctx.topFrameOnly = false;
      return;
    } catch (_) {
      /* some frames may be off-limits; retry with the top frame only */
    }

    try {
      await inject(false);
      ctx.topFrameOnly = true;
    } catch (_) {
      ctx.scriptable = false; // restricted page (chrome://, Web Store, ...)
    }
  }

  /** Asks the page what it is currently doing so the UI starts in sync. */
  async function refreshLiveState() {
    if (!ctx.scriptable) {
      setStatus("Controls aren't available on this page.", 'info', true);
      return;
    }

    const res = await sendToTab({ type: 'GET_STATE' });
    if (!res.ok) {
      showError(res, true);
      return;
    }

    if (res.mode === 'youtube') {
      if (!res.playerFound) {
        setStatus('Open a video to use live controls.', 'info', true);
        return;
      }
      live.speed = res.speed;
      live.quality = res.quality;
    } else {
      live.speed = res.speed;
      if (res.videoCount === 0) {
        setStatus('No video detected on this page yet.', 'info', true);
      }
      // Embedded players live in other frames, which may need broader access.
      const looksEmbedded = res.videoCount === 0 && res.iframeCount > 0;
      els.embedRow.hidden = ctx.hasAllSites || !(ctx.topFrameOnly || looksEmbedded);
    }
    renderSpeed();
    renderQuality();
  }

  async function init() {
    try {
      const [syncValues, localValues] = await Promise.all([
        chrome.storage.sync.get(DEFAULT_SETTINGS),
        chrome.storage.local.get({ saveAsDefault: false }),
        detectTab(),
      ]);
      settings = { ...DEFAULT_SETTINGS, ...syncValues };
      settings.defaultSpeed = Number(settings.defaultSpeed) || DEFAULT_SETTINGS.defaultSpeed;
      els.saveDefault.checked = !!localValues.saveAsDefault;
    } catch (_) {
      setStatus('Could not load saved settings. Showing defaults.', 'error');
    }

    try {
      ctx.hasAllSites = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    } catch (_) {
      ctx.hasAllSites = false;
    }
    await ensureContentScript(); // on-demand injection for non-YouTube tabs

    renderAll();
    bindEvents();
    await refreshLiveState();
  }

  init();
})();
