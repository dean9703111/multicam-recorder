package dev.multicam.recorder

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureFailure
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.hardware.camera2.params.RggbChannelVector
import android.hardware.camera2.params.ColorSpaceTransform
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.ImageReader
import android.media.MediaCodec
import android.media.MediaRecorder
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.StatFs
import android.os.SystemClock
import android.util.Range
import android.util.Size
import android.view.Surface
import android.view.SurfaceHolder
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executor
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.roundToInt

// 後鏡頭的預覽和錄影（Camera2 + MediaRecorder）。
// 錄影用的 surface 一開始就放進相機的 session，開始錄影只要切換 request，
// 啟動延遲短而且穩定，多台手機比較能同時開始。
// 有外接麥克風時用 MIC 音源並指定那個裝置：Android 對 CAMCORDER 音源會優先選內建麥克風。
//
// 人像設定也都交給手機的相機處理，不經過 App 的影像處理，畫質不變：
// - 臉部優先：場景模式 FACE_PRIORITY，對焦、曝光、白平衡以人臉為準，畫面裡沒有人臉時跟自動一樣。
//   部分手機（例如 Pixel）的場景模式是 session 參數，改了要重建 session。
// - 鎖定曝光、白平衡和對焦：開始錄影的那一刻鎖住，停止後恢復自動。
//
// 拍照時把 session 換成「預覽 + JPEG」，拍完換回錄影用的 session，平常的錄影完全不受影響（見下面「拍照」）。
//
// 對外的方法都可以從主執行緒呼叫，實際工作在 camera 執行緒做，結果回到主執行緒。
class CameraRecorder(private val context: Context, private val listener: Listener) {
    interface Listener {
        fun onControlsError(message: String)
        fun onControlsChanged(controls: CameraControls)
        fun onReadyChanged(ready: Boolean)
        fun onMaxDurationReached()
        fun onMaxFileSizeReached() // 手機空間快滿了，或碰到這支手機單一影片的大小上限（不少手機是 4 GB）
        fun onCameraError(message: String)
        fun onRecordingMic(mic: AudioDeviceInfo)
        fun onAudioLevel(db: Double) // 錄影中每秒 4 次，這段時間最大的音量（dBFS）
    }

    class Spec(val size: Size, val fps: Int, val bitrate: Int, val maxDurationSec: Int, val lockExposure: Boolean)

    class Started(val wallClockMs: Long, val mic: AudioDeviceInfo?, val channels: Int)

    // 開始錄影失敗：code 照 server/protocol.ts 的 FailureCode，電腦會用自己的語言顯示
    class StartFailure(val code: String, message: String) : Exception(message)

    // 一次拍照（單張或連拍）。時間都是 SystemClock.uptimeMillis。
    // size：照片不超過的大小（橫的寬高）；orientation：照片要轉幾度（JPEG_ORIENTATION）；fileFor：第幾張存到哪個檔案；
    // processor：存檔之前的處理（美顏），沒有就照相機給的存
    class PhotoSpec(
        val size: Size,
        val count: Int,
        val startUptimeMs: Long, // 開始倒數
        val firstUptimeMs: Long, // 拍第一張
        val intervalMs: Long,
        val flash: Boolean, // 倒數時閃手電筒提醒
        val orientation: Int,
        val fileFor: (Int) -> File,
        val processor: PhotoProcessor? = null,
    )

    // 照片存檔之前的處理（例如美顏），都在寫照片的執行緒呼叫，一次一張，不會卡住相機。
    // prepare 在開始拍照時先跑（倒數和切換相機的時間裡做完，第一張才不會多等）；
    // process 回傳處理好的 JPEG，失敗回傳 null，這一張就存相機給的原圖
    interface PhotoProcessor {
        fun prepare()
        fun process(jpeg: ByteArray): ByteArray?
    }

    // 都在主執行緒回報。每存好一張就 onShot；最後一定是 onDone 或 onFailed 其中一個。
    // onDone 的 size 是轉正後的寬高；stoppedBy 是提早停下來的原因（例如 storageFull），照常拍完是 null；
    // processFailed 是處理（美顏）失敗、存了原圖的張數。onFailed 的 code 照 server/protocol.ts 的 PhotoFailureCode
    interface PhotoListener {
        fun onShot(index: Int, file: File, takenAtMs: Long)
        fun onDone(taken: Int, size: Size, stoppedBy: String?, processFailed: Int)
        fun onFailed(code: String, detail: String?)
    }

    private class PhotoRun(val spec: PhotoSpec, val listener: PhotoListener, val reader: ImageReader, val size: Size) {
        var session: CameraCaptureSession? = null // 拍照用的 session 建好了
        var next = 0 // 下一張是第幾張（包含跟不上而跳過的）
        var inFlight = 0 // 已經送出、還沒拿到照片的
        var received = 0 // 拿到幾張，也是下一張照片的編號
        var saved = 0 // 存好幾張；寫入失敗就停，存好的一定是 0 到 saved - 1
        var processFailed = 0 // 存好的照片裡，處理（美顏）失敗、存了原圖的張數
        var writing = 0
        @Volatile var writeFailed = false
        var stopped = false // 取消了，或空間不夠：不再拍下一張
        var failCode: String? = null
        var failDetail: String? = null
        var finished = false
        var lagMs = 0L // 從送出到開始曝光大約多久，拍的時候提早這麼多送出
        val lags = ArrayList<Long>()
        val startedAt = HashMap<Long, Long>() // 感光元件的時間 → 手機時間
    }

