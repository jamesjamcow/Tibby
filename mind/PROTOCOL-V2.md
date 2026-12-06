# Bobby wire protocol v2 (proposal, additive to CONTRACT.md v1)

Written by the Mind for the lead to fold into `CONTRACT.md`. Everything here is **additive**: v1 frames keep working, unknown types and fields are still ignored, and every part degrades when the other side is older. Frames from the Mind still carry `to`; frames to the Mind still don't. `id`/`re` work as in v1.

## Mouth ↔ Mind

A v2 Mouth puts a voice model with tools in front (OpenAI Realtime by default, `mouth/src/openai.ts`). The voice model owns turn-taking and wording. It acknowledges at once ("On it") but states outcomes **only** from Mind messages. The Mind decides what runs.

**Mouth → Mind**

| Message | Meaning |
|---|---|
| `{"type":"voice_caps","v":2,"tools":["request","amend","cancel","confirm","status","teach","answer"]}` | Sent before every `wake`. The Mind switches to v2 for this Mouth: `request` is the input, `heard` is only the raw transcript (not routed, no debounce), and the Mind sends `progress`/`confirm_request`/`task_update` instead of `say`/`whisper`. Reset when the Mouth disconnects. |
| `{"type":"request","text":"Send an email to Hamza saying I'm late","heard":"uh send an email to hamza saying i'm late"}` | The voice model's `request(text)` tool. `heard` is the last raw speech-to-text transcript. Handled at once (no debounce). A short request that is only "stop"/"cancel" cancels everything. |
| `{"type":"amend","text":"actually make it 4","heard":"..."}` | `amend(text)`: change the running task. The Mind re-plans it and swaps the plan at the next step boundary. With no running task it is treated as a request. |
| `{"type":"cancel","scope":"current"}` | `cancel(scope)`: `"current"` stops the running task (the queue continues); `"all"` also drops the queue. A running call is hung up. |
| `{"type":"confirm_reply","re":"m7","ok":true,"heard":"yeah go ahead"}` | `confirm(id, yes\|no)`: the answer to `confirm_request` `m7`. From a Mouth without Decisions, the Mind goes ahead only if `ok` is true **and** `heard` (the raw transcript) is affirmative with no "no/wait/don't/stop"; the voice model's word alone is not trusted. From a Mouth with `voice_caps.decisions`, `ok` alone decides (see "GPT Live" below). `ok:false`, or no reply within 30 s: the draft is deleted (see `confirm_request`). |
| `{"type":"ask_reply","re":"m8","option":2,"text":"the second one","heard":"uh yeah the second one works"}` | `answer(id, option, text)`: the reply to `ask_request` `m8`. `option` is the voice model's pick, counted from 1 (0 = none of them, e.g. a different idea); `text` is what the user said in the voice model's words; `heard` is the raw transcript since the question was asked (empty if it hasn't arrived yet, never the earlier request). The Mind reads `heard` first, then `text`, and uses `option` only when the words name no option or to break a tie. |
| `{"type":"barge_in"}` | The user started talking while a task runs. The Mind pauses the task at the next step boundary; any request/amend/cancel/confirm that follows resumes or changes it; with nothing after it the task resumes after 4 s. |
| `{"type":"status","id":"st1"}` | `status()` tool. Answered with `status_result`. |

**Mind → Mouth**

| Message | Meaning |
|---|---|
| `{"type":"progress","to":"mouth","task":"t1","text":"Writing to Hamza.","priority":"when_idle"}` | A line for Bobby. `priority`: `silent` (context only, not spoken), `when_idle` (spoken when Bobby is free, in order), `interrupt` (stop talking and say this now). Narration and outcomes ("Sent it to Hamza.") both come this way. No `say_started`/`say_done` replies. |
| `{"type":"confirm_request","to":"mouth","id":"m7","task":"t1","summary":"Here's the email to Hamza. Am I good to send?","risk":"irreversible"}` | Before a critical step only: contacting someone (email, text, message, call; **known contacts too**), posting publicly, sharing or attaching a file, paying, buying, ordering or booking, and deleting for good. Never for notes, reminders, alarms, timers, drafts, settings, opening apps, searches, maps, archiving, or undoing Bobby's own work. `summary` is the whole question, built from a template in code (`src/confirm.ts`): "Here's the text to Sarah. Am I good to send?", "Am I good to call Mom?", "Am I good to delete it?". It names the contact the Mind resolved and never holds the draft, which stays on screen and is not read aloud. The Mouth speaks it as it is (an older Mind's summary without "?" still gets "Should I go ahead?"), opens the mic, and the voice model calls `confirm("m7", yes\|no)`. No reply within 30 s counts as no. On no (or a cancel) the Mind deletes the draft: it types back the fields holding what Bobby wrote (body and subject) and backs out of the compose screen. Policy: env `MIND_CONFIRM` = `always` (default) or `never` (development only). The old `unknown_contacts` is read as `always`. |
| `{"type":"ask_request","to":"mouth","id":"m8","task":"t1","question":"Which Alex?","options":["Alex Chen","Alex Kim"],"say":"Which Alex? Option one: Alex Chen. Option two: Alex Kim."}` | The Mind needs one thing from the user. The Mouth speaks `say` (the question with its options numbered; falls back to `question`), opens the mic, and the voice model calls `answer`. `options` has 0 to 4 short labels, the Mind's own pick first; 0 means an open question. `task` is `""` when the question comes before any task starts. No reply within 30 s: the Mind goes with the first option. A Mouth that is asleep answers at once with `{"type":"ask_reply","re":"m8","option":0,"text":"","heard":""}`, so the Mind doesn't wait. A `request` or `amend` that arrives while a question is out is taken as its answer. If the user speaks and no `answer` call follows within 2.5 s, the Mind takes the transcript (`heard`) on its own. At most `MIND_ASK_MAX` (default 1) questions per request before it starts and per task while it runs. |
| `{"type":"ask_closed","to":"mouth","re":"m8"}` | The Mind stopped waiting for `m8` without an answer (30 s passed, or the task was cancelled). The Mouth drops the question: the user can interrupt again, and the voice model's `answer` for it gets an error, so what the user says next goes out as a `request`. A question that belongs to a task also ends when that task's next `task_update` isn't `waiting_answer`. |
| `{"type":"task_update","to":"mouth","task":"t1","title":"Email Hamza","status":"waiting_confirm","text":"Email to Hamza: \"I'm late\""}` | `status` is `queued`, `running`, `waiting_confirm`, `waiting_answer`, `paused`, `done`, `failed` or `cancelled`. `text` is the result line or confirm summary when there is one. The Mouth uses it to know a task is running (for `barge_in`). |
| `{"type":"status_result","to":"mouth","re":"st1","text":"Email Hamza: waiting for your OK.","tasks":[{"task":"t1","title":"Email Hamza","status":"waiting_confirm"}]}` | Answer to `status`. |

**Kept from v1:** `wake`, `heard`, `spoke`, `say_started`, `say_done`, `asleep`, `whisper`, `say`, `correct`, `hush`, `sleep`. A v1 Mouth (no `voice_caps`) gets `say`/`whisper` exactly as before; a confirmation is then a `say` of the same templated question ("Am I good to send?") and the next `heard` (after a press) is the answer, checked with the same affirmative rule. A question is likewise a `say` ("Which Alex? Option one: ...") answered by the next `heard`. A v2 Mouth whose `voice_caps` doesn't list `answer` gets the question as a `progress` line and answers with `request`. With no Mouth connected, irreversible steps are never taken and nothing is asked: the Mind goes with its first option.

## GPT Live (Decisions)

A Mouth on OpenAI GPT Live sorts each user turn with Live's built-in Decisions delegation (`route`, `difficulty`) and sends the Mind the frame for the route. Every field below is optional and additive: an older Mouth sends none of them and keeps the behaviour above.

**Mouth → Mind**

| Field / frame | Meaning |
|---|---|
| `voice_caps` `"decisions":true` | This Mouth sorts the user's answers itself. The Mind trusts `confirm_reply.ok` as sent (no transcript check) and stops reading a short `request` ("yes", "no") as the answer to an open confirmation: with Decisions it is always a new request. Reset when the Mouth disconnects. |
| `dg` on `request`, `amend`, `cancel`, `status`, `confirm_reply` | The id of the Live delegation the frame came from. |
| `request` `"difficulty":1.6` | Decisions' 0 to 4 difficulty score. Passed on for PR C's effort mapping; the confirmation policy doesn't use it. |
| `{"type":"confirm_reply","re":"m7","ok":false,"edit":true,"text":"say I'm 10 minutes late","heard":"no, say I'm ten minutes late and ask again","dg":"d9"}` | Live's `confirm_edit`: "yeah, but change X" or "no, change X and ask again". The Mind applies `text` to that task's draft the way an `amend` does (one router call), takes the old draft back, writes the new one, and sends a fresh `confirm_request` with a new `id`. If the router doesn't take it as a change to the task, the draft is deleted and nothing is sent. An `amend` that arrives while a confirmation is open is treated the same way. |
| `heard` `"partial":true` | A transcript while the user is still talking (debounced about 150 ms). The Mind never acts on it; it may only be used for read-only prefetch. |

Live's routes map as: `new_task` → `request {text, heard, difficulty, dg}`; `amend` → `amend {text, heard, dg}`; `cancel` → `cancel {scope:"current", dg}`; `status` → `status {id, dg}`; `confirm_yes` → `confirm_reply {re, ok:true, heard, dg}`; `confirm_no` → `confirm_reply {re, ok:false, heard, dg}`; `confirm_edit` → as above; `chat` → nothing (Live answers itself).

**Mind → Mouth**

| Field | Meaning |
|---|---|
| `dg` on `progress`, `confirm_request`, `task_update` | The delegation the task answers to: the one whose `request` started it, then the one that last answered a confirmation for it (or amended or cancelled it). So "Sent it to Hamza." goes out on the delegation of the "yes". Missing for lines that belong to no task. |
| `dg` on `status_result` | The `status` frame's own `dg`. |

The Mouth speaks `confirm_request.summary` with `session.commentary.append` on its `dg`, `progress` `when_idle` the same way, `progress` `interrupt` with `session.instructions.append`, and `progress` `silent` and `task_update` with `session.thinking.append`.

## Mind → Caller

| Message | Meaning |
|---|---|
| `{"type":"hangup","to":"caller","re":"m9"}` | End call `m9` now. The Caller hangs up and still sends exactly one `call_result` (`"ok":false,"error":"cancelled"` if nothing useful was said). |

The v1 `call`/`call_status`/`call_result` frames and the allowlist are unchanged. The Caller starts every call with an AI disclosure ("this is an AI assistant calling for ...").

## Mind → Hands (what the Mind relies on; Hands implements it in parallel)

The Mind uses these Hands v2 additions and degrades when they are missing.

| Request / field | Mind's use | Without it (old Hands) |
|---|---|---|
| `act` `do:"open"` with `uri`, optional `action`, `pkg`, `extras`, `type_mime`; result `"app"` | Shortcuts: `mailto:` (email draft), `smsto:` (text), `tel:` (DIAL, never CALL), Maps (`https://www.google.com/maps/dir/?api=1&destination=` for directions, `geo:0,0?q=` for places, `google.navigation:q=` only to be taken somewhere), `https://www.google.com/search?q=` (web search), `SET_ALARM`, `SET_TIMER`, `INSERT` `content://com.android.calendar/events`, `android.settings.*` pages. The Mind sends settings pages with `action` and no `uri`. | `not_found`/`bad_request` → the same sub-goal is done by the grounded executor (launch the app, drive the screen). |
| `screen` `"since":"<hash>"` → `{"same":true,"hash",...}` | Every read after the first sends `since` with Hands' last hash; an unchanged screen costs no nodes. | No `hash` in replies → the Mind computes its own fingerprint and never sends `since`. |
| `screen` `"compact":true` | Always sent. | Full nodes are fine. |
| `screen` `"image":true` → `image` (base64 JPEG), or `image_error` (`"secure"`, `"rate_limited"`, ...) | Escalation to the vision model. | Escalation gets the tree only. |
| `screen_result` `"loading":true` | A web view still had no content after Hands' own wait: the Mind treats the screen as loading, like one with fewer than 4 useful nodes. | The node count alone. |
| node `textBounds` | A row that took its children's labels (folding) sends where those labels are, inside its full-width `bounds`. For telling a chat bubble's side ([left]/[right]). | `bounds`. |
| any `act` `"then_screen":true` (+`"compact":true`) → `act_result.screen` | Always sent; each action's `expect` is checked on that screen. | The Mind reads the screen after the act. |
| any `act` `"fast":true` | Non-narrated actions in a batch (the 2nd-4th) and recipe replays. | Normal glide. |
| targets `{"key":...}`, `{"id":...}` | Later actions in a batch and every recipe step use `key`, else resource `id`, else a label unique on the screen. Never `n` after the first action. | Label targets (`text`). |
| stale `{n}` → `not_found`, `why:"stale"` | Counted as a mismatch; the executor re-grounds. | - |
| nodes `checked`, `disabled`, `focused`, `selected`, `password`, `id`, `key`, `scrollDirs` | Shown to the executor as flags; `key`/`id` used as targets. | Ignored. |
| `screen_result` `"locked":true`, act `no_permission`/`locked` | Task fails with "Your phone is locked, so I can't do that." | - |
| `{"type":"caps","to":"hands","id"}` → `caps_result` | Asked once when Hands appears; logged. | No reply within 1.5 s: carry on. |
| `act` `do:"type"` with `"mode":"append"` (caps feature `type_append`) | The executor adds to a field that already holds the user's text (a note, a page) instead of replacing it. Hands appends after what the field holds (a newline in a multi-line field, a space otherwise). `"mode":"replace"` or no `mode` replaces, as before. The Mind refuses, in code, a `type` without `append` into a field holding text it didn't write unless the task asks to change that text. After a declined confirmation the Mind also types `""` (or the field's text without Bobby's part) with `"mode":"replace"` into fields still holding what Bobby wrote, so no draft is left. A field Hands can only reach by tapping (the Mind can't look inside it first) is guarded by Hands (caps feature `type_protect`): with no `mode`, a field that holds text, isn't a password and isn't a search box is left alone and the act fails with `"error":"protected"` and the text as `held`. The Mind retries with `"mode":"replace"` and `"if_holds":"<held>"` only when `held` is what Bobby wrote in this task; Hands replaces only while the field still holds exactly that, checked right before it types, else `protected` again. | An old Hands ignores `mode`, so even `append` replaces, and it has no guard of its own. The Mind doesn't check the caps first: Hands and the Mind ship in one app. |
| `act` `do:"wait"` | Before a done check on a screen that is still loading (fewer than 4 useful nodes, or `loading:true`), the Mind waits 700 ms on the phone and checks the screen `then_screen` returns, up to 3 times. A shortcut with `settleMs` (Maps) keeps waiting 700 ms at a time, up to that long, while its check fails. Hands itself holds a `launch`/`open` reply until the app shows 4 useful nodes, for at most 3.5 s. | - |

## Installed apps (Mind ↔ Hands)

The Mind decides where a request goes from what the user wants and which apps the phone has (`src/apps.ts`). Hands is the only part that can know the list, and sends it (caps feature `apps`). An older Hands stays silent; the Mind then works from `MIND_APPS` (a laptop snapshot, `npm run apps`) and from what it sees.

| Request / field | What the Mind does with it | Without it (an older Hands) |
|---|---|---|
| `{"type":"apps","to":"hands","id":"m5"}` → `{"type":"apps_result","re":"m5","apps":[{"pkg":"com.ubercab","label":"Uber"},{"pkg":"com.sec.android.daemonapp","label":"Weather"}]}` | Hands sends every app the app drawer shows (the label under its icon), then apps that only have a home-screen widget (their app label), sorted by label. It sends no `uri`; the Mind takes a link from `MIND_APPS` when one is set. Asked when Hands appears and again at a `wake` when the last answer is over 10 minutes old. `label` is the name under the icon. The list is shown to the router and every `launch` is resolved against it: the Mind sends `launch` with the package. | No reply in 2.5 s: `MIND_APPS` if set, else apps are learned as they come to the front, send a notification or fail to launch. |
| `caps_result.apps`, same shape | Read as well, so Hands can answer in whichever is easier. | - |
| An app with no icon in the app drawer | Samsung Weather on the S21 is installed, shows a widget, and has no launcher activity until the user turns on "Show Weather on Apps screen". `launch` can't open it and it is in no launcher query. Hands lists such apps from the widget providers (`AppWidgetManager.getInstalledProviders()`), and `launch <package>` opens one through any exported activity that answers MAIN. With a link in `MIND_APPS` the Mind sends `{"do":"open","uri":"samsungweather://","pkg":"com.sec.android.daemonapp"}` instead. Not checked on the S21 yet. | The link comes from `MIND_APPS` (`Weather=com.sec.android.daemonapp\|samsungweather://`). |
| `launch` by a longer name | `launch "Google Maps"` is `not_found` on a phone whose icon says "Maps". The Mind settles names itself against the list (vendor words dropped, well-known packages). Hands' `LaunchRanker` also accepts a query that ends with a whole label of three letters or more. | The model's first name can miss; the Mind then decides again without that app. |
| `act_result` for `launch` `not_found` | Treated as "this app isn't on the phone": the task is decided again by the router with that fact (another installed app, a web search, or a plain spoken reason), at most twice. Never handed to the screen executor. | Same. |

Not needed any more: `WEB_SEARCH`. On a phone with two browsers and the Google app it opens Android's app chooser, so the Mind sends `{"do":"open","uri":"https://www.google.com/search?q=..."}` (the default browser) instead. Finding places is `{"do":"open","uri":"geo:0,0?q=coffee%20shops%20near%20me","pkg":"com.google.android.apps.maps"}`; only a request to be taken somewhere ("navigate to", "take me to") sends `google.navigation:q=`.

## Contacts (Mind ↔ Hands)

The people Bobby can text, call and email by name are the ones typed into `CONTACTS` plus the phone's address book, which only Hands can read (caps feature `contacts`, Android's READ_CONTACTS permission, granted on the settings screen).

| Request / field | What the Mind does with it | Without it |
|---|---|---|
| `{"type":"contacts","to":"hands","id":"m7"}` → `{"type":"contacts_result","re":"m7","ok":true,"contacts":[{"name":"Priya Shah","phone":"+14165550101","email":"priya@example.com"}]}` | Asked when Hands appears and again at a wake once the last answer is 10 minutes old. One entry per person with a number or an address: of several numbers the default, else a mobile, else the first, in E.164 when Android has it. Kept in memory only, never stored or logged. Shortcuts match and resolve names against all of it in code. The router is told only the names (never numbers or addresses) of people named in what the user said or in the recent conversation. | Hands doesn't list the feature: not asked; only `CONTACTS` is known. |
| `{"type":"contacts_result","re":"m7","ok":false,"error":"no_permission"}` | The address book is dropped; `CONTACTS` still works. | - |
| The watch stream | The hub replaces `contacts` with `count` in the copy it sends to watch clients. | - |

Every send and call is confirmed, whoever it is for. `CONTACTS` wins over an address-book entry with the same name.

## Teaching by showing (Mouth, Mind, Hands)

The user says they'll show Bobby something, does it on the phone, and says done; the Mind keeps it as a skill. How it works and how it was chosen: `mind/TEACHING.md`.

**Mouth → Mind**

| Message | Meaning |
|---|---|
| `{"type":"teach","action":"start","text":"add a new project; I'll type test test","heard":"hey tibby i'm going to show you how to..."}` | The voice model's `teach(action, text)` tool. The Mind tells Hands to observe. `heard` is the raw transcript; it is what the skill's slots are worked out from. |
| `{"type":"teach","action":"done","heard":"okay done"}` | The user is finished: the demo becomes a skill. |
| `{"type":"teach","action":"cancel"}` | Drop it. A `cancel` tool call while a demo is being watched does the same. |

The Mind also catches the same thing in a plain `request` or a v1 `heard` ("I'm going to show you how to…", "let me teach you…", then "done" / "that's it" / "stop", or "never mind"), and the router has a `teach` route, so no Mouth has to implement the tool. `voice_caps.tools` lists `teach` when it does. The Mind answers with `progress` lines: "Okay, show me. Say done when you're finished." (silent when the tool was used, since the voice model has said it), then "Got it. I've learned how to add a project. Next time, just tell me the project's name." No `sleep` is sent while a demo is being watched.

**Mind → Hands**

| Message | Meaning |
|---|---|
| `{"type":"observe","to":"hands","id":"m3","on":true}` | Start reporting what the user does. Reply `{"type":"observe_result","re":"m3","ok":true,"screen":{...}}` with the screen at that moment (a compact screen_result body; missing when Bobby's own app is in front). Observing stops by itself after 10 minutes. |
| `{"type":"observe","to":"hands","id":"m4","on":false}` | Stop. Typing still being collected and the last screen are sent first, then `{"type":"observe_result","re":"m4","ok":true,"count":14}`. |
| `act` `do:"launch"` with `"fresh":true` | Start the app at its first screen instead of resuming where it was left (`FLAG_ACTIVITY_CLEAR_TASK`). The Mind uses it only when a taught skill's first control isn't on screen. |

`caps_result.features` lists `observe` and `launch_fresh`. An older Hands doesn't answer `observe`; after 2.5 s the Mind says it can't watch on this phone.

**Hands → Mind, while observing:** `{"type":"observed","seq":N,"kind":...}`, in order.

| `kind` | Other fields | Meaning |
|---|---|---|
| `screen` | `screen` (compact screen_result body with `hash`) | A settled screen, read 200 ms after the last change (1 s at most while things keep moving). Sent when it differs from the last one sent, and always before an action that refers to it. |
| `tap`, `long_press` | `app`, `hash`, `node`, `at` | The user tapped. `hash` is the screen it happened on; `node` is that screen's node (`n`, `key`, `id`, `text`, ...), or what the event alone said with `"matched":false`. |
| `type` | `app`, `hash`, `node`, `text` | One frame per burst of typing into a field, sent when the user does something else or after 900 ms of quiet, with the field's final text. `hash` and `node` are from before the first keystroke. A password field sends `"password":true` and no `text`. |
| `scroll` | `app`, `hash`, `node`, `dir` | The first scroll of a burst. `dir` is the way the finger moved (`up` shows what is further down); missing when the app didn't say. |
| `key` | `app`, `hash`, `name` | `name:"enter"`: the keyboard's enter (search, go, next). Sent when focus leaves the field just typed in for something that isn't a field, within 10 s of the last keystroke, with no tap in between; `hash` is the screen it happened on. Added 2026-11-28; a Mind that doesn't know `key` ignores it and infers the enter itself. |

Never reported: anything in Bobby's own app or in the keyboard, and the Back/Home gestures (they produce no event). Also lost: a click in a sheet or dialog that closes with it (Android drops events of a window that is already gone); the Mind infers some of those from the screens (see `TEACHING.md`). Example:

```json
{"type":"observed","seq":4,"kind":"tap","app":"com.google.android.contacts","hash":"3ab3726050ba107b","at":1790000000000,
 "node":{"n":7,"desc":"Create contact","cls":"ImageButton","bounds":[870,1938,1017,2085],"tap":true,"id":"floating_action_button","key":"k60edfff6"}}
{"type":"observed","seq":8,"kind":"type","app":"com.google.android.contacts","hash":"2315e1adf6b22a11","at":1790000003000,
 "node":{"n":7,"cls":"EditText","bounds":[137,866,933,1020],"tap":true,"edit":true,"hint":"First name","key":"k74b38130"},"text":"Testy"}
```

## Watch

A lesson is published as a `task` ("Learning: add a new project", then "Learned: Add a project" with status `done`) and a `plan` whose steps are the learned steps. Otherwise unchanged. `plan` steps are now the task's sub-goals (`do` = sub-goal, `why` = its `done_when` description). `task` keeps `started`/`done`/`failed`/`cancelled`; a declined confirmation publishes `cancelled`.

## Contract questions for the lead

1. `open` for settings pages: the Mind sends `{"do":"open","action":"android.settings.WIFI_SETTINGS"}` with no `uri`. Please confirm Hands accepts a missing `uri` when `action` is given.
2. `id` targets: the Mind sends the node's full resource id as Hands reported it (`com.google.android.gm:id/send`). If Hands only matches the short form, say so.
3. Should `confirm_request` and `ask_request` also go to `watch`, so the dashboard shows "waiting for your OK"? (The Mind already publishes `task_update` to the Mouth only.)
4. `act_result.screen` is assumed to reset `n` validity the same way a `screen_result` does.
5. Teaching adds `teach` (Mouth → Mind), `observe` / `observe_result` / `observed` (Mind ↔ Hands) and `fresh` on `launch`. All three parts implement them on this branch; please fold them into the contract.
6. `type` gains `"mode":"append"` (Mind → Hands), so adding to a note doesn't wipe it. Mind and Hands implement it; please fold it into the contract.
7. Installed apps: Hands now answers `apps` with `apps_result`, including apps with no launcher icon (see "Installed apps" above); please fold it into the contract.
8. Also to fold in: `ask_closed` (Mind → Mouth), `screen_result.loading`, node `textBounds`, and `type`'s `protected` error with `held`.
