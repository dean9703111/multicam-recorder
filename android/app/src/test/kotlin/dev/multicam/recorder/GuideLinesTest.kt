package dev.multicam.recorder

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// 預覽上的輔助線位置：上下各離邊 10% 一條橫線、正中間一條直線。在電腦上跑：./gradlew :app:testDebugUnitTest
class GuideLinesTest {
    @Test
    fun `landscape preview gets lines at 10 and 90 percent of the height and one down the middle`() {
        val lines = GuideLines.of(1920f, 1080f)
        assertEquals(3, lines.size)
        assertEquals("上橫線離上緣 10%", GuideLines.Line(0f, 108f, 1920f, 108f), lines[0])
        assertEquals("下橫線離下緣 10%", GuideLines.Line(0f, 972f, 1920f, 972f), lines[1])
        assertEquals("直線在正中間，從上到下", GuideLines.Line(960f, 0f, 960f, 1080f), lines[2])
    }

    @Test
    fun `portrait preview measures from its own height and width`() {
        val lines = GuideLines.of(1080f, 1920f)
        assertEquals("直拿時一樣是高度的 10%", GuideLines.Line(0f, 192f, 1080f, 192f), lines[0])
        assertEquals(GuideLines.Line(0f, 1728f, 1080f, 1728f), lines[1])
        assertEquals("直拿時直線在寬度的一半", GuideLines.Line(540f, 0f, 540f, 1920f), lines[2])
    }

    @Test
    fun `horizontal lines span the full width and stay inside the preview`() {
        for ((w, h) in listOf(1280f to 720f, 720f to 1280f, 1000f to 1000f)) {
            for (l in GuideLines.of(w, h)) {
                assertTrue("線的兩端都在畫面裡", l.x1 in 0f..w && l.x2 in 0f..w && l.y1 in 0f..h && l.y2 in 0f..h)
            }
            val (top, bottom) = GuideLines.of(w, h)
            assertEquals("上下兩條線和邊的距離一樣", top.y1, h - bottom.y1, 0.001f)
        }
    }

    @Test
    fun `no lines before the preview has a size`() {
        assertTrue(GuideLines.of(0f, 0f).isEmpty())
        assertTrue(GuideLines.of(1080f, 0f).isEmpty())
    }
}
