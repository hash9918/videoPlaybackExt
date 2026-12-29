/**
 * content.js: injected ON DEMAND into non-YouTube tabs (passive mode).
 *
 * There is no static registration for this file in manifest.json. The popup
 * injects it with chrome.scripting.executeScript when it opens, which is
 * allowed by the "activeTab" permission because opening the popup counts as
 * the user invoking the extension. Injecting it more than once is safe.
 *
 * Behaviour
 *   - Does nothing until the popup sends SET_SPEED: no observers, no
 *     listeners beyond chrome.runtime.onMessage.
 *   - SET_SPEED applies the speed to every <video> in this frame, then
 *     starts a lightweight MutationObserver so videos added later in the
 *     same tab pick it up. The state lives in memory, so a full page reload
 *     returns the page to its native speed.
 *   - Rate guard: some sites reset playbackRate right after a video loads or
 *     starts playing. For a short window after load, loadstart, play or our
 *     own change, a reset is corrected, at most 3 times per video. After
 *     that the site's own speed controls are left alone.
 *   - Injected into all frames when the extension may access them, so
 *     embedded players are handled by their own copy of this script.
 *     Cross-origin frames need the optional "all sites" access (popup
 *     offers it when a page looks like it has embedded players).
 *
 * YouTube (www.youtube.com) is handled by youtube_bridge.js and
 * youtube_inject.js, not by this file.
 *
 * Messages accepted from the popup (chrome.tabs.sendMessage):
 *   { type: 'SET_SPEED', value: <number 0.0625..16> }
 *   { type: 'GET_STATE' }
 *   { type: 'SET_QUALITY' }   -> always answers QUALITY_NOT_SUPPORTED
 */