    private val thread = HandlerThread("camera").apply { start() }
    private val handler = Handler(thread.looper)
    private val executor = Executor { handler.post(it) }
    private val main = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(CameraManager::class.java)
    private val audio = context.getSystemService(AudioManager::class.java)

    private val cameraId = manager.cameraIdList.first {
        manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
    }
    private val characteristics = manager.getCameraCharacteristics(cameraId)
    private val sensorOrientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
    private val streamMap = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)!!
    private val continuousAf = characteristics.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
        ?.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO) == true
    private val fpsRanges = characteristics.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES).orEmpty()

    // 變焦範圍。多鏡頭的手機小於 1 會切到超廣角、放大到一定倍數會切到望遠，由系統自己換鏡頭。
    val zoomRange: Range<Float> = characteristics.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE) ?: Range(1f, 1f)

    @Volatile
    var zoom = 1f
        private set

    private val exposureIndices = characteristics.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE) ?: Range(0, 0)
    val exposureStep = characteristics.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP)?.toDouble()?.takeIf { it > 0 } ?: 1.0
    val exposureMin get() = exposureIndices.lower * exposureStep
    val exposureMax get() = exposureIndices.upper * exposureStep
    val manualWhiteBalanceSupported = characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)
        ?.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_POST_PROCESSING) == true &&
        characteristics.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES)?.contains(CaptureRequest.CONTROL_AWB_MODE_OFF) == true

    @Volatile var controls = CameraControls()
        private set
    @Volatile var controlsLocked = false
        private set
    @Volatile var controlsError: String? = null
        private set
    private val controlPrefs = context.getSharedPreferences("recorder", Context.MODE_PRIVATE)
    private var autoTransform: ColorSpaceTransform? = runCatching {
        controlPrefs.getString("cameraColorTransform", null)?.let { value ->
            val a = JSONArray(value)
            require(a.length() == 18)
            ColorSpaceTransform(IntArray(18) { a.getInt(it) })
        }
    }.getOrNull()
    private val captureResults = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(s: CameraCaptureSession, request: CaptureRequest, result: TotalCaptureResult) {
            if (s !== session || controls.whiteBalance != "auto" || request.get(CaptureRequest.CONTROL_AWB_MODE) == CaptureRequest.CONTROL_AWB_MODE_OFF) return
            result.get(CaptureResult.COLOR_CORRECTION_TRANSFORM)?.let { autoTransform = it }
            result.get(CaptureResult.COLOR_CORRECTION_GAINS)?.let {
                val values = listOf(it.red, it.greenEven, it.greenOdd, it.blue)
                if (values.all { g -> g.isFinite() && g in 1f..8f }) controls = controls.copy(gains = values)
            }
        }
    }

    fun setControls(value: CameraControls) = handler.post {
        if (controlsLocked) {
            controlsError = "locked"
            main.post { listener.onControlsError(context.getString(R.string.controls_locked)) }
            return@post
        }
        if (value.whiteBalance == "manual" && manualWhiteBalanceSupported && autoTransform == null) {
            controlsError = "notReady"
            main.post { listener.onControlsError(context.getString(R.string.controls_wb_wait)) }
            return@post
        }
        val previous = controls
        val index = (value.exposureEv / exposureStep).roundToInt().coerceIn(exposureIndices.lower, exposureIndices.upper)
        controls = value.copy(exposureEv = index * exposureStep,
            whiteBalance = if (manualWhiteBalanceSupported) value.whiteBalance else "auto")
        try {
            session?.setRepeatingRequest(request(record = recorder != null), captureResults, handler)
            if (controls.whiteBalance == "manual") autoTransform?.let { matrix ->
                val values = (0..8).flatMap { i -> matrix.getElement(i % 3, i / 3).let { listOf(it.numerator, it.denominator) } }
                controlPrefs.edit().putString("cameraColorTransform", JSONArray(values).toString()).apply()
            }
            controlsError = null
            val accepted = controls
            main.post { listener.onControlsChanged(accepted) }
        } catch (e: Exception) {
            controls = previous
            controlsError = "applyFailed"
            runCatching { session?.setRepeatingRequest(request(record = recorder != null), captureResults, handler) }
            main.post { listener.onControlsError(context.getString(R.string.controls_failed, e.message ?: "")) }
        }
    }

    // 預覽用不超過 1080p 的 16:9
    val previewSize: Size = streamMap.getOutputSizes(SurfaceHolder::class.java)
        .filter { it.width * 9 == it.height * 16 && it.width <= 1920 }
        .maxByOrNull { it.width } ?: Size(1280, 720)

    // 手機在自然方向（一般手機是直拿）時，預覽畫面的寬高。感光元件大多轉 90° 裝，寬高要對調。
    val naturalPreviewSize: Size =
        if (sensorOrientation % 180 == 90) Size(previewSize.height, previewSize.width) else previewSize

    // 做得到哪些人像設定，連上電腦時回報
    val facePrioritySupported = characteristics.get(CameraCharacteristics.CONTROL_AVAILABLE_SCENE_MODES)
        ?.contains(CameraCharacteristics.CONTROL_SCENE_MODE_FACE_PRIORITY) == true
    val lockSupported = characteristics.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE) == true &&
        characteristics.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE) == true

    // 有閃光燈：拍照倒數時可以閃手電筒提醒
    val flashAvailable = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true

    // 照片的時間戳記和 SystemClock.elapsedRealtimeNanos 同一個基準，可以換算成實際拍到的時間；不是的話用收到通知的時間
    private val realtimeTimestamps = characteristics.get(CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE) ==
        CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE_REALTIME

    // 以下只在 camera 執行緒存取
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var previewSurface: Surface? = null
    private var recorderSurface: Surface? = null
    private var sessionSize: Size? = null // recorderSurface 是用這個大小配置的
    private var wantedSize: Size? = null
    private var sessionFacePriority = false // 現在的 session 有沒有開臉部優先
    private var wantedFacePriority = false
    private var lockExposure = false // 這次錄影要不要鎖定曝光和白平衡，開始錄影時才用到
    private var sessionGeneration = 0 // 每建一次 session 加一，只理會最新那個 session 的回報
    private var fps = 30
    private var prepared: MediaRecorder? = null // 準備好了，等開始時間到
    private var preparedChannels = 1
    private var recorder: MediaRecorder? = null // 錄影中
    private var focusLocked = false // 這次錄影有沒有鎖住對焦，停止時要解開
    private var pendingStart: (() -> Unit)? = null // 等 session 重建好才開始
    private var ready = false
    private val startToken = Any()
    private var photo: PhotoRun? = null // 拍照中
    private var torch = false // 拍照倒數時的手電筒
    private val photoToken = Any()

    // 照片寫進檔案在自己的執行緒做，連拍時才不會卡住相機
    private val writerThread = HandlerThread("photo-writer").apply { start() }
    private val writer = Handler(writerThread.looper)

    // 錄影中的音量：MediaRecorder 回報上次問到現在最大的振幅（0–32767），換成 dBFS
    private val levelPoll = object : Runnable {
        override fun run() {
            val r = recorder ?: return
            val amplitude = runCatching { r.maxAmplitude }.getOrDefault(0)
            val db = if (amplitude <= 0) -90.0 else (20 * log10(amplitude / 32767.0)).coerceAtLeast(-90.0)
            main.post { listener.onAudioLevel(db) }
            handler.postDelayed(this, 250)
        }
    }

    // 要求的解析度不支援時，改用不超過它的最大 16:9
    fun videoSize(width: Int, height: Int): Size {
        val sizes = streamMap.getOutputSizes(MediaRecorder::class.java)
        return sizes.firstOrNull { it.width == width && it.height == height }
            ?: sizes.filter { it.width * 9 == it.height * 16 && it.width <= width }.maxByOrNull { it.width }
            ?: sizes.maxBy { it.width.toLong() * it.height }
    }

    fun orientationHint(displayRotationDegrees: Int) = (sensorOrientation - displayRotationDegrees + 360) % 360

    fun externalMic(): AudioDeviceInfo? =
        audio.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type in EXTERNAL_MIC_TYPES }

    // App 上顯示的收音來源（跟著手機的語言）
    fun describe(mic: AudioDeviceInfo?): String = when (audioSource(mic)) {
        "builtin" -> context.getString(R.string.mic_builtin)
        "usb" -> context.getString(R.string.mic_usb, mic!!.productName)
        "wired" -> context.getString(R.string.mic_wired, mic!!.productName)
        "other" -> context.getString(R.string.mic_other, mic!!.productName)
        else -> context.getString(R.string.mic_unknown)
    }

    // 回報給電腦的收音來源（protocol.ts 的 AudioSource），電腦用自己的語言顯示
    fun audioSource(mic: AudioDeviceInfo?): String? = when (mic?.type) {
        null -> null
        AudioDeviceInfo.TYPE_BUILTIN_MIC -> "builtin"
        AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET -> "usb"
        AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired"
        else -> "other"
    }

    fun open(surface: Surface, size: Size) = handler.post {
        previewSurface = surface
        wantedSize = size
        if (device == null) openDevice() else createSession()
    }

    // 打不開時（例如 App 在螢幕關著時啟動，系統把它當成在背景、不給開相機）過一下再試，預覽還在才試
    @SuppressLint("MissingPermission") // MainActivity 確認過權限才會呼叫 open
    private fun openDevice() {
        handler.removeCallbacks(retryOpen)
        try {
            manager.openCamera(cameraId, executor, deviceCallback)
        } catch (e: Exception) {
            handler.postDelayed(retryOpen, 2000)
        }
    }

    private val retryOpen = Runnable { if (device == null && previewSurface != null) openDevice() }

    // 電腦改了解析度或臉部優先：沒在錄影就先把 session 準備好，開始時才不用等
    fun configure(size: Size, facePriority: Boolean) = handler.post {
        wantedSize = size
        wantedFacePriority = facePriority
        if ((sessionSize != size || sessionFacePriority != facePriority) && recorder == null && prepared == null && photo == null) createSession()
    }

    // 在 atUptimeMs（SystemClock.uptimeMillis）開始錄影
    fun start(file: File, spec: Spec, facePriority: Boolean, orientationHint: Int, atUptimeMs: Long, done: (Result<Started>) -> Unit) = handler.post {
        if (recorder != null || prepared != null || pendingStart != null || photo != null) {
            main.post { done(Result.failure(StartFailure("busy", "already recording or taking photos"))) }
            return@post
        }
        val prepare: () -> Unit = {
            try {
                // 相機太久沒準備好就放棄，免得很晚才突然開始錄
                if (SystemClock.uptimeMillis() - atUptimeMs >= 5000) throw StartFailure("cameraNotReady", "camera took too long to get ready")
                val (r, channels) = buildRecorder(file, spec, orientationHint)
                prepared = r
                preparedChannels = channels
                handler.postAtTime({ begin(r, done) }, startToken, atUptimeMs) // 時間已過就馬上開始
            } catch (e: Exception) {
                prepared?.release()
                prepared = null
                main.post { done(Result.failure(e)) }
            }
        }
        fps = spec.fps
        lockExposure = spec.lockExposure
        wantedFacePriority = facePriority
        if (session != null && sessionSize == spec.size && sessionFacePriority == facePriority) {
            prepare()
        } else {
            pendingStart = prepare
            wantedSize = spec.size
            if (sessionSize != spec.size || sessionFacePriority != facePriority) createSession()
        }
    }

    // 預覽和錄影一起套用，錄影中也可以調。倍率馬上更新，相機執行緒再把它套到 request 上。
    fun setZoom(ratio: Float) {
        zoom = ratio.coerceIn(zoomRange.lower, zoomRange.upper)
        handler.post {
            if (session != null) runCatching { session?.setRepeatingRequest(request(record = recorder != null), captureResults, handler) }
        }
    }

    // 還沒到開始時間就收到停止
    fun cancelPending() = handler.post {
        handler.removeCallbacksAndMessages(startToken)
        pendingStart = null
        prepared?.release()
        prepared = null
    }

    fun stop(done: (Result<Unit>) -> Unit) = handler.post {
        val r = recorder
        if (r == null) {
            main.post { done(Result.failure(IllegalStateException("not recording"))) }
            return@post
        }
        recorder = null
        controlsLocked = false
        handler.removeCallbacks(levelPoll)
        val result = runCatching { r.stop() } // 錄太短（沒有任何畫面）時會失敗
        r.release()
        if (focusLocked) {
            focusLocked = false
            runCatching { session?.capture(request(record = false, afTrigger = CaptureRequest.CONTROL_AF_TRIGGER_CANCEL), null, handler) }
        }
        runCatching { session?.setRepeatingRequest(request(record = false), captureResults, handler) }
        if (wantedSize != sessionSize || wantedFacePriority != sessionFacePriority) createSession()
        main.post { done(result) }
    }

    fun close() = handler.post { closeCamera() }

    fun release() = handler.post {
        closeCamera()
        recorderSurface?.release()
        recorderSurface = null
        sessionSize = null
        thread.quitSafely()
        writerThread.quitSafely()
    }

    private fun closeCamera() {
        // 拍照到一半 App 切到背景：拍到的照樣交出去，沒拍到就回報失敗
        photo?.let { finishPhoto(it, "captureFailed", "camera closed", restore = false) }
        handler.removeCallbacksAndMessages(startToken)
        handler.removeCallbacks(retryOpen)
        handler.removeCallbacks(levelPoll)
        focusLocked = false
        pendingStart = null
        prepared?.release()
        prepared = null
        recorder?.let {
            runCatching { it.stop() }
            it.release()
        }
        recorder = null
        controlsLocked = false
        session?.close()
        session = null
        device?.close()
        device = null
        previewSurface = null
        setReady(false)
    }

    private val deviceCallback = object : CameraDevice.StateCallback() {
        override fun onOpened(camera: CameraDevice) {
            device = camera
            createSession()
        }

        override fun onDisconnected(camera: CameraDevice) = lost(camera, context.getString(R.string.camera_lost))

        override fun onError(camera: CameraDevice, error: Int) = lost(camera, context.getString(R.string.camera_error, error.toString()))
    }

    private fun lost(camera: CameraDevice, message: String) {
        camera.close()
        if (device !== camera) return
        device = null
        session = null
        setReady(false)
        photo?.let { finishPhoto(it, "captureFailed", message, restore = false) }
        main.post { listener.onCameraError(message) }
    }

    private fun createSession() {
        val camera = device ?: return
        val preview = previewSurface ?: return
        val size = wantedSize ?: return
        session?.close()
        session = null
        setReady(false)
        if (recorderSurface == null || sessionSize != size) {
            recorderSurface?.release()
            recorderSurface = persistentSurface(size)
            sessionSize = size
        }
        sessionFacePriority = wantedFacePriority
        val generation = ++sessionGeneration
        val outputs = listOf(OutputConfiguration(preview), OutputConfiguration(recorderSurface!!))
        val callback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(s: CameraCaptureSession) {
                // 相機換了，或已經建了新的 session（系統會關掉舊的，但舊的這個回報還是會晚到）
                if (device !== camera || generation != sessionGeneration) {
                    s.close()
                    return
                }
                session = s
                try {
                    s.setRepeatingRequest(request(record = false), captureResults, handler)
                } catch (e: Exception) {
                    return // 相機剛好斷線或出錯，deviceCallback 會處理
                }
                setReady(true)
                pendingStart?.let {
                    pendingStart = null
                    it()
                }
            }

            override fun onConfigureFailed(s: CameraCaptureSession) {
                if (device !== camera || generation != sessionGeneration) return
                setReady(false)
                main.post { listener.onCameraError(context.getString(R.string.camera_unsupported_config, "${size.width}×${size.height}")) }
            }
        }
        val config = SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outputs, executor, callback)
        // 場景模式在部分手機（例如 Pixel）是 session 參數，建 session 時先帶上，第一個 request 才不用重新設定相機
        config.sessionParameters = request(record = false)
        try {
            camera.createCaptureSession(config)
        } catch (e: Exception) {
            // 相機剛好斷線或出錯，deviceCallback 會處理
        }
    }

    // afTrigger：只用在單次的 capture。START 把連續對焦鎖在目前的焦點，CANCEL 解開
    private fun request(record: Boolean, afTrigger: Int? = null): CaptureRequest {
        val builder = device!!.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
        builder.addTarget(previewSurface!!)
        if (record) builder.addTarget(recorderSurface!!)
        applyControls(builder)
        if (afTrigger != null) builder.set(CaptureRequest.CONTROL_AF_TRIGGER, afTrigger)
        // 開始錄影的那一刻鎖住，停止後的預覽恢復自動
        if (record && lockExposure && lockSupported) {
            builder.set(CaptureRequest.CONTROL_AE_LOCK, true)
            if (controls.whiteBalance == "auto") builder.set(CaptureRequest.CONTROL_AWB_LOCK, true)
        }
        // 拍照倒數時閃手電筒（只有拍照的 session 會打開）
        if (torch && flashAvailable) builder.set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
        return builder.build()
    }

    // 預覽、錄影、拍照共用的相機設定：幀率、變焦、對焦、臉部優先、曝光補償、白平衡
    private fun applyControls(builder: CaptureRequest.Builder) {
        builder.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, fpsRange(fps))
        builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoom)
        if (continuousAf) builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
        builder.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
        if (sessionFacePriority && facePrioritySupported && controls.whiteBalance == "auto" && controls.exposureEv == 0.0) {
            builder.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_USE_SCENE_MODE)
            builder.set(CaptureRequest.CONTROL_SCENE_MODE, CaptureRequest.CONTROL_SCENE_MODE_FACE_PRIORITY)
        }
        builder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
        builder.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, (controls.exposureEv / exposureStep).roundToInt())
        if (controls.whiteBalance == "manual" && manualWhiteBalanceSupported) {
            builder.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_OFF)
            builder.set(CaptureRequest.COLOR_CORRECTION_MODE, CaptureRequest.COLOR_CORRECTION_MODE_TRANSFORM_MATRIX)
            val g = controls.gains
            builder.set(CaptureRequest.COLOR_CORRECTION_GAINS, RggbChannelVector(g[0], g[1], g[2], g[3]))
            builder.set(CaptureRequest.COLOR_CORRECTION_TRANSFORM, autoTransform ?: ColorSpaceTransform(intArrayOf(
                1, 1, 0, 1, 0, 1, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1, 1, 1)))
        } else builder.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_AUTO)
    }

    // 固定幀率最好；沒有的話選上限相同、下限最高的範圍
    private fun fpsRange(fps: Int): Range<Int> =
        fpsRanges.firstOrNull { it.lower == fps && it.upper == fps }
            ?: fpsRanges.filter { it.upper == fps }.maxByOrNull { it.lower }
            ?: Range(fps, fps)

    private fun persistentSurface(size: Size): Surface {
        val surface = MediaCodec.createPersistentInputSurface()
        // 先用同樣的影像設定 prepare 一次再釋放，surface 才會配置好對應大小的緩衝區，能放進相機的 session
        val warmup = File(context.cacheDir, "warmup.mp4")
        MediaRecorder(context).apply {
            setVideoSource(MediaRecorder.VideoSource.SURFACE)
            setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            setOutputFile(warmup)
            setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            setVideoSize(size.width, size.height)
            setVideoFrameRate(30)
            setVideoEncodingBitRate(10_000_000)
            setInputSurface(surface)
            prepare()
            release()
        }
        warmup.delete()
        return surface
    }

    // 外接麥克風支援雙聲道（例如雙發射器的無線麥克風）就錄雙聲道，兩個人的聲音剪輯時可以分開調；準備失敗就退回單聲道
    private fun buildRecorder(file: File, spec: Spec, orientationHint: Int): Pair<MediaRecorder, Int> {
        val mic = externalMic()
        val stereo = mic != null && (mic.channelCounts.isEmpty() || mic.channelCounts.contains(2))
        if (stereo) runCatching { return newRecorder(file, spec, orientationHint, mic, 2) to 2 }
        return newRecorder(file, spec, orientationHint, mic, 1) to 1
    }

    private fun newRecorder(file: File, spec: Spec, orientationHint: Int, mic: AudioDeviceInfo?, channels: Int): MediaRecorder {
        // 手機空間快滿時提早正常收尾，不要寫到滿：寫不下的 MP4 收不了尾，整支都會壞掉
        val free = runCatching { StatFs(file.parent).availableBytes }.getOrDefault(Long.MAX_VALUE)
        val r = MediaRecorder(context)
        try {
            r.apply {
                setAudioSource(if (mic != null) MediaRecorder.AudioSource.MIC else MediaRecorder.AudioSource.CAMCORDER)
                setVideoSource(MediaRecorder.VideoSource.SURFACE)
                setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                setOutputFile(file)
                setVideoEncoder(MediaRecorder.VideoEncoder.H264)
                setVideoSize(spec.size.width, spec.size.height)
                setVideoFrameRate(spec.fps)
                setVideoEncodingBitRate(spec.bitrate)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioSamplingRate(48_000)
                setAudioEncodingBitRate(if (channels == 2) 256_000 else 192_000)
                setAudioChannels(channels)
                setOrientationHint(orientationHint)
                setMaxDuration(spec.maxDurationSec * 1000)
                setMaxFileSize((free - FREE_SPACE_MARGIN).coerceAtLeast(MIN_FILE_SIZE))
                setInputSurface(recorderSurface!!)
                if (mic != null) setPreferredDevice(mic)
                setOnInfoListener { _, what, _ ->
                    when (what) {
                        MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED -> main.post { listener.onMaxDurationReached() }
                        MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED -> main.post { listener.onMaxFileSizeReached() }
                    }
                }
                setOnErrorListener { _, what, extra -> main.post { listener.onCameraError(context.getString(R.string.recorder_error, "$what/$extra")) } }
                prepare()
            }
        } catch (e: Exception) {
            r.release()
            throw e
        }
        return r
    }

    private fun begin(r: MediaRecorder, done: (Result<Started>) -> Unit) {
        try {
            val s = session ?: throw StartFailure("cameraNotReady", "camera not ready")
            s.setRepeatingRequest(request(record = true), captureResults, handler)
            r.start()
            recorder = r
            controlsLocked = lockExposure
            prepared = null
            // 鎖定時連對焦一起鎖：訪談的人不會動，對焦就不會因為手勢或轉頭而忽遠忽近
            if (lockExposure && continuousAf) {
                focusLocked = runCatching { s.capture(request(record = true, afTrigger = CaptureRequest.CONTROL_AF_TRIGGER_START), null, handler) }.isSuccess
            }
            val started = Started(System.currentTimeMillis(), r.routedDevice, preparedChannels)
            main.post { done(Result.success(started)) }
            // 實際用哪支麥克風，開始後才確定；錄影中換了（例如外接麥克風鬆脫，改用內建的）也馬上回報
            handler.postDelayed({ recorder?.routedDevice?.let { mic -> main.post { listener.onRecordingMic(mic) } } }, 1000)
            r.addOnRoutingChangedListener({ router -> router.routedDevice?.let { mic -> main.post { listener.onRecordingMic(mic) } } }, handler)
            handler.postDelayed(levelPoll, 250)
        } catch (e: Exception) {
            prepared = null
            r.release()
            runCatching { session?.setRepeatingRequest(request(record = false), captureResults, handler) }
            main.post { done(Result.failure(e)) }
        }
    }

    // ---------- 拍照 ----------
    //
    // 收到拍照時把 session 換成「預覽 + JPEG」（每支手機都保證支援的組合），拍完換回錄影用的 session。
    // 倒數時每秒閃一下手電筒，最後一下在拍之前至少 0.8 秒結束，免得影響曝光。
    // 各台手機要同時拍：先用幾個只到預覽的 capture 量出這支手機從送出到開始曝光要多久，拍的時候提早這麼多送出；
    // 實際拍到的時間用感光元件的時間戳記換算，回報給電腦。連拍時前面的還沒拍好就跳過這一張（手機跟不上這個速度），
    // 所以張數可能比要求的少；存好的照片一定從 0 連續編號。

    // 不超過 max 的最大 16:9；沒有的話取面積最接近的。只從標準輸出尺寸裡挑（「預覽＋最大 JPEG」每支手機都保證支援）。
    // 差 1% 以內也算 16:9：很多手機最大的 16:9 照片不是剛好的比例（例如 4080×2296），只收剛好的會退回 3840×2160
    fun photoSize(max: Size): Size {
        val sizes = streamMap.getOutputSizes(ImageFormat.JPEG)
        return sizes.filter { abs(it.width * 9.0 / (it.height * 16) - 1) < 0.01 && it.width <= max.width && it.height <= max.height }.maxByOrNull { it.width }
            ?: sizes.minBy { abs(it.width.toLong() * it.height - max.width.toLong() * max.height) }
    }

    fun takePhotos(spec: PhotoSpec, listener: PhotoListener) = handler.post {
        if (recorder != null || prepared != null || pendingStart != null || photo != null) {
            main.post { listener.onFailed("busy", null) }
            return@post
        }
        if (device == null || previewSurface == null || session == null) {
            main.post { listener.onFailed("cameraNotReady", null) }
            return@post
        }
        val size = photoSize(spec.size)
        val reader = try {
            ImageReader.newInstance(size.width, size.height, ImageFormat.JPEG, if (spec.count > 1) MAX_IN_FLIGHT + 2 else 2)
        } catch (e: Exception) {
            main.post { listener.onFailed("captureFailed", e.message) }
            return@post
        }
        val run = PhotoRun(spec, listener, reader, size)
        photo = run
        spec.processor?.let { p -> writer.post { runCatching { p.prepare() } } }
        reader.setOnImageAvailableListener({ onImage(run, it) }, handler)
        createPhotoSession(run)
        // 保險：相機一直沒有回應（例如 session 建不起來也沒通知）也不要一直卡在拍照中，之後都不能錄影
        val deadline = maxOf(spec.firstUptimeMs, SystemClock.uptimeMillis()) + spec.count * spec.intervalMs + 15_000
        handler.postAtTime({ photoDeadline(run, savedBefore = -1) }, deadline)
    }

    // 時間到了還沒拍完就放棄。照片都拍了、只是還在存（美顏每張要多花一點時間）而且一直有進展時，再等 10 秒，
    // 免得把存到一半的連拍丟掉；10 秒內一張都沒存好才放棄
    private fun photoDeadline(run: PhotoRun, savedBefore: Int) {
        if (photo !== run || run.finished) return
        val shotsDone = run.stopped || run.next >= run.spec.count
        if (shotsDone && run.writing > 0 && run.saved > savedBefore) {
            val saved = run.saved
            handler.postAtTime({ photoDeadline(run, saved) }, SystemClock.uptimeMillis() + 10_000)
            return
        }
        finishPhoto(run, "captureFailed", "camera didn't respond")
    }

    // 電腦取消：還沒拍的不拍了，已經送出的等它拍完存好
    fun cancelPhoto() = handler.post {
        photo?.let { stopShooting(it, null, null) }
    }

    private fun createPhotoSession(run: PhotoRun) {
        val camera = device ?: return finishPhoto(run, "cameraNotReady", null)
        val preview = previewSurface ?: return finishPhoto(run, "cameraNotReady", null)
        session?.close()
        session = null
        val generation = ++sessionGeneration
        val outputs = listOf(OutputConfiguration(preview), OutputConfiguration(run.reader.surface))
        val callback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(s: CameraCaptureSession) {
                if (device !== camera || generation != sessionGeneration || photo !== run) {
                    s.close()
                    return
                }
                session = s
                run.session = s
                try {
                    s.setRepeatingRequest(request(record = false), captureResults, handler)
                } catch (e: Exception) {
                    return finishPhoto(run, "captureFailed", e.message)
                }
                schedulePhoto(run)
            }

            override fun onConfigureFailed(s: CameraCaptureSession) {
                if (generation != sessionGeneration || photo !== run) return
                finishPhoto(run, "captureFailed", context.getString(R.string.camera_unsupported_config, "${run.size.width}×${run.size.height}"))
            }

            // 拍照的 session 關掉（換回錄影的 session，或相機關掉）之後才釋放照片的緩衝區
            override fun onClosed(s: CameraCaptureSession) {
                runCatching { run.reader.close() }
            }
        }
        val config = SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outputs, executor, callback)
        config.sessionParameters = request(record = false)
        try {
            camera.createCaptureSession(config)
        } catch (e: Exception) {
            finishPhoto(run, "captureFailed", e.message)
        }
    }

    private fun schedulePhoto(run: PhotoRun) {
        val spec = run.spec
        val now = SystemClock.uptimeMillis()
        // 相機太久才準備好就放棄，免得很晚才突然拍
        if (now - spec.firstUptimeMs > 5000) return finishPhoto(run, "cameraNotReady", null)
        if (spec.flash && flashAvailable) {
            var t = spec.startUptimeMs
            while (t + TORCH_PULSE_MS <= spec.firstUptimeMs - TORCH_GUARD_MS) {
                if (t >= now) {
                    handler.postAtTime({ setTorch(run, true) }, photoToken, t)
                    handler.postAtTime({ setTorch(run, false) }, photoToken, t + TORCH_PULSE_MS)
                }
                t += 1000
            }
        }
        if (spec.firstUptimeMs - now > 800) {
            for (i in 0 until 3) handler.postAtTime({ measureLag(run) }, photoToken, now + 100 + i * 150L)
        }
        scheduleShot(run)
    }

    private fun scheduleShot(run: PhotoRun) {
        if (run.stopped) return
        if (run.next >= run.spec.count) {
            // 都送出了：照片都回來、存好就收尾；相機一直沒把照片送回來也不要卡住
            armPhotoTimeout(run)
            return maybeFinishPhoto(run)
        }
        val at = run.spec.firstUptimeMs + run.next * run.spec.intervalMs - run.lagMs
        handler.postAtTime({ shoot(run) }, photoToken, at) // 時間已過就馬上拍
    }

    private fun armPhotoTimeout(run: PhotoRun) {
        handler.postAtTime({
            if (photo === run) {
                run.inFlight = 0
                maybeFinishPhoto(run)
            }
        }, photoToken, SystemClock.uptimeMillis() + 4000)
    }

    private fun shoot(run: PhotoRun) {
        if (photo !== run || run.stopped) return
        val s = session ?: return finishPhoto(run, "cameraNotReady", null)
        run.next++
        if (run.inFlight < MAX_IN_FLIGHT) {
            try {
                s.capture(photoRequest(run), shotCallback(run), handler)
                run.inFlight++
            } catch (e: Exception) {
                return finishPhoto(run, "captureFailed", e.message)
            }
        } // 不然就是前面的還沒拍好：這支手機跟不上這個速度，這一張跳過
        scheduleShot(run)
    }

    // 單張、連拍都用拍照的畫質：TEMPLATE_STILL_CAPTURE 的降噪和銳利化以畫質為主（錄影的設定會把細節抹掉）
    private fun photoRequest(run: PhotoRun): CaptureRequest {
        val builder = device!!.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE)
        builder.addTarget(run.reader.surface)
        applyControls(builder)
        builder.set(CaptureRequest.JPEG_ORIENTATION, run.spec.orientation)
        builder.set(CaptureRequest.JPEG_QUALITY, PHOTO_JPEG_QUALITY.toByte())
        builder.setTag(System.currentTimeMillis()) // 送出的時間，用來量延遲
        return builder.build()
    }

    private fun shotCallback(run: PhotoRun) = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureStarted(s: CameraCaptureSession, request: CaptureRequest, timestamp: Long, frameNumber: Long) {
            val wall = wallTime(timestamp)
            run.startedAt[timestamp] = wall
            (request.tag as? Long)?.let { addLag(run, wall - it) }
        }

        override fun onCaptureFailed(s: CameraCaptureSession, request: CaptureRequest, failure: CaptureFailure) {
            if (failure.wasImageCaptured()) return // 照片還是會送來
            run.inFlight = (run.inFlight - 1).coerceAtLeast(0)
            maybeFinishPhoto(run)
        }
    }

    // 只到預覽的 capture，量從送出到開始曝光要多久
    private fun measureLag(run: PhotoRun) {
        if (photo !== run) return
        val s = session ?: return
        runCatching {
            val builder = device!!.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
            builder.addTarget(previewSurface!!)
            applyControls(builder)
            if (torch && flashAvailable) builder.set(CaptureRequest.FLASH_MODE, CaptureRequest.FLASH_MODE_TORCH)
            builder.setTag(System.currentTimeMillis())
            s.capture(builder.build(), object : CameraCaptureSession.CaptureCallback() {
                override fun onCaptureStarted(s: CameraCaptureSession, request: CaptureRequest, timestamp: Long, frameNumber: Long) {
                    (request.tag as? Long)?.let { addLag(run, wallTime(timestamp) - it) }
                }
            }, handler)
        }
    }

    // 取最近 5 次的中位數，免得偶爾一次特別慢就整個提早太多
    private fun addLag(run: PhotoRun, lag: Long) {
        run.lags.add(lag.coerceIn(0, 500))
        if (run.lags.size > 5) run.lags.removeAt(0)
        run.lagMs = run.lags.sorted()[run.lags.size / 2]
    }

    private fun wallTime(sensorTimestamp: Long): Long =
        if (realtimeTimestamps) System.currentTimeMillis() - (SystemClock.elapsedRealtimeNanos() - sensorTimestamp) / 1_000_000
        else System.currentTimeMillis()

    private fun setTorch(run: PhotoRun, on: Boolean) {
        if (photo !== run) return
        torch = on
        runCatching { session?.setRepeatingRequest(request(record = false), captureResults, handler) }
    }

    private fun onImage(run: PhotoRun, reader: ImageReader) {
        val image = runCatching { reader.acquireNextImage() }.getOrNull() ?: return
        val (bytes, timestamp) = try {
            val buffer = image.planes[0].buffer
            ByteArray(buffer.remaining()).also { buffer.get(it) } to image.timestamp
        } finally {
            image.close()
        }
        if (photo !== run || run.finished) return
        run.inFlight = (run.inFlight - 1).coerceAtLeast(0)
        val takenAt = run.startedAt.remove(timestamp) ?: wallTime(timestamp)
        val index = run.received++
        val file = run.spec.fileFor(index)
        run.writing++
        writer.post {
            // 先處理（美顏），失敗就存原圖；runCatching 連記憶體不夠也接得住
            var data = bytes
            var processFailed = false
            val processor = run.spec.processor
            if (processor != null && !run.writeFailed) {
                val processed = runCatching { processor.process(bytes) }.getOrNull()
                if (processed != null) data = processed else processFailed = true
            }
            // 照順序寫，一張寫不進去後面的都不寫，存好的照片才會連續編號
            val error = if (run.writeFailed) IOException("stopped") else runCatching { writeJpeg(file, data) }.exceptionOrNull()
            if (error != null) run.writeFailed = true
            handler.post {
                run.writing--
                if (error == null && !run.finished) {
                    run.saved++
                    if (processFailed) run.processFailed++
                    main.post { run.listener.onShot(index, file, takenAt) }
                } else {
                    file.delete()
                    if (error != null && !run.stopped) {
                        if (error is StorageFull) stopShooting(run, "storageFull", null) else stopShooting(run, "captureFailed", error.message)
                    }
                }
                maybeFinishPhoto(run)
            }
        }
    }

    private class StorageFull : IOException("storage full")

    private fun writeJpeg(file: File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val free = runCatching { StatFs(file.parent).availableBytes }.getOrDefault(Long.MAX_VALUE)
        if (free < FREE_SPACE_MARGIN + bytes.size) throw StorageFull()
        val part = File(file.path + ".part")
        FileOutputStream(part).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        if (!part.renameTo(file)) throw IOException("can't rename ${part.name}")
    }

    private fun stopShooting(run: PhotoRun, code: String?, detail: String?) {
        if (run.stopped || run.finished) return
        run.stopped = true
        if (code != null) {
            run.failCode = code
            run.failDetail = detail
        }
        handler.removeCallbacksAndMessages(photoToken)
        if (torch) setTorch(run, false)
        armPhotoTimeout(run)
        maybeFinishPhoto(run)
    }

    private fun maybeFinishPhoto(run: PhotoRun) {
        if (photo !== run || run.finished) return
        val allSent = run.stopped || run.next >= run.spec.count
        if (allSent && run.inFlight == 0 && run.writing == 0) finishPhoto(run, run.failCode, run.failDetail)
    }

    // restore：換回錄影用的 session（相機要關掉時不用）
    private fun finishPhoto(run: PhotoRun, code: String?, detail: String?, restore: Boolean = true) {
        if (run.finished) return
        run.finished = true
        handler.removeCallbacksAndMessages(photoToken)
        if (photo === run) photo = null
        torch = false
        if (run.session == null) runCatching { run.reader.close() } // 拍照的 session 沒建成，不會有 onClosed
        val saved = run.saved
        val processFailed = run.processFailed
        val upright = if (run.spec.orientation % 180 == 90) Size(run.size.height, run.size.width) else run.size
        val stopped = run.stopped
        main.post {
            when {
                saved > 0 -> run.listener.onDone(saved, upright, code, processFailed)
                stopped && code == null -> run.listener.onFailed("cancelled", null)
                else -> run.listener.onFailed(code ?: "captureFailed", detail)
            }
        }
        if (restore && device != null && previewSurface != null) createSession()
    }

    private fun setReady(value: Boolean) {
        if (ready == value) return
        ready = value
        main.post { listener.onReadyChanged(value) }
    }

    companion object {
        private val EXTERNAL_MIC_TYPES = setOf(
            AudioDeviceInfo.TYPE_USB_DEVICE,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
        )
        const val FREE_SPACE_MARGIN = 300L * 1000 * 1000 // 手機至少留這麼多空間給系統和其他 App
        private const val MIN_FILE_SIZE = 10L * 1000 * 1000
        private const val MAX_IN_FLIGHT = 3 // 連拍時最多同時幾張還沒拍好，再多就跳過
        const val PHOTO_JPEG_QUALITY = 95 // 照片的 JPEG 品質（美顏後重新壓縮也用這個）
        private const val TORCH_PULSE_MS = 150L
        private const val TORCH_GUARD_MS = 800L // 手電筒最後一下至少在拍之前這麼久結束

        // 有沒有後鏡頭；沒有的話這個 App 沒辦法用（MainActivity 會說明，不會當掉）
        fun hasBackCamera(context: Context): Boolean = runCatching {
            val manager = context.getSystemService(CameraManager::class.java)
            manager.cameraIdList.any { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK }
        }.getOrDefault(false)
    }
}
