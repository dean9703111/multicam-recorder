// 監看區上的構圖輔助（server/public/guide.js）：輔助框的大小，和輔助線、中心線的位置
import assert from 'node:assert/strict';
import test from 'node:test';
import { GUIDE_EDGES, GUIDE_MIN_GAP, guideCenter, guideStyle, moveGuideEdge } from '../server/public/guide.js';

const LANDSCAPE = 16 / 9;
const PORTRAIT = 9 / 16;

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ''} 應該是 ${expected}，結果 ${actual}`);

test('the four guide lines start 10% in from every side, with the center lines in the middle of the frame', () => {
  assert.deepEqual(GUIDE_EDGES, { left: 0.1, right: 0.9, top: 0.1, bottom: 0.9 });
  assert.deepEqual(guideCenter(GUIDE_EDGES), { x: 0.5, y: 0.5 });
});

test('moving one line leaves the other three alone, and the center line stays halfway between the pair', () => {
  for (const [side, to, center] of [
    ['left', 0.3, { x: 0.6, y: 0.5 }],
    ['right', 0.5, { x: 0.3, y: 0.5 }],
    ['top', 0.4, { x: 0.5, y: 0.65 }],
    ['bottom', 0.7, { x: 0.5, y: 0.4 }],
  ]) {
    const moved = moveGuideEdge(GUIDE_EDGES, side, to);
    assert.deepEqual(moved, { ...GUIDE_EDGES, [side]: to }, `只有 ${side} 要動`);
    near(guideCenter(moved).x, center.x, `${side}：直的中心線`);
    near(guideCenter(moved).y, center.y, `${side}：橫的中心線`);
  }
});

test('a line stops at the edge of the frame and never crosses the line on the other side', () => {
  assert.equal(moveGuideEdge(GUIDE_EDGES, 'left', -2).left, 0);
  assert.equal(moveGuideEdge(GUIDE_EDGES, 'right', 2).right, 1);
  assert.equal(moveGuideEdge(GUIDE_EDGES, 'top', -2).top, 0);
  assert.equal(moveGuideEdge(GUIDE_EDGES, 'bottom', 2).bottom, 1);
  near(moveGuideEdge(GUIDE_EDGES, 'left', 2).left, 0.9 - GUIDE_MIN_GAP);
  near(moveGuideEdge(GUIDE_EDGES, 'right', -2).right, 0.1 + GUIDE_MIN_GAP);
  near(moveGuideEdge(GUIDE_EDGES, 'top', 2).top, 0.9 - GUIDE_MIN_GAP);
  near(moveGuideEdge(GUIDE_EDGES, 'bottom', -2).bottom, 0.1 + GUIDE_MIN_GAP);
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
