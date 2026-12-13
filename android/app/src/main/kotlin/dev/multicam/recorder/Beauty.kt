// 用系統內建的 ExifInterface：lint 建議改用 androidx 版，是因為舊版 Android 內建的那個有安全問題；
// 這個 App 最低是 Android 12（minSdk 31），內建的已經是修好的新版，不用多一個套件
@file:android.annotation.SuppressLint("ExifInterface")

package dev.multicam.recorder

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.os.Build
import android.util.Log
import com.pixpark.gpupixel.FaceDetector
import com.pixpark.gpupixel.GPUPixel
import com.pixpark.gpupixel.GPUPixelFilter
import com.pixpark.gpupixel.GPUPixelSinkRawData
import com.pixpark.gpupixel.GPUPixelSourceRawData
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer

// 拍照美顏：每一張照片存檔之前，用 GPUPixel（app/libs/gpupixel-1.3.1.aar）磨皮美白，在照片裡找到臉才瘦臉大眼。
// 在拍照的 photo-writer 執行緒呼叫，一次一張（加鎖，萬一同時有兩個地方呼叫也一張一張來）；錄影和即時畫面不經過這裡。
// 任何一步失敗（程式庫載不進來、記憶體不夠、這支手機的 GPU 算出來的畫面不對）都回傳 null，呼叫的地方就存原圖。
object Beauty {
    private const val TAG = "Beauty"

    // GPUPixel 只有 ARM 的原生程式庫；其他手機不回報 beauty，電腦就不會要求美顏
    val supported: Boolean = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" || it == "armeabi-v7a" }

    private class Pipeline(
        val source: GPUPixelSourceRawData,
        val skin: GPUPixelFilter, // 磨皮美白
        val shape: GPUPixelFilter, // 瘦臉大眼
        val sink: GPUPixelSinkRawData,
        val faces: FaceDetector,
    )

    private var pipeline: Pipeline? = null
    private var unavailable = false // 準備失敗過就不再試，免得每一張都多等

    // 拍攝時間、相機、曝光這些資料照抄到美顏後的照片；方向不抄（像素已經轉正）
    private val EXIF_TAGS = arrayOf(
        ExifInterface.TAG_DATETIME,
        ExifInterface.TAG_DATETIME_ORIGINAL,
        ExifInterface.TAG_DATETIME_DIGITIZED,
        ExifInterface.TAG_OFFSET_TIME,
        ExifInterface.TAG_OFFSET_TIME_ORIGINAL,
        ExifInterface.TAG_OFFSET_TIME_DIGITIZED,
        ExifInterface.TAG_SUBSEC_TIME,
        ExifInterface.TAG_SUBSEC_TIME_ORIGINAL,
        ExifInterface.TAG_SUBSEC_TIME_DIGITIZED,
        ExifInterface.TAG_MAKE,
        ExifInterface.TAG_MODEL,
        ExifInterface.TAG_EXPOSURE_TIME,
        ExifInterface.TAG_F_NUMBER,
        ExifInterface.TAG_APERTURE_VALUE,
        ExifInterface.TAG_ISO_SPEED_RATINGS,
        ExifInterface.TAG_EXPOSURE_BIAS_VALUE,
        ExifInterface.TAG_FOCAL_LENGTH,
        ExifInterface.TAG_FOCAL_LENGTH_IN_35MM_FILM,
        ExifInterface.TAG_FLASH,
        ExifInterface.TAG_WHITE_BALANCE,
    )

    // 載入程式庫、複製模型、建好濾鏡。開始拍照時就先做（在倒數和相機切換的時間裡），第一張才不會多等
    @Synchronized
    fun prepare(context: Context): Boolean = pipeline(context) != null

    // 回傳美顏後的 JPEG（像素已經轉正，拍攝時間等 EXIF 照抄）；失敗回傳 null
    @Synchronized
    fun apply(context: Context, jpeg: ByteArray, params: BeautyParams, quality: Int): ByteArray? =
        try {
            process(context, jpeg, params, quality)
        } catch (t: Throwable) { // 記憶體不夠（OutOfMemoryError）、原生程式庫出錯，都存原圖
            Log.w(TAG, "beauty failed, keeping the original", t)
            null
        }

