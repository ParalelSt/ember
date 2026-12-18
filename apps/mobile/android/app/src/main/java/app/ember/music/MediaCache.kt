package app.ember.music

import android.content.Context
import androidx.media3.common.C
import androidx.media3.database.DatabaseProvider
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.ContentMetadata
import androidx.media3.datasource.cache.CacheEvictor
import androidx.media3.datasource.cache.CacheSpan
import androidx.media3.datasource.cache.ContentMetadataMutations
import androidx.media3.datasource.cache.SimpleCache
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** The auto cache on Android: one Media3 SimpleCache, configurable, least recently
 *  used first out.
 *
 *  Read-through: every song the player streams lands in it as it plays, so
 *  the current song survives a dropped connection without a second download,
 *  and AutoCacher adds the upcoming songs with CacheWriter. Entries are keyed by the
 *  Ember track id (TrackItems sets it as the item's custom cache key), so the
 *  prefetch marker `?prefetch=1` in the URL never splits an entry. Pinned
 *  downloads stay in OfflineStore, which this never touches; a pinned song is
 *  read from its file before this cache is asked (OfflineAudio), and a song
 *  that gets downloaded loses its copy here (dropDownloaded), so no song is
 *  kept twice.
 *
 *  LRU is enough to honour "never evict the current track or the window":
 *  these songs are always the most recently written or read entries, and a
 *  whole window is ~15 MB against the selected cap. */
object MediaCache {
    const val CAP_BYTES = 2L shl 30
    private val sharedLru = ResizableLru(CAP_BYTES)
    val cap get() = sharedLru.limit

    fun resize(cache: Cache, gb: Int) = synchronized(cache) {
        sharedLru.limit = gb.toLong() shl 30
        sharedLru.trim(cache)
    }

    // SimpleCache serializes these callbacks under its own lock. Touching a
    // span changes its timestamp, so replace it in the ordered set.
    private class ResizableLru(@Volatile var limit: Long) : CacheEvictor {
        private val spans = sortedSetOf(compareBy<CacheSpan>({ it.lastTouchTimestamp }, { it.key }, { it.position }))
        override fun requiresCacheSpanTouches() = true
        override fun onCacheInitialized() {}
        override fun onStartFile(cache: Cache, key: String, position: Long, length: Long) {
            trim(cache, length.coerceAtLeast(0))
        }
        override fun onSpanAdded(cache: Cache, span: CacheSpan) {
            spans.add(span)
            trim(cache)
        }
        override fun onSpanRemoved(cache: Cache, span: CacheSpan) { spans.remove(span) }
        override fun onSpanTouched(cache: Cache, oldSpan: CacheSpan, newSpan: CacheSpan) {
            spans.remove(oldSpan)
            spans.add(newSpan)
        }
        fun trim(cache: Cache, incoming: Long = 0) {
            while (spans.isNotEmpty() && cache.cacheSpace + incoming > limit) cache.removeSpan(spans.first())
        }
        fun reset() = spans.clear()
    }

    fun describe(cache: Cache, track: JSONObject) {
        val key = track.getString("id")
        val json = track.toString()
        if (cache.getContentMetadata(key).get("ember.track", "") != json) {
            cache.applyContentMetadataMutations(key, ContentMetadataMutations().set("ember.track", json))
        }
    }

    private fun newest(cache: Cache, ids: Set<String>) = ids.associateWith { id ->
        cache.getCachedSpans(id).maxOfOrNull { it.lastTouchTimestamp } ?: 0L
    }.entries.sortedByDescending { it.value }.map { it.key }

    private fun undescribed(cache: Cache, id: String) =
        cache.getContentMetadata(id).get("ember.track", "").isNullOrEmpty()

    fun missing(cache: Cache, limit: Int): List<String> =
        newest(cache, fullyCached(cache)).asSequence()
            .filter { (it.startsWith("youtube:") || it.startsWith("upload:")) && undescribed(cache, it) }.take(limit).toList()

    fun backfill(cache: Cache, tracks: JSONArray) {
        for (i in 0 until tracks.length()) {
            val track = tracks.optJSONObject(i) ?: continue
            val id = track.optString("id")
            if (track.optString("title").isBlank()) continue
            synchronized(cache) {
                if (isFullyCached(cache, id) && undescribed(cache, id)) describe(cache, track)
            }
        }
    }

    fun tracks(cache: Cache, ids: Set<String> = fullyCached(cache), limit: Int = 50): JSONArray = JSONArray().apply {
        for (id in newest(cache, ids)) {
            if (length() >= limit) break
            val json = cache.getContentMetadata(id).get("ember.track", "") ?: continue
            if (json.isEmpty()) continue
            runCatching { JSONObject(json) }.getOrNull()?.let { put(it) }
        }
    }

    @Volatile private var instance: SimpleCache? = null

    /** One per process: SimpleCache refuses a second instance on the same folder. */
    fun shared(context: Context): SimpleCache =
        instance ?: synchronized(this) {
            instance ?: run {
                val prefs = context.getSharedPreferences(AutoCachePrefs.NAME, Context.MODE_PRIVATE)
                sharedLru.limit = AutoCachePrefs.capGb(prefs).toLong() shl 30
                SimpleCache(File(context.cacheDir, "media3-audio"), sharedLru, StandaloneDatabaseProvider(context.applicationContext))
            }.also { instance = it }
        }

    /** Tests only: Robolectric keeps statics between tests, each with a
     *  fresh cache folder. */
    internal fun releaseShared() = synchronized(this) {
        instance?.release()
        sharedLru.reset()
        instance = null
    }

    fun create(dir: File, db: DatabaseProvider, cap: Long = CAP_BYTES): SimpleCache =
        SimpleCache(dir, ResizableLru(cap), db)

    /** Streams read through the cache. A broken cache entry falls back to the
     *  network rather than failing the song. */
    fun dataSourceFactory(cache: Cache, upstream: DataSource.Factory): CacheDataSource.Factory =
        CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(upstream)
            .setCacheKeyFactory { spec -> spec.key ?: spec.uri.toString() }
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)

    /** Whole song on disk. The length is only known once a download has seen
     *  the response's end; until then the entry counts as partial. */
    fun isFullyCached(cache: Cache, key: String): Boolean {
        val len = runCatching { ContentMetadata.getContentLength(cache.getContentMetadata(key)) }.getOrDefault(C.LENGTH_UNSET.toLong())
        if (len == C.LENGTH_UNSET.toLong() || len <= 0) return false
        return runCatching { cache.isCached(key, 0, len) }.getOrDefault(false)
    }

    /** Bytes on disk per key, partial entries included. */
    fun sizes(cache: Cache): Map<String, Long> =
        runCatching { cache.keys.associateWith { cache.getCachedBytes(it, 0, C.LENGTH_UNSET.toLong()) } }.getOrDefault(emptyMap())

    /** Keys whose whole song is on disk. */
    fun fullyCached(cache: Cache): Set<String> =
        runCatching { cache.keys.filterTo(HashSet()) { isFullyCached(cache, it) } }.getOrDefault(emptySet())

    /** The song the player is on (set by EmberPlaybackService). Its entry
     *  is never dropped as a double copy: the player may be reading it. */
    @Volatile var playing: String? = null

    /** Drops the cached copy of every downloaded song: a song saved for
     *  offline is read from its own file (OfflineAudio), so a second copy
     *  here only takes space. The song playing keeps its entry until the
     *  next song starts. Returns the keys dropped. */
    fun dropDownloaded(cache: Cache, isDownloaded: (String) -> Boolean, keep: String? = playing): List<String> {
        val keys = runCatching { cache.keys.toList() }.getOrDefault(emptyList())
        val dropped = keys.filter { it != keep && runCatching { isDownloaded(it) }.getOrDefault(false) }
        for (key in dropped) runCatching { cache.removeResource(key) }
        return dropped
    }

    /** Copies a whole cached song to [dest], from the phone only (no
     *  network). False, with [dest] deleted, when the song is not whole here
     *  or a read fails: the caller downloads it instead. */
    fun copyWhole(cache: Cache, key: String, dest: File): Boolean {
        if (!isFullyCached(cache, key)) return false
        val source = CacheDataSource(cache, null)
        val ok = runCatching {
            try {
                source.open(DataSpec.Builder().setUri("cache://song").setKey(key).build())
                dest.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = source.read(buf, 0, buf.size)
                        if (n == C.RESULT_END_OF_INPUT) break
                        out.write(buf, 0, n)
                    }
                }
            } finally {
                source.close()
            }
            dest.length() > 0
        }.getOrDefault(false)
        if (!ok) dest.delete()
        return ok
    }

    /** Empties the cache except `keep` (the song playing, whose spans the
     *  player may hold open). */
    fun clear(cache: Cache, keep: String?) {
        for (key in runCatching { cache.keys.toList() }.getOrDefault(emptyList())) {
            if (key != keep) runCatching { cache.removeResource(key) }
        }
    }
}
