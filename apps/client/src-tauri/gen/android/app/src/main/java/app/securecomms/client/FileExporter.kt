package app.securecomms.client

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.webkit.CookieManager
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

internal const val MAX_EXPORT_BYTES = 64L * 1024L * 1024L * 1024L

internal class FileExporter(private val contentResolver: ContentResolver) {
  fun exportDownload(
    treeUri: Uri,
    sourceUrl: String,
    suggestedName: String,
    requestedMimeType: String,
    requestProof: String,
    clientInstance: String,
    cancelled: AtomicBoolean?,
    expectedBytes: Long
  ) {
    if (cancelled?.get() == true) throw IllegalStateException("The file save was cancelled.")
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
      if (cancelled != null && (cancelled.get() ||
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
        if (cancelled == null) fileName else ".secure-comms-${UUID.randomUUID()}.part"
      ) ?: throw IllegalStateException("The file could not be created in the selected folder.")
      if (cancelled != null) {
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
          val maximum = if (cancelled == null) MAX_EXPORT_BYTES else expectedBytes
          val copied = copyWithLimit(input, outputFile, maximum, cancelled)
          if (cancelled != null && copied != expectedBytes) {
            throw IllegalStateException("The saved length did not match the approved offer.")
          }
        }
      }
      if (cancelled != null) {
        if (cancelled.get()) throw IllegalStateException("The file save was cancelled.")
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
}
