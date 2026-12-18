// 模擬一支手機，在沒有實機的情況下測試電腦端：配對 → 連線 → 收到指令就用 ffmpeg
// 產生測試影片（漸層動畫加嗶聲），並照 server/protocol.ts 的流程邊錄邊傳、停止後驗證。
//
// 用法：node tools/fake-phone.ts --model "Pixel 11 Pro" [--tone 660] [--mic usb --mic-name "DJI Mic"] [--server http://127.0.0.1:8787]
//                              [--encoder libx264]（預設 macOS 用硬體編碼 h264_videotoolbox，其他系統用 libx264）
//                              [--orientation portrait]（模擬直拿的手機，預設是橫拿）
//                              [--max-resolution 1080p]（模擬錄不到 4K 的手機，要求更高的解析度時改用 1080p）
//                              [--silent]（錄影中回報沒有聲音）[--hot]（回報手機太熱）[--free-gb 2]（回報手機只剩 2 GB）
//                              [--offline-after 1000 --offline-for 12000]（開始錄影 1 秒後斷線 12 秒：WebSocket 和上傳都連不上）
//                              [--no-photo]（模擬還不能拍照的舊版 App）[--no-flash]（模擬沒有閃光燈的手機，倒數時只顯示螢幕上的倒數）

import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import {
  CHUNK_SIZE,
  type AudioSource,
  type CameraControls,
  type DeviceMessage,
  type Orientation,
  type PairResponse,
  type QrPayload,
  type Resolution,
  type ServerMessage,
  type StopReason,
  type VerifyResponse,
} from '../server/protocol.ts';
import { userDataDir } from '../server/platform.ts';

