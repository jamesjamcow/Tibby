package dev.bobby.hands

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Address
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** One location fix, without Android types (so [WhereLogic] runs in JVM tests). */
data class Fix(val lat: Double, val lng: Double, val accuracyM: Float?, val timeMs: Long, val provider: String)

/** The parts of a reverse-geocoded address Bobby uses. No street or house number. */
data class Place(val area: String?, val locality: String?, val admin: String?, val country: String?)

/**
 * `where`: the phone's location for the Mind's owner context. Pure parts; [Where] does the
 * Android calls. Coordinates leave Hands rounded to [PRECISION] decimals (about 100 m).
 */
object WhereLogic {
  const val PRECISION = 3
  /** A last-known fix younger than this, and at least this accurate, is used without asking for a new one. */
  const val FRESH_MS = 2 * 60_000L
  const val GOOD_ACCURACY_M = 500f

  fun round(v: Double, dp: Int = PRECISION): Double {
    val f = Math.pow(10.0, dp.toDouble())
    return Math.round(v * f) / f
  }

  /** The newest fix; between fixes a few seconds apart, the more accurate one. */
  fun best(fixes: List<Fix>): Fix? = fixes.maxWithOrNull(compareBy<Fix>({ it.timeMs / 10_000 }, { -(it.accuracyM ?: 10_000f) }))

  fun goodEnough(f: Fix?, now: Long): Boolean =
    f != null && now - f.timeMs in 0..FRESH_MS && (f.accuracyM ?: GOOD_ACCURACY_M) <= GOOD_ACCURACY_M

  /** "Uptown Waterloo, Waterloo, Ontario, Canada": neighbourhood, city, province/state, country. */
  fun placeName(p: Place?): String? {
    if (p == null) return null
    val seen = HashSet<String>()
    val parts = listOf(p.area, p.locality, p.admin, p.country)
      .mapNotNull { it?.trim()?.ifEmpty { null } }
      .filter { seen.add(it.lowercase(Locale.ROOT)) }
    return parts.joinToString(", ").ifEmpty { null }
  }

  /** Geocoder cache key: about 1 km, so a phone that barely moved doesn't look the place up again. */
  fun cacheKey(lat: Double, lng: Double): String = "${round(lat, 2)},${round(lng, 2)}"

  fun result(re: String?, fix: Fix, place: Place?, now: Long): JSONObject = JSONObject().apply {
    put("type", "where_result")
    if (re != null) put("re", re)
    put("ok", true)
    put("lat", round(fix.lat))
    put("lng", round(fix.lng))
    fix.accuracyM?.let { put("accuracy_m", Math.round(it).toInt()) }
    put("at", fix.timeMs)
    put("age_s", ((now - fix.timeMs).coerceAtLeast(0) / 1000).toInt())
    put("source", fix.provider)
    placeName(place)?.let { put("place", it) }
    p(place?.locality)?.let { put("locality", it) }
    p(place?.admin)?.let { put("admin", it) }
    p(place?.country)?.let { put("country", it) }
  }

  fun error(re: String?, code: String): JSONObject = JSONObject().apply {
    put("type", "where_result")
    if (re != null) put("re", re)
    put("ok", false)
    put("error", code)
  }

  /** The copy of a `where_result` the watch stream sees: everything but the coordinates. */
  fun redacted(msg: JSONObject): JSONObject {
    if (msg.optString("type") != "where_result" || (!msg.has("lat") && !msg.has("lng"))) return msg
    return JSONObject(msg.toString()).apply { remove("lat"); remove("lng") }
  }

  private fun p(s: String?): String? = s?.trim()?.ifEmpty { null }
}

