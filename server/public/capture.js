// 錄影和拍照的規則（純函式，不碰畫面）：控制台用，tools/capture.test.mjs 直接測這裡
// - 哪台手機現在能開始錄影、能拍照；頂列的按鈕全都按不了時，是不是因為手機正在拍照或錄影
// - 拍照進行到哪（準備、倒數、連拍、存檔）
// - 頂列拍照設定上的「閃光提醒」什麼時候顯示
// - 看連拍照片時，按鍵要換到第幾張

// 正在開始或正在錄的影片
export const isActive = (f) => f.state === 'starting' || f.state === 'recording';
// 正在倒數或拍攝（手機還沒回報拍完）
export const isCapturing = (e) => e.state === 'capturing';

const recordingOn = (d, files) => files.some((f) => f.deviceId === d.id && isActive(f));
const shootingOn = (d, photos) => photos.some((e) => e.deviceId === d.id && isCapturing(e));

// 這台手機現在能不能開始錄影：連著、相機開著、沒在錄影、沒在拍照
export function canRecordOn(d, files, photos) {
  return !!d.online && d.status.cameraReady !== false && !recordingOn(d, files) && !shootingOn(d, photos);
}

// 能不能拍照：同上，再加上 App 支援拍照
export function canPhotoOn(d, files, photos) {
  return canRecordOn(d, files, photos) && d.features.includes('photo');
}

// 頂列的「開始錄影」（action 'record'）或「拍照」（'photo'）每一台都做不到，是不是因為手機正在拍照或錄影：
// 'photo' 正在拍照、'recording' 正在錄影（只有拍照會因為這個按不了；錄影中再按開始錄影交給伺服器回報）。
// 快捷鍵按下去時直接用一則提醒說這個原因，不必每台列一次。還有手機能做、或是別的原因（沒有手機、相機沒開、App 太舊）
// 時回傳 null，交給伺服器回報是哪一台。
export function busyReason(action, devices, files, photos) {
  const online = devices.filter((d) => d.online);
  const can = action === 'photo' ? canPhotoOn : canRecordOn;
  if (online.some((d) => can(d, files, photos))) return null;
  if (online.some((d) => shootingOn(d, photos))) return 'photo';
  if (action === 'photo' && online.some((d) => recordingOn(d, files))) return 'recording';
  return null;
}

// 拍照進行到哪：還沒開始倒數、倒數剩幾秒、連拍到第幾張（照時間推算，手機實際拍到的以回報為準）、拍完等手機回報
export function photoPhase(e, t) {
  if (t < e.startAt) return { kind: 'preparing' };
  if (t < e.captureAt) return { kind: 'countdown', sec: Math.ceil((e.captureAt - t) / 1000) };
  const n = e.intervalMs ? Math.floor((t - e.captureAt) / e.intervalMs) + 1 : 1;
  if (e.mode === 'burst' && n <= e.count) return { kind: 'shooting', n, count: e.count };
  return { kind: 'saving', n: 1 };
}

// 頂列顯示的拍照進度：同一次按下的每台手機時間都一樣；分開按的看最早拍的那一組。沒有在拍照時是 null
export function photoStatus(entries, t) {
  const capturing = entries.filter(isCapturing);
  if (!capturing.length) return null;
  return photoPhase(capturing.reduce((a, b) => (b.captureAt < a.captureAt ? b : a)), t);
}

// 「閃光提醒」只在倒數時閃手電筒，不倒數就不會閃，頂列也不顯示這個標籤
export const flashCueOn = (settings) => !!settings.photoFlash && settings.photoCountdown > 0;

// 有開美顏（磨皮美白或瘦臉大眼其中一項）：頂列的拍照設定顯示「美顏」標籤
export const beautyOn = (settings) => settings.photoSkin > 0 || settings.photoShape > 0;

// 某一台手機拍照時，照片會不會美顏：有開美顏，手機的 App 也支援（舊版 App、沒有 ARM 程式庫的手機不支援）
export const beautyMissing = (settings, device) => beautyOn(settings) && device.features.includes('photo') && !device.features.includes('beauty');

// 看連拍照片時按鍵換張：← → 上一張、下一張，Home、End 第一張、最後一張。回傳要換到第幾張（從 0 算），
// 不是這幾個鍵、或已經在頭尾換不了時回傳 null
export function stepByKey(key, pos, count) {
  const next = { ArrowLeft: pos - 1, ArrowRight: pos + 1, Home: 0, End: count - 1 }[key];
  if (next === undefined || count < 1) return null;
  const clamped = Math.min(count - 1, Math.max(0, next));
  return clamped === pos ? null : clamped;
}
