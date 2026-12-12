// 拍照：單張（可以倒數幾秒）和連拍（例如每 0.1 秒一張、連續 5 秒，共 50 張），每台手機在同一個電腦時間拍。
// 這裡只放算時間、檢查設定、取檔名這些純計算，送指令和收照片在 server.ts，測試在 tools/photo.test.mjs。

import type { PhotoMode } from './protocol.ts';

export const PHOTO_MODES: PhotoMode[] = ['single', 'burst'];
export const PHOTO_COUNTDOWNS = [0, 3, 5, 10]; // 倒數幾秒才拍
export const BURST_INTERVALS = [100, 200, 500, 1000]; // 連拍間隔（毫秒）
export const BURST_SECONDS = [1, 2, 3, 5, 10]; // 連拍持續幾秒
export const MAX_PHOTOS = 100; // 一次連拍最多幾張（10 秒 × 每 0.1 秒）
// 手機要先把相機切到拍照模式，比錄影多留一點時間，每台才來得及在同一個時間點開始倒數
export const PHOTO_START_DELAY_MS = 1500;
// 連拍要跟得上每 0.1 秒一張，照片最大 1080p；單張照錄影規格的解析度
export const BURST_MAX_SIZE = { width: 1920, height: 1080 };
// 手機拍完要回報 photoDone；最後一張的預定時間過了這麼久還沒回報，就當成沒拍到（手機連回來照樣會補傳）
export const PHOTO_REPORT_GRACE_MS = 60_000;

export interface PhotoSettings {
  photoMode: PhotoMode;
  photoCountdown: number; // 秒
  burstIntervalMs: number;
  burstSeconds: number;
  photoFlash: boolean; // 倒數時閃手機的手電筒提醒（手機沒有閃光燈時只顯示螢幕上的倒數）
}

export const DEFAULT_PHOTO_SETTINGS: PhotoSettings = {
  photoMode: 'single',
  photoCountdown: 5,
  burstIntervalMs: 100,
  burstSeconds: 5,
  photoFlash: true,
};

// 這次要拍幾張、間隔多久
export interface PhotoPlan {
  mode: PhotoMode;
  countdownSec: number;
  count: number;
  intervalMs: number; // 單張時是 0
  flash: boolean;
}

export function photoPlan(s: PhotoSettings): PhotoPlan {
  const burst = s.photoMode === 'burst';
  return {
    mode: s.photoMode,
    countdownSec: s.photoCountdown,
    count: burst ? Math.min(MAX_PHOTOS, Math.round((s.burstSeconds * 1000) / s.burstIntervalMs)) : 1,
    intervalMs: burst ? s.burstIntervalMs : 0,
    flash: s.photoFlash,
  };
}

// 第一張的時間：startAt 開始倒數，倒數完拍第一張
export const firstShotAt = (startAt: number, plan: Pick<PhotoPlan, 'countdownSec'>): number => startAt + plan.countdownSec * 1000;

// 每一張預定的拍攝時間（電腦時間，毫秒）
export function shotTimes(startAt: number, plan: Pick<PhotoPlan, 'countdownSec' | 'count' | 'intervalMs'>): number[] {
  const first = firstShotAt(startAt, plan);
  return Array.from({ length: plan.count }, (_, i) => first + i * plan.intervalMs);
}

// 等手機回報 photoDone 的期限：最後一張的預定時間再加一分鐘
export const reportDeadline = (captureAt: number, count: number, intervalMs: number): number =>
  captureAt + (count - 1) * intervalMs + PHOTO_REPORT_GRACE_MS;

// 照片大小的上限：單張照錄影規格，連拍不超過 1080p
export function photoSize(mode: PhotoMode, video: { width: number; height: number }): { width: number; height: number } {
  if (mode !== 'burst' || video.height <= BURST_MAX_SIZE.height) return { width: video.width, height: video.height };
  return { ...BURST_MAX_SIZE };
}

// 檢查 /api/settings 送來的拍照設定。回傳要改的欄位；不合規時回傳錯誤（i18n.ts 的鍵和參數），一個欄位都不改。
export function checkPhotoSettings(body: Record<string, unknown>): { patch: Partial<PhotoSettings>; error?: { key: string; params: Record<string, string> } } {
  const patch: Partial<PhotoSettings> = {};
  const bad = (field: string, options: (string | number)[]) => ({ patch: {}, error: { key: 'settings.badPhoto', params: { field, options: options.join(' / ') } } });
  if (body.photoMode !== undefined) {
    if (!PHOTO_MODES.includes(body.photoMode as PhotoMode)) return bad('photoMode', PHOTO_MODES);
    patch.photoMode = body.photoMode as PhotoMode;
  }
  if (body.photoCountdown !== undefined) {
    if (!PHOTO_COUNTDOWNS.includes(body.photoCountdown as number)) return bad('photoCountdown', PHOTO_COUNTDOWNS);
    patch.photoCountdown = body.photoCountdown as number;
  }
  if (body.burstIntervalMs !== undefined) {
    if (!BURST_INTERVALS.includes(body.burstIntervalMs as number)) return bad('burstIntervalMs', BURST_INTERVALS);
    patch.burstIntervalMs = body.burstIntervalMs as number;
  }
  if (body.burstSeconds !== undefined) {
    if (!BURST_SECONDS.includes(body.burstSeconds as number)) return bad('burstSeconds', BURST_SECONDS);
    patch.burstSeconds = body.burstSeconds as number;
  }
  if (body.photoFlash !== undefined) {
    if (typeof body.photoFlash !== 'boolean') return bad('photoFlash', ['true', 'false']);
    patch.photoFlash = body.photoFlash;
  }
  return { patch };
}

// 檔名：單張是 <時間>_<手機>.jpg；連拍放在 <時間>_<手機>_burst 資料夾裡，每張是 <資料夾名稱>_001.jpg（從 1 開始、補滿 3 位數），
// 照片從資料夾裡拿出來放在一起也不會撞名
export const singleBase = (stamp: string, device: string): string => `${stamp}_${device}`;
export const burstFolderBase = (stamp: string, device: string): string => `${stamp}_${device}_burst`;
export const burstFileName = (folder: string, index: number): string => `${folder}_${String(index + 1).padStart(3, '0')}.jpg`;

// 一組照片的狀態：capturing 倒數或拍攝中（手機還沒回報拍完）、uploading 拍完了還在傳、ready 都傳到了、failed 沒拍成
export type PhotoState = 'capturing' | 'uploading' | 'ready' | 'failed';

// 手機回報拍了幾張（taken）和電腦收到幾張（received）決定狀態。照片和 photoDone 走不同的連線，誰先到都有可能：
// 還沒回報時維持原狀（照片先到的話照樣收下）；回報過了就看收齊了沒，連「沒回報」造成的失敗也會恢復
export function settledState(current: PhotoState, taken: number | undefined, received: number): PhotoState {
  if (taken === undefined) return current;
  if (taken === 0) return 'failed';
  return received >= taken ? 'ready' : 'uploading';
}

// 看 JPEG 的開頭（SOI），擋下明顯不是照片的上傳。不看結尾：有些手機會在 JPEG 後面補零或附加資料
export const looksLikeJpeg = (b: Uint8Array): boolean => b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
