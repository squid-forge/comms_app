package app.securecomms.client

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ClipDescription
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.WebView
import android.view.View
import android.view.WindowManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.OnBackPressedCallback
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private val storageExecutor = Executors.newSingleThreadExecutor()
  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingDirectoryRequest: PendingBridgeRequest? = null
  private val receiveDestinations = mutableMapOf<String, ReceiveDestination>()
  private var clipboardClearTask: Runnable? = null
  @Volatile private var bridgeAlive = false
  @Volatile private var trustedBackendOrigin: TrustedOrigin? = null
  private var currentWebView: WebView? = null
  private var activityVisible = false
  private var pendingNotificationRequest: PendingBridgeRequest? = null
  private var backgroundGeneration = 0
  private var grantedNotificationRequest: PendingBridgeRequest? = null
  private val notificationPermission = registerForActivityResult(
    ActivityResultContracts.RequestPermission()
  ) { granted ->
    val pending = pendingNotificationRequest ?: return@registerForActivityResult
    pendingNotificationRequest = null
    if (!permissionRequestCurrent(pending)) return@registerForActivityResult
    if (granted) {
      grantedNotificationRequest = pending
      // Activity results may arrive before onResume. Start only once visible.
      if (activityVisible) completeNotificationRequest()
    } else replyBridgeError(pending.replyProxy, pending.requestId,
      "Allow notifications to enable background messaging.")
  }

  private val directoryPicker = registerForActivityResult(
    ActivityResultContracts.OpenDocumentTree()
  ) { uri ->
    val pending = pendingDirectoryRequest ?: return@registerForActivityResult
    val requestId = pending.requestId
    pendingDirectoryRequest = null
    if (!permissionRequestCurrent(pending)) return@registerForActivityResult
    if (uri == null) {
      replyBridge(
        pending.replyProxy,
        JSONObject().put("requestId", requestId).put("cancelled", true)
      )
      return@registerForActivityResult
    }

    try {
      if (pending.receiveTransferId != null) {
        val token = UUID.randomUUID().toString()
        receiveDestinations[token] = ReceiveDestination(uri, pending.receiveTransferId)
        replyBridge(pending.replyProxy, JSONObject().put("requestId", requestId).put("token", token))
        return@registerForActivityResult
      }
      val oldUri = storedTreeUri()
      contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      preferences().edit().putString(STORAGE_TREE_KEY, uri.toString()).apply()
      if (oldUri != null && oldUri != uri) {
        try {
          contentResolver.releasePersistableUriPermission(
            oldUri,
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION
          )
        } catch (_: SecurityException) {
          // The old grant may already have been revoked in Android settings.
        }
      }
      replyBridge(
        pending.replyProxy,
        JSONObject()
          .put("requestId", requestId)
          .put("configured", true)
          .put("label", directoryLabel(uri))
      )
    } catch (_: Exception) {
      replyBridge(
        pending.replyProxy,
        JSONObject()
          .put("requestId", requestId)
          .put("error", "Access to the selected folder could not be granted. Choose the folder again.")
      )
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // Tao initializes and retains the process application context before
    // starting Rust. A second keyring initializer would abort the process.
    super.onCreate(savedInstanceState)
    bridgeAlive = true
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    currentActivity = WeakReference(this)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (MessagingService.active) moveTaskToBack(true)
        else {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    })
  }

  override fun onResume() {
    super.onResume()
    activityVisible = true
    completeNotificationRequest()
  }

  private fun completeNotificationRequest() {
    val pending = grantedNotificationRequest ?: return
    grantedNotificationRequest = null
    if (permissionRequestCurrent(pending))
      startBackgroundMessaging(pending.requestId, pending.replyProxy)
  }

  override fun onPause() {
    activityVisible = false
    clearSensitiveClipboardNow()
    super.onPause()
  }

  override fun onStop() {
    // A permission dialog can pause a still-visible activity. Stop capture
    // when the activity is hidden, without cancelling its consent dialog.
    currentWebView?.evaluateJavascript(
      "window.dispatchEvent(new Event('secure-comms-background'));", null
    )
    super.onStop()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    pendingDirectoryRequest?.cancelled = true
    pendingNotificationRequest?.cancelled = true
    grantedNotificationRequest = null
    currentWebView = webView
    fitContentToSystemBars(webView)
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      return
    }
    installBridge(webView, BOOTSTRAP_ORIGIN_RULES)
  }

  // Android 15+ enforces edge-to-edge for targetSdk 35+ (this app targets 36),
  // so on modern Android the WebView must reserve the system bars itself.
  // API 30-34 adopt the same edge-to-edge layout for consistency; below 30 the
  // classic decorated layout is kept because edge-to-edge windows there never
  // receive keyboard insets.
  private fun fitContentToSystemBars(contentView: View) {
    val controller = WindowCompat.getInsetsController(window, contentView)
    controller.isAppearanceLightStatusBars = false
    controller.isAppearanceLightNavigationBars = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      WindowCompat.setDecorFitsSystemWindows(window, false)
      // Resize the native content container, rather than padding WebView's
      // document: WebView padding does not reliably change its CSS viewport.
      val container = window.decorView.findViewById<View>(android.R.id.content)
      container.setBackgroundColor(getColor(R.color.app_background))
      ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
        val bars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
        view.setPadding(
          bars.left,
          bars.top,
          bars.right,
          maxOf(bars.bottom, ime.bottom)
        )
        WindowInsetsCompat.CONSUMED
      }
      container.post { ViewCompat.requestApplyInsets(container) }
    } else {
      @Suppress("DEPRECATION")
      run {
        window.statusBarColor = getColor(R.color.app_background)
        window.navigationBarColor = getColor(R.color.app_background)
      }
    }
  }

  override fun onDestroy() {
    bridgeAlive = false
    clipboardClearTask?.let { mainHandler.removeCallbacks(it) }
    clipboardClearTask = null
    pendingDirectoryRequest = null
    clearReceiveDestinations()
    pendingNotificationRequest = null
    grantedNotificationRequest = null
    currentWebView = null
    if (currentActivity.get() === this) currentActivity.clear()
    // Let an active SAF copy finish or clean up its partial document. Replies
    // are suppressed after bridgeAlive becomes false.
    storageExecutor.shutdown()
    super.onDestroy()
  }

  private fun handleBridgeMessage(
    webView: WebView,
    message: WebMessageCompat,
    sourceOrigin: Uri,
    isMainFrame: Boolean,
    replyProxy: JavaScriptReplyProxy
  ) {
    if (!bridgeAlive || webView !== currentWebView || !isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return
    val data = message.data ?: return
    if (data.length > MAX_BRIDGE_MESSAGE_CHARS) return
    val request = try {
      JSONObject(data)
    } catch (_: Exception) {
      return
    }
    val requestId = request.optString("requestId")
      .takeIf { it.matches(REQUEST_ID_PATTERN) }
      ?: return
    val action = request.optString("action")

    if (action == "bindBackendOrigin") {
      val accepted = isTrustedBootstrapOrigin(sourceOrigin)
        && bindBackendOrigin(webView, request.optString("backendClientUrl"))
      replyBridge(
        replyProxy,
        JSONObject().put("requestId", requestId).put("accepted", accepted)
      )
      return
    }

    val trusted = trustedBackendOrigin
    if (trusted == null || originFromUri(sourceOrigin) != trusted) {
      replyBridgeError(replyProxy, requestId, "This page is not authorized to use Android app services.")
      return
    }

    when (action) {
      "backgroundMessaging" -> replyBridge(replyProxy, JSONObject()
        .put("requestId", requestId).put("enabled", MessagingService.active))
      "setBackgroundMessaging" -> {
        if (!activityVisible || request.opt("enabled") !is Boolean) {
          replyBridgeError(replyProxy, requestId, "Open the app to change background messaging.")
        } else if (!request.getBoolean("enabled")) {
          backgroundGeneration += 1
          pendingNotificationRequest?.cancelled = true
          grantedNotificationRequest = null
          stopService(Intent(this, MessagingService::class.java))
          replyBridge(replyProxy, JSONObject().put("requestId", requestId).put("enabled", false))
        } else if (pendingNotificationRequest != null || grantedNotificationRequest != null) {
          replyBridgeError(replyProxy, requestId, "Complete the current notification request first.")
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
          ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED) {
          pendingNotificationRequest = PendingBridgeRequest(requestId, replyProxy)
          try {
            notificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
          } catch (_: RuntimeException) {
            pendingNotificationRequest = null
            replyBridgeError(replyProxy, requestId, "Android could not open notification permission settings.")
          }
        } else startBackgroundMessaging(requestId, replyProxy)
      }
      "storageDirectory" -> reportStorageDirectory(requestId, replyProxy)
      "selectStorageDirectory" -> selectStorageDirectory(requestId, replyProxy)
      "pickReceiveDestination" -> {
        val transferId = request.optString("transferId")
        val now = SystemClock.elapsedRealtime()
        receiveDestinations.values.removeAll { !it.started && it.expiresAt <= now }
        if (!transferId.matches(RECEIVE_TRANSFER_PATTERN) || receiveDestinations.size >= 4) {
          replyBridgeError(replyProxy, requestId, "Finish or remove a pending receive before choosing another folder.")
        } else selectStorageDirectory(requestId, replyProxy, transferId)
      }
      "cancelReceiveDestination" -> {
        receiveDestinations.remove(request.optString("token"))?.cancelled?.set(true)
        replyBridge(replyProxy, JSONObject().put("requestId", requestId))
      }
      "clearStorageDirectory" -> clearStorageDirectory(requestId, replyProxy)
      "exportFile" -> exportFile(
        requestId,
        request.optString("sourceUrl"),
        request.optString("suggestedName"),
        request.optString("mimeType"),
        request.optString("requestProof"),
        request.optString("clientInstance"),
        request.optString("destinationToken"),
        request.optLong("expectedBytes", -1L),
        replyProxy
      )
      "openApplicationSettings" -> openApplicationSettings(requestId, replyProxy)
      "copySensitiveText" -> copySensitiveText(
        requestId,
        request.optString("text"),
        replyProxy
      )
      else -> replyBridgeError(replyProxy, requestId, "This Android action is not supported.")
    }
  }

  private fun startBackgroundMessaging(requestId: String, replyProxy: JavaScriptReplyProxy) {
    if (!activityVisible || !NotificationManagerCompat.from(this).areNotificationsEnabled()) {
      replyBridgeError(replyProxy, requestId, "Enable app notifications in Android settings first.")
      return
    }
    val generation = ++backgroundGeneration
    try {
      ContextCompat.startForegroundService(this,
        Intent(this, MessagingService::class.java).setAction(MessagingService.START))
      fun reportStarted(attemptsLeft: Int) {
        if (!bridgeAlive || generation != backgroundGeneration) return
        if (MessagingService.active) {
          replyBridge(replyProxy, JSONObject().put("requestId", requestId).put("enabled", true))
        } else if (attemptsLeft > 0) {
          mainHandler.postDelayed({ reportStarted(attemptsLeft - 1) }, 100)
        } else {
          stopService(Intent(this, MessagingService::class.java))
          replyBridgeError(replyProxy, requestId, "Android could not start background messaging.")
        }
      }
      reportStarted(30)
    } catch (_: RuntimeException) {
      replyBridgeError(replyProxy, requestId, "Android did not allow background messaging to start.")
    }
  }

  private fun bindBackendOrigin(webView: WebView, backendClientUrl: String): Boolean {
    val origin = trustedOriginFromBackendUrl(backendClientUrl) ?: return false
    val existing = trustedBackendOrigin
    if (existing != null && existing != origin) return false
    return try {
      WebViewCompat.removeWebMessageListener(webView, BRIDGE_NAME)
      installBridge(webView, setOf(origin.webMessageRule()))
      trustedBackendOrigin = origin
      true
    } catch (_: RuntimeException) {
      false
    }
  }

  private fun installBridge(webView: WebView, allowedOrigins: Set<String>) {
    WebViewCompat.addWebMessageListener(
      webView,
      BRIDGE_NAME,
      allowedOrigins,
      WebViewCompat.WebMessageListener { view, message, sourceOrigin, isMainFrame, replyProxy ->
        handleBridgeMessage(view, message, sourceOrigin, isMainFrame, replyProxy)
      }
    )
  }

  private fun reportStorageDirectory(
    requestId: String,
    replyProxy: JavaScriptReplyProxy
  ) {
    val uri = storedTreeUri()
    val configured = uri != null && hasPersistedWriteGrant(uri)
    if (!configured && uri != null) preferences().edit().remove(STORAGE_TREE_KEY).apply()
    val label = if (configured && uri != null) directoryLabel(uri) else ""
    replyBridge(
      replyProxy,
      JSONObject()
        .put("requestId", requestId)
        .put("configured", configured)
        .put("label", label)
    )
  }

  private fun selectStorageDirectory(
    requestId: String,
    replyProxy: JavaScriptReplyProxy,
    receiveTransferId: String? = null
  ) {
    if (!activityVisible) {
      replyBridgeError(replyProxy, requestId, "Open the app to choose a save folder.")
      return
    }
    if (pendingDirectoryRequest != null) {
      replyBridgeError(replyProxy, requestId, "Complete the current folder selection first.")
      return
    }
    pendingDirectoryRequest = PendingBridgeRequest(requestId, replyProxy, receiveTransferId = receiveTransferId)
    try {
      directoryPicker.launch(storedTreeUri())
    } catch (_: RuntimeException) {
      pendingDirectoryRequest = null
      replyBridgeError(replyProxy, requestId, "Android could not open the folder picker. Try again.")
    }
  }

  private fun clearStorageDirectory(
    requestId: String,
    replyProxy: JavaScriptReplyProxy
  ) {
    pendingDirectoryRequest?.cancelled = true
    storedTreeUri()?.let { uri ->
      try {
        contentResolver.releasePersistableUriPermission(
          uri,
          Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        )
      } catch (_: SecurityException) {
        // Treat a grant already revoked by the OS as cleared.
      }
    }
    preferences().edit().remove(STORAGE_TREE_KEY).apply()
    replyBridge(
      replyProxy,
      JSONObject().put("requestId", requestId).put("configured", false)
    )
  }

  private fun exportFile(
    requestId: String,
    sourceUrl: String,
    suggestedName: String,
    mimeType: String,
    requestProof: String,
    clientInstance: String,
    destinationToken: String,
    expectedBytes: Long,
    replyProxy: JavaScriptReplyProxy
  ) {
    if (!isTrustedDownloadUrl(sourceUrl)) {
      replyBridgeError(replyProxy, requestId, "The file source could not be verified. The file was not exported.")
      return
    }
    if (!requestProof.matches(REQUEST_PROOF_PATTERN)
      || !clientInstance.matches(CLIENT_INSTANCE_PATTERN)
    ) {
      replyBridgeError(replyProxy, requestId, "File export is not authorized. Reopen the file and try again.")
      return
    }
    val destination = receiveDestinations[destinationToken]
    if (destinationToken.isNotEmpty() && (destination == null || destination.started ||
      destination.expiresAt <= SystemClock.elapsedRealtime() ||
      Uri.parse(sourceUrl).path != "/api/files/download/${destination.transferId}" ||
      expectedBytes !in 1L..MAX_EXPORT_BYTES)) {
      replyBridgeError(replyProxy, requestId, "The chosen receive destination is unavailable.")
      return
    }
    val treeUri = destination?.uri ?: storedTreeUri()
    if (treeUri == null || (destination == null && !hasPersistedWriteGrant(treeUri))) {
      replyBridgeError(replyProxy, requestId, "Choose a save folder first.")
      return
    }
    if (destination != null) destination.started = true
    storageExecutor.execute {
      try {
        exportDownload(
          treeUri,
          sourceUrl,
          suggestedName,
          mimeType,
          requestProof,
          clientInstance,
          destination,
          expectedBytes
        )
        replyBridge(replyProxy, JSONObject().put("requestId", requestId))
      } catch (_: Exception) {
        replyBridgeError(
          replyProxy,
          requestId,
          "The file could not be exported. Check the save folder and available storage, then try again."
        )
      } finally {
        if (destination != null) mainHandler.post { receiveDestinations.remove(destinationToken) }
      }
    }
  }

  private fun openApplicationSettings(
    requestId: String,
    replyProxy: JavaScriptReplyProxy
  ) {
    try {
      startActivity(
        Intent(
          Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
          Uri.parse("package:$packageName")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      )
      replyBridge(replyProxy, JSONObject().put("requestId", requestId))
    } catch (_: Exception) {
      replyBridgeError(
        replyProxy,
        requestId,
        "Android app settings could not be opened. Open them from your device settings."
      )
    }
  }

  private fun copySensitiveText(
    requestId: String,
    text: String,
    replyProxy: JavaScriptReplyProxy
  ) {
    if (text.isEmpty() || text.length > MAX_CLIPBOARD_CHARS) {
      replyBridgeError(replyProxy, requestId, "This text could not be copied.")
      return
    }
    val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val clip = ClipData.newPlainText("Secure Comms data", text)
    val extras = PersistableBundle()
    val sensitiveKey = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ClipDescription.EXTRA_IS_SENSITIVE
    } else {
      LEGACY_SENSITIVE_CLIPBOARD_KEY
    }
    extras.putBoolean(sensitiveKey, true)
    clip.description.extras = extras
    clipboard.setPrimaryClip(clip)
    clipboardClearTask?.let { mainHandler.removeCallbacks(it) }
    val clearTask = Runnable {
      val current = clipboard.primaryClip
        ?.takeIf { it.itemCount == 1 }
        ?.getItemAt(0)
        ?.text
        ?.toString()
      if (current == text) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          clipboard.clearPrimaryClip()
        } else {
          clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        }
      }
      clipboardClearTask = null
    }
    clipboardClearTask = clearTask
    mainHandler.postDelayed(clearTask, CLIPBOARD_CLEAR_DELAY_MS)
    replyBridge(replyProxy, JSONObject().put("requestId", requestId))
  }

  private fun clearSensitiveClipboardNow() {
    clipboardClearTask?.let { task ->
      mainHandler.removeCallbacks(task)
      task.run()
    }
  }

  private fun exportDownload(
    treeUri: Uri,
    sourceUrl: String,
    suggestedName: String,
    requestedMimeType: String,
    requestProof: String,
    clientInstance: String,
    destination: ReceiveDestination?,
    expectedBytes: Long
  ) {
    if (destination?.cancelled?.get() == true) throw IllegalStateException("The file save was cancelled.")
    val fileName = safeFileName(suggestedName)
    val mimeType = safeMimeType(requestedMimeType)
    val connection = URL(sourceUrl).openConnection() as HttpURLConnection
    connection.instanceFollowRedirects = false
    connection.connectTimeout = 15_000
    connection.readTimeout = 60_000
    connection.requestMethod = "GET"
    CookieManager.getInstance().getCookie(sourceUrl)?.takeIf { it.isNotBlank() }?.let {
      connection.setRequestProperty("Cookie", it)
    }
    connection.setRequestProperty("X-Secure-Comms-Session-Proof", requestProof)
    connection.setRequestProperty("X-Secure-Comms-Client-Instance", clientInstance)

    var documentUri: Uri? = null
    try {
      val responseCode = connection.responseCode
      if (responseCode != HttpURLConnection.HTTP_OK) {
        throw IllegalStateException("File download failed ($responseCode)")
      }
      if (connection.contentLengthLong > MAX_EXPORT_BYTES) {
        throw IllegalStateException("This file exceeds the 64 GiB export limit.")
      }
      if (destination != null && (destination.cancelled.get() ||
        (connection.contentLengthLong >= 0 && connection.contentLengthLong != expectedBytes))) {
        throw IllegalStateException("The save was cancelled or the approved size changed.")
      }
      val treeDocumentUri = DocumentsContract.buildDocumentUriUsingTree(
        treeUri,
        DocumentsContract.getTreeDocumentId(treeUri)
      )
      documentUri = DocumentsContract.createDocument(
        contentResolver,
        treeDocumentUri,
        mimeType,
        if (destination == null) fileName else ".secure-comms-${UUID.randomUUID()}.part"
      ) ?: throw IllegalStateException("The file could not be created in the selected folder.")
      if (destination != null) {
        val required = DocumentsContract.Document.FLAG_SUPPORTS_RENAME or
          DocumentsContract.Document.FLAG_SUPPORTS_DELETE
        if ((documentFlags(documentUri) and required) != required) {
          throw IllegalStateException("The selected provider cannot safely finish the file.")
        }
      }
      val output = contentResolver.openOutputStream(documentUri, "w")
        ?: throw IllegalStateException("The selected folder cannot be written to.")
      output.use { outputFile ->
        connection.inputStream.use { input ->
          val maximum = if (destination == null) MAX_EXPORT_BYTES else expectedBytes
          val copied = copyWithLimit(input, outputFile, maximum, destination?.cancelled)
          if (destination != null && copied != expectedBytes) {
            throw IllegalStateException("The saved length did not match the approved offer.")
          }
        }
      }
      if (destination != null) {
        if (destination.cancelled.get()) throw IllegalStateException("The file save was cancelled.")
        ensureAvailableName(treeUri, fileName)
        DocumentsContract.renameDocument(contentResolver, documentUri, fileName)
          ?: throw IllegalStateException("The provider cannot publish the completed file.")
      }
    } catch (error: Exception) {
      documentUri?.let { uri ->
        try {
          DocumentsContract.deleteDocument(contentResolver, uri)
        } catch (_: Exception) {
          // Best-effort cleanup for a partially written export.
        }
      }
      throw error
    } finally {
      connection.disconnect()
    }
  }

  private fun documentFlags(uri: Uri): Int = contentResolver.query(
    uri, arrayOf(DocumentsContract.Document.COLUMN_FLAGS), null, null, null
  )?.use { cursor -> if (cursor.moveToFirst()) cursor.getInt(0) else 0 } ?: 0

  private fun ensureAvailableName(treeUri: Uri, fileName: String) {
    val contents = DocumentsContract.buildChildDocumentsUriUsingTree(
      treeUri, DocumentsContract.getTreeDocumentId(treeUri)
    )
    val free = contentResolver.query(
      contents, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null
    )?.use { cursor ->
      while (cursor.moveToNext()) {
        if (fileName.equals(cursor.getString(0), ignoreCase = true)) return@use false
      }
      true
    } ?: false
    if (!free) throw IllegalStateException("The chosen name is unavailable.")
  }

  private fun copyWithLimit(
    input: InputStream,
    output: OutputStream,
    maxBytes: Long,
    cancelled: AtomicBoolean?
  ): Long {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var total = 0L
    while (true) {
      if (cancelled?.get() == true) throw IllegalStateException("The file save was cancelled.")
      val count = input.read(buffer)
      if (count < 0) return total
      if (total > maxBytes - count.toLong()) {
        throw IllegalStateException("This file exceeds the 64 GiB export limit.")
      }
      output.write(buffer, 0, count)
      total += count.toLong()
    }
  }

  private fun clearReceiveDestinations() {
    receiveDestinations.values.forEach { it.cancelled.set(true) }
    receiveDestinations.clear()
  }

  private fun storedTreeUri(): Uri? = preferences()
    .getString(STORAGE_TREE_KEY, null)
    ?.takeIf { it.isNotBlank() }
    ?.let(Uri::parse)

  private fun hasPersistedWriteGrant(uri: Uri): Boolean = contentResolver
    .persistedUriPermissions
    .any { permission -> permission.uri == uri && permission.isWritePermission }

  private fun preferences() = getSharedPreferences(STORAGE_PREFERENCES, MODE_PRIVATE)

  private fun directoryLabel(uri: Uri): String = uri.lastPathSegment
    ?.substringAfterLast(':')
    ?.takeIf { it.isNotBlank() }
    ?.take(80)
    ?: "Selected folder"

  private fun safeFileName(value: String): String {
    val cleaned = value
      .replace(Regex("[\\u0000-\\u001f/\\\\:]"), "_")
      .trim()
      .trim('.')
      .take(180)
    return cleaned.ifBlank { "secure-comms-file" }
  }

  private fun safeMimeType(value: String): String = value
    .takeIf { it.matches(Regex("[A-Za-z0-9.+_-]{1,64}/[A-Za-z0-9.+_-]{1,64}")) }
    ?: "application/octet-stream"

  private fun isTrustedDownloadUrl(value: String): Boolean {
    val trusted = trustedBackendOrigin ?: return false
    val uri = try {
      Uri.parse(value)
    } catch (_: Exception) {
      return false
    }
    return originFromUri(uri) == trusted
      && uri.userInfo == null
      && uri.path?.matches(
        Regex("/api/files/(?:download|encrypted)/[A-Za-z0-9_-]{1,160}")
      ) == true
      && uri.query == null
      && uri.fragment == null
  }

  private fun isTrustedBootstrapOrigin(origin: Uri): Boolean {
    val scheme = origin.scheme?.lowercase()
    val host = origin.host?.lowercase()
    return (scheme in setOf("tauri", "asset")
      && (host == null || host in TAURI_HOSTS))
      || (scheme in setOf("http", "https") && host in TAURI_HOSTS)
  }

  private fun trustedOriginFromBackendUrl(value: String): TrustedOrigin? {
    val uri = try {
      Uri.parse(value)
    } catch (_: Exception) {
      return null
    }
    val origin = originFromUri(uri) ?: return null
    if (uri.userInfo != null || uri.path != "/bootstrap" || uri.query != null) return null
    val fragment = uri.encodedFragment ?: return null
    if (!fragment.matches(Regex("grant=bootstrap_[A-Za-z0-9_-]{32,256}&runtime=tauri-android"))) {
      return null
    }
    return origin
  }

  private fun originFromUri(uri: Uri): TrustedOrigin? {
    val scheme = uri.scheme?.lowercase() ?: return null
    val host = uri.host?.lowercase() ?: return null
    val port = uri.port
    if (scheme != "http" || host !in LOOPBACK_HOSTS || port !in 1..65535) return null
    return TrustedOrigin(scheme, host, port)
  }

  private fun replyBridgeError(
    replyProxy: JavaScriptReplyProxy,
    requestId: String,
    message: String
  ) {
    replyBridge(
      replyProxy,
      JSONObject()
        .put("requestId", requestId)
        .put("error", message.take(240))
    )
  }

  private fun replyBridge(replyProxy: JavaScriptReplyProxy, detail: JSONObject) {
    if (!bridgeAlive) return
    runOnUiThread {
      if (!bridgeAlive) return@runOnUiThread
      try {
        replyProxy.postMessage(detail.toString())
      } catch (_: IllegalStateException) {
        // The WebView bridge may have been detached after this reply queued.
      }
    }
  }

  companion object {
    private var currentActivity = WeakReference<MainActivity>(null)
    fun hasCurrentActivity(): Boolean = currentActivity.get() != null
    fun pauseCurrentContent() {
      currentActivity.get()?.currentWebView?.apply {
        evaluateJavascript("window.dispatchEvent(new Event('secure-comms-background'));", null)
        onPause()
      }
    }
    fun finishCurrentTask() {
      currentActivity.get()?.finishAndRemoveTask()
    }
    private const val STORAGE_PREFERENCES = "secure-comms-storage"
    private const val STORAGE_TREE_KEY = "directory-tree-uri"
    private const val BRIDGE_NAME = "SecureCommsAndroid"
    private const val MAX_BRIDGE_MESSAGE_CHARS = 70_000
    private const val MAX_CLIPBOARD_CHARS = 65_536
    private const val MAX_EXPORT_BYTES = 64L * 1024L * 1024L * 1024L
    private const val CLIPBOARD_CLEAR_DELAY_MS = 60_000L
    private const val LEGACY_SENSITIVE_CLIPBOARD_KEY = "android.content.extra.IS_SENSITIVE"
    private val REQUEST_ID_PATTERN = Regex("[A-Za-z0-9_-]{16,96}")
    private val REQUEST_PROOF_PATTERN = Regex("proof_[A-Za-z0-9_-]{32,256}")
    private val CLIENT_INSTANCE_PATTERN = Regex("[A-Za-z0-9_-]{1,96}")
    private val RECEIVE_TRANSFER_PATTERN = Regex("file_consent_[A-Za-z0-9_-]{1,147}")
    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "::1")
    private val TAURI_HOSTS = setOf("localhost", "tauri.localhost")
    private val BOOTSTRAP_ORIGIN_RULES = setOf(
      "tauri://",
      "asset://",
      "http://localhost",
      "https://localhost",
      "http://tauri.localhost",
      "https://tauri.localhost"
    )
  }

  private fun permissionRequestCurrent(pending: PendingBridgeRequest): Boolean {
    val pageOrigin = currentWebView?.url?.let { originFromUri(Uri.parse(it)) }
    val current = bridgeAlive && trustedBackendOrigin != null && pageOrigin == trustedBackendOrigin
      && !pending.cancelled && SystemClock.elapsedRealtime() < pending.expiresAt
    if (!current) replyBridgeError(pending.replyProxy, pending.requestId,
      "The permission request expired or was cancelled. Try again from the app.")
    return current
  }

  private data class PendingBridgeRequest(
    val requestId: String,
    val replyProxy: JavaScriptReplyProxy,
    val expiresAt: Long = SystemClock.elapsedRealtime() + 60_000L,
    var cancelled: Boolean = false,
    val receiveTransferId: String? = null
  )

  private data class ReceiveDestination(
    val uri: Uri,
    val transferId: String,
    val cancelled: AtomicBoolean = AtomicBoolean(false),
    val expiresAt: Long = SystemClock.elapsedRealtime() + 6 * 60 * 60 * 1000L,
    var started: Boolean = false
  )

  private data class TrustedOrigin(val scheme: String, val host: String, val port: Int) {
    fun webMessageRule(): String {
      val ruleHost = if (host.contains(':')) "[$host]" else host
      return "$scheme://$ruleHost:$port"
    }
  }
}
