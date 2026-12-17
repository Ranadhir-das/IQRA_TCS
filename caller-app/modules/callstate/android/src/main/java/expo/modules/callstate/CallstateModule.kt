package expo.modules.callstate

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.telephony.PhoneStateListener
import android.telephony.SubscriptionManager
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CallstateModule : Module() {

  companion object {
    private const val TAG = "IQRA_CALLSTATE"
    private const val POLL_INTERVAL_MS = 250L
  }

  private fun isDebuggable(): Boolean {
    val ctx = appContext.reactContext ?: return false
    return (ctx.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
  }

  private fun debugLog(message: String) {
    if (isDebuggable()) {
      Log.d(TAG, message)
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var telephonyManager: TelephonyManager? = null
  private var voiceSubTelephonyManager: TelephonyManager? = null
  private var phoneStateListener: PhoneStateListener? = null
  private var telephonyCallback: Any? = null
  private var voiceSubTelephonyCallback: Any? = null

  @Volatile
  private var monitoringActive: Boolean = false
  @Volatile
  private var lastKnownState: String = "IDLE"
  @Volatile
  private var lastEmittedStateInt: Int = TelephonyManager.CALL_STATE_IDLE

  // Native outgoing call attempt metrics captured directly on the Android main thread
  // so OFFHOOK/IDLE timestamps are never lost while MainActivity is paused behind InCallUI.
  @Volatile
  private var activeAttemptActive: Boolean = false
  @Volatile
  private var callInitiatedWallMs: Double = 0.0
  @Volatile
  private var callInitiatedMonotonicMs: Double = 0.0
  @Volatile
  private var offhookWallMs: Double = 0.0
  @Volatile
  private var offhookMonotonicMs: Double = 0.0
  @Volatile
  private var idleWallMs: Double = 0.0
  @Volatile
  private var idleMonotonicMs: Double = 0.0
  @Volatile
  private var interruptedByRinging: Boolean = false

  private val pollRunnable = object : Runnable {
    override fun run() {
      if (!activeAttemptActive && !monitoringActive) {
        return
      }
      try {
        val context = appContext.reactContext
        if (
          context != null &&
          ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
          ) == PackageManager.PERMISSION_GRANTED
        ) {
          val manager =
            telephonyManager ?: context.getSystemService(TelephonyManager::class.java)
          if (manager != null) {
            val rawState = queryBestCallState(context, manager)
            if (rawState != lastEmittedStateInt) {
              debugLog(
                "Poll detected state transition: ${mapCallState(lastEmittedStateInt)} -> ${mapCallState(rawState)}"
              )
              emitCallState(rawState, "poll")
            }
          }
        }
      } catch (e: Exception) {
        Log.w(TAG, "Poll check error: ${e.message}")
      }

      if (activeAttemptActive) {
        mainHandler.postDelayed(this, POLL_INTERVAL_MS)
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("Callstate")

    Events("onCallStateChanged")

    OnDestroy {
      stopPolling()
      stopListening()
    }

    OnStartObserving {
      startListening()
    }

    OnStopObserving {
      // Keep native listener active if an outgoing call attempt is currently in progress
      if (!activeAttemptActive) {
        stopListening()
      }
    }

    Function("getPermissionStatus") {
      val context = appContext.reactContext
      if (context == null) {
        mapOf(
          "callPhoneGranted" to false,
          "readPhoneStateGranted" to false
        )
      } else {
        val callPhoneGranted =
          ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.CALL_PHONE
          ) == PackageManager.PERMISSION_GRANTED
        val readPhoneStateGranted =
          ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
          ) == PackageManager.PERMISSION_GRANTED
        mapOf(
          "callPhoneGranted" to callPhoneGranted,
          "readPhoneStateGranted" to readPhoneStateGranted
        )
      }
    }

    Function("startMonitoring") {
      startListening()
    }

    Function("stopMonitoring") {
      stopPolling()
      stopListening()
    }

    Function("isMonitoring") {
      monitoringActive
    }

    Function("getMonotonicTimeMs") {
      SystemClock.elapsedRealtime().toDouble()
    }

    Function("getLastCallAttemptMetrics") {
      mapOf(
        "callInitiatedWallMs" to callInitiatedWallMs,
        "callInitiatedMonotonicMs" to callInitiatedMonotonicMs,
        "offhookWallMs" to offhookWallMs,
        "offhookMonotonicMs" to offhookMonotonicMs,
        "idleWallMs" to idleWallMs,
        "idleMonotonicMs" to idleMonotonicMs,
        "interruptedByRinging" to interruptedByRinging,
        "lastKnownState" to lastKnownState
      )
    }

    Function("clearCallAttemptMetrics") {
      resetAttemptMetrics()
    }

    Function("getCurrentState") {
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context is not available")

      if (
        ContextCompat.checkSelfPermission(
          context,
          Manifest.permission.READ_PHONE_STATE
        ) != PackageManager.PERMISSION_GRANTED
      ) {
        throw SecurityException("READ_PHONE_STATE permission not granted")
      }

      val manager = context.getSystemService(TelephonyManager::class.java)
        ?: return@Function "UNKNOWN"

      val rawState = queryBestCallState(context, manager)
      if (rawState != lastEmittedStateInt && activeAttemptActive) {
        emitCallState(rawState, "getCurrentState")
      }
      val mapped = mapCallState(rawState)
      lastKnownState = mapped
      debugLog("getCurrentState() -> $mapped (raw=$rawState)")
      mapped
    }

    Function("startCall") { phoneNumber: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context is not available")

      if (
        ContextCompat.checkSelfPermission(
          context,
          Manifest.permission.CALL_PHONE
        ) != PackageManager.PERMISSION_GRANTED
      ) {
        throw SecurityException("CALL_PHONE permission not granted")
      }

      val trimmed = phoneNumber.trim()
      if (trimmed.isEmpty()) {
        throw IllegalArgumentException("Phone number cannot be empty")
      }

      val nowWall = System.currentTimeMillis().toDouble()
      val nowMono = SystemClock.elapsedRealtime().toDouble()
      callInitiatedWallMs = nowWall
      callInitiatedMonotonicMs = nowMono
      offhookWallMs = 0.0
      offhookMonotonicMs = 0.0
      idleWallMs = 0.0
      idleMonotonicMs = 0.0
      interruptedByRinging = false
      activeAttemptActive = true
      lastEmittedStateInt = TelephonyManager.CALL_STATE_IDLE

      // Ensure call-state monitoring and 250ms state watcher are active before launching ACTION_CALL
      startListening()
      startPolling()

      debugLog(
        "startCall initiated at wallMs=${nowWall.toLong()} monoMs=${nowMono.toLong()}"
      )

      val intent = Intent(Intent.ACTION_CALL).apply {
        data = Uri.parse("tel:$trimmed")
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }

      context.startActivity(intent)
    }

    Function("openDialer") { phoneNumber: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context is not available")

      val trimmed = phoneNumber.trim()
      if (trimmed.isEmpty()) {
        throw IllegalArgumentException("Phone number cannot be empty")
      }

      resetAttemptMetrics()
      startListening()

      debugLog("openDialer fallback invoked")

      val intent = Intent(Intent.ACTION_DIAL).apply {
        data = Uri.parse("tel:$trimmed")
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }

      context.startActivity(intent)
    }

    Function("openGmailCompose") { email: String, subject: String, body: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context is not available")

      val trimmedEmail = email.trim()
      if (trimmedEmail.isEmpty()) {
        return@Function false
      }

      val mailtoBuilder = StringBuilder("mailto:")
        .append(Uri.encode(trimmedEmail))
      val queryParts = mutableListOf<String>()
      if (subject.isNotBlank()) {
        queryParts.add("subject=${Uri.encode(subject)}")
      }
      if (body.isNotBlank()) {
        queryParts.add("body=${Uri.encode(body)}")
      }
      if (queryParts.isNotEmpty()) {
        mailtoBuilder.append("?").append(queryParts.joinToString("&"))
      }
      val mailtoUri = Uri.parse(mailtoBuilder.toString())

      // Prefer launching the Gmail Android application directly
      val gmailIntent = Intent(Intent.ACTION_SENDTO).apply {
        data = mailtoUri
        setPackage("com.google.android.gm")
        putExtra(Intent.EXTRA_EMAIL, arrayOf(trimmedEmail))
        if (subject.isNotBlank()) {
          putExtra(Intent.EXTRA_SUBJECT, subject)
        }
        if (body.isNotBlank()) {
          putExtra(Intent.EXTRA_TEXT, body)
        }
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }

      try {
        context.startActivity(gmailIntent)
        return@Function true
      } catch (_: Exception) {
        // Fallback to any installed email client if Gmail is not installed
      }

      val fallbackIntent = Intent(Intent.ACTION_SENDTO).apply {
        data = mailtoUri
        putExtra(Intent.EXTRA_EMAIL, arrayOf(trimmedEmail))
        if (subject.isNotBlank()) {
          putExtra(Intent.EXTRA_SUBJECT, subject)
        }
        if (body.isNotBlank()) {
          putExtra(Intent.EXTRA_TEXT, body)
        }
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
      }

      try {
        context.startActivity(fallbackIntent)
        true
      } catch (_: Exception) {
        false
      }
    }
  }

  private fun startPolling() {
    mainHandler.removeCallbacks(pollRunnable)
    mainHandler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
  }

  private fun stopPolling() {
    mainHandler.removeCallbacks(pollRunnable)
  }

  private fun resetAttemptMetrics() {
    stopPolling()
    activeAttemptActive = false
    callInitiatedWallMs = 0.0
    callInitiatedMonotonicMs = 0.0
    offhookWallMs = 0.0
    offhookMonotonicMs = 0.0
    idleWallMs = 0.0
    idleMonotonicMs = 0.0
    interruptedByRinging = false
  }

  private fun queryBestCallState(
    context: android.content.Context,
    manager: TelephonyManager
  ): Int {
    @Suppress("DEPRECATION")
    var state = manager.callState

    if (state == TelephonyManager.CALL_STATE_IDLE && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      val voiceSubId = SubscriptionManager.getDefaultVoiceSubscriptionId()
      if (voiceSubId != SubscriptionManager.INVALID_SUBSCRIPTION_ID) {
        try {
          val subManager = manager.createForSubscriptionId(voiceSubId)
          @Suppress("DEPRECATION")
          val subState = subManager.callState
          if (subState != TelephonyManager.CALL_STATE_IDLE) {
            state = subState
          }
        } catch (_: Exception) {
          // Ignore subscription manager errors
        }
      }
    }

    // Fallback check for OEM Android 16 builds that mask TelephonyManager.callState while
    // another package's InCallActivity holds top window focus: AudioManager.MODE_IN_CALL
    if (state == TelephonyManager.CALL_STATE_IDLE && activeAttemptActive) {
      try {
        val audioManager = context.getSystemService(AudioManager::class.java)
        val audioMode = audioManager?.mode ?: AudioManager.MODE_NORMAL
        if (
          audioMode == AudioManager.MODE_IN_CALL ||
          audioMode == AudioManager.MODE_IN_COMMUNICATION
        ) {
          state = TelephonyManager.CALL_STATE_OFFHOOK
        } else if (audioMode == AudioManager.MODE_RINGTONE) {
          state = TelephonyManager.CALL_STATE_RINGING
        }
      } catch (_: Exception) {
        // Ignore AudioManager errors
      }
    }

    return state
  }

  private fun mapCallState(state: Int): String {
    return when (state) {
      TelephonyManager.CALL_STATE_RINGING -> "RINGING"
      TelephonyManager.CALL_STATE_OFFHOOK -> "OFFHOOK"
      TelephonyManager.CALL_STATE_IDLE -> "IDLE"
      else -> "UNKNOWN"
    }
  }

  @Synchronized
  private fun emitCallState(stateInt: Int, source: String) {
    val mapped = mapCallState(stateInt)
    val nowWall = System.currentTimeMillis().toDouble()
    val nowMono = SystemClock.elapsedRealtime().toDouble()

    lastEmittedStateInt = stateInt
    lastKnownState = mapped

    if (activeAttemptActive) {
      when (mapped) {
        "RINGING" -> {
          interruptedByRinging = true
          debugLog("Native attempt observed RINGING ($source) at monoMs=${nowMono.toLong()}")
        }
        "OFFHOOK" -> {
          if (offhookWallMs == 0.0) {
            offhookWallMs = nowWall
            offhookMonotonicMs = nowMono
            debugLog(
              "Native attempt observed first OFFHOOK ($source) at wallMs=${nowWall.toLong()} monoMs=${nowMono.toLong()}"
            )
          }
        }
        "IDLE" -> {
          if (offhookWallMs > 0.0 && idleWallMs == 0.0) {
            idleWallMs = nowWall
            idleMonotonicMs = nowMono
            activeAttemptActive = false
            stopPolling()
            val durSec = ((idleMonotonicMs - offhookMonotonicMs) / 1000.0)
            debugLog(
              "Native attempt observed IDLE after OFFHOOK ($source) at wallMs=${nowWall.toLong()} monoMs=${nowMono.toLong()} (detected=${durSec}s)"
            )
          } else {
            debugLog("Native attempt observed IDLE before OFFHOOK ($source) at monoMs=${nowMono.toLong()}")
          }
        }
      }
    } else {
      debugLog("Native call state ($source): $mapped at monoMs=${nowMono.toLong()}")
    }

    val payload = mapOf(
      "state" to mapped,
      "timestampMs" to nowWall,
      "monotonicMs" to nowMono
    )
    try {
      sendEvent("onCallStateChanged", payload)
    } catch (_: Exception) {
      // Ignore event emission if React catalyst instance is tearing down
    }
  }

  @Synchronized
  private fun startListening(): Boolean {
    val context = appContext.reactContext ?: return false

    if (
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.READ_PHONE_STATE
      ) != PackageManager.PERMISSION_GRANTED
    ) {
      Log.w(TAG, "startListening() skipped: READ_PHONE_STATE not granted")
      return false
    }

    if (monitoringActive && telephonyManager != null) {
      return true
    }

    stopListening()

    val manager = context.getSystemService(TelephonyManager::class.java) ?: return false
    telephonyManager = manager

    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        registerModernCallback(context, manager)
      }
      // Also register legacy PhoneStateListener as OEM fallback
      registerLegacyListener(manager)
      monitoringActive = true
      debugLog("Call-state listener registered (SDK=${Build.VERSION.SDK_INT})")
      true
    } catch (e: Exception) {
      Log.e(TAG, "Failed to register call-state listener", e)
      stopListening()
      false
    }
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private fun registerModernCallback(
    context: android.content.Context,
    manager: TelephonyManager
  ) {
    val executor = ContextCompat.getMainExecutor(context)
    val callback = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
      override fun onCallStateChanged(state: Int) {
        emitCallState(state, "defaultSub")
      }
    }
    telephonyCallback = callback
    manager.registerTelephonyCallback(executor, callback)

    val voiceSubId = SubscriptionManager.getDefaultVoiceSubscriptionId()
    if (voiceSubId != SubscriptionManager.INVALID_SUBSCRIPTION_ID) {
      try {
        val subMgr = manager.createForSubscriptionId(voiceSubId)
        val subCb = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
          override fun onCallStateChanged(state: Int) {
            emitCallState(state, "voiceSub:$voiceSubId")
          }
        }
        voiceSubTelephonyManager = subMgr
        voiceSubTelephonyCallback = subCb
        subMgr.registerTelephonyCallback(executor, subCb)
      } catch (_: Exception) {
        // Fallback to default manager only
      }
    }
  }

  @Suppress("DEPRECATION")
  private fun registerLegacyListener(manager: TelephonyManager) {
    try {
      val listener = object : PhoneStateListener() {
        @Deprecated("Deprecated in Java")
        override fun onCallStateChanged(state: Int, phoneNumber: String?) {
          emitCallState(state, "legacyListener")
        }
      }
      phoneStateListener = listener
      manager.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
    } catch (_: Exception) {
      // Ignore if restricted on future Android versions
    }
  }

  @Synchronized
  private fun stopListening() {
    val manager = telephonyManager
    if (manager != null) {
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          val cb = telephonyCallback as? TelephonyCallback
          if (cb != null) {
            manager.unregisterTelephonyCallback(cb)
          }
          val subMgr = voiceSubTelephonyManager
          val subCb = voiceSubTelephonyCallback as? TelephonyCallback
          if (subMgr != null && subCb != null) {
            subMgr.unregisterTelephonyCallback(subCb)
          }
        }
        val listener = phoneStateListener
        if (listener != null) {
          @Suppress("DEPRECATION")
          manager.listen(listener, PhoneStateListener.LISTEN_NONE)
        }
      } catch (_: Exception) {
        // Ignore unregistration errors during teardown
      }
    }
    telephonyCallback = null
    voiceSubTelephonyCallback = null
    voiceSubTelephonyManager = null
    phoneStateListener = null
    telephonyManager = null
    monitoringActive = false
  }
}