const { values: args } = parseArgs({
  options: {
    model: { type: 'string', default: 'Pixel 11 Pro' },
    tone: { type: 'string', default: '440' },
    mic: { type: 'string', default: 'builtin' }, // 回報給電腦的收音來源：builtin、usb、wired、other
    'mic-name': { type: 'string', default: 'Fake Mic' }, // 外接麥克風的名稱
    lang: { type: 'string', default: 'zh-TW' }, // 手機的語言，電腦送來的訊息會用這個語言
    server: { type: 'string', default: 'http://127.0.0.1:8787' },
    encoder: { type: 'string', default: process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264' },
    orientation: { type: 'string', default: 'landscape' },
    'max-resolution': { type: 'string', default: '2160p' },
    silent: { type: 'boolean', default: false },
    'no-manual-wb': { type: 'boolean', default: false },
    hot: { type: 'boolean', default: false },
    'free-gb': { type: 'string', default: '180' }, // 回報的手機剩餘空間
    'offline-after': { type: 'string' },
    'offline-for': { type: 'string', default: '10000' },
    'no-photo': { type: 'boolean', default: false },
    'no-flash': { type: 'boolean', default: false },
    'no-beauty': { type: 'boolean', default: false }, // 不支援美顏（例如舊版 App、沒有 ARM 程式庫的手機）
    'beauty-fail': { type: 'boolean', default: false }, // 美顏每一張都失敗，存原圖
  },
});

if (args.orientation !== 'portrait' && args.orientation !== 'landscape') throw new Error('--orientation 只能是 portrait 或 landscape');
const orientation = args.orientation as Orientation;
const portrait = orientation === 'portrait';

const model = args.model;
const slug = model.replace(/\W+/g, '-').toLowerCase();
const dataDir = process.env.RECORDER_DATA_DIR ?? userDataDir(); // 和電腦端同一個資料夾
const home = path.resolve(dataDir, 'fake-phones', slug);
// 依伺服器的埠號分開存，同時開好幾個伺服器測試時才不會連錯
const credsFile = path.join(home, `creds-${new URL(args.server).port || '80'}.json`);
const SIZE: Record<Resolution, string> = { '2160p': '3840x2160', '1440p': '2560x1440', '1080p': '1920x1080', '720p': '1280x720' };
const maxResolution = args['max-resolution'] as Resolution;
if (!(maxResolution in SIZE)) throw new Error('--max-resolution 只能是 2160p、1440p、1080p 或 720p');
// 和真的手機一樣，錄不到要求的解析度時改用這支手機能錄的最大的
const widthOf = (r: Resolution) => Number(SIZE[r].split('x')[0]);
const recordable = (r: Resolution): Resolution => (widthOf(r) > widthOf(maxResolution) ? maxResolution : r);
let resolution: Resolution = '2160p'; // 電腦現在的錄影設定
const PIECE = 4 * 1024 * 1024; // 每次 PUT 的大小
const ZOOM_RANGE: [number, number] = [1, 4]; // 模擬的變焦只能放大（從畫面中間裁切）
const TAIL_GUARD = 256 * 1024; // 錄影中最後這段可能還在寫入，先不傳

const log = (...a: unknown[]) => console.log(`[${model}]`, ...a);
fs.mkdirSync(home, { recursive: true });

// ---------- 配對 ----------

interface Creds {
  deviceId: string;
  token: string;
  url: string;
}

async function pair(): Promise<Creds> {
  // 真的手機是掃 QR Code；模擬器在電腦本機，直接跟伺服器要 QR Code 的內容（本機的 API 只收 JSON）
  const r = await fetch(`${args.server}/api/pairing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (!r.ok) throw new Error(`拿不到配對碼：HTTP ${r.status}`);
  const { payload } = (await r.json()) as { payload: QrPayload };
  const deviceId = crypto.randomUUID();
  const res = await fetch(`${payload.url}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pair: payload.pair, deviceId, model }),
  });
  if (!res.ok) throw new Error(`配對失敗：HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as PairResponse;
  const creds = { deviceId, token: body.deviceToken, url: payload.url };
  fs.writeFileSync(credsFile, JSON.stringify(creds, null, 2));
  log(`配對完成，名稱：${body.name}`);
  return creds;
}

let creds: Creds = fs.existsSync(credsFile) ? JSON.parse(fs.readFileSync(credsFile, 'utf8')) : await pair();
const auth = () => ({ 'X-Device-Token': creds.token });

// ---------- WebSocket（斷線時訊息先排隊，連回來再送） ----------

let ws: WebSocket | undefined;
const outbox: DeviceMessage[] = [];
let clockOffset = 0; // 電腦時間 - 本機時間
let bestRtt = Infinity;
const serverNow = () => Date.now() + clockOffset;

function sendMsg(m: DeviceMessage): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  else if (m.type !== 'status' && m.type !== 'sync' && m.type !== 'audio') outbox.push(m);
}

// 模擬斷線（--offline-after）：WebSocket 斷掉，這段時間連不上電腦，上傳也失敗；手機照樣錄影
let offlineUntil = 0;
const offline = () => Date.now() < offlineUntil;

function goOffline(ms: number): void {
  offlineUntil = Date.now() + ms;
  log(`模擬斷線 ${ms / 1000} 秒`);
  ws?.terminate();
}

function connect(): void {
  if (offline()) {
    setTimeout(connect, offlineUntil - Date.now() + 100);
    return;
  }
  const url = creds.url.replace(/^http/, 'ws') + `/ws/device?token=${encodeURIComponent(creds.token)}`;
  const socket = new WebSocket(url);
  ws = socket;
  socket.on('open', () => {
    log('已連線');
    const camera = { facePriority: true, lockExposure: true, exposureRange: [-2, 2] as [number, number], exposureStep: 1 / 3, manualWhiteBalance: !args['no-manual-wb'], flash: !args['no-flash'] };
    const features = ['preview', 'zoom', 'audio', 'cameraControls', ...(args['no-photo'] ? [] : ['photo']), ...(args['no-photo'] || args['no-beauty'] ? [] : ['beauty'])];
    socket.send(JSON.stringify({ type: 'hello', model, appVersion: 'fake-1', features, camera, lang: args.lang } satisfies DeviceMessage));
    for (const m of outbox.splice(0)) socket.send(JSON.stringify(m));
    bestRtt = Infinity;
    for (let i = 0; i < 5; i++) setTimeout(() => sendMsg({ type: 'sync', t0: Date.now() }), i * 200);
    sendStatus();
  });
  socket.on('message', (raw) => onMessage(JSON.parse(String(raw)) as ServerMessage));
  socket.on('close', async (code) => {
    ws = undefined;
    setPreview(false);
    if (code === 4001) {
      log('電腦說這支手機沒有配對，重新配對');
      try {
        creds = await pair();
      } catch (e) {
        log((e as Error).message);
      }
    }
    setTimeout(connect, 2000);
  });
  socket.on('error', () => {});
}

function onMessage(m: ServerMessage): void {
  switch (m.type) {
    case 'sync': {
      // 取來回時間最短的那次估算時差
      const t2 = Date.now();
      const rtt = t2 - m.t0;
      if (rtt < bestRtt) {
        bestRtt = rtt;
        clockOffset = m.t1 - (m.t0 + t2) / 2;
      }
      break;
    }
    case 'start':
      controlsLocked = m.lockExposure;
      startRecording(m);
      break;
    case 'stop':
      controlsLocked = false;
      stopRecording(m.fileId);
      break;
    case 'welcome':
      setZoom(m.zoom);
      resolution = m.spec.resolution;
      sendStatus();
      log(`電腦上的名稱：${m.name}`);
      break;
    case 'rename':
      log(`電腦上的名稱：${m.name}`);
      break;
    case 'cameraControls':
      if (!controlsLocked) {
        controls = { exposureEv: Math.round(m.exposureEv * 3) / 3, whiteBalance: m.whiteBalance, gains: m.gains };
        sendStatus();
        if (preview) { setPreview(false); setPreview(true); }
      }
      break;
    case 'zoom':
      setZoom(m.ratio);
      log(`變焦改成 ${zoom}×`);
      break;
    case 'preview':
      setPreview(m.on);
      break;
    case 'config':
      resolution = m.resolution;
      sendStatus();
      log(`電腦的錄影設定改成 ${m.resolution}，輔助框 ${m.guide}、輔助線${m.guideLines ? '開' : '關'}，臉部優先${m.facePriority ? '開' : '關'}、鎖定曝光${m.lockExposure ? '開' : '關'}`);
      break;
    case 'photo':
      if (!args['no-photo']) startPhoto(m); // 舊版 App 看不懂這個指令，不理它
      break;
    case 'photoCancel':
      cancelPhoto(m.photoId);
      break;
    case 'error':
      log(m.message);
      break;
  }
}

setInterval(() => sendMsg({ type: 'sync', t0: Date.now() }), 10_000);

// ---------- 狀態 ----------

let battery = 87;
let temperature = 33;

function sendStatus(): void {
  const used = jobs.reduce((n, j) => n + sizeOf(j.file), 0);
  sendMsg({
    type: 'status',
    cameraControls: controls,
    controlsLocked,
    battery: Math.round(battery),
    charging: false,
    temperatureC: temperature,
    freeBytes: Math.max(0, Number(args['free-gb']) * 1e9 - used),
    cameraReady: true,
    recordingFileId: rec?.fileId ?? null,
    audioSource: args.mic as AudioSource,
    audioName: args.mic === 'builtin' ? undefined : args['mic-name'],
    zoom,
    zoomRange: ZOOM_RANGE,
    orientation,
    thermal: args.hot ? 3 : 0,
    videoSize: SIZE[recordable(resolution)].split('x').map(Number) as [number, number],
  });
}

// 錄影中每秒 4 次回報音量：平常約 -20 dBFS，--silent 時是 -90（沒有聲音）
setInterval(() => {
  if (!rec?.announced) return;
  const level = args.silent ? -90 : -22 + Math.random() * 8;
  sendMsg({ type: 'audio', level: Math.round(level * 10) / 10 });
}, 250);

setInterval(() => {
  if (rec?.proc) {
    battery = Math.max(5, battery - 0.03);
    temperature = Math.min(45, temperature + 0.05);
  } else {
    temperature = Math.max(33, temperature - 0.1);
  }
  sendStatus();
}, 2000);

// ---------- 錄影（用 ffmpeg 模擬） ----------

interface Rec {
  fileId: string;
  file: string;
  timer?: NodeJS.Timeout;
  proc?: ChildProcess;
  startedLocal?: number;
  stopReason?: StopReason;
  announce?: () => void; // 回報「開始錄影了」；檔案真的開始寫入才送
  announced?: boolean;
}

let offlineDone = false; // --offline-after 只模擬一次

let rec: Rec | undefined;

// 測試畫面：流動的漸層上有一圈刻度，白點每 3 秒繞一圈，下方是音量表；聲音是每秒嗶一聲。
// 兩支模擬手機同時開始時，白點的位置和嗶聲都會對齊。顏色依手機名稱挑，方便分辨是哪一台。
// 先用 960×540（直拿是 540×960）畫再放大到要求的解析度，4K 也能即時產生。
const PALETTES = [
  { a: ['1c0a0a', 'd11f3a', 'ffb000', '1c0a0a'], b: ['ff4d8d', '1c0a0a'] }, // 紅橘
  { a: ['0a1030', '1d4ed8', '22d3ee', '0a1030'], b: ['8b5cf6', '0a1030'] }, // 藍紫
  { a: ['04140f', '0f766e', '3ddc84', '04140f'], b: ['a3e635', '04140f'] }, // 綠
  { a: ['140b24', '7c3aed', 'f472b6', '140b24'], b: ['fb923c', '140b24'] }, // 粉紫
];

// zoom 大於 1 時從畫面中間裁切再放大，模擬變焦；即時畫面不需要聲音
function testPattern(width: number, height: number, fps: number, withAudio = true): string[] {
  const nameSum = [...model].reduce((n, c) => n + c.codePointAt(0)!, 0);
  const { a, b } = PALETTES[nameSum % PALETTES.length];
  const colors = (list: string[]) => list.map((c, i) => `c${i}=0x${c}`).join(':');
  const R = 150; // 刻度圈的半徑
  const dist = (x: string, y: string) => `hypot(X-(${x}),Y-(${y}))`;
  // 12 個刻度點，3、6、9、12 點鐘的大一點
  const tick = 'round(atan2(Y-H/2,X-W/2)/(PI/6))';
  const tickDist = dist(`W/2+${R + 18}*cos(${tick}*PI/6)`, `H/2+${R + 18}*sin(${tick}*PI/6)`);
  const dial = [
    `110*exp(-pow(${dist('W/2', 'H/2')}-${R},2)/5)`, // 圈
    `230*clip(if(eq(mod(${tick},3),0),3.2,2.2)-${tickDist},0,1)`, // 刻度
    `230*clip(4-${dist('W/2', 'H/2')},0,1)`, // 圓心
  ].join('+');
  const dot = `255*clip(9.5-${dist('18', '18')},0,1)+110*exp(-pow(${dist('18', '18')},2)/50)`;
  const still = (size: string, alpha: string) =>
    `color=c=white@0:s=${size}:r=${fps}:d=${1 / fps},format=rgba,geq=r=255:g=255:b=255:a='min(255,${alpha})',loop=loop=-1:size=1`;
  const input = (graph: string) => ['-re', '-f', 'lavfi', '-i', graph];
  const base = portrait ? '540x960' : '960x540';
  return [
    ...input(`gradients=s=${base}:r=${fps}:n=4:${colors(a)}:seed=3:speed=0.012:type=linear`),
    ...input(`gradients=s=${base}:r=${fps}:n=2:${colors(b)}:seed=9:speed=0.02:type=radial`),
    ...input(`aevalsrc=exprs='0.12*sin(2*PI*${args.tone}*t)+0.4*lt(mod(t,1),0.1)*sin(2*PI*4*${args.tone}*t)':s=48000`),
    ...input(still(base, dial)),
    ...input(still('36x36', dot)),
    ...input(`color=c=black@0:s=${base}:r=${fps},format=rgba`),
    '-filter_complex',
    [
      '[0:v]format=gbrp[a];[1:v]format=gbrp[b];[a][b]blend=all_mode=screen,vignette=angle=PI/5,format=yuv420p[bg]',
      // 白點畫在透明的一層上，lagfun 讓它拖出漸淡的尾巴；張數少的時候衰減快一點，尾巴才一樣長
      `[5:v][4:v]overlay=x='W/2+${R}*cos(2*PI*t/3-PI/2)-w/2':y='H/2+${R}*sin(2*PI*t/3-PI/2)-h/2':format=rgb,lagfun=decay=${(0.9 ** (30 / fps)).toFixed(3)}[dot]`,
      '[bg][3:v]overlay=format=auto[dial];[dial][dot]overlay=format=auto[pic]',
      withAudio ? '[2:a]asplit=2[a][meter]' : '[2:a]anull[meter]',
      `[meter]showvolume=r=${fps}:w=320:h=6:b=0:t=0:v=0:f=0.8:p=0.18:c=0xe6ffffff[vu]`,
      `[pic][vu]overlay=x=(W-w)/2:y=H/2+${R + 52}:format=auto,crop=iw/${zoom}:ih/${zoom},scale=${width}:${height}:flags=fast_bilinear,format=gbrp,colorchannelmixer=rr=${2 ** controls.exposureEv * (controls.whiteBalance === 'manual' ? controls.gains[0] / 2 : 1)}:gg=${2 ** controls.exposureEv * (controls.whiteBalance === 'manual' ? (controls.gains[1] + controls.gains[2]) / 2 : 1)}:bb=${2 ** controls.exposureEv * (controls.whiteBalance === 'manual' ? controls.gains[3] / 2 : 1)},format=yuv420p[v]`,
    ].join(';'),
    ...['-map', '[v]', ...(withAudio ? ['-map', '[a]'] : [])],
  ];
}

// ---------- 變焦與即時畫面 ----------

let zoom = 1;
let controls: CameraControls = { exposureEv: 0, whiteBalance: 'auto', gains: [2, 1, 1, 2] };
let controlsLocked = false;
let preview: ChildProcess | undefined;

function setZoom(ratio: number): void {
  const next = Math.min(ZOOM_RANGE[1], Math.max(ZOOM_RANGE[0], ratio || 1));
  if (next === zoom) return;
  zoom = next;
  sendStatus();
  // 即時畫面重新開一次才會套用；錄影中的影片維持開始時的倍率
  if (preview) {
    setPreview(false);
    setPreview(true);
  }
}

// 每秒 5 張 640×360（直拿是 360×640）的 JPEG。ffmpeg 輸出的 JPEG 一張接一張，用結尾的 FF D9 切開。
function setPreview(on: boolean): void {
  if (!on) {
    preview?.kill();
    preview = undefined;
    return;
  }
  if (preview) return;
  const proc = spawn(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', ...testPattern(portrait ? 360 : 640, portrait ? 640 : 360, 5, false), '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', '-'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  preview = proc;
  let pending = Buffer.alloc(0);
  proc.stdout!.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (let end = pending.indexOf(EOI); end >= 0; end = pending.indexOf(EOI)) {
      const frame = pending.subarray(0, end + 2);
      pending = pending.subarray(end + 2);
      // 網路塞住時丟掉，不要排隊
      if (ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(frame);
    }
  });
  proc.on('exit', () => {
    if (preview === proc) preview = undefined;
  });
}

const EOI = Buffer.from([0xff, 0xd9]);

function startRecording(m: Extract<ServerMessage, { type: 'start' }>): void {
  if (rec || shoot) {
    sendMsg({ type: 'recordingFailed', fileId: m.fileId, error: '這支手機已經在錄影', code: 'busy' });
    return;
  }
  const r: Rec = { fileId: m.fileId, file: path.join(home, m.fileName) };
  rec = r;
  const delay = Math.max(0, m.startAt - serverNow());
  r.timer = setTimeout(() => {
    const [width, height] = SIZE[recordable(m.resolution)].split('x').map(Number);
    // 真的手機直拿時照樣錄橫的畫面，在檔案裡記著播放時要轉 90°。ffmpeg 即時編碼時寫不了這個記號，所以模擬手機直接錄直的。
    const ffmpegArgs = [
      ...['-hide_banner', '-loglevel', 'error'],
      ...testPattern(portrait ? height : width, portrait ? width : height, m.fps),
      ...['-t', String(m.maxDurationSec)],
      // macOS 預設用硬體編碼比較省 CPU；CI 的虛擬機沒有硬體編碼，用 --encoder libx264
      ...['-c:v', args.encoder, ...(args.encoder === 'libx264' ? ['-preset', 'veryfast'] : [])],
      ...['-b:v', String(m.bitrate), '-c:a', 'aac', '-b:a', '128k'],
      ...['-y', r.file],
    ];
    const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    r.proc = proc;
    r.startedLocal = Date.now();
    let stderr = '';
    proc.stderr!.on('data', (d) => (stderr += d));
    proc.on('exit', (code) => onRecordingEnded(r, code, stderr));
    jobs.push({ fileId: r.fileId, file: r.file, sent: 0 });
    // 和真的手機一樣，檔案真的開始寫入才回報開始了（ffmpeg 啟動要一點時間，每台機器快慢不一）
    r.announce = () => {
      if (r.announced) return;
      r.announced = true;
      clearInterval(watch);
      sendMsg({ type: 'recordingStarted', fileId: r.fileId, startedAt: Math.round(serverNow()), width, height, orientation, audioChannels: 1 });
      log(`開始錄影 ${m.fileName}（${recordable(m.resolution)}，最長 ${m.maxDurationSec} 秒）`);
      if (args['offline-after'] && !offlineDone) {
        offlineDone = true;
        setTimeout(() => goOffline(Number(args['offline-for'])), Number(args['offline-after']));
      }
    };
    const watch = setInterval(() => sizeOf(r.file) > 0 && r.announce?.(), 20);
  }, delay);
}

function stopRecording(fileId: string): void {
  if (!rec || rec.fileId !== fileId) return;
  if (!rec.proc) {
    clearTimeout(rec.timer);
    sendMsg({ type: 'recordingFailed', fileId, error: '還沒開始就取消了', code: 'cancelled' });
    rec = undefined;
    return;
  }
  rec.stopReason = 'user';
  rec.proc.stdin!.write('q'); // 讓 ffmpeg 正常收尾，MP4 才會完整
}

function onRecordingEnded(r: Rec, code: number | null, stderr: string): void {
  r.announce?.(); // 還沒寫入就停了，也要先說開始過
  rec = undefined;
  controlsLocked = false;
  sendStatus(); // 和真的 App 一樣，停止後馬上回報
  const job = jobs.find((j) => j.fileId === r.fileId);
  if (code !== 0 || !job) {
    const detail = `ffmpeg exit code ${code}: ${stderr.trim()}`;
    sendMsg({ type: 'recordingFailed', fileId: r.fileId, error: detail, code: 'recorderError', detail });
    return;
  }
  const size = sizeOf(r.file);
  const probed = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', r.file], { encoding: 'utf8' }));
  const durationMs = Number.isFinite(probed) ? Math.round(probed * 1000) : Date.now() - r.startedLocal!;
  const reason = r.stopReason ?? 'maxDuration';
  job.size = size;
  job.durationMs = durationMs;
  sendMsg({ type: 'recordingStopped', fileId: r.fileId, reason, durationMs, size });
  log(`停止錄影（${reason}），${(size / 1e6).toFixed(1)} MB`);
}

// ---------- 拍照（用 ffmpeg 產生測試畫面的 JPEG） ----------

interface Shoot {
  photoId: string;
  timers: NodeJS.Timeout[];
  taken: number;
  width: number;
  height: number;
  beauty: boolean; // 電腦要求美顏（模擬手機不真的處理畫面，只照實回報）
}

interface PhotoJob {
  photoId: string;
  index: number;
  file: string;
  takenAt: number; // 電腦時間
  last: boolean; // 這一組的最後一張，傳完時寫一行紀錄
  retryAt?: number;
}

let shoot: Shoot | undefined;
const photoJobs: PhotoJob[] = [];

// 照片大小：不超過電腦要求的、也不超過這支手機能拍的最大 16:9；直拿時是直的
function photoDims(maxWidth: number, maxHeight: number): [number, number] {
  const [w, h] = SIZE[maxResolution].split('x').map(Number);
  const width = Math.min(maxWidth, w);
  const height = Math.min(maxHeight, h, Math.round((width * 9) / 16));
  return portrait ? [height, width] : [width, height];
}

// 和電腦上一樣的檔名：單張是 fileName；連拍放在 fileName 資料夾裡，每張是 <資料夾>_001.jpg
const photoFile = (m: Extract<ServerMessage, { type: 'photo' }>, i: number): string =>
  m.mode === 'burst' ? path.join(home, m.fileName, `${m.fileName}_${String(i + 1).padStart(3, '0')}.jpg`) : path.join(home, m.fileName);

function startPhoto(m: Extract<ServerMessage, { type: 'photo' }>): void {
  if (rec || shoot) {
    sendMsg({ type: 'photoFailed', photoId: m.photoId, code: 'busy' });
    return;
  }
  const [width, height] = photoDims(m.width, m.height);
  const s: Shoot = { photoId: m.photoId, timers: [], taken: 0, width, height, beauty: !!m.beauty };
  shoot = s;
  // 先把每一張都產生好（像相機的感光元件一直在出畫面），時間到了才算拍到。產生時不用 -re，不必照實際時間慢慢跑
  fs.mkdirSync(path.dirname(photoFile(m, 0)), { recursive: true });
  const fps = m.intervalMs ? 1000 / m.intervalMs : 1;
  const output = m.mode === 'burst' ? ['-start_number', '1', path.join(home, m.fileName, `${m.fileName}_%03d.jpg`)] : ['-update', '1', photoFile(m, 0)];
  const ready = new Promise<void>((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', ...testPattern(width, height, fps, false).filter((a) => a !== '-re'), '-frames:v', String(m.count), '-q:v', '3', '-y', ...output],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    proc.stderr!.on('data', (d) => (stderr += d));
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `ffmpeg exit code ${code}`))));
  });
  const first = m.startAt + m.countdownSec * 1000;
  const flash = m.flash && !args['no-flash'] ? '，每秒閃一下手電筒提醒' : '';
  const b = m.beauty;
  const beauty = b ? `，美顏（磨皮 ${b.smoothing}、美白 ${b.whiteness}、瘦臉 ${b.thinFace}、大眼 ${b.bigEye}）` : '';
  log(m.mode === 'burst' ? `倒數 ${m.countdownSec} 秒後連拍 ${m.count} 張（每 ${m.intervalMs / 1000} 秒）${flash}${beauty}` : `倒數 ${m.countdownSec} 秒後拍照${flash}${beauty}`);
  for (let i = 0; i < m.count; i++) {
    const at = first + i * m.intervalMs;
    s.timers.push(
      setTimeout(() => {
        if (shoot !== s) return;
        s.taken = i + 1;
        const last = i === m.count - 1;
        // 模擬手機回報的是感光元件的時間，所以就是預定的時間
        ready.then(() => photoJobs.push({ photoId: m.photoId, index: i, file: photoFile(m, i), takenAt: at, last }), () => {});
        if (last) finishPhoto(s);
      }, Math.max(0, at - serverNow())),
    );
  }
  ready.catch((e: Error) => {
    if (shoot !== s) return;
    for (const t of s.timers) clearTimeout(t);
    shoot = undefined;
    sendMsg({ type: 'photoFailed', photoId: m.photoId, code: 'captureFailed', detail: e.message });
  });
}

function finishPhoto(s: Shoot): void {
  for (const t of s.timers) clearTimeout(t);
  if (shoot === s) shoot = undefined;
  const beautyFailed = s.beauty && args['beauty-fail'] ? s.taken : undefined;
  sendMsg({ type: 'photoDone', photoId: s.photoId, taken: s.taken, width: s.width, height: s.height, orientation, ...(beautyFailed ? { beautyFailed } : {}) });
  log(`拍完了，${s.taken} 張（${s.width}×${s.height}）${beautyFailed ? `，美顏失敗 ${beautyFailed} 張，存原圖` : ''}`);
}

// 還沒拍第一張就整組取消；連拍到一半就停在那裡，已經拍到的照樣傳
function cancelPhoto(photoId: string): void {
  const s = shoot;
  if (!s || s.photoId !== photoId) return;
  if (s.taken) return finishPhoto(s);
  for (const t of s.timers) clearTimeout(t);
  shoot = undefined;
  sendMsg({ type: 'photoFailed', photoId, code: 'cancelled' });
  log('倒數中取消拍照');
}

async function putPhoto(job: PhotoJob): Promise<void> {
  if (offline()) throw new Error('模擬斷線中');
  const data = await fs.promises.readFile(job.file);
  const res = await fetch(`${creds.url}/api/photo-upload/${job.photoId}/${job.index}`, {
    method: 'PUT',
    headers: {
      ...auth(),
      'Content-Type': 'image/jpeg',
      'X-Sha256': crypto.createHash('sha256').update(data).digest('hex'),
      'X-Taken-At': String(Math.round(job.takenAt)),
    },
    body: data,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new UploadError(res.status, body);
}

// ---------- 上傳 ----------

interface Job {
  fileId: string;
  file: string;
  sent: number;
  size?: number; // 錄完才知道
  durationMs?: number;
  retryAt?: number;
}

const jobs: Job[] = [];

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

async function readRange(file: string, start: number, length: number): Promise<Buffer<ArrayBuffer>> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

class UploadError extends Error {
  status: number;
  body: { receivedBytes?: number; error?: string };
  constructor(status: number, body: { receivedBytes?: number; error?: string }) {
    super(`HTTP ${status} ${body.error ?? ''}`);
    this.status = status;
    this.body = body;
  }
}

async function call<T>(method: string, urlPath: string, body?: Buffer<ArrayBuffer> | object): Promise<T> {
  if (offline()) throw new Error('模擬斷線中');
  const bytes = Buffer.isBuffer(body) ? (body as Buffer<ArrayBuffer>) : undefined;
  const res = await fetch(`${creds.url}${urlPath}`, {
    method,
    headers: { ...auth(), 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' },
    body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new UploadError(res.status, data);
  return data as T;
}

async function sendRange(job: Job, start: number, end: number): Promise<void> {
  for (let offset = start; offset < end; ) {
    const piece = await readRange(job.file, offset, Math.min(PIECE, end - offset));
    if (!piece.length) break;
    await call('PUT', `/api/upload/${job.fileId}?offset=${offset}`, piece);
    offset += piece.length;
    if (offset > job.sent) job.sent = offset;
  }
}

async function chunkHashes(file: string, size: number): Promise<string[]> {
  const hashes: string[] = [];
  for (let start = 0; start < size; start += CHUNK_SIZE) {
    const data = await readRange(file, start, Math.min(CHUNK_SIZE, size - start));
    hashes.push(crypto.createHash('sha256').update(data).digest('hex'));
  }
  return hashes;
}

async function step(job: Job): Promise<boolean> {
  const limit = job.size ?? Math.max(0, sizeOf(job.file) - TAIL_GUARD);
  if (job.sent < limit) await sendRange(job, job.sent, limit);
  if (job.size === undefined || job.sent < job.size) return false;

  // 錄完了：通知電腦開始算雜湊，自己也同時算，然後比對、補傳不一樣的分段
  await call('POST', `/api/upload/${job.fileId}/finish`, { size: job.size, durationMs: job.durationMs ?? 0 });
  const hashes = await chunkHashes(job.file, job.size);
  for (let round = 0; round < 3; round++) {
    const v = await call<VerifyResponse>('POST', `/api/upload/${job.fileId}/verify`, { chunkSize: CHUNK_SIZE, hashes });
    if (v.ok) {
      log(`已傳到電腦並驗證通過${round ? `（補傳 ${round} 次）` : ''}`);
      return true;
    }
    for (const i of v.resend) await sendRange(job, i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, job.size));
  }
  throw new Error('補傳三次還是對不上');
}

async function uploadLoop(): Promise<void> {
  for (;;) {
    for (const job of [...photoJobs]) {
      if (job.retryAt && Date.now() < job.retryAt) continue;
      try {
        await putPhoto(job);
        photoJobs.splice(photoJobs.indexOf(job), 1);
        if (job.last) log(`照片已傳到電腦（${path.basename(job.file)}）`);
      } catch (e) {
        if (e instanceof UploadError && e.status === 404) {
          // 電腦不認得這組照片（例如在電腦上被刪掉了）：不要再傳，照片留在手機上
          photoJobs.splice(photoJobs.indexOf(job), 1);
          log(`電腦不認得這組照片，${path.basename(job.file)} 留在手機上`);
        } else {
          job.retryAt = Date.now() + 3000;
          log(`照片上傳暫停，3 秒後重試：${(e as Error).message}`);
        }
      }
    }
    for (const job of [...jobs]) {
      if (job.retryAt && Date.now() < job.retryAt) continue;
      try {
        if (await step(job)) jobs.splice(jobs.indexOf(job), 1);
        job.retryAt = undefined;
      } catch (e) {
        job.retryAt = Date.now() + 3000;
        if (e instanceof UploadError && e.status === 409 && e.body.receivedBytes !== undefined) {
          job.sent = e.body.receivedBytes; // 電腦收到的跟我們以為的不一樣，從電腦的進度接著傳
          job.retryAt = undefined;
        } else {
          log(`上傳暫停，3 秒後重試：${(e as Error).message}`);
          // 連不上之前那次 PUT 可能其實有寫進去，下次從電腦實際收到的位置繼續
          call<{ receivedBytes: number }>('GET', `/api/upload/${job.fileId}`)
            .then((r) => (job.sent = Math.min(r.receivedBytes, job.size ?? Infinity)))
            .catch(() => {});
        }
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

connect();
void uploadLoop();

process.on('SIGINT', () => {
  preview?.kill();
  rec?.proc?.stdin?.write('q');
  setTimeout(() => process.exit(0), 300);
});
