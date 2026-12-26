package app.ember.music

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.webkit.CookieManager
import androidx.activity.result.ActivityResult
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.IOException

/** The web UI's handle on offline downloads: pin lists, read status, clear.
 *  Every change is also pushed as an `offline` event so the UI never polls.
 *
 *  The status shape (also the `offline` event payload) is:
 *
 *      {
 *        pins: [{ id, name, total, done, failed, failedReason, downloading, trackIds }],
 *        trackFiles: { [trackId]: absolutePath },   // downloaded audio
 *        artFiles:   { [trackId]: absolutePath },   // downloaded artwork, a subset
 *        totalBytes,
 *        progress?: { id, done, total, title }      // only while downloading
 *      }
 *
 *  Paths are absolute app-private files: the WebView cannot load them directly,
 *  it has to put them through `Capacitor.convertFileSrc`. */
@CapacitorPlugin(name = "EmberOffline")
class EmberOfflinePlugin : Plugin() {
    private companion object {
        /** Native diagnostics (see NativeLog), forwarded into the web logger. */
        const val EVENT_LOG = "nativeLog"
    }

    private val store by lazy { OfflineStore.shared(context) }

    /** Held so handleOnDestroy can tell OUR listener apart from a newer
     *  plugin instance's. Called by OfflineDownloadService from its own
     *  executor thread, not the main thread, so the notify has to hop over:
     *  notifyListeners ends up in the WebView's JS bridge, which Capacitor
     *  only guarantees is safe from the main thread. */
    private val progressListener: (JSONObject?) -> Unit = { progress ->
        val payload = status(progress)
        bridge.executeOnMainThread { notifyListeners("offline", payload) }
    }

    /** NativeLog's delivery path. Reports FALSE while the WebView has no
     *  `nativeLog` listener, because Capacitor silently drops an event with no
     *  listeners; refusing it instead keeps it buffered until the page is ready
     *  for it. Runs on whatever thread emitted the log (often a background
     *  executor), so the actual notify is posted to the main thread; the
     *  `hasListeners` gate itself is cheap and thread-safe to check inline. */
    private val logSink: (JSONObject) -> Boolean = { event ->
        if (!hasListeners(EVENT_LOG)) false
        else {
            bridge.executeOnMainThread { notifyListeners(EVENT_LOG, JSObject(event.toString())) }
            true
        }
    }

    override fun load() {
        OfflineDownloadService.listener = progressListener
        NativeLog.attach(logSink)
        // Downloads a killed process left half done. Off the main thread:
        // the index is read from disk and every pending file is checked.
        val ctx = context.applicationContext
        Thread { OfflineDownloadService.resumePending(ctx, OfflineStore.shared(ctx)) }.start()
    }

    /** Capacitor only delivers to listeners that already exist, so the events
     *  buffered before the page loaded have to be pushed the moment it
     *  subscribes: attach() drains them. */
    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    override fun addListener(call: PluginCall) {
        super.addListener(call)
        if (call.getString("eventName") == EVENT_LOG) NativeLog.attach(logSink)
    }

    override fun handleOnDestroy() {
        // The listener is a process-wide static: left set, it keeps this dead
        // plugin (and the WebView behind notifyListeners) reachable for the life
        // of the process. Only clear it if a newer instance has not taken over.
        if (OfflineDownloadService.listener === progressListener) OfflineDownloadService.listener = null
        NativeLog.detach(logSink)
        super.handleOnDestroy()
    }