object Where {
  private const val FIX_TIMEOUT_MS = 4000L
  private const val GEOCODE_TIMEOUT_MS = 3000L
  private val cache = object : LinkedHashMap<String, Place>(16, 0.75f, true) {
    override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Place>?) = size > 20
  }
  private val callbacks = Executors.newSingleThreadExecutor { r -> Thread(r, "bobby-hands-where-cb").apply { isDaemon = true } }

  fun granted(ctx: Context): Boolean =
    ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
      ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

  fun enabled(ctx: Context): Boolean =
    try { ctx.getSystemService(LocationManager::class.java)?.isLocationEnabled == true } catch (e: Exception) { false }

  /** Blocks up to about 7 s: run it off the main thread. Logs no coordinates. */
  fun handle(ctx: Context, re: String?): JSONObject {
    if (!granted(ctx)) return WhereLogic.error(re, "no_permission").also { Hub.log("where: no location permission") }
    val lm = ctx.getSystemService(LocationManager::class.java) ?: return WhereLogic.error(re, "unavailable")
    if (!lm.isLocationEnabled) return WhereLogic.error(re, "off").also { Hub.log("where: location is off") }
    val now = System.currentTimeMillis()
    return try {
      val providers = lm.getProviders(true)
      val last = providers.mapNotNull { p -> try { lm.getLastKnownLocation(p)?.let { fix(it, p) } } catch (e: SecurityException) { null } }
      var best = WhereLogic.best(last)
      if (!WhereLogic.goodEnough(best, now)) {
        current(lm, providers)?.let { best = it }
      }
      val f = best ?: return WhereLogic.error(re, "unavailable").also { Hub.log("where: no fix") }
      val place = geocode(ctx, f)
      Hub.log("where: ${f.provider} fix, ${(now - f.timeMs) / 1000} s old, ${if (place != null) "place known" else "no place name"}")
      WhereLogic.result(re, f, place, System.currentTimeMillis())
    } catch (e: SecurityException) {
      WhereLogic.error(re, "no_permission").also { Hub.log("where: refused (${e.message})") }
    } catch (e: Exception) {
      WhereLogic.error(re, "unavailable").also { Hub.log("where: failed (${e.javaClass.simpleName})") }
    }
  }

  private fun fix(l: Location, provider: String) =
    Fix(l.latitude, l.longitude, if (l.hasAccuracy()) l.accuracy else null, l.time, provider)

  private fun current(lm: LocationManager, enabled: List<String>): Fix? {
    val provider = when {
      Build.VERSION.SDK_INT >= 31 && LocationManager.FUSED_PROVIDER in enabled -> LocationManager.FUSED_PROVIDER
      LocationManager.NETWORK_PROVIDER in enabled -> LocationManager.NETWORK_PROVIDER
      LocationManager.GPS_PROVIDER in enabled -> LocationManager.GPS_PROVIDER
      else -> return null
    }
    val latch = CountDownLatch(1)
    var got: Location? = null
    val cancel = CancellationSignal()
    lm.getCurrentLocation(provider, cancel, callbacks) { l -> got = l; latch.countDown() }
    if (!latch.await(FIX_TIMEOUT_MS, TimeUnit.MILLISECONDS)) cancel.cancel()
    return got?.let { fix(it, provider) }
  }

  private fun geocode(ctx: Context, f: Fix): Place? {
    val key = WhereLogic.cacheKey(f.lat, f.lng)
    synchronized(cache) { cache[key]?.let { return it } }
    if (!Geocoder.isPresent()) return null
    val g = Geocoder(ctx, Locale.getDefault())
    val latch = CountDownLatch(1)
    var addr: Address? = null
    if (Build.VERSION.SDK_INT >= 33) {
      g.getFromLocation(f.lat, f.lng, 1, object : Geocoder.GeocodeListener {
        override fun onGeocode(list: MutableList<Address>) { addr = list.firstOrNull(); latch.countDown() }
        override fun onError(message: String?) { latch.countDown() }
      })
    } else {
      Thread {
        try {
          @Suppress("DEPRECATION")
          addr = g.getFromLocation(f.lat, f.lng, 1)?.firstOrNull()
        } catch (_: Exception) {}
        latch.countDown()
      }.apply { isDaemon = true }.start()
    }
    latch.await(GEOCODE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    val a = addr ?: return null
    val place = Place(a.subLocality, a.locality ?: a.subAdminArea, a.adminArea, a.countryName)
    synchronized(cache) { cache[key] = place }
    return place
  }
}
