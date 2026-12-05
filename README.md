# Video Speed Controller

A lightweight Chrome extension (Manifest V3) to control HTML5 video playback speed on any website, with automatic speed and quality defaults on YouTube.

## Features

### YouTube Auto-Mode (`www.youtube.com` & YouTube Embeds)
- **Automatic speed & quality defaults**: Applies your saved playback speed (default `1.5x`) and video quality (default `1080p`) on page load, across YouTube SPA navigations, and inside embedded YouTube players (`/embed/*` on `www.youtube.com` and `www.youtube-nocookie.com`).
- **Speed limit override (no Premium required)**: Overrides YouTube's `2.0x` limit (free accounts) and `3.0x` limit (YouTube Premium), supporting presets up to `6.0x` (`3.5x`, `4.0x`, `5.0x`, `6.0x`) directly on the HTML5 player without YouTube snapping the speed back.
- **Smart music slowdown**: Detects music videos (via ` - Topic` artist channels, `musicVideoType`, or the `Music` category), plays them at `1.0x` automatically, and indicates music detection in the popup.
- **Quality fallback & availability**: Picks your target resolution if available, or falls back to the highest available resolution below it (`2160p` -> `1440p` -> `1080p` -> `720p` -> `480p` -> `360p` -> `240p` -> `144p`). Resolutions not offered by the active video are marked `(unavailable)` in the popup. Choosing **Auto** stops forcing a quality starting from the next video.
- **Ad-aware**: Avoids altering playback speed or quality while an ad is playing and applies your defaults once the main video starts.
- **Live overrides & synced settings**: Change speed or quality for the current video from the popup, or check **Also save as my YouTube default** to persist the choice. Toggles and defaults sync across browsers via `chrome.storage.sync` and update open YouTube tabs immediately.

### Manual Tab Control (All Other Sites)
- **On-demand injection**: No background script runs on non-YouTube pages (including `music.youtube.com`). Opening the popup injects the controller into the active tab only when needed.
- **Speed presets**: `0.5x`, `1.0x`, `1.25x`, `1.5x`, `1.75x`, `2.0x`, `2.5x`, `3.0x`, `3.5x`, `4.0x`, `5.0x`, and `6.0x`.
- **Dynamic video, Shadow DOM & rate-reset protection**: Watches for videos added dynamically (including inside open Shadow DOM roots) and guards against players that briefly reset `playbackRate` on load or play (up to 3 corrections within a 1.5s window per video). Speed state is per-tab in memory and resets on a full page reload.
- **Embedded players**: Injects into accessible iframes on the page. When a page contains cross-origin embedded players, the popup offers an optional **Allow all sites** button to grant `<all_urls>` access.

### Popup UI
- Context-aware header badge (**YouTube Auto-Mode**, **YouTube Embed**, or **Manual Tab Control**).
- Automatic light and dark theme based on system preference (`prefers-color-scheme`).

---

## Installation (Load Unpacked)

Requires **Chrome 111 or newer** (`minimum_chrome_version: "111"`).

1. Clone or download this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `video-speed-controller` folder.

---

## Architecture

| File | Role |
| --- | --- |
| `manifest.json` | Extension manifest (MV3), permissions, and static YouTube content script registration. |
| `content/youtube_inject.js` | `MAIN`-world script on `www.youtube.com` (`document_start`). Interacts directly with `#movie_player` APIs, handles SPA navigation events, smart music detection, and quality fallback. |
| `content/youtube_bridge.js` | `ISOLATED`-world script on `www.youtube.com` (`document_idle`). Syncs `chrome.storage.sync` settings and relays popup messages to `youtube_inject.js` via `window.postMessage`. |
| `content/content.js` | Passive controller injected on demand into non-YouTube `http(s)` tabs via `chrome.scripting.executeScript`. Applies speed to `<video>` elements and runs a scoped `MutationObserver` + rate guard only after `SET_SPEED`. |
| `popup/popup.html` | Popup markup (`320px` layout). |
| `popup/popup.css` | Light/dark styles using CSS custom properties. |
| `popup/popup.js` | Active tab detection, on-demand script injection, settings persistence, and live state sync with the active tab. |
| `icons/` | Extension icons (`16x16`, `48x48`, `128x128`). |

---

## Permissions & Storage

### Permissions
- `storage` — Persist user preferences.
- `activeTab` & `scripting` — Inject `content/content.js` on demand when the popup is opened on non-YouTube tabs.
- `host_permissions` (`*://www.youtube.com/*`, `*://www.youtube-nocookie.com/*`) — Enable automatic defaults on YouTube and embedded YouTube players without opening the popup.
- `optional_host_permissions` (`<all_urls>`) — Requested only if you click **Allow all sites** in the popup to control videos inside cross-origin iframes.

### Storage Keys
- `chrome.storage.sync`:
  - `autoYouTubeEnabled` (boolean, default `true`)
  - `smartMusicEnabled` (boolean, default `true`)
  - `defaultSpeed` (number, default `1.5`)
  - `defaultQuality` (string, default `'hd1080'`)
- `chrome.storage.local`:
  - `saveAsDefault` (boolean, default `false`) — Remembers the popup's *"Also save as my YouTube default"* checkbox state.

---

## Notes & Limitations
- **Audio above `4.0x`**: Chrome's HTML5 media pipeline mutes audio above `4.0x` (`5.0x`, `6.0x`); the popup displays a notice when playing above `4.0x`.
- **YouTube quality control** is only available on YouTube players (`www.youtube.com` and embedded YouTube iframes); other sites disable the quality dropdown.
- **Closed Shadow DOM**: In passive mode (`content/content.js`), open Shadow DOM `<video>` elements are supported, while closed shadow roots are not reachable from content scripts.
- **Restricted pages**: Chrome internal pages (`chrome://`) and the Chrome Web Store cannot be scripted by extensions.
