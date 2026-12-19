package app.ember.music

import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.ContentMetadataMutations

/** Data saver (the web app's lib/dataSaver.ts): with it on, the phone asks
 *  the host for YouTube's ~70 kbps Opus copy (`?quality=low`) instead of the
 *  full one, about half the size, for what it streams (the auto cache keeps
 *  what plays), prefetches and downloads. Off by default; off, every URL is
 *  exactly what it was. Uploads have one copy only and are left alone.
 *
 *  The two copies are different files, so a cache entry must never hold
 *  bytes of both: the quality an entry was fetched at is kept in its
 *  metadata, and a partial entry of the other quality is dropped before the
 *  song is fetched again. A whole entry plays as it is, either quality. */
object DataSaver {
    const val PARAM = "quality"
    const val LOW = "low"
    private const val META = "ember.quality"
    private val YOUTUBE_STREAM = Regex("/api/youtube/stream/[A-Za-z0-9_-]{11}(?:[?#]|$)")

    /** The listener's choice, set from the web app's Settings (AutoCachePrefs). */
    @Volatile var on = false

    /** The stream URL asking for the small copy when [low], else unchanged. */
    fun url(url: String, low: Boolean): String {
        if (!low || !YOUTUBE_STREAM.containsMatchIn(url)) return url
        val hash = url.indexOf('#')
        val base = if (hash < 0) url else url.substring(0, hash)
        val tail = if (hash < 0) "" else url.substring(hash)
        if (Regex("[?&]$PARAM=").containsMatchIn(base)) return url
        return base + (if ('?' in base) "&" else "?") + "$PARAM=$LOW" + tail
    }

    /** Whether the cache's copy of [key] is the small one. */
    fun isLow(cache: Cache, key: String): Boolean =
        runCatching { cache.getContentMetadata(key).get(META, "") == LOW }.getOrDefault(false)

    /** [key] is about to be fetched into the cache at [low]: a partial copy
     *  of the other quality goes first, and the entry records [low]. A whole
     *  copy is left as it is (nothing will be fetched). */
    fun prepare(cache: Cache, key: String, low: Boolean) = synchronized(cache) {
        if (MediaCache.isFullyCached(cache, key)) return@synchronized
        val had = runCatching { cache.getCachedBytes(key, 0, Long.MAX_VALUE) }.getOrDefault(0L)
        if (had > 0 && isLow(cache, key) != low) runCatching { cache.removeResource(key) }
        runCatching { cache.applyContentMetadataMutations(key, ContentMetadataMutations().set(META, if (low) LOW else "")) }
    }
}
