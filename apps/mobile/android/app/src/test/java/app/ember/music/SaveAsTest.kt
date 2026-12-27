package app.ember.music

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.getcapacitor.annotation.ActivityCallback
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream

/** "Download file" on Android (EmberOfflinePlugin.saveAs): the "Save as"
 *  screen it asks for and the copy to the place picked there. The screen
 *  itself and the picked document are the system's, not tested here. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SaveAsTest {
    private lateinit var server: MockWebServer
    private val slept = mutableListOf<Long>()
    private val picked = ByteArrayOutputStream()
    private var opened = 0

    @Before fun setUp() { server = MockWebServer(); server.start() }
    @After fun tearDown() { server.shutdown() }

    private fun song(body: String = "TAGGEDM4A") = MockResponse().setHeader("Content-Type", "audio/mp4").setBody(body)

    private fun copy(out: () -> OutputStream = { picked }): String? =
        SongFile.copyTo(OkHttpClient(), server.url("/api/tracks/youtube%3Aa/file").toString(), { slept += it }) { opened++; out() }

    @Test fun `the song is copied whole`() {
        server.enqueue(song())
        assertNull(copy())
        assertEquals("TAGGEDM4A", picked.toString())
    }

    @Test fun `a build still running is waited for`() {
        server.enqueue(MockResponse().setResponseCode(202).setHeader("Content-Type", "application/json").setHeader("Retry-After", "2").setBody("{}"))
        server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After", "1"))
        server.enqueue(song())
        assertNull(copy())
        assertEquals(listOf(2000L, 1000L), slept)
        assertEquals("TAGGEDM4A", picked.toString())
    }

    @Test fun `a refusal is told apart and never opens the picked file`() {
        server.enqueue(MockResponse().setResponseCode(401))
        assertEquals("auth", copy())
        server.enqueue(MockResponse().setResponseCode(410).setBody("{}"))
        assertEquals("http", copy())
        server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody("<html>"))
        assertEquals("http", copy())
        assertEquals(0, opened)
    }

    @Test fun `a song that breaks off or is empty is a failure`() {
        server.enqueue(song("x".repeat(64 * 1024)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY))
        assertEquals("http", copy())
        server.enqueue(song(""))
        assertEquals("http", copy())
    }

    @Test fun `a full disk is said`() {
        server.enqueue(song())
        assertEquals("storage", copy { throw IOException("write failed: ENOSPC (No space left on device)") })
        assertEquals("Not enough space", SongFile.message("storage"))
        assertTrue(SongFile.message("auth").startsWith("401"))
    }

    @Test fun `the save screen suggests the name and type`() {
        val i = SongFile.saveAsIntent("AC/DC - T", "audio/mpeg")
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, i.action)
        assertTrue(i.hasCategory(Intent.CATEGORY_OPENABLE))
        assertEquals("audio/mpeg", i.type)
        assertEquals("AC DC - T.mp3", i.getStringExtra(Intent.EXTRA_TITLE))
        assertEquals("audio/mp4", SongFile.saveAsIntent("A - T", null).type)
        // An odd type from the page never reaches the system.
        assertEquals("A - T.m4a", SongFile.saveAsIntent("A - T", "application/x-evil").getStringExtra(Intent.EXTRA_TITLE))
    }

    @Test fun `only the host's file route is fetched`() {
        assertTrue(SongFile.isHostRoute("/api/tracks/youtube%3Aa/file?title=T"))
        for (bad in listOf("https://evil.example/api/tracks/x", "//evil.example/api/tracks/x", "/api/likes", "")) assertFalse(bad, SongFile.isHostRoute(bad))
        val call = Call(JSObject().put("fileUrl", "https://evil.example/x").put("fileName", "s"))
        EmberOfflinePlugin().saveAs(call)
        assertEquals("fileUrl must be the host's file route", call.rejected)
    }

    // --- the answer of the save screen ---------------------------------------

    private class Call(data: JSObject) : PluginCall(null, "EmberOffline", "cb", "saveAs", data) {
        var rejected: String? = null
        var resolved: JSObject? = null
        override fun resolve(data: JSObject?) { resolved = data }
        override fun reject(msg: String?, code: String?, ex: Exception?, data: JSObject?) { rejected = msg }
    }

    @Test fun `closing the save screen is cancelled, and a lost call does not crash`() {
        val plugin = EmberOfflinePlugin()
        val call = Call(JSObject().put("fileUrl", "/api/tracks/x/file"))
        plugin.saveAsPicked(call, ActivityResult(Activity.RESULT_CANCELED, null))
        assertEquals(true, call.resolved?.getBool("cancelled"))
        assertNull(call.rejected)
        plugin.saveAsPicked(null, ActivityResult(Activity.RESULT_CANCELED, null))
    }

    @Test fun `capacitor finds the callback by the name saveAs gives it`() {
        val m = EmberOfflinePlugin::class.java.declaredMethods.single { it.isAnnotationPresent(ActivityCallback::class.java) }
        assertEquals("saveAsPicked", m.name)
    }
}
