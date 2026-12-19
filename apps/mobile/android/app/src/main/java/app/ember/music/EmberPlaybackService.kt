package app.ember.music

import android.content.Context
import android.content.Intent
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.webkit.CookieManager
import androidx.media3.cast.CastPlayer
import androidx.media3.cast.SessionAvailabilityListener
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.ShuffleOrder
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.android.gms.cast.framework.CastContext
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import java.util.concurrent.Executors

/** Ember's audio engine on Android, and the thing Android Auto talks to.
 *
 *  A MediaLibraryService so the car can browse; ExoPlayer for the audio;
 *  Media3 provides the notification, lock-screen and Bluetooth controls, and
 *  the foreground-service lifecycle. The queue lives HERE: the WebView is a
 *  client (see EmberPlayerPlugin) and may be destroyed while music plays. */
class EmberPlaybackService : MediaLibraryService() {
    companion object {
        const val TAG = "EmberPlayback"
        const val COMMAND_SHUFFLE = "ember.shuffle"
        const val COMMAND_REPEAT = "ember.repeat"
        /** The auto cache setting from the web UI: `enabled`. It always
         *  works on mobile data too. */
        const val COMMAND_AUTO_CACHE = "ember.autoCache"
        /** `{ bytes, count, cap }` of the auto cache. */
        const val COMMAND_CACHE_STATS = "ember.cacheStats"
        const val COMMAND_CACHE_CLEAR = "ember.cacheClear"
        /** Where the queue came from (`contextType`, `baseCount`), for
         *  loop-all's wrap point in the prefetch window. */
        const val COMMAND_QUEUE_CONTEXT = "ember.queueContext"
        /** Volume normalization on or off (`enabled`), the web app's setting. */
        const val COMMAND_NORMALIZE = "ember.normalize"
        /** The equalizer (`enabled`, `bands`: five dB gains), the web app's
         *  setting. Kept on disk, so the car follows it too. */
        const val COMMAND_EQUALIZER = "ember.equalizer"
        /** The audio output the app's picker pinned (`deviceId`: an
         *  AudioDeviceInfo id, -1 for Android's own routing). */
        const val COMMAND_OUTPUT = "ember.output"
        /** Session extras the plugin mirrors into its state. */
        const val EXTRA_CACHED_IDS = "cachedIds"
        const val EXTRA_OFFLINE_STALLED = "offlineStalled"
        const val EXTRA_OFFLINE = "offline"
        /** The pinned output's AudioDeviceInfo id, -1 for none (automatic). */
        const val EXTRA_OUTPUT_PREFERRED = "outputPreferredId"
        /** Whether the queue is shuffled (QueueShuffle): the car's button or
         *  the app's. The ExoPlayer's flag says the same, but a cast device
         *  has none. */
        const val EXTRA_SHUFFLE = "shuffle"
        /** The app's own shuffle button (`on`, and `order`: the song ids from
         *  before, when it turned shuffle on). The app has reordered its
         *  queue itself; this only keeps the flag and the way back. */
        const val COMMAND_SHUFFLE_STATE = "ember.shuffleState"
        /** The app's "Tap to retry": the failed song reloads with the host's
         *  retry mark (ListenerRetry), not as a plain play. */
        const val COMMAND_RETRY = "ember.retry"
        /** The app's Previous button, run on the session's player here
         *  (PlayHistory). A plain seekToPrevious from the app's
         *  MediaController first shows the song above (Media3 masks the move
         *  locally) and only then the song the service really went back to. */
        const val COMMAND_PREVIOUS = "ember.previous"
        /** A tap on a song in the app's "Played" list (`index`: its entry in
         *  the queue): back through the play history to it, as Previous
         *  pressed until it lands there, without the restart rule. */
        const val COMMAND_BACK = "ember.back"
        /** The play history as the app's queue sheet shows it (PlayHistory
         *  .visible): song ids, oldest first, newest last. Absent from a
         *  service from before it, so the app knows to show none. */
        const val EXTRA_PLAYED = "played"
        /** Apps that are the car: the heart button needs to know which songs
         *  are liked once one of them connects. */
        val CAR_PACKAGES = setOf(
            "com.google.android.projection.gearhead",
            "com.google.android.autosimulator",
            "com.android.car.media",
            "com.google.android.carassistant",
        )
        /** "Open Ember when this device starts" (BootReceiver): load the
         *  saved queue, and play it when [EXTRA_PLAY] is true. */
        const val ACTION_BOOT_RESUME = "app.ember.music.BOOT_RESUME"
        const val EXTRA_PLAY = "play"
        /** How long a service started for a media button or at boot (the
         *  app was closed) may take to show its notification before it
         *  gives up cleanly. Android allows 5 s (10 s on 12+). */
        const val MEDIA_BUTTON_GUARD_MS = 3_500L
        private const val GUARD_CHANNEL = "ember.resume"
        private const val GUARD_NOTIFICATION_ID = 7201
        private const val LIKES_MAX_AGE_MS = 5 * 60_000L
        private const val NORMALIZE_PREFS = "ember.normalize"
        private const val TICK_MS = 5_000L
        /** Buffered this far ahead, the song is not waiting on the network. */
        private const val SETTLED_AHEAD_MS = 30_000L

        /** Whether the current song is loaded far enough that a prefetch
         *  will not compete with it. The player loads the playing song whole
         *  (SongLoadControl), which on a slow connection takes a while, so 30 s
         *  ahead counts too: the player is not waiting on the network then.
         *  null when the length is unknown (the policy then waits for 45 s of
         *  play instead). */
        fun settled(durationMs: Long, bufferedMs: Long, aheadMs: Long, wholeOnDisk: Boolean): Boolean? = when {
            wholeOnDisk -> true
            durationMs == C.TIME_UNSET || durationMs <= 0 -> null
            bufferedMs >= durationMs - 1_000 -> true
            else -> aheadMs >= SETTLED_AHEAD_MS
        }

        /** Window indexes in play order (the car's shuffle button shuffles
         *  natively; the web app's shuffle is already in the queue order). */
        fun playOrder(timeline: Timeline, shuffle: Boolean): List<Int> {
            val out = ArrayList<Int>(timeline.windowCount)
            var i = timeline.getFirstWindowIndex(shuffle)
            while (i != C.INDEX_UNSET && out.size < timeline.windowCount) {
                out.add(i)
                i = timeline.getNextWindowIndex(i, Player.REPEAT_MODE_OFF, shuffle)
            }
            return out
        }

        /** The policy's view of one queue item: its id, the absolute stream
         *  URL (null when the track has none), and whether the server has
         *  flagged it. */
        fun policyTrack(item: MediaItem): AutoCachePolicy.Track {
            val json = TrackItems.trackOf(item)
            fun str(k: String) = json?.takeIf { it.has(k) && !it.isNull(k) }?.optString(k)?.takeIf { it.isNotEmpty() }
            // A live station has no end to download to: no address, so the
            // policy passes it over.
            val stream = if (TrackItems.isLive(json)) null
                else if (json == null || str("streamUrl") != null) item.localConfiguration?.uri?.toString() else null
            return AutoCachePolicy.Track(item.mediaId, stream, str("unavailableAt"))
        }

        /** The music player: streams (through the auto cache, see MediaCache),
         *  or the downloaded copy when there is one (OfflineAudio), through
         *  the equalizer [eq] when given (Equalizer.kt), marking the listener's
         *  retry of a failed song when [retry] is given (ListenerRetry). It
         *  waits out a dropped connection (PatientLoadErrors) and loads the
         *  playing song whole (SongLoadControl). Its own function so tests
         *  build the same one. */
        fun buildPlayer(
            context: Context,
            streams: DataSource.Factory,
            offline: OfflineStore,
            eq: AudioProcessor? = null,
            retry: ListenerRetry? = null,
            loads: SongLoadControl = SongLoadControl(),
            saver: OfflineAudio.Saver? = null,
        ): ExoPlayer =
            (if (eq != null) ExoPlayer.Builder(context, EqualizerProcessor.renderers(context, eq)) else ExoPlayer.Builder(context))
                .setMediaSourceFactory(
                    DefaultMediaSourceFactory(context)
                        .setDataSourceFactory(OfflineAudio.dataSourceFactory(context, retry?.dataSourceFactory(streams) ?: streams, offline, saver))
                        .setLoadErrorHandlingPolicy(PatientLoadErrors()),
                )
                .setLoadControl(loads)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
                .setHandleAudioBecomingNoisy(true)
                // Screen off, Android lets the CPU and Wi-Fi sleep; the audio
                // output alone does not keep the stream's download going,
                // and the song ran dry mid-way. Held only while it plays.
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build()
                // Shuffle reorders the queue itself (QueueShuffle), so the
                // shuffle flag must never change the play order as well.
                .also { it.setShuffleOrder(ShuffleOrder.UnshuffledShuffleOrder(0)) }
                .also { p -> retry?.let { p.addListener(it) } }
                .also { loads.follow(it) }
    }

