package app.ember.music

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Room a saved song needs before it is started: a long song in full
 *  quality, twice (the app copy and the Music copy), with some to spare. */
const val SAVE_MIN_FREE_BYTES = 200L * 1024 * 1024

fun hasRoomToSave(dir: File, need: Long = SAVE_MIN_FREE_BYTES): Boolean =
    runCatching { dir.usableSpace }.getOrDefault(Long.MAX_VALUE) >= need

/** The `saved` list of the offline status, in the web's SavedSong shape:
 *  `{ id, title, artist, fileName, location, bytes, state, reason, savedAt,
 *  track }`. [failedIds] are the saved songs whose app copy failed to
 *  download (OfflineDownloadService.failed of SAVED_PIN), with [failedReason]. */
fun savedStatus(store: OfflineStore, failedIds: Set<String>?, failedReason: String?): JSONArray {
    val out = JSONArray()
    for (e in store.savedEntries()) {
        val file = store.audioFileFor(e.id)
        val track = store.track(e.id)
        val hasFile = file.exists()
        val (state, reason) = when {
            failedIds?.contains(e.id) == true -> "failed" to (failedReason ?: "http")
            e.export == "failed" -> "failed" to (e.reason ?: "http")
            hasFile && e.export == "done" -> "saved" to null
            hasFile && e.export == "skipped" -> "saved" to "old-android"
            else -> "saving" to null
        }
        out.put(JSONObject()
            .put("id", e.id)
            .put("title", track?.optString("title").orEmpty())
            .put("artist", track?.optString("artist").orEmpty())
            .put("fileName", e.displayName ?: PublicMusic.displayName(e.stem, e.mime))
            .put("location", if (e.export == "skipped") "Ember" else PublicMusic.FOLDER_TEXT)
            .put("bytes", if (hasFile) file.length() else 0L)
            .put("state", state)
            .put("reason", reason ?: JSONObject.NULL)
            .put("savedAt", e.savedAt)
            .put("track", track ?: JSONObject.NULL))
    }
    return out
}
