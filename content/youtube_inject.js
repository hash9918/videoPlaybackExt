/**
 * youtube_inject.js: MAIN world, https://www.youtube.com/* (top frame) and
 * embedded YouTube players (/embed/* on youtube.com / youtube-nocookie.com).
 *
 * Runs inside the page's own JavaScript context so it can call YouTube's
 * internal player API on #movie_player. It has no access to chrome.* APIs,
 * so settings arrive from youtube_bridge.js through window.postMessage.
 *
 * Responsibilities
 *   - Auto-apply the saved speed and quality to each video (on first load
 *     and after every SPA navigation) when autoYouTubeEnabled is true.
 *   - Smart music detection: force 1.0x for music videos when
 *     smartMusicEnabled is true.
 *   - Quality selection with fallback: use the target quality if offered,
 *     otherwise the highest available quality below it.
 *   - Real-time overrides: SET_SPEED / SET_QUALITY from the popup are
 *     applied to the player immediately and win over the auto defaults for
 *     the current video. The next video gets the defaults again.
 *
 * Messages (window.postMessage; envelope { source, type, requestId, payload })
 *   from youtube_bridge.js (source 'VSC_CONTENT'):
 *     INIT / SETTINGS_UPDATED  payload = settings object
 *     SET_SPEED                payload = { value }
 *     SET_QUALITY              payload = { value }
 *     GET_STATE                payload = {}
 *   to youtube_bridge.js (source 'VSC_PAGE'):
 *     READY                    sent once when this script has loaded
 *     RESPONSE                 reply to a request, echoes requestId
 *
 * Note: this script shares the page's JS world, so page scripts could post
 * look-alike messages. The only thing they can do is change playback speed
 * or quality, so messages are validated but not otherwise authenticated.
 */
