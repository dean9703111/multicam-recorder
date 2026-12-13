// 控制台的錄影、拍照規則（server/public/capture.js）：哪台能錄、能拍，按不了時說什麼原因，拍照進度，閃光提醒標籤，看連拍時的按鍵
import assert from 'node:assert/strict';
import test from 'node:test';
import { beautyMissing, beautyOn, busyReason, canPhotoOn, canRecordOn, flashCueOn, photoPhase, photoStatus, stepByKey } from '../server/public/capture.js';

const phone = (id, extra = {}) => ({ id, online: true, status: { cameraReady: true }, features: ['photo'], ...extra });
const recording = (deviceId) => ({ deviceId, state: 'recording' });
const shooting = (deviceId, extra = {}) => ({ deviceId, state: 'capturing', startAt: 1000, captureAt: 4000, mode: 'single', count: 1, intervalMs: 0, ...extra });

test('a phone that is taking photos can neither start recording nor take another photo', () => {
  const a = phone('a');
  assert.equal(canRecordOn(a, [], []), true);
  assert.equal(canPhotoOn(a, [], []), true);
  assert.equal(canRecordOn(a, [], [shooting('a')]), false);
  assert.equal(canPhotoOn(a, [], [shooting('a')]), false);
  // 別台在拍照不影響這台；拍完（傳輸中、完成）的也不算
  assert.equal(canRecordOn(a, [], [shooting('b'), { ...shooting('a'), state: 'uploading' }]), true);
});

test('recording, an offline phone, a closed camera and an old app block what they should', () => {
  assert.equal(canPhotoOn(phone('a'), [recording('a')], []), false);
  assert.equal(canRecordOn(phone('a'), [{ deviceId: 'a', state: 'starting' }], []), false);
  assert.equal(canRecordOn(phone('a'), [{ deviceId: 'a', state: 'ready' }], []), true);
  assert.equal(canRecordOn(phone('a', { online: false }), [], []), false);
  assert.equal(canRecordOn(phone('a', { status: { cameraReady: false } }), [], []), false);
  // 舊版 App 沒回報相機狀態：當成開著
  assert.equal(canRecordOn(phone('a', { status: {} }), [], []), true);
  // 舊版 App 不能拍照，但可以錄影
  const old = phone('a', { features: [] });
  assert.equal(canRecordOn(old, [], []), true);
  assert.equal(canPhotoOn(old, [], []), false);
});

test('the shortcut explains why when every phone is busy taking photos or recording', () => {
  const devices = [phone('a'), phone('b')];
  // 都在拍照：再按 P、按 R 都說「正在拍照」
  const both = [shooting('a'), shooting('b')];
  assert.equal(busyReason('photo', devices, [], both), 'photo');
  assert.equal(busyReason('record', devices, [], both), 'photo');
  // 都在錄影：按 P 說「正在錄影」；按 R 交給伺服器（每台都已經在錄）
  const rec = [recording('a'), recording('b')];
  assert.equal(busyReason('photo', devices, rec, []), 'recording');
  assert.equal(busyReason('record', devices, rec, []), null);
  // 一台在錄、一台在拍照：拍照中的優先說
  assert.equal(busyReason('photo', devices, [recording('a')], [shooting('b')]), 'photo');
  assert.equal(busyReason('record', devices, [recording('a')], [shooting('b')]), 'photo');
});

test('the shortcut leaves other reasons to the server, and does nothing special when a phone is free', () => {
  // 還有一台能拍：照常送出（那一台拍，忙的那台由伺服器列在略過的清單）
  assert.equal(busyReason('photo', [phone('a'), phone('b')], [], [shooting('a')]), null);
  assert.equal(busyReason('record', [phone('a'), phone('b')], [], [shooting('a')]), null);
  // 沒有手機、相機沒開、App 太舊：伺服器會說是哪一台
  assert.equal(busyReason('photo', [], [], []), null);
  assert.equal(busyReason('photo', [phone('a', { status: { cameraReady: false } })], [], []), null);
  assert.equal(busyReason('photo', [phone('a', { features: [] })], [], []), null);
  // 離線的手機不算：它還掛著拍照中也不會擋住
  assert.equal(busyReason('photo', [phone('a', { online: false }), phone('b')], [], [shooting('a')]), null);
});

