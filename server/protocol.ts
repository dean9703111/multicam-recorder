// 手機 ↔ 電腦的通訊格式，Android App 依照這份實作。
//
// 1. QR Code 的內容是網址 http://<電腦>:8787/pair?code=<配對碼>。
//    App 內掃描：直接從網址取出電腦位址和配對碼。
//    用手機相機掃描：打開的網頁有按鈕，會用 multicam://pair?server=<電腦位址>&code=<配對碼> 打開 App。
//    拿到之後 POST {電腦}/api/pair 換到 deviceToken（之後都用它）。
// 2. 連 WebSocket {url}/ws/device?token=<deviceToken>，第一則訊息送 hello。
//    定期送 sync 對時：offset = t1 - (t0 + t2) / 2，t2 是手機收到回覆的時間，取來回最短的那次。
// 3. 收到 start 後，在 startAt（電腦時間）開始錄影；錄影中就用
//    PUT /api/upload/:fileId?offset=N 把檔案已寫入的部分邊錄邊傳（header 帶 X-Device-Token）。
//    傳失敗時用 GET /api/upload/:fileId 查電腦已收到多少，從那裡續傳。
// 4. 停止後：傳完剩下的位元組 → POST finish → 把整個檔案以 CHUNK_SIZE 分段算 SHA-256
//    → POST verify，依回覆補傳 resend 列出的分段，再 verify 一次，直到 ok。
//    （MP4 在停止時會改寫檔頭，所以第 0 段幾乎一定要補傳。）
//    已經傳完的檔案，GET 回完整大小、finish 和 verify 都回 ok，沒收到回覆時重送也不會出錯。
//    電腦回 404（不認得這支影片，例如在電腦上被刪掉了）時不要再傳，但影片要留在手機上，
//    並讓使用者看得到「有影片沒傳到電腦」，可以存到手機的影片資料夾。
//
// 其他規則：
// - 錄到 maxDurationSec 時手機自己停止，reason 用 'maxDuration'；手機空間快滿時提早停止，reason 用 'storageFull'；
//   碰到手機單一影片的大小上限（不少手機的 MediaRecorder 是 4 GB）時用 'fileSizeLimit'。
// - 錄影中大約每秒 4 次送 audio，回報這段時間最大的音量（dBFS），電腦用來顯示音量表、偵測沒有聲音或爆音。
// - status 的 thermal 是系統的發熱等級（PowerManager.getCurrentThermalStatus），太熱時電腦會提醒。
// - 還沒到 startAt 就收到 stop：取消這次錄影，回 recordingFailed。
// - WebSocket 斷線時照常錄影和上傳；recordingStarted、recordingStopped 等訊息先排隊，連回來再送。
// - 即時畫面：收到 preview on 之後，大約每秒 5 張，把目前的預覽畫面轉正、壓成 JPEG（長邊 640，直拿時是 360×640），
//   用 WebSocket 的二進位訊息送出；收到 preview off 就停。網路塞住時寧可丟掉，不要排隊。
// - 方向：直拿錄直的、橫拿錄橫的。在 status 回報 orientation，轉向時馬上回報；
//   開始錄影時鎖住當下的方向直到停止，recordingStarted 也帶 orientation。
// - 變焦：收到 zoom 就把倍率套到預覽和錄影（超出範圍時取最接近的值），在 status 回報實際倍率和可用範圍。
// - 解析度：手機不支援要求的解析度時，改用不超過它的最大 16:9。在 status 的 videoSize 回報實際會錄的大小，
//   收到 welcome、config 時馬上回報一次，電腦開始錄影前就能提醒。
// - 人像設定（facePriority、lockExposure）跟著錄影設定一起送。手機在 hello 的 camera 回報做得到哪些，做不到的就略過。
//   完整的參考實作在 tools/fake-phone.ts。
// - 相機調整：features 含 cameraControls，hello.camera 帶 exposureRange（EV）、exposureStep、manualWhiteBalance。
//   收到 cameraControls 後依硬體步進套用曝光補償；手動白平衡使用 R/G_even/G_odd/B 線性增益。
//   status.cameraControls 回報接受的值（自動 WB 時 gains 是實測值），controlsLocked 表示錄影期間鎖定不可改。
//   設定保存在手機；本機 App 的修改也透過 status 同步，重連時電腦不覆蓋手機設定。
// - 拍照：features 含 photo，hello.camera.flash 表示有閃光燈（可以閃手電筒提醒）。收到 photo 後把相機切到拍照模式，
//   從 startAt（電腦時間）開始倒數：螢幕上顯示大大的倒數，flash 為 true 而且有閃光燈時每秒閃一下手電筒，
//   最後一下在拍之前至少 0.8 秒結束，免得影響曝光。startAt + countdownSec 秒拍第一張，之後每 intervalMs 一張，共 count 張
//   （單張時 count 是 1）。單張、連拍都用拍照的畫質（TEMPLATE_STILL_CAPTURE、JPEG 品質 95），不用錄影的設定。
//   照片從相機的標準輸出尺寸裡，取不超過 width × height 的最大 16:9（沒有就取面積最接近的），方向照當下拿的方向；
//   電腦送的上限比手機能拍的都大，所以就是手機能拍的最大 16:9。
//   拍完送 photoDone（taken 是實際拍到的張數，手機跟不上時可能比 count 少），再把每一張用
//   PUT /api/photo-upload/:photoId/:index（index 從 0 開始）傳整張 JPEG，header 帶 X-Device-Token、
//   X-Sha256（整張的 SHA-256，十六進位）、X-Taken-At（實際拍攝時間，換算成電腦時間的毫秒）。
//   回 400 就重傳；回 404 不要再傳，照片留在手機上（可以存到手機的相簿）。已經傳過的再傳一次照樣回成功。
//   錄影中、拍照中收到 photo 回 photoFailed busy。收到 photoCancel：還沒拍第一張就取消，回 photoFailed cancelled；
//   連拍到一半就停下來，照樣送 photoDone（taken 是已經拍到的張數）。
// - 美顏：features 含 beauty 的手機，電腦才會在 photo 裡帶 beauty（BeautyParams）。手機每一張拍好、存檔之前先美顏
//   （照片轉正、磨皮美白，找到臉才瘦臉大眼），存的是美顏後的照片，像素已經轉正、不再靠 EXIF 的方向。
//   某一張美顏失敗就存原圖，photoDone 的 beautyFailed 是失敗的張數。即時畫面和錄影都不美顏。