    private lateinit var player: ExoPlayer
    private lateinit var normalizer: Normalizer
    /** The session's player when nothing is cast: the ExoPlayer at the
     *  person's level times the song's gain. */
    private lateinit var levelPlayer: LevelPlayer
    /** Casting (CastSupport.kt): null on a phone without Google Play
     *  services, where there is nothing to cast with. */
    private var castPlayer: CastPlayer? = null
    private var castSwitch: CastSwitch? = null
    /** Signing cast links: a network call, never behind a slow browse list. */
    private val castIo = Executors.newSingleThreadExecutor()
    /** The player that plays now: the phone's, or the cast device's. */
    private val active: Player get() = castSwitch?.active ?: player
    /** A quiet song's boost past full volume (LoudnessBooster). */
    private lateinit var booster: LoudnessBooster
    /** The equalizer in the player's audio sink; its settings live on disk. */
    private val equalizer = EqualizerProcessor()
    private lateinit var savedQueue: SavedQueue
    private lateinit var session: MediaLibrarySession
    lateinit var api: ServerApi
    private lateinit var tree: BrowseTree
    /** Covers on the Ember server go to the car as content URIs (ArtworkProvider). */
    private val artAuthority: String by lazy { ArtworkUris.authority(packageName) }
    private val shuffle = ShuffleState()
    /** What Previous goes back to on the phone (PlayHistory): the songs
     *  actually played, so a tap further down the queue then Previous returns
     *  to the song before the tap. The TV keeps its own while casting. */
    private val history = PlayHistory()
    /** The history the session's player follows: the phone's, or the TV's
     *  while casting. Its songs are the app's "Played" list. */
    private var activeHistory: PlayHistory = history
    /** The song last counted as a play, on the phone or the TV: handing it
     *  from one to the other is not a new play (QueueListener). */
    private val lastHeard = QueueListener.LastHeard()
    /** "Tap to retry" from the app (COMMAND_RETRY). */
    private val listenerRetry = ListenerRetry()
    private val liked = LikedSongs()
    @Volatile private var likesLoading = false
    /** The last custom layout sent: only a change is sent again. */
    private var lastButtons: Triple<Boolean?, Boolean, Int>? = null
    /** Root tabs the car last asked for (EXTRAS_KEY_ROOT_CHILDREN_LIMIT). */
    @Volatile private var rootLimit = 0
    /** A headset's or a car's single play/pause button: 1, 2 or 3 presses. */
    private val presses by lazy {
        PressCounter(later = { ms, fn ->
            val r = Runnable(fn)
            handler.postDelayed(r, ms)
            ({ handler.removeCallbacks(r) })
        }) { runKey(it) }
    }
    private lateinit var overlay: PrankOverlay
    private val io = Executors.newSingleThreadExecutor()
    /** Loading the saved queue (a local file): never behind a slow browse
     *  list or the liked songs on `io`, since a play key with the app closed
     *  has seconds to show its notification. */
    private val resumeIo = Executors.newSingleThreadExecutor()
    /** Set in onCreate, cleared by the first start command: a media button
     *  that is the reason the service exists (the app was closed). */
    private var firstStart = true
    @Volatile private var likesLoadedAt = 0L
    /** Loudness lookups, apart from `io`: a slow browse list must not hold
     *  back the next song's level (and the other way round). */
    private val gainIo = Executors.newSingleThreadExecutor()
    /** Prefetch downloads and cache clearing, one at a time. */
    private val cacheIo = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var cache: SimpleCache
    private lateinit var offline: OfflineStore
    private lateinit var net: NetworkWatch
    /** Internal for tests, which read its last decision. */
    internal lateinit var autoCacher: AutoCacher
    private lateinit var offlinePlayback: OfflinePlayback
    /** Whether the connection gets anything through (a validated network
     *  can carry nothing on a weak mobile signal). Internal for tests,
     *  which swap in one whose probe they answer. */
    internal lateinit var health: ConnectionHealth
    /** Asking the server whether it can be reached: never behind anything. */
    private val probeIo = Executors.newSingleThreadExecutor()
    private var queueContextType: String? = null
    private var queueBaseCount = 0
    private var publishedExtras: Triple<List<String>, Boolean, Boolean>? = null
    private val tickLoop = Runnable { cacheTick() }
    /** The output the app's picker pinned (AudioOutputs.kt). */
    private val output = OutputPreference(route = ::routeTo, publish = ::publishExtras)
    private val audioManager: AudioManager? get() = getSystemService(AUDIO_SERVICE) as AudioManager?
    /** The player's own log to the server (PlaybackLog.kt): it sends with
     *  no page open, which is all the car ever has. */
    lateinit var playbackLog: PlaybackLog
    private lateinit var playWatch: PlayWatch
    /** Sending log batches: never behind a browse list on `io`. Shared with
     *  the updater's log (NativeLogThreads): one thread per process. */
    private val logIo get() = NativeLogThreads.io
    /** The log's timers, off the main thread: the watchdog must fire while
     *  the main thread is stuck in an audio focus request. The thread is
     *  shared; this service's own timers end with it (onDestroy). */
    private val logTimers = NativeLogThreads.Timers()
    /** Car controllers connected now (Android Auto, the car's media centre):
     *  the log's surface. */
    private val carControllers: MutableSet<String> = java.util.Collections.synchronizedSet(HashSet())

