package app.ember.music

import android.content.Context
import com.getcapacitor.JSObject
import com.getcapacitor.PluginMethod
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/** The cold start with no network (OfflineShell, EmberActivity): the page's
 *  cached shell when it reported a complete snapshot for this server, the
 *  bundled offline.html otherwise, and the ordinary load with a network. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OfflineShellTest {
    private val app = RuntimeEnvironment.getApplication()
    private val prefs = app.getSharedPreferences(OfflineShell.PREFS, Context.MODE_PRIVATE)
    private val snap = OfflineShell.Snapshot("0.7.56-abc", "https://ember.example.ts.net")

    @Before fun setUp() {
        prefs.edit().clear().commit()
    }

    @Test fun `with a validated network the app loads the server as always`() {
        assertEquals(OfflineShell.ColdStart.SERVER, OfflineShell.coldStart(true, snap, "https://ember.example.ts.net"))
        assertEquals(OfflineShell.ColdStart.SERVER, OfflineShell.coldStart(true, null, "https://ember.example.ts.net"))
    }

    @Test fun `with no network and a snapshot it opens the cached shell`() {
        assertEquals(OfflineShell.ColdStart.SHELL, OfflineShell.coldStart(false, snap, "https://ember.example.ts.net"))
        assertEquals(OfflineShell.ColdStart.SHELL, OfflineShell.coldStart(false, snap, "https://EMBER.example.ts.net/"))
    }

    @Test fun `with no network and no snapshot it opens offline html`() {
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, null, "https://ember.example.ts.net"))
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, snap, null))
    }

    @Test fun `a snapshot of another server does not count`() {
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, snap, "https://other.example.ts.net"))
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, snap, "https://ember.example.ts.net:8443"))
    }

    @Test fun `a plain http LAN server has no service worker, so offline html`() {
        val lan = OfflineShell.Snapshot("b", "http://192.168.1.20:3000")
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, lan, "http://192.168.1.20:3000"))
    }

    @Test fun `http on localhost is a secure context (the emulator through adb reverse)`() {
        val local = OfflineShell.Snapshot("b", "http://localhost:3050")
        assertEquals(OfflineShell.ColdStart.SHELL, OfflineShell.coldStart(false, local, "http://localhost:3050"))
        assertTrue(OfflineShell.secureContext("http://127.0.0.1:3050"))
        assertTrue(OfflineShell.secureContext("https://ember.example.ts.net"))
        assertFalse(OfflineShell.secureContext("http://10.0.2.2:3050"))
        assertFalse(OfflineShell.secureContext("file:///android_asset/x.html"))
    }

    @Test fun `origins compare scheme, host and port only`() {
        assertEquals("http://localhost:3050", OfflineShell.originOf("http://localhost:3050/library?x=1"))
        assertEquals("https://ember.example.ts.net", OfflineShell.originOf("HTTPS://Ember.Example.ts.net"))
        assertNull(OfflineShell.originOf("not a url"))
        assertNull(OfflineShell.originOf("capacitor://localhost/x"))
    }

    @Test fun `the hint is added to the server URL, path and query kept`() {
        assertEquals("http://localhost:3050/?ember-offline=1", OfflineShell.hintedUrl("http://localhost:3050"))
        assertEquals("https://ember.example.ts.net/?ember-offline=1", OfflineShell.hintedUrl("https://ember.example.ts.net/"))
        assertEquals("https://e.example/start?a=1&ember-offline=1", OfflineShell.hintedUrl("https://e.example/start?a=1"))
    }

    @Test fun `the page's report is kept for the next cold start and can be cleared`() {
        assertNull(OfflineShell.load(prefs))
        assertTrue(OfflineShell.save(prefs, "0.7.56-abc", "https://ember.example.ts.net"))
        assertEquals(snap, OfflineShell.load(prefs))
        assertFalse(OfflineShell.save(prefs, "0.7.56-abc", "https://ember.example.ts.net"))
        assertTrue(OfflineShell.save(prefs, null, "https://ember.example.ts.net"))
        assertNull(OfflineShell.load(prefs))
        assertFalse(OfflineShell.save(prefs, "", "https://ember.example.ts.net"))
        assertFalse(OfflineShell.save(prefs, "b", null))
        assertNull(OfflineShell.load(prefs))
    }

    @Test fun `a cleared record (kill switch, sign-out) sends the next offline cold start to offline html`() {
        val url = "https://ember.example.ts.net"
        OfflineShell.save(prefs, "0.7.56-abc", url)
        assertEquals(OfflineShell.ColdStart.SHELL, OfflineShell.coldStart(false, OfflineShell.load(prefs), url))
        // What shellReady({ buildId: null }) does (lib/shellSw/client.ts
        // teardownShellSw, purgeShellSw).
        assertTrue(OfflineShell.save(prefs, null, url))
        assertEquals(OfflineShell.ColdStart.OFFLINE_PAGE, OfflineShell.coldStart(false, OfflineShell.load(prefs), url))
        // The record stays cleared across a restart (it is on disk).
        val again = app.getSharedPreferences(OfflineShell.PREFS, Context.MODE_PRIVATE)
        assertNull(OfflineShell.load(again))
        // Online the app loads the server as always, record or not.
        assertEquals(OfflineShell.ColdStart.SERVER, OfflineShell.coldStart(true, OfflineShell.load(prefs), url))
    }

    @Test fun `the page's buildId null reaches shellReady as null, which clears the record`() {
        // Capacitor hands the plugin the call's JSON: a JS null must read as
        // null (not the string "null"), or the record would never clear.
        assertNull(JSObject("{\"buildId\":null}").getString("buildId"))
        assertNull(JSObject("{}").getString("buildId"))
        assertEquals("b2", JSObject("{\"buildId\":\"b2\"}").getString("buildId"))
    }

    @Test fun `the page can report through EmberApp`() {
        val names = EmberAppPlugin::class.java.methods.filter { it.isAnnotationPresent(PluginMethod::class.java) }.map { it.name }
        assertTrue(names.contains("shellReady"))
        assertTrue(names.contains("shellBooted"))
    }

    @Test fun `the activity decides the cold start here and keeps offline html as the last resort`() {
        val activity = File("src/main/java/app/ember/music/EmberActivity.java").readText()
        assertTrue(activity.contains("OfflineShell.INSTANCE.coldStart("))
        assertTrue(activity.contains("OfflineShell.INSTANCE.hintedUrl(appUrl)"))
        assertTrue(activity.contains("postDelayed(shellTimeout, OfflineShell.BOOT_TIMEOUT_MS)"))
        assertNotNull(Regex("""shellTimeout = \(\) -> \{[^}]*loadOfflinePage\(\)""").find(activity))
    }
}
