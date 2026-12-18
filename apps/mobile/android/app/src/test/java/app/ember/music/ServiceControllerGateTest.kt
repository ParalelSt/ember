package app.ember.music

import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.os.Bundle
import android.os.Process
import androidx.media3.common.Player
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config

/** The exported playback service against real controllers (security audit
 *  2026-09-25, M4). Before it, any installed app could bind and browse the
 *  member's library, history and search. Then strangers were refused
 *  outright, which dropped every button a mirroring app (JLink, SPlay) sent
 *  from the car screen (2026-12-04); now they get the transport controls. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ServiceControllerGateTest {
    private val app = RuntimeEnvironment.getApplication()
    private lateinit var controller: ServiceController<EmberPlaybackService>
    private lateinit var service: EmberPlaybackService

    private fun start() {
        controller = Robolectric.buildService(EmberPlaybackService::class.java).create()
        service = controller.get()
    }

    @After fun tearDown() {
        if (::controller.isInitialized) runCatching { controller.destroy() }
    }

    private fun info(pkg: String, uid: Int, trusted: Boolean = false) =
        MediaSession.ControllerInfo.createTestOnlyControllerInfo(pkg, 0, uid, 0, 0, trusted, Bundle.EMPTY)

    private fun install(pkg: String, uid: Int, system: Boolean = false) {
        val pi = PackageInfo().apply {
            packageName = pkg
            applicationInfo = ApplicationInfo().apply {
                packageName = pkg
                this.uid = uid
                flags = if (system) ApplicationInfo.FLAG_SYSTEM else 0
            }
        }
        shadowOf(app.packageManager).installPackage(pi)
    }

    private fun session() = service.onGetSession(info(app.packageName, Process.myUid()))

    @Test fun `Ember's own controllers still connect and see the library root`() {
        start()
        val own = info(app.packageName, Process.myUid())
        assertTrue(service.Callback().onConnect(session(), own).isAccepted)
        val root = service.Callback().onGetLibraryRoot(session(), own, null).get()
        assertEquals(LibraryResult.RESULT_SUCCESS, root.resultCode)
    }

    /** The player commands a controller got, or null when refused. */
    private fun playerCommands(who: MediaSession.ControllerInfo) =
        service.Callback().onConnect(session(), who).takeIf { it.isAccepted }?.availablePlayerCommands

    private fun sessionCommands(who: MediaSession.ControllerInfo) =
        service.Callback().onConnect(session(), who).availableSessionCommands

    private val transport = listOf(
        Player.COMMAND_PLAY_PAUSE, Player.COMMAND_STOP, Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
        Player.COMMAND_SEEK_TO_PREVIOUS, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
        Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA,
    )

    /** The buttons of a now-playing screen work; nothing else does. */
    private fun assertControlsOnly(who: MediaSession.ControllerInfo) {
        val players = playerCommands(who)
        assertNotNull("${who.packageName} must connect (2026-12-04: car taps were dropped)", players)
        transport.forEach { assertTrue("${who.packageName} needs player command $it", players!!.contains(it)) }
        // No queue or URL of its own.
        assertFalse(players!!.contains(Player.COMMAND_SET_MEDIA_ITEM))
        assertFalse(players.contains(Player.COMMAND_CHANGE_MEDIA_ITEMS))
        val sessions = sessionCommands(who)
        assertTrue(sessions.contains(SessionCommand(EmberPlaybackService.COMMAND_SHUFFLE, Bundle.EMPTY)))
        assertTrue(sessions.contains(SessionCommand(EmberPlaybackService.COMMAND_REPEAT, Bundle.EMPTY)))
        // No library, no search, no likes, none of Ember's own commands.
        listOf(SessionCommand.COMMAND_CODE_LIBRARY_GET_LIBRARY_ROOT, SessionCommand.COMMAND_CODE_LIBRARY_GET_CHILDREN,
            SessionCommand.COMMAND_CODE_LIBRARY_GET_ITEM, SessionCommand.COMMAND_CODE_LIBRARY_SEARCH,
            SessionCommand.COMMAND_CODE_LIBRARY_GET_SEARCH_RESULT, SessionCommand.COMMAND_CODE_SESSION_SET_RATING,
        ).forEach { assertFalse("library command $it", sessions.contains(it)) }
        assertFalse(sessions.contains(SessionCommand(CarButtons.COMMAND_LIKE, Bundle.EMPTY)))
        assertFalse(sessions.contains(SessionCommand(EmberPlaybackService.COMMAND_AUTO_CACHE, Bundle.EMPTY)))
        val root = service.Callback().onGetLibraryRoot(session(), who, null).get()
        assertEquals(LibraryResult.RESULT_ERROR_PERMISSION_DENIED, root.resultCode)
        val children = service.Callback().onGetChildren(session(), who, "root", 0, 10, null).get()
        assertEquals(LibraryResult.RESULT_ERROR_PERMISSION_DENIED, children.resultCode)
    }

    @Test fun `an installed stranger gets the transport controls only, and no library`() {
        install("com.example.spyware", 10_777)
        start()
        assertControlsOnly(info("com.example.spyware", 10_777))
    }

    /** The owner's car (2026-12-04): JLink / SPlay on the phone drive Ember
     *  for the head unit. They are neither Google's nor the system's, Ember
     *  may not even see their package (Android 11+ visibility), and they talk
     *  through the platform session (a legacy controller). */
    @Test fun `a mirroring app like JLink or SPlay can play, pause, skip and seek`() {
        start()
        val legacy = MediaSession.ControllerInfo.LEGACY_CONTROLLER_VERSION
        for (pkg in listOf("com.jlink.carlink", "com.splay.carplay", "com.example.headunit")) {
            assertControlsOnly(MediaSession.ControllerInfo.createTestOnlyControllerInfo(pkg, 0, 10_900, legacy, 0, false, Bundle.EMPTY))
        }
        // Installed and visible to Ember: the same.
        install("com.jlink.carlink", 10_901)
        assertControlsOnly(MediaSession.ControllerInfo.createTestOnlyControllerInfo("com.jlink.carlink", 0, 10_901, legacy, 0, false, Bundle.EMPTY))
    }

    @Test fun `a platform controller Android does not name gets the controls`() {
        start()
        assertControlsOnly(MediaSession.ControllerInfo.createTestOnlyControllerInfo(
            ControllerPolicy.LEGACY_CONTROLLER, 0, 10_902, MediaSession.ControllerInfo.LEGACY_CONTROLLER_VERSION, 0, false, Bundle.EMPTY))
    }

    @Test fun `a stranger using Android Auto's package name without being it gets the controls only`() {
        install("com.google.android.projection.gearhead", 10_778, system = false)
        start()
        assertControlsOnly(info("com.google.android.projection.gearhead", 10_778))
        // Claiming a name the package manager has under another uid.
        assertControlsOnly(info("com.google.android.projection.gearhead", 10_779))
    }

    @Test fun `a preinstalled Android Auto gets the whole player`() {
        install("com.google.android.projection.gearhead", 10_780, system = true)
        start()
        val car = info("com.google.android.projection.gearhead", 10_780)
        assertTrue(playerCommands(car)!!.contains(Player.COMMAND_SET_MEDIA_ITEM))
        assertTrue(sessionCommands(car).contains(SessionCommand.COMMAND_CODE_LIBRARY_GET_CHILDREN))
        assertTrue(sessionCommands(car).contains(SessionCommand(CarButtons.COMMAND_LIKE, Bundle.EMPTY)))
        assertEquals(LibraryResult.RESULT_SUCCESS, service.Callback().onGetLibraryRoot(session(), car, null).get().resultCode)
    }

    @Test fun `a controller Android trusts for media control connects`() {
        install("com.example.watchcompanion", 10_781)
        start()
        assertTrue(service.Callback().onConnect(session(), info("com.example.watchcompanion", 10_781, trusted = true)).isAccepted)
    }
}