    private fun pipeline(context: Context): Pipeline? {
        pipeline?.let { return it }
        if (!supported || unavailable) return null
        return try {
            GPUPixel.Init(context.applicationContext) // 載入原生程式庫，把模型和查色表複製出來
            val source = GPUPixelSourceRawData.Create()
            val skin = GPUPixelFilter.Create(GPUPixelFilter.BEAUTY_FACE_FILTER)
            val shape = GPUPixelFilter.Create(GPUPixelFilter.FACE_RESHAPE_FILTER)
            val sink = GPUPixelSinkRawData.Create()
            source.AddSink(skin)
            skin.AddSink(shape)
            shape.AddSink(sink)
            Pipeline(source, skin, shape, sink, FaceDetector.Create()).also { pipeline = it }
        } catch (t: Throwable) { // 載不進原生程式庫是 UnsatisfiedLinkError，不是 Exception
            unavailable = true
            Log.w(TAG, "GPUPixel unavailable", t)
            null
        }
    }

    private fun process(context: Context, jpeg: ByteArray, params: BeautyParams, quality: Int): ByteArray? {
        val pipe = pipeline(context) ?: return null
        val exif = ExifInterface(ByteArrayInputStream(jpeg))
        val rotation = BeautyMath.exifRotation(exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL))

        // 先轉正：找臉要正的臉，存出去的照片也不再靠 EXIF 的方向
        var bitmap = BitmapFactory.decodeByteArray(jpeg, 0, jpeg.size, BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.ARGB_8888 })
            ?: return null
        if (rotation != 0) {
            val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply { postRotate(rotation.toFloat()) }, true)
            bitmap.recycle()
            bitmap = rotated
        }
        val width = bitmap.width
        val height = bitmap.height
        val input = ByteArray(width * height * 4)
        bitmap.copyPixelsToBuffer(ByteBuffer.wrap(input)) // ARGB_8888 在記憶體裡就是 RGBA
        bitmap.recycle()

        pipe.skin.SetProperty("skin_smoothing", params.smoothing)
        pipe.skin.SetProperty("whiteness", params.whiteness)
        // 沒找到臉就不變形，免得套到上一張的臉的位置
        var thinFace = 0f
        var bigEye = 0f
        if (params.reshape) {
            val landmarks = pipe.faces.detect(input, width, height, width * 4, FaceDetector.GPUPIXEL_MODE_FMT_PICTURE, FaceDetector.GPUPIXEL_FRAME_TYPE_RGBA)
            if (landmarks != null && landmarks.isNotEmpty()) {
                pipe.shape.SetProperty("face_landmark", landmarks)
                thinFace = params.thinFace
                bigEye = params.bigEye
            }
        }
        pipe.shape.SetProperty("thin_face", thinFace)
        pipe.shape.SetProperty("big_eye", bigEye)

        pipe.source.ProcessData(input, width, height, width * 4, GPUPixelSourceRawData.FRAME_TYPE_RGBA)
        val output = pipe.sink.GetRgbaBuffer() ?: return null
        if (pipe.sink.GetWidth() != width || pipe.sink.GetHeight() != height) return null
        val check = BeautyMath.check(input, output, width, height)
        if (check == BeautyMath.Check.BROKEN) {
            Log.w(TAG, "beauty output doesn't look like the photo, keeping the original")
            return null
        }
        // 照片是不透明的：GPU 算出來的透明度一律當成 255，壓 JPEG 時顏色才不會變暗
        for (i in 3 until width * height * 4 step 4) output[i] = -1

        var result = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        result.copyPixelsFromBuffer(ByteBuffer.wrap(output, 0, width * height * 4))
        if (check == BeautyMath.Check.FLIPPED) {
            val flipped = Bitmap.createBitmap(result, 0, 0, width, height, Matrix().apply { postScale(1f, -1f) }, false)
            result.recycle()
            result = flipped
        }
        val out = ByteArrayOutputStream(jpeg.size + jpeg.size / 4)
        val compressed = result.compress(Bitmap.CompressFormat.JPEG, quality, out)
        result.recycle()
        if (!compressed) return null
        return withExif(context, out.toByteArray(), exif)
    }

    // ExifInterface 只能寫檔案，先寫到暫存檔、抄好資料再讀回來。抄不成就用沒有 EXIF 的照片，照片本身沒問題
    private fun withExif(context: Context, jpeg: ByteArray, from: ExifInterface): ByteArray {
        val temp = File(context.cacheDir, "beauty-${System.nanoTime()}.jpg")
        return try {
            temp.writeBytes(jpeg)
            val to = ExifInterface(temp.path)
            for (tag in EXIF_TAGS) from.getAttribute(tag)?.let { to.setAttribute(tag, it) }
            to.setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL.toString())
            to.saveAttributes()
            temp.readBytes()
        } catch (e: Exception) {
            Log.w(TAG, "couldn't copy EXIF", e)
            jpeg
        } finally {
            temp.delete()
        }
    }
}