export type Resolution = '2160p' | '1440p' | '1080p' | '720p';

// 構圖輔助框：只疊在預覽畫面上，錄影照樣是完整的畫面
export type Guide = 'none' | '9:16' | '4:5' | '1:1';

// 手機怎麼拿：直拿錄 9:16、橫拿錄 16:9
export type Orientation = 'portrait' | 'landscape';

export interface RecordingSpec {
  resolution: Resolution;
  fps: number;
  bitrate: number; // bps
  maxDurationSec: number;
  warnBeforeSec: number; // 剩這麼多秒時提醒
  guide: Guide;
  guideLines: boolean; // 預覽上的輔助線：上下各離邊 10% 一條橫線、正中間一條直線。舊版的電腦沒有送，當成關
  // 人像設定，錄影中不能改
  facePriority: boolean; // 對焦、曝光、白平衡以人臉為準
  lockExposure: boolean; // 開始錄影時鎖定曝光和白平衡，到停止前亮度和顏色都不變
}

// 手機的相機做得到哪些人像設定（舊版 App 沒有回報）
export interface CameraCapabilities {
  facePriority: boolean;
  lockExposure: boolean;
  exposureRange?: [number, number]; // EV（曝光補償），不是快門或 ISO
  exposureStep?: number;
  manualWhiteBalance?: boolean;
  flash?: boolean; // 有閃光燈：拍照倒數時可以閃手電筒提醒（舊版 App 沒有回報）
}

export interface CameraControls {
  exposureEv: number;
  whiteBalance: 'auto' | 'manual';
  gains: [number, number, number, number]; // Camera2 的 R、G_even、G_odd、B，1–8
}

// /api/pairing 回傳的配對資訊（模擬手機用）
export interface QrPayload {
  v: 1;
  url: string;
  pair: string;
}

export interface PairRequest {
  pair: string;
  deviceId: string; // 手機自己產生並保存的 UUID
  model: string; // Build.MODEL
}

export interface PairResponse {
  deviceToken: string;
  name: string;
}

export interface DeviceStatus {
  cameraControls?: CameraControls; // 手機實際接受的設定；自動白平衡時 gains 是目前量測值
  cameraControlsError?: 'locked' | 'notReady' | 'applyFailed' | null;
  controlsLocked?: boolean; // 錄影鎖定時不能調整
  battery?: number; // 0–100
  charging?: boolean;
  temperatureC?: number;
  freeBytes?: number;
  cameraReady?: boolean;
  recordingFileId?: string | null;
  audioSource?: AudioSource; // 目前用哪支麥克風收音，控制台用自己的語言顯示
  audioName?: string; // 外接麥克風的產品名稱，例如 DJI Mic
  audioInput?: string; // 舊版 App 送的說明文字，例如「外接 USB（DJI Mic）」；有 audioSource 時不用
  zoom?: number; // 目前的變焦倍率
  zoomRange?: [number, number]; // 這支手機能用的變焦範圍，例如 [0.5, 10]
  orientation?: Orientation; // 錄影中是開始時鎖住的方向
  thermal?: number; // 發熱等級：0 正常、1 微溫、2 中等、3 嚴重、4 危急、5 緊急、6 即將關機
  videoSize?: [number, number]; // 照電腦現在的錄影設定，實際會錄的寬高（直拿時也是橫的寬高）
}

export type StopReason = 'user' | 'maxDuration' | 'storageFull' | 'fileSizeLimit' | 'error';

// 收音來源：手機內建、USB、耳機孔、其他
export type AudioSource = 'builtin' | 'usb' | 'wired' | 'other';

