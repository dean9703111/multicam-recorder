// 監看區上的構圖輔助（純函式，不碰畫面）：控制台用，tools/guide.test.mjs 直接測這裡
// - 構圖輔助框：9:16、4:5、1:1 的裁切範圍
// - 輔助線：上下各離邊 10% 一條橫線、正中間一條直線，半透明。手機 App 的 GuideLines.kt 畫在同樣的位置

export const GUIDE_RATIO = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1 };

// 構圖輔助框的大小：比畫面窄的框貼齊上下、比畫面寬的貼齊左右，和畫面同比例就不用畫
export function guideStyle(guide, frameRatio) {
  const r = GUIDE_RATIO[guide];
  if (!r || Math.abs(r - frameRatio) < 0.01) return null;
  return r < frameRatio ? { width: `${(r / frameRatio) * 100}%` } : { height: `${(frameRatio / r) * 100}%` };
}

// 輔助線離上下邊各 10%（以畫面高度算，直拿、橫拿都一樣），直線在寬度的正中間
export const GUIDE_LINE_INSET = 0.1;

// 輔助線的位置（百分比）：horizontal 是離上緣的距離，vertical 是離左緣的距離。關掉時沒有線
export function guideLines(on) {
  if (!on) return { horizontal: [], vertical: [] };
  return { horizontal: [GUIDE_LINE_INSET * 100, (1 - GUIDE_LINE_INSET) * 100], vertical: [50] };
}
