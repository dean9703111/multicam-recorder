// 拍照的規則（server/photo.ts）：張數、每一張的時間、照片大小、設定檢查、檔名、狀態。
// 端對端的流程（兩支模擬手機真的拍、傳、核對 SHA-256）在 tools/smoke-test.ts。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BEAUTY_GRACE_PER_PHOTO_MS,
  BEAUTY_LEVELS,
  beautyOn,
  beautyParams,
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

test('預設是單張、倒數 5 秒、連拍每 0.1 秒拍 5 秒、閃光提醒開、美顏關', () => {
  assert.deepEqual(DEFAULT_PHOTO_SETTINGS, {
    photoMode: 'single',
    photoCountdown: 5,
    burstIntervalMs: 100,
    burstSeconds: 5,
    photoFlash: true,
    photoSkin: 0,
    photoShape: 0,
  });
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

test('等手機回報的期限是最後一張的時間再加一分鐘；有美顏時每張再多 1 秒（存檔前要先處理）', () => {
  assert.equal(reportDeadline(10_000, 50, 100), 10_000 + 4900 + PHOTO_REPORT_GRACE_MS);
  assert.equal(reportDeadline(10_000, 1, 0), 10_000 + PHOTO_REPORT_GRACE_MS);
  assert.equal(reportDeadline(10_000, 50, 100, true), 10_000 + 4900 + PHOTO_REPORT_GRACE_MS + 50 * BEAUTY_GRACE_PER_PHOTO_MS);
  assert.equal(reportDeadline(10_000, 1, 0, true), 10_000 + PHOTO_REPORT_GRACE_MS + BEAUTY_GRACE_PER_PHOTO_MS);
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

test('美顏：兩項都關時不送給手機，照片照原樣存', () => {
  assert.equal(beautyOn(settings()), false);
  assert.equal(beautyParams(settings()), undefined);
  assert.equal(photoPlan(settings()).beauty, undefined);
});

test('美顏：每一級的數值越來越強，只開一項時另一項是 0', () => {
  const skin = BEAUTY_LEVELS.slice(1).map((n) => beautyParams(settings({ photoSkin: n })));
  const shape = BEAUTY_LEVELS.slice(1).map((n) => beautyParams(settings({ photoShape: n })));
  for (let i = 1; i < 3; i++) {
    assert.ok(skin[i].smoothing > skin[i - 1].smoothing && skin[i].whiteness > skin[i - 1].whiteness, `磨皮美白第 ${i + 1} 級要比第 ${i} 級強`);
    assert.ok(shape[i].thinFace > shape[i - 1].thinFace && shape[i].bigEye > shape[i - 1].bigEye, `瘦臉大眼第 ${i + 1} 級要比第 ${i} 級強`);
  }
  for (const p of skin) assert.ok(p.thinFace === 0 && p.bigEye === 0, '只開磨皮美白時不變形');
  for (const p of shape) assert.ok(p.smoothing === 0 && p.whiteness === 0, '只開瘦臉大眼時不磨皮');
});

test('美顏：數值都在手機接受的範圍裡（手機會再限制一次，超過的會被砍掉）', () => {
  for (const photoSkin of BEAUTY_LEVELS) {
    for (const photoShape of BEAUTY_LEVELS) {
      const p = beautyParams(settings({ photoSkin, photoShape }));
      if (!photoSkin && !photoShape) continue;
      assert.ok(p.smoothing >= 0 && p.smoothing <= 1 && p.whiteness >= 0 && p.whiteness <= 1, '磨皮、美白在 0–1');
      assert.ok(p.thinFace >= 0 && p.thinFace <= 0.0625, '瘦臉不超過 GPUPixel 範例的最大值');
      assert.ok(p.bigEye >= 0 && p.bigEye <= 0.25, '大眼不超過 GPUPixel 範例的最大值');
    }
  }
});

test('美顏：拍照計畫帶著數值，單張和連拍都套用', () => {
  const on = { photoSkin: 2, photoShape: 1 };
  assert.deepEqual(photoPlan(settings(on)).beauty, beautyParams(on));
  assert.deepEqual(photoPlan(settings({ ...on, photoMode: 'burst' })).beauty, beautyParams(on));
});

test('美顏的設定檢查：只收 0–3，其他欄位照樣能一起改', () => {
  assert.deepEqual(checkPhotoSettings({ photoSkin: 3, photoShape: 0 }), { patch: { photoSkin: 3, photoShape: 0 } });
  for (const bad of [4, -1, 1.5, '2', true, null]) {
    const r = checkPhotoSettings({ photoSkin: bad });
    assert.equal(r.error?.key, 'settings.badPhoto', `photoSkin ${JSON.stringify(bad)} 應該被擋下`);
    assert.equal(r.error.params.field, 'photoSkin');
    assert.equal(checkPhotoSettings({ photoShape: bad }).error?.params.field, 'photoShape');
  }
  assert.deepEqual(checkPhotoSettings({ photoCountdown: 3, photoShape: 9 }).patch, {}, '有一項不對就整組都不改');
});

test('只收 JPEG', () => {
  assert.ok(looksLikeJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9])));
  // 結尾補零的也算（有些手機會這樣）
  assert.ok(looksLikeJpeg(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 0, 0xff, 0xd9, 0, 0])));
  assert.ok(!looksLikeJpeg(Buffer.from('not a jpeg at all')));
  assert.ok(!looksLikeJpeg(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'PNG 不收');
  assert.ok(!looksLikeJpeg(new Uint8Array(0)));
});
