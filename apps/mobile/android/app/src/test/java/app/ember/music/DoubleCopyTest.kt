package app.ember.music

import android.os.Looper
import androidx.media3.common.PlaybackException
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files
import java.time.Duration

/** A song is on the phone once: a downloaded song keeps no auto cache copy,
 *  a download takes the bytes the cache already has instead of fetching
 *  them again, and playing a downloaded song writes nothing to the cache. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DoubleCopyTest {
    private val app = RuntimeEnvironment.getApplication()
    private val server = MockWebServer()
    private val base = server.url("/").toString().trimEnd('/')
    private val cache: SimpleCache = MediaCache.create(Files.createTempDirectory("m3").toFile(), StandaloneDatabaseProvider(app))
    private val streams = MediaCache.dataSourceFactory(cache, OkHttpDataSource.Factory(OkHttpClient()))
    private val downloads = AutoCacher.cacheWriterDownloads(streams)
    private val body = ByteArray(40_000) { (it % 251).toByte() }
    private val root: File = Files.createTempDirectory("offline").toFile()
    private val store = OfflineStore(root)
    private var player: ExoPlayer? = null

    @After fun release() {
        player?.release()
        cache.release()
        MediaCache.playing = null
        OfflineDownloadService.failed.clear()
        OfflineDownloadService.failedReason.clear()
        OfflineDownloadService.cancelled.clear()
        runCatching { server.shutdown() }
    }

    private fun song(): MockResponse = MockResponse().setBody(okio.Buffer().write(body)).setHeader("Content-Type", "audio/mp4")

    private fun track(id: String) = JSONObject().put("id", id).put("title", id).put("artist", "A")
        .put("streamUrl", "/api/youtube/stream/" + id.substringAfter(':'))

    @Test fun `downloaded songs lose their cache copy, the playing one keeps it until it ends`() {
        server.enqueue(song()); server.enqueue(song()); server.enqueue(song())
        for (id in listOf("youtube:a", "youtube:b", "youtube:c")) downloads.create(id, "$base/$id").run()
        val downloaded = setOf("youtube:a", "youtube:b")

        val dropped = MediaCache.dropDownloaded(cache, { it in downloaded }, keep = "youtube:b")

        assertEquals(listOf("youtube:a"), dropped)
        assertEquals(setOf("youtube:b", "youtube:c"), MediaCache.fullyCached(cache))
        // The next song started: the one that was playing goes too.
        MediaCache.dropDownloaded(cache, { it in downloaded }, keep = "youtube:c")
        assertEquals(setOf("youtube:c"), MediaCache.fullyCached(cache))
    }

    @Test fun `a whole cached song copies out without the network, a partial one does not`() {
        server.enqueue(song())
        downloads.create("youtube:a", "$base/a").run()
        server.shutdown()
        val dest = File(Files.createTempDirectory("dl").toFile(), "a.part")

        assertTrue(MediaCache.copyWhole(cache, "youtube:a", dest))
        assertArrayEquals(body, dest.readBytes())

        val none = File(dest.parentFile, "none.part")
        assertFalse(MediaCache.copyWhole(cache, "youtube:none", none))
        assertFalse(none.exists())
    }

    @Test fun `downloading a song the cache has costs no request and leaves one copy`() {
        server.enqueue(song())
        downloads.create("youtube:a", "$base/a").run()
        val before = server.requestCount
        store.upsertPin("p1", "Road", listOf(track("youtube:a")))
        val client = OkHttpClient()

        OfflineDownloader(
            store, base, client, client, Files.createTempDirectory("dlcache").toFile(),
            fromCache = { id, dest -> MediaCache.copyWhole(cache, id, dest) },
            saved = { id -> MediaCache.dropDownloaded(cache, { it == id }, keep = null) },
        ).drain()

        assertEquals("no request for the audio", before, server.requestCount)
        assertArrayEquals(body, store.audioFileFor("youtube:a").readBytes())
        assertTrue(MediaCache.fullyCached(cache).isEmpty())
        assertTrue(OfflineDownloadService.failed.isEmpty())
    }

    @Test fun `a song not in the cache is fetched and saved as before`() {
        server.enqueue(song())
        store.upsertPin("p1", "Road", listOf(track("youtube:b")))
        val client = OkHttpClient()
        val saved = mutableListOf<String>()

        OfflineDownloader(
            store, base, client, client, Files.createTempDirectory("dlcache").toFile(),
            fromCache = { id, dest -> MediaCache.copyWhole(cache, id, dest) },
            saved = { saved += it },
        ).drain()

        assertEquals("/api/youtube/stream/b", server.takeRequest().path)
        assertArrayEquals(body, store.audioFileFor("youtube:b").readBytes())
        assertEquals(listOf("youtube:b"), saved)
    }

    /** The downloaded file is not audio, so the player fails parsing it:
     *  proof it read the file. Nothing went through the cache meanwhile. */
    @Test fun `playing a downloaded song writes nothing into the cache`() {
        store.upsertPin("p1", "Road", listOf(track("youtube:p")))
        val tmp = File.createTempFile("song", ".part").apply { writeBytes(body) }
        store.commitAudio("youtube:p", tmp)
        val p = EmberPlaybackService.buildPlayer(app, streams, store)
        player = p
        p.setMediaItem(TrackItems.toMediaItem(track("youtube:p"), base))
        p.prepare()
        p.play()
        val end = System.currentTimeMillis() + 3_000
        while (p.playerError == null && System.currentTimeMillis() < end) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
            Thread.sleep(5)
        }
        assertEquals(PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED, p.playerError?.errorCode)
        assertEquals(0, server.requestCount)
        assertTrue(MediaCache.sizes(cache).values.sum() == 0L)
    }
}
