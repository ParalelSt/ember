package app.ember.music

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Downloads whatever the index says is pending, one track at a time, as a
 *  foreground service so a pinned playlist finishes with the app closed.
 *  Failures are per track (retry once, then mark failed and move on); a
 *  cancelled pin drops its pending items and any half-written file. */
class OfflineDownloadService : Service() {
    companion object {
        const val TAG = "EmberOffline"
        const val CHANNEL = "ember.downloads"
        private const val ACTION_CANCEL = "app.ember.music.CANCEL_PIN"
        val failed = java.util.Collections.synchronizedMap(HashMap<String, MutableSet<String>>()) // pinId -> trackIds
        /** pinId -> why that pin's first permanent failure happened: "auth",
         *  "storage" or "http". First failure wins, so the reason describes the
         *  problem the user has to fix rather than whatever failed last. Cleared
         *  alongside `failed` whenever the pin is re-synced. */
        val failedReason = java.util.Collections.synchronizedMap(HashMap<String, String>()) // pinId -> reason
        val cancelled = java.util.Collections.synchronizedSet(HashSet<String>())
        @Volatile var current: JSONObject? = null   // { id, done, total, title }
        /** Set by the plugin on the main thread, called from the download executor. */
        @Volatile var listener: ((JSONObject?) -> Unit)? = null

        fun start(ctx: Context) { androidx.core.content.ContextCompat.startForegroundService(ctx, Intent(ctx, OfflineDownloadService::class.java)) }
        /** Starts the downloader when the index still has work: a drain cut
         *  off by the process going away is otherwise only picked up again
         *  by a sticky restart, which Android may never do (force stop, an
         *  OEM's task killer), and its list sat part-downloaded with no
         *  failure and no Retry. Called when the app starts. */
        fun resumePending(ctx: Context, store: OfflineStore) {
            // Work a drain would actually take: not what this process already
            // gave up on (that waits for Retry), not a cancelled pin.
            val work = store.pending().any { (pinId, t) -> pinId !in cancelled && failed[pinId]?.contains(t.getString("id")) != true } ||
                store.pendingExports().isNotEmpty()
            if (!work) return
            runCatching { start(ctx) }.onFailure {
                NativeLog.warn("offline", "could not resume pending downloads: " + (it.message ?: it.javaClass.simpleName))
            }
        }
        fun cancel(ctx: Context, pinId: String) { cancelled.add(pinId); ctx.startService(Intent(ctx, OfflineDownloadService::class.java).setAction(ACTION_CANCEL)) }
    }

    private val io = Executors.newSingleThreadExecutor()

    /** Artwork for YouTube/Jamendo tracks is an absolute third-party URL, and
     *  `ServerApi.http` attaches the Ember `pb_auth` cookie to EVERY request it
     *  makes, so fetching art through it would hand the user's session cookie
     *  to hosts that have no business seeing it. Art off the Ember server
     *  itself still goes through the authed client (it needs the cookie). */
    private val plainHttp: OkHttpClient by lazy {
        OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).build()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /** Set once the service has to stop: the drain in flight starts no
     *  further track. */
    @Volatile private var stopping = false

