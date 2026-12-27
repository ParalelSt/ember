package app.ember.music

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

/** "Save song file" on Android: the song is kept for Ember as a track of the
 *  SAVED_PIN pin (its app copy, downloaded from the host's tagged file) and
 *  copied into Music/Ember (PublicMusic, faked here: Robolectric has no real
 *  MediaStore). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SavedSongsTest {
    private lateinit var server: MockWebServer
    private lateinit var root: File
    private lateinit var cache: File
    private lateinit var store: OfflineStore

    /** What the fake Music folder got: display name, mime, bytes. */
    private val published = mutableListOf<Triple<String, String, String>>()
    private val unpublished = mutableListOf<String>()

    @Before fun setUp() {
        server = MockWebServer(); server.start()
        root = Files.createTempDirectory("offline").toFile()
        cache = Files.createTempDirectory("dlcache").toFile()
        store = OfflineStore(root)
        OfflineDownloadService.failed.clear(); OfflineDownloadService.failedReason.clear(); OfflineDownloadService.cancelled.clear()
    }

    @After fun tearDown() {
        server.shutdown()
        OfflineDownloadService.failed.clear(); OfflineDownloadService.failedReason.clear(); OfflineDownloadService.cancelled.clear()
    }

    private fun track(id: String) = JSONObject().put("id", id).put("title", "T $id").put("artist", "A")
        .put("streamUrl", "/api/youtube/stream/" + id.substringAfter(':'))
    private fun fileUrl(id: String) = "/api/tracks/" + java.net.URLEncoder.encode(id, "UTF-8") + "/file?title=T"
    private fun fakeAudio(text: String): File = File.createTempFile("aud", ".m4a").apply { writeText(text) }
    private fun tagged(body: String = "TAGGEDM4A", type: String = "audio/mp4") =
        MockResponse().setResponseCode(200).setHeader("Content-Type", type).setBody(body)

    private val slept = mutableListOf<Long>()

    private fun downloader(
        publish: ((String, String, File) -> PublicMusic.Written)? = { name, mime, src ->
            published += Triple(name, mime, src.readText()); PublicMusic.Written("content://media/1", name)
        },
        fromCache: (String, File) -> Boolean = { _, _ -> false },
        audioUrl: (String) -> String = { it },
    ): OfflineDownloader {
        val client = OkHttpClient()
        return OfflineDownloader(store, server.url("/").toString().trimEnd('/'), client, client, cache,
            fromCache = fromCache, audioUrl = audioUrl, publish = publish, unpublish = { unpublished += it },
            sleep = { slept += it })
    }

    private fun building(after: String = "2") =
        MockResponse().setResponseCode(202).setHeader("Content-Type", "application/json").setHeader("Retry-After", after)
            .setBody("{\"status\":\"building\"}")

    // --- the store -----------------------------------------------------------

    @Test fun `a saved song is a track of the saved pin and survives clear all`() {
        store.upsertPin("p1", "Road", listOf(track("youtube:a")))
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T youtube:a")
        store.commitAudio("youtube:a", fakeAudio("x"))
        assertEquals(listOf("youtube:a"), store.pins().first { it.id == OfflineStore.SAVED_PIN }.trackIds)
        store.clearAll()
        assertEquals(listOf(OfflineStore.SAVED_PIN), store.pins().map { it.id })
        assertTrue(store.audioFileFor("youtube:a").exists())
        assertNotNull(store.savedEntry("youtube:a"))
    }

    @Test fun `saving twice keeps one record, removing deletes the app copy only when no list holds it`() {
        store.upsertPin("p1", "Road", listOf(track("youtube:a")))
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        assertEquals(1, store.savedEntries().size)
        store.commitAudio("youtube:a", fakeAudio("x"))
        store.removeSaved("youtube:a")
        assertNull(store.pins().firstOrNull { it.id == OfflineStore.SAVED_PIN })
        assertTrue("the playlist still lists it", store.audioFileFor("youtube:a").exists())
        store.addSaved(track("youtube:b"), fileUrl("youtube:b"), "s")
        store.commitAudio("youtube:b", fakeAudio("y"))
        store.removeSaved("youtube:b")
        assertFalse(store.audioFileFor("youtube:b").exists())
    }

    @Test fun `saved records and their export state survive a restart`() {
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T", now = 42)
        store.commitAudio("youtube:a", fakeAudio("x"))
        store.markTagged("youtube:a", "audio/mp4")
        store.markExported("youtube:a", "content://media/9", "A - T (1).m4a")
        val e = OfflineStore(root).savedEntry("youtube:a")!!
        assertEquals("done", e.export); assertEquals("content://media/9", e.uri)
        assertEquals("A - T (1).m4a", e.displayName); assertTrue(e.tagged); assertEquals(42L, e.savedAt)
    }

    @Test fun `retry only resets a failed music copy`() {
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        store.markExportFailed("youtube:a", "http")
        store.resetExport("youtube:a")
        assertEquals("pending", store.savedEntry("youtube:a")!!.export)
        store.markExported("youtube:a", "content://x", "n.m4a")
        store.resetExport("youtube:a")
        assertEquals("done", store.savedEntry("youtube:a")!!.export)
    }

    // --- the drain -----------------------------------------------------------

    @Test fun `the app copy comes from the tagged file in full quality and is copied to music`() {
        server.enqueue(tagged())
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T a")
        downloader(audioUrl = { "$it&dataSaver=1" }, fromCache = { _, _ -> error("never from the cache") }).drain()

        val req = server.takeRequest()
        assertEquals(fileUrl("youtube:a"), req.path)
        assertEquals("TAGGEDM4A", store.audioFileFor("youtube:a").readText())
        assertEquals(listOf(Triple("A - T a.m4a", "audio/mp4", "TAGGEDM4A")), published)
        assertEquals(1, server.requestCount)
        val e = store.savedEntry("youtube:a")!!
        assertEquals("done", e.export); assertEquals("content://media/1", e.uri)
    }

    @Test fun `a song already downloaded by a playlist fetches the tagged file for music only`() {
        store.upsertPin("p1", "Road", listOf(track("youtube:a")))
        store.commitAudio("youtube:a", fakeAudio("PLAIN"))
        server.enqueue(tagged("TAGGED", "audio/mpeg"))
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T")
        downloader().drain()
        assertEquals("PLAIN", store.audioFileFor("youtube:a").readText())
        assertEquals(listOf(Triple("A - T.mp3", "audio/mpeg", "TAGGED")), published)
        assertTrue(cache.listFiles().orEmpty().none { it.name.endsWith(".part") })
    }

    @Test fun `a slow build is waited for, 202 means ask again and is never a failure`() {
        server.enqueue(building("2")); server.enqueue(building("1")); server.enqueue(tagged())
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T a")
        downloader().drain()
        assertEquals("TAGGEDM4A", store.audioFileFor("youtube:a").readText())
        assertEquals(listOf(2000L, 1000L), slept)
        assertEquals(3, server.requestCount)
        assertTrue(OfflineDownloadService.failed.isEmpty())
        assertEquals("done", store.savedEntry("youtube:a")!!.export)
    }

    @Test fun `the music copy of a song downloaded elsewhere waits for the build too`() {
        store.upsertPin("p1", "Road", listOf(track("youtube:a")))
        store.commitAudio("youtube:a", fakeAudio("PLAIN"))
        server.enqueue(building()); server.enqueue(tagged("TAGGED"))
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T")
        downloader().drain()
        assertEquals(listOf(Triple("A - T.m4a", "audio/mp4", "TAGGED")), published)
        assertEquals(1, slept.size)
    }

    @Test fun `a building answer is never kept as the song`() {
        // The host never finishes in time: the last answer is still 202 JSON.
        repeat(400) { server.enqueue(building("10")) }
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        downloader().drain()
        assertFalse(store.audioFileFor("youtube:a").exists())
        assertTrue(OfflineDownloadService.failed[OfflineStore.SAVED_PIN]!!.contains("youtube:a"))
    }

    @Test fun `android 9 keeps the song for ember only`() {
        server.enqueue(tagged())
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        downloader(publish = null).drain()
        assertTrue(store.audioFileFor("youtube:a").exists())
        assertEquals("skipped", store.savedEntry("youtube:a")!!.export)
        val st = savedStatus(store, null, null).getJSONObject(0)
        assertEquals("saved", st.getString("state")); assertEquals("old-android", st.getString("reason"))
    }

    @Test fun `a signed out host fails the saved song with auth`() {
        server.enqueue(MockResponse().setResponseCode(401)); server.enqueue(MockResponse().setResponseCode(401))
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        downloader().drain()
        assertTrue(OfflineDownloadService.failed[OfflineStore.SAVED_PIN]!!.contains("youtube:a"))
        val st = savedStatus(store, OfflineDownloadService.failed[OfflineStore.SAVED_PIN], OfflineDownloadService.failedReason[OfflineStore.SAVED_PIN]).getJSONObject(0)
        assertEquals("failed", st.getString("state")); assertEquals("auth", st.getString("reason"))
        assertTrue(published.isEmpty())
    }

    @Test fun `a music copy that fails is marked failed with the app copy kept`() {
        server.enqueue(tagged())
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        downloader(publish = { _, _, _ -> throw IllegalStateException("MediaStore refused the file") }).drain()
        assertTrue(store.audioFileFor("youtube:a").exists())
        val e = store.savedEntry("youtube:a")!!
        assertEquals("failed", e.export); assertEquals("http", e.reason)
        assertEquals("failed", savedStatus(store, null, null).getJSONObject(0).getString("state"))
    }

    @Test fun `a song removed while its music copy is written takes the copy with it`() {
        server.enqueue(tagged())
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "s")
        downloader(publish = { name, _, _ -> store.removeSaved("youtube:a"); PublicMusic.Written("content://media/7", name) }).drain()
        assertEquals(listOf("content://media/7"), unpublished)
        assertNull(store.savedEntry("youtube:a"))
    }

    // --- the status ----------------------------------------------------------

    @Test fun `the status lists saved songs in the web shape`() {
        store.addSaved(track("youtube:a"), fileUrl("youtube:a"), "A - T a", now = 5)
        var st = savedStatus(store, null, null).getJSONObject(0)
        assertEquals("saving", st.getString("state"))
        assertEquals("A - T a.m4a", st.getString("fileName"))
        assertEquals("Music/Ember", st.getString("location"))
        assertEquals(0L, st.getLong("bytes"))
        store.commitAudio("youtube:a", fakeAudio("12345"))
        store.markExported("youtube:a", "content://m/1", "A - T a (1).m4a")
        st = savedStatus(store, null, null).getJSONObject(0)
        assertEquals("saved", st.getString("state"))
        assertEquals("A - T a (1).m4a", st.getString("fileName"))
        assertEquals(5L, st.getLong("bytes"))
        assertEquals("T youtube:a", st.getString("title"))
        assertEquals("youtube:a", st.getJSONObject("track").getString("id"))
        assertEquals(5L, st.getLong("savedAt"))
    }

    @Test fun `room to save is checked against free space`() {
        assertTrue(hasRoomToSave(cache, need = 1))
        assertFalse(hasRoomToSave(cache, need = Long.MAX_VALUE))
    }

    // --- names ---------------------------------------------------------------

    @Test fun `music file names are made safe again on the phone`() {
        assertEquals("AC DC - Back in Black.m4a", PublicMusic.displayName("AC/DC - Back in Black", "audio/mp4"))
        assertEquals("Song.m4a", PublicMusic.displayName(" ../ ", null))
        assertEquals("_CON.mp3", PublicMusic.displayName("CON", "audio/mpeg; charset=x"))
        assertEquals(200, PublicMusic.safeStem("x".repeat(300)).length)
        // File systems count bytes: CJK is 3 a character, an emoji 4 (never split).
        val cjk = PublicMusic.safeStem("\u6f22".repeat(120))
        assertTrue(cjk.toByteArray(Charsets.UTF_8).size in 198..200)
        val emoji = PublicMusic.safeStem("\uD83C\uDFB5".repeat(140))
        assertEquals(200, emoji.toByteArray(Charsets.UTF_8).size)
        assertTrue(emoji.endsWith("\uD83C\uDFB5"))
        assertEquals("flac", PublicMusic.extFor("audio/flac"))
        assertEquals("audio/mp4", PublicMusic.mimeFor("m4a"))
        assertFalse(PublicMusic.supported(28)); assertTrue(PublicMusic.supported(29))
    }

    // --- the plugin ----------------------------------------------------------

    private class Call(data: JSObject) : PluginCall(null, "EmberOffline", "cb", "m", data) {
        var rejected: String? = null
        override fun resolve(data: JSObject?) {}
        override fun resolve() {}
        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) { rejected = msg }
    }

    @Test fun `save refuses a file url that is not the host's file route`() {
        val plugin = EmberOfflinePlugin()
        EmberOfflinePlugin::class.java.getDeclaredField("store\$delegate").apply { isAccessible = true }.set(plugin, lazyOf(store))
        val t = JSObject(track("youtube:a").toString())
        Call(JSObject().put("track", t).put("fileUrl", "https://evil.example/x").put("fileName", "s")).also {
            plugin.save(it); assertEquals("fileUrl must be the host's file route", it.rejected)
        }
        Call(JSObject().put("fileUrl", "/api/tracks/x/file")).also { plugin.save(it); assertNotNull(it.rejected) }
        assertTrue(store.savedEntries().isEmpty())
    }
}
