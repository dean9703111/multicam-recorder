import { html, render, useEffect, useLayoutEffect, useRef, useState } from '/vendor/preact-htm.js';
import { samplePixels, difference, matchControls } from '/color-match.js';
import { getLang, listJoin, resolveLang, setLang, tr } from '/i18n.js';
import { beautyMissing, beautyOn, busyReason, canPhotoOn, canRecordOn, flashCueOn, isActive, isCapturing, photoPhase, photoStatus, stepByKey } from '/capture.js';
import { GUIDE_EDGES, guideCenter, guideStyle, moveGuideEdge } from '/guide.js';

// 介面文字都在 i18n.js；這裡的 tr(key) 依目前的語言取字
const stateLabel = (s) => tr(`state.${s}`);
const stopNote = (reason) => (['maxDuration', 'storageFull', 'fileSizeLimit', 'error'].includes(reason) ? tr(`stop.${reason}`) : '');
const guideLabel = (g) => tr(`guide.${g}`);
const orientationLabel = (o) => tr(`orientation.${o}`);

// ---------- 小工具 ----------

function fmtBytes(n) {
  if (n == null) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.round(n / 1e3)} KB`;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

const fmtRate = (bps) => (bps >= 1e6 ? `${(bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1)} MB/s` : `${Math.round(bps / 1e3)} KB/s`);

// 1800 → 「30 分鐘」；不是整分鐘時用秒
const fmtDuration = (sec) => (sec % 60 === 0 ? tr('unit.min', { n: sec / 60 }) : tr('unit.sec', { n: sec }));

const fmtDate = (ms) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

// 新專案的預設名稱：2026-10-20，同一天第二個專案是 2026-10-20-2
function newProjectName(state) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  let name = base;
  for (let i = 2; state.projects.some((x) => x.name === name); i++) name = `${base}-${i}`;
  return name;
}

// 「在 Finder 中顯示」的說法依電腦的系統而定
const revealLabel = (state) => tr(state.platform === 'darwin' || state.platform === 'win32' ? `reveal.${state.platform}` : 'reveal.other');

// 收音來源：新版 App 回報種類和麥克風名稱，由這裡依語言顯示；舊版 App 直接送中文說明
function micLabel(st) {
  const source = st.audioSource;
  if (source === 'builtin') return tr('mic.builtin');
  if (source === 'usb' || source === 'wired' || source === 'other') return tr(`mic.${source}`, { name: st.audioName || '?' });
  return st.audioInput;
}
const externalMic = (st) =>
  st.audioSource ? st.audioSource === 'usb' || st.audioSource === 'wired' : /^(外接|耳機孔)/.test(st.audioInput ?? '');

// X-Lang：伺服器的錯誤訊息用和控制台一樣的語言。一律送 JSON：伺服器只收控制台自己送的 JSON（擋跨站請求）。
async function post(path, body = {}) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lang': getLang() },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(tr('error.network')); // 不要只顯示「Failed to fetch」
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data });
  return data;
}

const resolutionOf = (state) => state.resolutions.find((r) => r.id === state.settings.resolution) ?? state.resolutions[0];
const bytesPerTake = (state, r) => (r.bitrate / 8) * state.limits.maxDurationSec;
// 實際尺寸對應到選項名稱，例如 3840×2160 → 4K
const sizeLabel = (state, w, h) => state.resolutions.find((r) => r.width === w && r.height === h)?.label ?? `${w}×${h}`;
// 手機錄不到選的解析度時，會改用不超過它的最大 16:9。回傳實際會錄的大小；錄得到或舊版 App 沒有回報時是 null
const fallbackOf = (state, device) => {
  const v = device.status.videoSize;
  const r = resolutionOf(state);
  return v && (v[0] !== r.width || v[1] !== r.height) ? sizeLabel(state, v[0], v[1]) : null;
};
// 顯示用的路徑，用伺服器那台電腦的分隔符號（Windows 是 \）
const joinPath = (state, ...parts) => parts.join(state.sep);
// 可以移到垃圾桶的影片：傳完的和失敗的。錄影中、傳輸中的不能刪。
const canTrash = (f) => f.state === 'ready' || f.state === 'failed';
// ---------- 拍照 ----------

// 連拍每台幾張：秒數 ÷ 間隔
const burstCount = (state) => Math.min(state.photoOptions.maxPhotos, Math.round((state.settings.burstSeconds * 1000) / state.settings.burstIntervalMs));
// 連拍裡第 index 張的檔名（和電腦端 photo.ts 的 burstFileName 一樣）
const shotName = (e, index) => (e.mode === 'burst' ? `${e.name}_${String(index + 1).padStart(3, '0')}.jpg` : e.name);
// 照片的狀態借用影片的顏色：拍攝中像錄影中、傳輸中一樣、完成是綠的
const PHOTO_CHIP = { capturing: 'recording', uploading: 'finishing', ready: 'ready', failed: 'failed' };
// 拍照進度的文字：準備、倒數幾秒、連拍到第幾張、存檔中
const photoStatusText = (phase) =>
  phase.kind === 'countdown'
    ? tr('photo.readoutCountdown', { n: phase.sec })
    : phase.kind === 'shooting'
      ? tr('photo.readoutShooting', phase)
      : tr(phase.kind === 'preparing' ? 'photo.readoutPreparing' : 'photo.readoutSaving');
// 要打字的欄位：快捷鍵在這裡面不觸發
const TYPING = 'textarea, select, input:not([type=radio], [type=checkbox], [type=range])';

// 拍照設定做不到的手機：沒有閃光燈（只顯示螢幕上的倒數）。App 太舊不能拍照的，寫在那支手機的卡片上
function photoNotes(state) {
  const notes = [];
  for (const d of state.devices.filter((x) => x.online)) {
    if (d.features.includes('photo') && flashCueOn(state.settings) && d.camera && d.camera.flash === false) notes.push(tr('photo.noFlash', { name: d.name }));
  }
  return notes;
}

// 美顏做不到的手機：寫在選單的美顏那一組裡，緊接在等級下面
const beautyNotes = (state) =>
  state.devices.filter((d) => d.online && beautyMissing(state.settings, d)).map((d) => tr('photo.noBeauty', { name: d.name }));

// 美顏用了哪兩級，例如「美顏：磨皮美白「中」、瘦臉大眼「輕」」（頂列標籤和照片清單滑過去看得到）
const beautySummary = (skin, shape) => tr('photo.beautySummary', { skin: tr(`photo.level.${skin}`), shape: tr(`photo.level.${shape}`) });

// 段數：同一次按開始錄的算一段
const countTakes = (files) => new Set(files.map((f) => f.takeId)).size;
const sumBytes = (files) => files.reduce((n, f) => n + ((f.state === 'ready' ? f.size : f.receivedBytes) ?? 0), 0);

// 把資料夾或檔案拖進瀏覽器時，Chrome 會直接打開它、蓋掉控制台，所以一律攔下來
for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => e.preventDefault());

// 提示音（設定裡可以關）：剩 3 分鐘時三聲短的，到上限自動停止時兩聲往下的。
// 瀏覽器規定要先有使用者操作才能出聲，所以第一次按鍵或點擊時才建立。
let audio;
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, () => {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') audio.resume();
  });
}

function playTones(freqs, gap) {
  if (!audio) return;
  const t0 = audio.currentTime;
  freqs.forEach((freq, i) => {
    const at = t0 + i * gap;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.12, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.2);
  });
}
const beep = () => playTones([880, 880, 880], 0.32);
const stopChime = () => playTones([660, 440], 0.4);

// 最近一段如果是到上限自動停止的（之後還沒再開始），回傳那一段的影片
function autoStoppedTake(state) {
  if (state.files.some(isActive)) return null;
  const latest = state.files.filter((f) => !f.trimmedFrom).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!latest) return null;
  const files = state.files.filter((f) => f.takeId === latest.takeId);
  return files.some((f) => f.stopReason === 'maxDuration') ? { takeId: latest.takeId, files } : null;
}

// 最近一段裡提早停下來的影片（其他台可能還在錄）：手機空間滿了、碰到單一影片的大小上限、App 被中斷
function earlyStops(state) {
  const latest = state.files.filter((f) => !f.trimmedFrom).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!latest) return [];
  return state.files.filter((f) => f.takeId === latest.takeId && ['storageFull', 'fileSizeLimit', 'error'].includes(f.stopReason));
}

// 版本比較：a 比 b 舊就回傳 true；看不懂的版本號（例如開發中的版本）不算舊
function isOlder(a, b) {
  const pa = /^(\d+)\.(\d+)\.(\d+)/.exec(a ?? '');
  const pb = /^(\d+)\.(\d+)\.(\d+)/.exec(b ?? '');
  if (!pa || !pb) return false;
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]);
  return false;
}

// ---------- 音量表 ----------

// 伺服器每秒送幾次 { type: 'levels' }，直接更新各台的音量條，不重畫整頁
const levels = new Map(); // 手機 ID → dBFS
const levelViews = new Set();
function onLevels(next) {
  levels.clear();
  for (const [id, value] of Object.entries(next ?? {})) levels.set(id, value);
  for (const update of levelViews) update();
}

// ---------- 即時畫面 ----------

// 收到的 JPEG 直接換到 <img> 上，不經過 Preact，一秒好幾張也不會整頁重畫
const liveViews = new Map(); // 手機 ID → Set<{ img, url, at, onFrame }>，比對區與監看區共用串流
let uiSocket = null;

// 告訴伺服器目前畫面上要看哪幾台的即時畫面，沒在看的手機就不用傳
function sendWatchList() {
  if (uiSocket?.readyState === WebSocket.OPEN) uiSocket.send(JSON.stringify({ type: 'watch', deviceIds: [...liveViews.keys()] }));
}

// 換語言：伺服器會用新的語言重送一次狀態（錯誤訊息、硬碟格式這些伺服器給的文字）
function switchLang(lang) {
  setLang(lang);
  if (uiSocket?.readyState === WebSocket.OPEN) uiSocket.send(JSON.stringify({ type: 'lang', lang }));
}

// 格式：1 個位元組的手機 ID 長度、手機 ID、JPEG
function onPreviewFrame(buffer) {
  const bytes = new Uint8Array(buffer);
  const id = new TextDecoder().decode(bytes.subarray(1, 1 + bytes[0]));
  const view = liveViews.get(id);
  if (!view) return;
  for (const item of view) {
    if (!item.img) continue;
    const old = item.url;
    item.url = URL.createObjectURL(new Blob([bytes.subarray(1 + bytes[0])], { type: 'image/jpeg' }));
    item.img.src = item.url;
    if (old) URL.revokeObjectURL(old);
  }
}

// ---------- 資料 ----------

function useServerState() {
  const [state, setState] = useState(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let ws;
    let timer;
    let closed = false;
    const connect = () => {
      ws = new WebSocket(`ws://${location.host}/ws/ui?lang=${getLang()}`);
      ws.binaryType = 'arraybuffer';
      uiSocket = ws;
      ws.onopen = () => {
        setConnected(true);
        sendWatchList(); // 重新連上後要再說一次
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return onPreviewFrame(e.data);
        const m = JSON.parse(e.data);
        if (m.type === 'state') setState({ ...m, clockOffset: m.serverTime - Date.now() });
        if (m.type === 'levels') onLevels(m.levels);
      };
      ws.onclose = () => {
        setConnected(false);
        if (!closed) timer = setTimeout(connect, 1500);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, []);
  return [state, connected];
}

function useNow(interval) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(t);
  }, [interval]);
  return now;
}

