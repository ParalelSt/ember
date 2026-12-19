/** Data saver: downloads and the auto cache fetch YouTube's ~70 kbps Opus
 *  (itag 250) instead of the full copy (m4a AAC, ~130 kbps), about half the
 *  size on the device. Off by default; with it off every request is exactly
 *  what it always was.
 *
 *  The host keeps the small copy as its own file (`<videoId>.low.<ext>`,
 *  player.py QUALITY_FORMATS) and serves it for `?quality=low` on
 *  `/api/youtube/stream/<id>`, falling back to the full copy when it cannot
 *  get one. Uploads and other sources have one copy only: their URLs are
 *  left alone. Files already on the device keep playing whatever they are.
 *
 *  Opus in WebM does not play everywhere: not in the iPhone app (AVPlayer)
 *  or Safari, and not in the desktop app's own engine. There the setting is
 *  not offered and never applies (`dataSaverSupported`). The Android app
 *  applies it natively (DataSaver.kt), to what it streams as well, since its
 *  cache keeps what it plays. */

export const DATA_SAVER_PARAM = 'quality';
export const DATA_SAVER_VALUE = 'low';

const YOUTUBE_STREAM = /\/api\/youtube\/stream\/[A-Za-z0-9_-]{11}(?:[?#]|$)/;

/** The stream URL asking for the Data saver copy when `on`, else unchanged. */
export function withDataSaver(url: string, on: boolean): string {
  if (!on || !YOUTUBE_STREAM.test(url)) return url;
  const hash = url.indexOf('#');
  const base = hash < 0 ? url : url.slice(0, hash);
  const tail = hash < 0 ? '' : url.slice(hash);
  if (new RegExp(`[?&]${DATA_SAVER_PARAM}=`).test(base)) return url;
  return `${base}${base.includes('?') ? '&' : '?'}${DATA_SAVER_PARAM}=${DATA_SAVER_VALUE}${tail}`;
}

export interface DataSaverEnv {
  /** detectShell(). */
  shell: 'web' | 'capacitor' | 'tauri';
  /** nativePlatform(): the Capacitor app's OS, null elsewhere. */
  platform: 'ios' | 'android' | null;
  /** Safari or any other Apple WebKit browser (every iPhone browser). */
  appleWebKit: boolean;
  /** audio.canPlayType('audio/webm; codecs="opus"') is not empty. */
  canPlayOpus: boolean;
}

/** Whether this device can play the Data saver copy. */
export function dataSaverSupported(env: DataSaverEnv): boolean {
  if (env.platform === 'ios') return false;
  if (env.platform === 'android') return true;
  if (env.shell !== 'web') return false;
  return !env.appleWebKit && env.canPlayOpus;
}

/** The running page's environment, for `dataSaverSupported`. */
export function currentDataSaverEnv(): DataSaverEnv {
  if (typeof window === 'undefined') return { shell: 'web', platform: null, appleWebKit: false, canPlayOpus: false };
  const w = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
  };
  const native = w.Capacitor?.isNativePlatform?.() === true;
  const p = native ? w.Capacitor?.getPlatform?.() : null;
  const ua = navigator.userAgent ?? '';
  const appleWebKit = /AppleWebKit/.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|Android/.test(ua)
    || /iPhone|iPad|iPod/.test(ua);
  let canPlayOpus = false;
  try {
    canPlayOpus = document.createElement('audio').canPlayType('audio/webm; codecs="opus"') !== '';
  } catch {
    canPlayOpus = false;
  }
  return {
    shell: native ? 'capacitor' : w.__TAURI__ || w.__TAURI_INTERNALS__ ? 'tauri' : 'web',
    platform: p === 'ios' || p === 'android' ? p : null,
    appleWebKit,
    canPlayOpus,
  };
}

/** The setting as it applies on this device: on only when chosen and
 *  supported here. */
export function dataSaverActive(chosen: boolean, env: DataSaverEnv = currentDataSaverEnv()): boolean {
  return chosen && dataSaverSupported(env);
}
