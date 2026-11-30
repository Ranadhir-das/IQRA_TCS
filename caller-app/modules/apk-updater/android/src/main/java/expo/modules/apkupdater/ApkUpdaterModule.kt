package expo.modules.apkupdater

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class ApkFileProvider : FileProvider()

class ApkUpdaterModule : Module() {

  companion object {
    private const val UPDATE_CACHE_DIR = "apk-updates"
    private const val PARTIAL_FILENAME = "iqra-tcs-download.part.apk"
    private const val PROGRESS_EMIT_INTERVAL_MS = 100L
    private const val CONNECT_TIMEOUT_MS = 20_000
    private const val READ_TIMEOUT_MS = 60_000
    private const val MAX_REDIRECTS = 3
  }

  private val downloadExecutor = Executors.newSingleThreadExecutor()
  private val cancelRequested = AtomicBoolean(false)

  private fun requireContext(): Context {
    return appContext.reactContext
      ?: throw IllegalStateException("IQRA TCS context is not ready. Please try again.")
  }

  private fun isDebuggable(ctx: Context): Boolean {
    return (ctx.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
  }

  @Suppress("DEPRECATION")
  private fun versionCodeOf(info: PackageInfo): Long {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      info.longVersionCode
    } else {
      info.versionCode.toLong()
    }
  }

