package app.ember.music

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import org.json.JSONObject
import java.net.URI

/** How the app opens with no network (EmberActivity's cold start).
 *
 *  The page keeps a snapshot of its own build in a service worker
 *  (apps/web/public/shell-sw.js) and tells the app when one is complete
 *  (EmberApp.shellReady, apps/web/lib/shellSw/client.ts). With no validated
 *  network and a snapshot on record, the app opens the server URL with
 *  `?ember-offline=1`: the worker answers from the snapshot at once, and the
 *  real UI opens with the downloads. Without a snapshot it opens the bundled
 *  offline.html straight away, as before. offline.html also stays the last
 *  resort: the page must say it started (EmberApp.shellBooted) within
 *  [BOOT_TIMEOUT_MS], and a failed main-frame load goes there through
 *  Capacitor's errorPath.
 *
 *  The decision is a pure function so it is tested without a WebView. */
object OfflineShell {
    const val PREFS = "ember_offline_shell"
    /** Logcat tag of every step, for an emulator run to wait on. */
    const val TAG = "EmberShell"
    private const val KEY_BUILD = "buildId"
    private const val KEY_ORIGIN = "origin"
    /** The worker's hint (OFFLINE_HINT in apps/web/public/shell-sw/policy.js). */
    const val HINT = "ember-offline=1"
    /** How long the cached shell gets to start before offline.html takes
     *  over: long enough for a slow phone to parse the app's scripts from
     *  disk, short enough that a broken snapshot is not a long blank screen. */
    const val BOOT_TIMEOUT_MS = 6_000L

    enum class ColdStart {
        /** The ordinary start: Capacitor's own load of the server URL. */
        SERVER,
        /** The server URL with the hint: the service worker's snapshot. */
        SHELL,
        /** The bundled offline.html. */
        OFFLINE_PAGE,
    }

    /** A complete snapshot the page reported: its build and the server
     *  origin it lives on (a snapshot is only reachable on its own origin). */
    data class Snapshot(val buildId: String, val origin: String)

    fun coldStart(validatedNetwork: Boolean, snapshot: Snapshot?, serverUrl: String?): ColdStart {
        if (validatedNetwork) return ColdStart.SERVER
        if (snapshot == null || serverUrl == null) return ColdStart.OFFLINE_PAGE
        if (!secureContext(serverUrl)) return ColdStart.OFFLINE_PAGE
        if (originOf(serverUrl) != snapshot.origin) return ColdStart.OFFLINE_PAGE
        return ColdStart.SHELL
    }

    /** scheme://host[:port], lower case, or null for an address that is not
     *  an absolute http(s) URL. */
    fun originOf(url: String): String? = runCatching {
        val u = URI(url)
        val scheme = u.scheme?.lowercase() ?: return null
        val host = u.host?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (u.port == -1) "$scheme://$host" else "$scheme://$host:${u.port}"
    }.getOrNull()

    /** Service workers only run in a secure context: https, or http on the
     *  device itself (localhost, which `adb reverse` forwards to a dev Mac).
     *  A plain http LAN host gets no worker, so it keeps offline.html. */
    fun secureContext(url: String): Boolean {
        val u = runCatching { URI(url) }.getOrNull() ?: return false
        return when (u.scheme?.lowercase()) {
            "https" -> true
            "http" -> u.host?.lowercase() in setOf("localhost", "127.0.0.1", "[::1]", "::1")
            else -> false
        }
    }

    /** The server URL with the hint added, path and query kept. */
    fun hintedUrl(url: String): String {
        val u = URI(url)
        val path = if (u.rawPath.isNullOrEmpty()) "/" else u.rawPath
        val query = if (u.rawQuery.isNullOrEmpty()) HINT else "${u.rawQuery}&$HINT"
        val fragment = u.rawFragment?.let { "#$it" } ?: ""
        return "${u.scheme}://${u.rawAuthority}$path?$query$fragment"
    }

    /** One step of the offline start: to logcat (TAG) for whoever watches
     *  the device, and to NativeLog so it reaches the bug report. */
    @JvmStatic
    fun note(message: String, buildId: String?, warn: Boolean) {
        if (warn) Log.w(TAG, message + (buildId?.let { " ($it)" } ?: "")) else Log.i(TAG, message + (buildId?.let { " ($it)" } ?: ""))
        val data = buildId?.let { JSONObject().put("buildId", it) }
        if (warn) NativeLog.warn("offline", message, data) else NativeLog.info("offline", message, data)
    }

    fun prefs(context: Context): SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(prefs: SharedPreferences): Snapshot? {
        val build = prefs.getString(KEY_BUILD, null)
        val origin = prefs.getString(KEY_ORIGIN, null)
        if (build.isNullOrBlank() || origin.isNullOrBlank()) return null
        return Snapshot(build, origin)
    }

    /** Records what the page reported; a null or blank build, or no origin,
     *  clears the record. True when the record changed. */
    fun save(prefs: SharedPreferences, buildId: String?, origin: String?): Boolean {
        val next = if (buildId.isNullOrBlank() || origin.isNullOrBlank()) null else Snapshot(buildId, origin)
        if (next == load(prefs)) return false
        val edit = prefs.edit()
        if (next == null) edit.remove(KEY_BUILD).remove(KEY_ORIGIN)
        else edit.putString(KEY_BUILD, next.buildId).putString(KEY_ORIGIN, next.origin)
        // commit, not apply: a cold start straight after must see it.
        edit.commit()
        return true
    }
}
