package app.ember.music

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** What is on the phone for offline playback: an index plus the files.
 *
 *  Pins (a playlist or Liked) list track ids; track files are shared between
 *  pins and deleted only when no pin references them. The index is written
 *  atomically (write beside, rename over), so a crash mid-download can lose
 *  at most the file being written, never the index. The download service, the
 *  Capacitor plugin and the native player all read this layout, so keep it. */
class OfflineStore(private val root: File) {
    companion object {
        /** The pin saved song files keep their app copies under. Not shown as
         *  a collection: the plugin reports it as `saved`, not in `pins`. */
        const val SAVED_PIN = "saved"
        const val SAVED_NAME = "Saved songs"

        @Volatile private var instance: OfflineStore? = null
        /** One store per process: the plugin and the download service must see
         *  the same in-memory index, or a pin made from the WebView would be
         *  invisible to the service that has to download it. */
        fun shared(context: android.content.Context): OfflineStore =
            instance ?: synchronized(this) { instance ?: OfflineStore(java.io.File(context.filesDir, "offline")).also { instance = it } }
    }

    data class Pin(val id: String, val name: String, val trackIds: List<String>, val updatedAt: Long)

    /** A song saved as a file ("Save song file"): its app copy is a track of
     *  the pin SAVED_PIN like any download, and this records the copy in
     *  Music/Ember. `export` is "pending" until that copy is written, then
     *  "done", "skipped" (Android 9 and older: no Music copy without a
     *  permission) or "failed" (with `reason`). `tagged` says the app copy
     *  itself came from the tagged file, so the Music copy needs no second
     *  download. */
    data class Saved(
        val id: String,
        val fileUrl: String,
        val stem: String,
        val savedAt: Long,
        val export: String = "pending",
        val reason: String? = null,
        val uri: String? = null,
        val displayName: String? = null,
        val tagged: Boolean = false,
        val mime: String? = null,
    ) {
        fun toJson(): JSONObject = JSONObject().put("id", id).put("fileUrl", fileUrl).put("stem", stem)
            .put("savedAt", savedAt).put("export", export).put("reason", reason ?: JSONObject.NULL)
            .put("uri", uri ?: JSONObject.NULL).put("displayName", displayName ?: JSONObject.NULL)
            .put("tagged", tagged).put("mime", mime ?: JSONObject.NULL)

        companion object {
            fun fromJson(o: JSONObject): Saved = Saved(
                id = o.getString("id"),
                fileUrl = o.optString("fileUrl"),
                stem = o.optString("stem"),
                savedAt = o.optLong("savedAt"),
                export = o.optString("export", "pending"),
                reason = o.optString("reason").takeIf { !o.isNull("reason") && it.isNotEmpty() },
                uri = o.optString("uri").takeIf { !o.isNull("uri") && it.isNotEmpty() },
                displayName = o.optString("displayName").takeIf { !o.isNull("displayName") && it.isNotEmpty() },
                tagged = o.optBoolean("tagged"),
                mime = o.optString("mime").takeIf { !o.isNull("mime") && it.isNotEmpty() },
            )
        }
    }

    private val indexFile = File(root, "index.json")
    private val audioDir = File(root, "audio")
    private val artDir = File(root, "art")
    // Insertion order matters: pending() hands the downloader work in pin order.
    private val pins = LinkedHashMap<String, Pin>()
    private val tracks = LinkedHashMap<String, JSONObject>()
    private val saved = LinkedHashMap<String, Saved>()

    init {
        audioDir.mkdirs(); artDir.mkdirs()
        // A half-written or hand-edited index must not brick the app; an
        // unreadable one just means "nothing pinned yet".
        if (indexFile.exists()) runCatching { load(JSONObject(indexFile.readText())) }
    }

    /** Track ids carry ':' and '/' ("upload:ab-c/1"). Every character outside
     *  the safe set becomes '_' rather than being dropped, so two different
     *  ids cannot collapse onto the same file name. */
    fun safeId(id: String): String = id.replace(Regex("[^A-Za-z0-9_-]"), "_")
    fun audioFileFor(id: String): File = File(audioDir, safeId(id) + ".m4a")
    fun artFileFor(id: String): File = File(artDir, safeId(id) + ".jpg")

    @Synchronized fun pins(): List<Pin> = pins.values.toList()