    override fun onCreate() {
        super.onCreate()
        DiscordDiagnostics.init(this)
        DiscordDiagnostics.add("EmberPlaybackService onCreate")
        val baseUrl = ServerConfig.baseUrl(this)
        api = ServerApi(baseUrl) { CookieManager.getInstance().getCookie(baseUrl) }
        health = ConnectionHealth(
            probe = api::reachable,
            io = { probeIo.execute(it) },
            main = { handler.post(it) },
            later = { ms, task ->
                handler.postDelayed(task, ms)
                ({ handler.removeCallbacks(task) })
            },
            onChange = ::connectionChanged,
        )
        // Read at call time: offline and net are set up just below.
        tree = BrowseTree(
            api, artAuthority,
            downloads = ::downloadedTracks,
            downloadedArt = { offline.artFileFor(it).exists() },
            online = ::online,
            onLiked = { ids -> handler.post { liked.replace(ids); refreshButtons() } },
            notice = { UpdateRules.carNotice(AppUpdater.isReady()) },
            location = { RadioPlaces.lastKnown(this) },
        )
        // Streams go through the same OkHttp client, so they carry the cookie
        // and get the same 401 retry as the JSON calls. Every byte they bring
        // in shows the connection works (ConnectionHealth).
        val dataSource = OkHttpDataSource.Factory(api.http).setTransferListener(DataSeen { health.onData() })
        cache = MediaCache.shared(this)
        offline = OfflineStore.shared(this)
        val streams = MediaCache.dataSourceFactory(cache, dataSource)
        equalizer.settings = EqSettings.load(EqSettings.prefs(this))
        DataSaver.on = AutoCachePrefs.dataSaver(getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE))
        player = buildPlayer(this, streams, offline, equalizer, listenerRetry, saver = object : OfflineAudio.Saver {
            override fun wanted() = DataSaver.on
            override fun prepare(id: String, low: Boolean) { DataSaver.prepare(cache, id, low) }
        })
        // A load that failed on the connection: is it there at all?
        player.addAnalyticsListener(object : androidx.media3.exoplayer.analytics.AnalyticsListener {
            override fun onLoadError(
                eventTime: androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime,
                loadEventInfo: androidx.media3.exoplayer.source.LoadEventInfo,
                mediaLoadData: androidx.media3.exoplayer.source.MediaLoadData,
                error: java.io.IOException,
                wasCanceled: Boolean,
            ) {
                if (PatientLoadErrors.isTransport(error)) health.suspect()
            }
        })
        player.addListener(QueueListener(
            player,
            recordPlay = ::recordPlay,
            extendQueue = ::maybeExtendQueue,
            // Read at call time: offlinePlayback is set up in startAutoCache below.
            offlineHandles = { offlinePlayback.handles(it) },
            offlineSkips = { offlinePlayback.skips(it) },
            onUnplayable = UnplayableNotices::record,
            extendAfterFailure = ::extendAfterFailure,
            lastHeard = lastHeard,
        ))
        player.addListener(history.Tracker(player))
        history.onChange = { if (activeHistory === history) publishExtras() }
        savedQueue = SavedQueue(java.io.File(filesDir, SavedQueue.FILE_NAME))
        player.addListener(savedQueue.Saver(player, io))
        overlay = PrankOverlay(this, player, dataSource, baseUrl)
        booster = LoudnessBooster(player)
        normalizer = Normalizer(
            player, GainStore(getSharedPreferences(NORMALIZE_PREFS, MODE_PRIVATE)), api::trackGain, gainIo,
            main = { handler.post(it) },
            booster = booster,
            delay = { ms, r -> handler.postDelayed(r, ms) },
        )
        normalizer.setEnabled(getSharedPreferences(NORMALIZE_PREFS, MODE_PRIVATE).getBoolean("enabled", true))
        // The session (the app, the notification, the car) sets the person's
        // level; the player underneath adds the song's gain (Normalizer).
        levelPlayer = LevelPlayer(player, normalizer, history) { on -> setShuffle(on) }
        startLog(baseUrl)
        session = MediaLibrarySession.Builder(this, levelPlayer, Callback())
            // Covers on the Ember server need the cookie; others must not get it.
            .setBitmapLoader(ArtworkSources.bitmapLoader(this, baseUrl, dataSource, OkHttpDataSource.Factory(okhttp3.OkHttpClient())))
            .build()
        startAutoCache(streams)
        startCasting(baseUrl)
        watchOutputs()
        // Like, shuffle and repeat as buttons on the now-playing screen (car +
        // notification), each showing its state.
        player.addListener(buttonWatch)
        refreshButtons()
        watchForUpdates()
        startDiscord(baseUrl)
    }

    // ── Discord (DiscordPresence) ───────────────────────────────────────

    private lateinit var discord: DiscordPresence
    /** Internal for tests, whose timers run on a clock of their own. */
    internal var discordClock: () -> Long = System::currentTimeMillis
    private val discordWatch = object : Player.Listener {
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) = discordRefresh()
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) = discordRefresh()
        override fun onPlaybackStateChanged(playbackState: Int) = discordRefresh()
        // Ready again after buffering: the bar has been running ahead.
        override fun onIsPlayingChanged(isPlaying: Boolean) = discordRefresh()
        // The stream said how long the song really is.
        override fun onTimelineChanged(timeline: Timeline, reason: Int) = discordRefresh()
        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
            if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) discordRefresh()
        }
    }
    /** The switch or the activity changed, on whichever thread did that. */
    private val discordChange: () -> Unit = {
        handler.post {
            if (::discord.isInitialized) {
                DiscordDiagnostics.environment(this, DiscordSharing.load(DiscordSharing.prefs(this)))
                discord.retryNow()
            }
        }
    }

    private fun discordRefresh() {
        if (DiscordDiagnostics.enabled) runCatching {
            val item = active.currentMediaItem
            DiscordDiagnostics.addIfChanged(
                "player -> presence: title=${item?.mediaMetadata?.title}, artist=${item?.mediaMetadata?.artist}, " +
                    "playWhenReady=${active.playWhenReady}, state=${active.playbackState}",
            )
        }
        if (::discord.isInitialized) discord.refresh()
    }

    private fun startDiscord(baseUrl: String) {
        val prefs = DiscordSharing.prefs(this)
        DiscordDiagnostics.init(this)
        DiscordDiagnostics.environment(this, DiscordSharing.load(prefs))
        discord = DiscordPresence(
            engine = DiscordEngines.shared(),
            sharing = { DiscordSharing.load(prefs) },
            current = { discordCardOf(active, baseUrl, discordClock()) },
            now = { discordClock() },
            later = { ms, task ->
                val r = Runnable(task)
                handler.postDelayed(r, ms)
                ({ handler.removeCallbacks(r) })
            },
            log = ::discordLog,
            trace = { Log.d(NativeDiscordEngine.TAG, it); DiscordDiagnostics.add(it) },
        )
        player.addListener(discordWatch)
        DiscordSharing.addListener(discordChange)
        discord.refresh()
    }

    // ── App updates (AppUpdater) ────────────────────────────────────────

    /** Whether the car's Home last showed the update notice. */
    private var noticeShown = false
    private val presenceWatch = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) = publishPresence()
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) = publishPresence()
        override fun onPlaybackStateChanged(playbackState: Int) = publishPresence()
    }
    private val updateListener: (org.json.JSONObject) -> Unit = { handler.post { refreshUpdateNotice() } }

    /** The updater waits for the music and the car: it hears from here when
     *  either changes, and the car's Home gets its "update ready" line. */
    private fun watchForUpdates() {
        runCatching {
            AppUpdater.init(this)
            AppUpdater.addListener(updateListener)
        }.onFailure { playbackLog.warn("update.watch", "updater unavailable: ${it.message}") }
        player.addListener(presenceWatch)
        publishPresence()
        refreshUpdateNotice()
    }

    private fun publishPresence() {
        // Meant to play, not "sound coming out right now": a call or a
        // navigation prompt pauses isPlaying for a while, and buffering
        // does too, but the music is still on and must not be cut by an
        // update.
        UpdatePresence.setPlaying(runCatching { UpdateRules.meansPlaying(active.playWhenReady, active.playbackState) }.getOrDefault(false))
        UpdatePresence.setCar(carControllers.isNotEmpty())
    }

    private fun refreshUpdateNotice() {
        val show = AppUpdater.isReady()
        if (show == noticeShown || !::session.isInitialized) return
        noticeShown = show
        if (show && carControllers.isNotEmpty()) playbackLog.info("update.car", "car shows: update ready, installs once parked")
        runCatching { session.notifyChildrenChanged(BrowseTree.LIBRARY, Int.MAX_VALUE, null) }
    }

    private fun startLog(baseUrl: String) {
        val delay: Delay = logTimers
        val automotive = Surfaces.isAutomotive(this)
        playbackLog = PlaybackLog(
            send = { body ->
                // Signed out: nobody to file it under, and the server would
                // only answer 401.
                if (CookieManager.getInstance().getCookie(baseUrl).isNullOrBlank()) throw java.io.IOException("signed out")
                api.postJson("/api/native-log", body)
            },
            online = ::online,
            io = logIo,
            delay = delay,
            surface = { Surfaces.of(automotive, Surfaces.isCarMode(this), carControllers.isNotEmpty()) },
            device = org.json.JSONObject()
                .put("model", "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}".take(80))
                .put("sdk", android.os.Build.VERSION.SDK_INT)
                .put("app", AppVersion.name(this).orEmpty()),
            session = NativeLogThreads.session,
        )
        DiscordDiagnostics.attachLog(playbackLog) { !CookieManager.getInstance().getCookie(baseUrl).isNullOrBlank() }
        playWatch = PlayWatch(playbackLog, delay, caller = {
            if (::session.isInitialized) session.controllerForCurrentRequest?.packageName else null
        }, online = ::online, local = { id -> offline.audioFileFor(id).exists() || MediaCache.isFullyCached(cache, id) })
        player.addListener(playWatch)
        levelPlayer.watch = playWatch
        playbackLog.info("service.start", "player service started", org.json.JSONObject().put("automotive", automotive))
        logIo.execute { runCatching { ExitReasons.report(this, playbackLog, getSharedPreferences(ExitReasons.PREFS, MODE_PRIVATE)) } }
    }

    /** Keeps the buttons' state with the player's (the phone's or the TV's). */
    private val buttonWatch = object : Player.Listener {
        override fun onRepeatModeChanged(repeatMode: Int) = refreshButtons()
        override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) = refreshButtons()
        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) = refreshButtons()
    }

    private fun refreshButtons() {
        if (!::session.isInitialized) return
        val p = active
        // A live station is not a song: no heart for it.
        val heart = p.currentMediaItem?.takeIf { !TrackItems.isLive(it) }?.let { liked.isLiked(it.mediaId) }
        val state = Triple(heart, shuffle.on, p.repeatMode)
        if (state == lastButtons) return
        lastButtons = state
        session.setCustomLayout(ImmutableList.copyOf(CarButtons.layout(state.first, state.second, state.third)))
    }

    /** The songs downloaded to the phone, by title, for the car's lists. */
    private fun downloadedTracks(): List<org.json.JSONObject> =
        offline.trackFiles().keys.mapNotNull { offline.track(it) }.sortedBy { it.optString("title").lowercase() }

    // ── Shuffle ─────────────────────────────────────────────────────────

    /** Shuffle from the car, the notification or a head unit (and off from
     *  the app): the songs still to come are reordered (QueueShuffle), and
     *  off puts the order back. The flag goes out first, so the app hears "shuffle on" before
     *  the reordered queue arrives (its way back is the queue it has then). */
    private fun setShuffle(on: Boolean) {
        val p = active
        val items = (0 until p.mediaItemCount).map { p.getMediaItemAt(it) }
        val ids = items.map { it.mediaId }
        val index = p.currentMediaItemIndex
        val original = shuffle.original
        if (on) shuffle.shuffled(ids) else shuffle.clear()
        shuffleFlag(on)
        if (items.isEmpty() || index == C.INDEX_UNSET) return
        if (on && items.size > 1) {
            QueueSync.apply(p, QueueShuffle.shuffledOrder(items.size, index).map { items[it] }, 0)
        } else if (!on && original != null) {
            val (order, at) = QueueShuffle.restoredOrder(original, ids, index)
            QueueSync.apply(p, order.map { items[it] }, at)
        }
        Log.i(TAG, "shuffle ${if (on) "on" else "off"} (${items.size} songs)")
    }

    private fun shuffleFlag(on: Boolean) {
        if (player.shuffleModeEnabled != on) player.shuffleModeEnabled = on
        publishExtras()
        refreshButtons()
    }

    // ── Liked songs (the car's heart button) ────────────────────────────

    /** The liked songs for the heart button: when the car connects, again
     *  if the last look is older than [LIKES_MAX_AGE_MS] (the phone app may
     *  have liked songs since). */
    private fun loadLikes() {
        if (likesLoading) return
        if (liked.known() && System.currentTimeMillis() - likesLoadedAt < LIKES_MAX_AGE_MS) return
        likesLoading = true
        io.execute {
            runCatching { api.likes().map { it.optString("id") } }
                .onSuccess { ids -> likesLoadedAt = System.currentTimeMillis(); handler.post { liked.replace(ids); refreshButtons() } }
                .onFailure { Log.w(TAG, "likes: ${it.message}") }
            likesLoading = false
        }
    }

    private fun toggleLike(): SessionResult {
        val item = active.currentMediaItem ?: return SessionResult(SessionResult.RESULT_ERROR_BAD_VALUE)
        val track = TrackItems.trackOf(item) ?: return SessionResult(SessionResult.RESULT_ERROR_BAD_VALUE)
        if (TrackItems.isLive(track)) return SessionResult(SessionResult.RESULT_ERROR_NOT_SUPPORTED)
        val id = item.mediaId
        val was = liked.isLiked(id) ?: return SessionResult(SessionResult.RESULT_ERROR_INVALID_STATE)
        liked.set(id, !was)
        refreshButtons()
        io.execute {
            runCatching { if (was) api.unlike(id) else api.like(track) }
                .onSuccess { Log.i(TAG, "${if (was) "unliked" else "liked"} ${track.optString("title")} from the car") }
                .onFailure {
                    Log.w(TAG, "like: ${it.message}")
                    handler.post { liked.set(id, was); refreshButtons() }
                }
        }
        return SessionResult(SessionResult.RESULT_SUCCESS)
    }

    // ── Media buttons (MediaKeys) ───────────────────────────────────────

    /** One media key's action on the session's player (the phone's or the
     *  TV's). Play with nothing loaded resumes the saved queue. */
    private fun runKey(action: MediaKeys.Action) {
        val p = session.player
        Log.i(TAG, "media key: $action")
        when (action) {
            MediaKeys.Action.TOGGLE ->
                if (p.mediaItemCount == 0) resumeAndPlay() else androidx.media3.common.util.Util.handlePlayPauseButtonAction(p)
            MediaKeys.Action.PLAY ->
                if (p.mediaItemCount == 0) resumeAndPlay() else androidx.media3.common.util.Util.handlePlayButtonAction(p)
            MediaKeys.Action.PAUSE -> p.pause()
            MediaKeys.Action.NEXT -> if (p.mediaItemCount > 0) p.seekToNext()
            MediaKeys.Action.PREVIOUS -> if (p.mediaItemCount > 0) p.seekToPrevious()
            MediaKeys.Action.FORWARD -> if (p.mediaItemCount > 0) p.seekForward()
            MediaKeys.Action.BACK -> if (p.mediaItemCount > 0) p.seekBack()
        }
    }

    /** The saved queue (SavedQueue), where it was, playing. Nothing saved:
     *  nothing to play (the foreground guard then lets the service go). */
    private fun resumeAndPlay() = resumeSaved(play = true, why = "a media button")

    /** The saved queue, where it was, playing or paused ([play]). Something
     *  already loaded is kept (and played when [play]). */
    private fun resumeSaved(play: Boolean, why: String) {
        // The service is going away: nothing to load into.
        if (resumeIo.isShutdown) return
        resumeIo.execute {
            val saved = runCatching { savedQueue.resume(api.baseUrl, artAuthority) }.getOrNull()
            handler.post {
                val p = session.player
                if (p.mediaItemCount > 0) { if (play) androidx.media3.common.util.Util.handlePlayButtonAction(p); return@post }
                if (saved == null) { Log.i(TAG, "resume for $why with nothing saved: nothing to resume"); return@post }
                Log.i(TAG, "resume ${saved.mediaItems.size} song(s) at ${saved.startIndex} for $why, ${if (play) "playing" else "paused"}")
                shuffle.clear()
                shuffleFlag(false)
                p.setMediaItems(saved.mediaItems, saved.startIndex, saved.startPositionMs)
                p.prepare()
                if (play) p.play()
            }
        }
    }

    /** Started for a media button with the app closed (EmberMediaButtonReceiver),
     *  or at the device's start (BootReceiver): Android requires the
     *  notification within seconds. Media3 shows it as soon as the resumed
     *  queue plays; if nothing does (the saved queue would not load, or it
     *  was resumed paused), the service shows a quiet one of its own for a
     *  moment, instead of being killed for it, and lets go when there is
     *  nothing loaded. */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val result = super.onStartCommand(intent, flags, startId)
        // Only the start the service was created for: the notification's
        // own buttons are media button starts too, of a running service.
        val first = firstStart
        firstStart = false
        if (intent?.action == ACTION_BOOT_RESUME) resumeSaved(play = intent.getBooleanExtra(EXTRA_PLAY, false), why = "the device start")
        if (first && (intent?.action == Intent.ACTION_MEDIA_BUTTON || intent?.action == ACTION_BOOT_RESUME)) {
            handler.removeCallbacks(foregroundGuard)
            handler.postDelayed(foregroundGuard, MEDIA_BUTTON_GUARD_MS)
        }
        return result
    }

    private val foregroundGuard = Runnable { guardForeground() }

    private fun guardForeground() {
        val p = session.player
        val inForeground = android.os.Build.VERSION.SDK_INT >= 29 && foregroundServiceType != 0
        val playing = p.mediaItemCount > 0 && p.playWhenReady &&
            (p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING)
        if (inForeground || (playing && android.os.Build.VERSION.SDK_INT < 29)) return
        Log.w(TAG, "media button start: nothing in the foreground yet (items=${p.mediaItemCount}, playing=$playing); settling it")
        runCatching {
            val nm = getSystemService(NOTIFICATION_SERVICE) as android.app.NotificationManager
            if (android.os.Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(GUARD_CHANNEL) == null) {
                nm.createNotificationChannel(android.app.NotificationChannel(GUARD_CHANNEL, "Resuming music", android.app.NotificationManager.IMPORTANCE_LOW))
            }
            val n = androidx.core.app.NotificationCompat.Builder(this, GUARD_CHANNEL)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("Ember")
                .setSilent(true)
                .build()
            if (android.os.Build.VERSION.SDK_INT >= 29) {
                startForeground(GUARD_NOTIFICATION_ID, n, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            } else {
                startForeground(GUARD_NOTIFICATION_ID, n)
            }
            if (android.os.Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
        }.onFailure { Log.w(TAG, "foreground guard: ${it.message}") }
        if (p.mediaItemCount == 0) stopSelf()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession = session

    private fun recordPlay(track: org.json.JSONObject) {
        val prefs = getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE)
        val old = org.json.JSONArray(prefs.getString("recent", "[]") ?: "[]")
        val recent = org.json.JSONArray().put(track)
        for (i in 0 until old.length()) {
            val song = old.getJSONObject(i)
            if (song.optString("id") != track.optString("id") && recent.length() < 500) recent.put(song)
        }
        prefs.edit().putString("recent", recent.toString()).apply()
        io.execute { runCatching { api.recordPlay(track) }.onFailure { Log.w(TAG, "history: ${it.message}") } }
    }

    // ── Casting ─────────────────────────────────────────────────────────

    /** Chromecast, Google speakers, Android TV. When a Cast session starts
     *  (the app's Cast button, or the system's output switcher), the queue
     *  moves to a CastPlayer and the session follows it, so the app, the
     *  notification and the lock screen control the TV. The equalizer and
     *  volume normalization live in the ExoPlayer and do not apply there. */
    private fun startCasting(baseUrl: String) {
        // The Task-based getSharedInstance needs an executor and a callback for
        // what is, on the main thread, an immediate answer.
        @Suppress("DEPRECATION")
        val ctx = runCatching { CastContext.getSharedInstance(this) }
            .onFailure { Log.i(TAG, "no Cast on this phone: ${it.message}") }
            .getOrNull() ?: return
        val cast = runCatching { CastPlayer(ctx, CastConverter()) }
            .onFailure { Log.w(TAG, "cast player: ${it.message}") }
            .getOrNull() ?: return
        val signer = CastSigner({ ids -> api.castLinks(ids) })
        val castHistory = PlayHistory()
        castHistory.onChange = { if (activeHistory === castHistory) publishExtras() }
        val queue = CastQueuePlayer(cast, signer, baseUrl, castIo, { handler.post(it) }, castHistory)
        queue.addListener(castHistory.Tracker(queue))
        // History and radio go on while the TV plays; a song the TV cannot
        // play is skipped, as on the phone.
        queue.addListener(QueueListener(queue, recordPlay = ::recordPlay, extendQueue = ::maybeExtendQueue, onUnplayable = UnplayableNotices::record, lastHeard = lastHeard))
        queue.addListener(buttonWatch)
        // Music on the TV is music too: the updater waits for it as well.
        queue.addListener(presenceWatch)
        queue.addListener(discordWatch)
        val switch = CastSwitch(
            player, queue, baseUrl,
            whenApplied = queue::afterPending,
            later = { ms, fn -> handler.postDelayed(fn, ms) },
            // The TV plays the file as it is: no boost on the phone's stopped
            // player while it does, and the boost back on the phone's audio
            // session once the music is.
            onCasting = booster::setSuspended,
        ) { p ->
            session.player = if (p === queue) queue else levelPlayer
            activeHistory = if (p === queue) castHistory else history
            publishExtras()
            refreshButtons()
            discordRefresh()
        }
        cast.setSessionAvailabilityListener(object : SessionAvailabilityListener {
            override fun onCastSessionAvailable() {
                Log.i(TAG, "cast session started: the queue moves to the TV")
                switch.toRemote()
            }
            override fun onCastSessionUnavailable() {
                Log.i(TAG, "cast session ended: the queue comes back to the phone")
                switch.toLocal()
                signer.clear()
            }
        })
        castPlayer = cast
        castSwitch = switch
        // A session already running (the service started again mid-cast).
        if (cast.isCastSessionAvailable) switch.adoptRemote()
    }

    // ── Audio output ────────────────────────────────────────────────────

    /** Points the phone's player at the output with [id] (the app's picker),
     *  or back at Android's own routing for null. Only the ExoPlayer: the
     *  cast device plays on its own, and the level and cast players wrap
     *  this one. The audio session id stays the same, so the equalizer, the
     *  loudness booster and normalization carry on. False when no output
     *  with that id is connected. */
    private fun routeTo(id: Int?): Boolean {
        val device = if (id == null) null else {
            val devices = runCatching { audioManager?.getDevices(AudioManager.GET_DEVICES_OUTPUTS) }.getOrNull()
            devices?.firstOrNull { it.id == id } ?: return false
        }
        return runCatching { player.setPreferredAudioDevice(device) }
            .onFailure { Log.w(TAG, "output: ${it.message}") }
            .isSuccess
    }

    /** A pinned output that is unplugged or disconnected lets go, so the
     *  music follows Android's routing again (and a device that comes back
     *  gets a new id, so it could not be pinned again anyway). */
    private val deviceWatch = object : AudioDeviceCallback() {
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
            output.onRemoved(removedDevices.orEmpty().map { it.id })
        }
    }

    private fun watchOutputs() {
        runCatching { audioManager?.registerAudioDeviceCallback(deviceWatch, handler) }
            .onFailure { Log.w(TAG, "output watch: ${it.message}") }
    }

    // ── Auto cache and offline playback ─────────────────────────────────

    private fun startAutoCache(streams: androidx.media3.datasource.cache.CacheDataSource.Factory) {
        val store = object : AutoCacher.Store {
            override val cap get() = MediaCache.cap
            override fun fullyCached() = MediaCache.fullyCached(cache)
            override fun sizes() = MediaCache.sizes(cache)
            override fun protect(ids: Set<String>) { MediaCache.keep = ids }
        }
        autoCacher = AutoCacher(
            store = store,
            downloads = AutoCacher.cacheWriterDownloads(streams),
            // Data saver: the small copy, and never two qualities in one entry.
            urlFor = { id, url ->
                val low = DataSaver.on
                DataSaver.prepare(cache, id, low)
                DataSaver.url(url, low)
            },
            executor = cacheIo,
            main = { handler.post(it) },
            snapshot = ::cacheSnapshot,
            onCached = { id ->
                val index = (0 until player.mediaItemCount).firstOrNull { player.getMediaItemAt(it).mediaId == id }
                describeSong(index?.let(player::getMediaItemAt))
                publishCacheState()
            },
            // A prefetch the host answered 410: the song is gone before the
            // player gets to it. The app greys it in its queue (no message:
            // nothing has been skipped yet).
            onGone = { id, error -> UnplayableNotices.record(Unplayable.notice(id, titleInQueue(id), error, Unplayable.FLAGGED)) },
        )
        // On by default, mobile data included (AutoCachePrefs).
        describeSong(player.currentMediaItem)
        dropDownloadedCopies()
        autoCacher.setEnabled(AutoCachePrefs.load(getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE)))
        net = NetworkWatch(this) {
            health.onNetworkChanged()
            networkChanged()
        }
        offlinePlayback = OfflinePlayback(
            player, ::playableOffline, ::online,
            // Offline, Previous passes over a song the offline rules skipped.
            onPassedOver = { id ->
                history.passedOver(id)
                playbackLog.info("offline.skip", "not on the phone, offline: moved past it", org.json.JSONObject().put("trackId", id))
            },
            later = { ms, task ->
                handler.postDelayed(task, ms)
                ({ handler.removeCallbacks(task) })
            },
            onStuck = { health.suspect() },
            onStalledChanged = { stalled ->
                if (stalled) playbackLog.warn("offline.stall", "offline with nothing on the phone ahead: waiting for the connection, play left on")
                else playbackLog.info("offline.resume", "the music can go on again")
                publishCacheState()
            },
        )
        player.addListener(offlinePlayback)
        player.addListener(object : Player.Listener {
            override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
                describeSong(item)
                countPlay(item)
                dropDownloadedCopies()
                cacheTick()
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) = cacheTick()
            override fun onTimelineChanged(timeline: Timeline, reason: Int) = cacheTick()
            override fun onRepeatModeChanged(repeatMode: Int) = cacheTick()
            override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) = cacheTick()
        })
        net.start()
    }

    /** Online for the music: a validated network that also gets something
     *  through (ConnectionHealth). */
    private fun online(): Boolean =
        (!::net.isInitialized || net.current().online) && !(::health.isInitialized && health.down)

    /** The network, or what it carries, changed. */
    private fun networkChanged() {
        if (!::offlinePlayback.isInitialized) return
        val now = online()
        if (now) history.backOnline()
        offlinePlayback.onNetwork(now)
        cacheTick()
    }

    internal fun connectionChanged(down: Boolean) {
        if (::playbackLog.isInitialized) {
            if (down) playbackLog.warn("net.down", "the network is up but nothing gets through: playing what is on the phone")
            else playbackLog.info("net.up", "the connection gets through again")
        }
        networkChanged()
    }

    /** A song that can play without the network: pinned, or whole in the cache. */
    private fun playableOffline(item: MediaItem): Boolean {
        val id = item.mediaId
        if (item.localConfiguration?.uri?.scheme == "file") return true
        return offline.audioFileFor(id).exists() || MediaCache.isFullyCached(cache, id)
    }

    private fun cacheSnapshot(): AutoCacher.Snapshot? {
        val timeline = player.currentTimeline
        val current = player.currentMediaItemIndex
        if (timeline.isEmpty || current == C.INDEX_UNSET) return null
        val order = playOrder(timeline, player.shuffleModeEnabled)
        val index = order.indexOf(current)
        if (index < 0) return null
        val currentId = player.getMediaItemAt(current).mediaId
        return AutoCacher.Snapshot(
            queue = order.map { policyTrack(player.getMediaItemAt(it)) },
            index = index,
            loopMode = LoopModes.forCache(player.repeatMode),
            contextType = queueContextType,
            baseCount = queueBaseCount,
            playedSec = player.currentPosition / 1000.0,
            bufferedToEnd = settled(player.duration, player.bufferedPosition, player.totalBufferedDuration,
                offline.audioFileFor(currentId).exists() || MediaCache.isFullyCached(cache, currentId)),
            playing = player.isPlaying,
            // A network that carries nothing counts as none: no prefetch
            // into a dead connection.
            net = net.current().let { if (health.down) it.copy(online = false) else it },
            batterySaver = (getSystemService(POWER_SERVICE) as PowerManager?)?.isPowerSaveMode == true,
            isLocal = { offline.audioFileFor(it).exists() },
        )
    }

    /** A downloaded song keeps no copy in the auto cache (MediaCache.dropDownloaded):
     *  one cached before it was downloaded, or streamed while its download
     *  finished. The song playing keeps its entry until the next one starts. */
    private fun dropDownloadedCopies() {
        val keep = player.currentMediaItem?.mediaId
        MediaCache.playing = keep
        runCatching {
            cacheIo.execute {
                val dropped = runCatching { MediaCache.dropDownloaded(cache, { offline.audioFileFor(it).exists() }, keep) }.getOrDefault(emptyList())
                if (dropped.isNotEmpty()) Log.i(AutoCacher.TAG, "dropped ${dropped.size} cached copies of downloaded songs")
            }
        }
    }

    /** One more play for the song's eviction score (MediaCache). A downloaded
     *  or live song has no cache entry to keep. */
    private fun countPlay(item: MediaItem?) {
        val id = item?.mediaId?.takeIf { it.isNotEmpty() } ?: return
        if (TrackItems.isLive(TrackItems.trackOf(item)) || offline.audioFileFor(id).exists()) return
        runCatching { cacheIo.execute { MediaCache.countPlay(cache, id) } }
    }

    private fun describeSong(item: MediaItem?) {
        val track = item?.let(TrackItems::trackOf) ?: return
        if (!TrackItems.isLive(track) && !offline.audioFileFor(item.mediaId).exists()) {
            runCatching { MediaCache.describe(cache, track) }
        }
    }

    /** Check every 5 s while playing or downloading, or when a backoff ends. */
    private fun cacheTick() {
        handler.removeCallbacks(tickLoop)
        val action = runCatching { autoCacher.tick() }
            .onFailure { Log.w(AutoCacher.TAG, "tick: ${it.message}") }
            .getOrNull()
        tickCacheState()
        val wake = (action as? AutoCachePolicy.Action.Idle)?.wakeAtMs
        val delay = when {
            player.isPlaying || autoCacher.inFlight != null -> TICK_MS
            wake != null -> (wake - System.currentTimeMillis()).coerceIn(1_000, 5 * 60_000)
            else -> return
        }
        handler.postDelayed(tickLoop, delay)
    }

    /** Which queued songs survive a drop, and whether playback is stuck
     *  offline, for the web UI (the plugin mirrors session extras into its
     *  state). Only sent when something changed. */
    private fun publishCacheState() {
        val ids = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }.distinct()
        // Anything the tick is still looking up is older than this.
        cacheLookSeq++
        lookedQueue = ids
        applyCacheState(onPhone(ids), offlinePlayback.stalled, !online())
    }

    private fun applyCacheState(ids: List<String>, stalled: Boolean, isOffline: Boolean) {
        val next = Triple(ids, stalled, isOffline)
        if (next == publishedExtras) return
        publishedExtras = next
        publishExtras()
    }

    /** The queued songs (of [ids]) that can play without the network: a
     *  disk look per song and one over the cache's keys. */
    private fun onPhone(ids: List<String>): List<String> {
        val full = MediaCache.fullyCached(cache)
        return ids.filter { it in full || offline.audioFileFor(it).exists() }
    }

    /** Counts the cache looks; a look that finishes after a newer one
     *  started (or after a publish) is dropped. Main thread only. */
    private var cacheLookSeq = 0
    /** The queue the cached ids were last looked up for. */
    private var lookedQueue: List<String>? = null

    /** The 5 s tick's share of [publishCacheState], off the main thread (a
     *  disk look per queued song). The cached ids are for the page, so the
     *  tick looks them up again only while the app is on screen, or when
     *  the queue changed; a song finishing caching publishes by itself
     *  (onCached). The offline flags are cheap and kept current always. */
    private fun tickCacheState() {
        val stalled = offlinePlayback.stalled
        val isOffline = !online()
        val ids = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }.distinct()
        val before = publishedExtras
        if (before == null || !CacheStatePolicy.lookUp(UpdatePresence.foreground, queueChanged = ids != lookedQueue)) {
            if (before == null) publishCacheState()
            else applyCacheState(before.first, stalled, isOffline)
            return
        }
        val seq = ++cacheLookSeq
        lookedQueue = ids
        val looked = runCatching {
            cacheIo.execute {
                val cached = runCatching { onPhone(ids) }.getOrNull() ?: return@execute
                handler.post { if (seq == cacheLookSeq) applyCacheState(cached, stalled, isOffline) }
            }
        }.isSuccess
        if (!looked) publishCacheState()
    }

    /** All the session extras at once: setSessionExtras replaces the lot, so
     *  the cache state and the pinned output always go together. */
    private fun publishExtras() {
        if (!::session.isInitialized) return
        val cacheState = publishedExtras
        session.setSessionExtras(Bundle().apply {
            if (cacheState != null) {
                putStringArrayList(EXTRA_CACHED_IDS, ArrayList(cacheState.first))
                putBoolean(EXTRA_OFFLINE_STALLED, cacheState.second)
                putBoolean(EXTRA_OFFLINE, cacheState.third)
            }
            putInt(EXTRA_OUTPUT_PREFERRED, output.extra)
            putBoolean(EXTRA_SHUFFLE, shuffle.on)
            putStringArrayList(EXTRA_PLAYED, ArrayList(activeHistory.visible))
        })
    }

    private fun setAutoCache(enabled: Boolean, gb: Int) {
        autoCacher.setEnabled(enabled)
        val prefs = getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE)
        AutoCachePrefs.save(prefs, enabled, gb)
        MediaCache.resize(cache, AutoCachePrefs.capGb(prefs))
        cacheTick()
    }

    private fun setDataSaver(on: Boolean) {
        DataSaver.on = on
        AutoCachePrefs.saveDataSaver(getSharedPreferences(AutoCachePrefs.NAME, MODE_PRIVATE), on)
    }

    private fun cacheStatsAsync(): ListenableFuture<SessionResult> {
        val future = com.google.common.util.concurrent.SettableFuture.create<SessionResult>()
        cacheIo.execute {
            future.set(SessionResult(SessionResult.RESULT_SUCCESS, cacheStats()))
        }
        return future
    }

    private fun cacheStats(): Bundle {
        val sizes = MediaCache.sizes(cache)
        return Bundle().apply {
            putLong("bytes", sizes.values.sum())
            putInt("count", MediaCache.fullyCached(cache).size)
            putLong("cap", MediaCache.cap)
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                runCatching {
                    val manager = getSystemService(android.app.usage.StorageStatsManager::class.java) ?: return@runCatching
                    val stats = manager.queryStatsForUid(android.os.storage.StorageManager.UUID_DEFAULT, android.os.Process.myUid())
                    putLong("appBytes", stats.appBytes + stats.dataBytes + stats.cacheBytes)
                }
            }
            val disk = runCatching { android.os.StatFs(filesDir.absolutePath) }.getOrNull()
            if (disk != null) {
                putLong("diskTotal", disk.totalBytes)
                putLong("diskFree", disk.availableBytes)
            }
        }
    }

    /** Empties the auto cache (never pinned downloads). The playing song's
     *  entry stays: the player may be reading it. */
    private fun clearCache(): ListenableFuture<SessionResult> {
        autoCacher.cancel()
        val keep = player.currentMediaItem?.mediaId
        val future = com.google.common.util.concurrent.SettableFuture.create<SessionResult>()
        cacheIo.execute {
            MediaCache.clear(cache, keep)
            val stats = cacheStats()
            handler.post {
                cacheTick()
                future.set(SessionResult(SessionResult.RESULT_SUCCESS, stats))
            }
        }
        return future
    }

    /** Never fall silent in the car: when the last item starts playing, pull
     *  recommendations seeded by it and append them, minus anything already
     *  queued. Mirrors the web app's radio in the simplest form; the web app's
     *  own extension (when its UI is alive) reaches here through setQueue and
     *  wins by arriving first, in which case this sees a non-last item and
     *  does nothing. */
    private fun maybeExtendQueue() {
        // The phone's player, or the TV's while casting.
        val player = active
        if (player.repeatMode != Player.REPEAT_MODE_OFF) return
        if (player.currentMediaItemIndex != player.mediaItemCount - 1) return
        val current = player.currentMediaItem?.let { TrackItems.trackOf(it) } ?: return
        if (current.optString("source") != "youtube") return
        fetchRadio(player, current) {}
    }

    /** The last song would not play (YouTube no longer has it): radio looks
     *  for what comes next, seeded by the song before it (a dead video makes
     *  a poor seed), and the listener moves on to what it finds. */
    internal fun extendAfterFailure(done: (Boolean) -> Unit): Boolean {
        val player = active
        if (player.repeatMode != Player.REPEAT_MODE_OFF) return false
        if (player.currentMediaItemIndex != player.mediaItemCount - 1) return false
        val tracks = (0 until player.mediaItemCount).mapNotNull { TrackItems.trackOf(player.getMediaItemAt(it)) }
        val seed = tracks.dropLast(1).lastOrNull { it.optString("source") == "youtube" }
            ?: tracks.lastOrNull()?.takeIf { it.optString("source") == "youtube" }
            ?: return false
        fetchRadio(player, seed, done)
        return true
    }

    /** Who waits on the radio fetch in flight; null when none is. Main
     *  thread only. */
    private var radioWaiters: MutableList<(Boolean) -> Unit>? = null

    /** Recommendations seeded by [seed], minus anything already queued,
     *  appended; [done] hears on the main thread whether any were. The host
     *  leaves out songs it knows will not play.
     *
     *  One fetch at a time: a dead last song that fails again while radio is
     *  still looking (play pressed again) used to start a second fetch, which
     *  appended the same songs twice and told the listener the music had
     *  stopped. A caller that arrives while a fetch is out waits on it. */
    private fun fetchRadio(player: Player, seed: org.json.JSONObject, done: (Boolean) -> Unit) {
        radioWaiters?.let { it.add(done); return }
        val waiters = mutableListOf(done)
        radioWaiters = waiters
        // The song radio is fetched to follow: the queue's last one now.
        val tail = player.mediaItemCount.takeIf { it > 0 }?.let { player.getMediaItemAt(it - 1).mediaId }
        fun finish(more: List<MediaItem>) {
            radioWaiters = null
            val now = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }
            val at = now.lastIndexOf(tail)
            val added = when {
                // Another queue (a playlist picked in the car or the app)
                // came in while radio looked: these songs follow nothing in
                // it. They used to go on its end, and its own radio never ran.
                tail == null || at < 0 -> false
                // The web app's own radio got there first: it wins, and there
                // is something after the song now.
                at < now.size - 1 -> true
                else -> {
                    // Anything queued meanwhile is left out.
                    val queued = now.toSet()
                    val fresh = more.filter { it.mediaId !in queued }
                    runCatching { if (fresh.isNotEmpty()) player.addMediaItems(fresh) }
                        .onFailure { Log.w(TAG, "radio: ${it.message}") }
                        .isSuccess && fresh.isNotEmpty()
                }
            }
            waiters.forEach { it(added) }
        }
        val queued = (0 until player.mediaItemCount).map { player.getMediaItemAt(it).mediaId }.toSet()
        try {
            io.execute {
                val more = try {
                    api.recommended(seed.optString("sourceId"))
                        .filter { it.optString("id") !in queued && it.optString("unavailableAt").isEmpty() }
                        .take(20)
                        .map { TrackItems.toMediaItem(it, api.baseUrl, artAuthority) }
                } catch (e: Throwable) {
                    Log.w(TAG, "radio: ${e.message}")
                    emptyList()
                }
                Log.i(TAG, "radio after ${seed.optString("title")}: +${more.size}")
                handler.post { finish(more) }
            }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            // The service is going away.
            finish(emptyList())
        }
    }

    /** A queued song's title, for a message about it. */
    private fun titleInQueue(id: String): String {
        val player = active
        for (i in 0 until player.mediaItemCount) {
            val item = player.getMediaItemAt(i)
            if (item.mediaId == id) return item.mediaMetadata.title?.toString().orEmpty()
        }
        return ""
    }

    /** Run a browse fetch off the main thread and turn it into a LibraryResult.
     *  The car shows whatever list comes back, so failures become one-line
     *  items rather than an empty screen with no explanation. */
    private fun onIo(page: Int = 0, pageSize: Int = Int.MAX_VALUE, fn: () -> List<MediaItem>): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
        val future = com.google.common.util.concurrent.SettableFuture.create<LibraryResult<ImmutableList<MediaItem>>>()
        io.execute {
            val items: List<MediaItem> = try {
                // Offline, the lists are the downloads, which need no sign-in.
                val reachable = online()
                if (reachable && CookieManager.getInstance().getCookie(api.baseUrl).isNullOrBlank()) listOf(tree.placeholder("Sign in to Ember on your phone"))
                else fn()
            } catch (e: Exception) {
                Log.w(TAG, "browse: ${e.message}")
                listOf(tree.placeholder(BrowseTree.failureText(e)))
            }
            future.set(LibraryResult.ofItemList(ImmutableList.copyOf(BrowseTree.page(items, page, pageSize)), null))
        }
        return future
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiped away from recents while paused: nothing to keep alive.
        val p = active
        if (!p.playWhenReady || p.mediaItemCount == 0) stopSelf()
    }

    override fun onDestroy() {
        AppUpdater.removeListener(updateListener)
        UpdatePresence.setPlaying(false)
        UpdatePresence.setCar(false)
        DiscordSharing.removeListener(discordChange)
        if (::discord.isInitialized) discord.release()
        DiscordDiagnostics.detachLog(playbackLog)
        playbackLog.info("service.stop", "player service stopped")
        // The last batch still goes out on the shared thread; this service's
        // timers (the log's, the play watchdog's) end here.
        playbackLog.flush()
        logTimers.cancelAll()
        handler.removeCallbacks(tickLoop)
        handler.removeCallbacks(foregroundGuard)
        // Anything else still waiting on the main thread, above all a media
        // key press still being counted (presses): settling it after this
        // point asked the shut-down resumeIo for the saved queue and crashed
        // the app with a RejectedExecutionException.
        handler.removeCallbacksAndMessages(null)
        runCatching { audioManager?.unregisterAudioDeviceCallback(deviceWatch) }
        autoCacher.cancel()
        net.stop()
        health.stop()
        probeIo.shutdownNow()
        cacheIo.shutdown()
        // The SimpleCache stays open: it is one per process (MediaCache), and
        // a service started again in this process reuses it.
        overlay.release()
        normalizer.release()
        booster.release()
        session.release()
        castPlayer?.setSessionAvailabilityListener(null)
        castPlayer?.release()
        castIo.shutdown()
        player.release()
        io.shutdown()
        resumeIo.shutdown()
        gainIo.shutdown()
        super.onDestroy()
    }

    /** Who may connect: see ControllerPolicy (security audit 2026-09-25, M4). */
    private val gate by lazy { ControllerGate(this) }
    private fun allowed(controller: MediaSession.ControllerInfo): ControllerPolicy.Verdict =
        gate.verdict(controller.packageName, controller.uid, controller.isTrusted)

    inner class Callback : MediaLibrarySession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val verdict = allowed(controller)
            Log.i(TAG, "connect from ${controller.packageName} uid=${controller.uid} (legacy=${controller.controllerVersion == MediaSession.ControllerInfo.LEGACY_CONTROLLER_VERSION}) -> $verdict")
            // Any app on the phone can bind to an exported service; only the
            // system, the car, the Assistant and Ember itself get the whole
            // player. Everyone else (a mirroring app such as JLink or SPlay,
            // a head unit's own launcher, a widget) gets the now-playing
            // buttons only: refusing them dropped every tap from the car
            // screen while the song still showed there (2026-12-04).
            if (controller.packageName != packageName) {
                playbackLog.info("controller.connect", "${controller.packageName} connected: $verdict",
                    org.json.JSONObject().put("caller", controller.packageName).put("verdict", verdict.name)
                        .put("access", if (verdict.allowed) "full" else "controls"))
            }
            if (!verdict.allowed) return controlsOnly(session)
            if (controller.packageName in CAR_PACKAGES) {
                carControllers.add(controller.packageName)
                handler.post { publishPresence() }
            }
            val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
                .add(SessionCommand(COMMAND_SHUFFLE, Bundle.EMPTY))
                .add(SessionCommand(COMMAND_REPEAT, Bundle.EMPTY))
                .add(SessionCommand(CarButtons.COMMAND_LIKE, Bundle.EMPTY))
                .apply {
                    // Prank sounds and the cache controls: our own app only,
                    // never the car or another controller.
                    if (controller.packageName == packageName) {
                        add(SessionCommand(OverlayEvents.COMMAND_PLAY, Bundle.EMPTY))
                        add(SessionCommand(OverlayEvents.COMMAND_STOP, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_AUTO_CACHE, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_CACHE_STATS, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_CACHE_CLEAR, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_QUEUE_CONTEXT, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_NORMALIZE, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_EQUALIZER, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_OUTPUT, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_SHUFFLE_STATE, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_RETRY, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_PREVIOUS, Bundle.EMPTY))
                        add(SessionCommand(COMMAND_BACK, Bundle.EMPTY))
                    }
                }
                .build()
            // The car: its heart button needs the liked songs.
            if (controller.packageName in CAR_PACKAGES) loadLikes()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session).setAvailableSessionCommands(commands).build()
        }

        /** A controller [ControllerPolicy] did not let in: play, pause,
         *  next, previous, seek, shuffle and repeat on what is playing, and
         *  nothing that reads the library or sets a queue. */
        private fun controlsOnly(session: MediaSession): MediaSession.ConnectionResult =
            MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailablePlayerCommands(ControllerPolicy.CONTROLS_ONLY)
                .setAvailableSessionCommands(
                    androidx.media3.session.SessionCommands.Builder()
                        .add(SessionCommand(COMMAND_SHUFFLE, Bundle.EMPTY))
                        .add(SessionCommand(COMMAND_REPEAT, Bundle.EMPTY))
                        .build(),
                )
                .build()

        override fun onDisconnected(session: MediaSession, controller: MediaSession.ControllerInfo) {
            if (controller.packageName in CAR_PACKAGES) {
                carControllers.remove(controller.packageName)
                handler.post { publishPresence() }
                playbackLog.info("controller.disconnect", "${controller.packageName} disconnected", org.json.JSONObject().put("caller", controller.packageName))
            }
        }

        override fun onCustomCommand(session: MediaSession, controller: MediaSession.ControllerInfo, command: SessionCommand, args: Bundle): ListenableFuture<SessionResult> {
            val player = active
            when (command.customAction) {
                COMMAND_SHUFFLE -> setShuffle(!shuffle.on)
                COMMAND_REPEAT -> player.repeatMode = CarButtons.nextRepeat(player.repeatMode)
                COMMAND_RETRY -> listenerRetry.retry(player, mark = player === this@EmberPlaybackService.player)
                // The session's player (LevelPlayer, or the cast queue): its
                // seekToPrevious follows the play history, as every other
                // Previous does.
                COMMAND_PREVIOUS -> session.player.seekToPrevious()
                COMMAND_BACK -> (session.player as? HistoryBack)?.seekBackTo(args.getInt("index", -1))
                CarButtons.COMMAND_LIKE -> return Futures.immediateFuture(toggleLike())
                COMMAND_SHUFFLE_STATE -> {
                    when {
                        args.getBoolean("on", false) -> {
                            shuffle.setByApp(true, args.getStringArrayList("order"))
                            shuffleFlag(true)
                        }
                        // A page that never had the order (the car shuffled
                        // while it was closed) asks native to put it back.
                        args.getBoolean("restore", false) -> setShuffle(false)
                        // The app put its queue back itself, or moved on to
                        // another list: the old order must not touch it.
                        else -> { shuffle.clear(); shuffleFlag(false) }
                    }
                }
                OverlayEvents.COMMAND_PLAY -> return playOverlay(session, controller, args)
                OverlayEvents.COMMAND_STOP -> overlay.stop()
                COMMAND_AUTO_CACHE -> {
                    // An "onMetered" from an older page is ignored: mobile
                    // data is always allowed.
                    setAutoCache(args.getBoolean("enabled", autoCacher.enabled), args.getInt("capGb", (MediaCache.cap shr 30).toInt()))
                    // Absent from a page older than Data saver: left as it is.
                    if (args.containsKey("dataSaver")) setDataSaver(args.getBoolean("dataSaver"))
                    return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS, Bundle().apply {
                        putBoolean("enabled", autoCacher.enabled)
                    }))
                }
                COMMAND_CACHE_STATS -> return cacheStatsAsync()
                COMMAND_CACHE_CLEAR -> return clearCache()
                COMMAND_NORMALIZE -> {
                    val on = args.getBoolean("enabled", true)
                    getSharedPreferences(NORMALIZE_PREFS, MODE_PRIVATE).edit().putBoolean("enabled", on).apply()
                    normalizer.setEnabled(on)
                }
                COMMAND_EQUALIZER -> {
                    val eq = EqSettings.fromBundle(args)
                    EqSettings.save(EqSettings.prefs(this@EmberPlaybackService), eq)
                    equalizer.settings = eq
                }
                COMMAND_OUTPUT -> {
                    // Answers with the pin as it now stands, so the app's
                    // picker does not wait for the session extras.
                    val ok = output.set(args.getInt("deviceId", -1))
                    val extras = Bundle().apply { putInt(EXTRA_OUTPUT_PREFERRED, output.extra) }
                    return Futures.immediateFuture(
                        if (ok) SessionResult(SessionResult.RESULT_SUCCESS, extras) else SessionResult(SessionResult.RESULT_ERROR_BAD_VALUE, extras),
                    )
                }
                COMMAND_QUEUE_CONTEXT -> {
                    queueContextType = args.getString("contextType")
                    queueBaseCount = args.getInt("baseCount", 0).coerceAtLeast(0)
                    cacheTick()
                }
                else -> return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_NOT_SUPPORTED))
            }
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }

        /** Resolves when the sound is actually heard (or never will be); its
         *  end goes back to the same controller as COMMAND_ENDED. */
        private fun playOverlay(session: MediaSession, controller: MediaSession.ControllerInfo, args: Bundle): ListenableFuture<SessionResult> {
            val future = com.google.common.util.concurrent.SettableFuture.create<SessionResult>()
            overlay.play(
                id = args.getString("id").orEmpty(),
                url = args.getString("url").orEmpty(),
                share = args.getDouble("volume", 1.0),
                duckTo = args.getDouble("duckTo", 1.0),
                maxSec = if (args.containsKey("maxSec")) args.getDouble("maxSec") else null,
                onStarted = { future.set(SessionResult(SessionResult.RESULT_SUCCESS, it)) },
                onEnded = { session.sendCustomCommand(controller, SessionCommand(OverlayEvents.COMMAND_ENDED, Bundle.EMPTY), it) },
            )
            return future
        }

        /** Every media key (MediaKeys): a headset, the steering wheel, a car
         *  over Bluetooth, a mirroring app. The one play/pause button counts
         *  presses (1 play/pause, 2 next, 3 previous), except from Ember's own
         *  notification, whose buttons are one tap each. */
        override fun onMediaButtonEvent(session: MediaSession, controllerInfo: MediaSession.ControllerInfo, intent: Intent): Boolean {
            @Suppress("DEPRECATION")
            val raw = intent.getParcelableExtra<android.view.KeyEvent>(Intent.EXTRA_KEY_EVENT) ?: return false
            val action = MediaKeys.actionFor(raw.keyCode) ?: return false
            val key = MediaKeys.pressOf(intent)
            if (key == null) {
                // A held key repeats: seeking keeps going, anything else once.
                if (action == MediaKeys.Action.FORWARD || action == MediaKeys.Action.BACK) runKey(action)
                return true
            }
            val tv = packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_LEANBACK)
            if (MediaKeys.counts(key.keyCode) && !tv && !session.isMediaNotificationController(controllerInfo)) {
                presses.press()
                return true
            }
            presses.flush()
            runKey(action)
            return true
        }

        /** Play with nothing loaded: Android had closed the app, and the car,
         *  a headset or the steering wheel wants the music back. The last
         *  queue picks up where it was (SavedQueue); with none saved, play
         *  does nothing, as before. */
        override fun onPlaybackResumption(mediaSession: MediaSession, controller: MediaSession.ControllerInfo): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val future = com.google.common.util.concurrent.SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
            resumeIo.execute {
                val saved = runCatching { savedQueue.resume(api.baseUrl, artAuthority) }.getOrNull()
                Log.i(TAG, "resume for ${controller.packageName}: ${saved?.mediaItems?.size ?: 0} item(s)")
                if (saved != null) future.set(saved) else future.setException(UnsupportedOperationException("no saved queue"))
            }
            return future
        }

        /** A controller (the car, or a plugin call) may hand over items that
         *  carry only a mediaId. Rebuild the playable item from the JSON that
         *  rides in the extras, or drop what we cannot resolve. */
        override fun onAddMediaItems(session: MediaSession, controller: MediaSession.ControllerInfo, items: MutableList<MediaItem>): ListenableFuture<MutableList<MediaItem>> =
            Futures.immediateFuture(items.mapNotNull(::resolve).toMutableList())

        override fun onGetLibraryRoot(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, params: LibraryParams?): ListenableFuture<LibraryResult<MediaItem>> {
            Log.i(TAG, "root for ${browser.packageName} recent=${params?.isRecent} suggested=${params?.isSuggested}")
            // Strangers connect with the transport controls only (onConnect),
            // which leave out every library command; the library is the part
            // worth a second look, so check again before handing out the root.
            if (!allowed(browser).allowed) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
            // How many tabs the car shows (Android Auto: 4).
            rootLimit = params?.extras?.getInt(androidx.media3.session.MediaConstants.EXTRAS_KEY_ROOT_CHILDREN_LIMIT, 0) ?: 0
            // Lists by default, a grid for playlists (per folder), and the
            // car may search.
            val rootParams = LibraryParams.Builder()
                .setOffline(params?.isOffline ?: false)
                .setRecent(params?.isRecent ?: false)
                .setSuggested(params?.isSuggested ?: false)
                .setExtras(BrowseTree.rootExtras())
                .build()
            return Futures.immediateFuture(LibraryResult.ofItem(tree.root(), rootParams))
        }
        override fun onGetChildren(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            Log.i(TAG, "children of $parentId (page $page of $pageSize) for ${browser.packageName}")
            if (!allowed(browser).allowed) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
            return onIo(page, pageSize) { tree.children(parentId, rootLimit) }
        }
        /** A song or list the car has been shown, by id (a voice request or
         *  the car reopening where it was). */
        override fun onGetItem(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, mediaId: String): ListenableFuture<LibraryResult<MediaItem>> {
            if (!allowed(browser).allowed) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
            val track = tree.trackById(mediaId)
                ?: return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_BAD_VALUE))
            return Futures.immediateFuture(LibraryResult.ofItem(TrackItems.toMediaItem(track, api.baseUrl, artAuthority).buildUpon().setMediaId(mediaId).build(), null))
        }
        override fun onSearch(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, params: LibraryParams?): ListenableFuture<LibraryResult<Void>> {
            if (!allowed(browser).allowed) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
            io.execute {
                val n = runCatching { tree.search(query).size }.getOrElse { Log.w(TAG, "search: ${it.message}"); 0 }
                Log.i(TAG, "search \"$query\" for ${browser.packageName} -> $n")
                session.notifySearchResultChanged(browser, query, n, params)
            }
            return Futures.immediateFuture(LibraryResult.ofVoid())
        }
        override fun onGetSearchResult(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, query: String, page: Int, pageSize: Int, params: LibraryParams?): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
            Log.i(TAG, "search results \"$query\" for ${browser.packageName}")
            if (!allowed(browser).allowed) return Futures.immediateFuture(LibraryResult.ofError(LibraryResult.RESULT_ERROR_PERMISSION_DENIED))
            return onIo(page, pageSize) { tree.search(query) }
        }
        /** The car tapped a track inside a list. A legacy browser sends ONE item
         *  with only its id, so play the rest of the list it was shown in too;
         *  the web app sends the whole queue with the track JSON attached. */
        override fun onSetMediaItems(session: MediaSession, controller: MediaSession.ControllerInfo, items: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val mine = controller.packageName == packageName
            // Our own UI sends the queue's context just before; the car has
            // none. A list from the car is not shuffled either (the app's own
            // shuffle comes with its queue, COMMAND_SHUFFLE_STATE).
            if (!mine) {
                queueContextType = null; queueBaseCount = 0
                if (shuffle.on) { shuffle.clear(); shuffleFlag(false) }
            }
            val query = items.singleOrNull()?.requestMetadata?.searchQuery
            if (!mine && query != null) return voiceSearch(query, controller)
            var start = startIndex
            val resolved: List<MediaItem> =
                if (items.size == 1 && items[0].localConfiguration == null && TrackItems.trackOf(items[0]) == null) {
                    val (list, at) = tree.queueAt(items[0].mediaId)
                    start = at
                    list.map { TrackItems.toMediaItem(it, api.baseUrl, artAuthority) }
                } else items.mapNotNull(::resolve)
            Log.i(TAG, "set ${items.size} item(s) from ${controller.packageName} -> queue of ${resolved.size}")
            playbackLog.info("queue.set", "queue of ${resolved.size} from ${controller.packageName}",
                org.json.JSONObject().put("caller", controller.packageName).put("count", resolved.size))
            return Futures.immediateFuture(MediaSession.MediaItemsWithStartPosition(resolved, start.coerceIn(0, maxOf(0, resolved.size - 1)), startPositionMs))
        }

        /** "Play <song> on Ember" (the Assistant, the car's voice button):
         *  the search's songs, best match first. No words at all ("play
         *  music on Ember") resumes the saved queue. */
        private fun voiceSearch(query: String, controller: MediaSession.ControllerInfo): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val future = com.google.common.util.concurrent.SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
            io.execute {
                val result = runCatching {
                    if (query.isBlank()) savedQueue.resume(api.baseUrl, artAuthority)
                    else api.search(query).take(50).map { TrackItems.toMediaItem(it, api.baseUrl, artAuthority) }
                        .takeIf { it.isNotEmpty() }?.let { MediaSession.MediaItemsWithStartPosition(it, 0, C.TIME_UNSET) }
                }.onFailure { Log.w(TAG, "voice search: ${it.message}") }.getOrNull()
                Log.i(TAG, "voice \"$query\" from ${controller.packageName} -> ${result?.mediaItems?.size ?: 0} song(s)")
                if (result != null) future.set(result) else future.setException(UnsupportedOperationException("nothing found"))
            }
            return future
        }

        /** Playable item for whatever a controller handed us: already complete,
         *  carrying its track JSON, or just an id the car has seen before. */
        private fun resolve(item: MediaItem): MediaItem? {
            if (item.localConfiguration != null) return item
            val json = TrackItems.trackOf(item) ?: tree.trackById(item.mediaId) ?: return null
            return TrackItems.toMediaItem(json, api.baseUrl, artAuthority)
        }
    }
}