    private fun status(progress: JSONObject? = OfflineDownloadService.current): JSObject {
        val pins = JSArray()
        // Saved song files are not a collection: their pin is reported as
        // `saved` below, never among the pins.
        for (p in store.pins().filter { it.id != OfflineStore.SAVED_PIN }) {
            val (done, total) = store.progress(p)
            pins.put(JSObject().put("id", p.id).put("name", p.name).put("total", total).put("done", done)
                .put("failed", OfflineDownloadService.failed[p.id]?.size ?: 0)
                // Explicit JSON null, not an absent key, so the web type
                // (failedReason: string | null) is honest about "no failures".
                .put("failedReason", OfflineDownloadService.failedReason[p.id] ?: JSONObject.NULL)
                .put("downloading", progress?.optString("id") == p.id)
                // Exact membership, not just the count: the web side decides a
                // pin is stale by comparing these ids against the live list.
                .put("trackIds", JSArray(p.trackIds)))
        }
        val files = JSObject()
        store.trackFiles().forEach { (id, f) -> files.put(id, f.absolutePath) }
        // Artwork lives in its own map because it is best effort: a track with
        // audio may have no art, and the web side must not read "no art" as
        // "not downloaded".
        val art = JSObject()
        store.artFiles().forEach { (id, f) -> art.put(id, f.absolutePath) }
        val out = JSObject().put("pins", pins).put("trackFiles", files).put("artFiles", art).put("totalBytes", store.totalBytes())
            .put("saved", savedStatus(store, OfflineDownloadService.failed[OfflineStore.SAVED_PIN], OfflineDownloadService.failedReason[OfflineStore.SAVED_PIN]))
        if (progress != null) out.put("progress", JSObject(progress.toString()))
        return out
    }

    @PluginMethod fun status(call: PluginCall) = call.resolve(status())

    /** "Save song file": keeps the song for Ember (pin SAVED_PIN, downloaded
     *  from `fileUrl`, the tagged file) and puts a copy in Music/Ember named
     *  `fileName` plus the extension of what the host sends. No permission
     *  prompt: MediaStore needs none for the app's own files. */
    @PluginMethod fun save(call: PluginCall) {
        val track = runCatching { call.getObject("track") }.getOrNull() ?: return reject(call, "save", "track required")
        val id = track.optString("id").ifEmpty { return reject(call, "save", "track id required") }
        val fileUrl = call.getString("fileUrl") ?: return reject(call, "save", "fileUrl required")
        if (!SongFile.isHostRoute(fileUrl)) return reject(call, "save", "fileUrl must be the host's file route")
        val stem = call.getString("fileName") ?: track.optString("title")
        if (store.savedEntry(id) == null && !hasRoomToSave(context.filesDir)) return reject(call, "save", "Not enough space")
        OfflineDownloadService.cancelled.remove(OfflineStore.SAVED_PIN)
        OfflineDownloadService.failed[OfflineStore.SAVED_PIN]?.remove(id)
        clearSavedReasonIfDone()
        if (!saving(call, "save") { store.addSaved(JSONObject(track.toString()), fileUrl, stem) }) return
        OfflineDownloadService.start(context)
        call.resolve(status()); notifyListeners("offline", status())
    }

    /** "Download file": the system's "Save as" screen, then the tagged file
     *  at `fileUrl` to the place picked there. The file is the user's: Ember
     *  keeps no record of it. Resolves `{ saved, name }`, or `{ cancelled }`
     *  when the user picked nothing. */
    @PluginMethod fun saveAs(call: PluginCall) {
        val fileUrl = call.getString("fileUrl") ?: return reject(call, "saveAs", "fileUrl required")
        if (!SongFile.isHostRoute(fileUrl)) return reject(call, "saveAs", "fileUrl must be the host's file route")
        val stem = call.getString("fileName") ?: runCatching { call.getObject("track") }.getOrNull()?.optString("title").orEmpty()
        try {
            startActivityForResult(call, SongFile.saveAsIntent(stem, call.getString("mime")), "saveAsPicked")
        } catch (e: ActivityNotFoundException) {
            reject(call, "saveAs", "no app on this phone can choose where to save")
        }
    }

