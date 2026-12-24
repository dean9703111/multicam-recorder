package dev.multicam.recorder

// 預覽上的輔助線（純計算，不碰畫面）：上下各離邊 10% 一條橫線、正中間一條直線。
// 控制台（server/public/guide.js）的四條線可以拖，這裡的不會跟著動；直拿、橫拿都以預覽的寬高來算
object GuideLines {
    const val INSET = 0.1f // 離上下邊的距離，佔畫面高度的比例

    // 一條線的兩端（像素）
    data class Line(val x1: Float, val y1: Float, val x2: Float, val y2: Float)

    // 寬高 width × height 的預覽上要畫的線：上橫線、下橫線、中間直線。畫面還沒有大小時沒有線
    fun of(width: Float, height: Float): List<Line> {
        if (width <= 0f || height <= 0f) return emptyList()
        val top = height * INSET
        val bottom = height * (1 - INSET)
        val center = width / 2
        return listOf(
            Line(0f, top, width, top),
            Line(0f, bottom, width, bottom),
            Line(center, 0f, center, height),
        )
    }
}
