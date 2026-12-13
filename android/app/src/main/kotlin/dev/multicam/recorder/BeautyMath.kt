package dev.multicam.recorder

import kotlin.math.abs
import kotlin.math.min

// 拍照美顏的數值：和電腦送來的 photo.beauty 一樣（server/photo.ts 定每一級的數值）。
// 磨皮 smoothing、美白 whiteness 是 0–1；瘦臉 thinFace、大眼 bigEye 是臉型變形的幅度，0 是不變
data class BeautyParams(val smoothing: Float, val whiteness: Float, val thinFace: Float, val bigEye: Float) {
    // 要不要找臉（只有瘦臉大眼要用到臉上的點）
    val reshape get() = thinFace > 0f || bigEye > 0f

    companion object {
        // 限制在合理的範圍，免得電腦送錯數值時把臉拉變形：磨皮、美白最多 1；瘦臉最多 0.1、大眼最多 0.3
        // （GPUPixel 範例的最大值是 0.0625、0.25）。沒有的值（NaN）當成 0；全部是 0 就是不美顏，回傳 null
        fun of(smoothing: Double, whiteness: Double, thinFace: Double, bigEye: Double): BeautyParams? {
            fun clamp(v: Double, max: Double) = if (v.isNaN()) 0f else v.coerceIn(0.0, max).toFloat()
            val p = BeautyParams(clamp(smoothing, 1.0), clamp(whiteness, 1.0), clamp(thinFace, 0.1), clamp(bigEye, 0.3))
            return if (p.smoothing == 0f && p.whiteness == 0f && !p.reshape) null else p
        }
    }
}

// 美顏用到的純計算，沒有用到 Android 的東西，在電腦上就能跑單元測試（app/src/test）
object BeautyMath {
    // EXIF 的方向（1–8）要順時針轉幾度才是正的。相機只會給轉向，不會給鏡像；鏡像的值當成不用轉
    fun exifRotation(orientation: Int): Int = when (orientation) {
        6 -> 90
        3 -> 180
        8 -> 270
        else -> 0
    }

    enum class Check { OK, FLIPPED, BROKEN }

    // 和原圖差這麼多（0–255 的亮度，平均）就當成壞掉。美顏只是磨皮、提亮、小幅變形，正常的話差距很小
    const val BROKEN_DIFF = 48.0
    private const val GRID = 24

    // 美顏後的畫面和原圖比：取 24×24 個點的亮度。平均差太多就是壞掉（例如這支手機的 GPU 算出整張黑的），存原圖；
    // 上下顛倒反而像得多，就是讀回來時翻了，要翻回來。input、output 都是 RGBA，一列接一列、由上而下
    fun check(input: ByteArray, output: ByteArray, width: Int, height: Int): Check {
        if (width <= 0 || height <= 0 || input.size < width * height * 4 || output.size < width * height * 4) return Check.BROKEN
        var direct = 0.0
        var flipped = 0.0
        for (j in 0 until GRID) {
            val y = ((j + 0.5) * height / GRID).toInt()
            for (i in 0 until GRID) {
                val x = ((i + 0.5) * width / GRID).toInt()
                val a = luma(input, (y * width + x) * 4)
                direct += abs(a - luma(output, (y * width + x) * 4))
                flipped += abs(a - luma(output, ((height - 1 - y) * width + x) * 4))
            }
        }
        direct /= GRID * GRID
        flipped /= GRID * GRID
        return when {
            min(direct, flipped) > BROKEN_DIFF -> Check.BROKEN
            // 上下對稱的畫面翻不翻都差不多，這時當成沒翻
            direct > 6.0 && flipped < direct / 2 -> Check.FLIPPED
            else -> Check.OK
        }
    }

    private fun luma(rgba: ByteArray, i: Int): Double {
        val r = rgba[i].toInt() and 0xff
        val g = rgba[i + 1].toInt() and 0xff
        val b = rgba[i + 2].toInt() and 0xff
        return 0.299 * r + 0.587 * g + 0.114 * b
    }
}