    /** Public and not `internal`: Capacitor finds it by its plain name. The
     *  call is null when the app was restarted under the "Save as" screen and
     *  Capacitor could not restore it; a restored one still has its data, but
     *  the page that asked is gone and hears nothing. */
    @ActivityCallback
    fun saveAsPicked(call: PluginCall?, result: ActivityResult) {
        val uri = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        if (uri == null) { call?.resolve(JSObject().put("cancelled", true)); return }
        val ctx = context.applicationContext
        val fileUrl = call?.getString("fileUrl")?.takeIf(SongFile::isHostRoute)
        Thread {
            // The screen made an empty file, or the user chose to replace one
            // of theirs: that one goes only once writing over it has begun.
            var mayDelete = runCatching { ctx.contentResolver.openFileDescriptor(uri, "r")?.use { it.statSize == 0L } }.getOrNull() == true
            val failed = if (fileUrl == null) "http" else {
                val baseUrl = ServerConfig.baseUrl(ctx)
                val api = ServerApi(baseUrl) { CookieManager.getInstance().getCookie(baseUrl) }
                SongFile.copyTo(api.http, baseUrl + fileUrl) {
                    val out = ctx.contentResolver.openOutputStream(uri, "wt") ?: throw IOException("no stream for the picked file")
                    mayDelete = true
                    out
                }
            }
            if (failed == null) {
                call?.resolve(JSObject().put("saved", true).put("name", pickedName(ctx, uri)))
            } else {
                if (mayDelete) runCatching { DocumentsContract.deleteDocument(ctx.contentResolver, uri) }
                if (call != null) reject(call, "saveAs", SongFile.message(failed))
            }
        }.start()
    }

    /** The name the picked file has now (the user may have changed it). */
    private fun pickedName(ctx: Context, uri: Uri): String? = runCatching {
        ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
    }.getOrNull()

