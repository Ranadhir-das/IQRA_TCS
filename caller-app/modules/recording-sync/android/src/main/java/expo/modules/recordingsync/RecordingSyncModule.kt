package expo.modules.recordingsync

import android.Manifest
import android.app.Activity
import android.app.RecoverableSecurityException
import android.content.ComponentName
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.documentfile.provider.DocumentFile
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Outgoing-only Android Call Recording Sync & Post-Sync Storage Cleanup module for IQRA TCS.
 *
 * Strictly obeys IQRA TCS boundaries:
 * - Never requests READ_CALL_LOG and never scans incoming calls.
 * - Matches audio recordings only against logged outgoing IQRA CRM lead calls.
 * - Streams staged recordings natively over multipart HTTP with zero JS memory spikes.
 * - Immediately deletes staged private files and source device recordings AFTER server
 *   verification confirms durable storage (silent deletion via persisted SAF write access,
 *   or 1-tap OS batch cleanup via MediaStore.createDeleteRequest on Android 11+).
 */
class RecordingSyncModule : Module() {

  companion object {
    private const val REQUEST_CODE_PICK_FOLDER = 6101
    private const val REQUEST_CODE_PICK_AUDIO = 6102
    private const val REQUEST_CODE_BATCH_DELETE_MEDIA = 6103

    private const val STAGING_DIR_NAME = "call-recordings"
    private const val PLAYBACK_CACHE_DIR_NAME = "iqra_ephemeral_playback"
    private const val MIN_AUDIO_BYTES = 12L
    private const val MAX_AUDIO_BYTES = 30L * 1024L * 1024L
    private const val CONNECT_TIMEOUT_MS = 20_000
    private const val READ_TIMEOUT_MS = 120_000

    private val SUPPORTED_EXTENSIONS = setOf(
      "m4a", "mp4", "mp3", "amr", "awb", "3gp", "3gpp",
      "aac", "wav", "ogg", "oga", "opus", "webm"
    )

    private val CALL_PATH_MARKERS = listOf(
      "recordings/call",
      "call recordings",
      "call_rec",
      "callrec",
      "callrecording",
      "call_recording",
      "record/call",
      "sound_recorder/call",
      "miui/sound_recorder/call_rec",
      "music/recordings/call",
      "voice recorder/call",
      "my files/recordings/call",
      "/call/"
    )

    private val EXCLUDED_PATH_MARKERS = listOf(
      "whatsapp",
      "telegram",
      "download/",
      "downloads/",
      "ringtone",
      "notification",
      "alarm",
      "podcast",
      "audiobook",
      "music/songs",
      ".trashed"
    )
  }

  private val ioExecutor = Executors.newSingleThreadExecutor()
  private val playbackExecutor = Executors.newSingleThreadExecutor()

  private val playbackLock = Any()
  private val playbackGeneration = AtomicInteger(0)
  private var mediaPlayer: MediaPlayer? = null
  private var activePlaybackCallId: Int? = null
  private var activePlaybackFile: File? = null
  private var activePlaybackDurationMs: Int = 0
  private var activePlaybackRate: Float = 1.0f
  private var activePlaybackDidFinish: Boolean = false
  private var activePlaybackBuffering: Boolean = false
  private var audioFocusRequest: AudioFocusRequest? = null

