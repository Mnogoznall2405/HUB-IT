package ru.zsgp.hubit.devicehealth

import java.io.File
import java.security.MessageDigest

// Runs on the Expo AsyncFunction executor. Never copy the APK across the JS bridge.
internal fun hashApk(file: File, expectedSize: Long, report: (Long) -> Unit): String {
  val digest = MessageDigest.getInstance("SHA-256")
  val buffer = ByteArray(128 * 1024)
  var checked = 0L
  var lastReport = System.nanoTime()
  file.inputStream().use { input ->
    while (checked < expectedSize) {
      val count = input.read(buffer, 0, minOf(buffer.size.toLong(), expectedSize - checked).toInt())
      if (count <= 0) return ""
      digest.update(buffer, 0, count)
      checked += count
      val now = System.nanoTime()
      if (checked < expectedSize && now - lastReport >= 100_000_000L) {
        report(checked)
        lastReport = now
      }
    }
    if (input.read() != -1) return ""
  }
  return digest.digest().joinToString("") { "%02x".format(it) }
}