    /** Stops keeping a saved song; `deleteFile` also deletes its copy in
     *  Music/Ember (one the app wrote; after a reinstall it may not be the
     *  app's any more, and then it stays). */
    @PluginMethod fun removeSaved(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "removeSaved", "id required")
        val deleteFile = call.getBoolean("deleteFile", false) == true
        var removed: OfflineStore.Saved? = null
        if (!saving(call, "removeSaved") { removed = store.removeSaved(id) }) return
        OfflineDownloadService.failed[OfflineStore.SAVED_PIN]?.remove(id)
        clearSavedReasonIfDone()
        val uri = removed?.uri
        if (deleteFile && uri != null) PublicMusic.delete(context, uri)
        call.resolve(status()); notifyListeners("offline", status())
    }

    /** Tries a failed saved song again: its app copy, its Music copy, or both. */
    @PluginMethod fun retrySaved(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "retrySaved", "id required")
        if (store.savedEntry(id) == null) return reject(call, "retrySaved", "not saved")
        OfflineDownloadService.cancelled.remove(OfflineStore.SAVED_PIN)
        OfflineDownloadService.failed[OfflineStore.SAVED_PIN]?.remove(id)
        clearSavedReasonIfDone()
        if (!saving(call, "retrySaved") { store.resetExport(id) }) return
        OfflineDownloadService.start(context)
        call.resolve(status()); notifyListeners("offline", status())
    }

    private fun clearSavedReasonIfDone() {
        if (OfflineDownloadService.failed[OfflineStore.SAVED_PIN].isNullOrEmpty()) {
            OfflineDownloadService.failed.remove(OfflineStore.SAVED_PIN)
            OfflineDownloadService.failedReason.remove(OfflineStore.SAVED_PIN)
        }
    }

    /** The track JSON of one pin, in pin order. `status()` deliberately carries
     *  only ids and file paths, so the cold-start page (public/offline.html) has
     *  no titles to show without this. */
    @PluginMethod fun tracks(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "tracks", "id required")
        val pin = store.pins().firstOrNull { it.id == id } ?: return reject(call, "tracks", "no such pin")
        val out = JSArray()
        pin.trackIds.forEach { tid -> store.track(tid)?.let { out.put(it) } }
        call.resolve(JSObject().put("tracks", out))
    }

    /** The server this build points at. The offline page is loaded from the
     *  bundled assets, so `location` tells it nothing about where to retry. */
    @PluginMethod fun serverUrl(call: PluginCall) =
        call.resolve(JSObject().put("url", ServerConfig.baseUrl(context)))

    @PluginMethod fun pin(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "pin", "id required")
        val name = call.getString("name") ?: id
        val arr = call.getArray("tracks") ?: JSArray()
        val tracks = runCatching { (0 until arr.length()).map { arr.getJSONObject(it) } }
            .getOrElse { return reject(call, "pin", "tracks must be songs") }
        // Pinning again undoes an earlier unpin/cancel: without this the id stays
        // in `cancelled` (only a running drain clears that set), and the service
        // would skip the pin forever. Same for `failed`, so a retry is possible.
        OfflineDownloadService.cancelled.remove(id)
        OfflineDownloadService.failed.remove(id)
        OfflineDownloadService.failedReason.remove(id)
        requestNotificationsIfNeeded()
        if (!saving(call, "pin") { store.upsertPin(id, name, tracks) }) return
        OfflineDownloadService.start(context)
        call.resolve(status())
    }

    /** Try the tracks of this pin that gave up again. No track list is needed:
     *  the index already has every track's JSON, and `pending()` offers only
     *  the ones whose audio is still missing, so clearing the failure state and
     *  starting the service re-queues exactly the failed tracks. Deliberately
     *  NOT `pin()`: that one re-syncs the pin to a track list from JS, which a
     *  retry has no business doing (a stale list would drop tracks).
     *  Rejects unknown pin ids with "no such pin". */
    @PluginMethod fun retry(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id required")
        if (store.pins().none { it.id == id }) return call.reject("no such pin")
        // Defensive: clear cancelled state so the service will resume this pin,
        // and clear failure state so the drain re-queues the failed tracks.
        OfflineDownloadService.cancelled.remove(id)
        OfflineDownloadService.failed.remove(id)
        OfflineDownloadService.failedReason.remove(id)
        requestNotificationsIfNeeded()
        OfflineDownloadService.start(context)
        call.resolve(status())
    }

    @PluginMethod fun unpin(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "unpin", "id required")
        OfflineDownloadService.cancelled.add(id)
        if (!saving(call, "unpin") { store.removePin(id) }) return
        OfflineDownloadService.failed.remove(id)
        OfflineDownloadService.failedReason.remove(id)
        call.resolve(status()); notifyListeners("offline", status())
    }

    @PluginMethod fun cancel(call: PluginCall) {
        val id = call.getString("id") ?: return reject(call, "cancel", "id required")
        OfflineDownloadService.cancel(context, id)
        if (!saving(call, "cancel") { store.removePin(id) }) return
        call.resolve(status()); notifyListeners("offline", status())
    }

    @PluginMethod fun clearAll(call: PluginCall) {
        // Saved songs stay (Remove in their own list is the way out).
        store.pins().filter { it.id != OfflineStore.SAVED_PIN }.forEach { OfflineDownloadService.cancelled.add(it.id) }
        if (!saving(call, "clearAll") { store.clearAll(keepSaved = true) }) return
        OfflineDownloadService.failed.keys.retainAll(setOf(OfflineStore.SAVED_PIN))
        OfflineDownloadService.failedReason.keys.retainAll(setOf(OfflineStore.SAVED_PIN))
        call.resolve(status()); notifyListeners("offline", status())
    }

    /** A change to the downloads index, rejected when it fails. OfflineStore
     *  rethrows a failed save (a full disk) so the caller knows, and whatever
     *  a plugin method throws Capacitor rethrows on its plugin thread: the
     *  app went down, music and all. False when the call was rejected. */
    private inline fun saving(call: PluginCall, method: String, change: () -> Unit): Boolean =
        try {
            change()
            true
        } catch (e: Exception) {
            reject(call, method, e.message ?: e.javaClass.simpleName)
            false
        }

    /** Reject AND report. A rejected call reaches the WebView as a bare promise
     *  rejection that the caller usually swallows, so the reason would never
     *  show up in a bug report otherwise. */
    private fun reject(call: PluginCall, method: String, reason: String) {
        NativeLog.warn("offline", "$method rejected: $reason")
        call.reject(reason)
    }

    /** On Android 13+ the download notification is dropped silently until the
     *  user grants POST_NOTIFICATIONS, so ask when a pin is made and the
     *  permission is still missing (Android itself stops showing the dialog
     *  once it has been refused). Fire and forget on purpose: the download must
     *  not wait on an answer, and a refusal only costs the progress notice. */
    private fun requestNotificationsIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        val activity = activity ?: return
        runCatching { ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 8731) }
    }
}
