// 監看區上的構圖輔助（server/public/guide.js）：輔助框的大小，和輔助線的位置
// 手機 App 那邊畫在同樣的位置，測試在 android/app/src/test/kotlin/dev/multicam/recorder/GuideLinesTest.kt
import assert from 'node:assert/strict';
import test from 'node:test';
import { GUIDE_LINE_INSET, guideLines, guideStyle } from '../server/public/guide.js';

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
