package app.ember.music

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The page asks which app it runs in (apps/web/lib/shellVersion.ts):
 * `info()` answers `{ version: "0.4.14" }`, shown in the settings footer
 * after the web build. An APK from before this plugin has none, and the page
 * then shows the web build alone.
 *
 * `flushCookies()`: the page signed in or out (apps/web/lib/nativeCookies.ts);
 * the session cookie goes to disk now, so a process killed straight after
 * does not lose it (CookieFlush).
 *
 * `scanQr()`: "Scan QR code" (apps/web/lib/qrScan/nativeScan.ts), Google's
 * code scanner; always resolves `{ status, value? }` (QrScan).
 *
 * `getBootStart()` / `setBootStart({ enabled, keepPlaying })`: "Open Ember
 * when this device starts" (apps/web/lib/bootStart.ts, BootStart); both
 * resolve `{ enabled, keepPlaying }` as stored.
 *
 * `shellReady({ buildId })`: the page's offline shell snapshot is complete
 * (apps/web/lib/shellSw/client.ts), or gone with `buildId: null`; recorded
 * for the next cold start with no network (OfflineShell).
 *
 * `shellBooted()`: the page started. After a cold start on the cached shell
 * the app waits for this before giving up on it for offline.html.
 */
@CapacitorPlugin(name = "EmberApp")
class EmberAppPlugin : Plugin() {
    @PluginMethod
    fun info(call: PluginCall) {
        val version = AppVersion.name(context) ?: return call.reject("the app has no version name", "no-version")
        call.resolve(JSObject().put("version", version))
    }

    @PluginMethod
    fun flushCookies(call: PluginCall) {
        CookieFlush.now()
        call.resolve()
    }

    @PluginMethod
    fun scanQr(call: PluginCall) {
        val host = activity ?: return call.resolve(toJs(QrScanOutcome.Unavailable))
        val answered = AtomicBoolean(false)
        host.runOnUiThread {
            QrScan.start(host) { outcome ->
                if (answered.compareAndSet(false, true)) call.resolve(toJs(outcome))
            }
        }
    }

    @PluginMethod
    fun getBootStart(call: PluginCall) {
        call.resolve(bootStartJs(BootStart.load(BootStart.prefs(context))))
    }

    @PluginMethod
    fun setBootStart(call: PluginCall) {
        val was = BootStart.load(BootStart.prefs(context))
        val next = BootStart.Settings(
            enabled = call.getBoolean("enabled") ?: was.enabled,
            keepPlaying = call.getBoolean("keepPlaying") ?: was.keepPlaying,
        )
        runCatching { BootStart.save(context, next) }
            .onSuccess { call.resolve(bootStartJs(next)) }
            .onFailure { call.reject("could not save the setting: ${it.message}", "save-failed") }
    }

    @PluginMethod
    fun shellReady(call: PluginCall) {
        val buildId = call.getString("buildId")
        // The snapshot lives on the server's origin; offline.html (another
        // origin) never reports one.
        val origin = bridge?.serverUrl?.let { OfflineShell.originOf(it) }
        val changed = runCatching { OfflineShell.save(OfflineShell.prefs(context), buildId, origin) }.getOrDefault(false)
        // NativeLog only on a change (every page start reports); logcat
        // every time, for an emulator run waiting on it.
        when {
            !changed -> Log.i(OfflineShell.TAG, "shellReady: unchanged (${buildId ?: "none"})")
            buildId.isNullOrBlank() -> OfflineShell.note("shellReady: snapshot cleared", null, false)
            else -> OfflineShell.note("shellReady: snapshot ready", buildId, false)
        }
        call.resolve()
    }

    @PluginMethod
    fun shellBooted(call: PluginCall) {
        (activity as? EmberActivity)?.onShellBooted()
        Log.i(OfflineShell.TAG, "shellBooted")
        call.resolve()
    }

    private fun bootStartJs(s: BootStart.Settings) = JSObject().put("enabled", s.enabled).put("keepPlaying", s.keepPlaying)

    private fun toJs(outcome: QrScanOutcome): JSObject {
        val js = JSObject()
        QrScan.answer(outcome).forEach { (k, v) -> js.put(k, v) }
        return js
    }
}
