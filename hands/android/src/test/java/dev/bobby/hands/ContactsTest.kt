package dev.bobby.hands

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ContactsTest {
  @Test fun dialableKeepsThePlusAndTheDigits() {
    assertEquals("+14155550123", ContactsLogic.dialable("+1 (415) 555-0123"))
    assertEquals("4155550123", ContactsLogic.dialable(" 415.555.0123 "))
    assertNull(ContactsLogic.dialable("call me"))
    assertNull(ContactsLogic.dialable("12"))
    assertNull(ContactsLogic.dialable(null))
  }

  @Test fun onePersonPerContactWithTheirBestNumberAndAddress() {
    val rows = listOf(
      ContactRow(1, "Priya  Shah", phone = "+14165550100"),
      ContactRow(1, "Priya  Shah", phone = "+14165550101", mobile = true),
      ContactRow(1, "Priya  Shah", email = "old@example.com"),
      ContactRow(1, "Priya  Shah", email = "priya@example.com", primary = true),
      ContactRow(2, "Tom Okafor", phone = "+14165550102", mobile = true),
      ContactRow(2, "Tom Okafor", phone = "+14165550103", primary = true),
      ContactRow(3, "lena weiss", email = " lena@example.com "),
      // Saved without a name: Android shows the number or the address as the name.
      ContactRow(4, "+1 416 555 0104", phone = "+14165550104"),
      ContactRow(5, "who@example.com", email = "who@example.com"),
    )
    assertEquals(
      listOf(
        PhoneContact("lena weiss", null, "lena@example.com"),
        PhoneContact("Priya Shah", "+14165550101", "priya@example.com"),
        PhoneContact("Tom Okafor", "+14165550103", null),
      ),
      ContactsLogic.list(rows),
    )
  }

  @Test fun resultHoldsThePeopleOrTheReason() {
    val r = Protocol.contactsResult("m7", listOf(PhoneContact("Priya Shah", "+14165550101", null), PhoneContact("Lena", null, "lena@example.com")))
    assertJsonEq(
      JSONObject("""{"type":"contacts_result","re":"m7","ok":true,"contacts":[{"name":"Priya Shah","phone":"+14165550101"},{"name":"Lena","email":"lena@example.com"}]}"""),
      r,
    )
    assertJsonEq(JSONObject("""{"type":"contacts_result","re":"m8","ok":false,"error":"no_permission"}"""), Protocol.contactsResult("m8", null, "no_permission"))
  }

  @Test fun aWatchClientSeesHowManyPeopleNotWho() {
    val k = HubKit()
    val m = k.join("mind")
    val w = k.join("watch")
    val reply = Protocol.contactsResult("m7", listOf(PhoneContact("Priya Shah", "+14165550101", "priya@example.com")))
    k.hub.fromHands(reply.toString())
    // The Mind gets all of it.
    assertEquals("Priya Shah", m.ofType("contacts_result").single().getJSONArray("contacts").getJSONObject(0).getString("name"))
    val seen = w.ofType("wire").single().getJSONObject("msg")
    assertEquals(1, seen.getInt("count"))
    assertFalse(seen.has("contacts"))
    assertFalse(w.sent.any { it.contains("Priya") || it.contains("4165550101") || it.contains("priya@") })
    assertTrue(reply.has("contacts")) // the frame itself is not changed
  }
}
