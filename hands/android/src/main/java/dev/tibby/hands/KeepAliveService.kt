package dev.tibby.hands

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager

/**
 * A foreground service that keeps the app's JavaScript (Mind, Mouth, Caller) alive while other
 * apps are on screen. Started when Tibby wakes. Uses the microphone type when RECORD_AUDIO is
 * granted (the Mouth listens), otherwise dataSync. While it runs it ticks the app's JavaScript
 * timers (see hands/src/timers.ts): with the app in the back, React Native gets no display frames
 * to fire them on.
 */
class KeepAliveService : Service() {
  companion object {
    const val CHANNEL = "tibby_keepalive"
    const val ID = 8765
    const val EXTRA_TEXT = "text"
    /** Extra on the launch intent when the app is opened from this notification. */
    const val FROM_NOTIFICATION = "tibby_from_notification"
    @Volatile var running = false
      private set
    private const val LOCK_MS = 30 * 60 * 1000L
    private const val RENEW_MS = 25 * 60 * 1000L
    private const val TICK_MS = 250L

    fun start(ctx: Context, text: String) {
      val i = Intent(ctx, KeepAliveService::class.java).putExtra(EXTRA_TEXT, text)
      ctx.startForegroundService(i)
    }

    fun stop(ctx: Context) {
      ctx.stopService(Intent(ctx, KeepAliveService::class.java))
    }
  }

  private var wake: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val text = intent?.getStringExtra(EXTRA_TEXT) ?: "Tibby is listening"
    val nm = getSystemService(NotificationManager::class.java)
    if (nm.getNotificationChannel(CHANNEL) == null) {
      nm.createNotificationChannel(NotificationChannel(CHANNEL, "Tibby", NotificationManager.IMPORTANCE_LOW))
    }
    val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      putExtra(FROM_NOTIFICATION, true)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val pi = launch?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
    val n = Notification.Builder(this, CHANNEL)
      .setContentTitle("Tibby")
      .setContentText(text)
      .setSmallIcon(applicationInfo.icon)
      .setOngoing(true)
      .setContentIntent(pi)
      .build()
    val mic = checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    val type = if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
    try {
      startForeground(ID, n, type)
    } catch (e: Exception) {
      Hub.log("keep-alive: microphone type refused (${e.message}); falling back to dataSync")
      startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    }
    if (wake == null) {
      wake = (getSystemService(POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tibby:keepalive").apply { setReferenceCounted(false) }
    }
    renew.run()
    handler.removeCallbacks(tick)
    handler.post(tick)
    running = true
    return START_STICKY
  }

  private val handler = android.os.Handler(android.os.Looper.getMainLooper())

  /**
   * The wake lock is taken for [LOCK_MS] and renewed every [RENEW_MS] while the service runs,
   * so it never lapses during a long session but can't leak for ever if the process dies.
   */
  private val renew = object : Runnable {
    override fun run() {
      wake?.acquire(LOCK_MS) // not reference counted: this just restarts the timeout
      handler.removeCallbacks(this)
      handler.postDelayed(this, RENEW_MS)
    }
  }

  /** Fires overdue JavaScript timers. Handler messages run without display frames. */
  private val tick = object : Runnable {
    override fun run() {
      TibbyHandsModule.emitTimerTick()
      handler.postDelayed(this, TICK_MS)
    }
  }

  override fun onDestroy() {
    handler.removeCallbacks(renew)
    handler.removeCallbacks(tick)
    running = false
    wake?.let { if (it.isHeld) it.release() }
    wake = null
    super.onDestroy()
  }
}
