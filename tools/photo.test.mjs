// 拍照的規則（server/photo.ts）：張數、每一張的時間、照片大小、設定檢查、檔名、狀態。
// 端對端的流程（兩支模擬手機真的拍、傳、核對 SHA-256）在 tools/smoke-test.ts。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BURST_INTERVALS,
  BURST_MAX_SIZE,
  BURST_SECONDS,
  burstFileName,
  burstFolderBase,
  checkPhotoSettings,
  DEFAULT_PHOTO_SETTINGS,
  firstShotAt,
  looksLikeJpeg,
  MAX_PHOTOS,
  PHOTO_COUNTDOWNS,
  PHOTO_REPORT_GRACE_MS,
  photoPlan,
  photoSize,
  reportDeadline,
  settledState,
  shotTimes,
  singleBase,
} from '../server/photo.ts';

const settings = (patch = {}) => ({ ...DEFAULT_PHOTO_SETTINGS, ...patch });

test('預設是單張、倒數 5 秒、連拍每 0.1 秒拍 5 秒、閃光提醒開', () => {
  assert.deepEqual(DEFAULT_PHOTO_SETTINGS, { photoMode: 'single', photoCountdown: 5, burstIntervalMs: 100, burstSeconds: 5, photoFlash: true });
  // 預設值本身要是選項裡的值，控制台才選得到
  assert.ok(PHOTO_COUNTDOWNS.includes(DEFAULT_PHOTO_SETTINGS.photoCountdown));
  assert.ok(BURST_INTERVALS.includes(DEFAULT_PHOTO_SETTINGS.burstIntervalMs));
  assert.ok(BURST_SECONDS.includes(DEFAULT_PHOTO_SETTINGS.burstSeconds));
});

test('單張拍 1 張，不管連拍的設定', () => {
  assert.deepEqual(photoPlan(settings({ photoCountdown: 5 })), { mode: 'single', countdownSec: 5, count: 1, intervalMs: 0, flash: true });
  assert.equal(photoPlan(settings({ burstIntervalMs: 200, burstSeconds: 10 })).count, 1);
});

test('連拍每 0.1 秒一張、連續 5 秒是 50 張', () => {
  assert.deepEqual(photoPlan(settings({ photoMode: 'burst', photoCountdown: 0 })), { mode: 'burst', countdownSec: 0, count: 50, intervalMs: 100, flash: true });
});

test('每一種連拍組合的張數：秒數 ÷ 間隔，最多 100 張', () => {
  for (const burstIntervalMs of BURST_INTERVALS) {
    for (const burstSeconds of BURST_SECONDS) {
      const { count } = photoPlan(settings({ photoMode: 'burst', burstIntervalMs, burstSeconds }));
      assert.equal(count, Math.round((burstSeconds * 1000) / burstIntervalMs), `${burstIntervalMs} ms × ${burstSeconds} s`);
      assert.ok(count >= 1 && count <= MAX_PHOTOS);
    }
  }
  assert.equal(photoPlan(settings({ photoMode: 'burst', burstIntervalMs: 100, burstSeconds: 10 })).count, MAX_PHOTOS);
  assert.equal(photoPlan(settings({ photoMode: 'burst', burstIntervalMs: 1000, burstSeconds: 1 })).count, 1);
});

test('倒數完才拍第一張，之後照間隔排', () => {
  const startAt = 1_000_000;
  const plan = photoPlan(settings({ photoMode: 'burst', photoCountdown: 3, burstIntervalMs: 100, burstSeconds: 1 }));
  assert.equal(firstShotAt(startAt, plan), startAt + 3000);
  const times = shotTimes(startAt, plan);
  assert.equal(times.length, 10);
  assert.equal(times[0], startAt + 3000);
  assert.equal(times[9], startAt + 3900);
  for (let i = 1; i < times.length; i++) assert.equal(times[i] - times[i - 1], 100);
  // 單張、不倒數：馬上拍
  assert.deepEqual(shotTimes(startAt, photoPlan(settings({ photoCountdown: 0 }))), [startAt]);
});

test('等手機回報的期限是最後一張的時間再加一分鐘', () => {
  assert.equal(reportDeadline(10_000, 50, 100), 10_000 + 4900 + PHOTO_REPORT_GRACE_MS);
  assert.equal(reportDeadline(10_000, 1, 0), 10_000 + PHOTO_REPORT_GRACE_MS);
});

