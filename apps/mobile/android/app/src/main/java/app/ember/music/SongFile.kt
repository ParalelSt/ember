package app.ember.music

import android.content.Intent
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.io.OutputStream

/** The host's tagged song file (`/api/tracks/<id>/file`): asking for it,
 *  waiting while it is built, and telling a song from a refusal. Shared by
 *  "Save song file" (OfflineDownloader) and "Download file" ([copyTo], from
 *  EmberOfflinePlugin.saveAs). */
object SongFile {
    /** How long a save waits, in all, for the host to build the file (it
     *  answers 202 meanwhile) before it counts as failed. */
    const val WAIT_MS = 10 * 60_000L

    /** Only a path on the Ember server: the session cookie goes with it. */
    fun isHostRoute(fileUrl: String): Boolean = fileUrl.startsWith("/api/tracks/")

    /** Building the file can take longer than a read timeout (a fetch, a
     *  queue, ffmpeg), so the host answers 202 (or 503 busy) with
     *  Retry-After meanwhile, and this asks again, up to WAIT_MS in all or
     *  until [keepGoing] says no. The caller closes what comes back; a 202
     *  that is still there at the end is no song (see [refusal]). */
    fun open(client: OkHttpClient, url: String, sleep: (ms: Long) -> Unit, keepGoing: () -> Boolean = { true }): Response {
        var waited = 0L
        while (true) {
            val res = client.newCall(Request.Builder().url(url).build()).execute()
            val again = res.code == 202 || res.code == 503
            if (!again || waited >= WAIT_MS || !keepGoing()) return res
            val after = (res.header("Retry-After")?.toLongOrNull() ?: 3L).coerceIn(1L, 10L) * 1000L
            res.close()
            sleep(after)
            waited += after
        }
    }

    /** Why a response is no audio to keep, or null when it is. */
    fun refusal(res: Response): String? {
        if (!res.isSuccessful || res.code == 202) {
            Log.w(OfflineDownloadService.TAG, "HTTP ${res.code} for ${res.request.url.encodedPath}")
            return if (res.code == 401) "auth" else "http"
        }
        val type = res.header("Content-Type").orEmpty()
        val landedOnAuth = res.request.url.encodedPath.startsWith("/auth")
        if (landedOnAuth || type.startsWith("text/html") || type.startsWith("application/json")) return if (landedOnAuth) "auth" else "http"
        return null
    }

    /** A full disk reaches us as an IOException (or an ErrnoException cause)
     *  naming ENOSPC. Matching on the message rather than the type matters
     *  because a dropped connection is an IOException too, and calling that
     *  "not enough storage" would send the user chasing the wrong problem. */
    fun isOutOfSpace(e: Throwable): Boolean {
        var t: Throwable? = e
        while (t != null) {
            val m = t.message.orEmpty()
            if (m.contains("ENOSPC") || m.contains("No space left", ignoreCase = true)) return true
            t = t.cause
        }
        return false
    }

    /** Fetches the file into what [out] opens, which happens only once the
     *  host really sends a song. Null when all of it arrived, else why not
     *  ("auth", "storage", "http"). Blocking. */
    fun copyTo(client: OkHttpClient, url: String, sleep: (ms: Long) -> Unit = { Thread.sleep(it) }, out: () -> OutputStream): String? =
        try {
            open(client, url, sleep).use { res ->
                refusal(res) ?: run {
                    val body = res.body!!
                    val expected = body.contentLength()
                    val copied = out().use { o -> body.byteStream().use { it.copyTo(o) } }
                    if (copied == 0L || (expected >= 0 && copied != expected)) throw IOException("got $copied of $expected bytes")
                    null
                }
            }
        } catch (e: Exception) {
            Log.w(OfflineDownloadService.TAG, "saving to a picked place: ${e.message}")
            if (isOutOfSpace(e)) "storage" else "http"
        }

    /** The reason as the page's saveError reads it. */
    fun message(reason: String): String = when (reason) {
        "auth" -> "401: sign in again to save songs"
        "storage" -> "Not enough space"
        else -> "the song did not arrive, try again"
    }

    /** The system's "Save as" screen, suggesting [stem] with the extension
     *  of [mime]. */
    fun saveAsIntent(stem: String, mime: String?): Intent =
        Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(PublicMusic.mimeFor(PublicMusic.extFor(mime)))
            .putExtra(Intent.EXTRA_TITLE, PublicMusic.displayName(stem, mime))
}
