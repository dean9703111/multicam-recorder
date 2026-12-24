// 控制台畫面測試：開一個伺服器和兩支模擬手機（一支橫拿、一支直拿），用無頭 Chrome 實際操作控制台，
// 檢查拍照相關的操作、頂列在筆電寬度的排版、開始和停止共用一顆按鈕時連點兩下不會誤觸，和影片清單的改檔名。CI 在 Windows、macOS、Linux 上都會跑。
// 要有 ffmpeg（模擬手機錄影、拍照用）和 Chrome（Edge、Chromium 也可以；CHROME_PATH 可以指定）。
// 找不到瀏覽器時，在自己的電腦上跳過，在 CI（有環境變數 CI）上算失敗。測試資料放在暫存資料夾，跑完就清掉。
//
// 用法：npm run test:ui
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
// 直的那支是不支援美顏的 App（例如沒有 ARM 程式庫的手機），拍照選單要寫出它的照片不會美顏
const PHONES = [
  { model: 'UI Landscape', orientation: 'landscape', args: [] },
  { model: 'UI Portrait', orientation: 'portrait', args: ['--no-beauty'] },
];
// 頂列排成一列時大約 108px 高，換成兩列就超過 150px
const ONE_ROW = 130;
// 筆電到桌機常見的視窗寬度（1536 是 1920 螢幕開 125% 縮放）；1280 以下（例如 1024）放不下，本來就會排成兩列
const WIDTHS = [1280, 1366, 1440, 1536, 1600, 1680, 1800, 1920];
// 比這個窄時，右邊的配對、設定、語言只留圖示（和 style.css 的 @media 一致）
const ICON_TOOLS_BELOW = 1800;
// 頂列最寬的情況：專案名稱很長、兩個人像設定、閃光提醒和美顏都開著（再加上英文、錄影中，在測試裡切換）
const LONG_PROJECT = '2026 年度品牌形象影片拍攝計畫 第二部 客戶訪談';
const WIDEST_PHOTO = { photoMode: 'single', photoCountdown: 3, photoFlash: true, photoSkin: 2, photoShape: 1 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
const children = [];
const pageErrors = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'multicam-ui-'));

function findBrowser() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
  const candidates = {
    win32: [
      path.join(programFiles, 'Google/Chrome/Application/chrome.exe'),
      path.join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
      path.join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
      path.join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
  }[process.platform];
  if (candidates) return candidates.find((p) => fs.existsSync(p));
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim() || undefined;
    } catch {
      // 沒有這一個，找下一個
    }
  }
}

const browser = findBrowser();
const skip = !browser && !process.env.CI && '找不到 Chrome（可以用 CHROME_PATH 指定），跳過畫面測試';
const uiTest = (name, fn) => test(name, { skip, timeout: 180_000 }, fn);

// ---------- 小工具 ----------

async function waitFor(what, fn, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`等不到：${what}\n最近的紀錄：\n${logs.slice(-15).join('\n')}`);
    await sleep(100);
  }
}

function start(name, args, env = {}) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const keep = (chunk) => {
    for (const line of String(chunk).split('\n')) if (line.trim()) logs.push(`[${name}] ${line}`);
    logs.splice(0, Math.max(0, logs.length - 200));
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  children.push(child);
  return child;
}

async function api(method, urlPath, body) {
  const res = await fetch(BASE + urlPath, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  assert.equal(res.status, 200, `${method} ${urlPath} 應該成功：${JSON.stringify(data)}`);
  return data;
}
const settings = (patch) => api('POST', '/api/settings', patch);
const serverState = () => api('GET', '/api/state');

// ---------- Chrome（DevTools Protocol） ----------

let ws;
let nextId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function openBrowser() {
  const profile = path.join(tmp, 'chrome');
  const args = [
    '--headless=new',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    'about:blank',
  ];
  // GitHub 的 Ubuntu 不讓 Chrome 開沙箱；這裡只開本機的控制台
  if (process.platform === 'linux' && process.env.CI) args.unshift('--no-sandbox');
  const chrome = spawn(browser, args, { stdio: 'ignore' });
  children.push(chrome);
  const portFile = path.join(profile, 'DevToolsActivePort');
  const port = await waitFor('Chrome 開好', () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0].trim());
  const target = await waitFor('Chrome 的分頁', async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json().catch(() => []);
    return list.find((t) => t.type === 'page');
  });
  ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    const p = m.id && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(`${p.method}：${m.error.message}`));
    else p.resolve(m.result);
  });
  await send('Runtime.enable');
  await send('Page.enable');
}

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`頁面上的程式出錯：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
const waitForPage = (what, expression, timeoutMs) => waitFor(what, () => evaluate(expression), timeoutMs);

async function resize(width, height = 900) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await evaluate('document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))');
}

// 用滑鼠點：和真的人一樣，按鈕會拿到焦點，灰掉的按鈕點了沒反應
async function click(selector) {
  const box = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  assert.ok(box, `畫面上找不到 ${selector}`);
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

// 連點兩下（同一個位置，間隔 120 毫秒）：第二下會落在那個位置當時的東西上
async function doubleClick(selector) {
  const box = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  assert.ok(box, `畫面上找不到 ${selector}`);
  for (const clickCount of [1, 2]) {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount });
    if (clickCount === 1) await sleep(120);
  }
}

const KEYS = { p: [80, 'KeyP'], r: [82, 'KeyR'], Enter: [13, 'Enter'], Escape: [27, 'Escape'], ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'] };
// 按住滑鼠左鍵從一個元素上拖 dx、dy 像素再放開。at 是從元素的哪裡抓（寬、高的比例，預設正中間）
async function dragBy(selector, dx, dy = 0, at = [0.5, 0.5]) {
  const box = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width * ${at[0]}, y: r.y + r.height * ${at[1]} };
  })()`);
  assert.ok(box, `畫面上找不到 ${selector}`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 4; i++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + (dx * i) / 4, y: box.y + (dy * i) / 4, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x + dx, y: box.y + dy, button: 'left', clickCount: 1 });
}