    /** Android 15 gives a dataSync foreground service six hours a day; when
     *  they are used up it calls this, and a service still running a few
     *  seconds later crashes the app (music included). Stop now: the track
     *  being fetched finishes or is dropped, the rest stays pending in the
     *  index for the next start (a pin, a retry, the next app launch). */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopping = true
        NativeLog.warn("service", "download service out of foreground time: stopping, the rest waits for the next start")
        androidx.core.app.ServiceCompat.stopForeground(this, androidx.core.app.ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        // The executor's thread is a non-daemon core thread that never times
        // out, so without this every service lifecycle would leak one.
        io.shutdown()
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Android can refuse the foreground start (Android 12+ from the
        // background, Android 15 once the dataSync quota is used up) by
        // throwing ForegroundServiceStartNotAllowedException, an
        // IllegalStateException (caught as that: the subclass is API 31+).
        // Thrown here, on the main thread, it took the app down. Stop instead:
        // the work stays pending in the index for the next start, and not
        // sticky, so Android does not restart us into the same refusal.
        try {
            startForeground(1, notification("Preparing downloads…"))
        } catch (e: IllegalStateException) {
            NativeLog.error(
                "service",
                "download service could not start: " + (e.message ?: e.javaClass.simpleName),
                JSONObject().put("type", e.javaClass.name),
            )
            listener?.invoke(null)
            stopSelf(startId)
            return START_NOT_STICKY
        }
        NativeLog.info("service", "download service started", JSONObject().put("startId", startId))
        // Every start queues a drain; the single-thread executor serialises
        // them, and a drain that finds nothing pending exits immediately.
        //
        // Gating this on an "already running" flag was a bug: a pin landing
        // after the running drain's last pending() check but before it cleared
        // the flag was dropped by BOTH sides, and its track sat undownloaded
        // until some unrelated pin restarted the service. There is no such gap
        // when the request is queued unconditionally, and the cost of the
        // occasional redundant drain is one pending() call.
        // A drain that throws would kill the executor's worker thread and take
        // the app down with it (an uncaught exception on a pool thread reaches
        // the default handler). The failure is worth a report, not a crash, so
        // catch it here: the finally inside drain() has already stopped the
        // service by this point.
        io.execute {
            try {
                drain(startId)
            } catch (t: Throwable) {
                NativeLog.error(
                    "service",
                    "download drain crashed: " + (t.message ?: t.javaClass.simpleName),
                    JSONObject().put("type", t.javaClass.name),
                )
                Log.e(TAG, "drain crashed", t)
            }
        }
        return START_STICKY
    }

    private fun drain(startId: Int) {
        val baseUrl = ServerConfig.baseUrl(this)
        val api = ServerApi(baseUrl) { CookieManager.getInstance().getCookie(baseUrl) }
        // A foreground service does not keep the CPU or Wi-Fi awake: with the
        // screen off the download stalled until the phone was woken again.
        // Held for the whole drain and refreshed per track, so a hung request
        // cannot keep the phone awake for more than LOCK_TIMEOUT_MS.
        val locks = DownloadLocks(this)
        locks.acquire()
        val dataSaver = AutoCachePrefs.dataSaver(getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE))
        try {
            // The downloading itself lives in OfflineDownloader so it can be
            // unit tested; all this shell adds is the progress notification and
            // the `offline` event the WebView listens to.
            OfflineDownloader(
                store = OfflineStore.shared(this),
                baseUrl = baseUrl,
                authed = api.http,
                plain = plainHttp,
                cacheDir = cacheDir,
                onStart = { pin, progress ->
                    locks.acquire()
                    current = progress
                    listener?.invoke(progress)
                    startForeground(1, notification("${pin.name}: ${progress.getInt("done") + 1} of ${progress.getInt("total")}"))
                },
                onDone = { listener?.invoke(null) },
                keepGoing = { !stopping },
                // A song already whole in the auto cache is copied from there
                // (no data used), and its cache copy goes once it is saved.
                // Only the copy the listener wants: with Data saver off, a
                // small copy cached while it was on is fetched again in full.
                fromCache = { id, dest ->
                    val cache = MediaCache.shared(this)
                    DataSaver.isLow(cache, id) == dataSaver && MediaCache.copyWhole(cache, id, dest)
                },
                saved = { id -> MediaCache.dropDownloaded(MediaCache.shared(this), { it == id }) },
                audioUrl = { DataSaver.url(it, dataSaver) },
                // Saved song files: a copy in Music/Ember, where the phone
                // allows it without a permission (Android 10 and newer).
                publish = if (PublicMusic.supported()) { name, mime, src -> PublicMusic.write(this, name, mime, src) } else null,
                unpublish = { uri -> PublicMusic.delete(this, uri) },
            ).drain()
        } finally {
            locks.release()
            cancelled.clear(); current = null
            listener?.invoke(null)
            // stopSelfResult, not stopSelf: it only stops when startId is still
            // the most recent start, so a pin that arrived while this drain was
            // working keeps the service (and its notification) alive for the
            // drain it queued behind us.
            // ServiceCompat, not Service.stopForeground(int): the int overload is
            // API 24+ and minSdk here is 23, so a plain call would crash on 23.
            if (stopSelfResult(startId)) {
                androidx.core.app.ServiceCompat.stopForeground(this, androidx.core.app.ServiceCompat.STOP_FOREGROUND_REMOVE)
                NativeLog.info("service", "download service stopped", JSONObject().put("startId", startId))
            }
        }
    }

    private fun notification(text: String): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) nm.createNotificationChannel(NotificationChannel(CHANNEL, "Downloads", NotificationManager.IMPORTANCE_LOW))
        return NotificationCompat.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.stat_sys_download).setContentTitle("Ember downloads").setContentText(text).setOngoing(true).build()
    }
}

/** The partial wake lock and Wi-Fi lock a download drain holds. Not reference
 *  counted, so acquire() again only pushes the timeout out. */
internal class DownloadLocks(context: Context) {
    private val wake: PowerManager.WakeLock? = (context.getSystemService(Context.POWER_SERVICE) as PowerManager?)
        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ember:offline-download")?.apply { setReferenceCounted(false) }
    @Suppress("DEPRECATION")
    private val wifi: WifiManager.WifiLock? = runCatching {
        (context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager?)
            ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "ember:offline-download")?.apply { setReferenceCounted(false) }
    }.getOrNull()

    fun acquire() {
        runCatching { wake?.acquire(LOCK_TIMEOUT_MS) }
        runCatching { wifi?.acquire() }
    }

    fun release() {
        runCatching { if (wake?.isHeld == true) wake.release() }
        runCatching { if (wifi?.isHeld == true) wifi.release() }
    }

    companion object {
        /** Longer than any one track can take with the client's timeouts. */
        const val LOCK_TIMEOUT_MS = 10 * 60 * 1000L
    }
}
