package app.ember.music

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import java.io.File

/** The phone's own Music/Ember folder, for saved song files ("Save song
 *  file"). Written through MediaStore, which needs no permission on Android
 *  10 and newer for files the app creates itself; Android 9 and older would
 *  need the storage permission (and a prompt), so there the song is only
 *  kept for Ember (OfflineStore SAVED_PIN) and this is skipped.
 *
 *  The file in Music is the user's: they may move, rename or delete it at
 *  any time, and after a reinstall the app may no longer read it. Ember never
 *  plays from it; its own copy lives in the offline store. */
object PublicMusic {
    /** Where the files go, relative to the shared storage root. */
    val RELATIVE_DIR: String = Environment.DIRECTORY_MUSIC + "/Ember"
    const val FOLDER_TEXT = "Music/Ember"
    const val MIN_SDK = Build.VERSION_CODES.Q

    /** Longest stem kept, in UTF-8 bytes (a file name may have 255); same
     *  rule as the web's songFileStem. */
    const val STEM_MAX_BYTES = 200
    private val RESERVED = Regex("^(con|prn|aux|nul|com[0-9]|lpt[0-9])$", RegexOption.IGNORE_CASE)

    /** The stem the page sent, made safe again here: the page is a web page,
     *  and a name with a slash would point MediaStore at another folder. */
    fun safeStem(stem: String): String {
        var s = stem.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f\\u007f]"), " ").replace(Regex("\\s+"), " ").trim()
        s = cutUtf8(s, STEM_MAX_BYTES)
        s = s.replace(Regex("^[.\\s]+"), "").replace(Regex("[.\\s]+$"), "")
        if (s.isEmpty()) return "Song"
        return if (RESERVED.matches(s)) "_$s" else s
    }

    /** The longest start of [s] in [max] UTF-8 bytes, never splitting a
     *  character. */
    fun cutUtf8(s: String, max: Int): String {
        val out = StringBuilder()
        var used = 0
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            val n = when {
                cp < 0x80 -> 1
                cp < 0x800 -> 2
                cp < 0x10000 -> 3
                else -> 4
            }
            if (used + n > max) break
            used += n
            out.appendCodePoint(cp)
            i += Character.charCount(cp)
        }
        return out.toString()
    }

    /** The extension for the audio the host sent (a member upload keeps its
     *  own format; everything else is an m4a). */
    fun extFor(mime: String?): String = when (mime?.substringBefore(';')?.trim()?.lowercase()) {
        "audio/mpeg" -> "mp3"
        "audio/flac" -> "flac"
        "audio/ogg" -> "ogg"
        "audio/wav" -> "wav"
        "audio/webm" -> "webm"
        else -> "m4a"
    }

    fun mimeFor(ext: String): String = when (ext) {
        "mp3" -> "audio/mpeg"
        "flac" -> "audio/flac"
        "ogg" -> "audio/ogg"
        "wav" -> "audio/wav"
        "webm" -> "audio/webm"
        else -> "audio/mp4"
    }

    fun displayName(stem: String, mime: String?): String = safeStem(stem) + "." + extFor(mime)

    /** Whether this phone can write to Music without a permission. */
    fun supported(sdk: Int = Build.VERSION.SDK_INT): Boolean = sdk >= MIN_SDK

    data class Written(val uri: String, val displayName: String)

    /** Copies [src] into Music/Ember as [displayName]. MediaStore picks
     *  "Name (1).m4a" when the folder already has one; the name it chose is
     *  read back, so the list shows the real one. The entry stays pending
     *  (invisible to other apps) until the copy is whole, and goes again if
     *  the copy fails. */
    @RequiresApi(Build.VERSION_CODES.Q)
    fun write(context: Context, displayName: String, mime: String, src: File): Written {
        val resolver = context.contentResolver
        val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, RELATIVE_DIR)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values) ?: throw IllegalStateException("MediaStore refused the file")
        try {
            val out = resolver.openOutputStream(uri) ?: throw IllegalStateException("MediaStore gave no stream")
            out.use { o -> src.inputStream().use { it.copyTo(o) } }
            resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw e
        }
        val chosen = runCatching {
            resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()
        return Written(uri.toString(), chosen ?: displayName)
    }

    /** Deletes a file this app put in Music. False when it is gone already,
     *  or no longer the app's to delete (a reinstall): it then stays. */
    fun delete(context: Context, uri: String): Boolean =
        runCatching { context.contentResolver.delete(Uri.parse(uri), null, null) > 0 }.getOrDefault(false)
}