    @Synchronized fun upsertPin(id: String, name: String, list: List<JSONObject>) {
        val ids = list.map { it.getString("id") }
        list.forEach { tracks[it.getString("id")] = it }
        pins[id] = Pin(id, name, ids, System.currentTimeMillis())
        prune(); save()
    }

    @Synchronized fun removePin(id: String) {
        pins.remove(id)
        if (id == SAVED_PIN) saved.clear()
        prune(); save()
    }

    // --- Saved song files ----------------------------------------------------

    /** Keeps [track] as a saved song: one more track of the SAVED_PIN pin
     *  (its app copy shares the file with any other pin listing it), and a
     *  Music/Ember copy still to write. Saving a song already saved changes
     *  nothing and answers the record it has. */
    @Synchronized fun addSaved(track: JSONObject, fileUrl: String, stem: String, now: Long = System.currentTimeMillis()): Saved {
        val id = track.getString("id")
        saved[id]?.let { return it }
        tracks[id] = track
        val pin = pins[SAVED_PIN]
        val ids = (pin?.trackIds ?: emptyList()) + id
        pins[SAVED_PIN] = Pin(SAVED_PIN, SAVED_NAME, ids, now)
        val entry = Saved(id, fileUrl, stem, now)
        saved[id] = entry
        save()
        return entry
    }

    /** Stops keeping a saved song. Its app copy goes unless another pin lists
     *  it; the Music/Ember copy is the caller's (PublicMusic.delete). */
    @Synchronized fun removeSaved(id: String): Saved? {
        val entry = saved.remove(id) ?: return null
        val pin = pins[SAVED_PIN]
        if (pin != null) {
            val ids = pin.trackIds.filter { it != id }
            if (ids.isEmpty()) pins.remove(SAVED_PIN) else pins[SAVED_PIN] = pin.copy(trackIds = ids)
        }
        prune(); save()
        return entry
    }

    @Synchronized fun savedEntries(): List<Saved> = saved.values.toList()
    @Synchronized fun savedEntry(id: String): Saved? = saved[id]

    /** Saved songs whose app copy is there and whose Music copy is not
     *  written yet, in save order. */
    @Synchronized fun pendingExports(): List<Saved> =
        saved.values.filter { it.export == "pending" && audioFileFor(it.id).exists() }

    /** The app copy of a saved song came from its tagged file. */
    @Synchronized fun markTagged(id: String, mime: String?) { update(id) { it.copy(tagged = true, mime = mime) } }
    @Synchronized fun markExported(id: String, uri: String, displayName: String) {
        update(id) { it.copy(export = "done", uri = uri, displayName = displayName, reason = null) }
    }
    @Synchronized fun markExportSkipped(id: String) { update(id) { it.copy(export = "skipped", reason = "old-android") } }
    @Synchronized fun markExportFailed(id: String, reason: String) { update(id) { it.copy(export = "failed", reason = reason) } }
    /** Try the Music copy again (Retry). */
    @Synchronized fun resetExport(id: String) { update(id) { if (it.export == "failed") it.copy(export = "pending", reason = null) else it } }

    private fun update(id: String, change: (Saved) -> Saved) {
        val e = saved[id] ?: return
        val next = change(e)
        if (next != e) { saved[id] = next; save() }
    }

    /** Tracks that still need their audio, in pin order: once per pin, so a
     *  track two pins share is listed under both. The downloader skips the
     *  pins that gave up on it (or were cancelled); listing it only under the
     *  first pin left the second one unable to retry it, ever. A track that
     *  downloads under one pin stops being pending for all of them. */
    @Synchronized fun pending(): List<Pair<String, JSONObject>> =
        pins.values.flatMap { pin -> pin.trackIds.distinct().mapNotNull { tid ->
            if (audioFileFor(tid).exists()) null else tracks[tid]?.let { pin.id to it }
        } }

    /** The pins that list this track. */
    @Synchronized fun pinsWith(trackId: String): List<String> = pins.values.filter { trackId in it.trackIds }.map { it.id }

    /** A download that finishes after its pin was removed must not resurrect
     *  the file: prune() already ran, so nothing would ever delete it again.
     *  Drop the temp file instead. */
    @Synchronized fun commitAudio(trackId: String, tmp: File) {
        if (trackId !in tracks) { tmp.delete(); return }
        move(tmp, audioFileFor(trackId))
    }

    @Synchronized fun commitArt(trackId: String, tmp: File) {
        if (trackId !in tracks) { tmp.delete(); return }
        move(tmp, artFileFor(trackId))
    }