async function press(key) {
  const [keyCode, code] = KEYS[key];
  const text = key.length === 1 ? key : undefined;
  await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, text, windowsVirtualKeyCode: keyCode });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
}

// 頂列：高度、有沒有超出去，和幾個按鈕的位置大小
const topbar = () =>
  evaluate(`(() => {
    const bar = document.querySelector('.topbar');
    const box = (s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), shown: r.width > 0 && r.height > 0 };
    };
    return {
      height: Math.round(bar.getBoundingClientRect().height),
      overflow: bar.scrollWidth > bar.clientWidth + 1,
      rec: box('.btn-rec'),
      main: box('.btn-main'),
      stops: document.querySelectorAll('.btn-stop').length,
      photo: box('.btn-photo'),
      toolLabel: box('.tools .tool-label'),
      toolIcon: box('.tools .tool-icon'),
      toolNames: [...document.querySelectorAll('.tools button')].map((b) => b.getAttribute('aria-label')),
    };
  })()`);

const toast = () => evaluate(`(() => { const t = document.querySelector('.toast'); return t ? { kind: t.className, text: t.textContent.trim() } : null; })()`);
const noCapturing = async () => !(await serverState()).photos.some((e) => e.state === 'capturing');
const noRecording = async () => !(await serverState()).files.some((f) => ['starting', 'recording', 'finishing'].includes(f.state));
async function useLanguage(lang) {
  await settings({ language: lang });
  await waitForPage(`控制台換成 ${lang}`, `document.documentElement.lang.startsWith(${JSON.stringify(lang === 'en' ? 'en' : 'zh')}) && !!document.querySelector('.btn-rec, .rec-readout')`);
}

// ---------- 開伺服器、手機、瀏覽器 ----------

before(async () => {
  if (skip) return;
  assert.ok(browser, '在 CI 上找不到 Chrome，畫面測試沒辦法跑');
  const dataDir = path.join(tmp, 'data');
  start('server', ['server/server.ts'], { PORT: String(PORT), RECORDER_DATA_DIR: dataDir });
  await waitFor('伺服器開好', () => fetch(`${BASE}/api/state`).then((r) => r.ok).catch(() => false));
  const recDir = path.join(tmp, '錄影'); // 中文路徑：Windows 上也要能用
  fs.mkdirSync(recDir);
  await settings({ storageDir: recDir, resolution: '720p', language: 'zh-TW', ...WIDEST_PHOTO, facePriority: true, lockExposure: true });
  await api('POST', '/api/projects', { name: LONG_PROJECT });
  PHONES.forEach((p, i) =>
    start(`phone-${i + 1}`, ['tools/fake-phone.ts', '--model', p.model, '--orientation', p.orientation, '--server', BASE, '--encoder', 'libx264', ...p.args], {
      RECORDER_DATA_DIR: dataDir,
    }),
  );
  await waitFor('兩支手機連上、相機開著', async () => (await serverState()).devices.filter((d) => d.online && d.status.cameraReady).length === 2, 60_000);
  await openBrowser();
  await resize(1440);
  await send('Page.navigate', { url: BASE });
  await waitForPage(
    '控制台顯示兩台手機、最寬的頂列內容',
    `document.querySelectorAll('.bay').length === 2 && !!document.querySelector('.btn-photo:not(:disabled)') &&
     document.querySelector('.project-picker')?.title === ${JSON.stringify(LONG_PROJECT)} && document.querySelectorAll('.spec-picker .picker-tag').length === 2 &&
     document.querySelectorAll('.photo-picker .picker-tag').length === 2`,
    30_000,
  );
});