  private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    if (
      focusChange == AudioManager.AUDIOFOCUS_LOSS ||
      focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
    ) {
      synchronized(playbackLock) {
        try {
          if (mediaPlayer?.isPlaying == true) {
            mediaPlayer?.pause()
          }
        } catch (_: Throwable) {
        }
      }
    }
  }

  private var pendingFolderPromise: Promise? = null
  private var pendingAudioPromise: Promise? = null
  private var pendingBatchDeletePromise: Promise? = null
  private var pendingBatchDeleteCount: Int = 0

  private fun requireContext(): Context {
    return appContext.reactContext
      ?: throw IllegalStateException("IQRA TCS Android context is not ready.")
  }

  private fun getStagingDir(ctx: Context): File {
    val dir = File(ctx.noBackupFilesDir, STAGING_DIR_NAME)
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  private fun isInsideStagingDir(ctx: Context, target: File): Boolean {
    return try {
      val root = getStagingDir(ctx).canonicalPath
      val canonical = target.canonicalPath
      canonical.startsWith(root + File.separator)
    } catch (_: Throwable) {
      false
    }
  }

  private fun hasAudioPermission(ctx: Context): Boolean {
    val perm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      Manifest.permission.READ_MEDIA_AUDIO
    } else {
      Manifest.permission.READ_EXTERNAL_STORAGE
    }
    return ContextCompat.checkSelfPermission(ctx, perm) == PackageManager.PERMISSION_GRANTED
  }

  private fun getRequiredAudioPermission(): String {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      Manifest.permission.READ_MEDIA_AUDIO
    } else {
      Manifest.permission.READ_EXTERNAL_STORAGE
    }
  }

  private fun extensionOf(name: String?): String {
    if (name.isNullOrBlank()) return ""
    val dot = name.lastIndexOf('.')
    if (dot < 0 || dot == name.length - 1) return ""
    return name.substring(dot + 1).lowercase(Locale.US)
  }

  private fun isSupportedAudioFile(name: String?, mimeType: String?): Boolean {
    if (name.isNullOrBlank()) return false
    if (name.startsWith(".") || name.startsWith(".trashed", ignoreCase = true)) return false
    val ext = extensionOf(name)
    if (ext in SUPPORTED_EXTENSIONS) return true
    val mime = mimeType?.lowercase(Locale.US) ?: ""
    return mime.startsWith("audio/") || mime == "video/3gpp"
  }

  private fun inferMimeType(name: String?, provided: String?): String {
    val clean = provided?.trim()?.lowercase(Locale.US) ?: ""
    if (clean.startsWith("audio/")) return clean
    return when (extensionOf(name)) {
      "m4a", "mp4" -> "audio/mp4"
      "mp3" -> "audio/mpeg"
      "amr" -> "audio/amr"
      "awb" -> "audio/amr-wb"
      "3gp", "3gpp" -> "audio/3gpp"
      "aac" -> "audio/aac"
      "wav" -> "audio/wav"
      "ogg", "oga", "opus" -> "audio/ogg"
      "webm" -> "audio/webm"
      else -> "audio/mp4"
    }
  }

  private fun isCallRecordingMediaPath(relativePath: String, displayName: String): Boolean {
    val combined = "${relativePath.lowercase(Locale.US)}/${displayName.lowercase(Locale.US)}"
      .replace("\\", "/")
    if (EXCLUDED_PATH_MARKERS.any { combined.contains(it) }) {
      return false
    }
    return CALL_PATH_MARKERS.any { combined.contains(it) }
  }

  private fun queryDurationMs(ctx: Context, uri: Uri): Long? {
    val retriever = MediaMetadataRetriever()
    return try {
      retriever.setDataSource(ctx, uri)
      val raw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
      raw?.toLongOrNull()?.takeIf { it >= 0L }
    } catch (_: Throwable) {
      null
    } finally {
      try {
        retriever.release()
      } catch (_: Throwable) {
      }
    }
  }

  private fun queryFileDurationMs(file: File): Long? {
    val retriever = MediaMetadataRetriever()
    return try {
      retriever.setDataSource(file.absolutePath)
      val raw = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
      raw?.toLongOrNull()?.takeIf { it >= 0L }
    } catch (_: Throwable) {
      null
    } finally {
      try {
        retriever.release()
      } catch (_: Throwable) {
      }
    }
  }

  private fun queryDocumentMetadata(ctx: Context, uri: Uri): Triple<String, Long, String?> {
    var name = "recording.m4a"
    var size = -1L
    var mime: String? = null
    try {
      mime = ctx.contentResolver.getType(uri)
    } catch (_: Throwable) {
    }
    var cursor: Cursor? = null
    try {
      cursor = ctx.contentResolver.query(
        uri,
        arrayOf(
          android.provider.OpenableColumns.DISPLAY_NAME,
          android.provider.OpenableColumns.SIZE
        ),
        null,
        null,
        null
      )
      if (cursor != null && cursor.moveToFirst()) {
        val nameIdx = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
        val sizeIdx = cursor.getColumnIndex(android.provider.OpenableColumns.SIZE)
        if (nameIdx >= 0) {
          cursor.getString(nameIdx)?.takeIf { it.isNotBlank() }?.let { name = it }
        }
        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
          size = cursor.getLong(sizeIdx)
        }
      }
    } catch (_: Throwable) {
    } finally {
      cursor?.close()
    }
    return Triple(name, size, mime)
  }

  private fun waitForStableSize(ctx: Context, uri: Uri): Long {
    var lastSize = queryDocumentMetadata(ctx, uri).second
    if (lastSize <= 0L) {
      return lastSize
    }
    for (attempt in 0 until 6) {
      try {
        Thread.sleep(500L)
      } catch (_: InterruptedException) {
        break
      }
      val currentSize = queryDocumentMetadata(ctx, uri).second
      if (currentSize == lastSize && currentSize > 0L) {
        return currentSize
      }
      lastSize = currentSize
    }
    return lastSize
  }

  private fun mediaUriExists(ctx: Context, uri: Uri): Boolean {
    var cursor: Cursor? = null
    return try {
      cursor = ctx.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)
      cursor != null && cursor.moveToFirst()
    } catch (_: Throwable) {
      false
    } finally {
      cursor?.close()
    }
  }

  private fun buildDeviceProfile(): Map<String, Any> {
    val manufacturer = (Build.MANUFACTURER ?: "android").trim()
    val brand = (Build.BRAND ?: manufacturer).trim()
    val model = (Build.MODEL ?: "").trim()
    val key = "${manufacturer.lowercase(Locale.US)} ${brand.lowercase(Locale.US)}"

    val (suggestedPath, setupHint) = when {
      key.contains("samsung") -> Pair(
        "Recordings/Call",
        "Open Phone app → ⋮ Settings → Record calls → Auto record calls ON. Select 'Recordings/Call' folder for silent auto-cleanup after sync."
      )
      key.contains("xiaomi") || key.contains("redmi") || key.contains("poco") -> Pair(
        "MIUI/sound_recorder/call_rec",
        "Open Phone app → Settings → Call recording → Record calls automatically ON. Select 'MIUI/sound_recorder/call_rec' for silent auto-cleanup."
      )
      key.contains("oppo") || key.contains("realme") || key.contains("oneplus") -> Pair(
        "Music/Recordings/Call Recordings",
        "Open ODialer / Phone → Settings → Call recording → Auto record all calls ON. Select 'Music/Recordings/Call Recordings' for silent auto-cleanup."
      )
      key.contains("vivo") || key.contains("iqoo") -> Pair(
        "Record/Call",
        "Open Phone app → Settings → Call recording → Record all calls automatically ON. Select 'Record/Call' folder for silent auto-cleanup."
      )
      else -> Pair(
        "Recordings/Call",
        "Enable built-in Call Recording in your Phone app settings, then grant Audio access or select your Call Recordings folder for automatic sync & storage cleanup."
      )
    }

    return mapOf(
      "manufacturer" to manufacturer,
      "brand" to brand,
      "model" to model,
      "sdkInt" to Build.VERSION.SDK_INT,
      "suggestedRelativePath" to suggestedPath,
      "setupHint" to setupHint,
      "supportsMediaStoreBatchDelete" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
    )
  }

  private fun scanMediaStoreInternal(
    ctx: Context,
    minModifiedMs: Long,
    maxResults: Int
  ): List<Map<String, Any?>> {
    if (!hasAudioPermission(ctx)) return emptyList()

    val projection = mutableListOf(
      MediaStore.Audio.Media._ID,
      MediaStore.Audio.Media.DISPLAY_NAME,
      MediaStore.Audio.Media.SIZE,
      MediaStore.Audio.Media.DATE_MODIFIED,
      MediaStore.Audio.Media.MIME_TYPE,
      MediaStore.Audio.Media.DURATION
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
    } else {
      @Suppress("DEPRECATION")
      projection.add(MediaStore.Audio.Media.DATA)
    }

    val minModifiedSec = if (minModifiedMs > 0L) minModifiedMs / 1000L else 0L
    val selection = if (minModifiedSec > 0L) "${MediaStore.Audio.Media.DATE_MODIFIED} >= ?" else null
    val selectionArgs = if (minModifiedSec > 0L) arrayOf(minModifiedSec.toString()) else null
    val sortOrder = "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"

    val results = mutableListOf<Map<String, Any?>>()
    val cap = maxResults.coerceIn(1, 200)

    var cursor: Cursor? = null
    try {
      cursor = ctx.contentResolver.query(
        MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
        projection.toTypedArray(),
        selection,
        selectionArgs,
        sortOrder
      ) ?: return emptyList()

      val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
      val nameIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)
      val sizeIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
      val modIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)
      val mimeIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.MIME_TYPE)
      val durIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
      val pathIdx = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
      } else {
        @Suppress("DEPRECATION")
        cursor.getColumnIndex(MediaStore.Audio.Media.DATA)
      }

      while (cursor.moveToNext() && results.size < cap) {
        val id = cursor.getLong(idIdx)
        val name = cursor.getString(nameIdx) ?: continue
        val size = cursor.getLong(sizeIdx)
        if (size < MIN_AUDIO_BYTES || size > MAX_AUDIO_BYTES) continue
        val mime = cursor.getString(mimeIdx)
        if (!isSupportedAudioFile(name, mime)) continue

        val rawPath = if (pathIdx >= 0) cursor.getString(pathIdx) ?: "" else ""
        if (!isCallRecordingMediaPath(rawPath, name)) continue

        val modSec = cursor.getLong(modIdx)
        val modMs = modSec * 1000L
        val durationMs = if (!cursor.isNull(durIdx)) cursor.getLong(durIdx) else null
        val contentUri = ContentUris.withAppendedId(
          MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
          id
        )

        results.add(
          mapOf(
            "uri" to contentUri.toString(),
            "name" to name,
            "size" to size,
            "lastModifiedMs" to modMs,
            "mimeType" to inferMimeType(name, mime),
            "durationMs" to durationMs,
            "relativePath" to rawPath,
            "sourceKind" to "mediastore"
          )
        )
      }
    } finally {
      cursor?.close()
    }
    return results
  }

  private fun scanSafFolderInternal(
    ctx: Context,
    treeUriStr: String,
    minModifiedMs: Long,
    maxResults: Int,
    includeDurations: Boolean
  ): List<Map<String, Any?>> {
    val treeUri = Uri.parse(treeUriStr)
    val root = DocumentFile.fromTreeUri(ctx, treeUri) ?: return emptyList()
    if (!root.exists() || !root.canRead()) return emptyList()

    val collected = mutableListOf<Map<String, Any?>>()
    val cap = maxResults.coerceIn(1, 200)

    fun walk(dir: DocumentFile, depth: Int, prefix: String) {
      if (depth > 2) return
      val children = try {
        dir.listFiles()
      } catch (_: Throwable) {
        return
      }
      for (child in children) {
        val name = child.name ?: continue
        if (name.startsWith(".")) continue
        if (child.isDirectory) {
          walk(child, depth + 1, if (prefix.isEmpty()) name else "$prefix/$name")
          continue
        }
        val size = child.length()
        if (size < MIN_AUDIO_BYTES || size > MAX_AUDIO_BYTES) continue
        val lastMod = child.lastModified()
        if (minModifiedMs > 0L && lastMod > 0L && lastMod < minModifiedMs) continue
        val mime = child.type
        if (!isSupportedAudioFile(name, mime)) continue

        val durationMs = if (includeDurations) queryDurationMs(ctx, child.uri) else null
        collected.add(
          mapOf(
            "uri" to child.uri.toString(),
            "name" to name,
            "size" to size,
            "lastModifiedMs" to lastMod,
            "mimeType" to inferMimeType(name, mime),
            "durationMs" to durationMs,
            "relativePath" to prefix,
            "sourceKind" to "saf"
          )
        )
      }
    }

    walk(root, 0, root.name ?: "")
    collected.sortByDescending { (it["lastModifiedMs"] as? Long) ?: 0L }
    return if (collected.size > cap) collected.subList(0, cap) else collected
  }

  private fun stageRecordingInternal(
    ctx: Context,
    contentUriStr: String,
    targetBaseName: String
  ): Map<String, Any?> {
    val uri = Uri.parse(contentUriStr)
    waitForStableSize(ctx, uri)
    val (displayName, _, rawMime) = queryDocumentMetadata(ctx, uri)
    val ext = extensionOf(displayName).takeIf { it in SUPPORTED_EXTENSIONS } ?: "m4a"
    val safeBase = targetBaseName
      .replace(Regex("[^a-zA-Z0-9_-]"), "_")
      .take(48)
      .ifBlank { "call_rec" }

    val stagingDir = getStagingDir(ctx)
    val outFile = File(stagingDir, "${safeBase}_${UUID.randomUUID().toString().take(8)}.$ext")
    val digest = MessageDigest.getInstance("SHA-256")
    var totalBytes = 0L

    try {
      ctx.contentResolver.openInputStream(uri)?.use { input ->
        FileOutputStream(outFile).use { output ->
          val buffer = ByteArray(64 * 1024)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            totalBytes += read
            if (totalBytes > MAX_AUDIO_BYTES) {
              throw IllegalStateException("Recording file exceeds 30 MB limit.")
            }
            digest.update(buffer, 0, read)
            output.write(buffer, 0, read)
          }
          output.fd.sync()
        }
      } ?: throw IllegalStateException("Unable to read recording audio stream from device.")

      if (totalBytes < MIN_AUDIO_BYTES) {
        throw IllegalStateException("Recording audio file is empty or incomplete.")
      }
    } catch (t: Throwable) {
      try {
        if (outFile.exists()) outFile.delete()
      } catch (_: Throwable) {
      }
      throw t
    }

    val sha256 = digest.digest().joinToString("") { "%02x".format(it) }
    val durationMs = queryFileDurationMs(outFile)
    val mimeType = inferMimeType(displayName, rawMime)

    return mapOf(
      "localPath" to outFile.absolutePath,
      "fileUri" to Uri.fromFile(outFile).toString(),
      "name" to displayName,
      "size" to totalBytes,
      "mimeType" to mimeType,
      "durationMs" to durationMs,
      "sha256" to sha256
    )
  }

  private fun uploadStagedInternal(
    ctx: Context,
    uploadUrl: String,
    bearerToken: String,
    localPath: String,
    originalFilename: String,
    mimeType: String,
    durationSeconds: Int?,
    sourceType: String
  ): Map<String, Any> {
    val file = File(localPath)
    if (!isInsideStagingDir(ctx, file) || !file.isFile) {
      throw IllegalArgumentException("Staged recording file is missing or outside staging storage.")
    }

    val boundary = "----IqraTcsBoundary${UUID.randomUUID().toString().replace("-", "")}"
    val lineEnd = "\r\n"
    val safeFilename = originalFilename
      .replace("\"", "")
      .replace("\r", "")
      .replace("\n", "")
      .ifBlank { file.name }
    val resolvedSourceType = sourceType.ifBlank { "OEM_AUTO_SYNC" }
    val resolvedMimeType = mimeType.ifBlank { "audio/mp4" }

    val prefixBuilder = StringBuilder().apply {
      fun appendField(name: String, value: String) {
        append("--").append(boundary).append(lineEnd)
        append("Content-Disposition: form-data; name=\"").append(name).append("\"").append(lineEnd)
        append(lineEnd)
        append(value).append(lineEnd)
      }

      appendField("original_filename", safeFilename)
      appendField("source_type", resolvedSourceType)
      if (durationSeconds != null && durationSeconds >= 0) {
        appendField("duration_seconds", durationSeconds.toString())
      }

      append("--").append(boundary).append(lineEnd)
      append("Content-Disposition: form-data; name=\"recording\"; filename=\"")
        .append(safeFilename)
        .append("\"")
        .append(lineEnd)
      append("Content-Type: ").append(resolvedMimeType).append(lineEnd)
      append(lineEnd)
    }

    val prefixBytes = prefixBuilder.toString().toByteArray(Charsets.UTF_8)
    val suffixBytes = "$lineEnd--$boundary--$lineEnd".toByteArray(Charsets.UTF_8)
    val fileLength = file.length()
    val totalContentLength = prefixBytes.size.toLong() + fileLength + suffixBytes.size.toLong()

    val url = URL(uploadUrl)
    val conn = (url.openConnection() as HttpURLConnection).apply {
      requestMethod = "POST"
      connectTimeout = CONNECT_TIMEOUT_MS
      readTimeout = READ_TIMEOUT_MS
      doInput = true
      doOutput = true
      useCaches = false
      // Always use fixed-length streaming so exact Content-Length is sent to WSGI/Django
      // while still streaming file bytes in 64 KB chunks with zero heap bloat.
      setFixedLengthStreamingMode(totalContentLength)
      setRequestProperty("Accept", "application/json")
      setRequestProperty("Authorization", "Bearer $bearerToken")
      setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
      setRequestProperty("Cache-Control", "no-cache, no-store")
    }

    try {
      DataOutputStream(BufferedOutputStream(conn.outputStream, 64 * 1024)).use { out ->
        out.write(prefixBytes)
        FileInputStream(file).use { input ->
          val buffer = ByteArray(64 * 1024)
          var remaining = fileLength
          while (remaining > 0L) {
            val toRead = minOf(buffer.size.toLong(), remaining).toInt()
            val read = input.read(buffer, 0, toRead)
            if (read <= 0) break
            out.write(buffer, 0, read)
            remaining -= read
          }
        }
        out.write(suffixBytes)
        out.flush()
      }

      val statusCode = conn.responseCode
      val stream = if (statusCode in 200..299) conn.inputStream else conn.errorStream
      val responseBody = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
      return mapOf(
        "statusCode" to statusCode,
        "body" to responseBody
      )
    } finally {
      conn.disconnect()
    }
  }

  private fun deleteSourceRecordingInternal(ctx: Context, contentUriStr: String): Map<String, Any> {
    if (contentUriStr.isBlank()) {
      return mapOf(
        "deleted" to false,
        "method" to "invalid",
        "requiresUserConfirmation" to false,
        "alreadyMissing" to false
      )
    }
    val uri = Uri.parse(contentUriStr)

    // 1. SAF Document URI (silent deletion when persisted folder has WRITE grant)
    val isSaf = DocumentsContract.isDocumentUri(ctx, uri) ||
      (uri.authority?.contains("documents", ignoreCase = true) == true)
    if (isSaf) {
      return try {
        val doc = DocumentFile.fromSingleUri(ctx, uri)
        if (doc != null && !doc.exists()) {
          return mapOf(
            "deleted" to true,
            "method" to "saf",
            "requiresUserConfirmation" to false,
            "alreadyMissing" to true
          )
        }
        val deleted = DocumentsContract.deleteDocument(ctx.contentResolver, uri) ||
          (doc?.delete() == true)
        mapOf(
          "deleted" to deleted,
          "method" to "saf",
          "requiresUserConfirmation" to false,
          "alreadyMissing" to false
        )
      } catch (_: SecurityException) {
        mapOf(
          "deleted" to false,
          "method" to "saf_no_write",
          "requiresUserConfirmation" to true,
          "alreadyMissing" to false
        )
      } catch (_: Throwable) {
        mapOf(
          "deleted" to false,
          "method" to "saf_error",
          "requiresUserConfirmation" to false,
          "alreadyMissing" to false
        )
      }
    }

    // 2. MediaStore Audio URI
    if (!mediaUriExists(ctx, uri)) {
      return mapOf(
        "deleted" to true,
        "method" to "mediastore",
        "requiresUserConfirmation" to false,
        "alreadyMissing" to true
      )
    }
    return try {
      val rows = ctx.contentResolver.delete(uri, null, null)
      val deleted = rows > 0 || !mediaUriExists(ctx, uri)
      mapOf(
        "deleted" to deleted,
        "method" to "mediastore",
        "requiresUserConfirmation" to !deleted,
        "alreadyMissing" to false
      )
    } catch (_: RecoverableSecurityException) {
      mapOf(
        "deleted" to false,
        "method" to "mediastore_requires_confirmation",
        "requiresUserConfirmation" to true,
        "alreadyMissing" to false
      )
    } catch (_: SecurityException) {
      mapOf(
        "deleted" to false,
        "method" to "mediastore_requires_confirmation",
        "requiresUserConfirmation" to true,
        "alreadyMissing" to false
      )
    } catch (_: Throwable) {
      mapOf(
        "deleted" to false,
        "method" to "mediastore_error",
        "requiresUserConfirmation" to false,
        "alreadyMissing" to false
      )
    }
  }

  private fun getPlaybackCacheDir(ctx: Context): File {
    val dir = File(ctx.cacheDir, PLAYBACK_CACHE_DIR_NAME)
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir
  }

  private fun clearPlaybackCacheFiles(ctx: Context) {
    try {
      val dir = File(ctx.cacheDir, PLAYBACK_CACHE_DIR_NAME)
      if (dir.exists()) {
        dir.listFiles()?.forEach { file ->
          try {
            file.delete()
          } catch (_: Throwable) {
          }
        }
      }
    } catch (_: Throwable) {
    }
  }

  private fun inferExtensionFromContentType(contentType: String?): String {
    val clean = contentType?.substringBefore(';')?.trim()?.lowercase(Locale.US) ?: ""
    return when {
      clean.contains("mpeg") || clean.contains("mp3") -> ".mp3"
      clean.contains("wav") -> ".wav"
      clean.contains("amr-wb") -> ".awb"
      clean.contains("amr") -> ".amr"
      clean.contains("3gpp") -> ".3gp"
      clean.contains("ogg") || clean.contains("opus") -> ".ogg"
      clean.contains("aac") -> ".aac"
      clean.contains("webm") -> ".webm"
      else -> ".m4a"
    }
  }

  private fun requestTransientAudioFocus(ctx: Context) {
    try {
      val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
          .setAudioAttributes(attrs)
          .setOnAudioFocusChangeListener(audioFocusChangeListener)
          .build()
        audioFocusRequest = req
        audioManager.requestAudioFocus(req)
      } else {
        @Suppress("DEPRECATION")
        audioManager.requestAudioFocus(
          audioFocusChangeListener,
          AudioManager.STREAM_MUSIC,
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
        )
      }
    } catch (_: Throwable) {
    }
  }

  private fun abandonTransientAudioFocus(ctx: Context) {
    try {
      val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        audioFocusRequest = null
      } else {
        @Suppress("DEPRECATION")
        audioManager.abandonAudioFocus(audioFocusChangeListener)
      }
    } catch (_: Throwable) {
    }
  }

  private fun buildPlaybackStateMapLocked(): Map<String, Any?> {
    val player = mediaPlayer
    val playing = try {
      player?.isPlaying == true
    } catch (_: Throwable) {
      false
    }
    val rawPos = try {
      if (player != null) player.currentPosition.coerceAtLeast(0) else 0
    } catch (_: Throwable) {
      0
    }
    val duration = try {
      val d = player?.duration ?: activePlaybackDurationMs
      if (d > 0) d else activePlaybackDurationMs
    } catch (_: Throwable) {
      activePlaybackDurationMs
    }
    val pos = if (activePlaybackDidFinish && duration > 0) duration else rawPos.coerceAtMost(
      if (duration > 0) duration else Int.MAX_VALUE
    )
    return mapOf(
      "active" to (player != null || activePlaybackBuffering),
      "callId" to activePlaybackCallId,
      "isPlaying" to playing,
      "isBuffering" to activePlaybackBuffering,
      "positionMs" to pos,
      "durationMs" to duration,
      "playbackRate" to activePlaybackRate.toDouble(),
      "didJustFinish" to activePlaybackDidFinish
    )
  }

  private fun releasePlayerAndWipeCacheLocked(ctx: Context) {
    try {
      mediaPlayer?.let { player ->
        try {
          if (player.isPlaying) {
            player.stop()
          }
        } catch (_: Throwable) {
        }
        try {
          player.reset()
        } catch (_: Throwable) {
        }
        try {
          player.release()
        } catch (_: Throwable) {
        }
      }
    } finally {
      mediaPlayer = null
      activePlaybackCallId = null
      activePlaybackDurationMs = 0
      activePlaybackRate = 1.0f
      activePlaybackDidFinish = false
      activePlaybackBuffering = false
      try {
        activePlaybackFile?.delete()
      } catch (_: Throwable) {
      }
      activePlaybackFile = null
      abandonTransientAudioFocus(ctx)
      clearPlaybackCacheFiles(ctx)
    }
  }

  private fun startPlaybackInternal(
    ctx: Context,
    callId: Int,
    streamUrl: String,
    bearerToken: String,
    generation: Int
  ): Map<String, Any?> {
    synchronized(playbackLock) {
      if (playbackGeneration.get() != generation) {
        return mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "Playback cancelled.")
      }
      releasePlayerAndWipeCacheLocked(ctx)
      activePlaybackCallId = callId
      activePlaybackBuffering = true
    }

    var conn: HttpURLConnection? = null
    var tempFile: File? = null
    try {
      val url = URL(streamUrl)
      conn = (url.openConnection() as HttpURLConnection).apply {
        requestMethod = "GET"
        connectTimeout = CONNECT_TIMEOUT_MS
        readTimeout = READ_TIMEOUT_MS
        useCaches = false
        instanceFollowRedirects = true
        setRequestProperty("Authorization", "Bearer $bearerToken")
        setRequestProperty("Accept", "audio/*, */*")
        setRequestProperty("Cache-Control", "no-store")
      }

      val statusCode = conn.responseCode
      if (statusCode != HttpURLConnection.HTTP_OK && statusCode != HttpURLConnection.HTTP_PARTIAL) {
        val errText = try {
          conn.errorStream?.bufferedReader()?.use { it.readText() }?.take(300) ?: ""
        } catch (_: Throwable) {
          ""
        }
        synchronized(playbackLock) {
          if (playbackGeneration.get() == generation) {
            releasePlayerAndWipeCacheLocked(ctx)
          }
        }
        return mapOf(
          "ok" to false,
          "statusCode" to statusCode,
          "cancelled" to false,
          "error" to (errText.ifBlank { "Server returned HTTP $statusCode while loading call recording." })
        )
      }

      val ext = inferExtensionFromContentType(conn.contentType)
      val cacheDir = getPlaybackCacheDir(ctx)
      val target = File(cacheDir, "stream_${generation}_${callId}$ext")
      tempFile = target

      var totalBytes = 0L
      conn.inputStream.use { input ->
        BufferedOutputStream(FileOutputStream(target)).use { output ->
          val buffer = ByteArray(16 * 1024)
          while (true) {
            if (playbackGeneration.get() != generation) {
              throw InterruptedException("Playback superseded")
            }
            val read = input.read(buffer)
            if (read <= 0) break
            totalBytes += read
            if (totalBytes > MAX_AUDIO_BYTES) {
              throw IllegalStateException("Call recording exceeds maximum playable size.")
            }
            output.write(buffer, 0, read)
          }
          output.flush()
        }
      }

      if (totalBytes < MIN_AUDIO_BYTES) {
        throw IllegalStateException("Call recording audio stream was empty.")
      }

      if (playbackGeneration.get() != generation) {
        target.delete()
        return mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "Playback cancelled.")
      }

      val player = MediaPlayer().apply {
        setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        )
        setDataSource(target.absolutePath)
        prepare()
      }

      player.setOnCompletionListener {
        synchronized(playbackLock) {
          if (mediaPlayer === player) {
            activePlaybackDidFinish = true
            abandonTransientAudioFocus(ctx)
          }
        }
      }

      player.setOnErrorListener { _, _, _ ->
        synchronized(playbackLock) {
          if (mediaPlayer === player) {
            releasePlayerAndWipeCacheLocked(ctx)
          }
        }
        true
      }

      synchronized(playbackLock) {
        if (playbackGeneration.get() != generation) {
          try {
            player.release()
          } catch (_: Throwable) {
          }
          target.delete()
          return mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "Playback cancelled.")
        }

        requestTransientAudioFocus(ctx)
        mediaPlayer = player
        activePlaybackCallId = callId
        activePlaybackFile = target
        activePlaybackDurationMs = player.duration.coerceAtLeast(0)
        activePlaybackRate = 1.0f
        activePlaybackDidFinish = false
        activePlaybackBuffering = false
        player.start()

        val state = buildPlaybackStateMapLocked()
        return mapOf(
          "ok" to true,
          "statusCode" to statusCode,
          "cancelled" to false,
          "error" to null
        ) + state
      }
    } catch (_: InterruptedException) {
      try {
        tempFile?.delete()
      } catch (_: Throwable) {
      }
      return mapOf("ok" to false, "statusCode" to 0, "cancelled" to true, "error" to "Playback cancelled.")
    } catch (t: Throwable) {
      try {
        tempFile?.delete()
      } catch (_: Throwable) {
      }
      synchronized(playbackLock) {
        if (playbackGeneration.get() == generation) {
          releasePlayerAndWipeCacheLocked(ctx)
        }
      }
      return mapOf(
        "ok" to false,
        "statusCode" to 0,
        "cancelled" to false,
        "error" to (t.message ?: "Unable to stream call recording.")
      )
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("RecordingSync")

    AsyncFunction("hasAudioReadPermission") {
      hasAudioPermission(requireContext())
    }

    AsyncFunction("getRequiredAudioPermissionName") {
      getRequiredAudioPermission()
    }

    AsyncFunction("getDeviceRecordingProfile") {
      buildDeviceProfile()
    }

    AsyncFunction("checkFolderAccess") { treeUriStr: String ->
      val ctx = requireContext()
      if (treeUriStr.isBlank()) {
        return@AsyncFunction mapOf("granted" to false, "writable" to false)
      }
      val uri = Uri.parse(treeUriStr)
      val persisted = ctx.contentResolver.persistedUriPermissions.firstOrNull {
        it.uri == uri
      }
      if (persisted == null || !persisted.isReadPermission) {
        return@AsyncFunction mapOf("granted" to false, "writable" to false)
      }
      val doc = try {
        DocumentFile.fromTreeUri(ctx, uri)
      } catch (_: Throwable) {
        null
      }
      val accessible = doc != null && doc.exists() && doc.canRead()
      mapOf(
        "granted" to accessible,
        "writable" to (accessible && persisted.isWritePermission && doc!!.canWrite())
      )
    }

    AsyncFunction("scanMediaStoreCallRecordings") { minModifiedMs: Double, maxResults: Int, promise: Promise ->
      val ctx = requireContext()
      ioExecutor.execute {
        try {
          promise.resolve(scanMediaStoreInternal(ctx, minModifiedMs.toLong(), maxResults))
        } catch (t: Throwable) {
          promise.reject("SCAN_MEDIASTORE_ERROR", t.message ?: "Failed scanning MediaStore.", t)
        }
      }
    }

    AsyncFunction("scanRecordingFolder") { treeUriStr: String, minModifiedMs: Double, maxResults: Int, includeDurations: Boolean, promise: Promise ->
      val ctx = requireContext()
      ioExecutor.execute {
        try {
          promise.resolve(
            scanSafFolderInternal(ctx, treeUriStr, minModifiedMs.toLong(), maxResults, includeDurations)
          )
        } catch (t: Throwable) {
          promise.reject("SCAN_FOLDER_ERROR", t.message ?: "Failed scanning recording folder.", t)
        }
      }
    }

    AsyncFunction("pickRecordingFolder") { initialRelativePath: String?, promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "Cannot open folder picker without an active screen.", null)
        return@AsyncFunction
      }
      if (pendingFolderPromise != null) {
        promise.reject("PICKER_BUSY", "Folder picker is already open.", null)
        return@AsyncFunction
      }
      pendingFolderPromise = promise
      try {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
          addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or
              Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
              Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
              Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
          )
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !initialRelativePath.isNullOrBlank()) {
            val clean = initialRelativePath.trim().trim('/')
            val initialUri = DocumentsContract.buildDocumentUri(
              "com.android.externalstorage.documents",
              "primary:$clean"
            )
            putExtra(DocumentsContract.EXTRA_INITIAL_URI, initialUri)
          }
        }
        activity.startActivityForResult(intent, REQUEST_CODE_PICK_FOLDER)
      } catch (t: Throwable) {
        pendingFolderPromise = null
        promise.reject("PICK_FOLDER_ERROR", t.message ?: "Unable to launch folder picker.", t)
      }
    }

    AsyncFunction("pickAudioFile") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "Cannot open audio picker without an active screen.", null)
        return@AsyncFunction
      }
      if (pendingAudioPromise != null) {
        promise.reject("PICKER_BUSY", "Audio picker is already open.", null)
        return@AsyncFunction
      }
      pendingAudioPromise = promise
      try {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
          addCategory(Intent.CATEGORY_OPENABLE)
          type = "audio/*"
          putExtra(
            Intent.EXTRA_MIME_TYPES,
            arrayOf(
              "audio/*",
              "audio/mp4",
              "audio/mpeg",
              "audio/amr",
              "audio/3gpp",
              "audio/wav",
              "audio/ogg",
              "video/3gpp"
            )
          )
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        }
        activity.startActivityForResult(intent, REQUEST_CODE_PICK_AUDIO)
      } catch (t: Throwable) {
        pendingAudioPromise = null
        promise.reject("PICK_AUDIO_ERROR", t.message ?: "Unable to launch audio picker.", t)
      }
    }

    AsyncFunction("stageRecordingFile") { contentUriStr: String, targetBaseName: String, promise: Promise ->
      val ctx = requireContext()
      ioExecutor.execute {
        try {
          promise.resolve(stageRecordingInternal(ctx, contentUriStr, targetBaseName))
        } catch (t: Throwable) {
          promise.reject("STAGE_ERROR", t.message ?: "Unable to stage call recording.", t)
        }
      }
    }

    AsyncFunction("uploadStagedRecording") { options: Map<String, Any?>, promise: Promise ->
      val ctx = requireContext()
      val uploadUrl = (options["uploadUrl"] as? String).orEmpty()
      val bearerToken = (options["bearerToken"] as? String).orEmpty()
      val localPath = (options["localPath"] as? String).orEmpty()
      val originalFilename = (options["originalFilename"] as? String).orEmpty()
      val mimeType = (options["mimeType"] as? String).orEmpty()
      val rawDuration = options["durationSeconds"]
      val durationSeconds: Int? = when (rawDuration) {
        is Number -> rawDuration.toInt().takeIf { it >= 0 }
        else -> null
      }
      val sourceType = (options["sourceType"] as? String).orEmpty()

      if (uploadUrl.isBlank() || bearerToken.isBlank() || localPath.isBlank()) {
        promise.reject("INVALID_ARGS", "uploadUrl, bearerToken, and localPath are required.", null)
        return@AsyncFunction
      }

      ioExecutor.execute {
        try {
          promise.resolve(
            uploadStagedInternal(
              ctx,
              uploadUrl,
              bearerToken,
              localPath,
              originalFilename,
              mimeType,
              durationSeconds,
              sourceType
            )
          )
        } catch (t: Throwable) {
          promise.reject("UPLOAD_ERROR", t.message ?: "Failed uploading call recording.", t)
        }
      }
    }

    AsyncFunction("deleteStagedFile") { localPath: String ->
      val ctx = requireContext()
      if (localPath.isBlank()) return@AsyncFunction false
      val file = File(localPath)
      if (!isInsideStagingDir(ctx, file)) return@AsyncFunction false
      if (!file.exists()) return@AsyncFunction true
      file.delete()
    }

    AsyncFunction("cleanupOrphanedStagedFiles") { maxAgeMinutes: Int ->
      val ctx = requireContext()
      val dir = getStagingDir(ctx)
      val cutoffMs = System.currentTimeMillis() - (maxAgeMinutes.coerceAtLeast(1) * 60_000L)
      var deleted = 0
      dir.listFiles()?.forEach { f ->
        if (f.isFile && f.lastModified() < cutoffMs) {
          if (f.delete()) deleted++
        }
      }
      synchronized(playbackLock) {
        if (mediaPlayer == null && !activePlaybackBuffering) {
          clearPlaybackCacheFiles(ctx)
        }
      }
      deleted
    }

    AsyncFunction("startRecordingPlayback") { options: Map<String, Any?>, promise: Promise ->
      val ctx = requireContext()
      val callId = (options["callId"] as? Number)?.toInt() ?: 0
      val streamUrl = (options["streamUrl"] as? String).orEmpty().trim()
      val bearerToken = (options["bearerToken"] as? String).orEmpty().trim()
      if (callId <= 0 || streamUrl.isBlank() || bearerToken.isBlank()) {
        promise.reject("INVALID_ARGS", "callId, streamUrl, and bearerToken are required.", null)
        return@AsyncFunction
      }
      val gen = playbackGeneration.incrementAndGet()
      playbackExecutor.execute {
        try {
          promise.resolve(startPlaybackInternal(ctx, callId, streamUrl, bearerToken, gen))
        } catch (t: Throwable) {
          promise.reject("PLAYBACK_START_ERROR", t.message ?: "Unable to play call recording.", t)
        }
      }
    }

    AsyncFunction("pauseRecordingPlayback") {
      val ctx = requireContext()
      synchronized(playbackLock) {
        try {
          if (mediaPlayer?.isPlaying == true) {
            mediaPlayer?.pause()
          }
          abandonTransientAudioFocus(ctx)
        } catch (_: Throwable) {
        }
        buildPlaybackStateMapLocked()
      }
    }

    AsyncFunction("resumeRecordingPlayback") {
      val ctx = requireContext()
      synchronized(playbackLock) {
        val player = mediaPlayer
        if (player != null) {
          try {
            if (activePlaybackDidFinish) {
              player.seekTo(0)
              activePlaybackDidFinish = false
            }
            requestTransientAudioFocus(ctx)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && activePlaybackRate != 1.0f) {
              val params: PlaybackParams = player.playbackParams
              params.speed = activePlaybackRate
              player.playbackParams = params
            }
            if (!player.isPlaying) {
              player.start()
            }
          } catch (_: Throwable) {
          }
        }
        buildPlaybackStateMapLocked()
      }
    }

    AsyncFunction("seekRecordingPlayback") { positionMs: Int ->
      synchronized(playbackLock) {
        val player = mediaPlayer
        if (player != null) {
          try {
            val dur = player.duration.coerceAtLeast(0)
            val clamped = positionMs.coerceIn(0, if (dur > 0) dur else Int.MAX_VALUE)
            player.seekTo(clamped)
            if (dur <= 0 || clamped < dur) {
              activePlaybackDidFinish = false
            }
          } catch (_: Throwable) {
          }
        }
        buildPlaybackStateMapLocked()
      }
    }

    AsyncFunction("setRecordingPlaybackRate") { rate: Double ->
      synchronized(playbackLock) {
        val clamped = rate.toFloat().coerceIn(0.5f, 2.0f)
        activePlaybackRate = clamped
        val player = mediaPlayer
        if (player != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
          try {
            val wasPlaying = player.isPlaying
            val params: PlaybackParams = player.playbackParams
            params.speed = clamped
            player.playbackParams = params
            if (!wasPlaying && player.isPlaying) {
              player.pause()
            }
          } catch (_: Throwable) {
          }
        }
        buildPlaybackStateMapLocked()
      }
    }

    AsyncFunction("getRecordingPlaybackState") {
      synchronized(playbackLock) {
        buildPlaybackStateMapLocked()
      }
    }

    AsyncFunction("stopRecordingPlayback") {
      val ctx = requireContext()
      playbackGeneration.incrementAndGet()
      synchronized(playbackLock) {
        releasePlayerAndWipeCacheLocked(ctx)
      }
      true
    }

    AsyncFunction("deleteSourceRecording") { contentUriStr: String, promise: Promise ->
      val ctx = requireContext()
      ioExecutor.execute {
        try {
          promise.resolve(deleteSourceRecordingInternal(ctx, contentUriStr))
        } catch (t: Throwable) {
          promise.reject("DELETE_SOURCE_ERROR", t.message ?: "Unable to delete source recording.", t)
        }
      }
    }

    AsyncFunction("requestBatchDeleteMediaStoreRecordings") { uriStrings: List<String>, promise: Promise ->
      val ctx = requireContext()
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        var deletedCount = 0
        for (raw in uriStrings) {
          val res = deleteSourceRecordingInternal(ctx, raw)
          if (res["deleted"] == true) deletedCount++
        }
        promise.resolve(
          mapOf(
            "deletedCount" to deletedCount,
            "cancelled" to false,
            "supported" to true
          )
        )
        return@AsyncFunction
      }

      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject("NO_ACTIVITY", "Cannot open storage cleanup confirmation right now.", null)
        return@AsyncFunction
      }
      if (pendingBatchDeletePromise != null) {
        promise.reject("DELETE_BUSY", "A storage cleanup prompt is already open.", null)
        return@AsyncFunction
      }

      val validUris = uriStrings
        .mapNotNull { runCatching { Uri.parse(it) }.getOrNull() }
        .filter { it.scheme == "content" && it.authority == MediaStore.AUTHORITY && mediaUriExists(ctx, it) }

      if (validUris.isEmpty()) {
        promise.resolve(
          mapOf(
            "deletedCount" to 0,
            "cancelled" to false,
            "supported" to true
          )
        )
        return@AsyncFunction
      }

      pendingBatchDeletePromise = promise
      pendingBatchDeleteCount = validUris.size
      try {
        val pendingIntent = MediaStore.createDeleteRequest(ctx.contentResolver, validUris)
        activity.startIntentSenderForResult(
          pendingIntent.intentSender,
          REQUEST_CODE_BATCH_DELETE_MEDIA,
          null,
          0,
          0,
          0
        )
      } catch (t: Throwable) {
        pendingBatchDeletePromise = null
        pendingBatchDeleteCount = 0
        promise.reject("BATCH_DELETE_ERROR", t.message ?: "Unable to launch Android storage cleanup.", t)
      }
    }

    AsyncFunction("openCallRecordingSettings") {
      val ctx = requireContext()
      val intents = listOf(
        Intent().setComponent(
          ComponentName(
            "com.samsung.android.app.telephonyui",
            "com.samsung.android.app.telephonyui.callsettings.CallRecordSettingActivity"
          )
        ),
        Intent(Intent.ACTION_DIAL),
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null))
      )
      for (intent in intents) {
        try {
          intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          if (intent.resolveActivity(ctx.packageManager) != null) {
            ctx.startActivity(intent)
            return@AsyncFunction true
          }
        } catch (_: Throwable) {
        }
      }
      false
    }

    OnActivityResult { _, payload ->
      when (payload.requestCode) {
        REQUEST_CODE_PICK_FOLDER -> {
          val promise = pendingFolderPromise ?: return@OnActivityResult
          pendingFolderPromise = null
          if (payload.resultCode != Activity.RESULT_OK) {
            promise.resolve(
              mapOf("cancelled" to true, "uri" to null, "displayName" to null, "writable" to false)
            )
            return@OnActivityResult
          }
          val treeUri = payload.data?.data
          if (treeUri == null) {
            promise.resolve(
              mapOf("cancelled" to true, "uri" to null, "displayName" to null, "writable" to false)
            )
            return@OnActivityResult
          }
          val ctx = requireContext()
          var writable = false
          try {
            ctx.contentResolver.takePersistableUriPermission(
              treeUri,
              Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
            writable = true
          } catch (_: Throwable) {
            try {
              ctx.contentResolver.takePersistableUriPermission(
                treeUri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
              )
            } catch (_: Throwable) {
            }
          }
          val doc = DocumentFile.fromTreeUri(ctx, treeUri)
          promise.resolve(
            mapOf(
              "cancelled" to false,
              "uri" to treeUri.toString(),
              "displayName" to (doc?.name ?: treeUri.lastPathSegment ?: "Call Recordings"),
              "writable" to (writable && doc?.canWrite() == true)
            )
          )
        }

        REQUEST_CODE_PICK_AUDIO -> {
          val promise = pendingAudioPromise ?: return@OnActivityResult
          pendingAudioPromise = null
          if (payload.resultCode != Activity.RESULT_OK) {
            promise.resolve(mapOf("cancelled" to true, "uri" to null, "name" to null, "size" to 0L))
            return@OnActivityResult
          }
          val audioUri = payload.data?.data
          if (audioUri == null) {
            promise.resolve(mapOf("cancelled" to true, "uri" to null, "name" to null, "size" to 0L))
            return@OnActivityResult
          }
          val ctx = requireContext()
          val (name, size, mime) = queryDocumentMetadata(ctx, audioUri)
          promise.resolve(
            mapOf(
              "cancelled" to false,
              "uri" to audioUri.toString(),
              "name" to name,
              "size" to size,
              "mimeType" to inferMimeType(name, mime)
            )
          )
        }

        REQUEST_CODE_BATCH_DELETE_MEDIA -> {
          val promise = pendingBatchDeletePromise ?: return@OnActivityResult
          val expectedCount = pendingBatchDeleteCount
          pendingBatchDeletePromise = null
          pendingBatchDeleteCount = 0
          val approved = payload.resultCode == Activity.RESULT_OK
          promise.resolve(
            mapOf(
              "deletedCount" to if (approved) expectedCount else 0,
              "cancelled" to !approved,
              "supported" to true
            )
          )
        }
      }
    }

    OnDestroy {
      playbackGeneration.incrementAndGet()
      appContext.reactContext?.let { ctx ->
        synchronized(playbackLock) {
          releasePlayerAndWipeCacheLocked(ctx)
        }
      }
      pendingFolderPromise?.reject("DESTROYED", "Activity closed before folder picker finished.", null)
      pendingFolderPromise = null
      pendingAudioPromise?.reject("DESTROYED", "Activity closed before audio picker finished.", null)
      pendingAudioPromise = null
      pendingBatchDeletePromise?.reject("DESTROYED", "Activity closed before delete prompt finished.", null)
      pendingBatchDeletePromise = null
      pendingBatchDeleteCount = 0
    }
  }
}
