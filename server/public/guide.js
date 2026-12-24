// 監看區上的構圖輔助（純函式，不碰畫面）：控制台用，tools/guide.test.mjs 直接測這裡
// - 構圖輔助框：9:16、4:5、1:1 的裁切範圍
// - 輔助線：上下左右各一條，四條都可以在控制台上單獨拖（每台各自記）
// - 中心線：一直一橫，永遠在左右兩條、上下兩條的正中間，不能拖，用來看主角有沒有落在中間
// 手機 App 的 GuideLines.kt 只畫上下 10% 的橫線和畫面正中間的直線，不會跟著控制台上拖的位置

export const GUIDE_RATIO = { '9:16': 9 / 16, '4:5': 4 / 5, '1:1': 1 };

// 構圖輔助框的大小：比畫面窄的框貼齊上下、比畫面寬的貼齊左右，和畫面同比例就不用畫
export function guideStyle(guide, frameRatio) {
  const r = GUIDE_RATIO[guide];
  if (!r || Math.abs(r - frameRatio) < 0.01) return null;
  return r < frameRatio ? { width: `${(r / frameRatio) * 100}%` } : { height: `${(frameRatio / r) * 100}%` };
}

// 還沒拖過的位置：離四邊各 10%。left、right 是離左緣、top、bottom 是離上緣的距離，都是佔畫面寬、高的比例
export const GUIDE_EDGES = { left: 0.1, right: 0.9, top: 0.1, bottom: 0.9 };
// 左右（或上下）兩條至少隔這麼遠，不會疊在一起或交叉
export const GUIDE_MIN_GAP = 0.05;

const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

// 把一條線拖到新的位置，其他三條不動；停在畫面的邊，或離對面那條 GUIDE_MIN_GAP 的地方
export function moveGuideEdge(edges, side, to) {
  const other = edges[OPPOSITE[side]];
  const [min, max] = side === 'left' || side === 'top' ? [0, other - GUIDE_MIN_GAP] : [other + GUIDE_MIN_GAP, 1];
  return { ...edges, [side]: Math.round(Math.min(max, Math.max(min, to)) * 10000) / 10000 };
}

// 中心線的位置：左右兩條的正中間（x）、上下兩條的正中間（y）
export function guideCenter({ left, right, top, bottom }) {
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}
