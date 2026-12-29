package ru.zsgp.hubit.devicehealth

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

/**
 * Process-independent APK download for user-initiated app updates.
 *
 * The worker only ever fetches the exact pinned preview URL without
 * credentials or redirects, writes inside the app-private cache directory and
 * stops at the exact byte count from the update manifest. The updater requests a separate digest
 * before publishing the file and again before installation.
 */
class HubitUpdateWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

  override fun doWork(): Result {
    val version = inputData.getString(KEY_VERSION) ?: return Result.failure()
    val sha256 = inputData.getString(KEY_SHA256) ?: return Result.failure()
    val bytes = inputData.getLong(KEY_BYTES, 0L)
    if (!isValidInput(version, sha256, bytes)) return Result.failure()

    val file = stagingFile(applicationContext, sha256)
    if (file.length() == bytes) return Result.success()
    if (file.length() > bytes) file.delete()

    val url = apkUrl(version)
    var offset = if (file.exists()) file.length() else 0L
    val connection = openConnection(url, offset)
    try {
      when (val code = connection.responseCode) {
        HttpURLConnection.HTTP_PARTIAL -> {
          val range = connection.getHeaderField("Content-Range") ?: ""
          val match = RANGE_PATTERN.matcher(range)
          if (!match.matches()) return retryOrFail()
          val start = match.group(1)?.toLongOrNull() ?: return retryOrFail()
          val total = match.group(3)?.toLongOrNull() ?: return retryOrFail()
          val end = match.group(2)?.toLongOrNull() ?: return retryOrFail()
          if (total != bytes) return Result.failure()
          if (end < start || end >= bytes) return retryOrFail()
          if (start != offset) {
            // The stream positions do not match the staged file: writing it
            // anywhere would corrupt the partial download.
            file.delete()
            return retryOrFail()
          }
          return streamExactBytes(connection, file, offset, bytes)
        }
        HttpURLConnection.HTTP_OK -> {
          // The server ignored the range: restart the staging file from zero.
          offset = 0L
          return streamExactBytes(connection, file, offset, bytes)
        }
        416 -> {
          // Range not satisfiable: the staged bytes cannot be trusted, drop
          // the offset and let the retry start fresh.
          file.delete()
          return retryOrFail()
        }
        408, 429 -> return retryOrFail()
        else -> {
          if (code >= 500) return retryOrFail()
          return Result.failure()
        }
      }
    } catch (_: IOException) {
      return retryOrFail()
    } finally {
      connection.disconnect()
    }
  }

  private fun retryOrFail(): Result {
    return if (runAttemptCount < MAX_ATTEMPTS) Result.retry() else Result.failure()
  }

  private fun streamExactBytes(
    connection: HttpURLConnection,
    file: File,
    offset: Long,
    bytes: Long,
  ): Result {
    val remaining = bytes - offset
    val declared = connection.contentLengthLong
    if (declared > remaining) {
      // The server announced more bytes than the manifest allows: accepting
      // them would either truncate the APK or overshoot the exact size.
      return Result.failure()
    }
    var written = offset
    try {
      connection.inputStream.use { input ->
        RandomAccessFile(file, "rw").use { output ->
          var prepared = false
          val buffer = ByteArray(BUFFER_BYTES)
          while (written < bytes) {
            if (isStopped) return Result.retry()
            val needed = (bytes - written).coerceAtMost(buffer.size.toLong()).toInt()
            val read = input.read(buffer, 0, needed)
            if (read < 0) break
            if (read == 0) continue
            if (isStopped) return Result.retry()
            if (!prepared) {
              // Truncate only once the first byte actually lands: a worker
              // cancelled before then must not destroy the staged partial.
              output.seek(offset)
              if (offset == 0L) output.setLength(0L)
              prepared = true
            }
            output.write(buffer, 0, read)
            written += read
          }
        }
      }
    } catch (_: IOException) {
      return retryOrFail()
    }
    if (isStopped) return Result.retry()
    if (written != bytes || file.length() != bytes) return retryOrFail()
    return Result.success()
  }

  companion object {
    private const val KEY_VERSION = "version"
    private const val KEY_SHA256 = "sha256"
    private const val KEY_BYTES = "bytes"
    private const val BUFFER_BYTES = 64 * 1024
    private const val MAX_ATTEMPTS = 8
    private const val MAX_BYTES = 262_144_000L
    private const val STALE_PART_AGE_MS = 7L * 24 * 60 * 60 * 1000
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000
    private val VERSION_REGEX = Regex("[0-9]+\\.[0-9]+\\.[0-9]+")
    private val SHA256_REGEX = Regex("[a-f0-9]{64}")
    private val RANGE_PATTERN = java.util.regex.Pattern.compile("bytes (\\d+)-(\\d+)/(\\d+)")

    private fun isValidInput(version: String, sha256: String, bytes: Long): Boolean {
      return VERSION_REGEX.matches(version)
        && SHA256_REGEX.matches(sha256)
        && bytes in 1..MAX_BYTES
    }

    private fun apkUrl(version: String): String {
      return "https://hubit.zsgp.ru/desktop-updates/mobile/preview/$version/HUB-IT-Mobile-Preview-$version.apk"
    }

    private fun workName(sha256: String): String = "hubit-update-$sha256"

    private fun stagingFile(context: Context, sha256: String): File {
      val directory = File(context.cacheDir, "hubit-update-work")
      directory.mkdirs()
      return File(directory, "$sha256.part")
    }

    // Never accept a path or URI from JS. Only the two private APK locations are readable.
    fun hashUpdate(
      context: Context,
      version: String,
      sha256: String,
      bytes: Long,
      staged: Boolean,
      report: (Long) -> Unit,
    ): String {
      require(isValidInput(version, sha256, bytes))
      val file = if (staged) stagingFile(context, sha256)
        else File(context.cacheDir, "hubit-updates/HUB-IT-Mobile-$version.apk")
      return hashApk(file, bytes, report)
    }

    private fun openConnection(url: String, offset: Long): HttpURLConnection {
      val connection = URL(url).openConnection() as HttpURLConnection
      connection.instanceFollowRedirects = false
      connection.connectTimeout = CONNECT_TIMEOUT_MS
      connection.readTimeout = READ_TIMEOUT_MS
      connection.setRequestProperty("Accept-Encoding", "identity")
      if (offset > 0) connection.setRequestProperty("Range", "bytes=$offset-")
      return connection
    }

    private fun pruneStalePartFiles(context: Context, keepSha256: String) {
      val directory = File(context.cacheDir, "hubit-update-work")
      val now = System.currentTimeMillis()
      directory.listFiles()?.forEach { entry ->
        if (!entry.isFile || !entry.name.endsWith(".part")) return@forEach
        if (entry.name == "$keepSha256.part") return@forEach
        if (now - entry.lastModified() > STALE_PART_AGE_MS) entry.delete()
      }
    }

    private fun snapshot(
      state: String,
      bytesWritten: Long,
    ): Map<String, Any?> {
      return mapOf(
        "state" to state,
        "bytesWritten" to bytesWritten.toDouble(),
      )
    }

    /**
     * Reports the state of the unique download job for one digest and — when
     * [start] is set — schedules it. Reading never enqueues work. Must run off
     * the main thread (Expo AsyncFunction executor); the WorkManager `.get()`
     * calls block only that background thread.
     */
    fun inspect(
      context: Context,
      version: String,
      sha256: String,
      bytes: Long,
      start: Boolean,
    ): Map<String, Any?> {
      require(isValidInput(version, sha256, bytes)) { "invalid update coordinates" }
      val appContext = context.applicationContext
      val manager = WorkManager.getInstance(appContext)
      val file = stagingFile(appContext, sha256)

      if (start) {
        val infos = manager.getWorkInfosForUniqueWork(workName(sha256)).get()
        val active = infos.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING }
        if (!active && file.length() != bytes) {
          pruneStalePartFiles(appContext, sha256)
          val request = OneTimeWorkRequestBuilder<HubitUpdateWorker>()
            .setInputData(workDataOf(KEY_VERSION to version, KEY_SHA256 to sha256, KEY_BYTES to bytes))
            .setConstraints(
              Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build()
          manager.enqueueUniqueWork(workName(sha256), ExistingWorkPolicy.KEEP, request).result.get()
        }
      }

      val infos = manager.getWorkInfosForUniqueWork(workName(sha256)).get()
      val running = infos.any { it.state == WorkInfo.State.RUNNING }
      val queued = infos.any { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.BLOCKED }
      val written = if (file.exists()) file.length().coerceAtMost(bytes) else 0L
      if (running) return snapshot("running", written)
      if (queued) return snapshot("queued", written)
      if (file.exists() && file.length() == bytes) return snapshot("complete", bytes)
      if (infos.any { it.state == WorkInfo.State.FAILED }) return snapshot("failed", written)
      return snapshot("none", written)
    }
  }
}
