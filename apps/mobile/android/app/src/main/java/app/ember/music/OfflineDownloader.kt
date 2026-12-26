package app.ember.music

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.Collections

/** The download drain itself: pick the next pending track, fetch it, retry
 *  once, record why it gave up, repeat until nothing is pending.
 *
 *  Split out of OfflineDownloadService so the rules that matter (retry, cancel,
 *  failure reasons, what counts as a usable response) can be driven
 *  synchronously from a JVM test against MockWebServer. The service is only the
 *  threading and foreground-notification shell around this.
 *
 *  The failed / failedReason / cancelled sets stay on OfflineDownloadService
 *  rather than being injected here: they are process-wide state the Capacitor
 *  plugin writes too (pin, unpin, retry), and a second copy would drift. */
class OfflineDownloader(
    private val store: OfflineStore,
    private val baseUrl: String,
    /** For URLs on the Ember server: carries the session cookie. */
    private val authed: OkHttpClient,
    /** For everything else, so the cookie never leaves the Ember host. */
    private val plain: OkHttpClient,
    private val cacheDir: File,
    /** About to download this track of this pin (progress is the payload the
     *  web side gets: `{ id, done, total, title }`). */
    private val onStart: (pin: OfflineStore.Pin, progress: JSONObject) -> Unit = { _, _ -> },
    /** That track is finished, one way or another. */
    private val onDone: () -> Unit = {},
    /** Asked before each track: false ends the drain (the service has to
     *  stop, see OfflineDownloadService.onTimeout). What is left stays
     *  pending for the next start. */
    private val keepGoing: () -> Boolean = { true },
    /** Copies the song out of the auto cache into the file given, when it is
     *  whole there: a download then costs no data. False means fetch it. */
    private val fromCache: (trackId: String, dest: File) -> Boolean = { _, _ -> false },
    /** The song is saved for offline: drop its auto cache copy, so it is
     *  not kept twice (MediaCache.dropDownloaded). */
    private val saved: (trackId: String) -> Unit = {},
    /** The URL the song's audio is fetched from (Data saver). */
    private val audioUrl: (String) -> String = { it },
    /** Writes a saved song's file into Music/Ember (PublicMusic.write).
     *  Null where the phone cannot without a permission (Android 9 and
     *  older): the song is then kept for Ember only. */
    private val publish: ((displayName: String, mime: String, src: File) -> PublicMusic.Written)? = null,
    /** Deletes a file publish wrote (a song removed while it was written). */
    private val unpublish: (uri: String) -> Unit = {},
    /** Waits between asks while the host builds a saved song's file. */
    private val sleep: (ms: Long) -> Unit = { Thread.sleep(it) },
) {
    companion object {
        /** How long a saved song waits, in all, for the host to build its
         *  file (it answers 202 meanwhile) before the save counts as failed. */
        const val SAVE_WAIT_MS = 10 * 60_000L
    }

    private val failed get() = OfflineDownloadService.failed
    private val failedReason get() = OfflineDownloadService.failedReason

    private object CancelledSentinel

    private fun isCancelled(pinId: String) = pinId in OfflineDownloadService.cancelled

    fun drain() {
        cacheDir.mkdirs()
        while (keepGoing()) {
            val next = store.pending().firstOrNull { (pinId, t) ->
                !isCancelled(pinId) && failed[pinId]?.contains(t.getString("id")) != true
            } ?: break
            val (pinId, track) = next
            val pin = store.pins().firstOrNull { it.id == pinId } ?: continue
            val (done, total) = store.progress(pin)
            onStart(pin, JSONObject().put("id", pinId).put("done", done).put("total", total).put("title", track.optString("title")))
            var reason: Any? = download(pinId, track)
            // A pin cancelled mid-track is done: neither retry it nor record a
            // failure the user would then see on a pin they just dropped.
            val wasCancelled = isCancelled(pinId)
            if (reason != null && !wasCancelled) reason = download(pinId, track)
            if (reason is String && !wasCancelled) {
                // The only place this failure becomes visible to the user: the
                // web logger picks the event up and a bug report carries it.
                // Emitted here rather than in the service shell because this is
                // where "gave up on this track" is actually decided.
                NativeLog.error("offline", "download failed: $reason", JSONObject()
                    .put("pinId", pinId).put("trackId", track.getString("id")).put("reason", reason))
                // Every pin that lists the song failed on it, not just the one
                // it was fetched for: another list holding it would otherwise
                // show it as neither downloaded nor failed, with no Retry.
                val trackId = track.getString("id")
                for (p in (store.pinsWith(trackId) + pinId).distinct()) {
                    if (isCancelled(p)) continue
                    failed.getOrPut(p) { Collections.synchronizedSet(HashSet()) }.add(trackId)
                    // putIfAbsent is API 24 and minSdk here is 23, so do it by hand.
                    synchronized(failedReason) { if (failedReason[p] == null) failedReason[p] = reason }
                }
            }
            onDone()
        }
        exportSaved()
    }

    /** The Music/Ember copies of saved songs whose app copy is there: after
     *  the downloads, so a song plays in Ember as soon as it can. */
    fun exportSaved() {
        for (e in store.pendingExports()) {
            if (!keepGoing()) return
            if (publish == null) { store.markExportSkipped(e.id); continue }
            val pin = store.pins().firstOrNull { it.id == OfflineStore.SAVED_PIN } ?: return
            val (done, total) = store.progress(pin)
            onStart(pin, JSONObject().put("id", pin.id).put("done", done).put("total", total)
                .put("title", store.track(e.id)?.optString("title") ?: ""))
            var reason = exportOne(e)
            if (reason == "http") reason = exportOne(e)
            if (reason != null && store.savedEntry(e.id) != null) {
                NativeLog.error("offline", "saving to Music failed: $reason", JSONObject().put("trackId", e.id).put("reason", reason))
                store.markExportFailed(e.id, reason)
            }
            onDone()
        }
    }

    /** One Music copy. Null on success, else why it failed. */
    private fun exportOne(e: OfflineStore.Saved): String? {
        var tmp: File? = null
        try {
            val src: File
            val mime: String?
            if (e.tagged && store.audioFileFor(e.id).exists()) {
                src = store.audioFileFor(e.id); mime = e.mime
            } else {
                // The app copy came from elsewhere (another pin, the auto
                // cache): the tagged file is fetched for Music alone.
                val part = File(cacheDir, "save-" + store.safeId(e.id) + ".part").also { tmp = it }
                val url = absolute(e.fileUrl)
                var type: String? = null
                openSaveFile(url, null).use { res ->
                    val fail = refusal(res)
                    if (fail != null) return fail
                    type = res.header("Content-Type")
                    res.body!!.byteStream().use { input -> part.outputStream().use { input.copyTo(it) } }
                }
                src = part; mime = type
            }
            val name = PublicMusic.displayName(e.stem, mime)
            val written = publish!!(name, PublicMusic.mimeFor(PublicMusic.extFor(mime)), src)
            // Removed from Saved songs while the copy was written: it goes too.
            if (store.savedEntry(e.id) == null) { runCatching { unpublish(written.uri) }; return null }
            store.markExported(e.id, written.uri, written.displayName)
            return null
        } catch (ex: Exception) {
            Log.w(OfflineDownloadService.TAG, "${e.id}: saving to Music: ${ex.message}")
            return if (isOutOfSpace(ex)) "storage" else "http"
        } finally {
            tmp?.delete()
        }
    }

    private fun absolute(url: String) = if (url.startsWith("http")) url else baseUrl + url

    /** The host's tagged file for a saved song. Building it can take longer
     *  than a read timeout (a fetch, a queue, ffmpeg), so the host answers
     *  202 (or 503 busy) with Retry-After meanwhile, and this asks again,
     *  up to SAVE_WAIT_MS in all. The caller closes what comes back; a 202
     *  that is still there at the end is no song (see [refusal]). */
    private fun openSaveFile(url: String, pinId: String?): okhttp3.Response {
        var waited = 0L
        while (true) {
            val res = clientFor(url).newCall(Request.Builder().url(url).build()).execute()
            val again = res.code == 202 || res.code == 503
            if (!again || waited >= SAVE_WAIT_MS || !keepGoing() || (pinId != null && isCancelled(pinId))) return res
            val after = (res.header("Retry-After")?.toLongOrNull() ?: 3L).coerceIn(1L, 10L) * 1000L
            res.close()
            sleep(after)
            waited += after
        }
    }

    /** Why a response is no audio to keep, or null when it is. */
    private fun refusal(res: okhttp3.Response): String? {
        if (!res.isSuccessful || res.code == 202) {
            Log.w(OfflineDownloadService.TAG, "HTTP ${res.code} for ${res.request.url.encodedPath}")
            return if (res.code == 401) "auth" else "http"
        }
        val type = res.header("Content-Type").orEmpty()
        val landedOnAuth = res.request.url.encodedPath.startsWith("/auth")
        if (landedOnAuth || type.startsWith("text/html") || type.startsWith("application/json")) return if (landedOnAuth) "auth" else "http"
        return null
    }

    /** One track: audio (required) then artwork (best effort).
     *  Returns null on success, or the reason the track failed.
     *  Returns CancelledSentinel if cancelled mid-download. */
    fun download(pinId: String, track: JSONObject): Any? {
        val id = track.getString("id")
        val stream = track.optString("streamUrl")
        // A saved song's app copy is its tagged file, in full quality (never
        // the Data saver copy): the Music copy is then a plain copy of it.
        val savedEntry = if (pinId == OfflineStore.SAVED_PIN) store.savedEntry(id) else null
        val url = if (savedEntry != null) absolute(savedEntry.fileUrl) else audioUrl(if (stream.startsWith("http")) stream else baseUrl + stream)
        val tmp = File(cacheDir, "dl-" + store.safeId(id) + ".part")
        var mime: String? = null
        try {
            val reused = savedEntry == null && runCatching { fromCache(id, tmp) }.getOrDefault(false)
            val call = { if (savedEntry != null) openSaveFile(url, pinId) else clientFor(url).newCall(Request.Builder().url(url).build()).execute() }
            if (!reused) call().use { res ->
                // Still building when the wait ran out: no song to keep.
                if (savedEntry != null && (res.code == 202 || res.header("Content-Type").orEmpty().startsWith("application/json"))) {
                    Log.w(OfflineDownloadService.TAG, "$id: the host was still building the file")
                    return "http"
                }
                if (!res.isSuccessful) {
                    Log.w(OfflineDownloadService.TAG, "$id: HTTP ${res.code}")
                    // 401 survived ServerApi's one retry with a fresh cookie, so
                    // the session really is gone: the user has to sign in again.
                    return if (res.code == 401) "auth" else "http"
                }
                // A signed-out session is answered with a redirect to the sign-in
                // page, which OkHttp follows to a 200 HTML body. Saving that as
                // audio looks like success and only fails at play time, so any
                // non-audio body counts as a failure here.
                val type = res.header("Content-Type").orEmpty()
                val landedOnAuth = res.request.url.encodedPath.startsWith("/auth")
                if (landedOnAuth || type.startsWith("text/html")) {
                    Log.w(OfflineDownloadService.TAG, "$id: got ${type.ifEmpty { "no content type" }} from ${res.request.url.encodedPath}")
                    return if (landedOnAuth) "auth" else "http"
                }
                mime = type
                res.body!!.byteStream().use { input -> tmp.outputStream().use { input.copyTo(it) } }
            }
            // Cancelled while these bytes were in flight: they belong to a pin
            // the user has dropped, so throw the part file away rather than
            // committing a download nobody asked for any more.
            if (isCancelled(pinId)) { tmp.delete(); return CancelledSentinel }
            store.commitAudio(id, tmp)
            if (savedEntry != null && store.audioFileFor(id).exists()) store.markTagged(id, mime)
            if (store.audioFileFor(id).exists()) runCatching { saved(id) }
            // Uploads carry a relative artwork URL (/api/uploads/<id>/art),
            // the same shape as their streamUrl, so resolve it against the
            // server the same way. YouTube and Jamendo art stays absolute.
            val rawArt = track.optString("artworkUrl")
            val art = if (rawArt.isEmpty() || rawArt.startsWith("http")) rawArt else baseUrl + rawArt
            if (art.isNotEmpty()) runCatching {
                clientFor(art).newCall(Request.Builder().url(art).build()).execute().use { res ->
                    if (!res.isSuccessful) {
                        Log.w(OfflineDownloadService.TAG, "$id: art HTTP ${res.code}")
                        return@use
                    }
                    val type = res.header("Content-Type").orEmpty()
                    val landedOnAuth = res.request.url.encodedPath.startsWith("/auth")
                    if (landedOnAuth || type.startsWith("text/html")) {
                        Log.w(OfflineDownloadService.TAG, "$id: art got ${type.ifEmpty { "no content type" }} from ${res.request.url.encodedPath}")
                        return@use
                    }
                    // .part like the audio file, and deleted on a failed copy, so
                    // a half-written cover never lingers in the cache.
                    val a = File(cacheDir, "art-" + store.safeId(id) + ".part")
                    runCatching { res.body!!.byteStream().use { i -> a.outputStream().use { i.copyTo(it) } } }
                        .onFailure { a.delete(); throw it }
                    store.commitArt(id, a)
                }
            }
            return null
        } catch (e: Exception) {
            Log.w(OfflineDownloadService.TAG, "$id: ${e.message}"); tmp.delete()
            return if (isOutOfSpace(e)) "storage" else "http"
        }
    }

    /** The authed client only when the URL is served by the Ember server, so
     *  the session cookie never leaves that host. Audio needs this too: Jamendo
     *  tracks carry an absolute third-party streamUrl. */
    private fun clientFor(url: String): OkHttpClient =
        if (runCatching { java.net.URI(url).host.equals(java.net.URI(baseUrl).host, ignoreCase = true) }.getOrDefault(false))
            authed else plain

    /** A full disk reaches us as an IOException (or an ErrnoException cause)
     *  naming ENOSPC. Matching on the message rather than the type matters
     *  because a dropped connection is an IOException too, and calling that
     *  "not enough storage" would send the user chasing the wrong problem. */
    private fun isOutOfSpace(e: Throwable): Boolean {
        var t: Throwable? = e
        while (t != null) {
            val m = t.message.orEmpty()
            if (m.contains("ENOSPC") || m.contains("No space left", ignoreCase = true)) return true
            t = t.cause
        }
        return false
    }
}
