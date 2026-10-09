package app.securecomms.client

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import java.util.concurrent.Executors

/** User-started peer connectivity, never a boot receiver or a capture service. */
class MessagingService : Service() {
  private val worker = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())
  private var closing = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      START -> {
        if (!closing) {
          try {
            val manager = getSystemService(NotificationManager::class.java)
            if (!NotificationManagerCompat.from(this).areNotificationsEnabled() ||
              (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                manager.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE)) {
              stopSelf()
              return START_NOT_STICKY
            }
            showNotification("Receiving messages in the background")
            setBackgroundActive(true)
            active = true
          } catch (_: RuntimeException) {
            active = false
            setBackgroundActive(false)
            stopSelf()
          }
        }
      }
      CLOSE -> if (active) closeApp() else stopSelf()
      else -> if (!active) stopSelf()
    }
    return START_NOT_STICKY
  }

  private fun showNotification(text: String) {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(
        CHANNEL, "Background messaging", NotificationManager.IMPORTANCE_LOW
      ).apply { setShowBadge(false); lockscreenVisibility = android.app.Notification.VISIBILITY_PRIVATE })
    }
    val open = PendingIntent.getActivity(this, 0,
      Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val close = PendingIntent.getService(this, 1,
      Intent(this, MessagingService::class.java).setAction(CLOSE),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_messaging_notification)
      .setContentTitle("Secure Comms is running")
      .setContentText(text)
      .setContentIntent(open)
      .setOngoing(true)
      .setSilent(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .addAction(R.drawable.ic_messaging_notification, "Close", close)
      .build()
    ServiceCompat.startForeground(this, NOTIFICATION, notification,
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
  }

  private fun closeApp() {
    if (closing || !active) return
    closing = true
    showNotification("Closing Secure Comms…")
    // Suspend the WebView first so capture cannot outlive a full close.
    MainActivity.pauseCurrentContent()
    worker.execute {
      val stopped = shutdownBackend()
      main.post {
        if (stopped) {
          active = false
          setBackgroundActive(false)
          stopForeground(STOP_FOREGROUND_REMOVE)
          stopSelf()
          MainActivity.finishCurrentTask()
        } else {
          closing = false
          showNotification("Secure Comms could not close. Tap Close to try again.")
        }
      }
    }
  }

  override fun onDestroy() {
    if (active) {
      setBackgroundActive(false)
      if (!MainActivity.hasCurrentActivity()) worker.execute { shutdownBackend() }
    }
    active = false
    worker.shutdown()
    super.onDestroy()
  }

  companion object {
    const val START = "app.securecomms.client.MESSAGING_START"
    private const val CLOSE = "app.securecomms.client.MESSAGING_CLOSE"
    private const val CHANNEL = "background-messaging"
    private const val NOTIFICATION = 1001
    @Volatile var active = false
      private set
    @JvmStatic private external fun setBackgroundActive(enabled: Boolean)
    @JvmStatic private external fun shutdownBackend(): Boolean
  }
}
