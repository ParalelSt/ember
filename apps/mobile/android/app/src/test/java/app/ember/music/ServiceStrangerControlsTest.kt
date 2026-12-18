package app.ember.music

import android.content.Context
import android.content.ContextWrapper
import android.os.Binder
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ServiceController
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowBinder
import java.time.Duration

/** The owner's car (2026-12-04): "Ember recognized but its controls only work
 *  on phone. Not on the tablet screen." The head unit is driven by a
 *  mirroring app on the phone (JLink, SPlay), an ordinary installed app.
 *  The player service refused every controller it did not know, and Media3
 *  drops the commands of a refused controller without a word, so the car
 *  showed the song and nothing it tapped did anything.
 *
 *  Here a real Media3 MediaController connects to the real session as such an
 *  app (another uid, a package Ember does not know) and presses the buttons. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ServiceStrangerControlsTest {
    private val app = RuntimeEnvironment.getApplication()
    private lateinit var serviceController: ServiceController<EmberPlaybackService>
    private lateinit var service: EmberPlaybackService
    private var remote: MediaController? = null

    @After fun tearDown() {
        remote?.release()
        idle()
        ShadowBinder.reset()
        if (::serviceController.isInitialized) runCatching { serviceController.destroy() }
        MediaCache.releaseShared()
    }

    private fun idle(ms: Long = 0) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    private fun until(what: String, done: () -> Boolean) {
        val end = System.currentTimeMillis() + 3_000
        while (!done() && System.currentTimeMillis() < end) { idle(10); Thread.sleep(5) }
        assertTrue("timed out waiting for $what", done())
    }

    private fun player() = service.onGetSession(
        androidx.media3.session.MediaSession.ControllerInfo.createTestOnlyControllerInfo(app.packageName, 0, android.os.Process.myUid(), 0, 0, false, android.os.Bundle.EMPTY),
    ).player

    private fun track(id: String) = JSONObject("""{"id":"$id","title":"T $id","artist":"A","durationSec":120,"streamUrl":"/api/youtube/stream/$id"}""")

    /** A MediaController in another app: its own package name, its own uid. */
    private fun connectAs(pkg: String, uid: Int): MediaController {
        serviceController = Robolectric.buildService(EmberPlaybackService::class.java).create()
        service = serviceController.get()
        player().setMediaItems(listOf("a", "b", "c").map { TrackItems.toMediaItem(track(it), "http://127.0.0.1:9") }, 0, 0)
        idle()
        val stranger = object : ContextWrapper(app) {
            override fun getPackageName() = pkg
            override fun getApplicationContext(): Context = this
        }
        ShadowBinder.setCallingUid(uid)
        val future = MediaController.Builder(stranger, service.onGetSession(
            androidx.media3.session.MediaSession.ControllerInfo.createTestOnlyControllerInfo(app.packageName, 0, android.os.Process.myUid(), 0, 0, false, android.os.Bundle.EMPTY),
        ).token).buildAsync()
        until("connection") { future.isDone }
        assertTrue("$pkg must be able to connect", runCatching { future.get() }.isSuccess)
        return future.get().also { remote = it }
    }

    @Test fun `a mirroring app's play, pause, next, previous and seek reach the player`() {
        val car = connectAs("com.jlink.carlink", 10_901)
        assertTrue(Binder.getCallingUid() != android.os.Process.myUid())

        car.play()
        until("play") { player().playWhenReady }

        car.pause()
        until("pause") { !player().playWhenReady }

        car.seekToNext()
        until("next") { player().currentMediaItemIndex == 1 }

        // Seek, to a song in the queue and a point in it. (Seeking inside the
        // current song alone waits for the player to know it is seekable,
        // which a test stream never gets to.)
        car.seekTo(2, 30_000)
        until("seek") { player().currentMediaItemIndex == 2 && player().currentPosition in 29_000..31_000 }

        car.seekToPreviousMediaItem()
        until("previous") { player().currentMediaItemIndex == 1 }

        car.seekToPreviousMediaItem()
        until("previous again") { player().currentMediaItemIndex == 0 }

        // It sees what is playing, as the head unit's screen does.
        until("metadata") { car.currentMediaItem?.mediaId == "a" }
    }

    @Test fun `a mirroring app cannot hand the player a queue or read the library`() {
        val car = connectAs("com.splay.carplay", 10_902)
        assertTrue(car.isCommandAvailable(Player.COMMAND_PLAY_PAUSE))
        assertTrue(car.isCommandAvailable(Player.COMMAND_SEEK_TO_NEXT))
        assertFalse(car.isCommandAvailable(Player.COMMAND_SET_MEDIA_ITEM))
        assertFalse(car.isCommandAvailable(Player.COMMAND_CHANGE_MEDIA_ITEMS))
        assertFalse(car.isSessionCommandAvailable(androidx.media3.session.SessionCommand.COMMAND_CODE_LIBRARY_GET_CHILDREN))
        // Asking anyway does nothing.
        car.setMediaItem(TrackItems.toMediaItem(track("x"), "http://127.0.0.1:9"))
        idle(50)
        assertEquals(listOf("a", "b", "c"), (0 until player().mediaItemCount).map { player().getMediaItemAt(it).mediaId })
    }
}
