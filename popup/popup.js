/**
 * popup.js
 *
 * Responsibilities
 *   1. Detect the active tab and show the context badge:
 *        www.youtube.com / embed  -> "YouTube Auto-Mode" / "YouTube Embed"
 *        anything else            -> "Manual Tab Control"
 *      (music.youtube.com is deliberately "Manual Tab Control".)
 *   2. YouTube automation toggles sync across browsers; selected speed and
 *      quality live in chrome.storage.session and reset after Chrome closes.
 *      youtube_bridge.js listens for changes and forwards the settings to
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

  // Keep in sync with DEFAULT_SETTINGS in youtube_bridge.js.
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
  const VALID_QUALITIES = new Set([
    ...Object.keys(QUALITY_LABELS),
    'highres',
    'hd2880',
    'small',
    'tiny',
  ]);
  const MIN_SPEED = 0.0625;
  const MAX_SPEED = 16;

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
    isYouTube: false, // www.youtube.com or youtube-nocookie.com
    isYouTubeEmbed: false, // embedded YouTube player on a non-YouTube host
    hasAllSites: false, // optional <all_urls> access has been granted
    topFrameOnly: false, // injection into sub-frames was not permitted
  };

  let settings = { ...DEFAULT_SETTINGS };
  let liveRefreshRevision = 0;
  const live = {
    speed: null,
    quality: null,
    availableQualities: null,
    isMusic: false,
  }; // what the page reported last
  let statusTimer = null;

  const hasYouTubeControls = () => ctx.isYouTube || ctx.isYouTubeEmbed;

  // --------------------------------------------------------------------
  // Formatting helpers
  // --------------------------------------------------------------------

  const fmtSpeed = (n) => (Number.isInteger(n) ? `${n.toFixed(1)}x` : `${n}x`);
  const qualityLabel = (q) => QUALITY_LABELS[q] || q;
  const sameSpeed = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 0.001;
  const audioNote = (speed) =>
    typeof speed === 'number' && speed > 4 ? ' (audio mutes above 4.0x in Chrome)' : '';

  function normalizeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const speed = Number(source.defaultSpeed);
    const quality = source.defaultQuality;
    return {
      autoYouTubeEnabled: source.autoYouTubeEnabled !== false,
      smartMusicEnabled: source.smartMusicEnabled !== false,
      defaultSpeed:
        Number.isFinite(speed) && speed >= MIN_SPEED && speed <= MAX_SPEED
          ? speed
          : DEFAULT_SETTINGS.defaultSpeed,
      defaultQuality:
        typeof quality === 'string' && VALID_QUALITIES.has(quality)
          ? quality
          : DEFAULT_SETTINGS.defaultQuality,
    };
  }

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
      const sessionKeys = ['defaultSpeed', 'defaultQuality'];
      const sessionPatch = Object.fromEntries(
        Object.entries(patch).filter(([key]) => sessionKeys.includes(key))
      );
      const syncPatch = Object.fromEntries(
        Object.entries(patch).filter(([key]) => !sessionKeys.includes(key))
      );
      if (Object.keys(syncPatch).length) await chrome.storage.sync.set(syncPatch);
      if (Object.keys(sessionPatch).length) await chrome.storage.session.set(sessionPatch);
      settings = normalizeSettings({ ...settings, ...patch });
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
    const musicActive = settings.autoYouTubeEnabled && settings.smartMusicEnabled && live.isMusic;

    if (ctx.isYouTube) {
      els.badge.textContent = 'YouTube Auto-Mode';
      els.badge.dataset.mode = 'youtube';
      if (musicActive) {
        els.siteLine.textContent =
          live.speed === null || sameSpeed(live.speed, 1)
            ? 'Music video detected — playing at 1.0x'
            : 'Music video detected';
      } else {
        els.siteLine.textContent = settings.autoYouTubeEnabled
          ? `Session settings on: ${describeDefaults()}`
          : 'Auto settings are off. Use the controls below.';
      }
    } else if (ctx.isYouTubeEmbed) {
      els.badge.textContent = 'YouTube Embed';
      els.badge.dataset.mode = 'youtube';
      els.siteLine.textContent = musicActive
        ? `${ctx.hostname} • Music (1.0x)`
        : `${ctx.hostname} (embedded player)`;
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
    els.autoDesc.textContent = `Apply ${describeDefaults()} until Chrome closes`;

    // Smart music only matters while auto-defaults are on.
    els.smartToggle.disabled = !settings.autoYouTubeEnabled;
    els.smartRow.classList.toggle('is-disabled', !settings.autoYouTubeEnabled);
  }

  function renderSpeed() {
    const ytControls = hasYouTubeControls();
    for (const button of els.speedGrid.querySelectorAll('button[data-speed]')) {
      const rate = Number(button.dataset.speed);
      button.disabled = !ctx.scriptable;
      button.setAttribute('aria-pressed', String(sameSpeed(rate, live.speed)));
      button.classList.toggle('is-default', ytControls && sameSpeed(rate, settings.defaultSpeed));
      button.title = button.classList.contains('is-default') ? 'Speed for this Chrome session' : '';
    }
  }

  function renderQuality() {
    const ytControls = hasYouTubeControls();
    els.quality.disabled = !(ytControls && ctx.scriptable);
    els.qualityNote.hidden = ytControls;

    const knownAvailable =
      ytControls && Array.isArray(live.availableQualities) && live.availableQualities.length > 0;
    for (const option of els.quality.options) {
      if (!option.value || option.value === 'auto') continue;
      const base = qualityLabel(option.value);
      const offered = !knownAvailable || live.availableQualities.includes(option.value);
      option.textContent = offered ? base : `${base} (unavailable)`;
    }

    // Prefer the player-reported quality, or show the session choice before a
    // player has reported one.
    const displayedQuality = live.quality || settings.defaultQuality;
    els.quality.value = Object.prototype.hasOwnProperty.call(QUALITY_LABELS, displayedQuality)
      ? displayedQuality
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
    liveRefreshRevision += 1;
    const saved = hasYouTubeControls() ? await saveSettings({ defaultSpeed: rate }) : false;
    if (hasYouTubeControls() && !saved) return;
    const res = await sendToTab({ type: 'SET_SPEED', value: rate });

    if (res.ok) {
      live.speed = typeof res.speed === 'number' ? res.speed : rate;
      renderHeader();
      renderSpeed();
    }

    if (res.ok) {
      if (res.mode === 'passive' && res.videoCount === 0) {
        setStatus(
          `No video found yet. ${fmtSpeed(rate)} will apply when one appears${audioNote(rate)}.`,
          'info'
        );
      } else {
        const text = `Speed set to ${fmtSpeed(live.speed)}`;
        const suffix = hasYouTubeControls() ? ' for this Chrome session' : '';
        setStatus(`${text}${suffix}${audioNote(live.speed)}.`, 'ok');
      }
    } else {
      if (hasYouTubeControls()) {
        setStatus(
          `${fmtSpeed(rate)} selected for this Chrome session. ${errorText(res)}`,
          'info'
        );
      } else {
        showError(res);
      }
    }
  }

  async function onQualityChange() {
    const value = els.quality.value;
    if (!value) return;
    liveRefreshRevision += 1;

    if (value === 'auto') {
      // Auto stops forcing quality for this and following videos this session.
      const saved = await saveSettings({ defaultQuality: 'auto' });
      if (saved) {
        setStatus(
          'Auto selected for this Chrome session. YouTube picks quality on future videos.',
          'ok'
        );
      }
      return;
    }

    const saved = await saveSettings({ defaultQuality: value });
    if (!saved) return;
    const res = await sendToTab({ type: 'SET_QUALITY', value });

    if (res.ok) {
      live.quality = res.applied;
      renderQuality();
    }

    if (res.ok) {
      const suffix = ' for this Chrome session';
      if (res.fellBack) {
        setStatus(
          `${qualityLabel(value)} is not offered. Using ${qualityLabel(res.applied)}${suffix}.`,
          'info'
        );
      } else {
        setStatus(`Quality set to ${qualityLabel(res.applied)}${suffix}.`, 'ok');
      }
    } else {
      setStatus(
        `${qualityLabel(value)} selected for this Chrome session. ${errorText(res)}`,
        'info'
      );
      renderQuality(); // put the dropdown back to what the player reports
    }
  }

  function bindEvents() {
    els.autoToggle.addEventListener('change', async () => {
      const on = els.autoToggle.checked;
      const saved = await saveSettings(
        { autoYouTubeEnabled: on },
        on ? 'YouTube auto-defaults enabled.' : 'YouTube auto-defaults disabled.'
      );
      if (saved && hasYouTubeControls()) {
        setTimeout(() => refreshLiveState({ preserveStatus: true }), 150);
      }
    });

    els.smartToggle.addEventListener('change', async () => {
      const on = els.smartToggle.checked;
      const saved = await saveSettings(
        { smartMusicEnabled: on },
        on ? 'Music videos will play at 1.0x.' : 'Smart music slowdown disabled.'
      );
      if (saved && hasYouTubeControls()) {
        setTimeout(() => refreshLiveState({ preserveStatus: true }), 150);
      }
    });

    els.speedGrid.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-speed]');
      if (button && !button.disabled) onSpeedClick(Number(button.dataset.speed));
    });

    els.quality.addEventListener('change', onQualityChange);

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
      for (const key of ['autoYouTubeEnabled', 'smartMusicEnabled']) {
        if (key in changes) {
          settings = normalizeSettings({ ...settings, [key]: changes[key].newValue });
          touched = true;
        }
      }
      if (touched) renderAll();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'session') return;
      let touched = false;
      for (const key of ['defaultSpeed', 'defaultQuality']) {
        if (key in changes) {
          settings = normalizeSettings({ ...settings, [key]: changes[key].newValue });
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
    ctx.isYouTube =
      ctx.scriptable &&
      (url.hostname === 'www.youtube.com' || url.hostname === 'www.youtube-nocookie.com');
    ctx.isYouTubeEmbed = false;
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
  async function refreshLiveState({ preserveStatus = false } = {}) {
    const revision = ++liveRefreshRevision;
    if (!ctx.scriptable) {
      if (!preserveStatus) setStatus("Controls aren't available on this page.", 'info', true);
      return;
    }

    const res = await sendToTab({ type: 'GET_STATE' });
    // Ignore replies from older overlapping refreshes.
    if (revision !== liveRefreshRevision) return;
    if (!res.ok) {
      if (!preserveStatus) showError(res, true);
      return;
    }

    if (res.mode === 'youtube') {
      ctx.isYouTubeEmbed = !ctx.isYouTube;
      els.embedRow.hidden = true;
      if (!res.playerFound) {
        live.availableQualities = null;
        live.isMusic = false;
        renderAll();
        if (!preserveStatus) setStatus('Open a video to use live controls.', 'info', true);
        return;
      }
      live.speed = res.speed;
      live.quality = res.quality;
      live.availableQualities = Array.isArray(res.availableQualities)
        ? res.availableQualities
        : null;
      live.isMusic = res.isMusic === true;
    } else {
      ctx.isYouTubeEmbed = false;
      live.speed = res.speed;
      live.availableQualities = null;
      live.isMusic = false;
      if (!preserveStatus && res.videoCount === 0) {
        setStatus('No video detected on this page yet.', 'info', true);
      }
      // Embedded players live in other frames, which may need broader access.
      const looksEmbedded = res.videoCount === 0 && res.iframeCount > 0;
      els.embedRow.hidden = ctx.hasAllSites || !(ctx.topFrameOnly || looksEmbedded);
    }

    renderAll();

    if (!preserveStatus && typeof live.speed === 'number' && live.speed > 4) {
      setStatus(`Playing at ${fmtSpeed(live.speed)} (audio mutes above 4.0x in Chrome).`, 'info', true);
    }
  }

  async function init() {
    try {
      const [syncValues, sessionValues] = await Promise.all([
        chrome.storage.sync.get({ autoYouTubeEnabled: true, smartMusicEnabled: true }),
        chrome.storage.session.get({ defaultSpeed: 1.5, defaultQuality: 'hd1080' }),
        detectTab(),
      ]);
      settings = normalizeSettings({ ...syncValues, ...sessionValues });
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
