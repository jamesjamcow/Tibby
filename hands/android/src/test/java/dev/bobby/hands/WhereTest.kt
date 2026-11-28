package dev.bobby.hands

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WhereTest {
  private val NOW = 1790000000000L

  @Test fun roundsToAbout100m() {
    assertEquals(43.472, WhereLogic.round(43.47234567), 0.0)
    assertEquals(-80.545, WhereLogic.round(-80.54468), 0.0)
    assertEquals("43.47,-80.54", WhereLogic.cacheKey(43.4712, -80.5449))
  }

  @Test fun bestIsNewestThenMostAccurate() {
    val old = Fix(1.0, 1.0, 5f, NOW - 600_000, "gps")
    val newCoarse = Fix(2.0, 2.0, 900f, NOW - 1_000, "network")
    val newFine = Fix(3.0, 3.0, 20f, NOW - 3_000, "fused")
    assertEquals(newFine, WhereLogic.best(listOf(old, newCoarse, newFine)))
    assertEquals(old, WhereLogic.best(listOf(old)))
    assertNull(WhereLogic.best(emptyList()))
  }

  @Test fun goodEnoughNeedsFreshAndAccurate() {
    assertTrue(WhereLogic.goodEnough(Fix(0.0, 0.0, 30f, NOW - 60_000, "fused"), NOW))
    assertFalse(WhereLogic.goodEnough(Fix(0.0, 0.0, 30f, NOW - 10 * 60_000, "fused"), NOW))
    assertFalse(WhereLogic.goodEnough(Fix(0.0, 0.0, 3000f, NOW - 1_000, "network"), NOW))
    assertFalse(WhereLogic.goodEnough(null, NOW))
  }

  @Test fun placeNameSkipsBlanksAndRepeats() {
    assertEquals("Uptown, Waterloo, Ontario, Canada", WhereLogic.placeName(Place("Uptown", "Waterloo", "Ontario", "Canada")))
    assertEquals("Waterloo, Ontario, Canada", WhereLogic.placeName(Place(" ", "Waterloo", "Ontario", "Canada")))
    assertEquals("Singapore", WhereLogic.placeName(Place(null, "Singapore", "singapore", "Singapore")))
    assertNull(WhereLogic.placeName(Place(null, null, "", null)))
    assertNull(WhereLogic.placeName(null))
  }

  @Test fun resultShape() {
    val r = WhereLogic.result("m4", Fix(43.47234, -80.54468, 18.6f, NOW - 12_400, "fused"), Place("Uptown", "Waterloo", "Ontario", "Canada"), NOW)
    assertEquals("where_result", r.getString("type"))
    assertEquals("m4", r.getString("re"))
    assertTrue(r.getBoolean("ok"))
    assertEquals(43.472, r.getDouble("lat"), 0.0)
    assertEquals(-80.545, r.getDouble("lng"), 0.0)
    assertEquals(19, r.getInt("accuracy_m"))
    assertEquals(12, r.getInt("age_s"))
    assertEquals("fused", r.getString("source"))
    assertEquals("Uptown, Waterloo, Ontario, Canada", r.getString("place"))
    assertEquals("Waterloo", r.getString("locality"))
    val bare = WhereLogic.result(null, Fix(1.0, 2.0, null, NOW, "gps"), null, NOW)
    assertFalse(bare.has("re") || bare.has("place") || bare.has("accuracy_m"))
    val e = WhereLogic.error("m5", "no_permission")
    assertEquals("""{"type":"where_result","re":"m5","ok":false,"error":"no_permission"}""".let { JSONObject(it).toString() }, e.toString())
  }

  @Test fun watchNeverSeesCoordinates() {
    val k = HubKit(now = NOW)
    val m = k.join("mind")
    val w = k.join("watch")
    w.clear()
    val r = WhereLogic.result("m6", Fix(43.47234, -80.54468, 20f, NOW, "fused"), Place(null, "Waterloo", "Ontario", "Canada"), NOW).toString()
    k.hub.fromHands(r)
    // The Mind gets the full frame...
    val toMind = m.ofType("where_result").single()
    assertEquals(43.472, toMind.getDouble("lat"), 0.0)
    // ...the watch stream the same frame without lat/lng.
    val wire = w.ofType("wire").single().getJSONObject("msg")
    assertEquals("where_result", wire.getString("type"))
    assertEquals("Waterloo, Ontario, Canada", wire.getString("place"))
    assertFalse(wire.has("lat") || wire.has("lng"))
    // Other frames pass through untouched.
    val other = JSONObject("""{"type":"act_result","re":"m2","ok":true,"lat":1}""")
    assertTrue(WhereLogic.redacted(other) === other)
  }
}