// 手機回報失敗的代碼（控制台用自己的語言顯示），detail 是系統給的技術訊息：
// busy 已經在錄影、cameraNotReady 相機還沒準備好、unsupportedResolution 不支援這個解析度、startFailed 開始錄影失敗、
// cancelled 還沒開始就取消、notFinalized 錄影沒有正常結束、appClosed 錄影中 App 被關閉、recorderError 錄影中發生錯誤
export type FailureCode =
  | 'busy'
  | 'cameraNotReady'
  | 'unsupportedResolution'
  | 'startFailed'
  | 'cancelled'
  | 'notFinalized'
  | 'appClosed'
  | 'recorderError';

// 拍照：single 單張、burst 連拍
export type PhotoMode = 'single' | 'burst';

// 拍照美顏（GPUPixel 的參數）：磨皮 smoothing、美白 whiteness 是 0–1；瘦臉 thinFace、大眼 bigEye 是臉型變形的幅度，0 是不變
export interface BeautyParams {
  smoothing: number;
  whiteness: number;
  thinFace: number;
  bigEye: number;
}

// 手機回報拍照失敗的代碼：busy 正在錄影或拍照、cameraNotReady 相機還沒準備好、captureFailed 拍照失敗（detail 是系統的訊息）、
// cancelled 還沒拍第一張就取消、storageFull 手機空間不夠
export type PhotoFailureCode = 'busy' | 'cameraNotReady' | 'captureFailed' | 'cancelled' | 'storageFull';

// 手機 → 電腦
export type DeviceMessage =
  // features：'preview'、'zoom'、'audio'、'cameraControls'、'photo'、'beauty'；lang 是手機的語言（例如 zh-TW、en），電腦送給這支手機的訊息會用這個語言
  | { type: 'hello'; model: string; appVersion: string; features?: string[]; camera?: CameraCapabilities; lang?: string }
  | { type: 'sync'; t0: number }
  | ({ type: 'status' } & DeviceStatus)
  // startedAt 要換算成電腦時間；width、height 是實際錄的解析度（手機不支援要求的解析度時會降級），
  // 直拿時也是橫的寬高，影片檔裡另外記著播放時要轉 90°；audioChannels 是錄到的聲道數（外接麥克風支援時錄雙聲道）
  | {
      type: 'recordingStarted';
      fileId: string;
      startedAt: number;
      width?: number;
      height?: number;
      orientation?: Orientation;
      audioChannels?: number;
    }
  | { type: 'audio'; level: number } // dBFS，-90（沒有聲音）到 0（最大）
  | { type: 'recordingStopped'; fileId: string; reason: StopReason; durationMs: number; size: number }
  // error 是給舊版電腦端看的說明文字；新版看 code 和 detail
  | { type: 'recordingFailed'; fileId: string; error: string; code?: FailureCode; detail?: string }
  // 拍完了：taken 是實際拍到幾張；width、height 是照片的寬高（直拿時是直的寬高）；beautyFailed 是美顏失敗、存原圖的張數
  | { type: 'photoDone'; photoId: string; taken: number; width?: number; height?: number; orientation?: Orientation; beautyFailed?: number }
  | { type: 'photoFailed'; photoId: string; code: PhotoFailureCode; detail?: string };

// 電腦 → 手機
export type ServerMessage =
  | { type: 'welcome'; name: string; serverTime: number; spec: RecordingSpec; zoom: number }
  | ({ type: 'config' } & RecordingSpec) // 電腦改了錄影設定，手機可以先把相機準備好
  | { type: 'sync'; t0: number; t1: number }
  | ({ type: 'start'; fileId: string; takeId: string; fileName: string; startAt: number } & RecordingSpec)
  | { type: 'stop'; fileId: string }
  | { type: 'rename'; name: string }
  | { type: 'zoom'; ratio: number }
  | ({ type: 'cameraControls' } & CameraControls)
  | { type: 'preview'; on: boolean } // 電腦上有人在看這支手機的即時畫面時才開
  // 拍照：startAt 開始倒數，倒數 countdownSec 秒拍第一張，之後每 intervalMs 一張，共 count 張；fileName 是電腦上的檔名或資料夾名稱
  | {
      type: 'photo';
      photoId: string;
      groupId: string;
      mode: PhotoMode;
      fileName: string;
      startAt: number;
      countdownSec: number;
      count: number;
      intervalMs: number;
      flash: boolean;
      width: number;
      height: number;
      beauty?: BeautyParams; // 有開美顏、手機也支援時才有
    }
  | { type: 'photoCancel'; photoId: string }
  | { type: 'error'; code: 'unpaired'; message: string };

export const CHUNK_SIZE = 16 * 1024 * 1024;

export interface FinishRequest {
  size: number;
  durationMs: number;
}

export interface VerifyRequest {
  chunkSize: number;
  hashes: string[]; // 每段 SHA-256 的 hex
}

export type VerifyResponse = { ok: true } | { ok: false; resend: number[] };
