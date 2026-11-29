package dev.bobby.hands

import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract.CommonDataKinds.Email
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.provider.ContactsContract.Data

/** One row of the phone's contact data: one number or one email address of one person. */
data class ContactRow(
  val contactId: Long,
  val name: String,
  val phone: String? = null,
  val email: String? = null,
  /** The owner marked this number or address as the person's default one. */
  val primary: Boolean = false,
  val mobile: Boolean = false,
)

/** One person for the Mind: a name with at most one number and one email address. */
data class PhoneContact(val name: String, val phone: String?, val email: String?)

/** `contacts`: the people in the phone's address book. Pure parts; [Contacts] does the reading. */
object ContactsLogic {
  /** More than this is not sent: the reply is one frame. */
  const val MAX = 2000

  /** "+1 (415) 555-0123" -> "+14155550123". Null when there is nothing to dial. */
  fun dialable(raw: String?): String? {
    val s = raw?.trim().orEmpty()
    val digits = s.filter { it in '0'..'9' }
    if (digits.length < 3 || digits.length > 15) return null
    return (if (s.startsWith("+")) "+" else "") + digits
  }

  /**
   * One entry per person who has a name and a number or an address. Of several numbers: the
   * default one, else a mobile, else the first. Of several addresses: the default, else the first.
   * Sorted by name.
   */
  fun list(rows: List<ContactRow>): List<PhoneContact> {
    val out = ArrayList<PhoneContact>()
    for ((_, mine) in rows.groupBy { it.contactId }) {
      val name = mine.first().name.replace(Regex("\\s+"), " ").trim()
      // A contact saved without a name shows its number or address as the name.
      if (name.none { it.isLetter() } || name.contains('@')) continue
      val phones = mine.filter { it.phone != null }
      val phone = (phones.firstOrNull { it.primary } ?: phones.firstOrNull { it.mobile } ?: phones.firstOrNull())?.phone
      val emails = mine.filter { !it.email.isNullOrBlank() }
      val email = (emails.firstOrNull { it.primary } ?: emails.firstOrNull())?.email?.trim()
      if (phone != null || email != null) out.add(PhoneContact(name, phone, email))
    }
    return out.sortedBy { it.name.lowercase() }.take(MAX)
  }
}

object Contacts {
  fun granted(c: Context): Boolean =
    c.checkSelfPermission(android.Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED

  /** Every person with a number or an email address. Needs READ_CONTACTS (see [granted]). */
  fun read(c: Context): List<PhoneContact> {
    val rows = ArrayList<ContactRow>()
    // IS_SUPER_PRIMARY is the default across the whole (aggregated) contact; IS_PRIMARY is per account.
    val cols = arrayOf(Data.CONTACT_ID, Data.DISPLAY_NAME, Data.MIMETYPE, Data.DATA1, Phone.NORMALIZED_NUMBER, Phone.TYPE, Data.IS_SUPER_PRIMARY)
    c.contentResolver.query(Data.CONTENT_URI, cols, "${Data.MIMETYPE} IN (?,?)", arrayOf(Phone.CONTENT_ITEM_TYPE, Email.CONTENT_ITEM_TYPE), null)?.use { cur ->
      while (cur.moveToNext()) {
        val name = cur.getString(1) ?: continue
        val primary = cur.getInt(6) != 0
        if (cur.getString(2) == Phone.CONTENT_ITEM_TYPE) {
          // Android's own E.164 form when it has one, else the number as it was typed.
          val phone = ContactsLogic.dialable(cur.getString(4)) ?: ContactsLogic.dialable(cur.getString(3)) ?: continue
          rows.add(ContactRow(cur.getLong(0), name, phone = phone, primary = primary, mobile = cur.getInt(5) == Phone.TYPE_MOBILE))
        } else {
          rows.add(ContactRow(cur.getLong(0), name, email = cur.getString(3), primary = primary))
        }
      }
    }
    return ContactsLogic.list(rows)
  }
}
