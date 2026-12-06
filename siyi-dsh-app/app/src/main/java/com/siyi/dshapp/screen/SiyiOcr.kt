package com.siyi.dshapp.screen

import android.content.Context
import android.graphics.Bitmap
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * 屏幕 OCR（SIYI-SCREEN-20261206）
 *
 * 基于官方 DSH（jackwener/DSH-Android, Apache-2.0）的 ScreenOcr.kt 移植：
 * 用 ML Kit 的中文识别模型（也读拉丁字母），本地跑、不花 token。
 * 用途：无障碍树读不到文字的界面（自绘 UI、Flutter、游戏、不透明 WebView）。
 */
object SiyiOcr {

    private val recognizer by lazy {
        TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())
    }

    /** 识别图片里的文字行（按上→下、左→右排序）。bitmap 需为屏幕像素。 */
    suspend fun read(bitmap: Bitmap): List<OcrLine> {
        val image = InputImage.fromBitmap(bitmap, 0)
        val result = suspendCancellableCoroutine { cont ->
            recognizer.process(image)
                .addOnSuccessListener { if (cont.isActive) cont.resume(it) }
                .addOnFailureListener { if (cont.isActive) cont.resumeWithException(it) }
        }
        return result.textBlocks.flatMap { it.lines }.mapNotNull { l ->
            val box = l.boundingBox ?: return@mapNotNull null
            l.text.trim().takeIf { it.isNotEmpty() }
                ?.let { OcrLine(it, box.centerX(), box.centerY()) }
        }.sortedWith(compareBy({ it.y / ROW_PX }, { it.x }))
    }

    /** 便捷入口：从 Context 读当前屏幕并 OCR（需要无障碍截图能力）。 */
    suspend fun read(ctx: Context): List<OcrLine>? {
        val svc = SiyiAccessibilityService.instance ?: return null
        val bmp = svc.screenshot() ?: return null
        return try {
            read(bmp)
        } catch (e: Throwable) {
            null
        } finally {
            bmp.recycle()
        }
    }

    /** 竖直方向上相距小于此像素的行算同一行（排序用）。 */
    private const val ROW_PX = 24
}