  private fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256")
    return digest.digest(bytes).joinToString("") { "%02x".format(it) }
  }

  private fun calculateFileSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    FileInputStream(file).use { fis ->
      val buffer = ByteArray(32768)
      var read: Int
      while (fis.read(buffer).also { read = it } != -1) {
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  @Suppress("DEPRECATION")
  private fun extractSigningCertDigests(pm: PackageManager, archivePath: String? = null, packageName: String? = null): Set<String> {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val info = if (archivePath != null) {
          pm.getPackageArchiveInfo(archivePath, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
          pm.getPackageInfo(packageName!!, PackageManager.GET_SIGNING_CERTIFICATES)
        } ?: return emptySet()
        val signingInfo = info.signingInfo ?: return emptySet()
        val sigs = if (signingInfo.hasMultipleSigners()) {
          signingInfo.apkContentsSigners
        } else {
          signingInfo.signingCertificateHistory
        }
        sigs?.map { sha256Hex(it.toByteArray()) }?.toSet() ?: emptySet()
      } else {
        val info = if (archivePath != null) {
          pm.getPackageArchiveInfo(archivePath, PackageManager.GET_SIGNATURES)
        } else {
          pm.getPackageInfo(packageName!!, PackageManager.GET_SIGNATURES)
        } ?: return emptySet()
        info.signatures?.map { sha256Hex(it.toByteArray()) }?.toSet() ?: emptySet()
      }
    } catch (_: Exception) {
      emptySet()
    }
  }

  private fun updateCacheDir(ctx: Context): File {
    val dir = File(ctx.cacheDir, UPDATE_CACHE_DIR)
    if (!dir.exists()) {
      dir.mkdirs()
    }
    return dir.canonicalFile
  }

  private fun targetApkFile(ctx: Context, versionCode: Long): File {
    return File(updateCacheDir(ctx), "iqra-tcs-v$versionCode.apk")
  }

  private fun validateApkFile(
    ctx: Context,
    candidate: File,
    expectedVersionCode: Long,
    expectedSha256: String?,
    precomputedSha256: String? = null
  ): File {
    val cacheRoot = updateCacheDir(ctx)
    val canonical = candidate.canonicalFile
    require(canonical.parentFile == cacheRoot) {
      "APK file must reside inside the private update cache."
    }
    require(canonical.isFile && canonical.length() > 1024L) {
      "Downloaded update package is missing or incomplete. Please download again."
    }

    if (!expectedSha256.isNullOrBlank()) {
      val actualSha = precomputedSha256 ?: calculateFileSha256(canonical)
      require(actualSha.equals(expectedSha256.trim(), ignoreCase = true)) {
        "APK security checksum verification failed. Please retry the download."
      }
    }

    val pm = ctx.packageManager
    @Suppress("DEPRECATION")
    val archiveInfo = pm.getPackageArchiveInfo(canonical.path, 0)
      ?: throw IllegalArgumentException("The downloaded file is not a valid Android APK package.")
    @Suppress("DEPRECATION")
    val installedInfo = pm.getPackageInfo(ctx.packageName, 0)

    require(archiveInfo.packageName == ctx.packageName) {
      "Package ID mismatch: this APK does not belong to IQRA TCS."
    }

    val archiveCode = versionCodeOf(archiveInfo)
    val installedCode = versionCodeOf(installedInfo)
    require(archiveCode == expectedVersionCode && archiveCode > installedCode) {
      "APK build version ($archiveCode) does not match expected update ($expectedVersionCode)."
    }

    val installedCerts = extractSigningCertDigests(pm, packageName = ctx.packageName)
    val archiveCerts = extractSigningCertDigests(pm, archivePath = canonical.path)
    if (installedCerts.isNotEmpty() && archiveCerts.isNotEmpty()) {
      require(installedCerts.intersect(archiveCerts).isNotEmpty()) {
        "APK signing certificate does not match the installed IQRA TCS app."
      }
    }

    return canonical
  }

  private fun emitProgress(bytesWritten: Long, totalBytes: Long) {
    val progress = if (totalBytes > 0L) {
      (bytesWritten.toDouble() / totalBytes.toDouble()).coerceIn(0.0, 1.0)
    } else {
      -1.0
    }
    try {
      sendEvent(
        "onDownloadProgress",
        mapOf(
          "bytesWritten" to bytesWritten.toDouble(),
          "totalBytes" to totalBytes.toDouble(),
          "progress" to progress
        )
      )
    } catch (_: Exception) {
      // Ignore if React instance is tearing down
    }
  }

  override fun definition() = ModuleDefinition {
    Name("ApkUpdater")

    Events("onDownloadProgress")

    OnDestroy {
      cancelRequested.set(true)
    }

    AsyncFunction("getInstalledAppInfo") {
      val ctx = requireContext()
      val pm = ctx.packageManager
      @Suppress("DEPRECATION")
      val info = pm.getPackageInfo(ctx.packageName, 0)
      val canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || pm.canRequestPackageInstalls()
      mapOf(
        "version" to (info.versionName ?: "1.0.0"),
        "versionCode" to versionCodeOf(info).toDouble(),
        "packageName" to ctx.packageName,
        "canInstallPackages" to canInstall
      )
    }

    AsyncFunction("canRequestPackageInstalls") {
      val ctx = requireContext()
      Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ctx.packageManager.canRequestPackageInstalls()
    }

    AsyncFunction("getCachedValidApk") { expectedCode: Double, expectedSha256: String? ->
      val ctx = requireContext()
      val codeLong = expectedCode.toLong()
      val target = targetApkFile(ctx, codeLong)
      if (!target.isFile || target.length() <= 1024L) {
        mapOf("valid" to false)
      } else {
        try {
          val validated = validateApkFile(ctx, target, codeLong, expectedSha256)
          mapOf(
            "valid" to true,
            "filePath" to validated.path,
            "fileSizeBytes" to validated.length().toDouble()
          )
        } catch (_: Exception) {
          target.delete()
          mapOf("valid" to false)
        }
      }
    }

    AsyncFunction("cancelDownload") {
      cancelRequested.set(true)
    }

    AsyncFunction("downloadAndVerifyApk") {
      downloadUrl: String,
      authToken: String?,
      expectedCode: Double,
      expectedSha256: String?,
      promise: Promise ->

      val ctx = try {
        requireContext()
      } catch (e: Exception) {
        promise.reject("ERR_UPDATER_CONTEXT", e.message, e)
        return@AsyncFunction
      }

      cancelRequested.set(false)
      downloadExecutor.execute {
        val cacheDir = updateCacheDir(ctx)
        val partFile = File(cacheDir, PARTIAL_FILENAME)
        var connection: HttpURLConnection? = null
        try {
          var currentUrl = URL(downloadUrl.trim())
          val initialHost = currentUrl.host
          if (!isDebuggable(ctx) && !currentUrl.protocol.equals("https", ignoreCase = true)) {
            throw SecurityException("Update download URL must use HTTPS.")
          }

          var redirects = 0
          while (true) {
            if (cancelRequested.get()) {
              throw InterruptedException("Update download was cancelled.")
            }
            val conn = (currentUrl.openConnection() as HttpURLConnection).apply {
              requestMethod = "GET"
              instanceFollowRedirects = false
              connectTimeout = CONNECT_TIMEOUT_MS
              readTimeout = READ_TIMEOUT_MS
              setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream")
              setRequestProperty("Accept-Encoding", "identity")
              setRequestProperty("Cache-Control", "no-cache")
              if (!authToken.isNullOrBlank() && currentUrl.host.equals(initialHost, ignoreCase = true)) {
                setRequestProperty("Authorization", "Bearer ${authToken.trim()}")
              }
            }
            connection = conn
            val status = conn.responseCode
            if (status in listOf(301, 302, 303, 307, 308)) {
              if (redirects >= MAX_REDIRECTS) {
                throw IllegalStateException("Too many redirects while downloading update.")
              }
              val location = conn.getHeaderField("Location")
                ?: throw IllegalStateException("Redirect missing Location header.")
              conn.disconnect()
              val nextUrl = URL(currentUrl, location)
              if (!isDebuggable(ctx) && !nextUrl.protocol.equals("https", ignoreCase = true)) {
                throw SecurityException("Redirected APK download URL must use HTTPS.")
              }
              if (!nextUrl.host.equals(initialHost, ignoreCase = true)) {
                throw SecurityException("Redirect to untrusted host blocked.")
              }
              currentUrl = nextUrl
              redirects += 1
              continue
            }
            break
          }

          val conn = connection ?: throw IllegalStateException("Unable to open download connection.")
          val status = conn.responseCode
          if (status == 401 || status == 403) {
            throw SecurityException("Session expired or unauthorized (HTTP $status). Please try again.")
          }
          if (status == 404) {
            throw IllegalStateException("Published update file was not found on server (HTTP 404).")
          }
          if (status != 200) {
            throw IllegalStateException("Update download failed (HTTP $status). Please retry.")
          }

          val totalBytes = conn.contentLengthLong
          val contentEncoding = conn.contentEncoding
          if (partFile.exists()) {
            partFile.delete()
          }

          val digest = MessageDigest.getInstance("SHA-256")
          var bytesWritten = 0L
          var lastEmitMs = 0L
          emitProgress(0L, totalBytes)

          conn.inputStream.use { input ->
            FileOutputStream(partFile).use { output ->
              val buffer = ByteArray(32768)
              var read: Int
              while (input.read(buffer).also { read = it } != -1) {
                if (cancelRequested.get()) {
                  throw InterruptedException("Update download was cancelled.")
                }
                output.write(buffer, 0, read)
                digest.update(buffer, 0, read)
                bytesWritten += read
                val now = SystemClock.elapsedRealtime()
                if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
                  lastEmitMs = now
                  emitProgress(bytesWritten, totalBytes)
                }
              }
              output.fd.sync()
            }
          }

          if (
            (contentEncoding.isNullOrBlank() || contentEncoding.equals("identity", ignoreCase = true)) &&
            totalBytes > 0L &&
            bytesWritten != totalBytes
          ) {
            throw IllegalStateException("Update download was interrupted ($bytesWritten of $totalBytes bytes). Please retry.")
          }

          emitProgress(bytesWritten, if (totalBytes > 0L) totalBytes else bytesWritten)
          val computedSha256 = digest.digest().joinToString("") { "%02x".format(it) }
          val codeLong = expectedCode.toLong()

          validateApkFile(
            ctx = ctx,
            candidate = partFile,
            expectedVersionCode = codeLong,
            expectedSha256 = expectedSha256,
            precomputedSha256 = computedSha256
          )

          val finalFile = targetApkFile(ctx, codeLong)
          // Clean up any older cached APKs before moving
          cacheDir.listFiles()?.forEach { existing ->
            if (existing.name != partFile.name && existing.name.endsWith(".apk")) {
              existing.delete()
            }
          }
          if (finalFile.exists()) {
            finalFile.delete()
          }
          if (!partFile.renameTo(finalFile)) {
            partFile.copyTo(finalFile, overwrite = true)
            partFile.delete()
          }

          promise.resolve(
            mapOf(
              "filePath" to finalFile.canonicalPath,
              "sha256" to computedSha256,
              "fileSizeBytes" to finalFile.length().toDouble()
            )
          )
        } catch (e: Exception) {
          if (partFile.exists()) {
            partFile.delete()
          }
          promise.reject("ERR_APK_DOWNLOAD", e.message ?: "Update download failed.", e)
        } finally {
          connection?.disconnect()
        }
      }
    }

    AsyncFunction("openInstallSettings") {
      val activity = appContext.currentActivity
        ?: throw IllegalStateException("Keep IQRA TCS open on screen to configure update permissions.")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${activity.packageName}")
        )
        activity.startActivity(intent)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("installApk") { filePath: String, expectedCode: Double, expectedSha256: String? ->
      val activity = appContext.currentActivity
        ?: throw IllegalStateException("Keep IQRA TCS open on screen to install the update.")
      val validatedFile = validateApkFile(
        ctx = activity,
        candidate = File(filePath),
        expectedVersionCode = expectedCode.toLong(),
        expectedSha256 = expectedSha256
      )
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
        "permission_required"
      } else {
        val contentUri = FileProvider.getUriForFile(
          activity,
          "${activity.packageName}.apkupdater.files",
          validatedFile
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(contentUri, "application/vnd.android.package-archive")
          clipData = ClipData.newRawUri("IQRA TCS update", contentUri)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(intent)
        "installer_opened"
      }
    }.runOnQueue(Queues.MAIN)
  }
}