test('照片大小：單張照錄影規格，連拍不超過 1080p', () => {
  const fourK = { width: 3840, height: 2160 };
  const hd = { width: 1280, height: 720 };
  assert.deepEqual(photoSize('single', fourK), fourK);
  assert.deepEqual(photoSize('burst', fourK), BURST_MAX_SIZE);
  assert.deepEqual(photoSize('burst', hd), hd);
  assert.deepEqual(photoSize('burst', { width: 1920, height: 1080 }), { width: 1920, height: 1080 });
});

test('設定檢查：只收選項裡的值', () => {
  assert.deepEqual(checkPhotoSettings({}), { patch: {} });
  assert.deepEqual(checkPhotoSettings({ resolution: '720p', guide: 'none' }), { patch: {} }, '別的設定不關拍照的事');
  assert.deepEqual(checkPhotoSettings({ photoMode: 'burst', photoCountdown: 10, burstIntervalMs: 200, burstSeconds: 3, photoFlash: false }), {
    patch: { photoMode: 'burst', photoCountdown: 10, burstIntervalMs: 200, burstSeconds: 3, photoFlash: false },
  });
  for (const bad of [
    { photoMode: 'video' },
    { photoCountdown: 7 },
    { photoCountdown: '5' },
    { photoCountdown: -1 },
    { burstIntervalMs: 50 },
    { burstIntervalMs: 0 },
    { burstSeconds: 0 },
    { burstSeconds: 60 },
    { photoFlash: 'yes' },
    { photoFlash: 1 },
  ]) {
    const r = checkPhotoSettings(bad);
    assert.equal(r.error?.key, 'settings.badPhoto', JSON.stringify(bad));
    assert.equal(r.error.params.field, Object.keys(bad)[0]);
  }
});

test('有一項不對就整組都不改', () => {
  const r = checkPhotoSettings({ photoCountdown: 3, burstSeconds: 99 });
  assert.deepEqual(r.patch, {});
  assert.equal(r.error.params.field, 'burstSeconds');
  assert.match(r.error.params.options, /1 \/ 2 \/ 3 \/ 5 \/ 10/);
});

test('檔名：單張、連拍資料夾、連拍每一張從 _001 開始', () => {
  assert.equal(singleBase('20261212_170212', 'Pixel'), '20261212_170212_Pixel');
  const folder = burstFolderBase('20261212_170212', 'Pixel');
  assert.equal(folder, '20261212_170212_Pixel_burst');
  assert.equal(burstFileName(folder, 0), '20261212_170212_Pixel_burst_001.jpg');
  assert.equal(burstFileName(folder, 49), '20261212_170212_Pixel_burst_050.jpg');
  assert.equal(burstFileName(folder, 99), '20261212_170212_Pixel_burst_100.jpg');
  // 照檔名排序就是拍攝順序
  const names = Array.from({ length: 100 }, (_, i) => burstFileName(folder, i));
  assert.deepEqual([...names].sort(), names);
});

test('狀態：照片和「拍完了」誰先到都可以', () => {
  // 還沒回報拍完：維持原狀，照片先到也照收
  assert.equal(settledState('capturing', undefined, 0), 'capturing');
  assert.equal(settledState('capturing', undefined, 12), 'capturing');
  // 回報拍了 50 張：收齊才算完成
  assert.equal(settledState('capturing', 50, 0), 'uploading');
  assert.equal(settledState('uploading', 50, 49), 'uploading');
  assert.equal(settledState('uploading', 50, 50), 'ready');
  // 連拍到一半取消：拍到幾張就收幾張
  assert.equal(settledState('capturing', 12, 12), 'ready');
  // 一張都沒拍到
  assert.equal(settledState('capturing', 0, 0), 'failed');
  // 太久沒回報被當成失敗，之後手機連回來回報了，照樣恢復
  assert.equal(settledState('failed', undefined, 3), 'failed');
  assert.equal(settledState('failed', 50, 3), 'uploading');
  assert.equal(settledState('failed', 50, 50), 'ready');
});

test('只收 JPEG', () => {
  assert.ok(looksLikeJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9])));
  // 結尾補零的也算（有些手機會這樣）
  assert.ok(looksLikeJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0xff, 0xd9, 0, 0])));
  assert.ok(!looksLikeJpeg(Buffer.from('not a jpeg at all')));
  assert.ok(!looksLikeJpeg(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'PNG 不收');
  assert.ok(!looksLikeJpeg(new Uint8Array(0)));
});