    @Synchronized fun trackFiles(): Map<String, File> =
        tracks.keys.mapNotNull { id -> audioFileFor(id).takeIf { it.exists() }?.let { id to it } }.toMap()

    /** Artwork is best effort, so this is a subset of trackFiles(): a track can
     *  have audio and no art. Separate from trackFiles() rather than folded in
     *  so the web side can keep treating a trackFiles entry as "playable". */
    @Synchronized fun artFiles(): Map<String, File> =
        tracks.keys.mapNotNull { id -> artFileFor(id).takeIf { it.exists() }?.let { id to it } }.toMap()

    @Synchronized fun track(id: String): JSONObject? = tracks[id]

    @Synchronized fun totalBytes(): Long = tracks.keys.sumOf { audioFileFor(it).length() + artFileFor(it).length() }

    /** Drop every pin and let prune() delete the files that leaves unreferenced.
     *  Clearing `tracks` first would leave prune() nothing to iterate, so every
     *  downloaded file would stay on disk with no index left to find it by. */
    @Synchronized fun clearAll(keepSaved: Boolean = true) {
        // Saved songs are not downloads to clear: Remove in their own list is
        // the way out (the owner asked for them never to be cleaned up).
        val keep = if (keepSaved) pins[SAVED_PIN] else null
        pins.clear()
        if (keep != null) pins[SAVED_PIN] = keep else saved.clear()
        prune(); save()
    }

    /** Progress per pin for the UI: how many of its tracks have audio. */
    @Synchronized fun progress(pin: Pin): Pair<Int, Int> = pin.trackIds.count { audioFileFor(it).exists() } to pin.trackIds.size

    private fun move(tmp: File, dest: File) {
        dest.delete()
        // renameTo fails across filesystems (a temp dir on another mount);
        // fall back to a copy so a download is never lost to that.
        if (!tmp.renameTo(dest)) { tmp.copyTo(dest, overwrite = true); tmp.delete() }
    }

    /** Drop files (and track JSON) that no pin references. */
    private fun prune() {
        val referenced = pins.values.flatMap { it.trackIds }.toSet()
        for (id in tracks.keys.toList()) if (id !in referenced) { audioFileFor(id).delete(); artFileFor(id).delete(); tracks.remove(id) }
    }

    /** A failed write (full disk, revoked permission) used to be swallowed
     *  here, so pin/unpin/clearAll reported success while the index on disk
     *  stayed stale. Report it AND rethrow: the caller (plugin method or
     *  download service) decides what the caller-facing failure looks like,
     *  but it now knows the save did not happen. */
    private fun save() {
        val json = JSONObject()
            .put("pins", JSONArray(pins.values.map { p -> JSONObject().put("id", p.id).put("name", p.name).put("trackIds", JSONArray(p.trackIds)).put("updatedAt", p.updatedAt) }))
            .put("tracks", JSONArray(tracks.values.toList()))
            .put("saved", JSONArray(saved.values.map { it.toJson() }))
        val tmp = File(root, "index.json.tmp")
        runCatching {
            tmp.writeText(json.toString())
            if (!tmp.renameTo(indexFile)) { tmp.copyTo(indexFile, overwrite = true); tmp.delete() }
        }.onFailure { e ->
            NativeLog.error("offline", "index write failed: " + (e.message ?: e.javaClass.simpleName),
                JSONObject().put("pins", pins.size).put("tracks", tracks.size))
        }.getOrThrow()
    }

    private fun load(json: JSONObject) {
        val ts = json.optJSONArray("tracks") ?: JSONArray()
        for (i in 0 until ts.length()) ts.getJSONObject(i).let { tracks[it.getString("id")] = it }
        val ps = json.optJSONArray("pins") ?: JSONArray()
        for (i in 0 until ps.length()) {
            val p = ps.getJSONObject(i); val ids = p.getJSONArray("trackIds")
            pins[p.getString("id")] = Pin(p.getString("id"), p.optString("name"), (0 until ids.length()).map { ids.getString(it) }, p.optLong("updatedAt"))
        }
        val sv = json.optJSONArray("saved") ?: JSONArray()
        val savedIds = pins[SAVED_PIN]?.trackIds?.toSet() ?: emptySet()
        for (i in 0 until sv.length()) {
            val e = runCatching { Saved.fromJson(sv.getJSONObject(i)) }.getOrNull() ?: continue
            // A record whose song is no longer in the saved pin is stale.
            if (e.id in savedIds) saved[e.id] = e
        }
    }
}
