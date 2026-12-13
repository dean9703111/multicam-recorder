# 第三方程式庫

## GPUPixel 1.3.1（拍照美顏）

- 來源：<https://github.com/pixpark/gpupixel/releases/tag/v1.3.1> 的 `gpupixel_android.zip`，裡面的 `aar/gpupixel-release.aar` 改名為 `gpupixel-1.3.1.aar`
- `gpupixel_android.zip` 的 SHA-256：`1311c86a22f733f0f979a58aaf47b94c2e1fdef63fde451880371e2bd36f0ea9`（和 GitHub 上公布的一致）
- `gpupixel-1.3.1.aar` 的 SHA-256：`c5fadeb934227d55c2c552b7f4d38e8b46200a545bafdcf541929aa2494b03fa`
- 授權：Apache-2.0，全文在 [GPUPIXEL-LICENSE.txt](GPUPIXEL-LICENSE.txt)。裡面的人臉偵測（mars-face-kit）是 GPUPixel 一起發佈的編譯好的程式庫和模型，沒有原始碼
- 內容：`arm64-v8a`、`armeabi-v7a` 的原生程式庫（16 KB 分頁對齊），沒有 x86。不支援的手機不會回報 `beauty`，照片照原樣存
- 用到的：`BeautyFaceFilter`（磨皮 `skin_smoothing`、美白 `whiteness`）、`FaceReshapeFilter`（瘦臉 `thin_face`、大眼 `big_eye`）、`FaceDetector`（找臉上的點）。程式在 `Beauty.kt`

要換版本時：下載新的 `gpupixel_android.zip`，核對 GitHub 公布的 SHA-256，換掉這裡的 AAR、改 `app/build.gradle.kts` 的檔名和這份說明，再在真的手機上試拍。