(() => {
  'use strict';

  // Guard against the on-demand script being evaluated twice in one frame.
  if (window.__vscContentLoaded) return;
  window.__vscContentLoaded = true;

  // --------------------------------------------------------------------
  // Constants and helpers
  // --------------------------------------------------------------------

  const MIN_RATE = 0.0625; // Chrome's HTML5 playbackRate limits
  const MAX_RATE = 16;

  const GUARD_WINDOW_MS = 1500;
  const MAX_GUARD_FIXES = 3;

  const IS_TOP_FRAME = window === window.top;

  /** Returns a valid playback rate as a number, or null. */
  function parseRate(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= MIN_RATE && n <= MAX_RATE ? n : null;
  }

  /**
   * Replies to the popup with the "first response wins" rule in mind:
   * tabs.sendMessage hits every frame, and only the first sendResponse is
   * delivered. So:
   *   - a frame that has videos answers immediately;
   *   - the top frame answers after a short delay when it has none, giving
   *     iframes with videos a chance to answer first;
   *   - sub-frames without videos stay silent.
   * Returns true when the message channel must stay open (async reply).
   */
  function reply(sendResponse, payload, hasVideos) {
    if (hasVideos) {
      sendResponse(payload);
      return false;
    }
    if (IS_TOP_FRAME) {
      setTimeout(() => sendResponse(payload), 200);
      return true;
    }
    return false;
  }

  // --------------------------------------------------------------------
  // Passive mode
  // --------------------------------------------------------------------

  const passive = {
    targetSpeed: null, // null = popup has not triggered this frame yet
    observer: null,
  };

  // Per-video rate-guard state: { until: <timestamp>, fixes: <count> }
  const guards = new WeakMap();
  const watchedRoots = new WeakSet();

  function watchRoot(root) {
    if (!passive.observer || !root || watchedRoots.has(root)) return;
    const observeTarget = root === document ? document.documentElement : root;
    if (!observeTarget) return;
    watchedRoots.add(root);
    passive.observer.observe(observeTarget, {
      childList: true,
      subtree: true,
    });
    // Media events do not bubble (and inside a ShadowRoot are non-composed),
    // so listen in the capture phase on each root.
    root.addEventListener('loadedmetadata', onMediaLoaded, true);
    root.addEventListener('loadstart', onMediaRestart, true);
    root.addEventListener('play', onMediaRestart, true);
    root.addEventListener('ratechange', onRateChange, true);
  }

  function forEachShadowRoot(root, callback) {
    const start = root === document ? document.documentElement : root;
    if (!start) return;
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
    let node = start;
    while (node) {
      if (node.shadowRoot) callback(node.shadowRoot);
      node = walker.nextNode();
    }
  }

  function collectFromRoot(root, videos, watch) {
    if (watch) watchRoot(root);
    const found =
      typeof root.getElementsByTagName === 'function'
        ? root.getElementsByTagName('video')
        : root.querySelectorAll('video');
    for (let i = 0; i < found.length; i += 1) {
      videos.push(found[i]);
    }
    forEachShadowRoot(root, (shadowRoot) => {
      collectFromRoot(shadowRoot, videos, watch);
    });
  }

  function collectVideos(watch = false) {
    const videos = [];
    collectFromRoot(document, videos, watch);
    return videos;
  }

  function countIframes(root = document) {
    let total =
      typeof root.getElementsByTagName === 'function'
        ? root.getElementsByTagName('iframe').length
        : root.querySelectorAll('iframe').length;
    forEachShadowRoot(root, (shadowRoot) => {
      total += countIframes(shadowRoot);
    });
    return total;
  }

  function armGuard(video) {
    guards.set(video, { until: Date.now() + GUARD_WINDOW_MS, fixes: 0 });
  }

  function applySpeedToVideo(video, rate) {
    armGuard(video);
    try {
      // defaultPlaybackRate survives the "load" algorithm that runs when a
      // site swaps the video's src (which would otherwise reset the rate).
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    } catch (_) {
      /* some media elements may reject changes; ignore */
    }
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'SVG', 'PATH']);

  function handleAddedElement(el) {
    if (SKIP_TAGS.has(el.tagName)) return;
    if (el.tagName === 'VIDEO') {
      applySpeedToVideo(el, passive.targetSpeed);
    }
    if (el.shadowRoot) {
      const shadowVideos = [];
      collectFromRoot(el.shadowRoot, shadowVideos, true);
      shadowVideos.forEach((v) => applySpeedToVideo(v, passive.targetSpeed));
    }
    if (el.firstElementChild) {
      const videos = el.getElementsByTagName('video');
      for (let i = 0; i < videos.length; i += 1) {
        applySpeedToVideo(videos[i], passive.targetSpeed);
      }
      forEachShadowRoot(el, (shadowRoot) => {
        if (shadowRoot === el.shadowRoot) return;
        const nested = [];
        collectFromRoot(shadowRoot, nested, true);
        nested.forEach((v) => applySpeedToVideo(v, passive.targetSpeed));
      });
    }
  }

  /** Only inspects nodes that were actually added, never rescans the page. */
  function onNodesAdded(mutations) {
    if (passive.targetSpeed === null) return;
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        handleAddedElement(node);
      }
    }
  }

  const isVideoEvent = (event) => event.target && event.target.tagName === 'VIDEO';

  /** New media was loaded into a video: apply the speed again. */
  function onMediaLoaded(event) {
    if (passive.targetSpeed !== null && isVideoEvent(event)) {
      applySpeedToVideo(event.target, passive.targetSpeed);
    }
  }

  /** Playback is (re)starting: open the guard window without forcing a rate. */
  function onMediaRestart(event) {
    if (passive.targetSpeed !== null && isVideoEvent(event)) {
      armGuard(event.target);
    }
  }

  /** Corrects a site resetting the rate shortly after load or play. */
  function onRateChange(event) {
    if (passive.targetSpeed === null || !isVideoEvent(event)) return;
    const video = event.target;
    if (Math.abs(video.playbackRate - passive.targetSpeed) < 0.001) return;

    const guard = guards.get(video);
    if (!guard || Date.now() > guard.until || guard.fixes >= MAX_GUARD_FIXES) return;

    guard.fixes += 1;
    try {
      video.playbackRate = passive.targetSpeed;
    } catch (_) {
      /* ignore */
    }
  }

  /** Applies the speed to current videos and arms the observer. */
  function applyPassiveSpeed(rate) {
    passive.targetSpeed = rate;
    if (!passive.observer) {
      passive.observer = new MutationObserver(onNodesAdded);
    }
    const videos = collectVideos(true);
    videos.forEach((v) => applySpeedToVideo(v, rate));
    return videos.length;
  }

  function handleMessage(msg, sendResponse) {
    switch (msg.type) {
      case 'SET_SPEED': {
        const rate = parseRate(msg.value);
        if (rate === null) {
          return reply(sendResponse, { ok: false, error: 'INVALID_SPEED' }, false);
        }
        const count = applyPassiveSpeed(rate);
        return reply(
          sendResponse,
          { ok: true, mode: 'passive', speed: rate, videoCount: count },
          count > 0
        );
      }

      case 'GET_STATE': {
        const videos = collectVideos(passive.targetSpeed !== null);
        return reply(
          sendResponse,
          {
            ok: true,
            mode: 'passive',
            videoCount: videos.length,
            iframeCount: countIframes(),
            speed: videos.length ? videos[0].playbackRate : null,
            active: passive.targetSpeed !== null,
          },
          videos.length > 0
        );
      }

      case 'SET_QUALITY':
        // Quality control relies on YouTube's player API, so it is YouTube-only.
        return reply(sendResponse, { ok: false, error: 'QUALITY_NOT_SUPPORTED' }, false);

      default:
        return false;
    }
  }

  // The ONLY thing registered when the script loads.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    return handleMessage(msg, sendResponse);
  });
})();