after(async () => {
  ws?.close();
  for (const c of children) c.kill();
  await sleep(1000);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

// ---------- 測試 ----------

// 每個測試開始前回到閒置：沒有在拍照、錄影，選單關著（前一個測試失敗時，留下的狀態才不會拖累下一個）
async function reset() {
  const s = await serverState();
  if (s.photos.some((e) => e.state === 'capturing')) await api('POST', '/api/photo/cancel');
  if (s.files.some((f) => f.state === 'starting' || f.state === 'recording')) await api('POST', '/api/record/stop', {});
  await waitFor('手機都閒下來', async () => (await noCapturing()) && (await noRecording()), 60_000);
  if (await evaluate(`!!document.querySelector('.menu')`)) await press('Escape');
  await waitForPage('控制台閒下來', `!document.querySelector('.btn-photo.cancel, .rec-readout, .menu') && !!document.querySelector('.btn-rec:not(:disabled)')`);
}

uiTest('top bar stays on one row from 1280 to 1920 wide, in Chinese and English', async () => {
  await reset();
  for (const lang of ['zh-TW', 'en']) {
    await useLanguage(lang);
    for (const width of WIDTHS) {
      await resize(width);
      const bar = await topbar();
      const at = `${lang} ${width}px`;
      assert.ok(bar.height < ONE_ROW, `${at}：頂列應該排成一列，結果高 ${bar.height}px`);
      assert.ok(!bar.overflow, `${at}：頂列不應該超出視窗`);
      assert.ok(bar.rec?.shown && bar.photo?.shown, `${at}：開始錄影和拍照鈕都要看得到`);
      assert.equal(bar.stops, 0, `${at}：沒在錄影時不應該有停止鈕`);
      // 窄的時候右邊三個工具只留圖示，名稱還是讀得到（螢幕報讀、滑過去的提示）
      if (width < ICON_TOOLS_BELOW) assert.ok(bar.toolIcon?.shown && !bar.toolLabel?.shown, `${at}：配對、設定應該只留圖示`);
      else assert.ok(bar.toolLabel?.shown && !bar.toolIcon?.shown, `${at}：配對、設定應該寫字`);
      assert.ok(bar.toolNames.every(Boolean), `${at}：每個工具按鈕都要有名稱`);
    }
  }
  await useLanguage('zh-TW');
  await resize(1440);
});

uiTest('top bar does not move or wrap while taking photos or recording', async () => {
  for (const lang of ['zh-TW', 'en']) {
    await reset();
    await useLanguage(lang);
    await settings({ photoMode: 'single', photoCountdown: 10 });
    await waitForPage('設定換成倒數 10 秒', `document.querySelector('.photo-picker').textContent.includes('10')`);
    const idle = {};
    for (const width of WIDTHS) {
      await resize(width);
      idle[width] = await topbar();
    }

    // 拍照中：拍照鈕原地變成一樣大的取消鈕，頂列不換行、其他東西也不動
    await click('.btn-photo');
    await waitForPage('拍照鈕換成取消鈕', `!!document.querySelector('.btn-photo.cancel')`);
    for (const width of WIDTHS) {
      await resize(width);
      const bar = await topbar();
      const at = `${lang} ${width}px 拍照中`;
      assert.ok(bar.height < ONE_ROW, `${at}：頂列應該還是一列，結果高 ${bar.height}px`);
      assert.deepEqual(bar.photo, idle[width].photo, `${at}：取消鈕應該和拍照鈕同一個位置、一樣大`);
      assert.deepEqual(bar.rec, idle[width].rec, `${at}：開始錄影鈕不應該移動`);
    }
    await reset();

    // 錄影中：開始鈕在原地換成一樣大的停止鈕，每台都在錄、拍不了照時拍照鈕收起來（位置換成 REC 讀數），頂列不換行
    await click('.btn-rec');
    await waitForPage('開始錄影', `!!document.querySelector('.rec-readout')`, 30_000);
    for (const width of WIDTHS) {
      await resize(width);
      const bar = await topbar();
      const at = `${lang} ${width}px 錄影中`;
      assert.ok(bar.height < ONE_ROW, `${at}：頂列應該還是一列，結果高 ${bar.height}px`);
      assert.equal(bar.photo, null, `${at}：每台都在錄影時，拍照鈕應該收起來`);
      assert.equal(bar.stops, 1, `${at}：錄影中要有停止鈕`);
      assert.deepEqual(bar.main, idle[width].main, `${at}：停止鈕應該和開始錄影鈕同一個位置、一樣大`);
      // 停止後拍照鈕回來的位置（閒置時量的）不能和停止鈕重疊，才不會多按一下就拍照
      assert.ok(idle[width].photo.x + idle[width].photo.w <= bar.main.x, `${at}：拍照鈕不能出現在停止鈕的位置`);
    }
  }
  await reset();
  await useLanguage('zh-TW');
  await resize(1440);
});

uiTest('Record and Stop share one button: double-clicking either one does not undo it, and nothing starts by accident right after a stop', async () => {
  await reset();
  await resize(1440);
  const counts = async () => {
    const s = await serverState();
    return { takes: new Set(s.files.map((f) => f.takeId)).size, photos: s.photos.length, recording: s.files.filter((f) => f.state === 'starting' || f.state === 'recording').length };
  };
  const before = await counts();

  // 連點兩下開始：第二下落在剛換過來的停止鈕上，不能把剛開始的錄影停掉
  await doubleClick('.btn-main');
  await waitForPage('開始錄影', `!!document.querySelector('.rec-readout')`, 30_000);
  await sleep(1500);
  assert.equal((await counts()).recording, PHONES.length, '連點兩下開始錄影後，每台都應該還在錄');
  await waitForPage('停止鈕可以按了', `!!document.querySelector('.btn-main.btn-stop:not(:disabled)')`);

  // 連點兩下停止：按下去停止鈕就先灰掉，第二下沒有作用
  await doubleClick('.btn-main');
  assert.equal(await evaluate(`document.querySelector('.btn-main').disabled`), true, '按了停止，手機回報之前停止鈕應該先灰掉');
  // 換回開始錄影的那一刻馬上再點：還在保護的時間內，不能又開始一段
  await waitForPage('換回開始錄影', `!!document.querySelector('.btn-main.btn-rec')`, 30_000);
  await click('.btn-main');
  await waitFor('錄完、傳完', noRecording, 60_000);
  await sleep(1500);
  const after = await counts();
  assert.equal(after.takes, before.takes + 1, '多按的那幾下不應該又開始一段');
  assert.equal(after.recording, 0, '停止後不應該有手機在錄');
  assert.equal(after.photos, before.photos, '停止後多按的那幾下不應該拍到照片');
  await waitForPage('開始錄影可以按了', `!!document.querySelector('.btn-main.btn-rec:not(:disabled)')`);
});

uiTest('clips: double-clicking the name or the pencil renames the file on disk, bad names are refused, and every finished clip has a show-in-folder button', async () => {
  await reset();
  await waitFor('錄完、傳完', noRecording, 60_000);
  const row = '.bay .clip:not(.photo-item):has(.clip-rename)';
  await waitForPage('有傳完的影片', `!!document.querySelector(${JSON.stringify(row)})`, 60_000);
  const firstName = () => evaluate(`document.querySelector(${JSON.stringify(row)} + ' .clip-name').textContent.trim()`);
  const editing = () => evaluate(`document.activeElement?.classList.contains('clip-name-input') ? document.activeElement.value : null`);
  const oldName = await firstName();
  const file = (await serverState()).files.find((f) => f.name === oldName);
  assert.ok(fs.existsSync(path.join(file.dir, oldName)), '改名前檔案應該在專案資料夾');

  // 點兩下檔名：輸入框裡是副檔名前面那一段、已經選取，打字就換掉
  await doubleClick(`${row} .clip-open`);
  await waitFor('出現改檔名的輸入框', async () => (await editing()) !== null);
  assert.equal(await editing(), oldName.replace(/\.mp4$/, ''), '輸入框裡應該是不含副檔名的檔名');
  await send('Input.insertText', { text: '訪談 A機 第1段' });
  await press('Enter');
  await waitFor('清單上的檔名換了', async () => (await firstName()) === '訪談 A機 第1段.mp4');
  assert.ok(fs.existsSync(path.join(file.dir, '訪談 A機 第1段.mp4')), '資料夾裡的檔案應該改成新的檔名');
  assert.ok(!fs.existsSync(path.join(file.dir, oldName)), '舊檔名應該不在了');
  assert.equal((await serverState()).files.find((f) => f.id === file.id).name, '訪談 A機 第1段.mp4');

  // 檔名旁邊的筆：不能用的符號會被擋下，輸入框留著繼續改；Esc 放棄，檔名不變
  await click(`${row} .clip-rename`);
  await waitFor('按筆也出現輸入框', async () => (await editing()) !== null);
  await send('Input.insertText', { text: 'a/b' });
  await press('Enter');
  await waitFor('不能用的符號有提醒', async () => /檔名不能有/.test((await toast())?.text ?? ''));
  assert.equal(await editing(), 'a/b', '存不了時輸入框應該留著');
  await press('Escape');
  await waitFor('Esc 關掉輸入框', async () => (await editing()) === null);
  assert.equal(await firstName(), '訪談 A機 第1段.mp4', '按 Esc 後檔名不變');
  assert.ok(!(await evaluate(`!!document.querySelector('.rec-readout, .btn-photo.cancel')`)), '在輸入框裡打字不應該觸發快捷鍵');

  // 每支傳完的影片、每組看得到的照片都有「在資料夾中顯示」的按鈕（不實際按，免得測試時打開檔案管理員）
  const reveal = await evaluate(`[...document.querySelectorAll('.bay .clip:has(.chip.ready)')].map((li) => { const b = li.querySelector('.clip-reveal'); const r = b?.getBoundingClientRect(); return b ? [r.width, r.height, !!b.title, !!b.getAttribute('aria-label')] : null; })`);
  assert.ok(reveal.length > 0 && reveal.every(Boolean), '每支傳完的影片和照片都要有資料夾按鈕');
  for (const [w, h, title, label] of reveal) assert.ok(w >= 28 && h >= 28 && title && label, `資料夾按鈕至少 28×28、要有名稱，結果 ${w}×${h}`);
});

uiTest('while every phone is recording, P says why in one warning and the note under Photo explains it', async () => {
  await reset();
  await click('.btn-rec');
  await waitForPage('開始錄影', `!!document.querySelector('.rec-readout')`, 30_000);
  const note = await evaluate(`document.querySelector('.photo-picker').parentElement.querySelector('.readout-note').textContent.trim()`);
  assert.equal(note, '停止錄影後才能拍照');
  await press('p');
  await waitFor('按 P 的提醒', async () => (await toast())?.text === '正在錄影，停止後才能拍照');
  assert.match((await toast()).kind, /\bwarn\b/, '應該是一般提醒，不是紅色的錯誤');
  await click('.btn-stop');
  await waitFor('錄完、傳完', noRecording, 60_000);
});

uiTest('taking a photo: monitors go live, Record greys out, P and R explain why, Esc cancels', async () => {
  await reset();
  // 錄完的影片傳完後會自動放上來播放（上一個測試剛錄完）
  await waitForPage('監看區自動播放剛錄好的影片', `document.querySelectorAll('.bay .monitor video').length === 2`, 60_000);
  await settings({ photoMode: 'single', photoCountdown: 10 });
  await click('.btn-photo');

  // 倒數時監看區切回即時畫面，才看得到現在拍到什麼
  await waitForPage(
    '監看區切回即時畫面並顯示倒數',
    `document.querySelectorAll('.bay .monitor video').length === 0 &&
     document.querySelectorAll('.bay .monitor img.live').length === 2 &&
     document.querySelectorAll('.bay .photo-overlay').length === 2`,
  );
  // 開始錄影灰掉，進度寫在拍照設定下面
  assert.equal(await evaluate(`document.querySelector('.btn-rec').disabled`), true, '拍照中開始錄影應該灰掉');
  assert.match(await evaluate(`document.querySelector('.photo-status')?.textContent ?? ''`), /秒後拍照|準備拍照/);
  // 按 P、R：一則一般提醒說原因，不是每台一則紅色錯誤，也不影響正在拍的
  await press('p');
  await waitFor('按 P 的提醒', async () => (await toast())?.text === '正在拍照，拍完才能再拍；要取消請按 Esc');
  assert.match((await toast()).kind, /\bwarn\b/);
  await press('r');
  await waitFor('按 R 的提醒', async () => (await toast())?.text === '正在拍照，拍完才能開始錄影');
  assert.match((await toast()).kind, /\bwarn\b/);
  assert.ok(!(await noCapturing()), '按 P、R 不應該影響正在拍的照片');
  // Esc 取消，拍照鈕、開始錄影回來
  await press('Escape');
  await waitFor('Esc 取消拍照', noCapturing);
  await waitForPage('拍照鈕回來、開始錄影可以按', `!!document.querySelector('.btn-photo:not(.cancel):not(:disabled)') && !document.querySelector('.btn-rec').disabled`);
});

uiTest('the flash cue tag is hidden when no countdown is set, and the switch says why', async () => {
  await reset();
  const tag = `[...document.querySelectorAll('.photo-picker .picker-tag')].some((t) => t.textContent.includes('閃光提醒'))`;
  await settings({ photoMode: 'single', photoFlash: true, photoCountdown: 0 });
  await waitForPage('不倒數時沒有閃光提醒標籤', `!${tag}`);
  await click('.photo-picker');
  await waitForPage('拍照選單打開', `!!document.querySelector('.spec-menu [role=switch]')`);
  const sw = () => evaluate(`(() => { const s = document.querySelector('.spec-menu [role=switch]'); return { disabled: s.disabled, text: s.textContent.trim() }; })()`);
  assert.equal((await sw()).disabled, true, '不倒數時閃手電筒的開關應該灰掉');
  assert.match((await sw()).text, /要選了倒數才會閃/);
  await settings({ photoCountdown: 3 });
  await waitForPage('倒數時有閃光提醒標籤', tag);
  assert.equal((await sw()).disabled, false);
  await press('Escape');
  await waitForPage('選單關掉', `!document.querySelector('.spec-menu [role=switch]')`);
});

uiTest('beauty: the menu sets both levels, the tag shows, phones that cannot retouch are named under the beauty settings, and photos are labeled', async () => {
  await reset();
  const beautyTag = `[...document.querySelectorAll('.photo-picker .picker-tag')].some((t) => t.textContent.trim() === '美顏')`;
  await settings({ photoMode: 'single', photoCountdown: 0, photoSkin: 0, photoShape: 0 });
  await waitForPage('美顏關著時沒有美顏標籤', `!(${beautyTag})`);
  await click('.photo-picker');
  await waitForPage('拍照選單打開', `!!document.querySelector('.spec-menu input[name=photoSkin]')`);
  assert.equal(await evaluate(`document.querySelector('.spec-menu').textContent.includes('不支援美顏')`), false, '美顏關著時不提哪支手機不支援');

  await click('.spec-menu .seg-item:has(input[name=photoSkin][value="2"])');
  await waitFor('磨皮美白設成「中」', async () => (await serverState()).settings.photoSkin === 2);
  await click('.spec-menu .seg-item:has(input[name=photoShape][value="1"])');
  await waitFor('瘦臉大眼設成「輕」', async () => (await serverState()).settings.photoShape === 1);
  await waitForPage('頂列出現美顏標籤', beautyTag);
  // 不支援的手機寫在美顏那一組裡（不是寫在下面的閃光提醒旁邊，免得看成是閃光的問題）
  const beautyGroup = `[...document.querySelectorAll('.spec-menu .spec-group')].find((g) => g.querySelector('input[name=photoSkin]'))`;
  await waitForPage(
    '美顏那一組寫出不支援美顏的那支手機',
    `[...${beautyGroup}.querySelectorAll('.menu-hint.warn')].some((p) => p.textContent.includes('UIPortrait') && p.textContent.includes('不支援美顏'))`,
  );
  assert.equal(
    await evaluate(`[...document.querySelectorAll('.spec-menu .spec-group')].filter((g) => g.textContent.includes('不支援美顏')).length`),
    1,
    '不支援美顏只寫一次，而且只在美顏那一組',
  );
  const checked = await evaluate(`[...document.querySelectorAll('.spec-menu input[name=photoSkin], .spec-menu input[name=photoShape]')].filter((i) => i.checked).map((i) => i.name + '=' + i.value).join(',')`);
  assert.equal(checked, 'photoSkin=2,photoShape=1', '選單要顯示選好的等級');
  // 組名「美顏」只出現一次，兩列各自的小標題緊接在按鈕上面，和上一列的按鈕隔開
  const layout = await evaluate(`(() => {
    const g = ${beautyGroup};
    const subs = [...g.querySelectorAll('.menu-sub')].map((x) => x.textContent.trim());
    const segs = [...g.querySelectorAll('.seg')];
    const gap = g.querySelectorAll('.menu-sub')[1].getBoundingClientRect().top - segs[0].getBoundingClientRect().bottom;
    return { title: g.querySelector('.menu-title').textContent.trim(), subs, gap };
  })()`);
  assert.equal(layout.title, '美顏');
  assert.deepEqual(layout.subs, ['磨皮美白', '瘦臉大眼']);
  assert.ok(layout.gap >= 10, `瘦臉大眼的小標題要和上面的按鈕隔開（現在 ${layout.gap}px）`);
  const tagTitle = await evaluate(`[...document.querySelectorAll('.photo-picker .picker-tag')].find((t) => t.textContent.trim() === '美顏')?.title`);
  assert.equal(tagTitle, '美顏：磨皮美白「中」、瘦臉大眼「輕」', '頂列的美顏標籤滑過去看得到兩項的等級');
  await press('Escape');
  await waitForPage('選單關掉', `!document.querySelector('.spec-menu')`);

  // 拍一張：支援美顏的手機標成美顏，不支援的照原樣存、不標
  await click('.btn-photo');
  const shot = await waitFor(
    '照片拍完、傳完',
    async () => {
      const s = await serverState();
      const last = s.photos.at(-1);
      const group = s.photos.filter((e) => e.groupId === last?.groupId);
      return last?.mode === 'single' && group.length === 2 && group.every((e) => e.state === 'ready') ? { group, devices: s.devices } : undefined;
    },
    60_000,
  );
  const names = shot.group.map((e) => e.name);
  await waitForPage(
    '控制台顯示剛拍的照片',
    `${JSON.stringify(names)}.every((n) => [...document.querySelectorAll('.photo-item')].some((li) => li.textContent.includes(n) && li.querySelector('.chip.ready')))`,
  );
  for (const e of shot.group) {
    const model = shot.devices.find((d) => d.id === e.deviceId).model;
    const tag = await evaluate(`[...document.querySelectorAll('.photo-item')].find((li) => li.textContent.includes(${JSON.stringify(e.name)}))?.querySelector('.photo-tag')?.textContent.trim() ?? null`);
    if (model === 'UI Portrait') assert.equal(tag, null, '不支援美顏的手機照原樣存，不標美顏');
    else {
      assert.equal(tag, '美顏', '支援美顏的手機拍的照片要標成美顏');
      const title = await evaluate(`[...document.querySelectorAll('.photo-item')].find((li) => li.textContent.includes(${JSON.stringify(e.name)}))?.querySelector('.photo-tag')?.title`);
      assert.equal(title, '美顏：磨皮美白「中」、瘦臉大眼「輕」', '照片上的美顏標籤滑過去看得到當時的等級');
    }
  }
  await settings(WIDEST_PHOTO);
});

uiTest('burst viewer: previous and next are at least 28×28, and arrow keys, Home and End step through the photos', async () => {
  await reset();
  await settings({ photoMode: 'burst', burstIntervalMs: 500, burstSeconds: 2, photoCountdown: 0 });
  await click('.btn-photo');
  await waitFor('連拍拍完、傳完', async () => {
    const s = await serverState();
    const last = s.photos.at(-1);
    return last?.mode === 'burst' && s.photos.filter((e) => e.groupId === last.groupId).every((e) => e.state === 'ready');
  }, 60_000);
  // 每台清單最上面就是剛拍的連拍；等控制台也顯示傳完，張數才是最後的
  await waitForPage(
    '控制台顯示連拍傳完',
    `[...document.querySelectorAll('.bay')].every((b) => b.querySelector('.clips > li:first-child.photo-item .chip.ready'))`,
  );
  await click('.bay .photo-item .clip-open');
  await waitForPage('看連拍照片', `document.querySelectorAll('.photo-caption .step-btn').length === 2`);
  const sizes = await evaluate(`[...document.querySelectorAll('.photo-caption .step-btn')].map((b) => { const r = b.getBoundingClientRect(); return [r.width, r.height]; })`);
  for (const [w, h] of sizes) assert.ok(w >= 28 && h >= 28, `上一張、下一張應該至少 28×28，結果 ${w}×${h}`);

  const position = () => evaluate(`document.querySelector('.photo-step').textContent.replace(/\\s+/g, '')`);
  const total = Number((await position()).match(/\/(\d+)/)[1]);
  assert.ok(total >= 3, `連拍應該至少 3 張，結果 ${total}`);
  await click('.photo-caption .step-btn:last-of-type');
  await waitFor('按下一張', async () => (await position()) === `‹第2/${total}張›`);
  await press('ArrowRight');
  await waitFor('→ 換到第 3 張', async () => (await position()) === `‹第3/${total}張›`);
  await press('End');
  await waitFor('End 跳到最後一張', async () => (await position()) === `‹第${total}/${total}張›`);
  await press('ArrowRight');
  await sleep(300);
  assert.equal(await position(), `‹第${total}/${total}張›`, '最後一張再按 → 不換');
  assert.equal(await evaluate(`!!document.activeElement?.closest('.photo-caption')`), true, '到最後一張時焦點不應該跑掉');
  await press('Home');
  await waitFor('Home 跳回第一張', async () => (await position()) === `‹第1/${total}張›`);
  assert.equal(await evaluate(`document.querySelector('.photo-caption .step-btn').getAttribute('aria-disabled')`), 'true', '第一張時上一張要標成按不了');
});

// 每台監看區裡面（不含 1px 的邊框，畫面就在這裡）的大小，和四條輔助線、兩條中心線的位置（像素，相對畫面的左上角）
const measureGuides = () =>
  evaluate(`[...document.querySelectorAll('.bay .monitor')].map((m) => {
    const r0 = m.getBoundingClientRect();
    const x0 = r0.x + m.clientLeft, y0 = r0.y + m.clientTop;
    const line = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2 - x0, y: r.y + r.height / 2 - y0, w: r.width, h: r.height }; };
    const all = (sel) => [...m.querySelectorAll(sel)].map(line);
    const [left, right] = all('.guide-line.vertical:not(.center)');
    const [top, bottom] = all('.guide-line.horizontal:not(.center)');
    const styles = [...m.querySelectorAll('.guide-line')].map((l) => getComputedStyle(l));
    return {
      portrait: m.classList.contains('portrait'),
      w: m.clientWidth,
      h: m.clientHeight,
      left, right, top, bottom,
      centerX: all('.guide-line.center.vertical')[0],
      centerY: all('.guide-line.center.horizontal')[0],
      colors: styles.map((s) => s.backgroundColor),
      pointerEvents: styles.map((s) => s.pointerEvents),
    };
  })`);
// 中心線要在左右、上下兩條的正中間
const assertCentered = (m, at) => {
  const x = (m.left.x + m.right.x) / 2;
  const y = (m.top.y + m.bottom.y) / 2;
  assert.ok(Math.abs(m.centerX.x - x) <= 1, `${at}：直的中心線應該在左右兩條的正中間（${x.toFixed(1)}px），結果 ${m.centerX.x.toFixed(1)}px`);
  assert.ok(Math.abs(m.centerY.y - y) <= 1, `${at}：橫的中心線應該在上下兩條的正中間（${y.toFixed(1)}px），結果 ${m.centerY.y.toFixed(1)}px`);
};

uiTest('guide lines: one on each side 10% in plus centered cross lines, on both portrait and landscape monitors, see-through, and the switch turns them off', async () => {
  await reset();
  await useLanguage('zh-TW');
  await settings({ guideLines: true });
  await waitForPage('兩台監看區都有四條輔助線和兩條中心線', `[...document.querySelectorAll('.bay .monitor')].every((m) => m.querySelectorAll('.guide-line').length === 6)`);
  const monitors = await measureGuides();
  assert.deepEqual(monitors.map((m) => m.portrait).sort(), [false, true], '一台直拿、一台橫拿都要測到');
  for (const m of monitors) {
    const at = m.portrait ? '直拿' : '橫拿';
    for (const [name, got, want] of [['左', m.left.x, m.w * 0.1], ['右', m.right.x, m.w * 0.9], ['上', m.top.y, m.h * 0.1], ['下', m.bottom.y, m.h * 0.9]]) {
      assert.ok(Math.abs(got - want) <= 1.5, `${at}：${name}邊的線應該離邊 10%（${want.toFixed(1)}px），結果 ${got.toFixed(1)}px`);
    }
    for (const l of [m.top, m.bottom]) assert.ok(Math.abs(l.w - m.w) <= 1, `${at}：橫線應該橫跨整個監看區`);
    for (const l of [m.left, m.right]) assert.ok(Math.abs(l.h - m.h) <= 1, `${at}：直線應該從上到下`);
    assertCentered(m, at);
    for (const color of m.colors) {
      const alpha = Number(/rgba\([^)]*,\s*([\d.]+)\)/.exec(color)?.[1] ?? 1);
      assert.ok(alpha > 0 && alpha < 1, `${at}：輔助線應該是半透明的，結果顏色是 ${color}`);
    }
    assert.ok(m.pointerEvents.every((v) => v === 'none'), `${at}：畫出來的線不能擋住播放器的按鈕`);
  }

  // 從錄影設定的開關關掉，兩台的線都要消失，也沒有東西可以抓；再打開又回來
  const lineSwitch = `[...document.querySelectorAll('.spec-menu [role=switch]')].find((s) => s.textContent.includes('輔助線'))`;
  await click('.spec-picker');
  await waitForPage('錄影設定打開、有輔助線的開關', `${lineSwitch}?.getAttribute('aria-checked') === 'true'`);
  await evaluate(`${lineSwitch}.setAttribute('data-test', 'guide-lines')`);
  await click('[data-test=guide-lines]');
  await waitFor('輔助線關掉', async () => (await serverState()).settings.guideLines === false);
  await waitForPage('監看區上的輔助線都消失', `!document.querySelector('.bay .monitor .guide-line, .bay .monitor .guide-grab')`);
  await click('[data-test=guide-lines]');
  await waitFor('輔助線打開', async () => (await serverState()).settings.guideLines === true);
  await waitForPage('輔助線回來了', `document.querySelectorAll('.bay .monitor .guide-line').length === 12`);
  await press('Escape');
});

uiTest('each of the four guide lines drags on its own, the center lines stay halfway, per phone, and a double-click resets a line', async () => {
  await reset();
  await useLanguage('zh-TW');
  await settings({ guideLines: true });
  await waitForPage('橫拿那台有四條線可以抓', `document.querySelectorAll('.bay .monitor:not(.portrait) .guide-grab').length === 4`);
  const land = async () => (await measureGuides()).find((m) => !m.portrait);
  const port = async () => (await measureGuides()).find((m) => m.portrait);
  const landDevice = (await serverState()).devices.find((d) => d.status.orientation !== 'portrait');
  const saved = async () => (await serverState()).devices.find((d) => d.id === landDevice.id).guideEdges;
  const grab = (side) => `.bay .monitor:not(.portrait) .guide-grab[data-side=${side}]`;
  const names = { left: '左', right: '右', top: '上', bottom: '下' };
  const pos = (m) => ({ left: m.left.x, right: m.right.x, top: m.top.y, bottom: m.bottom.y });
  const portBefore = await port();

  // 四條各拖一次：只有那一條動，中心線跟著留在正中間。從線的四分之一處抓，避開和別條線交叉的地方
  for (const [side, dx, dy] of [['left', 90, 0], ['right', -40, 0], ['top', 0, 50], ['bottom', 0, -20]]) {
    const before = await land();
    await dragBy(grab(side), dx, dy, dx ? [0.5, 0.25] : [0.25, 0.5]);
    const size = dx ? before.w : before.h;
    const want = (pos(before)[side] + dx + dy) / size;
    await waitFor(`${names[side]}邊的位置存進電腦`, async () => Math.abs(((await saved())?.[side] ?? -1) - want) < 0.006);
    await sleep(600); // 控制台收到新的狀態之後，線不能跳回去
    const after = await land();
    for (const s of Object.keys(names)) {
      const expected = pos(before)[s] + (s === side ? dx + dy : 0);
      assert.ok(Math.abs(pos(after)[s] - expected) <= 2, `拖${names[side]}邊時，${names[s]}邊應該在 ${expected.toFixed(1)}px，結果 ${pos(after)[s].toFixed(1)}px`);
    }
    assertCentered(after, `拖完${names[side]}邊`);
  }
  assert.deepEqual(pos(await port()), pos(portBefore), '另一台的輔助線不應該跟著動');

  // 往外拖過頭停在畫面的邊；往裡拖過頭停在對面那條前面，不會交叉
  await dragBy(grab('right'), 3000, 0, [0.5, 0.6]);
  await waitFor('右邊停在畫面的邊', async () => (await saved()).right === 1);
  await dragBy(grab('top'), 0, 3000, [0.25, 0.5]);
  await waitFor('上邊停在下邊前面', async () => { const e = await saved(); return Math.abs(e.bottom - e.top - 0.05) < 0.001; });

  // 每一條點兩下都回到原位（右邊在畫面的邊上，抓取範圍有一半在外面，先拖回來再點）
  await dragBy(grab('right'), -30, 0, [0.25, 0.25]);
  await waitFor('右邊拖得回來', async () => (await saved()).right < 1);
  for (const side of ['top', 'left', 'right', 'bottom']) await doubleClick(grab(side));
  await waitFor('四條都回到原位', async () => JSON.stringify(await saved()) === JSON.stringify({ left: 0.1, right: 0.9, top: 0.1, bottom: 0.9 }));
  await waitForPage('中心線回到畫面正中間', `(() => { const m = document.querySelector('.bay .monitor:not(.portrait)'); const r = m.getBoundingClientRect(); const v = m.querySelector('.guide-line.center.vertical').getBoundingClientRect(); const h = m.querySelector('.guide-line.center.horizontal').getBoundingClientRect(); return Math.abs(v.x + v.width / 2 - (r.x + r.width / 2)) <= 1.5 && Math.abs(h.y + h.height / 2 - (r.y + r.height / 2)) <= 1.5; })()`);
});

uiTest('while a clip plays, the guide lines stay visible but the bottom one leaves the player controls clickable', async () => {
  await reset();
  await settings({ guideLines: true });
  const bay = '.bay:has(.monitor:not(.portrait))';
  const ready = `${bay} .clip:not(.photo-item):has(.clip-rename) .clip-open`;
  if (!(await evaluate(`!!document.querySelector(${JSON.stringify(ready)})`))) {
    // 單獨跑這一項時還沒有影片，先錄一小段
    await api('POST', '/api/record/start', {});
    await waitFor('開始錄了', async () => (await serverState()).files.some((f) => f.state === 'recording'), 30_000);
    await sleep(1500);
    await api('POST', '/api/record/stop', {});
    await waitForPage('有傳完的影片', `!!document.querySelector(${JSON.stringify(ready)})`, 60_000);
  }
  // 上、下兩條線的四分之一處，滑鼠點下去會點到什麼
  const under = (side) =>
    evaluate(`(() => {
      const m = document.querySelector('${bay} .monitor');
      m.scrollIntoView({ block: 'center' });
      const r = m.querySelector('.guide-grab[data-side=${side}]').getBoundingClientRect();
      const el = document.elementFromPoint(r.x + r.width / 4, r.y + r.height / 2);
      return el.classList.contains('guide-grab') ? 'grab' : el.tagName;
    })()`);
  if (await evaluate(`!!document.querySelector('${bay} .monitor video')`)) await click(`${bay} .monitor-caption .btn-link:last-child`);
  await waitForPage('看即時畫面', `!document.querySelector('${bay} .monitor video')`);
  assert.equal(await under('bottom'), 'grab', '看即時畫面時，下面那條線抓得到');
  await click(ready);
  await waitForPage('影片放上來', `!!document.querySelector('${bay} .monitor video')`);
  assert.equal(await under('bottom'), 'VIDEO', '播影片時，下面那條線不能擋住播放器的按鈕');
  assert.equal(await under('top'), 'grab', '播影片時，上面那條線還是抓得到');
  assert.equal(await evaluate(`document.querySelectorAll('${bay} .monitor .guide-line').length`), 6, '播影片時六條線都還看得到');
});

uiTest('the dashboard had no script errors', () => {
  assert.deepEqual(pageErrors, []);
});
