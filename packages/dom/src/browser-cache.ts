import os from 'node:os';
import path from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;

const FFMPEG_BUILD = 'b6.1.1';
const FFMPEG_SHA256: Readonly<Record<string, string>> = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'linux-x64': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'linux-arm64': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
};

/** Return the directory where browser engines cache downloaded browsers and tools: `E2E_BROWSERS_PATH`, or the system cache directory. */
export function browserCacheDirectory(env: Env): string {
  const configured = env['E2E_BROWSERS_PATH'];
  if (configured) return path.resolve(configured);
  if (process.platform === 'win32') return path.join(env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local'), 'e2e', 'browsers');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'e2e', 'browsers');
  return path.join(env['XDG_CACHE_HOME'] || path.join(os.homedir(), '.cache'), 'e2e', 'browsers');
}

/** Where to download a pinned ffmpeg build, and the SHA-256 of the download. */
export interface FfmpegDownload {
  readonly url: string;
  readonly sha256: string;
}

/** The ffmpeg build that browser engines pin for video recording on this host. */
export interface PinnedFfmpeg {
  readonly executable: string;
  readonly platform: string;
  readonly download: FfmpegDownload | undefined;
}

/** Locate the cached ffmpeg build that browser engines pin for video recording, and where to download it when one is pinned for this host. */
export function pinnedFfmpeg(env: Env): PinnedFfmpeg {
  const platform = process.platform === 'win32' ? 'win32-x64' : `${process.platform}-${process.arch}`;
  const sha256 = FFMPEG_SHA256[platform];
  return {
    executable: path.join(browserCacheDirectory(env), `ffmpeg-${FFMPEG_BUILD}`, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    platform,
    download: sha256 === undefined ? undefined : { url: `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_BUILD}/ffmpeg-${platform}.gz`, sha256 },
  };
}