test('photo progress goes from getting ready to countdown, burst and saving', () => {
  const single = shooting('a');
  assert.deepEqual(photoPhase(single, 500), { kind: 'preparing' });
  assert.deepEqual(photoPhase(single, 1000), { kind: 'countdown', sec: 3 });
  assert.deepEqual(photoPhase(single, 3001), { kind: 'countdown', sec: 1 });
  assert.deepEqual(photoPhase(single, 4000), { kind: 'saving', n: 1 });
  const burst = shooting('a', { mode: 'burst', count: 50, intervalMs: 100 });
  assert.deepEqual(photoPhase(burst, 4000), { kind: 'shooting', n: 1, count: 50 });
  assert.deepEqual(photoPhase(burst, 8999), { kind: 'shooting', n: 50, count: 50 });
  assert.equal(photoPhase(burst, 9000).kind, 'saving');
});

test('the top bar shows the progress of the earliest photo, and nothing when no phone is shooting', () => {
  assert.equal(photoStatus([], 0), null);
  assert.equal(photoStatus([{ ...shooting('a'), state: 'ready' }], 2000), null);
  const later = shooting('b', { startAt: 3000, captureAt: 8000 });
  assert.deepEqual(photoStatus([later, shooting('a')], 2000), { kind: 'countdown', sec: 2 });
});

test('the flash cue tag only shows when the phones will actually blink (flash on and a countdown set)', () => {
  assert.equal(flashCueOn({ photoFlash: true, photoCountdown: 3 }), true);
  assert.equal(flashCueOn({ photoFlash: true, photoCountdown: 0 }), false);
  assert.equal(flashCueOn({ photoFlash: false, photoCountdown: 10 }), false);
});

test('the beauty tag shows when either skin or face shape retouching is on', () => {
  assert.equal(beautyOn({ photoSkin: 0, photoShape: 0 }), false);
  assert.equal(beautyOn({ photoSkin: 2, photoShape: 0 }), true);
  assert.equal(beautyOn({ photoSkin: 0, photoShape: 1 }), true);
});

test('the photo menu names phones whose app cannot retouch, only while beauty is on', () => {
  const on = { photoSkin: 1, photoShape: 0 };
  const off = { photoSkin: 0, photoShape: 0 };
  assert.equal(beautyMissing(on, phone('a', { features: ['photo'] })), true);
  assert.equal(beautyMissing(on, phone('a', { features: ['photo', 'beauty'] })), false);
  assert.equal(beautyMissing(off, phone('a', { features: ['photo'] })), false, '沒開美顏時不提');
  assert.equal(beautyMissing(on, phone('a', { features: [] })), false, '不能拍照的手機已經有「App 太舊，不能拍照」，不再多提美顏');
});

test('arrow keys, Home and End step through a burst and stop at both ends', () => {
  assert.equal(stepByKey('ArrowRight', 0, 50), 1);
  assert.equal(stepByKey('ArrowLeft', 10, 50), 9);
  assert.equal(stepByKey('Home', 10, 50), 0);
  assert.equal(stepByKey('End', 10, 50), 49);
  // 已經在頭尾：不換（null），按鍵就不必攔下來
  assert.equal(stepByKey('ArrowLeft', 0, 50), null);
  assert.equal(stepByKey('ArrowRight', 49, 50), null);
  assert.equal(stepByKey('End', 49, 50), null);
  // 其他鍵不管
  assert.equal(stepByKey('Enter', 3, 50), null);
  assert.equal(stepByKey(' ', 3, 50), null);
  assert.equal(stepByKey('ArrowRight', 0, 0), null);
});
