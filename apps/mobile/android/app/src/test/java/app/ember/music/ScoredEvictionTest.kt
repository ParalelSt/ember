package app.ember.music

import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.cache.SimpleCache
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.nio.file.Files

/** The phone's auto cache evicts by play count and recency together
 *  (AutoCachePolicy.evictionScore), whole songs at a time, and never the
 *  current song or the window. Room for two 40 kB songs. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ScoredEvictionTest {
    private val app = RuntimeEnvironment.getApplication()
    private val cache: SimpleCache = MediaCache.create(Files.createTempDirectory("m3").toFile(), StandaloneDatabaseProvider(app), cap = 100_000)
    private val body = ByteArray(40_000) { (it % 251).toByte() }
    private val streams = MediaCache.dataSourceFactory(cache) { ByteArrayDataSource(body) }

    @After fun release() {
        cache.release()
        MediaCache.keep = emptySet()
        MediaCache.playing = null
    }

    private fun write(id: String) {
        AutoCacher.cacheWriterDownloads(streams).create(id, "https://ember.test/$id").run()
        Thread.sleep(20)
    }

    @Test fun `a favourite outlives a newer song heard once`() {
        write("youtube:fav")
        repeat(3) { MediaCache.countPlay(cache, "youtube:fav") }
        write("youtube:once")
        MediaCache.countPlay(cache, "youtube:once")
        MediaCache.keep = setOf("youtube:new")

        write("youtube:new")

        assertEquals(setOf("youtube:fav", "youtube:new"), MediaCache.fullyCached(cache))
        assertEquals(3, MediaCache.plays(cache, "youtube:fav"))
    }

    @Test fun `with no plays it is least recently used, as before`() {
        write("youtube:a")
        write("youtube:b")
        MediaCache.keep = setOf("youtube:c")

        write("youtube:c")

        assertEquals(setOf("youtube:b", "youtube:c"), MediaCache.fullyCached(cache))
    }

    @Test fun `the window and the song playing are never evicted, whatever their score`() {
        write("youtube:a")
        write("youtube:b")
        repeat(8) { MediaCache.countPlay(cache, "youtube:b") }
        MediaCache.playing = "youtube:a"
        MediaCache.keep = setOf("youtube:c")

        write("youtube:c")

        assertEquals(setOf("youtube:a", "youtube:c"), MediaCache.fullyCached(cache))
    }

    @Test fun `the eviction order matches the shared policy`() {
        val day = 24L * 60 * 60 * 1000
        repeat(3) { MediaCache.countPlay(cache, "youtube:x") }
        MediaCache.countPlay(cache, "youtube:y")
        val order = MediaCache.evictionOrder(
            cache,
            mapOf("youtube:x" to 1000L, "youtube:y" to 1000L + 10 * day, "youtube:z" to 1000L + 20 * day),
            protect = emptySet(),
        )
        assertEquals(listOf("youtube:y", "youtube:z", "youtube:x"), order)
    }
}
