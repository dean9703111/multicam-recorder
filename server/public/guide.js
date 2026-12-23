// 監看區上的構圖輔助（純函式，不碰畫面）：控制台用，tools/guide.test.mjs 直接測這裡
// - 構圖輔助框：9:16、4:5、1:1 的裁切範圍
// - 輔助線：上下各離邊 10% 一條橫線、正中間一條直線，半透明。手機 App 的 GuideLines.kt 畫在同樣的位置
// - 左右位移：控制台上可以把輔助框和中間的直線一起往左右拖（每台各自記），手機螢幕上的還是在正中間

export const GUIDE_RATIO = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1 };

// 構圖輔助框的大小：比畫面窄的框貼齊上下、比畫面寬的貼齊左右，和畫面同比例就不用畫
export function guideStyle(guide, frameRatio) {
  const r = GUIDE_RATIO[guide];
  if (!r || Math.abs(r - frameRatio) < 0.01) return null;
  return r < frameRatio ? { width: `${(r / frameRatio) * 100}%` } : { height: `${(frameRatio / r) * 100}%` };
}

// 輔助線離上下邊各 10%（以畫面高度算，直拿、橫拿都一樣），直線在寬度的正中間
export const GUIDE_LINE_INSET = 0.1;

// 輔助線的位置（百分比）：horizontal 是離上緣的距離，vertical 是離左緣的距離。關掉時沒有線。
// shift 是往右移了多少（畫面寬度的比例），只移中間的直線，上下兩條橫線標的是畫面的邊，不動
export function guideLines(on, shift = 0) {
  if (!on) return { horizontal: [], vertical: [] };
  return { horizontal: [GUIDE_LINE_INSET * 100, (1 - GUIDE_LINE_INSET) * 100], vertical: [50 + shift * 100] };
}

// 沒有左右邊的框可以拖時（不顯示輔助框，或框和畫面一樣寬），中間的直線最多離正中間 40%
export const GUIDE_SHIFT_FREE = 0.4;
// 位移小於這個就當成正中間，拖回中間時會吸過去
export const GUIDE_SHIFT_SNAP = 0.012;

// 最多能往左右移多少：有左右邊的框移到貼齊畫面的邊為止
export function guideShiftLimit(guide, frameRatio) {
  const r = GUIDE_RATIO[guide];
  return r && r < frameRatio - 0.01 ? (1 - r / frameRatio) / 2 : GUIDE_SHIFT_FREE;
}

// 把位移收在能移的範圍內（換了輔助框、手機轉向後，存著的位移可能超過），靠近正中間的吸回 0
export function clampGuideShift(shift, guide, frameRatio) {
  if (!Number.isFinite(shift) || Math.abs(shift) < GUIDE_SHIFT_SNAP) return 0;
  const limit = guideShiftLimit(guide, frameRatio);
  return Math.round(Math.min(limit, Math.max(-limit, shift)) * 10000) / 10000;
}
