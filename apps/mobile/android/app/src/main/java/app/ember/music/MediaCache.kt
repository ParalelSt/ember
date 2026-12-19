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

/** The auto cache on Android: one Media3 SimpleCache, configurable, whole
 *  songs evicted lowest score first (AutoCachePolicy.evictionScore: the last
 *  play plus a bonus per play, so a song played often stays even when not
 *  played lately).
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
 *  The current song and the window are never evicted: AutoCacher hands them
 *  over on every tick (`keep`), and the song playing is kept as well. */
object MediaCache {
    const val CAP_BYTES = 2L shl 30
    private const val PLAYS = "ember.plays"
    private val sharedEvictor = ScoredEvictor(CAP_BYTES)
    val cap get() = sharedEvictor.limit

    /** The current song and the window (AutoCacher): never evicted. */
    @Volatile var keep: Set<String> = emptySet()

    fun resize(cache: Cache, gb: Int) = synchronized(cache) {
        sharedEvictor.limit = gb.toLong() shl 30
        sharedEvictor.trim(cache)
    }

    /** Times [key] was played (counted by [countPlay]); 0 when never. */
    fun plays(cache: Cache, key: String): Int =
        runCatching { cache.getContentMetadata(key).get(PLAYS, 0L).toInt() }.getOrDefault(0)

    /** A song started playing: one more play towards its eviction score. */
    fun countPlay(cache: Cache, key: String) = synchronized(cache) {
        runCatching { cache.applyContentMetadataMutations(key, ContentMetadataMutations().set(PLAYS, plays(cache, key) + 1L)) }
    }

    /** Whole songs by score, lowest first, never [protect]. The newest span
     *  of a song is its last use (spans are touched as they are read). */
    internal fun evictionOrder(cache: Cache, lastUsed: Map<String, Long>, protect: Set<String>): List<String> =
        lastUsed.keys.filter { it !in protect }
            .sortedWith(compareBy<String>({ AutoCachePolicy.evictionScore(lastUsed[it], plays(cache, it)) }, { it }))

    // SimpleCache serializes these callbacks under its own lock. Touching a
    // span changes its timestamp, so replace it in its song's set.
    private class ScoredEvictor(@Volatile var limit: Long) : CacheEvictor {
        private val spans = HashMap<String, java.util.TreeSet<CacheSpan>>()
        override fun requiresCacheSpanTouches() = true
        override fun onCacheInitialized() {}
        override fun onStartFile(cache: Cache, key: String, position: Long, length: Long) {
            trim(cache, length.coerceAtLeast(0))
        }
        override fun onSpanAdded(cache: Cache, span: CacheSpan) {
            spans.getOrPut(span.key) { java.util.TreeSet(compareBy<CacheSpan> { it.position }) }.add(span)
            trim(cache)
        }
        override fun onSpanRemoved(cache: Cache, span: CacheSpan) {
            val set = spans[span.key] ?: return
            set.remove(span)
            if (set.isEmpty()) spans.remove(span.key)
        }
        override fun onSpanTouched(cache: Cache, oldSpan: CacheSpan, newSpan: CacheSpan) {
            onSpanRemoved(cache, oldSpan)
            onSpanAdded(cache, newSpan)
        }
        fun trim(cache: Cache, incoming: Long = 0) {
            if (cache.cacheSpace + incoming <= limit) return
            val lastUsed = spans.mapValues { (_, set) -> set.maxOf { it.lastTouchTimestamp } }
            val protect = keep + listOfNotNull(playing)
            for (key in evictionOrder(cache, lastUsed, protect)) {
                if (cache.cacheSpace + incoming <= limit) return
                for (span in spans[key]?.toList().orEmpty()) runCatching { cache.removeSpan(span) }
            }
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
                sharedEvictor.limit = AutoCachePrefs.capGb(prefs).toLong() shl 30
                SimpleCache(File(context.cacheDir, "media3-audio"), sharedEvictor, StandaloneDatabaseProvider(context.applicationContext))
            }.also { instance = it }
        }

    /** Tests only: Robolectric keeps statics between tests, each with a
     *  fresh cache folder. */
    internal fun releaseShared() = synchronized(this) {
        instance?.release()
        sharedEvictor.reset()
        keep = emptySet()
        instance = null
    }

    fun create(dir: File, db: DatabaseProvider, cap: Long = CAP_BYTES): SimpleCache =
        SimpleCache(dir, ScoredEvictor(cap), db)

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