// 值剛變的那一小段時間回傳 true。頂列的按鈕會在原地換成另一個動作（開始 ⇄ 停止、拍照 → 取消），
// 剛換過來時先不收點擊，連點兩下才不會變成「開始了又馬上停止」；到上限自動停止的那一刻剛好去按停止，也不會變成又開始一段
function useJustChanged(value, ms = 800) {
  const last = useRef({ value, at: 0 });
  const [, redraw] = useState(0);
  // 在按鈕換過去的那一次繪製就算「剛變」，不等畫完才記：電腦很忙的時候，中間那一格也收得到點擊
  if (last.current.value !== value) last.current = { value, at: Date.now() };
  const { at } = last.current;
  useEffect(() => {
    if (!at) return;
    const timer = setTimeout(() => redraw((n) => n + 1), Math.max(0, at + ms - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [at]);
  return Date.now() - at < ms;
}

// ---------- 主畫面 ----------

function App() {
  const [state, connected] = useServerState();
  const now = useNow(250);
  const [modal, setModal] = useState(null); // { kind: 'pair' | 'settings' | 'newProject' | 'endProject' | 'removeDevice' | 'trash' | 'ffmpeg', … }
  const [menu, setMenu] = useState(null); // 'project' | 'spec'
  const [selection, setSelection] = useState(null); // 選取模式中勾選的影片 ID；null 表示不在選取模式
  const [toast, setToast] = useState(null);
  const [dismissed, setDismissed] = useState(() => new Set()); // 按過「知道了」的提醒
  const warnedTakes = useRef(new Set());
  const chimedTakes = useRef(null); // 已經響過「自動停止」的段落；第一次載入時先把現有的記起來，不響
  const live = useRef(null); // 快捷鍵要看的最新狀態（按鍵的處理只在對話框、選單變動時重新綁定）
  live.current = { state, selection };

  const notify = (text, kind = 'info', action) => setToast({ text, kind, action, id: Date.now() });
  const dismiss = (key) => setDismissed((cur) => new Set(cur).add(key));
  const run = async (fn) => {
    try {
      const r = await fn();
      if (r?.skipped?.length) notify(listJoin(r.skipped), 'warn');
    } catch (e) {
      notify(e.message, 'error');
    }
  };
  // 還沒有專案就先請使用者新增；錄到一半一定會出事的狀況（空間、電量）先問過再開始
  const start = async (deviceIds) => {
    try {
      const r = await post('/api/record/start', { deviceIds });
      if (r.skipped?.length) notify(listJoin(r.skipped), 'warn');
    } catch (e) {
      if (e.data?.confirm) return setModal({ kind: 'confirmStart', warnings: e.data.confirm, deviceIds });
      if (!e.data?.needProject) return notify(e.message, 'error');
      setModal({ kind: 'newProject' });
      notify(tr('toast.needProject'), 'warn');
    }
  };
  const stop = (deviceIds) => run(() => post('/api/record/stop', { deviceIds }));
  // 全部停止：手機回報停下來要一點時間，這段時間停止鈕先灰掉，看得出已經按到了，不會再按一次
  const [stopAskedAt, setStopAskedAt] = useState(0);
  const stopAll = () => {
    setStopAskedAt(Date.now());
    return stop();
  };
  // 拍照：照「拍照」選單的設定（單張或連拍、倒數幾秒），每台手機同時拍
  const takePhoto = async (deviceIds) => {
    try {
      const r = await post('/api/photo/start', { deviceIds });
      if (r.skipped?.length) notify(listJoin(r.skipped), 'warn');
    } catch (e) {
      if (!e.data?.needProject) return notify(e.message, 'error');
      setModal({ kind: 'newProject' });
      notify(tr('toast.needProjectPhoto'), 'warn');
    }
  };
  const cancelPhoto = () => run(() => post('/api/photo/cancel'));
  const closeModal = () => setModal(null);
  // 先把正在播放的影片關掉再搬，Windows 上檔案開著時可能搬不動
  const trash = async (ids) => {
    for (const v of document.querySelectorAll('video')) {
      if (!ids.includes(v.dataset.fileId)) continue;
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    // Windows 放不進資源回收筒（檔案太大）時會跳出確認視窗，可能藏在瀏覽器後面
    const slow = state.platform === 'win32' && setTimeout(() => notify(tr('toast.trashSlowWin', { trash: state.trashName }), 'warn'), 3000);
    try {
      const r = await post('/api/files/trash', { fileIds: ids });
      notify(tr('toast.trashed', { n: r.trashed, trash: state.trashName }), 'info', {
        label: tr('toast.openTrash', { trash: state.trashName }),
        onClick: () => run(() => post('/api/open-trash')),
      });
      setSelection(null);
    } finally {
      clearTimeout(slow);
    }
  };
  const toggleSelected = (id) =>
    setSelection((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  useEffect(() => {
    if (!toast) return;
    // 錯誤停久一點，來得及看完；有按鈕的也是，來得及按
    const t = setTimeout(() => setToast(null), toast.kind === 'error' ? 10_000 : toast.action ? 8000 : 4500);
    return () => clearTimeout(t);
  }, [toast]);

  // 選單打開時，點其他地方就關掉
  useEffect(() => {
    if (!menu) return;
    const close = (e) => !e.target.closest('.menu-anchor') && setMenu(null);
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu]);

  // 快捷鍵：R 全部開始、S 全部停止、P 全部拍照、Esc 取消拍照。在要打字的欄位裡、或按著 ⌘/Ctrl（例如 ⌘R 重新整理）時不觸發；
  // 單選鈕、滑桿（例如剛調完變焦）不用打字，照樣有效。
  // R／S／P 永遠有反應：選單開著就先關掉再執行；對話框開著時提醒先關掉；手機都在拍照或錄影、按鈕灰掉時，用一則提醒說為什麼。
  useEffect(() => {
    const onKey = (e) => {
      const { state: now, selection: picking } = live.current;
      if (e.key === 'Escape') {
        // 先關對話框和選單，再離開選取模式；都沒有時，正在拍照就取消（在要打字的欄位裡按 Esc 只是不打了，不算）
        if (modal || menu) {
          setMenu(null);
          setModal(null);
        } else if (picking) setSelection(null);
        else if (now?.photos.some(isCapturing) && !e.repeat && !e.target.closest?.(TYPING)) cancelPhoto();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (e.target.closest?.(TYPING)) return;
      const k = e.key.toLowerCase();
      if (k !== 'r' && k !== 's' && k !== 'p') return;
      if (modal) return notify(tr('toast.modalOpen'), 'warn');
      if (menu) setMenu(null);
      if (k === 's') return stopAll();
      const action = k === 'p' ? 'photo' : 'record';
      const reason = now && busyReason(action, now.devices, now.files, now.photos);
      if (reason) return notify(tr(`busy.${action}.${reason}`), 'warn');
      if (k === 'r') start();
      else takePhoto();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, menu]);

  // 剩 3 分鐘：同一次錄影只響一次。到上限自動停止：響一次不一樣的聲音。設定裡可以關。
  useEffect(() => {
    if (!state) return;
    const t = now + state.clockOffset;
    for (const f of state.files) {
      if (f.state !== 'recording' || !f.startedAt) continue;
      const left = f.spec.maxDurationSec * 1000 - (t - f.startedAt);
      if (left <= state.limits.warnBeforeSec * 1000 && !warnedTakes.current.has(f.takeId)) {
        warnedTakes.current.add(f.takeId);
        if (state.settings.sounds) beep();
      }
    }
    const stopped = [autoStoppedTake(state)?.takeId, ...earlyStops(state).map((f) => f.id)].filter(Boolean);
    if (chimedTakes.current === null) chimedTakes.current = new Set(stopped);
    else if (stopped.some((id) => !chimedTakes.current.has(id))) {
      for (const id of stopped) chimedTakes.current.add(id);
      if (state.settings.sounds) stopChime();
    }
  }, [state, now]);

  // 分頁標題跟著狀態：切到別的分頁看稿，也看得出還在不在錄
  const recordingNow = !!state?.files.some(isActive);
  const recFlipped = useJustChanged(recordingNow);
  const shotFlipped = useJustChanged(!!state?.photos.some(isCapturing));
  useEffect(() => {
    if (!state) return;
    const t = now + state.clockOffset;
    const live = state.files.filter((f) => f.state === 'recording' && f.startedAt);
    const offline = state.devices.filter((d) => !d.online && state.files.some((f) => f.deviceId === d.id && isActive(f))).length;
    if (offline) document.title = tr('title.offline', { n: offline });
    else if (live.length) document.title = tr('title.rec', { time: fmtClock(Math.max(...live.map((f) => t - f.startedAt))) });
    else if (autoStoppedTake(state) && !dismissed.has(`take:${autoStoppedTake(state).takeId}`)) document.title = tr('title.stopped');
    else document.title = tr('page.title');
  });

  // 錄影中保持螢幕不關：電腦睡著的話，控制台看不到狀態，也沒辦法按停止
  useEffect(() => {
    if (!recordingNow || !navigator.wakeLock) return;
    let lock = null;
    let cancelled = false;
    const acquire = () =>
      navigator.wakeLock.request('screen').then(
        (l) => (cancelled ? l.release() : (lock = l)),
        () => {},
      );
    const onVisible = () => document.visibilityState === 'visible' && acquire();
    acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => {});
    };
  }, [recordingNow]);

  if (!state) return html`<div class="boot">${tr('boot')}</div>`;

  // 語言照設定，自動時跟著瀏覽器
  const lang = resolveLang(state.settings.language);
  if (lang !== getLang()) switchLang(lang);

  const t = now + state.clockOffset;
  const online = state.devices.filter((d) => d.online);
  const recording = state.files.some(isActive);
  // 沒在錄影、也沒在拍照的手機才能開始錄影
  const canStart = online.some((d) => canRecordOn(d, state.files, state.photos));
  // 手機多時，每台的監看區縮小，播放器點了才打開
  const compact = state.devices.length > 3;
  const toggleMenu = (name) => setMenu(menu === name ? null : name);
  const fromMenu = (fn) => () => {
    setMenu(null);
    fn();
  };
  const pending = state.files.filter((f) => f.state === 'finishing').length;
  // 頂列的 REC：最久的那台錄了多久、幾台在錄
  const liveFiles = state.files.filter((f) => f.state === 'recording' && f.startedAt);
  const recInfo = liveFiles.length ? { time: fmtClock(Math.max(...liveFiles.map((f) => t - f.startedAt))), n: liveFiles.length } : null;
  // 有手機在錄、也有手機還能開始（例如只單獨開始了一台）：停止留在原位，左邊多一顆開始
  const startRest = recording && canStart;
  // 按下停止到手機回報停下來之間（最多等 3 秒，沒停成就能再按）
  const stopping = recording && now - stopAskedAt < 3000;
  const outdated = state.devices.filter((d) => d.online && isOlder(d.appVersion, state.latestAppVersion));
  // 拍照：倒數或拍攝中的，和還有沒有手機可以拍（沒在錄影、沒在拍照、相機開著、App 支援拍照）
  const capturing = state.photos.filter(isCapturing);
  const canPhoto = online.some((d) => canPhotoOn(d, state.files, state.photos));
  // 每台都在錄影時，按不了的拍照鈕收起來（原本的位置是 REC 讀數），拍照設定下面寫「停止錄影後才能拍照」
  const photoBlocked = busyReason('photo', state.devices, state.files, state.photos);
  // 拍照中，拍照鈕變成取消鈕。兩種字疊在同一顆按鈕裡、只顯示一種，寬度一樣，換過去時頂列不會動。
  // 剛換成取消的那一下先不收點擊（連點兩下拍照不會變成取消）；拍完換回來可以馬上再拍
  const shooting = capturing.length > 0;
  // 已經移除、但在這個專案裡還有影片的手機，也列出來（影片才不會像是不見了）
  const removed = state.removedDevices.map((r) => ({ ...r, online: false, status: {}, features: [], camera: null, removed: true }));

  return html`
    <div class="head">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"></span>
        <div class="brand-text">
          <div class="brand-name">${tr('brand.name')}</div>
          <div class="brand-sub">${tr('brand.sub')}</div>
        </div>
      </div>
      <div class="readouts">
        <${ProjectControl}
          state=${state}
          open=${menu === 'project'}
          recording=${recording}
          onToggle=${() => toggleMenu('project')}
          onClose=${() => setMenu(null)}
          onNew=${fromMenu(() => setModal({ kind: 'newProject' }))}
          onEnd=${fromMenu(() => setModal({ kind: 'endProject' }))}
          onOpen=${(id) => fromMenu(() => run(() => post(`/api/projects/${id}/open`)))()}
          onShowFolder=${fromMenu(() => run(() => post('/api/open-folder')))}
          onTrashUnmarked=${fromMenu(() =>
            setModal({ kind: 'trash', unmarked: true, ids: state.files.filter((f) => canTrash(f) && !f.marked).map((f) => f.id) }),
          )}
          onSelect=${fromMenu(() => setSelection(new Set()))}
        />
        <div class="readout phones-readout">
          <span class="label">${tr('top.phones')}</span>
          <span class="readout-value">${online.length}<small>/ ${state.devices.length}${tr('top.phonesUnit')}</small></span>
        </div>
        <${SpecControl}
          state=${state}
          open=${menu === 'spec'}
          recording=${recording}
          onToggle=${() => toggleMenu('spec')}
          onClose=${() => setMenu(null)}
          run=${run}
        />
        <${PhotoControl}
          state=${state}
          status=${photoStatus(capturing, t)}
          recording=${photoBlocked === 'recording'}
          open=${menu === 'photo'}
          onToggle=${() => toggleMenu('photo')}
          onClose=${() => setMenu(null)}
          run=${run}
        />
      </div>
      <div class="transport">
        ${recInfo && html`<span class="rec-readout">${tr('top.rec', recInfo)}</span>`}
        ${(shooting || photoBlocked !== 'recording') &&
        html`<button
          class=${`btn-photo ${shooting ? 'cancel' : ''}`}
          disabled=${!connected || (shooting ? shotFlipped : !canPhoto)}
          onClick=${shooting ? cancelPhoto : () => takePhoto()}
          aria-label=${shooting ? tr('photo.cancel') : undefined}
          aria-keyshortcuts=${shooting ? 'Escape' : 'P'}
          title=${shooting ? `${tr('photo.cancel')}｜${tr('top.key', { key: 'Esc' })}` : tr('top.key', { key: 'P' })}
        >
          <span class="swap">
            <span class=${shooting ? 'off' : ''}><span class="lens" aria-hidden="true"></span>${tr('top.photo')}<kbd>P</kbd></span>
            <span class=${shooting ? '' : 'off'}><span class="cross" aria-hidden="true"></span>${tr('photo.cancelShort')}<kbd>Esc</kbd></span>
          </span>
        </button>`}
        ${startRest &&
        html`<button class="btn-rec" disabled=${!connected} onClick=${() => start()} aria-keyshortcuts="R" title=${tr('top.key', { key: 'R' })}>
          <span class="dot"></span>${tr('top.record')}<kbd>R</kbd>
        </button>`}
        <button
          class=${`btn-main ${recording ? 'btn-stop' : 'btn-rec'}`}
          disabled=${!connected || recFlipped || (recording ? stopping : !canStart)}
          onClick=${recording ? stopAll : () => start()}
          aria-keyshortcuts=${recording ? 'S' : 'R'}
          title=${tr('top.key', { key: recording ? 'S' : 'R' })}
        >
          <span class="swap">
            <span class=${recording ? 'off' : ''}><span class="dot"></span>${tr('top.record')}<kbd>R</kbd></span>
            <span class=${recording ? '' : 'off'}><span class="square"></span>${tr('top.stop')}<kbd>S</kbd></span>
          </span>
        </button>
      </div>
      <div class="tools">
        <button class="btn-ghost btn-tool" aria-label=${tr('top.pair')} title=${tr('top.pair')} onClick=${() => setModal({ kind: 'pair' })}>
          <svg class="tool-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM20 14v1M14 20h1" /></svg>
          <span class="tool-label">${tr('top.pair')}</span>
        </button>
        <button class="btn-ghost btn-tool" aria-label=${tr('top.settings')} title=${tr('top.settings')} onClick=${() => setModal({ kind: 'settings' })}>
          <svg class="tool-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="12" r="2" /><circle cx="17" cy="17" r="2" /></svg>
          <span class="tool-label">${tr('top.settings')}</span>
        </button>
        <button
          class="btn-ghost btn-tool btn-lang"
          lang=${lang === 'en' ? 'zh-Hant-TW' : 'en'}
          aria-label=${tr('top.switchLang')}
          title=${tr('top.switchLangTitle')}
          onClick=${() => run(() => post('/api/settings', { language: lang === 'en' ? 'zh-TW' : 'en' }))}
        >
          <span class="tool-short" aria-hidden="true">${tr('top.switchLangShort')}</span>
          <span class="tool-label">${tr('top.switchLang')}</span>
        </button>
      </div>
    </header>

    <${Alerts}
      state=${state}
      connected=${connected}
      t=${t}
      dismissed=${dismissed}
      onDismiss=${dismiss}
      onSettings=${() => setModal({ kind: 'settings' })}
      onNewProject=${() => setModal({ kind: 'newProject' })}
      onPair=${() => setModal({ kind: 'pair' })}
    />
    </div>

    <${CameraMatch} state=${state} run=${run} />
    <main class=${`bays ${compact ? 'compact' : ''} ${selection ? 'selecting' : ''} ${connected ? '' : 'stale'}`}>
      ${state.devices.length || removed.length
        ? [...state.devices, ...removed].map(
            (d, i) => html`<${Bay}
              key=${d.id}
              state=${state}
              device=${d}
              letter=${d.removed ? '—' : String.fromCharCode(65 + i)}
              t=${t}
              compact=${compact}
              onStart=${() => start([d.id])}
              onStop=${() => stop([d.id])}
              onPhoto=${() => takePhoto([d.id])}
              onTrashPhotos=${(groupId) =>
                setModal({ kind: 'trashPhotos', ids: state.photos.filter((e) => e.groupId === groupId && !isCapturing(e)).map((e) => e.id) })}
              onRemove=${() => setModal({ kind: 'removeDevice', device: d })}
              onUpdate=${() => setModal({ kind: 'updateApp', devices: [d] })}
              notify=${notify}
              run=${run}
              selection=${selection}
              onToggleSelected=${toggleSelected}
              onTrashTake=${(takeId) =>
                setModal({ kind: 'trash', take: true, ids: state.files.filter((f) => f.takeId === takeId && canTrash(f)).map((f) => f.id) })}
              onNeedFfmpeg=${(ready) => setModal({ kind: 'ffmpeg', ready })}
            />`,
          )
        : html`<${Setup} state=${state} onModal=${(kind) => setModal({ kind })} />`}
    </main>

    ${modal?.kind === 'pair' && html`<${PairModal} state=${state} onClose=${closeModal} />`}
    ${modal?.kind === 'confirmStart' &&
    html`<${ConfirmModal}
      title=${tr('confirmStart.title')}
      confirmLabel=${tr('confirmStart.go')}
      onClose=${closeModal}
      onConfirm=${async () => {
        const r = await post('/api/record/start', { deviceIds: modal.deviceIds, force: true });
        if (r.skipped?.length) notify(listJoin(r.skipped), 'warn');
      }}
    >
      <p>${tr('confirmStart.body')}</p>
      <ul class="warn-list">
        ${modal.warnings.map((w) => html`<li>${w}</li>`)}
      </ul>
    <//>`}
    ${modal?.kind === 'updateApp' &&
    html`<${UpdateAppModal} state=${state} devices=${modal.devices.length ? modal.devices : outdated} onClose=${closeModal} />`}
    ${modal?.kind === 'settings' && html`<${SettingsModal} state=${state} onClose=${closeModal} notify=${notify} />`}
    ${modal?.kind === 'newProject' && html`<${NewProjectModal} state=${state} onClose=${closeModal} notify=${notify} />`}
    ${modal?.kind === 'endProject' &&
    state.project &&
    html`<${ConfirmModal}
      title=${tr('endProject.title')}
      confirmLabel=${tr('endProject.title')}
      onClose=${closeModal}
      onConfirm=${() => post('/api/projects/end')}
    >
      <p>${tr('endProject.body', { name: state.project.name })}</p>
      <p class="hint">${tr('endProject.dir', { dir: state.project.dir })}</p>
      ${pending > 0 && html`<p class="hint warn">${tr('endProject.pending', { n: pending })}</p>`}
    <//>`}
    ${modal?.kind === 'removeDevice' &&
    html`<${ConfirmModal}
      title=${tr('removeDevice.title')}
      confirmLabel=${tr('removeDevice.confirm')}
      danger
      onClose=${closeModal}
      onConfirm=${() => post(`/api/devices/${modal.device.id}/remove`)}
    >
      <p>${tr('removeDevice.body', { name: modal.device.name })}</p>
      <p class="hint">${tr('removeDevice.hint')}</p>
      ${state.files.some((f) => f.deviceId === modal.device.id && (f.state === 'finishing' || isActive(f))) &&
      html`<p class="hint warn">${tr('removeDevice.pending')}</p>`}
    <//>`}
    ${modal?.kind === 'ffmpeg' &&
    html`<${FfmpegModal}
      state=${state}
      onClose=${closeModal}
      onReady=${() => {
        closeModal();
        modal.ready();
      }}
    />`}
    ${modal?.kind === 'trash' &&
    html`<${TrashModal}
      state=${state}
      ids=${modal.ids}
      unmarked=${modal.unmarked}
      take=${modal.take}
      onClose=${closeModal}
      onConfirm=${() => trash(modal.ids)}
    />`}
    ${modal?.kind === 'trashPhotos' &&
    html`<${PhotoTrashModal}
      state=${state}
      ids=${modal.ids}
      onClose=${closeModal}
      onConfirm=${async () => {
        const r = await post('/api/photos/trash', { photoIds: modal.ids });
        notify(tr('toast.photosTrashed', { n: r.trashed, trash: state.trashName }), 'info', {
          label: tr('toast.openTrash', { trash: state.trashName }),
          onClick: () => run(() => post('/api/open-trash')),
        });
      }}
    />`}
    ${selection &&
    html`<${SelectionBar}
      state=${state}
      selection=${selection}
      setSelection=${setSelection}
      onTrash=${(ids) => setModal({ kind: 'trash', unmarked: false, ids })}
    />`}
    <div class="toast-region" role="status" aria-live="polite">
      ${toast &&
      html`<div class=${`toast ${toast.kind} ${selection ? 'raised' : ''}`} key=${toast.id}>
        ${toast.text}${toast.action && html`<button class="btn-link toast-action" onClick=${toast.action.onClick}>${toast.action.label}</button>`}
      </div>`}
    </div>
  `;
}

// 選取模式：點影片勾選，再一起移到垃圾桶
function SelectionBar({ state, selection, setSelection, onTrash }) {
  // 清單更新後，已經不在或不能刪的就不算
  const picked = state.files.filter((f) => selection.has(f.id) && canTrash(f));
  const unmarked = state.files.filter((f) => canTrash(f) && !f.marked);
  return html`<div class="selection-bar" role="toolbar" aria-label=${tr('selection.aria')}>
    <span class="selection-count">
      ${picked.length ? tr('selection.count', { n: picked.length, size: fmtBytes(sumBytes(picked)) }) : tr('selection.prompt')}
    </span>
    <button class="btn-ghost btn-small" disabled=${!unmarked.length} onClick=${() => setSelection(new Set(unmarked.map((f) => f.id)))}>
      ${tr('selection.unmarked')}
    </button>
    <button class="btn-ghost btn-small" onClick=${() => setSelection(null)}>${tr('common.cancel')}</button>
    <button class="btn-danger btn-small" disabled=${!picked.length} onClick=${() => onTrash(picked.map((f) => f.id))}>
      ${tr('selection.move', { trash: state.trashName })}
    </button>
  </div>`;
}

// unmarked：清掉沒標記的；take：清單上的垃圾桶按鈕，同一段的每台手機一起刪
function TrashModal({ state, ids, unmarked, take, onClose, onConfirm }) {
  const files = state.files.filter((f) => ids.includes(f.id));
  const kept = countTakes(state.files.filter((f) => f.marked));
  const markedPicked = files.filter((f) => f.marked).length;
  const trash = state.trashName;
  let what = tr('trash.whatClips', { n: files.length });
  if (unmarked) what = tr('trash.whatUnmarked', { takes: countTakes(files), n: files.length });
  else if (take) what = files.length > 1 ? tr('trash.whatTake', { n: files.length }) : tr('trash.whatOne');
  return html`<${ConfirmModal}
    title=${tr('trash.title', { trash })}
    confirmLabel=${tr('trash.title', { trash })}
    danger
    onClose=${onClose}
    onConfirm=${onConfirm}
  >
    <p>${tr('trash.question', { what, trash, size: fmtBytes(sumBytes(files)) })}</p>
    <ul class="trash-list">
      ${files.slice(0, 8).map((f) => html`<li>${f.name}</li>`)}
      ${files.length > 8 && html`<li class="more">${tr('trash.more', { n: files.length - 8 })}</li>`}
    </ul>
    ${unmarked &&
    (kept
      ? html`<p class="hint">${tr('trash.kept', { n: kept })}</p>`
      : html`<p class="hint warn">${tr('trash.allUnmarked', { trash })}</p>`)}
    ${!unmarked &&
    markedPicked > 0 &&
    html`<p class="hint warn">${take ? tr('trash.takeStarred') : tr('trash.someStarred', { n: markedPicked })}</p>`}
    ${take && files.length > 1 && html`<p class="hint">${tr('trash.onlyOne')}</p>`}
    <p class="hint">${tr('trash.recover', { trash })}</p>
  <//>`;
}

// 選單：用 Tab 把焦點移到選單外面就關掉。點選單裡的空白處、按 Enter 存數字時，焦點沒有移到別的地方（relatedTarget 是 null），
// 選單要留著；點選單外面由 App 關掉。
const closeOnFocusOut = (open, onClose) => (e) => open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && onClose();

// 選單太靠右、超出視窗時，往左挪到整個看得到（例如視窗只開半個螢幕寬）
function useInView(open) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const over = el.getBoundingClientRect().right - (document.documentElement.clientWidth - 16);
    if (over > 0) el.style.left = `${-over}px`;
  }, [open]);
  return ref;
}

function ProjectControl({ state, open, recording, onToggle, onClose, onNew, onEnd, onOpen, onShowFolder, onTrashUnmarked, onSelect }) {
  const p = state.project;
  const current = p && state.projects.find((x) => x.id === p.id);
  const others = state.projects.filter((x) => x.id !== p?.id);
  const markedTakes = countTakes(state.files.filter((f) => f.marked));
  const unmarkedTakes = countTakes(state.files.filter((f) => canTrash(f) && !f.marked));
  const menuRef = useInView(open);
  return html`<div class="readout menu-anchor" onfocusout=${closeOnFocusOut(open, onClose)}>
    <span class="label">${tr('project.label')}</span>
    <button class=${`picker project-picker ${p ? '' : 'unset'}`} title=${p?.name} aria-expanded=${open} onClick=${onToggle}>
      <span class="picker-value">${p ? p.name : tr('project.none')}</span>
      <span class="caret" aria-hidden="true"></span>
    </button>
    <span class="readout-note">
      ${!current
        ? tr('project.needOne')
        : current.files
          ? tr('project.stats', { n: current.files, size: fmtBytes(current.bytes) }) + (markedTakes ? tr('project.starred', { n: markedTakes }) : '')
          : tr('project.empty')}
    </span>
    ${open &&
    html`<div class="menu" ref=${menuRef}>
      ${recording && html`<div class="menu-hint">${tr('project.lockedWhileRecording')}</div>`}
      <button class="menu-item strong" disabled=${recording} onClick=${onNew}>${tr('project.new')}</button>
      ${p && html`<button class="menu-item" onClick=${onShowFolder}>${tr('project.openFolder')}</button>`}
      ${p &&
      html`<button class="menu-item" disabled=${!unmarkedTakes} onClick=${onTrashUnmarked}>
        ${tr('project.trashUnmarked', { trash: state.trashName, n: unmarkedTakes })}
      </button>`}
      ${p &&
      html`<button class="menu-item" disabled=${!state.files.some(canTrash)} onClick=${onSelect}>
        ${tr('project.select')}
      </button>`}
      ${p && html`<button class="menu-item" disabled=${recording} onClick=${onEnd}>${tr('project.end', { name: p.name })}</button>`}
      ${others.length > 0 && html`<div class="menu-title">${tr('project.previous')}</div>`}
      ${others.map(
        (x) => html`<button class="menu-item project-item" disabled=${recording} onClick=${() => onOpen(x.id)}>
          <span>${x.name}</span>
          <small>${tr('project.itemMeta', { date: fmtDate(x.createdAt), n: x.files, size: fmtBytes(x.bytes) })}</small>
        </button>`,
      )}
    </div>`}
  </div>`;
}

const PORTRAIT_OPTIONS = ['facePriority', 'lockExposure'];

// 開著的人像設定有哪幾台做不到。手機會略過做不到的項目，照常錄影。
function portraitNotes(state) {
  const s = state.settings;
  const notes = [];
  for (const d of state.devices.filter((x) => x.online)) {
    const c = d.camera;
    if (!c) {
      notes.push(tr('portrait.oldApp', { name: d.name }));
      continue;
    }
    if (s.facePriority && !c.facePriority) notes.push(tr('portrait.noFace', { name: d.name }));
    if (s.lockExposure && !c.lockExposure) notes.push(tr('portrait.noLock', { name: d.name }));
  }
  return notes;
}

// 錄影規格：頂列的按鈕寫出解析度、單段上限和開著的人像設定，選單裡改了，這裡馬上跟著變
function SpecControl({ state, open, recording, onToggle, onClose, run }) {
  const r = resolutionOf(state);
  const s = state.settings;
  const max = state.limits.maxDurationSec;
  const [minMinutes, maxMinutes] = state.limits.maxMinutesRange;
  const size = fmtBytes(bytesPerTake(state, r));
  const locked = recording ? tr('spec.locked') : '';
  const set = (patch) => run(() => post('/api/settings', patch));
  const menuRef = useInView(open);
  return html`<div class="readout menu-anchor" onfocusout=${closeOnFocusOut(open, onClose)}>
    <span class="label">${tr('spec.label')}</span>
    <button class="picker spec-picker" aria-expanded=${open} onClick=${onToggle}>
      <span class="picker-value">${r.label}<small>${fmtDuration(max)}</small></span>
      ${PORTRAIT_OPTIONS.filter((k) => s[k]).map((k) => html`<span class="picker-tag">${tr(`spec.tag.${k}`)}</span>`)}
      <span class="caret" aria-hidden="true"></span>
    </button>
    <span class="readout-note">${recording ? tr('spec.noteRecording') : tr('spec.notePerTake', { size })}</span>
    ${open &&
    html`<div class="menu spec-menu" ref=${menuRef}>
      <div class="spec-group">
        <div class="menu-title">${tr('spec.resolution')}${locked}</div>
        <${Segmented}
          name="resolution"
          label=${tr('spec.resolution')}
          value=${r.id}
          disabled=${recording}
          options=${state.resolutions.map((x) => ({
            value: x.id,
            label: x.label,
            title: tr('spec.resTitle', { w: x.width, h: x.height, dur: fmtDuration(max), size: fmtBytes(bytesPerTake(state, x)) }),
          }))}
          onChange=${(id) => set({ resolution: id })}
        />
        <p class="menu-hint">${r.width} × ${r.height}</p>
        ${state.devices
          .filter((d) => d.online && fallbackOf(state, d))
          .map((d) => html`<p class="menu-hint warn">${tr('spec.fallback', { name: d.name, wanted: r.label, actual: fallbackOf(state, d) })}</p>`)}
      </div>
      <div class="spec-group">
        <div class="menu-title">${tr('spec.maxMinutes')}${locked}</div>
        <${MinutesInput}
          value=${s.maxMinutes}
          min=${minMinutes}
          max=${maxMinutes}
          disabled=${recording}
          aside=${tr('spec.perPhone', { size })}
          hint=${tr('spec.maxHint', { min: minMinutes, max: maxMinutes })}
          onSave=${(n) => set({ maxMinutes: n })}
        />
      </div>
      <div class="spec-group">
        <div class="menu-title">${tr('spec.guide')}</div>
        <${Segmented}
          name="guide"
          label=${tr('spec.guide')}
          value=${s.guide}
          options=${state.guides.map((x) => ({ value: x, label: guideLabel(x) }))}
          onChange=${(x) => set({ guide: x })}
        />
        <${Switch}
          label=${tr('spec.guideLines')}
          note=${tr('spec.guideLinesNote')}
          checked=${s.guideLines}
          onChange=${(on) => set({ guideLines: on })}
        />
        <p class="menu-hint">${tr('spec.guideHint')}</p>
      </div>
      <div class="spec-group">
        <div class="menu-title">${tr('spec.portrait')}${locked}</div>
        ${PORTRAIT_OPTIONS.map(
          (key) => html`<${Switch}
            label=${tr(`portrait.${key}`)}
            note=${tr(`portrait.${key}Note`)}
            checked=${s[key]}
            disabled=${recording}
            onChange=${(on) => set({ [key]: on })}
          />`,
        )}
        ${portraitNotes(state).map((n) => html`<p class="menu-hint warn">${n}</p>`)}
      </div>
    </div>`}
  </div>`;
}

// 單段上限：只能打數字，打到範圍內就存。離開欄位時，超出範圍的調到最近的上下限，空白的還原。
// − 和 + 一次 5 分鐘，對齊 5 的倍數。旁邊（aside）寫錄滿一段要多少空間，改長度時跟著變。
function MinutesInput({ value, min, max, disabled, aside, hint, onSave }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const clamp = (n) => Math.min(max, Math.max(min, n));
  const save = (n) => {
    setDraft(String(n));
    if (n !== value) onSave(n);
  };
  // 兩位數都打完了還是超出範圍（一位數可能還在打，先不提醒）
  const out = draft.length >= 2 && Number(draft) !== clamp(Number(draft));
  return html`<div class="stepper-row">
      <div class="stepper">
        <button class="stepper-btn" aria-label=${tr('spec.minutesLess')} disabled=${disabled || value <= min} onClick=${() => save(clamp(Math.ceil(value / 5) * 5 - 5))}>
          −
        </button>
        <input
          class="stepper-input"
          inputmode="numeric"
          maxlength="2"
          value=${draft}
          disabled=${disabled}
          aria-label=${tr('spec.maxMinutes')}
          aria-invalid=${out}
          onInput=${(e) => {
            const digits = e.target.value.replace(/\D/g, '');
            e.target.value = digits; // 字母、符號打不進去
            setDraft(digits);
            const n = Number(digits);
            if (digits && n === clamp(n) && n !== value) onSave(n);
          }}
          onBlur=${() => (draft ? save(clamp(Number(draft))) : setDraft(String(value)))}
          onKeyDown=${(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              save(clamp((Number(draft) || value) + (e.key === 'ArrowUp' ? 1 : -1)));
            }
          }}
        />
        <span class="stepper-unit">${tr('spec.minutesUnit')}</span>
        <button class="stepper-btn" aria-label=${tr('spec.minutesMore')} disabled=${disabled || value >= max} onClick=${() => save(clamp(Math.floor(value / 5) * 5 + 5))}>
          +
        </button>
      </div>
      <span class="stepper-aside">${aside}</span>
    </div>
    <p class=${`menu-hint ${out ? 'warn' : ''}`}>${out ? tr('spec.minutesRange', { min, max }) : hint}</p>`;
}

// 幾個選項選一個：全部攤開，點一下就換。用原生的單選鈕，鍵盤的方向鍵也能選
function Segmented({ name, label, options, value, disabled, onChange }) {
  return html`<div class="seg" role="radiogroup" aria-label=${label}>
    ${options.map(
      (o) => html`<label class="seg-item" title=${o.title}>
        <input type="radio" name=${name} value=${o.value} checked=${o.value === value} disabled=${disabled} onChange=${() => onChange(o.value)} />
        <span>${o.label}</span>
      </label>`,
    )}
  </div>`;
}

// 開關：整列都能點，左邊是名稱和說明，右邊的開關一看就知道開著還是關著
function Switch({ label, note, checked, disabled, onChange }) {
  return html`<button class="switch-row" role="switch" aria-checked=${checked} disabled=${disabled} onClick=${() => onChange(!checked)}>
    <span class="switch-text">
      <span>${label}</span>
      ${note && html`<small>${note}</small>`}
    </span>
    <span class="switch" aria-hidden="true"></span>
  </button>`;
}

// 頂列下方的提醒：出問題時一定看得到（捲動時也固定在上面），每一則都寫出可以怎麼做
function Alerts({ state, connected, t, dismissed, onDismiss, onSettings, onNewProject, onPair }) {
  const items = [];
  const nameOf = (id) => (state.devices.find((d) => d.id === id) ?? state.removedDevices.find((d) => d.id === id))?.name ?? tr('alerts.phone');
  const dismissButton = (key) => html`<button class="btn-link" onClick=${() => onDismiss(key)}>${tr('alerts.dismiss')}</button>`;
  if (!connected) items.push(['error', tr('alerts.disconnected')]);
  if (state.saveError) items.push(['error', tr('alerts.saveError', { error: state.saveError })]);
  if (state.dbProblem && !dismissed.has('db')) {
    const text = tr(state.dbProblem.kind === 'restored' ? 'alerts.dbRestored' : 'alerts.dbReset', { kept: state.dbProblem.kept });
    items.push([state.dbProblem.kind === 'restored' ? 'warn' : 'error', html`${text} ${dismissButton('db')}`]);
  }

  // 錄影當下的問題：聲音、麥克風、發熱
  for (const d of state.devices) {
    if (d.audio === 'silent') items.push(['error', tr('alerts.silent', { name: d.name })]);
    if (d.audio === 'clipping') items.push(['warn', tr('alerts.clipping', { name: d.name })]);
    if (d.online && d.status.thermal >= 3) items.push(['error', tr('alerts.hot', { name: d.name })]);
  }
  for (const f of state.files) {
    if (f.state === 'recording' && f.micDroppedAt && f.startedAt) {
      items.push(['error', tr('alerts.micDropped', { name: nameOf(f.deviceId), at: fmtClock(f.micDroppedAt - f.startedAt) })]);
    }
  }

  if (state.projectDirMissing) items.push(['error', tr('alerts.projectDirMissing', { dir: state.project.dir })]);

  const s = state.storage;
  if (!s.available) {
    const action = html`<button class="btn-link" onClick=${onSettings}>${tr('alerts.openSettings')}</button>`;
    items.push(['error', tr('alerts.storageBad', { error: s.error, action })]);
  } else {
    if (s.warning) items.push(['warn', s.warning]);
    // 以目前的解析度、所有配對的手機一起錄來估算，不夠錄兩次完整長度就提醒
    const r = resolutionOf(state);
    const phones = Math.max(1, state.devices.length);
    const minutes = Math.floor(s.freeBytes / ((r.bitrate / 8) * phones) / 60);
    const takeMinutes = state.limits.maxDurationSec / 60;
    if (minutes < takeMinutes * 2) {
      const short = minutes < takeMinutes;
      const action = html`<button class="btn-link" onClick=${onSettings}>${tr('alerts.changeFolder')}</button>`;
      items.push([
        short ? 'error' : 'warn',
        tr('alerts.lowSpace', {
          free: fmtBytes(s.freeBytes),
          phones,
          res: r.label,
          minutes,
          short,
          max: fmtDuration(state.limits.maxDurationSec),
          action,
        }),
      ]);
    }
  }

  // 還沒配對手機時，下方的「開始使用」已經有這一步
  if (!state.project && state.devices.length) {
    const action = html`<button class="btn-link" onClick=${onNewProject}>${tr('alerts.newProject')}</button>`;
    items.push(['info', tr('alerts.noProject', { path: joinPath(state, state.settings.storageDir, tr('alerts.projectName')), action })]);
  }

  for (const d of state.devices) {
    if (!d.online && state.files.some((f) => f.deviceId === d.id && isActive(f))) {
      items.push(['error', tr('alerts.offlineRecording', { name: d.name })]);
    }
  }
  // 這台電腦的 IP 換了，配對時記下的位址連不到
  const moved = state.devices.filter((d) => d.moved);
  if (moved.length) {
    const action = html`<button class="btn-link" onClick=${onPair}>${tr('alerts.showQr')}</button>`;
    items.push(['warn', tr('alerts.moved', { names: listJoin(moved.map((d) => d.name)), action })]);
  }

  // 剩 3 分鐘：同一次錄影的手機合成一則
  const takes = new Map();
  for (const f of state.files) {
    if (f.state !== 'recording' || !f.startedAt) continue;
    const left = f.spec.maxDurationSec * 1000 - (t - f.startedAt);
    if (left > state.limits.warnBeforeSec * 1000) continue;
    const take = takes.get(f.takeId) ?? { left, names: [] };
    take.left = Math.min(take.left, left);
    take.names.push(nameOf(f.deviceId));
    takes.set(f.takeId, take);
  }
  for (const take of takes.values()) {
    items.push([
      'countdown',
      tr('alerts.countdown', { left: fmtClock(take.left), max: fmtDuration(state.limits.maxDurationSec), names: listJoin(take.names) }),
    ]);
  }

  // 有一台提早停下來：空間滿了、碰到這支手機單一影片的大小上限，或 App 被中斷（例如被切到背景）
  const EARLY = { storageFull: 'alerts.storageFullStop', fileSizeLimit: 'alerts.fileLimitStop', error: 'alerts.errorStop' };
  for (const f of earlyStops(state)) {
    if (dismissed.has(`early:${f.id}`)) continue;
    const key = EARLY[f.stopReason];
    items.push(['error', tr(key, { name: nameOf(f.deviceId), at: fmtClock(f.durationMs ?? 0), action: dismissButton(`early:${f.id}`) })]);
  }

  // 到上限自動停止之後一直提醒，直到再按 R 或按「知道了」，才不會以為還在錄
  const stopped = autoStoppedTake(state);
  if (stopped && !dismissed.has(`take:${stopped.takeId}`)) {
    const names = listJoin([...new Set(stopped.files.map((f) => nameOf(f.deviceId)))]);
    const max = fmtDuration(stopped.files[0].spec.maxDurationSec);
    items.push(['warn', tr('alerts.autoStopped', { max, names, action: dismissButton(`take:${stopped.takeId}`) })]);
  }

  // 新的提醒會被螢幕閱讀器唸出來；倒數每秒都在變，不唸
  return html`<div class="alerts" role="status" aria-live="polite">
    ${items.map(([kind, text]) => html`<div class=${`alert ${kind}`} aria-live=${kind === 'countdown' ? 'off' : undefined}>${text}</div>`)}
  </div>`;
}

// 還沒配對手機時的「開始使用」：確認錄影資料夾 → 配對手機 → 新增專案
function Setup({ state, onModal }) {
  const s = state.storage;
  const p = state.project;
  const steps = [
    {
      title: tr('setup.folder'),
      done: s.available,
      desc: s.available
        ? tr('setup.folderInfo', { dir: state.settings.storageDir, free: fmtBytes(s.freeBytes) })
        : html`<span class="bad">${s.error}</span>`,
      action: html`<button class="btn-ghost btn-small" onClick=${() => onModal('settings')}>${tr('setup.change')}</button>`,
    },
    {
      title: tr('setup.pair'),
      done: false,
      desc: tr('setup.pairDesc'),
      action: html`<button class="btn-primary" onClick=${() => onModal('pair')}>${tr('setup.showQr')}</button>`,
    },
    {
      title: tr('setup.project'),
      done: !!p,
      desc: p ? tr('setup.projectCurrent', { name: p.name }) : tr('setup.projectDesc'),
      action: !p && html`<button class="btn-ghost btn-small" onClick=${() => onModal('newProject')}>${tr('setup.newProject')}</button>`,
    },
  ];
  const next = steps.findIndex((x) => !x.done);
  return html`<section class="setup">
    <h2>${tr('setup.title')}</h2>
    <ol class="setup-steps">
      ${steps.map(
        (x, i) => html`<li class=${x.done ? 'done' : i === next ? 'next' : ''}>
          <span class="step-mark" aria-hidden="true">${x.done ? '✓' : i + 1}</span>
          <div>
            <div class="step-title">${x.title}</div>
            <div class="step-desc">${x.desc}</div>
          </div>
          <div>${x.action}</div>
        </li>`,
      )}
    </ol>
  </section>`;
}

function Bay({ state, device, letter, t, compact, onStart, onStop, onPhoto, onTrashPhotos, onRemove, onUpdate, notify, run, selection, onToggleSelected, onTrashTake, onNeedFfmpeg }) {
  const files = state.files.filter((f) => f.deviceId === device.id).sort((a, b) => b.createdAt - a.createdAt);
  const photos = state.photos.filter((e) => e.deviceId === device.id);
  const shooting = photos.find(isCapturing);
  // 在監看區看的照片：{ id, index }；null 表示沒有在看照片
  const [photoView, setPhotoView] = useState(null);
  const viewing = photoView && photos.find((e) => e.id === photoView.id && e.shots.some((s) => s.index === photoView.index));
  const active = files.find(isActive);
  const recording = active?.state === 'recording' && active.startedAt;
  const elapsed = recording ? t - active.startedAt : 0;
  const maxMs = (active?.spec.maxDurationSec ?? state.limits.maxDurationSec) * 1000;
  const warn = recording && maxMs - elapsed <= state.limits.warnBeforeSec * 1000;
  const st = device.status;

  // 監看區平常顯示即時畫面。錄完的影片傳完後會自動放上來播放（錄影中、拍照中、正在播別支時不打斷，手機多時不自動切換），
  // 按「回到即時畫面」回去。按下開始錄影或拍照就一律切回即時畫面，正在播的影片也會停掉，才看得到現在拍到什麼。
  const [selectedId, setSelectedId] = useState(null); // null 表示看即時畫面
  const videoRef = useRef(null);
  const prevLatest = useRef(undefined); // 第一次載入時不切換，先看即時畫面
  const latestReady = files.find((f) => f.state === 'ready' && !f.trimmedFrom)?.id ?? null; // 裁剪出來的不算，不會自動切過去
  const selected = files.find((f) => f.id === selectedId && f.state === 'ready');
  // 監看區的方向：看照片、播影片時照那張照片或那支影片，看即時畫面時照手機現在怎麼拿（舊版 App 沒有回報，當成橫的）
  const portrait = (viewing ? viewing.orientation : selected ? selected.orientation : device.status.orientation) === 'portrait';
  const frameRatio = portrait ? 9 / 16 : 16 / 9;
  const guideBox = guideStyle(state.settings.guide, frameRatio);
  // 上下左右四條輔助線可以單獨拖，每台各自記；中心線照這四條算出來。
  // 拖的時候先照手上的位置畫，放開才存；電腦存到的和手上的一樣了才換回來，連續拖兩條線時，前一次的狀態晚到也不會蓋掉後一次
  const savedEdges = device.guideEdges ?? GUIDE_EDGES;
  const [edgesDrag, setEdgesDrag] = useState(null);
  const guideGrab = useRef(null);
  useEffect(() => {
    // 這裡比畫面慢一格才執行，要用執行當下手上的位置來比，不然會清掉剛拖好、還沒存的
    if (!guideGrab.current) setEdgesDrag((now) => (JSON.stringify(now) === JSON.stringify(savedEdges) ? null : now));
  });
  const edges = edgesDrag ?? savedEdges;
  const center = guideCenter(edges);
  const pct = (n) => `${n * 100}%`;
  const guideSides = [
    ...['left', 'right'].map((side) => ({ side, dir: 'vertical', at: { left: pct(edges[side]) } })),
    ...['top', 'bottom'].map((side) => ({ side, dir: 'horizontal', at: { top: pct(edges[side]) } })),
  ];
  const saveEdges = async (next) => {
    setEdgesDrag(next);
    try {
      await post(`/api/devices/${device.id}/guide-edges`, next);
    } catch (e) {
      notify(e.message, 'error');
      setEdgesDrag(null);
    }
  };
  const guideDown = (e, side) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    guideGrab.current = { side, x: e.clientX, y: e.clientY, from: edges, box: e.currentTarget.parentElement };
  };
  const guideMove = (e) => {
    if (!guideGrab.current) return;
    const { side, x, y, from, box } = guideGrab.current;
    const moved = side === 'left' || side === 'right' ? (e.clientX - x) / box.clientWidth : (e.clientY - y) / box.clientHeight;
    guideGrab.current.to = moveGuideEdge(from, side, from[side] + moved);
    setEdgesDrag(guideGrab.current.to);
  };
  const guideUp = () => {
    const to = guideGrab.current?.to;
    guideGrab.current = null;
    if (to) saveEdges(to);
  };
  useEffect(() => {
    const idle = videoRef.current?.paused ?? true;
    const fresh = prevLatest.current !== undefined && latestReady && latestReady !== prevLatest.current;
    // 選的影片不在清單上了（例如換了專案）也算沒有選
    if (!compact && !active && !shooting && fresh && idle && (!selected || selectedId === prevLatest.current)) setSelectedId(latestReady);
    prevLatest.current = latestReady;
  }, [latestReady]);
  // 開始錄影、開始拍照（包括倒數）時回到即時畫面，才看得到現在拍到什麼：正在播的影片停掉、正在看的照片關掉
  useEffect(() => {
    if (!active && !shooting) return;
    setSelectedId(null);
    setPhotoView(null);
  }, [active?.id, shooting?.id]);
  // 選了影片就不看照片
  useEffect(() => {
    if (selectedId) setPhotoView(null);
  }, [selectedId]);
  const viewPhoto = (e, index = e.shots[0]?.index) => {
    setSelectedId(null);
    setPhotoView({ id: e.id, index });
  };
  // 影片和照片照時間排在同一個清單，新的在上面
  const items = [...files.map((f) => ({ at: f.createdAt, f })), ...photos.map((e) => ({ at: e.createdAt, e }))].sort((a, b) => b.at - a.at);
  const renderItem = (x) =>
    x.f
      ? html`<${Clip}
          key=${x.f.id}
          f=${x.f}
          state=${state}
          selected=${x.f.id === selected?.id}
          onPlay=${() => setSelectedId(x.f.id)}
          onTrash=${() => onTrashTake(x.f.takeId)}
          selecting=${!!selection}
          picked=${!!selection?.has(x.f.id)}
          onPick=${() => onToggleSelected(x.f.id)}
          run=${run}
          notify=${notify}
        />`
      : html`<${PhotoItem}
          key=${x.e.id}
          e=${x.e}
          state=${state}
          t=${t}
          selected=${x.e.id === viewing?.id}
          onView=${() => viewPhoto(x.e)}
          onTrash=${() => onTrashPhotos(x.e.groupId)}
          run=${run}
        />`;
  const [trimming, setTrimming] = useState(false);
  useEffect(() => setTrimming(false), [selected?.id]);

  const tally = recording ? 'on' : device.online && st.cameraReady !== false ? 'ready' : '';
  // 連得上但相機沒開：通常是 App 被切到背景，或還沒允許相機權限
  const conn = !device.online
    ? ['off', tr('bay.offline')]
    : st.cameraReady === false
      ? ['warn', tr('bay.cameraNotReady')]
      : ['on', tr('bay.connected')];
  const mic = micLabel(st);
  const bitrate = resolutionOf(state).bitrate;
  const minutesLeft = st.freeBytes != null ? Math.floor(st.freeBytes / (bitrate / 8) / 60) : null;
  const locked = recording && active.spec.lockExposure && device.camera?.lockExposure;
  const outdated = device.online && isOlder(device.appVersion, state.latestAppVersion);
  // App 太舊不能拍照：和「App 不是最新版」合成一行，一樣附上怎麼更新
  const noPhoto = device.online && !device.features.includes('photo');
  const fallback = device.online && fallbackOf(state, device);
  // 溫度的顏色以系統回報的發熱等級為準（2 中等、3 以上嚴重），舊版 App 沒回報時看電池溫度
  const hot = st.thermal != null ? (st.thermal >= 3 ? 'bad' : st.thermal === 2 ? 'warn' : '') : st.temperatureC >= 48 ? 'bad' : st.temperatureC >= 42 ? 'warn' : '';
  const nameId = `bay-name-${device.id}`;

  // 已經移除的手機：只剩它錄的影片可以播放、標記、裁剪、刪除
  if (device.removed) {
    return html`<section class="bay removed" aria-labelledby=${nameId}>
      <div class="bay-head">
        <span class="cam">${tr('bay.removedTitle')}</span>
        <span class="name" id=${nameId}>${device.name}</span>
        <span class="model">${device.model}</span>
      </div>
      <p class="hint">${tr('bay.removedHint')}</p>
      ${selected &&
      html`<div class=${`monitor ${portrait ? 'portrait' : ''}`}>
          <video ref=${videoRef} key=${selected.id} data-file-id=${selected.id} src=${`/media/${selected.id}`} controls preload="metadata" playsinline></video>
        </div>
        <div class="monitor-caption">
          <span>${selected.name}</span>
          ${!trimming &&
          html`<button class="btn-link" onClick=${() => (state.ffmpeg ? setTrimming(true) : onNeedFfmpeg(() => setTrimming(true)))}>${tr('bay.trim')}</button>`}
          <button class="btn-link" onClick=${() => run(() => post('/api/open-folder', { fileId: selected.id }))}>${revealLabel(state)}</button>
        </div>`}
      ${selected &&
      trimming &&
      html`<${TrimBar} state=${state} file=${selected} videoRef=${videoRef} onClose=${() => setTrimming(false)} onDone=${(id) => (id ? setSelectedId(id) : setTrimming(false))} notify=${notify} />`}
      ${viewing &&
      html`<div class=${`monitor ${portrait ? 'portrait' : ''}`}>
          <img class="still" src=${`/photo/${viewing.id}/${photoView.index}`} alt=${shotName(viewing, photoView.index)} />
        </div>
        <${PhotoCaption} state=${state} e=${viewing} index=${photoView.index} onIndex=${(index) => setPhotoView({ id: viewing.id, index })} onClose=${() => setPhotoView(null)} run=${run} />`}
      <ul class="clips">
        ${items.map(renderItem)}
      </ul>
    </section>`;
  }

  return html`
    <section class=${`bay ${recording ? 'rec' : ''} ${device.online ? '' : 'offline'}`} aria-labelledby=${nameId}>
      <div class="bay-head">
        <span class=${`tally ${tally}`} aria-hidden="true"></span>
        <span class="cam">CAM ${letter}</span>
        <${NameEditor} device=${device} notify=${notify} id=${nameId} />
        <span class="model">${device.model}</span>
        ${mic && html`<span class=${`mic ${externalMic(st) ? 'ext' : ''}`} title=${tr('mic.title')}>${mic}</span>`}
        <span class=${`conn ${conn[0]}`} title=${conn[0] === 'warn' ? tr('bay.cameraHint') : undefined}>
          ${conn[1]}
        </span>
      </div>
      ${(outdated || noPhoto) &&
      html`<p class="bay-note">
        ${tr(noPhoto ? 'bay.noPhoto' : 'bay.appOutdated', { version: device.appVersion, latest: state.latestAppVersion })}${tr('sep')}<button class="btn-link" onClick=${onUpdate}>
          ${tr('bay.howToUpdate')}
        </button>
      </p>`}
      ${fallback && html`<p class="bay-note">${tr('bay.fallback', { wanted: resolutionOf(state).label, actual: fallback })}</p>`}

      <div class="bay-timecode">
        <div class=${`tc ${recording ? 'live' : ''} ${warn ? 'warn' : ''}`} aria-live="off">
          ${active?.state === 'starting' ? stateLabel('starting') : fmtClock(elapsed)}
          <small>/ ${fmtClock(maxMs)}</small>
        </div>
        <div class="bay-actions">
          ${active
            ? html`<button class="btn-ghost btn-small" disabled=${!device.online} onClick=${onStop}>${tr('bay.stopOne')}</button>
                ${!device.online &&
                html`<button class="btn-ghost btn-small" title=${tr('bay.removeTitle')} onClick=${onRemove}>${tr('bay.remove')}</button>`}`
            : html`<button class="btn-ghost btn-small" disabled=${!device.online || st.cameraReady === false || !!shooting} onClick=${onStart}>
                  ${tr('bay.startOne')}
                </button>
                ${device.features.includes('photo') &&
                html`<button class="btn-ghost btn-small" disabled=${!device.online || st.cameraReady === false || !!shooting} onClick=${onPhoto}>
                  ${tr('bay.photoOne')}
                </button>`}
                <button class="btn-ghost btn-small" title=${tr('bay.removeTitle')} onClick=${onRemove}>${tr('bay.remove')}</button>`}
        </div>
      </div>

      <div class="meters">
        <${Meter} label=${tr('meter.battery')} value=${st.battery != null ? `${st.battery}%${st.charging ? ' ⚡' : ''}` : '—'} level=${st.battery != null && st.battery <= 15 && !st.charging ? 'bad' : st.battery <= 30 && !st.charging ? 'warn' : ''} />
        <${Meter} label=${tr('meter.temperature')} value=${st.temperatureC != null ? `${st.temperatureC.toFixed(0)}°C` : '—'} level=${hot} />
        <${Meter} label=${tr('meter.storage')} value=${st.freeBytes != null ? fmtBytes(st.freeBytes) : '—'} level=${minutesLeft != null && minutesLeft < 35 ? 'warn' : ''} />
        <${Meter} label=${tr('meter.timeLeft')} value=${minutesLeft != null ? tr('unit.minShort', { n: minutesLeft }) : '—'} level=${minutesLeft != null && minutesLeft < 35 ? 'warn' : ''} />
      </div>
      ${recording && device.features.includes('audio') && html`<${AudioMeter} device=${device} />`}

      <div class=${`monitor ${portrait ? 'portrait' : ''}`}>
        ${viewing
          ? html`<img class="still" src=${`/photo/${viewing.id}/${photoView.index}`} alt=${shotName(viewing, photoView.index)} />`
          : selected
          ? html`<video
              ref=${videoRef}
              key=${selected.id}
              data-file-id=${selected.id}
              src=${`/media/${selected.id}`}
              controls
              preload="metadata"
              playsinline
            ></video>`
          : html`<${LiveView} device=${device} />`}
        ${guideBox &&
        html`<div class=${`guide ${guideBox.height ? 'wide' : ''}`} style=${guideBox}>
          <span>${state.settings.guide}</span>
        </div>`}
        ${state.settings.guideLines &&
        html`${guideSides.map(({ dir, at }) => html`<div class=${`guide-line ${dir}`} style=${at}></div>`)}
          <div class="guide-line center vertical" style=${{ left: pct(center.x), top: pct(edges.top), bottom: pct(1 - edges.bottom) }}></div>
          <div class="guide-line center horizontal" style=${{ top: pct(center.y), left: pct(edges.left), right: pct(1 - edges.right) }}></div>
          <div class=${`guide-grabs ${selected && !viewing ? 'over-player' : ''}`}>
            ${guideSides.map(
              ({ side, dir, at }) => html`<div
                class=${`guide-grab ${dir}`}
                data-side=${side}
                style=${at}
                title=${tr('guide.dragTitle')}
                onPointerDown=${(e) => guideDown(e, side)}
                onPointerMove=${guideMove}
                onPointerUp=${guideUp}
                onPointerCancel=${guideUp}
                onDblClick=${() => saveEdges(moveGuideEdge(edges, side, GUIDE_EDGES[side]))}
              ></div>`,
            )}
          </div>`}
        ${shooting && html`<${PhotoOverlay} e=${shooting} t=${t} />`}
      </div>
      ${viewing
        ? html`<${PhotoCaption} state=${state} e=${viewing} index=${photoView.index} onIndex=${(index) => setPhotoView({ id: viewing.id, index })} onClose=${() => setPhotoView(null)} run=${run} />`
        : html`<div class="monitor-caption">
        ${selected
          ? html`<span>${selected.name}</span>
              ${!trimming &&
              html`<button class="btn-link" onClick=${() => (state.ffmpeg ? setTrimming(true) : onNeedFfmpeg(() => setTrimming(true)))}>
                ${tr('bay.trim')}
              </button>`}
              <button class="btn-link" onClick=${() => run(() => post('/api/open-folder', { fileId: selected.id }))}>
                ${revealLabel(state)}
              </button>
              <button class="btn-link" onClick=${() => setSelectedId(null)}>${tr('bay.backToLive')}</button>`
          : html`<span>
              ${tr('bay.live')}${st.orientation ? tr('sep') + orientationLabel(st.orientation) : ''}${locked ? tr('bay.locked') : ''}
            </span>`}
      </div>`}
      ${selected &&
      trimming &&
      html`<${TrimBar}
        state=${state}
        file=${selected}
        videoRef=${videoRef}
        onClose=${() => setTrimming(false)}
        onDone=${(id) => (id ? setSelectedId(id) : setTrimming(false))}
        notify=${notify}
      />`}
      <${ZoomControl} device=${device} run=${run} />
      <${CameraControlPanel} device=${device} run=${run} />

      <ul class="clips">
        ${items.length ? items.map(renderItem) : html`<li class="clips-empty">${state.project ? tr('bay.noClips') : tr('bay.noProject')}</li>`}
      </ul>
    </section>
  `;
}

// 拍照時疊在監看區上：倒數的大數字、連拍到第幾張，每拍一張閃一下白光（和手機螢幕上一樣）
function PhotoOverlay({ e, t }) {
  const phase = photoPhase(e, t);
  return html`<div class="photo-overlay" aria-hidden="true">
    ${phase.kind === 'preparing' && html`<span class="photo-overlay-note">${tr('overlay.preparing')}</span>`}
    ${phase.kind === 'countdown' && html`<span class="photo-overlay-count" key=${phase.sec}>${phase.sec}</span>`}
    ${phase.kind === 'shooting' && html`<span class="photo-overlay-note">${tr('overlay.shooting', phase)}</span>`}
    ${(phase.kind === 'shooting' || phase.kind === 'saving') && html`<span class="photo-overlay-flash" key=${phase.n}></span>`}
  </div>`;
}

// 拍照設定按鈕上的小標籤：寬螢幕寫字，頂列放不下時只留圖示（style.css 的 @media；字還在，螢幕閱讀器念得到，滑過去也看得到）
const TAG_ICONS = {
  flash: 'M13.5 2 5 13.5h6L10 22l9-12h-6.2z', // 閃電
  beauty: 'M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8zM18.5 14l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z', // 閃亮
};
function IconTag({ icon, text, title }) {
  return html`<span class="picker-tag icon-tag" title=${title ?? text}>
    <svg class="tag-icon" viewBox="0 0 24 24" aria-hidden="true"><path d=${TAG_ICONS[icon]} /></svg><span class="tag-text">${text}</span>
  </span>`;
}

// 拍照設定：頂列的按鈕寫出單張或連拍、倒數幾秒，選單裡改了馬上跟著變。拍照中也可以改，下一次才套用。
// 按鈕下面那行平常是說明；拍照中改成倒數或連拍進度（頂列的拍照鈕換成同樣大小的取消鈕，頂列才不會變寬、換行），
// 每台都在錄影時寫「停止錄影後才能拍照」
function PhotoControl({ state, status, recording, open, onToggle, onClose, run }) {
  const s = state.settings;
  const o = state.photoOptions;
  const set = (patch) => run(() => post('/api/settings', patch));
  const menuRef = useInView(open);
  const burst = s.photoMode === 'burst';
  const count = burstCount(state);
  const secs = (n) => tr('unit.sec', { n });
  return html`<div class="readout menu-anchor" onfocusout=${closeOnFocusOut(open, onClose)}>
    <span class="label">${tr('photo.label')}</span>
    <button class="picker photo-picker" aria-expanded=${open} onClick=${onToggle}>
      <span class="picker-value">
        ${burst ? tr('photo.burstValue', { n: count }) : tr('photo.singleValue')}<small>${s.photoCountdown ? tr('photo.countdownShort', { n: s.photoCountdown }) : tr('photo.noCountdown')}</small>
      </span>
      ${flashCueOn(s) && html`<${IconTag} icon="flash" text=${tr('photo.tag.flash')} />`}
      ${beautyOn(s) && html`<${IconTag} icon="beauty" text=${tr('photo.tag.beauty')} title=${beautySummary(s.photoSkin, s.photoShape)} />`}
      <span class="caret" aria-hidden="true"></span>
    </button>
    ${status
      ? html`<span class="readout-note photo-status">${photoStatusText(status)}</span>`
      : html`<span class="readout-note">
          ${recording ? tr('photo.noteRecording') : burst ? tr('photo.noteBurst', { interval: s.burstIntervalMs / 1000, sec: s.burstSeconds }) : tr('photo.noteSingle')}
        </span>`}
    ${open &&
    html`<div class="menu spec-menu" ref=${menuRef}>
      <div class="spec-group">
        <div class="menu-title">${tr('photo.mode')}</div>
        <${Segmented}
          name="photoMode"
          label=${tr('photo.mode')}
          value=${s.photoMode}
          options=${o.modes.map((x) => ({ value: x, label: tr(`photo.mode.${x}`) }))}
          onChange=${(x) => set({ photoMode: x })}
        />
      </div>
      <div class="spec-group">
        <div class="menu-title">${tr('photo.countdown')}</div>
        <${Segmented}
          name="photoCountdown"
          label=${tr('photo.countdown')}
          value=${s.photoCountdown}
          options=${o.countdowns.map((n) => ({ value: n, label: n ? secs(n) : tr('photo.noCountdownShort') }))}
          onChange=${(n) => set({ photoCountdown: n })}
        />
        <p class="menu-hint">${tr('photo.countdownHint')}</p>
      </div>
      ${burst &&
      html`<div class="spec-group">
        <div class="menu-title">${tr('photo.interval')}</div>
        <${Segmented}
          name="burstIntervalMs"
          label=${tr('photo.interval')}
          value=${s.burstIntervalMs}
          options=${o.intervals.map((ms) => ({ value: ms, label: secs(ms / 1000) }))}
          onChange=${(ms) => set({ burstIntervalMs: ms })}
        />
        <div class="menu-title">${tr('photo.duration')}</div>
        <${Segmented}
          name="burstSeconds"
          label=${tr('photo.duration')}
          value=${s.burstSeconds}
          options=${o.seconds.map((n) => ({ value: n, label: secs(n) }))}
          onChange=${(n) => set({ burstSeconds: n })}
        />
        <p class="menu-hint">${tr('photo.burstHint', { n: count })}</p>
      </div>`}
      <div class="spec-group beauty-group">
        <div class="menu-title">${tr('photo.beauty')}</div>
        <div class="menu-sub">${tr('photo.skin')}</div>
        <${Segmented}
          name="photoSkin"
          label=${`${tr('photo.beauty')}: ${tr('photo.skin')}`}
          value=${s.photoSkin}
          options=${o.beautyLevels.map((n) => ({ value: n, label: tr(`photo.level.${n}`) }))}
          onChange=${(n) => set({ photoSkin: n })}
        />
        <div class="menu-sub">${tr('photo.shape')}</div>
        <${Segmented}
          name="photoShape"
          label=${`${tr('photo.beauty')}: ${tr('photo.shape')}`}
          value=${s.photoShape}
          options=${o.beautyLevels.map((n) => ({ value: n, label: tr(`photo.level.${n}`) }))}
          onChange=${(n) => set({ photoShape: n })}
        />
        <p class="menu-hint">${tr('photo.beautyHint')}${burst && beautyOn(s) ? ` ${tr('photo.beautyBurstHint')}` : ''}</p>
        ${beautyNotes(state).map((n) => html`<p class="menu-hint warn">${n}</p>`)}
      </div>
      <div class="spec-group">
        <div class="menu-title">${tr('photo.reminder')}</div>
        <${Switch}
          label=${tr('photo.flash')}
          note=${s.photoCountdown ? tr('photo.flashNote') : tr('photo.flashNeedsCountdown')}
          checked=${s.photoFlash}
          disabled=${!s.photoCountdown}
          onChange=${(on) => set({ photoFlash: on })}
        />
        ${photoNotes(state).map((n) => html`<p class="menu-hint warn">${n}</p>`)}
      </div>
    </div>`}
  </div>`;
}

// 清單上的一組照片：單張或一次連拍。點了在監看區看，垃圾桶把這一次每台手機拍的一起移走
function PhotoItem({ e, state, t, selected, onView, onTrash, run }) {
  const sep = tr('sep');
  const burst = e.mode === 'burst';
  let detail;
  if (e.state === 'capturing') {
    const phase = photoPhase(e, t);
    detail =
      phase.kind === 'countdown'
        ? tr('photoItem.countdown', { n: phase.sec })
        : phase.kind === 'shooting'
          ? tr('photoItem.shooting', phase)
          : tr(phase.kind === 'preparing' ? 'photoItem.preparing' : 'photoItem.saving');
  } else if (e.state === 'uploading') detail = tr('photoItem.uploading', { n: e.received, count: e.taken ?? e.count });
  else if (e.state === 'ready') {
    detail =
      (burst ? tr('photoItem.burst', { n: e.received, interval: e.intervalMs / 1000 }) : tr('photoItem.single')) +
      (e.width ? sep + `${e.width}×${e.height}` : '') +
      sep +
      fmtBytes(e.size) +
      (burst && e.taken != null && e.taken < e.count ? tr('photoItem.stoppedEarly', { n: e.count }) : '');
  } else detail = (e.error || tr('photoItem.failed')) + (e.received ? sep + tr('photoItem.received', { n: e.received }) : '');

  // 同一次拍照的另一台，第一張差多少
  const first = e.shots[0];
  const peer = state.photos.find((x) => x.groupId === e.groupId && x.deviceId !== e.deviceId && x.shots[0]?.takenAt);
  let sync = null;
  if (peer && first?.takenAt && first.index === peer.shots[0].index) {
    const diff = first.takenAt - peer.shots[0].takenAt;
    const ms = Math.round(Math.abs(diff));
    const name = state.devices.find((d) => d.id === peer.deviceId)?.name ?? tr('clip.otherPhone');
    sync = ms === 0 ? tr('photoItem.syncSame', { name }) : tr(diff > 0 ? 'clip.syncLater' : 'clip.syncEarlier', { name, ms });
  }
  const viewable = e.received > 0;
  return html`<li class=${`clip photo-item ${selected ? 'selected' : ''} ${viewable ? 'playable' : ''}`} onClick=${viewable ? onView : undefined}>
    <div class="clip-info">
      <div class="clip-title">
        <button
          class="clip-name clip-open"
          disabled=${!viewable}
          onClick=${(ev) => {
            ev.stopPropagation();
            onView();
          }}
          title=${`${burst ? joinPath(state, e.dir) : joinPath(state, e.dir, e.name)}${viewable ? `\n${tr('photoItem.viewTitle')}` : ''}`}
        >
          ${first && html`<img class="photo-thumb" src=${`/photo/${e.id}/${first.index}`} alt="" loading="lazy" decoding="async" />`}${e.name}
        </button>
      </div>
      <span class="clip-meta">
        <span class=${`chip ${PHOTO_CHIP[e.state]}`}>${tr(`photoState.${e.state}`)}</span>
        <span>${detail}</span>
        ${e.beauty &&
        html`<span class=${`photo-tag ${e.beautyFailed ? 'warn' : ''}`} title=${beautySummary(e.beauty.skin, e.beauty.shape)}>
          ${e.beautyFailed ? tr('photoItem.beautyFailed', { n: e.beautyFailed, burst }) : tr('photoItem.beauty')}
        </span>`}
        ${sync && html`<span class="clip-sync">${sync}</span>`}
      </span>
    </div>
    ${viewable &&
    !isCapturing(e) &&
    html`<button
      class="clip-reveal"
      title=${revealLabel(state)}
      aria-label=${tr('clip.revealAria', { name: e.name, action: revealLabel(state) })}
      onClick=${(ev) => {
        ev.stopPropagation();
        run(() => post('/api/open-folder', { photoId: e.id }));
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5v10a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5V9.5A1.5 1.5 0 0 0 19 8h-7l-2-2.5H5a1.5 1.5 0 0 0-1.5 2z" /></svg>
    </button>`}
    ${!isCapturing(e) &&
    html`<button
      class="clip-trash"
      title=${tr('photoItem.trash', { trash: state.trashName })}
      aria-label=${tr('photoItem.trashAria', { name: e.name, trash: state.trashName })}
      onClick=${(ev) => {
        ev.stopPropagation();
        onTrash();
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 12.5a1.5 1.5 0 0 0 1.5 1.4h7a1.5 1.5 0 0 0 1.5-1.4L18 7M10 11v6M14 11v6" /></svg>
    </button>`}
    ${e.state === 'uploading' && html`<div class="clip-progress"><span style=${{ width: `${(e.received / Math.max(1, e.taken ?? e.count)) * 100}%` }}></span></div>`}
  </li>`;
}

// 看照片時監看區下方：檔名、連拍的上一張／下一張和拉桿、在資料夾中顯示、回到即時畫面。
// 焦點在這一列時 ← → 換張、Home／End 跳到第一張／最後一張（拉桿自己會處理方向鍵）。
// 到頭尾時上一張／下一張用 aria-disabled 而不是 disabled：按鈕灰掉時焦點才不會跑掉，方向鍵還能繼續用
function PhotoCaption({ state, e, index, onIndex, onClose, run }) {
  const pos = Math.max(0, e.shots.findIndex((s) => s.index === index));
  const count = e.shots.length;
  const go = (p) => {
    const to = Math.min(count - 1, Math.max(0, p));
    if (to !== pos) onIndex(e.shots[to].index);
  };
  const onKeyDown = (ev) => {
    if (e.mode !== 'burst' || ev.target.type === 'range') return;
    const next = stepByKey(ev.key, pos, count);
    if (next === null) return;
    ev.preventDefault();
    go(next);
  };
  return html`<div class="monitor-caption photo-caption" onKeyDown=${onKeyDown}>
      <span>${shotName(e, index)}</span>
      ${e.mode === 'burst' &&
      html`<span class="photo-step">
        <button class="step-btn" aria-disabled=${pos <= 0} onClick=${() => go(pos - 1)} aria-label=${tr('photo.prev')} title=${tr('photo.prevTitle')}>‹</button>
        ${tr('photo.position', { n: pos + 1, count })}
        <button class="step-btn" aria-disabled=${pos >= count - 1} onClick=${() => go(pos + 1)} aria-label=${tr('photo.next')} title=${tr('photo.nextTitle')}>›</button>
      </span>`}
      <button class="btn-link" onClick=${() => run(() => post('/api/open-folder', { photoId: e.id }))}>${revealLabel(state)}</button>
      <button class="btn-link" onClick=${onClose}>${tr('bay.backToLive')}</button>
    </div>
    ${e.mode === 'burst' &&
    e.shots.length > 1 &&
    html`<input
      class="photo-scrub"
      type="range"
      min="0"
      max=${e.shots.length - 1}
      value=${pos}
      aria-label=${tr('photo.scrub')}
      onInput=${(ev) => go(Number(ev.target.value))}
    />`}`;
}

function PhotoTrashModal({ state, ids, onClose, onConfirm }) {
  const sets = state.photos.filter((e) => ids.includes(e.id));
  const n = sets.reduce((sum, e) => sum + e.received, 0);
  const trash = state.trashName;
  return html`<${ConfirmModal} title=${tr('trash.title', { trash })} confirmLabel=${tr('trash.title', { trash })} danger onClose=${onClose} onConfirm=${onConfirm}>
    <p>${tr('photoTrash.question', { sets: sets.length, n, trash, size: fmtBytes(sets.reduce((sum, e) => sum + e.size, 0)) })}</p>
    <ul class="trash-list">
      ${sets.map((e) => html`<li>${e.name}</li>`)}
    </ul>
    ${sets.some((e) => e.mode === 'burst') && html`<p class="hint">${tr('photoTrash.folder')}</p>`}
    <p class="hint">${tr('photoTrash.recover', { trash })}</p>
  <//>`;
}

// 即時畫面：<img> 由 onPreviewFrame 直接換圖。3 秒沒有新畫面就顯示原因。
function LiveView({ device }) {
  const imgRef = useRef(null);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    const view = { img: imgRef.current, url: null, at: 0 };
    view.img.onload = () => { view.at = Date.now(); setFresh(true); };
    if (!liveViews.has(device.id)) liveViews.set(device.id, new Set());
    liveViews.get(device.id).add(view);
    sendWatchList();
    const timer = setInterval(() => setFresh(Date.now() - view.at < 3000), 1000);
    return () => {
      clearInterval(timer);
      liveViews.get(device.id)?.delete(view);
      if (!liveViews.get(device.id)?.size) liveViews.delete(device.id);
      view.img.onload = null;
      if (view.url) URL.revokeObjectURL(view.url);
      sendWatchList();
    };
  }, [device.id]);
  let reason = tr('live.waiting');
  if (!device.online) reason = tr(device.moved ? 'live.moved' : 'live.offline');
  else if (!device.features.includes('preview')) reason = tr('live.oldApp');
  else if (device.status.cameraReady === false) reason = tr('live.cameraNotReady');
  return html`<img ref=${imgRef} class="live" alt=${tr('live.alt', { name: device.name })} />
    ${fresh ? html`<span class="live-badge">${tr('live.badge')}</span>` : html`<div class="monitor-empty">${reason}</div>`}`;
}

// 裁剪：在監看區播放時，拖時間軸上的兩個把手設定開頭和結尾。同一段的每台手機一起裁，另存成檔名加 _1 的新檔，原本的不動。
// 用 ffmpeg 串流複製、不重新壓縮，所以開頭只能從關鍵影格開始（手機大多每 1 秒一個）。
const fmtSec = (s) => `${fmtClock(s * 1000)}.${Math.floor((s % 1) * 10)}`;
const THUMBS = 10;

// 時間軸上的縮圖：用一個看不到的 video 依序跳到幾個位置，畫成小圖。抓不到就只顯示時間軸。
function useThumbnails(fileId) {
  const [thumbs, setThumbs] = useState([]);
  useEffect(() => {
    let cancelled = false;
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.src = `/media/${fileId}`;
    const wait = (event) =>
      Promise.race([new Promise((resolve) => v.addEventListener(event, resolve, { once: true })), new Promise((resolve) => setTimeout(resolve, 4000))]);
    (async () => {
      await wait('loadedmetadata');
      if (!v.videoWidth) return;
      const canvas = document.createElement('canvas');
      canvas.height = 72;
      canvas.width = Math.round((72 * v.videoWidth) / v.videoHeight);
      const out = [];
      for (let i = 0; i < THUMBS && !cancelled; i++) {
        v.currentTime = ((i + 0.5) / THUMBS) * v.duration;
        await wait('seeked');
        canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
        out.push(canvas.toDataURL('image/jpeg', 0.7));
        if (!cancelled) setThumbs([...out]);
      }
    })().catch(() => {});
    return () => {
      cancelled = true;
      v.removeAttribute('src');
      v.load();
    };
  }, [fileId]);
  return thumbs;
}

function TrimBar({ state, file, videoRef, onClose, onDone, notify }) {
  const duration = Math.max(1, (file.durationMs ?? 0) / 1000);
  const [[start, end], setRange] = useState([0, duration]);
  const range = useRef([0, duration]); // 連續拖拉、按鍵時畫面還沒更新，從這裡拿最新的範圍
  const [now, setNow] = useState(0); // 播放頭
  const [busy, setBusy] = useState(false);
  const track = useRef(null);
  const drag = useRef(null); // 正在拖的：'start'、'end'，或在時間軸上拖播放頭 'seek'
  const stopAt = useRef(null); // 「播放這段」播到結尾就停
  const thumbs = useThumbnails(file.id);
  const angles = state.files.filter((g) => g.takeId === file.takeId && g.state === 'ready').length;
  const pct = (s) => `${(Math.min(duration, Math.max(0, s)) / duration) * 100}%`;

  // 播放頭跟著影片走，播放中每一格都更新；暫停時數值沒變就不會重畫
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const v = videoRef.current;
      if (v) {
        setNow(v.currentTime);
        if (stopAt.current != null && v.currentTime >= stopAt.current) {
          v.pause();
          stopAt.current = null;
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  // 拖把手時監看區跟著跳到那一格，看得到從哪裡開始、到哪裡結束
  const seekTo = (s) => {
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    stopAt.current = null;
    v.currentTime = s;
  };
  const move = (which, s) => {
    const [from, to] = range.current;
    if (which === 'start') {
      s = Math.max(0, Math.min(s, to - 1));
      range.current = [s, to];
    } else if (which === 'end') {
      s = Math.min(duration, Math.max(s, from + 1));
      range.current = [from, s];
    }
    setRange(range.current);
    seekTo(s);
  };
  const timeAt = (x) => {
    const r = track.current.getBoundingClientRect();
    return ((x - r.left) / r.width) * duration;
  };
  const onDown = (e) => {
    if (busy) return;
    drag.current = e.target.closest('[data-handle]')?.dataset.handle ?? 'seek';
    track.current.setPointerCapture(e.pointerId);
    move(drag.current, timeAt(e.clientX));
  };
  const onMove = (e) => drag.current && move(drag.current, timeAt(e.clientX));
  const onUp = () => (drag.current = null);
  // 鍵盤：方向鍵每次 0.1 秒，按著 Shift 每次 1 秒
  const onKey = (which) => (e) => {
    const step = e.shiftKey ? 1 : 0.1;
    const cur = range.current[which === 'start' ? 0 : 1];
    const next = { ArrowLeft: cur - step, ArrowRight: cur + step, Home: 0, End: duration }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    move(which, next);
  };
  const playRange = () => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = start;
    stopAt.current = end;
    v.play();
  };
  const submit = async () => {
    setBusy(true);
    try {
      const r = await post(`/api/takes/${file.takeId}/trim`, { fileId: file.id, start, end });
      notify(tr('trim.done', { names: listJoin(r.files.map((x) => x.name)), skipped: r.skipped.length ? listJoin(r.skipped) : '' }));
      onDone(r.files.find((x) => x.from === file.id)?.id);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return html`<div class="trim" role="group" aria-label=${tr('trim.aria')}>
    <div class="trim-head">
      <button class="btn-ghost btn-small" disabled=${busy} onClick=${playRange} title=${tr('trim.playTitle')}>${tr('trim.play')}</button>
      <span class="trim-readout">${tr('trim.readout', { start: fmtSec(start), end: fmtSec(end), len: fmtSec(end - start) })}</span>
    </div>
    <div class="trim-track" ref=${track} onPointerDown=${onDown} onPointerMove=${onMove} onPointerUp=${onUp} onPointerCancel=${onUp}>
      <div class="trim-strip">
        ${Array.from({ length: THUMBS }, (_, i) => html`<span style=${thumbs[i] ? { backgroundImage: `url(${thumbs[i]})` } : undefined}></span>`)}
      </div>
      <div class="trim-shade" style=${{ left: 0, width: pct(start) }}></div>
      <div class="trim-shade" style=${{ left: pct(end), right: 0 }}></div>
      <div class="trim-window" style=${{ left: pct(start), width: pct(end - start) }}></div>
      <div class="trim-playhead" style=${{ left: pct(now) }}></div>
      ${[
        ['start', tr('trim.in'), start],
        ['end', tr('trim.out'), end],
      ].map(
        ([which, label, s]) => html`<div
          class=${`trim-handle ${which}`}
          data-handle=${which}
          style=${{ left: pct(s) }}
          role="slider"
          tabindex="0"
          aria-label=${label}
          aria-valuemin="0"
          aria-valuemax=${duration.toFixed(1)}
          aria-valuenow=${s.toFixed(1)}
          aria-valuetext=${fmtSec(s)}
          onKeyDown=${onKey(which)}
        ></div>`,
      )}
    </div>
    <p class="hint">${tr('trim.hint', { angles })}</p>
    <div class="trim-actions">
      <button class="btn-ghost btn-small" disabled=${busy} onClick=${onClose}>${tr('common.cancel')}</button>
      <button class="btn-primary btn-small" disabled=${busy || end - start < 1} onClick=${submit}>${busy ? tr('trim.busy') : tr('trim.submit')}</button>
    </div>
  </div>`;
}

const defaultControls = () => ({ exposureEv: 0, whiteBalance: 'auto', gains: [2, 1, 1, 2] });
const controlsOf = (d) => d.status.cameraControls ?? defaultControls();
const canControl = (d) => d.online && d.status.cameraReady && d.features.includes('cameraControls') && !d.status.controlsLocked;
const calibrationBusy = new Set();

function ControlSlider({ label, value, min, max, step, disabled, onChange }) {
  const [draft, setDraft] = useState(null);
  const shown = draft ?? value;
  return html`<label class="camera-slider"><span>${label}</span><output>${Number(shown).toFixed(2)}</output>
    <input type="range" min=${min} max=${max} step=${step} value=${shown} disabled=${disabled}
      onInput=${(e) => setDraft(Number(e.currentTarget.value))}
      onChange=${(e) => { const value = Number(e.currentTarget.value); setDraft(null); onChange(value); }}
    /></label>`;
}

function CameraControlPanel({ device, run }) {
  const supported = device.features.includes('cameraControls');
  const unavailable = !device.online ? 'camera.offline' : !device.appVersion ? 'camera.connecting' : 'camera.update';
  const c = controlsOf(device);
  const cap = device.camera;
  const disabled = !canControl(device) || calibrationBusy.has(device.id);
  const send = (value) => run(() => post(`/api/devices/${device.id}/camera-controls`, value));
  return html`<details class="camera-controls"><summary>${tr('camera.title')}
    <span>${supported ? `${c.exposureEv >= 0 ? '+' : ''}${c.exposureEv.toFixed(2)} EV · ${tr(`camera.${c.whiteBalance}`)}` : tr(unavailable)}</span>
    </summary>
    ${!supported ? html`<p>${tr(unavailable)}</p>` : html`
      <p>${tr(device.status.cameraControlsError ? `camera.error.${device.status.cameraControlsError}` : device.status.controlsLocked ? 'camera.locked' : 'camera.hint')}</p>
      <${ControlSlider} label=${tr('camera.exposure')} value=${c.exposureEv} min=${cap?.exposureRange?.[0] ?? 0}
        max=${cap?.exposureRange?.[1] ?? 0} step=${cap?.exposureStep ?? 1}
        disabled=${disabled || !cap?.exposureRange || cap.exposureRange[0] === cap.exposureRange[1]}
        onChange=${(exposureEv) => send({ ...c, exposureEv })} />
      <label class="camera-mode">${tr('camera.wb')}
        <select value=${c.whiteBalance} disabled=${disabled || !cap?.manualWhiteBalance}
          onChange=${(e) => send({ ...c, whiteBalance: e.currentTarget.value })}>
          <option value="auto">${tr('camera.auto')}</option><option value="manual">${tr('camera.manual')}</option>
        </select>
      </label>
      ${cap?.manualWhiteBalance ? [0, 1, 3].map((index, i) => html`<${ControlSlider}
        key=${index} label=${tr(['camera.red', 'camera.green', 'camera.blue'][i])} value=${c.gains[index]}
        min="1" max="8" step="0.05" disabled=${disabled || c.whiteBalance !== 'manual'}
        onChange=${(v) => { const gains = [...c.gains]; if (index === 1) gains[2] = Math.min(8, Math.max(1, gains[2] * v / gains[1])); gains[index] = v; send({ ...c, gains }); }}
      />`) : html`<p>${tr('camera.noWb')}</p>`}
      <button class="btn-ghost btn-small" disabled=${disabled} onClick=${() => send(defaultControls())}>${tr('camera.reset')}</button>
    `}
  </details>`;
}

function currentFrame(id, region, after = 0) {
  const views = [...(liveViews.get(id) ?? [])];
  const view = views.find((v) => v.at >= after && Date.now() - v.at < 2500 && v.img?.complete && v.img.naturalWidth);
  if (!view) throw new Error(tr('match.noFrame'));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = view.img;
  ctx.drawImage(img, region.x * img.naturalWidth, region.y * img.naturalHeight,
    region.size * img.naturalWidth, region.size * img.naturalHeight, 0, 0, 64, 64);
  const sample = samplePixels(ctx.getImageData(0, 0, 64, 64).data);
  if (!sample) throw new Error(tr('match.badSample'));
  return sample;
}

function MatchPreview({ device, region, onRegion }) {
  return html`<div class="match-preview"><strong>${device.name}</strong>
    <label class="sample-size">${tr('match.sampleSize')}<select value=${region.size}
      onChange=${(e) => { const size = Number(e.currentTarget.value); onRegion({ size,
        x: Math.max(0, Math.min(1 - size, region.x + (region.size - size) / 2)),
        y: Math.max(0, Math.min(1 - size, region.y + (region.size - size) / 2)) }); }}>
      ${[0.1, 0.2, 0.3, 0.5].map((size) => html`<option value=${size}>${size * 100}%</option>`)}
    </select></label>
    <div class=${`monitor ${device.status.orientation === 'portrait' ? 'portrait' : ''}`}
      role="button" tabIndex="0" aria-label=${tr('match.region')}
      onKeyDown=${(e) => {
        const delta = { ArrowLeft: [-0.05, 0], ArrowRight: [0.05, 0], ArrowUp: [0, -0.05], ArrowDown: [0, 0.05] }[e.key];
        if (!delta) return; e.preventDefault();
        onRegion({ ...region, x: Math.max(0, Math.min(1 - region.size, region.x + delta[0])), y: Math.max(0, Math.min(1 - region.size, region.y + delta[1])) });
      }}
      onClick=${(e) => { const box = e.currentTarget.getBoundingClientRect(); onRegion({ ...region,
        x: Math.max(0, Math.min(1 - region.size, (e.clientX - box.left) / box.width - region.size / 2)),
        y: Math.max(0, Math.min(1 - region.size, (e.clientY - box.top) / box.height - region.size / 2)) }); }}>
      <${LiveView} device=${device} />
      <div class="sample-region" style=${{ left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.size * 100}%`, height: `${region.size * 100}%` }}></div>
    </div></div>`;
}

function CameraMatch({ state }) {
  const [open, setOpen] = useState(false);
  const [referenceId, setReferenceId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [regions, setRegions] = useState({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [undo, setUndo] = useState(null);
  const latest = useRef(state);
  latest.current = state;
  const cancelled = useRef(false);
  useEffect(() => () => { cancelled.current = true; }, []);
  const phones = state.devices.filter((d) => d.online && d.features.includes('preview'));
  const reference = phones.find((d) => d.id === referenceId) ?? phones[0];
  const targets = phones.filter((d) => d.id !== reference?.id);
  const target = targets.find((d) => d.id === targetId) ?? targets[0];
  const regionOf = (id) => regions[id] ?? { x: 0.35, y: 0.35, size: 0.3 };
  const updateRegion = (id, region) => { if (!busy) { setRegions((all) => ({ ...all, [id]: region })); setResult(''); } };
  const available = reference && target && canControl(target) && reference.status.cameraReady && !busy;
  const freshDevice = (id) => latest.current.devices.find((d) => d.id === id);
  const align = async () => {
    setBusy(true); setResult('');
    calibrationBusy.add(target.id);
    calibrationBusy.add(reference.id);
    try {
      const original = structuredClone(controlsOf(freshDevice(target.id)));
      // Read both samples before making any change; an invalid sample must never alter a phone.
      const referenceSample = currentFrame(reference.id, regionOf(reference.id));
      let targetSample = currentFrame(target.id, regionOf(target.id));
      setUndo({ id: target.id, controls: original });
      for (let i = 0; i < 4; i++) {
        if (cancelled.current) return;
        const d = freshDevice(target.id);
        if (!d || !canControl(d) || !freshDevice(reference.id)?.online) throw new Error(tr('match.unavailable'));
        const next = matchControls(referenceSample, targetSample, controlsOf(d), d.camera);
        await post(`/api/devices/${d.id}/camera-controls`, next);
        // Wait for the phone's acknowledgement, then for AE and the streamed image to settle.
        const until = Date.now() + 4500;
        let accepted = false;
        while (Date.now() < until && !cancelled.current) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          const actual = freshDevice(d.id)?.status.cameraControls;
          if (actual && Math.abs(actual.exposureEv - next.exposureEv) < 0.01 && actual.whiteBalance === next.whiteBalance &&
            (next.whiteBalance === 'auto' || actual.gains.every((g, n) => Math.abs(g - next.gains[n]) < 0.02))) { accepted = true; break; }
        }
        if (!accepted) throw new Error(tr('match.timeout'));
        const appliedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 1100));
        if (cancelled.current) return;
        const frameDeadline = Date.now() + 5000;
        for (;;) {
          if (cancelled.current) return;
          try { targetSample = currentFrame(target.id, regionOf(target.id), appliedAt + 600); break; }
          catch (e) { if (Date.now() >= frameDeadline) throw e; }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        const delta = difference(referenceSample, targetSample);
        if (Math.abs(delta.ev) < Math.max(0.12, d.camera.exposureStep / 2) &&
          (!d.camera.manualWhiteBalance || Math.max(Math.abs(delta.red), Math.abs(delta.blue)) < 0.08)) break;
      }
      const delta = difference(referenceSample, targetSample);
      setResult(tr('match.result', { ev: delta.ev.toFixed(2), color: ((2 ** Math.max(Math.abs(delta.red), Math.abs(delta.blue)) - 1) * 100).toFixed(0) }));
    } catch (e) { setResult(e.message); }
    finally { calibrationBusy.delete(target.id); calibrationBusy.delete(reference.id); setBusy(false); }
  };
  const restore = async () => {
    setBusy(true);
    try { await post(`/api/devices/${undo.id}/camera-controls`, undo.controls); setUndo(null); setResult(tr('match.restored')); }
    catch (e) { setResult(e.message); }
    finally { setBusy(false); }
  };
  if (state.devices.length < 2) return null;
  return html`<section class="camera-match"><button class="btn-ghost" aria-expanded=${open}
      onClick=${() => setOpen(!open)} disabled=${busy}>${tr('match.title')}</button>
    ${open && html`<p>${tr('match.hint')}</p>
      <div class="match-selectors">
        <label>${tr('match.reference')}<select value=${reference?.id ?? ''} disabled=${busy} onChange=${(e) => { setReferenceId(e.currentTarget.value); setResult(''); }}>
          ${phones.map((d) => html`<option value=${d.id}>${d.name}</option>`)}</select></label>
        <label>${tr('match.target')}<select value=${target?.id ?? ''} disabled=${busy} onChange=${(e) => { setTargetId(e.currentTarget.value); setResult(''); }}>
          ${targets.map((d) => html`<option value=${d.id}>${d.name}</option>`)}</select></label>
      </div>
      ${reference && target ? html`<div class="match-previews">
        <${MatchPreview} key=${reference.id} device=${reference} region=${regionOf(reference.id)} onRegion=${(r) => updateRegion(reference.id, r)} />
        <${MatchPreview} key=${target.id} device=${target} region=${regionOf(target.id)} onRegion=${(r) => updateRegion(target.id, r)} />
      </div>` : html`<p>${tr('match.unavailable')}</p>`}
      <div class="match-actions"><button class="btn-ghost" disabled=${!available} onClick=${align}>${tr(busy ? 'match.busy' : 'match.apply')}</button>
        ${undo && html`<button class="btn-ghost" disabled=${busy || !freshDevice(undo.id) || !canControl(freshDevice(undo.id))} onClick=${restore}>${tr('match.undo')}</button>`}
        ${target && !target.camera?.manualWhiteBalance && html`<span>${tr('camera.noWb')}</span>`}
      </div>
      <p role="status">${result || tr('match.approximate')}</p>
    `}
  </section>`;
}

const roundZoom = (z) => Math.round(z * 10) / 10;
const fmtZoom = (z) => `${Number.isInteger(z) ? z : z.toFixed(1)}×`;

// 變焦：常用倍率的按鈕加上滑桿（對數刻度，放大一倍的距離都一樣）。範圍由手機回報，有廣角鏡頭的手機可以小於 1×。
function ZoomControl({ device, run }) {
  const [dragging, setDragging] = useState(null); // 拖曳中的倍率
  const lastSent = useRef(0);
  const range = device.features.includes('zoom') ? device.status.zoomRange : null;
  if (!range || !(range[1] > range[0])) return null;
  const [min, max] = range;
  const presets = [...new Set([min < 1 ? roundZoom(min) : null, 1, 2, 3, 5, 10])].filter((z) => z && z >= min && z <= max);
  const toPos = (z) => Math.round((Math.log(z / min) / Math.log(max / min)) * 1000);
  const fromPos = (pos) => Math.min(max, Math.max(min, roundZoom(min * Math.pow(max / min, pos / 1000))));
  const send = (z) => run(() => post(`/api/devices/${device.id}/zoom`, { ratio: z }));
  // 手機會把倍率限制在它能用的範圍內，顯示的是手機實際用的倍率
  const current = Math.min(max, Math.max(min, device.zoom ?? 1));
  const shown = dragging ?? current;
  return html`<div class="zoom">
    <span class="label">${tr('zoom.label')}</span>
    <div class="zoom-presets">
      ${presets.map(
        (z) => html`<button class=${`zoom-chip ${Math.abs(z - current) < 0.05 ? 'on' : ''}`} disabled=${!device.online} onClick=${() => send(z)}>
          ${fmtZoom(z)}
        </button>`,
      )}
    </div>
    <input
      type="range"
      min="0"
      max="1000"
      value=${toPos(shown)}
      disabled=${!device.online}
      aria-label=${tr('zoom.aria', { name: device.name })}
      aria-valuetext=${fmtZoom(shown)}
      onInput=${(e) => {
        const z = fromPos(Number(e.target.value));
        setDragging(z);
        // 拖曳中也送，配合即時畫面邊看邊調；太密的就略過
        if (Date.now() - lastSent.current > 150) {
          lastSent.current = Date.now();
          send(z);
        }
      }}
      onChange=${(e) => {
        setDragging(null);
        send(fromPos(Number(e.target.value)));
      }}
    />
    <span class="zoom-value">${fmtZoom(shown)}</span>
  </div>`;
}

function Meter({ label, value, level }) {
  return html`<div class="meter">
    <div class="label">${label}</div>
    <div class=${`meter-value ${level || ''}`}>${value}</div>
  </div>`;
}

// 錄影中的音量條：-60 dBFS 以下當成沒有聲音，接近 0 dBFS 是爆音。資料直接從 levels 拿，不重畫整頁。
function AudioMeter({ device }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const update = () => setTick((n) => n + 1);
    levelViews.add(update);
    return () => levelViews.delete(update);
  }, []);
  const value = levels.get(device.id);
  if (value === undefined) return null;
  const pct = Math.max(0, Math.min(100, ((value + 60) / 60) * 100));
  const zone = value >= -1 ? 'clip' : value <= -60 ? 'silent' : value >= -9 ? 'hot' : '';
  return html`<div
    class="audio-meter"
    role="meter"
    aria-label=${tr('bay.level')}
    aria-valuemin="-60"
    aria-valuemax="0"
    aria-valuenow=${Math.round(value)}
    aria-valuetext=${`${Math.round(value)} dBFS`}
  >
    <span class="label">${tr('bay.level')}</span>
    <span class="audio-track"><span class=${`audio-bar ${zone}`} style=${{ width: `${pct}%` }}></span></span>
  </div>`;
}

// 傳輸速度：用最近 5 秒收到的量估算；停住多久沒有新資料
function useTransferRate(bytes) {
  const samples = useRef([]);
  const now = Date.now();
  const list = samples.current;
  if (!list.length || list[list.length - 1].bytes !== bytes) list.push({ at: now, bytes });
  while (list.length > 2 && now - list[0].at > 5000) list.shift();
  const first = list[0];
  const last = list[list.length - 1];
  const rate = last.at > first.at ? ((last.bytes - first.bytes) / (last.at - first.at)) * 1000 : null;
  return { rate, idleMs: now - last.at };
}

function Clip({ f, state, selected, onPlay, onTrash, selecting, picked, onPick, run, notify }) {
  const [renaming, setRenaming] = useState(false);
  const progress = f.size ? Math.min(1, f.receivedBytes / f.size) : null;
  const { rate, idleMs } = useTransferRate(f.receivedBytes);
  const sending = f.state === 'recording' || (f.state === 'finishing' && progress < 1);
  const stalled = sending && idleMs > 8000;
  const speed = sending && !stalled && rate ? tr('sep') + fmtRate(rate) : '';
  // 手機不支援要求的解析度時會降級，這裡標出實際錄的大小
  const wanted = state.resolutions.find((r) => r.id === f.spec.resolution);
  const actual = f.videoWidth ? sizeLabel(state, f.videoWidth, f.videoHeight) : null;
  const downgraded = wanted && f.videoWidth && (f.videoWidth !== wanted.width || f.videoHeight !== wanted.height);
  let detail;
  const sep = tr('sep');
  if (f.state === 'starting') detail = tr('clip.waiting');
  else if (f.state === 'recording') detail = tr('clip.uploading', { size: fmtBytes(f.receivedBytes), speed });
  else if (f.state === 'finishing') detail = progress >= 1 ? tr('clip.verifying') : tr('clip.finishing', { pct: Math.floor((progress ?? 0) * 100), speed });
  else if (f.state === 'ready') {
    detail =
      fmtClock(f.durationMs ?? 0) +
      sep +
      fmtBytes(f.size) +
      (actual ? sep + actual : '') +
      (f.orientation === 'portrait' ? tr('clip.portrait') : '') +
      (f.audioChannels === 2 ? tr('clip.stereo') : '') +
      (f.trimmedFrom ? tr('clip.trimmed') : '') +
      stopNote(f.stopReason);
  } else detail = f.error || tr('clip.failed');

  // 同一次錄影的另一台，顯示開始時間差多少
  const peer = state.files.find((g) => g.takeId === f.takeId && g.deviceId !== f.deviceId && g.startedAt);
  let sync = null;
  if (peer && f.startedAt) {
    const diff = f.startedAt - peer.startedAt;
    const ms = Math.round(Math.abs(diff));
    const name = state.devices.find((d) => d.id === peer.deviceId)?.name ?? tr('clip.otherPhone');
    sync = ms === 0 ? tr('clip.syncSame', { name }) : tr(diff > 0 ? 'clip.syncLater' : 'clip.syncEarlier', { name, ms });
  }

  // 平常整列都可以點，點了就在監看區播放；選取模式中點整列是勾選，錄影中、傳輸中的不能選
  const pickable = selecting && canTrash(f);
  const playable = !selecting && f.state === 'ready';
  const pick = (e) => {
    e.stopPropagation();
    onPick();
  };
  const meta = html`<span class="clip-meta">
    <span class=${`chip ${f.state}`}>${stateLabel(f.state)}</span>
    <span>${detail}</span>
    ${stalled && html`<span class="clip-warn">${tr('clip.stalled')}</span>`}
    ${downgraded && html`<span class="clip-warn">${tr('clip.downgraded', { wanted: wanted.label, w: f.videoWidth, h: f.videoHeight })}</span>`}
    ${f.micDroppedAt && f.startedAt && html`<span class="clip-warn">${tr('clip.micDropped', { at: fmtClock(f.micDroppedAt - f.startedAt) })}</span>`}
    ${sync && html`<span class="clip-sync">${sync}</span>`}
  </span>`;
  const peers = state.files.filter((g) => g.takeId === f.takeId && canTrash(g)).length;
  // 傳完的影片可以改檔名（點兩下檔名，或按旁邊的筆）、在資料夾中顯示
  const ready = !selecting && f.state === 'ready';
  const fullPath = joinPath(state, f.dir, f.name);
  const act = (fn) => (e) => {
    e.stopPropagation();
    fn();
  };
  return html`<li
    class=${`clip ${selecting ? 'selecting' : ''} ${selected ? 'selected' : ''} ${playable ? 'playable' : ''} ${pickable ? 'pickable' : ''} ${picked ? 'picked' : ''}`}
    onClick=${pickable ? onPick : playable && !renaming ? onPlay : undefined}
  >
    ${selecting &&
    html`<button class="clip-check" role="checkbox" aria-checked=${picked} disabled=${!pickable} onClick=${pick} aria-label=${tr('clip.pick', { name: f.name })}></button>`}
    <div class="clip-info">
      <div class="clip-title">
        ${renaming
          ? html`<${FileNameEditor} f=${f} notify=${notify} onClose=${() => setRenaming(false)} />`
          : selecting
            ? html`<span class="clip-name" title=${fullPath}>${f.name}</span>`
            : html`<button
                class="clip-name clip-open"
                disabled=${!playable}
                onClick=${act(onPlay)}
                onDblClick=${ready ? act(() => setRenaming(true)) : undefined}
                title=${ready ? `${fullPath}\n${tr('clip.nameTitle')}` : fullPath}
              >
                ${f.name}
              </button>`}
        ${ready &&
        !renaming &&
        html`<button class="clip-rename" title=${tr('clip.rename')} aria-label=${tr('clip.renameAria', { name: f.name })} onClick=${act(() => setRenaming(true))}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" /></svg>
        </button>`}
      </div>
      ${meta}
    </div>
    ${ready &&
    html`<button
      class="clip-reveal"
      title=${revealLabel(state)}
      aria-label=${tr('clip.revealAria', { name: f.name, action: revealLabel(state) })}
      onClick=${act(() => run(() => post('/api/open-folder', { fileId: f.id })))}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5v10a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5V9.5A1.5 1.5 0 0 0 19 8h-7l-2-2.5H5a1.5 1.5 0 0 0-1.5 2z" /></svg>
    </button>`}
    ${f.state !== 'failed' &&
    html`<button
      class=${`clip-mark ${f.marked ? 'on' : ''}`}
      aria-pressed=${!!f.marked}
      title=${f.marked ? tr('clip.unmark') : tr('clip.mark')}
      onClick=${(e) => {
        e.stopPropagation();
        run(() => post(`/api/takes/${f.takeId}/mark`, { marked: !f.marked }));
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.5 1.2 6.4L12 17.3l-5.7 3.1 1.2-6.4-4.7-4.5 6.4-.8z" /></svg>
    </button>`}
    ${!selecting &&
    canTrash(f) &&
    html`<button
      class="clip-trash"
      title=${peers > 1 ? tr('clip.trashTake', { trash: state.trashName }) : tr('clip.trashOne', { trash: state.trashName })}
      aria-label=${tr('clip.trashAria', { name: f.name, take: peers > 1, trash: state.trashName })}
      onClick=${(e) => {
        e.stopPropagation();
        onTrash();
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9.5 7V4.5h5V7M6 7l1 12.5a1.5 1.5 0 0 0 1.5 1.4h7a1.5 1.5 0 0 0 1.5-1.4L18 7M10 11v6M14 11v6" /></svg>
    </button>`}
    ${f.state === 'recording' && html`<div class="clip-progress"><span class="streaming"></span></div>`}
    ${f.state === 'finishing' && html`<div class="clip-progress"><span style=${{ width: `${(progress ?? 0) * 100}%` }}></span></div>`}
  </li>`;
}

// 改影片的檔名：只改副檔名前面那一段，Enter 或點別的地方就存，Esc 取消。
// 存不了（重複、不能用的符號）時：按 Enter 的留在原地繼續改，點別的地方的就放棄，不會被困在輸入框裡
function FileNameEditor({ f, notify, onClose }) {
  const dot = f.name.lastIndexOf('.');
  const ext = dot > 0 ? f.name.slice(dot) : '';
  const base = ext ? f.name.slice(0, dot) : f.name;
  const [value, setValue] = useState(base);
  const inputRef = useRef(null);
  const done = useRef(false); // Enter 存完會關掉輸入框，關掉時的 blur 不要再存一次
  // 輸入框一出現就選取整個檔名，馬上打字就是換掉它
  useLayoutEffect(() => inputRef.current?.select(), []);

  const commit = async (stay) => {
    if (done.current) return;
    const name = value.trim();
    if (!name || name === base) return onClose();
    done.current = true;
    try {
      await post(`/api/files/${f.id}/rename`, { name });
    } catch (e) {
      notify(e.message, 'error');
      if (stay) return void (done.current = false);
    }
    onClose();
  };

  return html`<span class="clip-rename-box" onClick=${(e) => e.stopPropagation()}>
    <input
      ref=${inputRef}
      class="clip-name-input"
      value=${value}
      maxlength="80"
      spellcheck=${false}
      aria-label=${tr('clip.renameInput')}
      onInput=${(e) => setValue(e.target.value)}
      onBlur=${() => commit(false)}
      onKeyDown=${(e) => {
        if (e.key === 'Enter') commit(true);
        if (e.key === 'Escape') {
          e.stopPropagation();
          done.current = true;
          onClose();
        }
      }}
    />${ext && html`<span class="clip-ext">${ext}</span>`}
  </span>`;
}

function NameEditor({ device, notify, id }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(device.name);
  const inputRef = useRef(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = async () => {
    if (!editing) return;
    setEditing(false);
    const name = value.trim();
    if (!name || name === device.name) return;
    try {
      await post(`/api/devices/${device.id}/rename`, { name });
    } catch (e) {
      notify(e.message, 'error');
    }
  };

  if (!editing) {
    return html`<button
      class="name"
      id=${id}
      title=${tr('name.title')}
      onClick=${() => {
        setValue(device.name);
        setEditing(true);
      }}
    >
      ${device.name}
    </button>`;
  }
  return html`<input
    ref=${inputRef}
    id=${id}
    class="name-input"
    value=${value}
    maxlength="40"
    aria-label=${tr('name.aria')}
    onInput=${(e) => setValue(e.target.value)}
    onBlur=${commit}
    onKeyDown=${(e) => {
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') {
        e.stopPropagation();
        setEditing(false);
      }
    }}
  />`;
}

// ---------- 對話框 ----------

// 用原生的 <dialog>：開著時焦點只會在對話框裡（背景不能按、Tab 不會跑出去），按 Esc 關閉，關掉後焦點回到原本的按鈕
function Modal({ title, onClose, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    // 焦點先放在有標 data-autofocus 的（例如確認視窗的「取消」），沒有的話放在內容的第一個欄位或按鈕
    const first =
      dialog.querySelector('[data-autofocus]') ?? dialog.querySelector('.modal-body :is(input, select, textarea, button, a[href])');
    first?.focus();
    // 對話框還開著時，背景的按鈕拿不到焦點，所以先關掉再移回去
    return () => {
      if (dialog.open) dialog.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return html`<dialog
    ref=${ref}
    class="modal"
    aria-label=${title}
    onCancel=${(e) => {
      e.preventDefault();
      onClose();
    }}
    onClick=${(e) => e.target === e.currentTarget && onClose()}
  >
    <div class="modal-head">
      <h2>${title}</h2>
      <button class="btn-ghost btn-small" onClick=${onClose}>${tr('common.close')}</button>
    </div>
    <div class="modal-body">${children}</div>
  </dialog>`;
}

function ConfirmModal({ title, confirmLabel, danger, onConfirm, onClose, children }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return html`<${Modal} title=${title} onClose=${onClose}>
    ${children}
    ${error && html`<p class="hint bad" role="alert">${error}</p>`}
    <div class="modal-foot">
      <button class="btn-ghost" data-autofocus onClick=${onClose}>${tr('common.cancel')}</button>
      <button class=${danger ? 'btn-danger' : 'btn-primary'} disabled=${busy} onClick=${confirm}>${confirmLabel}</button>
    </div>
  <//>`;
}

function NewProjectModal({ state, onClose, notify }) {
  const [name, setName] = useState(() => newProjectName(state));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const inputRef = useRef(null);
  useEffect(() => inputRef.current?.select(), []);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const p = await post('/api/projects', { name });
      notify(tr('newProject.created', { name: p.name, ready: state.devices.some((d) => d.online) }));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return html`<${Modal} title=${tr('newProject.title')} onClose=${onClose}>
    <div class="field">
      <label class="label" for="project-name">${tr('newProject.name')}</label>
      <input
        id="project-name"
        ref=${inputRef}
        value=${name}
        maxlength="60"
        spellcheck="false"
        onInput=${(e) => {
          setName(e.target.value);
          setError(null);
        }}
        onKeyDown=${(e) => e.key === 'Enter' && name.trim() && create()}
      />
    </div>
    ${error && html`<p class="hint bad" role="alert">${error}</p>`}
    <p class="hint">${tr('newProject.path', { path: joinPath(state, state.settings.storageDir, name.trim() || tr('alerts.projectName')) })}</p>
    ${state.project && html`<p class="hint">${tr('newProject.endsCurrent', { name: state.project.name })}</p>`}
    <div class="modal-foot">
      <button class="btn-ghost" onClick=${onClose}>${tr('common.cancel')}</button>
      <button class="btn-primary" disabled=${busy || !name.trim()} onClick=${create}>${tr('newProject.create')}</button>
    </div>
  <//>`;
}

function PairModal({ state, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const now = useNow(1000);
  const load = (renew = false) => {
    setError(null);
    post('/api/pairing', { renew }).then(setData, (e) => setError(e.message));
  };
  useEffect(() => load(), []);
  const left = data ? data.expiresAt - now : 0;
  const { devices } = state;
  const max = state.limits.maxDevices;

  return html`<${Modal} title=${tr('pair.title')} onClose=${onClose}>
    <div class="pair">
      <div class="qr-frame">
        ${data && left > 0
          ? html`<img src=${data.qr} alt=${tr('pair.qrAlt')} />`
          : html`<div class="qr-loading">${error || (data ? tr('pair.expired') : tr('pair.generating'))}</div>`}
      </div>
      <div>
        <ol class="steps">
          <li>${tr('pair.step1')}</li>
          <li>${tr('pair.step2')}</li>
          <li>${tr('pair.step3')}</li>
          <li>${tr('pair.step4')}</li>
        </ol>
        <p class="hint">${tr('pair.inApp')}</p>
        ${data &&
        html`<div class="pair-meta">
          ${tr('pair.connectsTo', { url: data.payload.url })}<br />
          ${left > 0 ? tr('pair.expiresIn', { time: fmtClock(left) }) : tr('pair.expiredShort')}${tr('sep')}<button
            class="btn-link"
            onClick=${() => load(true)}
          >
            ${tr('pair.renew')}
          </button>
        </div>`}
        <div class="pair-meta">${tr('pair.count', { n: devices.length, max })}</div>
        ${devices.length >= max && html`<p class="hint warn">${tr('pair.full')}</p>`}
        <div class="paired">
          ${devices.map((d) => html`<span class=${`paired-chip ${d.online ? 'on' : ''}`}>${d.name}</span>`)}
        </div>
      </div>
    </div>
    <details class="pair-trouble">
      <summary>${tr('pair.troubleTitle')}</summary>
      <ul>
        <li>${tr('pair.trouble1')}</li>
        ${state.platform === 'win32' && html`<li>${tr('pair.troubleWin')}</li>`}
        ${state.platform === 'darwin' && html`<li>${tr('pair.troubleMac')}</li>`}
        <li>${tr('pair.troubleVpn')}</li>
        ${data && html`<li>${tr('pair.troubleUrl', { url: data.payload.url })}</li>`}
      </ul>
    </details>
  <//>`;
}

// 手機的 App 太舊：用那支手機的相機掃 QR Code 下載最新版（GitHub Releases 上的 APK）
function UpdateAppModal({ state, devices, onClose }) {
  const [qr, setQr] = useState(null);
  const [download, setDownload] = useState(null);
  useEffect(() => {
    fetch('/api/app-qr')
      .then((r) => r.json())
      .then((d) => { setQr(d.qr); setDownload(d); }, () => {});
  }, []);
  return html`<${Modal} title=${tr('update.title')} onClose=${onClose}>
    <div class="pair">
      <div class="qr-frame">${qr ? html`<img src=${qr} alt=${tr('update.qrAlt')} />` : html`<div class="qr-loading">${tr('pair.generating')}</div>`}</div>
      <p>${tr('update.body', { names: listJoin(devices.map((d) => d.name)), n: devices.length, latest: state.latestAppVersion })}</p>
      ${download?.local && html`<p>${tr('update.local')}</p>`}
      ${download && html`<a class="btn-ghost" href=${download.url}>${tr('update.download', { version: download.version })}</a>`}
    </div>
  <//>`;
}

// 裁剪要用到 ffmpeg：照電腦的系統只列那一種裝法，裝好後按「重新檢查」，找到就直接打開時間軸
const FFMPEG_INSTALL = { darwin: ['mac', 'brew install ffmpeg'], win32: ['win', 'winget install Gyan.FFmpeg'] };

function FfmpegModal({ state, onClose, onReady }) {
  const [os, cmd] = FFMPEG_INSTALL[state.platform] ?? ['linux', 'sudo apt install ffmpeg'];
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState(false);
  // 找到的時候伺服器會推新的狀態（別的分頁按了重新檢查、或伺服器剛啟動還在找，也一樣）
  useEffect(() => {
    if (state.ffmpeg) onReady();
  }, [state.ffmpeg]);
  const copy = () =>
    navigator.clipboard.writeText(cmd).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  const check = async () => {
    setBusy(true);
    setMissing(false);
    try {
      if ((await post('/api/ffmpeg/check')).ffmpeg) onReady();
      else setMissing(true);
    } catch {
      setMissing(true);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal} title=${tr('ffmpeg.title')} onClose=${onClose}>
    <p class="install-why">${tr('ffmpeg.why')}</p>
    <ol class="steps install-steps">
      <li>${tr(`ffmpeg.${os}.open`)}</li>
      <li>
        ${tr('ffmpeg.run')}
        <div class="install-cmd">
          <code>${cmd}</code>
          <button class="btn-ghost btn-small" onClick=${copy}>${copied ? tr('ffmpeg.copied') : tr('ffmpeg.copy')}</button>
        </div>
        <p class="hint">${tr(`ffmpeg.${os}.note`)}</p>
      </li>
      <li>${tr('ffmpeg.done')}</li>
    </ol>
    ${missing && html`<p class="hint warn" role="alert">${tr(os === 'win' ? 'ffmpeg.notFoundWin' : 'ffmpeg.notFound')}</p>`}
    <div class="modal-foot">
      <button class="btn-ghost" onClick=${onClose}>${tr('common.cancel')}</button>
      <button class="btn-primary" disabled=${busy} onClick=${check}>${busy ? tr('ffmpeg.checking') : tr('ffmpeg.check')}</button>
    </div>
  <//>`;
}

function SettingsModal({ state, onClose, notify }) {
  const [dir, setDir] = useState(state.settings.storageDir);
  const [checked, setChecked] = useState(null); // 還沒儲存的資料夾查到的空間：{ dir, info }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const saved = dir === state.settings.storageDir;
  const s = saved ? state.storage : checked?.dir === dir ? checked.info : null;

  // 選了或打了別的資料夾就先查那裡剩多少空間、能不能用，不用等到儲存；打字時停一下才查
  useEffect(() => {
    if (saved || !dir.trim()) return;
    const timer = setTimeout(() => post('/api/folder-info', { dir }).then((info) => setChecked({ dir, info }), () => {}), 300);
    return () => clearTimeout(timer);
  }, [dir, saved]);

  // 儲存時伺服器會檢查資料夾存在而且可以寫入，不會自動建立
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await post('/api/settings', { storageDir: dir });
      notify(tr('settings.saved'));
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  // 跳出系統的選擇資料夾視窗（瀏覽器本身拿不到資料夾的完整路徑）
  const choose = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await post('/api/choose-folder');
      if (r.path) setDir(r.path);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Modal} title=${tr('settings.title')} onClose=${onClose}>
    <div class="field">
      <label class="label" for="storage-dir">${tr('settings.folder')}</label>
      <div class="field-row" onDrop=${() => setError(tr('settings.dropHint'))}>
        <input
          id="storage-dir"
          value=${dir}
          spellcheck="false"
          onInput=${(e) => {
            setDir(e.target.value);
            setError(null);
          }}
          onKeyDown=${(e) => e.key === 'Enter' && save()}
        />
        <button class="btn-ghost" disabled=${busy} onClick=${choose}>${tr('settings.choose')}</button>
      </div>
      ${error && html`<p class="hint bad" role="alert">${error}</p>`}
      <p class="hint">${tr('settings.folderHint', { formats: state.diskFormats })}</p>
      ${s &&
      (s.available
        ? html`<p class=${`hint ${s.warning ? 'warn' : ''}`}>${tr('settings.free', { free: fmtBytes(s.freeBytes), format: s.format, warning: s.warning })}</p>`
        : html`<p class="hint bad">${tr('settings.bad', { error: s.error })}</p>`)}
    </div>
    <div class="field">
      <span class="label">${tr('settings.sounds')}</span>
      <${Switch}
        label=${tr('settings.soundsLabel')}
        note=${tr('settings.soundsHint')}
        checked=${state.settings.sounds}
        onChange=${(sounds) => post('/api/settings', { sounds }).catch((err) => setError(err.message))}
      />
    </div>
    <p class="hint">
      ${tr('settings.version', { version: state.version })}${tr('sep')}<a href="https://github.com/dean9703111/multicam-recorder/releases/latest" target="_blank" rel="noopener">${tr('settings.latest')}</a>
    </p>
    <div class="modal-foot">
      <button class="btn-ghost" onClick=${onClose}>${tr('common.cancel')}</button>
      <button class="btn-primary" disabled=${busy} onClick=${save}>${tr('settings.save')}</button>
    </div>
  <//>`;
}

render(html`<${App} />`, document.getElementById('app'));
