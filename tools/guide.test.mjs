// 監看區上的構圖輔助（server/public/guide.js）：輔助框的大小，和輔助線的位置
// 手機 App 那邊畫在同樣的位置，測試在 android/app/src/test/kotlin/dev/multicam/recorder/GuideLinesTest.kt
import assert from 'node:assert/strict';
import test from 'node:test';
import { GUIDE_LINE_INSET, GUIDE_SHIFT_FREE, clampGuideShift, guideLines, guideShiftLimit, guideStyle } from '../server/public/guide.js';

const LANDSCAPE = 16 / 9;
const PORTRAIT = 9 / 16;

test('guide lines sit 10% in from the top and bottom, with one line down the middle', () => {
  assert.equal(GUIDE_LINE_INSET, 0.1);
  const { horizontal, vertical } = guideLines(true);
  assert.deepEqual(horizontal, [10, 90], '上下各離邊 10%');
  assert.deepEqual(vertical, [50], '直線在正中間');
});

test('guide lines are measured from the frame itself, so they stay in place when the phone turns', () => {
  // 百分比是照監看區（直拿 9:16、橫拿 16:9）的寬高算的，不管怎麼拿都一樣
  const lines = guideLines(true);
  for (const ratio of [LANDSCAPE, PORTRAIT]) {
    const height = 900;
    const width = height * ratio;
    assert.deepEqual(
      lines.horizontal.map((y) => (y / 100) * height),
      [90, 810],
      `寬高比 ${ratio.toFixed(2)} 時，橫線在高度的 10% 和 90%`,
    );
    assert.deepEqual(
      lines.vertical.map((x) => (x / 100) * width),
      [width / 2],
      `寬高比 ${ratio.toFixed(2)} 時，直線在寬度的一半`,
    );
  }
});

test('turning guide lines off draws nothing, and an old server without the setting counts as off', () => {
  assert.deepEqual(guideLines(false), { horizontal: [], vertical: [] });
  assert.deepEqual(guideLines(undefined), { horizontal: [], vertical: [] });
});

test('the framing guide still fits the frame on both sides', () => {
  // 橫拿：比畫面窄的框貼齊上下，只給寬度
  assert.deepEqual(guideStyle('9:16', LANDSCAPE), { width: `${(9 / 16 / LANDSCAPE) * 100}%` });
  assert.deepEqual(guideStyle('1:1', LANDSCAPE), { width: `${(1 / LANDSCAPE) * 100}%` });
  // 直拿：比畫面寬的框貼齊左右，只給高度
  assert.deepEqual(guideStyle('1:1', PORTRAIT), { height: `${PORTRAIT * 100}%` });
  assert.deepEqual(guideStyle('4:5', PORTRAIT), { height: `${(PORTRAIT / (4 / 5)) * 100}%` });
  // 直拿的 9:16 就是整個畫面，不用畫；不顯示時也不用畫
  assert.equal(guideStyle('9:16', PORTRAIT), null);
  assert.equal(guideStyle('none', LANDSCAPE), null);
});

test('dragging the guide sideways moves the center line with it and leaves the top and bottom lines alone', () => {
  assert.deepEqual(guideLines(true, 0.1), { horizontal: [GUIDE_LINE_INSET * 100, (1 - GUIDE_LINE_INSET) * 100], vertical: [60] });
  assert.deepEqual(guideLines(true, -0.25).vertical, [25]);
  assert.deepEqual(guideLines(false, 0.1), { horizontal: [], vertical: [] });
});

test('a guide with left and right edges stops at the edge of the frame; with no such guide the center line stays within 40% of the middle', () => {
  // 橫拿的 9:16：框寬是畫面的 31.6%，移到底時框的邊剛好貼齊畫面的邊
  const width = 9 / 16 / LANDSCAPE;
  const limit = guideShiftLimit('9:16', LANDSCAPE);
  assert.ok(Math.abs(0.5 + limit + width / 2 - 1) < 1e-9, `移到最右邊時框的右邊應該貼齊畫面，結果在 ${0.5 + limit + width / 2}`);
  assert.ok(Math.abs(clampGuideShift(0.9, '9:16', LANDSCAPE) - limit) < 1e-4);
  assert.ok(Math.abs(clampGuideShift(-0.9, '9:16', LANDSCAPE) + limit) < 1e-4);
  assert.equal(clampGuideShift(0.2, '9:16', LANDSCAPE), 0.2);
  // 沒有左右邊可以拖的：不顯示輔助框、直拿的 9:16（就是整個畫面）、直拿時比畫面寬的框
  for (const [guide, ratio] of [['none', LANDSCAPE], ['9:16', PORTRAIT], ['1:1', PORTRAIT]]) {
    assert.equal(guideShiftLimit(guide, ratio), GUIDE_SHIFT_FREE, `${guide} 在 ${ratio.toFixed(2)} 的畫面`);
    assert.equal(clampGuideShift(0.9, guide, ratio), GUIDE_SHIFT_FREE);
  }
});

test('a shift close to the middle snaps back to the center, and a missing or broken value counts as centered', () => {
  assert.equal(clampGuideShift(0.008, '9:16', LANDSCAPE), 0);
  assert.equal(clampGuideShift(-0.008, 'none', LANDSCAPE), 0);
  assert.equal(clampGuideShift(undefined, '9:16', LANDSCAPE), 0); // 舊版的電腦沒有送
  assert.equal(clampGuideShift(null, '9:16', LANDSCAPE), 0); // 還沒開始拖
  assert.equal(clampGuideShift(NaN, '9:16', LANDSCAPE), 0);
});
