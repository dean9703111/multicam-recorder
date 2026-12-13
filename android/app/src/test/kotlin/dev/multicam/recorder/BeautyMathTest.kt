package dev.multicam.recorder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// 美顏的純計算：電腦送來的數值、照片的方向、美顏後的畫面檢查。在電腦上跑：./gradlew :app:testDebugUnitTest
class BeautyMathTest {
    @Test
    fun `values from the computer are clamped, missing ones count as zero, all zero means no beauty`() {
        val p = BeautyParams.of(0.55, 0.2, 0.035, 0.12)!!
        assertEquals(BeautyParams(0.55f, 0.2f, 0.035f, 0.12f), p)
        assertTrue("有瘦臉大眼才要找臉", p.reshape)

        val wild = BeautyParams.of(5.0, -1.0, 9.0, 9.0)!!
        assertEquals("磨皮最多 1", 1f, wild.smoothing)
        assertEquals("負的當成 0", 0f, wild.whiteness)
        assertEquals("瘦臉最多 0.1，免得把臉拉變形", 0.1f, wild.thinFace)
        assertEquals("大眼最多 0.3", 0.3f, wild.bigEye)

        val skinOnly = BeautyParams.of(0.3, 0.1, Double.NaN, Double.NaN)!!
        assertFalse("只有磨皮美白時不用找臉", skinOnly.reshape)
        assertNull("全部是 0 就是不美顏", BeautyParams.of(0.0, 0.0, 0.0, 0.0))
        assertNull("沒有任何值也是不美顏", BeautyParams.of(Double.NaN, Double.NaN, Double.NaN, Double.NaN))
    }

    @Test
    fun `EXIF orientation turns into the clockwise rotation that makes the photo upright`() {
        assertEquals(0, BeautyMath.exifRotation(1))
        assertEquals(90, BeautyMath.exifRotation(6))
        assertEquals(180, BeautyMath.exifRotation(3))
        assertEquals(270, BeautyMath.exifRotation(8))
        assertEquals("沒有方向的照片不用轉", 0, BeautyMath.exifRotation(0))
        assertEquals("相機不會給鏡像，當成不用轉", 0, BeautyMath.exifRotation(2))
    }

    @Test
    fun `a lightly retouched photo passes the check`() {
        val photo = gradient(64, 48)
        assertEquals(BeautyMath.Check.OK, BeautyMath.check(photo, photo.copyOf(), 64, 48))
        // 美白大約把亮度提高 10–20
        assertEquals(BeautyMath.Check.OK, BeautyMath.check(photo, brighter(photo, 18), 64, 48))
    }

    @Test
    fun `a photo read back upside down is detected so it can be flipped back`() {
        val photo = gradient(64, 48)
        assertEquals(BeautyMath.Check.FLIPPED, BeautyMath.check(photo, flipVertically(photo, 64, 48), 64, 48))
        assertEquals("上下顛倒又提亮也認得出來", BeautyMath.Check.FLIPPED, BeautyMath.check(photo, brighter(flipVertically(photo, 64, 48), 15), 64, 48))
    }

    @Test
    fun `a scene that looks the same upside down is not flipped`() {
        val flat = solid(64, 48, 120)
        assertEquals(BeautyMath.Check.OK, BeautyMath.check(flat, flipVertically(flat, 64, 48), 64, 48))
    }

    @Test
    fun `a black or garbage result is rejected so the original is kept`() {
        val photo = gradient(64, 48, base = 90)
        assertEquals("整張黑的（例如著色器在這支手機編不過）", BeautyMath.Check.BROKEN, BeautyMath.check(photo, solid(64, 48, 0), 64, 48))
        assertEquals("整張白的", BeautyMath.Check.BROKEN, BeautyMath.check(photo, solid(64, 48, 255), 64, 48))
        assertEquals("大小不對", BeautyMath.Check.BROKEN, BeautyMath.check(photo, ByteArray(10), 64, 48))
    }

    // 由上而下越來越亮的畫面（上下不對稱，翻過來差很多）
    private fun gradient(w: Int, h: Int, base: Int = 20): ByteArray {
        val out = ByteArray(w * h * 4)
        for (y in 0 until h) for (x in 0 until w) {
            val v = (base + y * (235 - base) / (h - 1)).coerceIn(0, 255)
            val i = (y * w + x) * 4
            out[i] = v.toByte()
            out[i + 1] = (v * 0.9).toInt().toByte()
            out[i + 2] = (v * 0.8).toInt().toByte()
            out[i + 3] = -1
        }
        return out
    }

    private fun solid(w: Int, h: Int, v: Int) = ByteArray(w * h * 4) { i -> if (i % 4 == 3) -1 else v.toByte() }

    private fun brighter(rgba: ByteArray, by: Int) = ByteArray(rgba.size) { i ->
        if (i % 4 == 3) rgba[i] else ((rgba[i].toInt() and 0xff) + by).coerceAtMost(255).toByte()
    }

    private fun flipVertically(rgba: ByteArray, w: Int, h: Int): ByteArray {
        val out = ByteArray(rgba.size)
        for (y in 0 until h) System.arraycopy(rgba, y * w * 4, out, (h - 1 - y) * w * 4, w * 4)
        return out
    }
}
