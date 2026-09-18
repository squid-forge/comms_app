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
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.WebView
import android.view.View
import android.view.WindowManager
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.crates.keyring.Keyring
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private val storageExecutor = Executors.newSingleThreadExecutor()
  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingDirectoryRequest: PendingBridgeRequest? = null
  private var clipboardClearTask: Runnable? = null
  @Volatile private var bridgeAlive = false
  @Volatile private var trustedBackendOrigin: TrustedOrigin? = null

  private val directoryPicker = registerForActivityResult(
    ActivityResultContracts.OpenDocumentTree()
  ) { uri ->
    val pending = pendingDirectoryRequest ?: return@registerForActivityResult
    val requestId = pending.requestId
    pendingDirectoryRequest = null
    if (uri == null) {
      replyBridge(
        pending.replyProxy,
        JSONObject().put("requestId", requestId).put("cancelled", true)
      )
      return@registerForActivityResult
    }

    try {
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
    } catch (error: Exception) {
      replyBridge(
        pending.replyProxy,
        JSONObject()
          .put("requestId", requestId)
          .put("error", error.message ?: "The selected directory could not be authorized")
      )
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // The credential-store bridge must run before Tauri's super implementation
    // invokes Rust.create() and starts the embedded backend.
    Keyring.initializeNdkContext(applicationContext)
    super.onCreate(savedInstanceState)
    bridgeAlive = true
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
  }

  override fun onPause() {
    clearSensitiveClipboardNow()
    super.onPause()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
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
      ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, insets ->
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
    if (!isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return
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
      replyBridgeError(replyProxy, requestId, "This page cannot access Android app services")
      return
    }

    when (action) {
      "storageDirectory" -> reportStorageDirectory(requestId, replyProxy)
      "selectStorageDirectory" -> selectStorageDirectory(requestId, replyProxy)
      "clearStorageDirectory" -> clearStorageDirectory(requestId, replyProxy)
      "exportFile" -> exportFile(
        requestId,
        request.optString("sourceUrl"),
        request.optString("suggestedName"),
        request.optString("mimeType"),
        request.optString("requestProof"),
        request.optString("clientInstance"),
        replyProxy
      )
      "openApplicationSettings" -> openApplicationSettings(requestId, replyProxy)
      "copySensitiveText" -> copySensitiveText(
        requestId,
        request.optString("text"),
        replyProxy
      )
      else -> replyBridgeError(replyProxy, requestId, "Unknown Android app action")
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
    replyProxy: JavaScriptReplyProxy
  ) {
    if (pendingDirectoryRequest != null) {
      replyBridgeError(replyProxy, requestId, "A directory picker is already open")
      return
    }
    pendingDirectoryRequest = PendingBridgeRequest(requestId, replyProxy)
    directoryPicker.launch(storedTreeUri())
  }

  private fun clearStorageDirectory(
    requestId: String,
    replyProxy: JavaScriptReplyProxy
  ) {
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
    replyProxy: JavaScriptReplyProxy
  ) {
    if (!isTrustedDownloadUrl(sourceUrl)) {
      replyBridgeError(replyProxy, requestId, "The requested export source is not trusted")
      return
    }
    if (!requestProof.matches(REQUEST_PROOF_PATTERN)
      || !clientInstance.matches(CLIENT_INSTANCE_PATTERN)
    ) {
      replyBridgeError(replyProxy, requestId, "The file export authorization is invalid")
      return
    }
    val treeUri = storedTreeUri()
    if (treeUri == null || !hasPersistedWriteGrant(treeUri)) {
      replyBridgeError(replyProxy, requestId, "Choose an Android save directory first")
      return
    }
    storageExecutor.execute {
      try {
        exportDownload(
          treeUri,
          sourceUrl,
          suggestedName,
          mimeType,
          requestProof,
          clientInstance
        )
        replyBridge(replyProxy, JSONObject().put("requestId", requestId))
      } catch (error: Exception) {
        replyBridgeError(
          replyProxy,
          requestId,
          error.message ?: "The file could not be exported"
        )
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
    } catch (error: Exception) {
      replyBridgeError(
        replyProxy,
        requestId,
        error.message ?: "Android application settings could not be opened"
      )
    }
  }

  private fun copySensitiveText(
    requestId: String,
    text: String,
    replyProxy: JavaScriptReplyProxy
  ) {
    if (text.isEmpty() || text.length > MAX_CLIPBOARD_CHARS) {
      replyBridgeError(replyProxy, requestId, "The clipboard value is invalid")
      return
    }
    val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val clip = ClipData.newPlainText("Sensitive Comms data", text)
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
    clientInstance: String
  ) {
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
        throw IllegalStateException("File exceeds the 64 GiB export limit")
      }
      val treeDocumentUri = DocumentsContract.buildDocumentUriUsingTree(
        treeUri,
        DocumentsContract.getTreeDocumentId(treeUri)
      )
      documentUri = DocumentsContract.createDocument(
        contentResolver,
        treeDocumentUri,
        mimeType,
        fileName
      ) ?: throw IllegalStateException("The selected directory did not create the file")
      val output = contentResolver.openOutputStream(documentUri, "w")
        ?: throw IllegalStateException("The selected directory is not writable")
      connection.inputStream.use { input ->
        output.use { destination -> copyWithLimit(input, destination, MAX_EXPORT_BYTES) }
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

  private fun copyWithLimit(input: InputStream, output: OutputStream, maxBytes: Long) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var total = 0L
    while (true) {
      val count = input.read(buffer)
      if (count < 0) return
      if (total > maxBytes - count.toLong()) {
        throw IllegalStateException("File exceeds the 64 GiB export limit")
      }
      output.write(buffer, 0, count)
      total += count.toLong()
    }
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
    ?: "Selected directory"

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

  private data class PendingBridgeRequest(
    val requestId: String,
    val replyProxy: JavaScriptReplyProxy
  )

  private data class TrustedOrigin(val scheme: String, val host: String, val port: Int) {
    fun webMessageRule(): String {
      val ruleHost = if (host.contains(':')) "[$host]" else host
      return "$scheme://$ruleHost:$port"
    }
  }
}