(() => {
  'use strict';

  if (window.__vscYouTubeInjected) return;
  window.__vscYouTubeInjected = true;

  // --------------------------------------------------------------------
  // Constants
  // --------------------------------------------------------------------

  const MSG_FROM_CONTENT = 'VSC_CONTENT';
  const MSG_FROM_PAGE = 'VSC_PAGE';

  /** YouTube quality ids, from highest to lowest resolution. */
  const QUALITY_LEVELS = [
    'highres', // above 4K
    'hd2880',
    'hd2160',
    'hd1440',
    'hd1080',
    'hd720',
    'large', // 480p
    'medium', // 360p
    'small', // 240p
    'tiny', // 144p
  ];

  const MIN_RATE = 0.0625;
  const MAX_RATE = 16;
  const RATE_GUARD_WINDOW_MS = 500;
  const MAX_RATE_GUARD_FIXES = 8;

  // The player is not instantly ready after navigation (no video data, no
  // quality list, ads playing). Applying is driven by player and navigation
  // events; if something is not ready yet, a few retries run with growing
  // delays and then stop until the next event. There is no steady polling.
  const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 3000];
  const MAX_RUNS_PER_VIDEO = 8; // caps event-triggered restarts for one video
  const MUSIC_WAIT_ATTEMPTS = 4; // ~3.7 s of retries before assuming "not music"

  const DEFAULTS = {
    autoYouTubeEnabled: true,
    smartMusicEnabled: true,
    defaultSpeed: 1.5,
    defaultQuality: 'hd1080',
  };

  // --------------------------------------------------------------------
  // State (reset whenever the video id changes)
  // --------------------------------------------------------------------

  const state = {
    settings: null, // null until INIT arrives from youtube_bridge.js
    videoId: null,
    targetSpeed: null, // active speed enforced on the current video
    requestedQuality: null, // last quality pushed to player for this video
    qualityApplyCount: 0, // caps redundant setPlaybackQualityRange calls
    speedDone: false, // true once applied, or once the user overrode it
    qualityDone: false,
    manualSpeed: false, // user picked a speed for this video via the popup
    manualQuality: false, // user picked a quality for this video via the popup
    attempts: 0, // retry index within the current run
    runs: 0, // event-triggered runs for the current video
    timer: null,
    navTimer: null,
    pendingVisibleApply: false, // deferred while tab is hidden in background
    player: null, // cached #movie_player reference
    playerVideo: null, // cached <video> inside #movie_player
  };

  const IS_EMBED = window !== window.top;

  const nativePlaybackRateDesc = Object.getOwnPropertyDescriptor(
    HTMLMediaElement.prototype,
    'playbackRate'
  );
  let isApplyingInternalRate = false;
  const rateGuard = { windowStart: 0, fixes: 0 };

  // --------------------------------------------------------------------
  // Small helpers
  // --------------------------------------------------------------------

  const safe = (fn, fallback = null) => {
    try {
      const result = fn();
      return result === undefined ? fallback : result;
    } catch (_) {
      return fallback;
    }
  };

  function parseRate(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= MIN_RATE && n <= MAX_RATE ? n : null;
  }

  function normalizeSettings(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      autoYouTubeEnabled: r.autoYouTubeEnabled !== false,
      smartMusicEnabled: r.smartMusicEnabled !== false,
      defaultSpeed: parseRate(r.defaultSpeed) ?? DEFAULTS.defaultSpeed,
      defaultQuality:
        typeof r.defaultQuality === 'string' ? r.defaultQuality : DEFAULTS.defaultQuality,
    };
  }

  function getPlayer() {
    if (state.player && state.player.isConnected) return state.player;
    const player = document.getElementById('movie_player');
    state.player = player || null;
    if (!player) state.playerVideo = null;
    return state.player;
  }

  function getPlayerVideo(player) {
    if (
      state.playerVideo &&
      state.playerVideo.isConnected &&
      player.contains(state.playerVideo)
    ) {
      return state.playerVideo;
    }
    const video = player.querySelector('video');
    state.playerVideo = video || null;
    return state.playerVideo;
  }

  function getVideoId(player) {
    const data = safe(() => player.getVideoData(), null);
    return (data && data.video_id) || null;
  }

  function isAdShowing(player) {
    return player.classList.contains('ad-showing');
  }

  // --------------------------------------------------------------------
  // Speed
  // --------------------------------------------------------------------

  function readVideoRate(video) {
    if (nativePlaybackRateDesc && typeof nativePlaybackRateDesc.get === 'function') {
      return safe(() => nativePlaybackRateDesc.get.call(video), null);
    }
    return safe(() => video.playbackRate, null);
  }

  function writeVideoRate(video, rate) {
    isApplyingInternalRate = true;
    try {
      safe(() => {
        video.defaultPlaybackRate = rate;
      });
      if (nativePlaybackRateDesc && typeof nativePlaybackRateDesc.set === 'function') {
        nativePlaybackRateDesc.set.call(video, rate);
      } else {
        video.playbackRate = rate;
      }
    } catch (_) {
      /* ignore if media element rejects changes */
    } finally {
      isApplyingInternalRate = false;
    }
  }

  function shouldEnforceSpeedForVideo(video) {
    if (state.targetSpeed === null) return false;
    const player = getPlayer();
    if (!player || isAdShowing(player)) return false;
    if (video === state.playerVideo) return true;
    if (!player.contains(video)) return false;
    state.playerVideo = video;
    return true;
  }

  /**
   * Intercepts YouTube's internal playbackRate resets (e.g. clamping >2x on
   * non-Premium accounts or >3x on Premium) while leaving ads and other
   * media elements untouched.
   */
  function installPlaybackRateGuard() {
    if (
      !nativePlaybackRateDesc ||
      !nativePlaybackRateDesc.configurable ||
      typeof nativePlaybackRateDesc.get !== 'function' ||
      typeof nativePlaybackRateDesc.set !== 'function'
    ) {
      return;
    }

    safe(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
        configurable: true,
        enumerable: nativePlaybackRateDesc.enumerable,
        // Pass native C++ getter directly so reads have zero JS wrapper overhead.
        get: nativePlaybackRateDesc.get,
        set(value) {
          if (!isApplyingInternalRate && state.targetSpeed !== null && shouldEnforceSpeedForVideo(this)) {
            const current = nativePlaybackRateDesc.get.call(this);
            if (typeof current !== 'number' || Math.abs(current - state.targetSpeed) >= 0.001) {
              nativePlaybackRateDesc.set.call(this, state.targetSpeed);
            }
            return;
          }
          return nativePlaybackRateDesc.set.call(this, value);
        },
      });
    });
  }

  function enforceVideoSpeed(video, isRateChangeEvent = false) {
    if (!shouldEnforceSpeedForVideo(video)) return;
    const current = readVideoRate(video);
    if (typeof current === 'number' && Math.abs(current - state.targetSpeed) < 0.001) return;

    if (isRateChangeEvent) {
      const now = Date.now();
      if (now - rateGuard.windowStart > RATE_GUARD_WINDOW_MS) {
        rateGuard.windowStart = now;
        rateGuard.fixes = 0;
      }
      if (rateGuard.fixes >= MAX_RATE_GUARD_FIXES) return;
      rateGuard.fixes += 1;
    }

    writeVideoRate(video, state.targetSpeed);
  }

  function getAvailableRates(player) {
    const rates = safe(() => player.getAvailablePlaybackRates(), null);
    return Array.isArray(rates) ? rates : [];
  }

  function isNativeRate(player, rate) {
    const rates = getAvailableRates(player);
    if (rates.length > 0) {
      return rates.some((r) => Math.abs(r - rate) < 0.001);
    }
    // Before the rate list is ready, only pass <= 2x to YouTube's player API
    // so higher rates are never clamped down early.
    return rate <= 2;
  }

  function setRate(player, rate) {
    // Only invoke YouTube's player API for rates it natively offers; calling it
    // with higher rates (e.g. >2x free or >3x Premium) makes YouTube clamp and
    // fight the <video> element's playbackRate.
    if (isNativeRate(player, rate)) {
      safe(() => player.setPlaybackRate(rate));
    }
    const video = getPlayerVideo(player);
    if (!video) return false;
    writeVideoRate(video, rate);
    return true;
  }

  function getCurrentSpeed(player) {
    const video = getPlayerVideo(player);
    if (video && !isAdShowing(player)) {
      const videoRate = readVideoRate(video);
      if (typeof videoRate === 'number' && Number.isFinite(videoRate)) {
        return videoRate;
      }
    }
    if (!isAdShowing(player) && state.targetSpeed !== null) {
      return state.targetSpeed;
    }
    return safe(() => player.getPlaybackRate(), null);
  }

  /**
   * Smart music detection.
   * Returns true (music), false (not music) or null (cannot tell yet).
   *
   * Signals, in order:
   *   1. getVideoData().author ends with " - Topic" (auto-generated artist channels)
   *   2. videoDetails.musicVideoType is present in the player response
   *   3. microformat category is "Music"
   *
   * The player response comes from movie_player.getPlayerResponse(), which
   * tracks the current video. window.ytInitialPlayerResponse only describes
   * the page that was loaded first and goes stale after SPA navigation, so
   * it is used as a fallback only when its videoId matches the current video.
   */
  function detectMusic(player) {
    const data = safe(() => player.getVideoData(), null);
    const id = data && data.video_id;
    if (!id) return null;

    if (typeof data.author === 'string' && / - Topic$/i.test(data.author)) {
      return true;
    }

    let response = safe(() => player.getPlayerResponse(), null);
    if (!response || !response.videoDetails || response.videoDetails.videoId !== id) {
      const initial = window.ytInitialPlayerResponse;
      response =
        initial && initial.videoDetails && initial.videoDetails.videoId === id
          ? initial
          : null;
    }
    if (!response) return null; // player response for this video not loaded yet

    if (response.videoDetails && response.videoDetails.musicVideoType) return true;

    const category =
      response.microformat &&
      response.microformat.playerMicroformatRenderer &&
      response.microformat.playerMicroformatRenderer.category;
    return category === 'Music';
  }

  /** Returns true when finished, false when it should be retried. */
  function applyDefaultSpeed(player, settings) {
    let rate = settings.defaultSpeed;

    if (settings.smartMusicEnabled) {
      const isMusic = detectMusic(player);
      if (isMusic === null && state.attempts < MUSIC_WAIT_ATTEMPTS) {
        return false; // wait for player data before deciding
      }
      if (isMusic) rate = 1.0;
    }

    state.targetSpeed = rate;
    return setRate(player, rate);
  }

  // --------------------------------------------------------------------
  // Quality
  // --------------------------------------------------------------------

  /**
   * Picks the target quality if it is offered, otherwise the highest offered
   * quality below it (for example hd1080 -> hd720 -> large). Returns null
   * when nothing suitable exists.
   */
  function pickQuality(target, available) {
    const targetIndex = QUALITY_LEVELS.indexOf(target);
    if (targetIndex === -1) return null;

    const usable = available.filter((q) => QUALITY_LEVELS.includes(q));
    if (usable.includes(target)) return target;

    const lower = usable
      .filter((q) => QUALITY_LEVELS.indexOf(q) > targetIndex)
      .sort((a, b) => QUALITY_LEVELS.indexOf(a) - QUALITY_LEVELS.indexOf(b));
    return lower[0] || null; // first item is the highest resolution below target
  }

  function setQuality(player, quality) {
    safe(() => player.setPlaybackQualityRange(quality, quality));
    safe(() => player.setPlaybackQuality(quality));
  }

  /** Returns true when finished, false when it should be retried. */
  function applyDefaultQuality(player, settings) {
    const target = settings.defaultQuality;
    // Unknown value (for example "auto"): leave quality to YouTube.
    if (!QUALITY_LEVELS.includes(target)) return true;

    const available = safe(() => player.getAvailableQualityLevels(), []);
    if (!available.length) return false; // list is empty until the video loads

    const chosen = pickQuality(target, available);
    if (!chosen) return true; // nothing at or below the target is offered

    if (safe(() => player.getPlaybackQuality(), null) === chosen) {
      return true;
    }

    // Avoid calling setPlaybackQualityRange repeatedly during timer retries
    // while YouTube is still buffering the requested stream; re-nudge at most
    // once on a new event-triggered run, then stop waking up JS.
    if (
      state.requestedQuality !== chosen ||
      (state.attempts === 0 && state.qualityApplyCount < 2)
    ) {
      state.requestedQuality = chosen;
      state.qualityApplyCount += 1;
      setQuality(player, chosen);
    }

    if (safe(() => player.getPlaybackQuality(), null) === chosen) {
      return true;
    }
    return state.qualityApplyCount >= 2 && state.attempts >= 1;
  }

  // --------------------------------------------------------------------
  // Auto-apply loop
  // --------------------------------------------------------------------

  function isVideoPage() {
    const path = window.location.pathname;
    return (
      path === '/watch' ||
      path.startsWith('/live') ||
      path.startsWith('/shorts') ||
      path.startsWith('/embed/')
    );
  }

  /** Returns true when there is nothing left to do for this video. */
  function tryApply() {
    const settings = state.settings;
    if (!settings) return false; // settings have not arrived yet
    if (!settings.autoYouTubeEnabled) return true; // user turned auto mode off

    const player = getPlayer();
    if (!player || !getVideoId(player)) return false;
    if (isAdShowing(player)) return false; // do not touch the ad; retry after it

    if (!state.speedDone) state.speedDone = applyDefaultSpeed(player, settings);
    if (!state.qualityDone) state.qualityDone = applyDefaultQuality(player, settings);
    return state.speedDone && state.qualityDone;
  }

  function isFullyApplied() {
    const s = state.settings;
    return !!s && (!s.autoYouTubeEnabled || (state.speedDone && state.qualityDone));
  }

  /** One apply attempt, then a few retries with growing delays if needed. */
  function attempt() {
    state.timer = null;
    if (document.hidden) {
      const player = getPlayer();
      const video = player && getPlayerVideo(player);
      if (!video || video.paused) {
        state.pendingVisibleApply = true;
        return;
      }
    }
    if (tryApply()) return;
    if (state.attempts >= RETRY_DELAYS_MS.length) return; // wait for the next event
    state.timer = setTimeout(attempt, RETRY_DELAYS_MS[state.attempts]);
    state.attempts += 1;
  }

  /** Starts a fresh run, replacing any retry that is still pending. */
  function runApply() {
    clearTimeout(state.timer);
    state.timer = null;
    state.runs += 1;
    state.attempts = 0;
    attempt();
  }

  /**
   * Called on every signal that the video may have changed (navigation
   * events, media events, settings arriving). Cheap when nothing changed.
   */
  function onVideoContext({ fromPlayback = false } = {}) {
    // Embedded players stay idle until playback starts so unplayed embeds
    // on third-party pages consume zero CPU, timers, or prebuffer bandwidth.
    if (IS_EMBED && !fromPlayback && state.videoId === null) return;

    // Defer work in hidden background tabs until visible (unless audio/video
    // is actively playing, e.g. background playlist auto-advance).
    if (document.hidden && !fromPlayback) {
      state.pendingVisibleApply = true;
      return;
    }

    const player = getPlayer();
    const id = player && getVideoId(player);
    if (!id) return; // player not ready; a later event will call us again

    state.pendingVisibleApply = false;

    if (id !== state.videoId) {
      // New video: forget manual overrides and start fresh.
      state.videoId = id;
      state.targetSpeed = null;
      state.requestedQuality = null;
      state.qualityApplyCount = 0;
      state.speedDone = false;
      state.qualityDone = false;
      state.manualSpeed = false;
      state.manualQuality = false;
      state.runs = 0;
      runApply();
    } else if (!isFullyApplied() && state.runs < MAX_RUNS_PER_VIDEO) {
      // Same video, not finished yet (long ad, slow load, quality not
      // confirmed): a player event arrived, so try again.
      runApply();
    }
  }

  function revertOverriddenSpeed() {
    const wasOverridden = state.targetSpeed !== null;
    state.targetSpeed = null;
    if (!wasOverridden) return;
    const player = getPlayer();
    if (!player || isAdShowing(player)) return;
    safe(() => player.setPlaybackRate(1));
    const video = getPlayerVideo(player);
    if (video) writeVideoRate(video, 1);
  }

  function receiveSettings(raw, isUpdate) {
    const previous = state.settings;
    state.settings = normalizeSettings(raw);

    if (!isUpdate || !previous) {
      onVideoContext(); // handshake: apply defaults to whatever is playing
      return;
    }

    const changed = (key) => previous[key] !== state.settings[key];
    const keys = ['autoYouTubeEnabled', 'smartMusicEnabled', 'defaultSpeed', 'defaultQuality'];
    if (!keys.some(changed)) return;

    if (changed('autoYouTubeEnabled') || changed('smartMusicEnabled')) {
      // A mode switch: drop manual overrides so the new mode shows up right away.
      state.manualSpeed = false;
      state.manualQuality = false;
      state.speedDone = false;
      state.qualityDone = false;
      state.requestedQuality = null;
      state.qualityApplyCount = 0;
      if (!state.settings.autoYouTubeEnabled) {
        revertOverriddenSpeed();
      }
    } else {
      // Only default values changed (for example "save as default" in the
      // popup): keep this video's manual overrides, update the rest.
      if (changed('defaultSpeed') && !state.manualSpeed) state.speedDone = false;
      if (changed('defaultQuality') && !state.manualQuality) {
        state.qualityDone = false;
        state.requestedQuality = null;
        state.qualityApplyCount = 0;
      }
    }
    state.runs = 0; // a settings change always gets a fresh run
    runApply();
  }

  // --------------------------------------------------------------------
  // Real-time overrides (popup)
  // --------------------------------------------------------------------

  function handleSetSpeed(payload) {
    const rate = parseRate(payload && payload.value);
    if (rate === null) return { ok: false, error: 'INVALID_SPEED' };

    const player = getPlayer();
    const id = player && getVideoId(player);
    if (!player || !id) return { ok: false, error: 'PLAYER_NOT_FOUND' };

    state.videoId = id;
    state.speedDone = true; // the manual choice wins for this video
    state.manualSpeed = true;
    state.targetSpeed = rate;
    setRate(player, rate);
    const video = getPlayerVideo(player);
    const appliedSpeed = (video && readVideoRate(video)) ?? getCurrentSpeed(player) ?? rate;
    return { ok: true, mode: 'youtube', speed: appliedSpeed };
  }

  function handleSetQuality(payload) {
    const requested = payload && payload.value;
    if (typeof requested !== 'string' || !QUALITY_LEVELS.includes(requested)) {
      return { ok: false, error: 'INVALID_QUALITY' };
    }

    const player = getPlayer();
    const id = player && getVideoId(player);
    if (!player || !id) return { ok: false, error: 'PLAYER_NOT_FOUND' };

    const available = safe(() => player.getAvailableQualityLevels(), []);
    if (!available.length) return { ok: false, error: 'QUALITY_LIST_UNAVAILABLE' };

    const chosen = pickQuality(requested, available);
    if (!chosen) return { ok: false, error: 'NO_SUITABLE_QUALITY' };

    state.videoId = id;
    state.qualityDone = true; // the manual choice wins for this video
    state.manualQuality = true;
    state.requestedQuality = chosen;
    setQuality(player, chosen);
    return {
      ok: true,
      mode: 'youtube',
      requested,
      applied: chosen,
      fellBack: chosen !== requested,
    };
  }

  function handleGetState() {
    const player = getPlayer();
    const videoId = player && getVideoId(player);
    if (!player || !videoId) return { ok: true, mode: 'youtube', playerFound: false };

    return {
      ok: true,
      mode: 'youtube',
      playerFound: true,
      videoId,
      speed: getCurrentSpeed(player),
      quality: safe(() => player.getPlaybackQuality(), null),
      availableQualities: safe(() => player.getAvailableQualityLevels(), []).filter((q) =>
        QUALITY_LEVELS.includes(q)
      ),
      isMusic: detectMusic(player),
      settings: state.settings,
    };
  }

  // --------------------------------------------------------------------
  // Messaging with content.js
  // --------------------------------------------------------------------

  function postToContent(type, requestId, payload) {
    window.postMessage(
      { source: MSG_FROM_PAGE, type, requestId, payload },
      window.location.origin
    );
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.source !== MSG_FROM_CONTENT) return;

    switch (msg.type) {
      case 'INIT':
        receiveSettings(msg.payload, false);
        break;
      case 'SETTINGS_UPDATED':
        receiveSettings(msg.payload, true);
        break;
      case 'SET_SPEED':
        postToContent('RESPONSE', msg.requestId, handleSetSpeed(msg.payload));
        break;
      case 'SET_QUALITY':
        postToContent('RESPONSE', msg.requestId, handleSetQuality(msg.payload));
        break;
      case 'GET_STATE':
        postToContent('RESPONSE', msg.requestId, handleGetState());
        break;
      default:
        break;
    }
  });

  // --------------------------------------------------------------------
  // YouTube SPA navigation and media events
  // --------------------------------------------------------------------

  // Capture phase so we see these events wherever YouTube dispatches them.
  window.addEventListener(
    'yt-navigate-finish',
    () => {
      clearTimeout(state.navTimer);
      state.navTimer = null;
      onVideoContext();
      // Only schedule the fallback check on video routes when player data lagged.
      if (isVideoPage() && !document.hidden) {
        const player = getPlayer();
        const id = player && getVideoId(player);
        if (!id || id !== state.videoId) {
          state.navTimer = setTimeout(() => {
            state.navTimer = null;
            onVideoContext();
          }, 400);
        }
      }
    },
    true
  );
  window.addEventListener('yt-page-data-updated', () => onVideoContext(), true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.pendingVisibleApply) {
      onVideoContext();
    }
  });

  installPlaybackRateGuard();

  // Yield to explicit user speed changes inside YouTube's own player UI or shortcuts.
  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted || state.targetSpeed === null) return;
      if (!state.player || !(event.target instanceof Node) || !state.player.contains(event.target)) {
        return;
      }
      const item = event.target.closest && event.target.closest('.ytp-menuitem');
      if (!item || !item.closest('.ytp-settings-menu')) return;
      const labelEl = item.querySelector('.ytp-menuitem-label');
      const label = (labelEl ? labelEl.textContent : '').trim();
      if (/^(normal|custom|\d+(?:\.\d+)?x?)$/i.test(label)) {
        state.targetSpeed = null;
        state.manualSpeed = true;
        state.speedDone = true;
      }
    },
    true
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (!event.isTrusted || state.targetSpeed === null || !event.shiftKey) return;
      if (event.key !== '<' && event.key !== '>') return;
      const target = event.target;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      state.targetSpeed = null;
      state.manualSpeed = true;
      state.speedDone = true;
    },
    true
  );

  // Media events do not bubble. Also covers the first full page load, which
  // fires no navigation event.
  const onMediaContextEvent = (event) => {
    if (!event.target || event.target.tagName !== 'VIDEO') return;
    enforceVideoSpeed(event.target);
    onVideoContext({ fromPlayback: event.type === 'playing' });
  };
  document.addEventListener('loadedmetadata', onMediaContextEvent, true);
  document.addEventListener('canplay', onMediaContextEvent, true);
  document.addEventListener('playing', onMediaContextEvent, true);

  const onMediaSpeedEvent = (event) => {
    if (!event.target || event.target.tagName !== 'VIDEO') return;
    enforceVideoSpeed(event.target, event.type === 'ratechange');
    if (IS_EMBED && event.type === 'play') {
      onVideoContext({ fromPlayback: true });
    }
  };
  document.addEventListener('loadeddata', onMediaSpeedEvent, true);
  document.addEventListener('play', onMediaSpeedEvent, true);
  document.addEventListener('seeked', onMediaSpeedEvent, true);
  document.addEventListener('ratechange', onMediaSpeedEvent, true);

  // Tell content.js we are alive so it (re)sends the settings.
  postToContent('READY', null, null);
})();
