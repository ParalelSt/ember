package app.ember.music

import android.net.Uri
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.SimpleCache
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

/** Data saver on the phone: off, every URL is what it was; on, YouTube
 *  streams, prefetches and downloads ask for `?quality=low`, and a cache
 *  entry never mixes the two copies. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DataSaverTest {
    private val app = RuntimeEnvironment.getApplication()
    private val cache: SimpleCache = MediaCache.create(Files.createTempDirectory("m3").toFile(), StandaloneDatabaseProvider(app))
    private val yt = "https://ember.test/api/youtube/stream/abcdefghijk"

    @After fun release() {
        cache.release()
        DataSaver.on = false
    }

    @Test fun `off leaves every URL alone, on asks for the small copy of YouTube songs only`() {
        assertEquals(yt, DataSaver.url(yt, false))
        assertEquals("$yt?quality=low", DataSaver.url(yt, true))
        assertEquals("$yt?prefetch=1&quality=low", DataSaver.url("$yt?prefetch=1", true))
        assertEquals("$yt?quality=low", DataSaver.url("$yt?quality=low", true))
        assertEquals("https://ember.test/api/uploads/u1/stream", DataSaver.url("https://ember.test/api/uploads/u1/stream", true))
    }

    @Test fun `the setting is off by default and kept on the phone`() {
        val prefs = app.getSharedPreferences("saver-test", 0)
        assertFalse(AutoCachePrefs.dataSaver(prefs))
        AutoCachePrefs.saveDataSaver(prefs, true)
        assertTrue(AutoCachePrefs.dataSaver(prefs))
    }

    private fun writePartial(key: String, bytes: Int) {
        val source = CacheDataSource(cache, ByteArrayDataSource(ByteArray(40_000)))
        source.open(DataSpec.Builder().setUri("https://x/$key").setKey(key).build())
        source.read(ByteArray(bytes), 0, bytes)
        source.close()
    }

    @Test fun `a partial copy of the other quality is dropped before fetching, a whole one is kept`() {
        writePartial("youtube:p", 1_000)
        assertTrue(MediaCache.sizes(cache).getValue("youtube:p") > 0)

        DataSaver.prepare(cache, "youtube:p", low = true)

        assertEquals(0L, MediaCache.sizes(cache)["youtube:p"] ?: 0L)
        assertTrue(DataSaver.isLow(cache, "youtube:p"))

        // Same quality again: the partial copy goes on.
        writePartial("youtube:p", 1_000)
        DataSaver.prepare(cache, "youtube:p", low = true)
        assertTrue((MediaCache.sizes(cache)["youtube:p"] ?: 0L) > 0)

        AutoCacher.cacheWriterDownloads(MediaCache.dataSourceFactory(cache) { ByteArrayDataSource(ByteArray(5_000)) })
            .create("youtube:w", "https://x/w").run()
        DataSaver.prepare(cache, "youtube:w", low = true)
        assertTrue(MediaCache.isFullyCached(cache, "youtube:w"))
        assertFalse(DataSaver.isLow(cache, "youtube:w"))
    }

    private class FakeSaver(var on: Boolean) : OfflineAudio.Saver {
        val prepared = ArrayList<Pair<String, Boolean>>()
        override fun wanted() = on
        override fun prepare(id: String, low: Boolean) { prepared += id to low }
    }

    @Test fun `the player streams the small copy only with it on, and keeps one copy per song`() {
        val store = OfflineStore(Files.createTempDirectory("pins").toFile())
        val saver = FakeSaver(on = false)
        val resolver = OfflineAudio.LocalFirst(store, saver)
        val spec = DataSpec.Builder().setUri(yt).setKey("youtube:abcdefghijk").build()

        assertEquals(yt, resolver.resolveDataSpec(spec).uri.toString())

        saver.on = true
        assertEquals("$yt?quality=low", resolver.resolveDataSpec(spec).uri.toString())
        assertEquals(listOf("youtube:abcdefghijk" to false, "youtube:abcdefghijk" to true), saver.prepared)
        // Turned off mid-song: a seek reads the copy it started with.
        saver.on = false
        assertEquals("$yt?quality=low", resolver.resolveDataSpec(spec.subrange(1_000)).uri.toString())

        // Without a saver (an older build of this code path): unchanged.
        assertEquals(yt, OfflineAudio.LocalFirst(store).resolveDataSpec(spec).uri.toString())
    }

    @Test fun `a downloaded file wins whatever the setting`() {
        val store = OfflineStore(Files.createTempDirectory("pins").toFile())
        store.upsertPin("p", "P", listOf(JSONObject().put("id", "youtube:abcdefghijk").put("title", "t")))
        store.commitAudio("youtube:abcdefghijk", File.createTempFile("song", ".part").apply { writeText("x") })
        val spec = DataSpec.Builder().setUri(yt).setKey("youtube:abcdefghijk").build()
        assertEquals(Uri.fromFile(store.audioFileFor("youtube:abcdefghijk")), OfflineAudio.LocalFirst(store, FakeSaver(true)).resolveDataSpec(spec).uri)
    }

    @Test fun `downloads ask for the small copy only with it on`() {
        val server = MockWebServer()
        try {
            repeat(2) { server.enqueue(MockResponse().setHeader("Content-Type", "audio/webm").setBody("AUDIO")) }
            val base = server.url("/").toString().trimEnd('/')
            val client = OkHttpClient()
            for (low in listOf(false, true)) {
                val store = OfflineStore(Files.createTempDirectory("pins").toFile())
                store.upsertPin("p", "P", listOf(JSONObject().put("id", "youtube:abcdefghijk").put("title", "t").put("streamUrl", "/api/youtube/stream/abcdefghijk")))
                OfflineDownloader(store, base, client, client, Files.createTempDirectory("dl").toFile(), audioUrl = { DataSaver.url(it, low) }).drain()
                assertTrue(store.audioFileFor("youtube:abcdefghijk").exists())
            }
            assertEquals("/api/youtube/stream/abcdefghijk", server.takeRequest().path)
            assertEquals("/api/youtube/stream/abcdefghijk?quality=low", server.takeRequest().path)
        } finally {
            server.shutdown()
            OfflineDownloadService.failed.clear()
            OfflineDownloadService.failedReason.clear()
        }
    }

    @Test fun `prefetches ask for the small copy only with it on`() {
        val urls = ArrayList<String>()
        val queue = listOf("aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc").map {
            AutoCachePolicy.Track("youtube:$it", "https://ember.test/api/youtube/stream/$it")
        }
        val store = object : AutoCacher.Store {
            override val cap = MediaCache.CAP_BYTES
            override fun fullyCached() = emptySet<String>()
            override fun sizes() = emptyMap<String, Long>()
        }
        val cacher = AutoCacher(
            store = store,
            downloads = { _, url -> urls += url; object : AutoCacher.Download { override fun run() = 1L; override fun cancel() {} } },
            executor = {},
            main = { it.run() },
            snapshot = {
                AutoCacher.Snapshot(
                    queue = queue, index = 0, loopMode = AutoCachePolicy.LoopMode.OFF, contextType = null, baseCount = 0,
                    playedSec = 20.0, bufferedToEnd = true, playing = true,
                    net = NetworkWatch.State(online = true, metered = null, saveData = false), batterySaver = false,
                )
            },
            urlFor = { _, url -> DataSaver.url(url, DataSaver.on) },
        )
        cacher.tick()
        cacher.cancel()
        DataSaver.on = true
        cacher.tick()
        assertEquals(
            listOf(
                "https://ember.test/api/youtube/stream/bbbbbbbbbbb?prefetch=1",
                "https://ember.test/api/youtube/stream/bbbbbbbbbbb?prefetch=1&quality=low",
            ),
            urls,
        )
    }
}
