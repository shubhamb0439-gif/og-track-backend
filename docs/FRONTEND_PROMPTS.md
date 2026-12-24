# Frontend Prompts — hand these to your frontend session

Ready-to-paste prompts for frontend work that backs onto backend features already
built and verified in this repo. Each one is self-contained — paste the fenced block
into your frontend-repo session as-is.

---

## 1. Floating AIDA launcher + overlay-on-top-of-current-page

**Status: backend needs no changes — this is purely a frontend interaction pattern
change.** Today, `/:slug/aida` (and `/master-admin/aida`) work by hiding the main app
screen and showing a full-screen AIDA takeover — a destination, not a widget. This
prompt turns it into a persistent overlay layer instead (Intercom-style): a floating
button, an overlay panel that toggles without a page transition, and the URL updates
to `/aida` via `history.pushState` for shareability, without a real navigation.

```
Add a persistent floating AIDA launcher button, and change how the AIDA screen is
triggered so it overlays the current page instead of replacing it.

Logo: I'll provide the image separately — use it as the button's icon once given;
build the button now with a placeholder (a simple orb icon or the letter "A") so the
positioning/behavior can be reviewed before the final asset drops in.

Requirements:
1. A circular floating button, fixed position, bottom-right corner (e.g.
   `position: fixed; bottom: 24px; right: 24px; z-index` above everything else),
   visible on every logged-in screen for every employee — not just a specific page.
   If there's a shared "app shell" component/element that every logged-in screen
   renders inside of, add the button there once; if screens are fully independent
   divs with no shared wrapper, add the button as its own always-rendered element
   outside the screen-switching logic so it survives navigation between screens.
2. Clicking it must NOT navigate away from or unmount the current screen. It should
   open the existing AIDA chat overlay (if one already exists in this codebase, reuse
   it as-is — same chat history panel, orb, input box, etc.; if it doesn't exist for
   this app yet, build a full-screen or large-panel overlay using the SAME
   markup/behavior already built for masteradmin.html's `#aida-screen` /
   `showAidaScreen()` / `sendAidaMessage()` as a reference implementation to copy from).
3. Update the URL to end in `/aida` when opened (`history.pushState`, not a real
   navigation) so the state is shareable/bookmarkable, and restore the previous URL
   on close. Do not trigger a full page reload either direction.
4. If the user directly loads a URL ending in `/aida` (deep link), open the overlay
   automatically on load, on top of whatever the default/home screen is.
5. Closing the overlay (an X button, click-outside, or Escape) returns to the
   underlying page exactly as it was — nothing about the underlying page's state
   should reset just because AIDA was opened and closed.
6. Keep this only for tenant/employee logins for now — do not change master admin's
   existing AIDA entry point.
```

---

## 2. AIDA voice playback (ElevenLabs)

**Status: backend is built and verified** — `src/aida/voice/` (chunked, low-latency
TTS via ElevenLabs, delivered over the existing socket.io connection). See
`README.md`'s "Voice — streaming, personality, interruption" section for the full
backend design if you want the context; this prompt only needs the contract below.

```
Wire up AIDA voice playback using a new socket.io event, and enable the existing
disabled voice-mode toggle button.

1. Enable the voice-mode toggle in the AIDA chat UI (currently a disabled/stubbed
   button per the placeholder built earlier). When on, every POST to /chat should
   include `voice: true` in the request body.
2. On the same socket.io connection already used for other real-time events (the one
   already joined via `socket.emit('join', ...)`), listen for `aida:voice-chunk`
   events: `{ turnId, seq, isFinal, audioBase64, mimeType }`. Decode each
   `audioBase64` chunk and play it back in strict `seq` order using the Web Audio API
   (e.g. decode each chunk to an AudioBuffer and queue playback so chunk N+1 starts
   the instant chunk N finishes, with no gap or overlap) — do not wait for `isFinal`
   before starting playback, only use `isFinal` to know when to stop showing the
   "speaking" state.
3. Drive the existing `.aida-orb-speaking` CSS state (already stubbed) for the
   duration between the first chunk playing and the final chunk finishing.
4. Listen for `aida:voice-error` (`{ turnId, message }`) — on receipt, stop any
   "speaking" UI state for that turnId; the text reply (already delivered via the
   normal chat response) stays visible regardless — never hide or retract text
   because voice failed.
5. Bind incoming chunks to the correct chat bubble via `turnId` (returned in the
   `/chat` response alongside `reply`) so a second message sent before the first
   finishes speaking doesn't cross-play audio onto the wrong bubble.

Note: tenant clients receive a per-user event name instead of the plain one above —
`aida:voice-chunk:<userId>` / `aida:voice-error:<userId>` (since a tenant's socket
room is shared by every user at that company) — master admin gets the plain
`aida:voice-chunk` / `aida:voice-error` names shown above. Use whichever matches the
login type this screen is for.
```

---

## 3. Master admin dashboard overhaul

**Status: backend is built and verified** — `GET /api/masteradmin/dashboard/summary`
(see `README.md`'s "Master admin dashboard summary" section for the full field list).

```
Redesign master admin's main screen from its current bare add-company-form-and-list
layout into an actual dashboard, while keeping the existing company management
functionality (add/edit company, provision modules, pending users list) — this is an
addition/reorganization, not a removal of anything that currently works.

1. Call the new `GET /api/masteradmin/dashboard/summary` endpoint on load (same
   `authFetch`-style pattern already used for other masteradmin API calls) and render
   its data as a set of dashboard cards/sections above or alongside the existing
   company list:
   - Company counts (total / active / suspended) as stat tiles.
   - A simple trend chart (companies created per month, last 6-12 months).
   - Module adoption (which modules are enabled across the most companies) — a
     simple bar/ranked list is enough, this doesn't need to be elaborate.
   - Provisioning health (success/failed/pending counts, last 30 days) — make
     failures visually stand out (e.g. a warning color) since this is the one card
     that should prompt action.
   - Pending approvals count, linking to (or expanding into) the existing pending
     users list already on this page.
   - A "this month" summary card: new companies, new pending users, provisioning
     failures, all for the current calendar month.
2. Keep the existing light theme and color variables already defined in this file's
   `:root` block — this is a reorganization/expansion of the existing visual language,
   not a switch to dark mode (that's specific to the AIDA overlay elsewhere on this
   page, not the rest of the app).
3. Keep every existing piece of functionality reachable — add-company form,
   per-company module provisioning, pending-user approve/reject — either above the
   new dashboard cards or in a clearly-labeled section below them. Nothing that works
   today should become harder to find.
4. This is a real-data dashboard, not a static mockup — wire it to the actual
   endpoint response, and handle the loading/empty states reasonably (e.g. "no
   companies yet" rather than a blank card) rather than assuming data is always
   present.
```

---

## 4. Barge-in — spacebar interrupts AIDA mid-reply and starts listening

**Status: backend is built and verified** — `POST /aida/voice-cancel` (see
`README.md`'s "Interruption / barge-in" section). Verified live: cancelling a real
in-flight reply produced zero further audio chunks, even for a long multi-sentence
answer — and, per prompt 6 below, can now also abort the LLM call generating it.

```
Add a spacebar-triggered interrupt for AIDA's voice replies.

1. Listen for a spacebar keydown, but only when focus is NOT inside the text input
   box (check document.activeElement before acting) — otherwise this would hijack
   normal typing.
2. On trigger, while AIDA is currently speaking (audio is playing or chunks are still
   arriving for the current turnId):
   - Immediately stop local audio playback (clear/stop the Web Audio queue) — don't
     wait for a server round trip for this part, it must feel instant.
   - Call `POST /aida/voice-cancel` with `{ turnId }` for the turn that was just
     interrupted, so the backend stops synthesizing/sending anything more for it.
   - Immediately start a new voice recording — reuse the exact same function that
     already starts recording for the microphone button, don't duplicate that logic.
3. If spacebar is pressed while AIDA is NOT currently speaking, just start recording
   directly (same as clicking the mic button) — no cancel call needed since there's
   nothing to interrupt.

Note: this does not cancel AIDA's "thinking" — if you interrupt before any reply has
started arriving yet (still waiting on the very first chunk/filler), there's nothing
to stop yet; just start recording as in step 3. Also note: some replies now play a
short "thinking" filler clip before the real answer (tagged `filler: true` in the
`aida:voice-chunk` payload) — treat it the same as real audio for interrupt purposes
(stopping playback and cancelling mid-filler is fine and expected).
```

---

## 5. AIDA interface redesign — on hold

Not started. Waiting on you to provide the HTML file and implementation instructions.
The integration surface it needs to hook into either way: `POST /chat`, `GET /history`,
`DELETE /session`, `GET /tools` (all documented in `README.md`), plus the voice event
contract in prompt 2 above.

---

## 6. Real-time voice upgrade (streaming, personality, interruption) — ONE required fix

**Status: backend upgraded and verified — FRONTEND CHANGE REQUIRED: YES, one specific fix
(see below).** I originally wrote this section saying no frontend change was needed —
that was wrong, found from your own browser console log. Read the "REQUIRED FIX" block
first; the rest of this section is background/optional.

**REQUIRED FIX — paste this to your frontend session as-is:**

```
Fix a real bug in how the AIDA voice chat screen accepts incoming aida:voice-chunk
events, found from this exact console log pattern:

  [AIDA voice] chunk received  {turnId: 'voice_...', seq: -1, ..., currentTurn: null}
  [AIDA voice] dropped — turnId does not match the current turn
  [AIDA voice] chunk received  {turnId: 'voice_...', seq: 0, ..., currentTurn: null}
  [AIDA voice] dropped — turnId does not match the current turn
  ... (repeats for several more chunks) ...
  [AIDA voice] chunk received  {turnId: 'voice_...', seq: 8, ..., currentTurn: 'voice_...'}
  (finally accepted, seq 8 onward plays)

Root cause: `currentTurn` is currently only ever set from the POST /chat (or
/voice-input) HTTP response body's `turnId` field. AIDA's backend now streams audio
while the LLM is still generating text, so `aida:voice-chunk` events (and the filler
event, seq: -1) can legitimately arrive over the socket BEFORE that HTTP response ever
comes back — especially for a longer reply. Every chunk that arrives before the HTTP
response is currently being silently dropped, because `currentTurn` is still null at
that point and the code only accepts a chunk whose turnId matches it exactly.

Find wherever `currentTurn` is compared against an incoming chunk's `turnId` (the code
that logs "dropped — turnId does not match the current turn") and change the ADOPTION
rule: if `currentTurn` is currently null/unset (no turn is being tracked yet), ADOPT the
incoming chunk's turnId as the new `currentTurn` instead of dropping it — then continue
handling that chunk normally (play its audio, don't just adopt-and-discard it). Once
`currentTurn` is set, later chunks compared against a DIFFERENT turnId should still be
dropped exactly as today — that part of the logic is correct and is what makes barge-in
work; only the "reject because currentTurn happens to still be null" case needs to
become "adopt instead of reject."

Also make sure whatever code currently sets `currentTurn = turnId` from the HTTP
response body still runs — it becomes a harmless no-op re-assignment to the same value
once a chunk has already set it, and is still needed as a fallback for the case where
the HTTP response genuinely does arrive first (e.g. a very short reply).

Do not change anything else about chunk playback, ordering, or the barge-in/interrupt
logic — only this adoption rule.
```

**Why this matters**: this single bug was silently dropping BOTH real audio chunks for
any reply long enough that TTS starts before the LLM finishes, AND the filler line
(`seq: -1`) on every single turn — meaning it looked like "no filler ever plays" and "no
audio on long replies" were two separate bugs, when they were actually the same one, on
the frontend, not the backend. Short replies mostly hid it, since the HTTP response
usually still won that particular race for those.

---

The rest of this section (background, unchanged from the original write-up): none of the
above changes the wire contract prompt 2 already documented — `aida:voice-chunk`
(`{ turnId, seq, isFinal, audioBase64, mimeType }`), `aida:voice-error`
(`{ turnId, message }`), and `POST /aida/voice-cancel` (`{ turnId }`) are byte-for-byte
the same shape as before. The existing chunk-queue playback (played in strict `seq`
order, not waiting for `isFinal`) already handles this correctly once the fix above is
in — it just now receives chunks sooner and possibly more of them for a longer reply,
which it was already built to handle (multiple ordered chunks per turn) once they
aren't being dropped at the door.

Two *optional* enhancements this now makes possible, only worth doing if you want to
polish the barge-in experience further — skip entirely if the current spacebar-interrupt
behavior (prompt 4) already feels good enough:

```
Optional AIDA voice UX polish — only pursue this if the current barge-in (spacebar
interrupt, prompt 4 above) doesn't already feel responsive enough for real usage.

Context: previously, a turnId only became known to the frontend once the full chat
reply arrived (embedded in the same event as the first audio/filler chunk). AIDA's
backend now streams the reply and can start sending audio chunks for a turn WHILE the
LLM is still generating the rest of it — meaning the interrupt affordance could be made
available slightly earlier for a snappier feel, though the existing "AIDA is speaking"
state already covers the common case.

1. If there's any UI state that gates showing the "interrupt AIDA" affordance (e.g. a
   visible stop button, not just the spacebar shortcut) on the full chat response having
   returned, consider gating it on the FIRST `aida:voice-chunk` (or filler) event for a
   turnId instead — that event can now arrive noticeably earlier. Not required if the
   affordance is already keyed off "AIDA is speaking" audio state rather than the HTTP
   response.
2. The `/chat` and `/voice-input` JSON responses may now additionally include
   `interrupted: true` (the turn was cut short by a barge-in) or `degraded: true` (a
   transient LLM/TTS error occurred but AIDA still returned a partial/fallback reply).
   Both are purely additive — safe to ignore — but if you want, render a subtle
   indicator (e.g. a small "cut short" tag on that message bubble) when `interrupted` is
   present. Do not treat `degraded` as an error state — the reply is still valid and
   should display normally either way.

Do not change the core audio-chunk playback logic, the turnId-binding logic, or
anything else already built for prompt 2/4 above — none of that needs to change.
```

---

## 7. Instant local "thinking" sound on recording-stop (zero network latency)

**Status: backend built and verified — new static files + endpoint, frontend change
required.** Even with the backend's own filler mechanism (prompt 2/6) starting as early
as physically possible on the server side, it can never be truly instant — it still
needs the recording to finish uploading and the server to receive it first. The only way
to get a genuinely zero-latency "AIDA heard you and is thinking" reaction is to play a
short pre-recorded sound **locally, from a cached file, the instant recording stops** —
before the upload even begins.

New static endpoint: `GET /aida-fillers/manifest.json` (no auth — these are generic,
non-tenant audio clips) returns:
```json
{
  "thinking": [
    { "file": "thinking/0.mp3", "text": "[sighs] Ummmmm, let me check on that...", "bytes": 55633 },
    { "file": "thinking/1.mp3", "text": "Hmmm... one second...", "bytes": 28884 },
    { "file": "thinking/2.mp3", "text": "Okay, let me look into that...", "bytes": 32645 },
    ... 52 more (55 total) ...
  ],
  "acknowledgement": [ ... ], "surprise": [ ... ], "amusement": [ ... ], "empathy": [ ... ]
}
```
Each listed file is fetchable directly at `GET /aida-fillers/<file>` (e.g.
`/aida-fillers/thinking/0.mp3`), real MP3 audio, ready to play as-is. The full
`thinking` category is ~2MB total (55 short clips) — see the sizing note in step 1
below for when to fetch it.

```
Add instant, zero-latency local filler playback for AIDA voice input, using pre-recorded
audio files the backend now serves — no network call needed at the moment it plays.

1. Fetch GET /aida-fillers/manifest.json once and cache the response, then prefetch the
   audio files listed under the "thinking" category specifically (55 short clips, e.g.
   "Ummmmm, let me check on that...", "Hmmm... one second...") — these are the only ones
   relevant here, since at record-stop time AIDA doesn't know what the user said yet, so
   only a generic "thinking" reaction makes sense. The whole category is ~2MB, which is
   fine as a one-time app-load cost relying on normal browser HTTP caching for repeat
   visits, but if you'd rather avoid that upfront hit, fetch/cache it lazily the moment
   the user STARTS recording (mic press) rather than on app load — each file is small
   (20-55KB) and will finish downloading well within the time the user is still talking,
   so it's still ready the instant they stop. Either timing works; just don't defer the
   fetch until AFTER recording stops, or it defeats the point. Preloading them (e.g. via `Audio`
   objects with `preload="auto"`, or fetching as blobs up front) avoids any decode delay
   on first playback.
2. The INSTANT the user finishes speaking (spacebar release / stop-recording, whichever
   currently ends the recording and starts the upload to POST /voice-input), before
   that upload even starts: pick one of the cached "thinking" clips at random (avoid
   repeating the same one twice in a row) and play it immediately, locally — this must
   not wait on the recording upload, transcription, or anything server-side.
3. AIDA's backend ALSO still sends its own filler over the socket (the existing
   aida:voice-chunk event with filler: true) as a fallback/general-purpose mechanism —
   it's not being removed. To avoid hearing two overlapping "thinking" reactions back to
   back for the same turn, track whether a local filler already played for the turn
   currently in flight; if the incoming aida:voice-chunk event has filler: true AND a
   local filler already played for this turn, skip PLAYING that particular event's
   audio — but still process it normally for everything else (in particular, still
   adopt its turnId as the current turn if one isn't set yet, per the fix in prompt 6 —
   don't skip that part, only skip the audio playback for this one event).
4. Reset the "local filler already played" flag at the start of each new recording, so
   it's evaluated fresh per turn.

Do not change how real (non-filler) audio chunks are handled, the turnId adoption logic
from prompt 6, or the existing server-triggered filler mechanism itself — this is purely
additive, a faster reaction layered on top of what already exists.
```

---

## 8. Manufacturing Assembly — remove the single-vendor stock gate

**Status: backend fixed and verified — frontend change required.** The Create Assembly
screen's "Vendor Source" dropdown currently requires ONE vendor/lot to cover a
component's entire requirement, and flags the line unavailable if none does — even when
the item's total stock (summed across every lot: opening stock, PO A, PO B, ...) is more
than enough. This was never actually true on the backend: `POST /assemblies` has always
consumed stock FIFO across ALL lots for a component regardless of vendor, opening-stock
lots included. The bug was the frontend gating on the wrong signal.

Root cause, now fixed on the backend: `GET /api/:slug/manufacturing/boms/:id/vendor-check?quantity=N`
used to return `anyVendorSufficient` — true only if some SINGLE vendor's lots alone
covered the requirement. That field has been **removed**. Each line in the response now
looks like:
```json
{
  "componentItemId": "...", "componentName": "...",
  "required": 120, "totalAvailable": 150, "sufficient": true,
  "vendors": [
    { "vendorId": "v1", "vendorName": "Vendor A", "available": 80, "sufficient": false },
    { "vendorId": null, "vendorName": "Unassigned stock", "available": 40, "sufficient": false },
    { "vendorId": "v2", "vendorName": "Vendor B", "available": 30, "sufficient": false }
  ]
}
```
and the response now also has a top-level `canBuild` (= every line's `sufficient` is
true), matching the shape `GET /api/:slug/manufacturing/boms/:id/check?quantity=N`
already used.

```
Fix the Manufacturing Assembly screen's stock-availability check and remove the
single-vendor requirement — the backend already supports pooling stock across every
vendor/lot for a component, this was purely a frontend gating bug.

1. Find wherever the "Vendor Source" dropdown / per-component availability check lives
   (likely calls GET /api/:slug/manufacturing/boms/:id/vendor-check?quantity=N, and/or
   GET /api/:slug/manufacturing/boms/:id/check?quantity=N). Find the logic that reads
   `anyVendorSufficient` (or loops over `vendors` checking if any single one covers the
   requirement) to decide whether a component/line is "available" — that field no
   longer exists in the API response and must not be the basis for this decision.
2. Replace it with the line's own `sufficient` field (`totalAvailable >= required`,
   already computed server-side) — or equivalently use the `canBuild` field on the
   response as a whole. A component is available if the pooled total across all its
   lots covers the requirement, full stop; no single vendor/lot needs to cover it alone.
3. Remove the "Vendor Source" dropdown as a required selection. Replace it with a
   read-only summary of which vendors/lots will actually be drawn from — the `vendors`
   array (sorted by `available` descending) already tells you this; something like
   "Will draw from: Vendor A (80), Unassigned stock (40)" is enough. The user is not
   choosing anymore — consumption is automatic FIFO across lots (oldest first) — this
   is purely informational, similar in spirit to how the assembly detail page already
   shows a read-only "Source" column for completed builds.
4. When a line is genuinely insufficient (totalAvailable < required, i.e. `sufficient:
   false` / not in `canBuild`), keep showing it as unavailable/blocking — that part of
   the behavior was correct, only the false-positive case (enough pooled stock, no
   single vendor alone) needs to stop being flagged.

Do not change anything about how the actual build request (POST /assemblies) is called
or its request body — only the pre-build availability check and the Vendor Source UI.
```

---

## 9. Local instant filler still not firing on spacebar release — likely an autoplay/user-gesture bug

**Status: backend verified healthy (manifest, files, CORS, caching all correct) —
frontend bug, diagnosis needed.** Prompt 7 was applied (fetches the manifest, plays a
local file), but it's reportedly still not firing right when recording stops. The
leading cause: browsers only allow `audio.play()` without restriction when it's tied
closely enough to a real user gesture (a keyup counts) — and that link breaks if there's
ANY async gap between the gesture and the `.play()` call, including doing
`await fetch(...)` for the manifest INSIDE the keyup/stop-recording handler itself,
rather than ahead of time.

```
Local instant filler playback (built per an earlier prompt: fetch /aida-fillers/
manifest.json, play a cached "thinking" clip locally the instant recording stops) isn't
actually firing. Diagnose and fix.

1. Reproduce it and check the browser console at the exact moment recording stops.
   Look specifically for an error resembling:
     NotAllowedError: play() failed because the user didn't interact with the document first
   or any other rejected promise from an `.play()` call. This happens when too much
   async work (even a fast one) sits between the user gesture (keyup / stop-recording
   click) and the `.play()` call — browsers can decide the gesture no longer "counts."
2. If that's the error: make sure the manifest fetch and Audio object construction/
   preload happen AHEAD OF TIME — on app load, or at latest on mic-press (recording
   START, not stop) — not inside the same handler that calls `.play()`. At the moment
   recording actually stops, there should be ZERO `await`/async work between reading the
   already-cached Audio object and calling `.play()` on it synchronously.
3. If that's NOT the error (playback is being attempted with no console error, just
   silently not audible, or not being attempted at all): check whether the manifest
   fetch itself is failing or resolving after the fact — confirm in the Network tab that
   GET /aida-fillers/manifest.json succeeds (200, JSON body with a "thinking" array) well
   before the recording-stop event, and that the audio file URLs constructed from it
   (e.g. /aida-fillers/thinking/3.mp3) are correct and also fetched successfully.
4. Also confirm the flag from prompt 7 step 3/4 (suppressing the server's own filler
   once a local one played) isn't accidentally suppressing the LOCAL one too, or getting
   set before the local playback actually succeeded — if `.play()`'s promise rejected
   (case 1 above), that flag should NOT be set, since nothing actually played.

Report back what you find in the console/network tab if the fix in step 2 doesn't fully
resolve it — there may be more than one issue here.
```

---

## 10. "AIDA Job" panel — master admin, on the long-press-logo quick-action menu

**Status: backend built and verified — frontend change required, new UI.** Phase 1 of
AIDA's coding-agent capability (see `docs/AIDA_PHASE1_SELF_FIX_PLAN.md`) — AIDA can now
actually diagnose and fix real bugs in an authorized repo, push a branch, and open a real
GitHub PR for review. Nothing merges without a human clicking Approve. This is the panel
that surfaces that.

**Confirmed placement**: a new button, **"AIDA Job"**, added to the existing long-press-
the-center-logo quick-action menu on the master-admin AIDA page (the same menu that
already shows a few other action buttons there) — not a new page.

**Endpoints** (all master-admin auth, same pattern as every other masteradmin AIDA call):
```
GET  /api/masteradmin/aida/jobs?kind=dev_repo_fix&status=awaiting_approval&limit=20
     -> { jobs: [ { id, kind, status, payload, result, errorMessage, createdAt, updatedAt }, ... ] }
     kind/status/limit are all optional filters — omit any/all to get everything, most recent first.

GET  /api/masteradmin/aida/jobs/:id
     -> { job, events, ciStatus }
     - job.result for a dev_repo_fix job that found something to fix:
         { repo, task, agentSummary, changed: true, branch, prNumber, prUrl, toolLog }
       for a run that found nothing to fix (the common case — most weeks nothing's broken):
         { repo, task, agentSummary, changed: false, toolLog }
       job.status is one of: queued | running | awaiting_approval | approved | rejected | completed | failed
     - events: the full timeline, e.g. [{ event: "started" }, { event: "cloned" }, { event: "installed" },
       { event: "agent_started" }, { event: "agent_finished" }, { event: "pushed" }, { event: "pr_opened" },
       { event: "awaiting_approval" }, ...] — each with a createdAt and sometimes a detail object.
     - ciStatus: { state: "success"|"failure"|"pending"|"unknown", description } or null if there's no PR
       yet to check — fetched live from GitHub server-side, so you never need your own GitHub access here.

POST /api/masteradmin/aida/jobs/:id/approve  -> { job }   (merges the real PR)
POST /api/masteradmin/aida/jobs/:id/reject   -> { job }   (closes the real PR without merging)
     Both only valid while job.status === "awaiting_approval".
```

Also available, for triggering a fix on demand instead of waiting for the weekly run —
this already works today as a normal AIDA chat tool call (say something like "AIDA, look
into the attendance clock-out bug" to master admin's chat), no new endpoint needed for
that part.

Live updates: the existing `aida:job` socket event (same `masteradmin:<userId>` room
convention already used for other real-time AIDA events) fires on every status change —
listening for it is optional (polling `GET /jobs` on an interval works fine too), but
avoids needing to poll if you want it snappier.

```
Add an "AIDA Job" panel for master admin.

1. Add a new button labeled "AIDA Job" to the existing long-press-center-logo
   quick-action menu on the master-admin AIDA page, alongside whatever buttons are
   already there.
2. Clicking it opens a panel/modal that lists jobs via GET /api/masteradmin/aida/jobs
   (default to kind=dev_repo_fix, no status filter, so both pending-review and
   historical jobs show). For each job in the list show: a status badge, when it was
   created, and — if present — job.result.agentSummary as a one-line preview. Sort by
   newest first (the endpoint already returns them that way).
3. Clicking a job in the list opens its detail (GET /api/masteradmin/aida/jobs/:id):
   - The full agentSummary (plain language — this is meant to be read, not a raw diff).
   - If job.result.prUrl exists, a link that opens it in a new tab (the actual code
     review happens on GitHub — do not build a diff viewer here).
   - The ciStatus (success/failure/pending/unknown) as a colored badge — make failure
     stand out visually, since that's the case that should give a reviewer pause before
     approving.
   - If job.status === "awaiting_approval": Approve and Reject buttons, calling the
     corresponding POST endpoints. After either, refresh the job (or just optimistically
     update its status) and show a brief confirmation.
   - If job.status is anything else (completed/failed/rejected/running/queued), no
     Approve/Reject buttons — just show the current state. A "completed" job with
     result.changed === false means AIDA looked and found nothing to fix — display that
     as a normal, positive outcome, not as an error.
   - Optionally, the event timeline (the `events` array) as a simple chronological list
     — useful for seeing progress on a still-running job, not required for MVP.
4. Handle the empty state (no jobs yet) and loading states reasonably.

Do not build a custom diff viewer, do not add any direct GitHub API calls from the
frontend (the backend already proxies CI status), and do not change anything about the
existing chat UI — this is purely a new, additive panel.
```

---

## 11. "AIDA Job" panel — extend it for `create_module` jobs (Phase 2)

**Status: backend built — small extension to the existing panel from prompt 10, not a
new panel.** Phase 2 of AIDA's coding-agent capability
(`docs/AIDA_PHASE2_MODULE_BUILDER_PLAN.md`) lets master admin ask AIDA to build a whole
new module (e.g. "create me a module called Attendance: ..."). It reuses every endpoint
from prompt 10 — same job list, same detail call, same Approve/Reject buttons — just with
a new `kind`, `"create_module"`, whose `job.result` and `ciStatus` are shaped differently
because it involves TWO repos, not one.

**Two things need to change:**

1. **The job list should include `create_module` jobs, not just `dev_repo_fix`.** If your
   `GET /jobs` call currently hardcodes `?kind=dev_repo_fix`, either drop the `kind` filter
   entirely (shows every job kind, newest first) or fetch both kinds and merge — either is
   fine, this doesn't need to be a toggle/tab for v1.

2. **`job.result` and `ciStatus` have a different shape for `kind === "create_module"`:**
   ```
   job.result (once it has something to review):
     {
       moduleName, slug, agentSummary, changed: true,
       branch,
       backendRepo, frontendRepo,        // "owner/repo" strings
       backendPr:  { number, url } | null,   // null only if the agent made no backend changes
       frontendPr: { number, url } | null,   // null only if the agent made no frontend changes
       previewUrls: {
         backendUrl, frontendUrl,        // e.g. "http://localhost:4113"
         backendReady, frontendReady,    // booleans — false means it didn't come up within the timeout
       } | null,                          // null if booting the preview itself failed (rare)
       toolLog
     }
   // a run that found nothing to change: { moduleName, slug, agentSummary, changed: false, toolLog }

   ciStatus (only present/non-null for create_module once at least one PR exists):
     { backend: {state, description} | null, frontend: {state, description} | null }
   // null entry means that side had no changes/no PR to check — not a failure, don't show it as one.
   ```

3. **In the job detail view**, when `job.kind === "create_module"`:
   - Show both PR links (whichever of `backendPr`/`frontendPr` is non-null) instead of the
     single `prUrl` prompt 10 used for `dev_repo_fix` — label them "Backend PR" / "Frontend
     PR".
   - Show both CI badges from `ciStatus.backend`/`ciStatus.frontend` the same way prompt
     10 showed one, skipping any side that's `null`.
   - **New**: if `previewUrls` is present, show a prominent "Open Live Preview" button/link
     using `previewUrls.frontendUrl` (that's the actual app UI to click through — the
     backend URL is just its API, not meant to be opened directly). If
     `previewUrls.frontendReady === false`, show a small note ("still starting up, try
     again in a moment") instead of hiding the link — it may just need a few more seconds.
   - Approve/Reject buttons work exactly as prompt 10 already built them — same two
     endpoints, no change needed there; the backend now merges/closes both PRs and tears
     down the preview internally.
   - Everything else (status badges, agentSummary display, event timeline, empty/loading
     states) is unchanged from prompt 10.

Do not build anything new for triggering this — "AIDA, create me a module called X with
these features: ..." already works today as a normal chat message to master admin's chat,
same as prompt 10's on-demand trigger note.

**One more small fix, applies to prompt 10's panel too, not just this one**: a job that
fails before producing any `job.result` (e.g. npm install failing in the sandbox) has a
real `job.errorMessage` string, but the panel currently only ever displays
`job.result.agentSummary` — so a job like this shows "No summary yet" with literally no
way to see what actually went wrong. Fix: when `job.status === "failed"` and there's no
`job.result.agentSummary` to show, display `job.errorMessage` instead (plain text, it can
be long — a raw stack/log excerpt — so don't truncate it, just let it wrap/scroll).

---

## 12. Birthday / work-anniversary tracking — registration field + popups

**Status: backend built (PR open, pending approval) — frontend change required, new UI.**
Employees can now have a date of birth and a joining date on file; once merged, the app
should surface that as a fun, low-key celebration — not gate anything behind it.

**Endpoints** (live once the backend PR merges):
```
POST /api/:slug/users/register
  Body now optionally accepts: dateOfBirth ("YYYY-MM-DD" string). Everything else about
  this endpoint is unchanged. joining_date is stamped automatically server-side — nothing
  to send for that.

GET /api/:slug/users/today-celebrations
  -> [ { userId, name, type: "birthday" | "anniversary", yearsCount }, ... ]
  yearsCount is only meaningful (and present) for type "anniversary" — years since joining.
  Empty array on a normal day with nothing to celebrate. No special auth beyond the normal
  logged-in request — every user in the company can see this.

PATCH /api/:slug/users/me/dob
  Body: { dateOfBirth: "YYYY-MM-DD" }
  Sets the CURRENTLY LOGGED IN user's own date_of_birth (validated server-side: must be a
  real date, not in the future). Uses the same auth as any other authenticated request.

Note: the existing GET /api/:slug/users (or wherever the frontend already reads the logged-
in user's own row) will include date_of_birth/joining_date automatically once the backend
PR merges — no new endpoint needed just to check whether the current user already has a
DOB on file.
```

```
Add birthday/work-anniversary tracking to the frontend.

1. Registration form: add an optional "Date of Birth" date picker. If filled in, include it
   in the POST /register body as dateOfBirth ("YYYY-MM-DD"); if left blank, omit it — it's
   optional at registration time (people can fill it in later via step 3 below).

2. On login/page load, once per day per user (track "already shown today" in localStorage,
   keyed by today's date + the user's id, so it doesn't repeat on every navigation — just
   once when they first open the app that day), call GET /api/:slug/users/today-celebrations.
   If it returns any entries:
   - For each "birthday" entry: show a celebratory popup/toast visible to everyone in the
     company — something like "🎉 Today is <name>'s birthday! Wish them well."
   - For each "anniversary" entry: similar, e.g. "🎊 Today marks <name>'s <yearsCount>-year
     work anniversary!"
   - If there are multiple entries the same day, show all of them (stacked toasts, or one
     combined popup listing everyone) — don't just show the first and drop the rest.

3. If the currently logged-in user has no date_of_birth on file (check their own user row,
   per the note above), show a one-time popup (once per session is fine, or track
   "dismissed" in localStorage if you want it less naggy) asking them to enter their date of
   birth, saving it via PATCH /api/:slug/users/me/dob. Let them dismiss/skip it — this
   should never block using the app.

Keep this purely additive — don't change any existing registration/login behavior beyond
what's described here.

---

## 13. Point preview deployments at the preview backend, not production

**Frontend setup checklist (do this before the code change below) — no slot or publish
profile to create here, this is Azure Static Web Apps, which manages per-PR preview
environments itself once connected:**
1. Look for `.github/workflows/azure-static-web-apps-<something>.yml` in this repo — Azure
   auto-generated it (with its own auto-created secret) when the Static Web App was first
   linked to this repo. If it's missing entirely, the SWA was never connected via GitHub
   Actions and that's a bigger gap than this prompt covers.
2. Open it and check for a `staging_environment_policy: Disabled` line — remove it or set
   to `Enabled` (Enabled is the default when the line is absent).
3. Confirm which branch(es) its `pull_request:` trigger watches — matches whatever branch
   you'll actually target when opening PRs.
4. Test empirically: open any small test PR against that branch and confirm Azure's bot
   comments a live preview link within a couple minutes, before relying on it.

**Status: backend piece built (a "preview" deployment slot + a workflow that auto-deploys
every non-main branch to it, so any in-progress branch gets a real, live URL without
merging first). This prompt is the one frontend piece needed to make that actually useful
end-to-end** — right now, whatever decides which backend API base URL to call only knows
about two cases (localhost → dev API, anything else → the hardcoded production API URL),
so even once the frontend itself has a live preview URL (Azure Static Web Apps' built-in
per-PR preview environments), it would still silently call the PRODUCTION backend, not the
preview one — meaning a preview of a frontend+backend change together isn't actually
testing the backend change at all.

I don't have visibility into this repo (standing rule — I never read/edit the frontend), so
find this yourself first: search for wherever the API base URL is currently decided —
likely a single small function/const near the top of a config file or index.html, something
like `location.hostname === 'localhost' ? 'http://localhost:3000' : 'https://<prod-host>'`.
Read whatever you find before changing it; the exact current shape may differ from this
guess.

Add a third case: when `location.hostname` is neither `localhost` NOR the known production
hostname/custom domain, treat it as a preview environment (Azure Static Web Apps' per-PR
preview URLs look like `https://<some-hash>.<region>.azurestaticapps.net`, distinct from
the production custom domain) and point the API base URL at the backend's preview slot
instead. The preview slot's exact URL will show in the Azure Portal once it's created
(App Service → Deployment slots → preview) — something like
`https://og-track-backend-preview.azurewebsites.net` or with a region/hash suffix matching
production's own hostname pattern; use whatever the Portal actually shows, don't guess it.

If there's ever a need to preview a frontend change ALONE without a matching backend change
(most cases), falling back to the regular production backend for a preview build is
perfectly fine — only add the preview-backend branch, don't try to guess the "right" one
API-call-by-API-call.

Keep this to just the API-base-URL decision — don't touch the localhost/production cases
that already work.

---

## 14. Forgot password / reset password

**Status: backend built, needs Azure email setup to actually send (see chat) — frontend
change required, new UI.**

**Endpoints:**
```
POST /api/:slug/users/forgot-password
  Body: { email }
  Always returns { success: true, message: "..." } — even if the email doesn't exist, isn't
  approved yet, or the send itself failed. Never treat a different response shape as meaning
  "this email exists" — there isn't one, by design (prevents account enumeration). Show the
  returned `message` as-is.

POST /api/:slug/users/reset-password
  Body: { token, newPassword }
  token comes from the emailed link's query string. newPassword must be at least 8
  characters (server-enforced; validate client-side too for a faster error). On success:
  { success: true }. On an invalid/expired token: 400 { error: "..." } — show that error and
  let them request a new link (the token is single-use and expires after 1 hour either way).
```

```
Add a forgot-password flow to the frontend.

1. Login page: add a "Forgot password?" link/button. Clicking it shows a simple form (an
   email input) — either a modal or a separate view, match whatever pattern this app already
   uses for that kind of small auxiliary form. On submit, POST /forgot-password with the
   entered email, then show the returned `message` (a generic, non-committal confirmation —
   don't add your own "email sent!" wording, use exactly what the backend returns) and let
   them dismiss back to login.

2. New route/page: /reset-password — reads `token` and `company` from the URL query string
   (the emailed link is `<frontend-base-url>/reset-password?token=...&company=<slug>`).
   Show a form with a new-password input (+ confirm-password input, checked to match
   client-side) and a submit button. On submit, POST /api/<company-from-query>/users/reset-password
   with { token, newPassword }. On success, show a confirmation and a link/button back to
   login. On error (invalid/expired token), show the error message and a link back to the
   login page's "Forgot password?" flow so they can request a fresh one — don't let them
   resubmit the same dead token.

3. If `token` or `company` is missing from the URL entirely (someone navigated to
   /reset-password directly), show a plain "invalid reset link" state instead of rendering
   the form — don't call the endpoint with empty/missing values.

Keep this purely additive — don't change any existing login/registration behavior beyond
adding the "Forgot password?" entry point described in step 1.
```

---

## 15. Sitara Bespoke module bundle (dashboard, people, stocks, orders)

**Status: backend built (Phase 1 manual data entry + Phase 2 BigCommerce order sync are both
in; Razorpay reconciliation is still a later phase) — frontend change required, new company
checkbox + 4 new screens.**

**1. Company-creation form (master admin)**: add a single checkbox — **"Sitara Bespoke"** —
that, when ticked, sets all 4 of these module keys in `enabled_modules` at once (don't add 4
separate checkboxes, one toggle does all 4): `sitara_dashboard`, `sitara_people`,
`sitara_stocks`, `sitara_orders`. This is purely a convenience grouping — under the hood
they're just normal entries in the same `enabled_modules` array every other module checkbox
already writes to.

**Endpoints** (all under `/api/:slug/sitara`, gated by any of the 4 module keys above):
```
GET  /weavers  |  POST /weavers  |  PATCH /weavers/:id  |  DELETE /weavers/:id
  Weaver: { id, name, contactName, phone, email, notes }. POST body: { name, contactName?,
  phone?, email?, notes? } — name is the only required field.

GET  /vendors  |  POST /vendors  |  PATCH /vendors/:id  |  DELETE /vendors/:id
  Same shape as weavers (separate list — a vendor and a weaver are different people/roles).

GET  /customers  |  POST /customers  |  PATCH /customers/:id  |  DELETE /customers/:id
  Customer: { id, name, phone, email, source, city, bigcommerceCustomerId, notes }. source is
  one of "bigcommerce" | "whatsapp" | "instagram" | "manual" — POST body needs a source
  dropdown with exactly these 4 options (defaults to "manual" if omitted). city is the
  customer's location (populated automatically from BigCommerce's billing address for synced
  orders; optional free-text field for manually-added customers). Real BigCommerce customers
  now get created automatically by the order webhook — this endpoint is for manually adding a
  customer yourself (e.g. a WhatsApp/Instagram DM sale).

GET  /products  |  POST /products  |  PATCH /products/:id  |  DELETE /products/:id
  Product (a saree, the inventory item): { id, name, sku, vendorId, weaverId, stock, unit,
  bigcommerceProductId, notes }. POST body: { name, sku?, vendorId?, weaverId?, stock?, unit?,
  notes? } — vendorId/weaverId are dropdowns sourced from GET /vendors and GET /weavers.

GET  /purchase-orders  |  GET /purchase-orders/:id (includes items)
POST /purchase-orders
  Body: { vendorId, orderDate?, notes?, items: [{ productId, quantity, unitPrice }] }
  This is the "manual Add Purchase" button — every purchase order is created this way (there's
  no auto-generated path yet). vendorId is a dropdown from GET /vendors; each item's productId
  is a dropdown from GET /products.
PATCH /purchase-orders/:id — body: { status? ('pending'|'partial'|'received'|'cancelled'), notes? }
DELETE /purchase-orders/:id

GET  /orders  (optional query: ?status=... or ?source=bigcommerce|manual)
  Order objects now include `customerName` and `customerCity` (flat fields, not nested under
  a `customer` object) — populated automatically for BigCommerce-synced orders, null when
  there's no linked customer (a rare case: an order synced before the guest-checkout fix, or
  a manual order with no customerId given). Use these directly — no separate GET /customers
  lookup needed to show a name on an order.
GET  /orders/:id (includes items, same customerName/customerCity fields)
POST /orders
  Body: { customerId?, status?, notes?, items: [{ productId?, productName, quantity, unitPrice }] }
  Manual order entry (a GPay/DM sale) — always creates source:"manual". BigCommerce orders now
  arrive automatically via a webhook (source:"bigcommerce") — this endpoint never creates those.
PATCH /orders/:id/status — body: { status }. Valid values mirror BigCommerce's own order
  statuses: "incomplete", "pending", "awaiting_payment", "awaiting_fulfillment",
  "awaiting_shipment", "awaiting_pickup", "partially_shipped", "shipped", "completed",
  "cancelled", "declined", "refunded", "partially_refunded", "disputed",
  "manual_verification_required", "verified". This is THE status-change action for every order
  regardless of source — use the same control/button for both BigCommerce-sourced and manual
  orders. Response includes `bigcommerceSyncError` (string or null) — if non-null, the local
  status change still succeeded but pushing it back to BigCommerce failed; show this as a
  dismissible warning next to the (already-updated) status, don't block on it or roll anything back.

GET  /dashboard
  -> { recentSales: [...orders], totalSales, totalSalesThisMonth, orderCount, totalExpenses,
       stockOnHand, pendingOrderCount, topProducts, topRegions }
  totalExpenses is currently always 0 (no expense-tracking source exists yet) — show it as-is,
  don't hide the field. recentSales entries include customerName/customerCity same as GET /orders.
  topProducts is an array (up to 10) of { productName, totalQuantity, totalRevenue }, sorted by
  totalQuantity descending — the best-sellers list.
  topRegions is an array (up to 10) of { city, orderCount, revenue }, sorted by revenue
  descending — orders grouped by the customer's city (from BigCommerce billing address).
  Orders with no linked customer or no city on file are excluded rather than lumped into an
  "unknown" bucket. Show both as simple ranked tables/lists on the dashboard.
```

```
Add the Sitara Bespoke module bundle to the frontend: the company-creation checkbox (step 1
above) plus 4 new screens, all under a "Sitara Bespoke" section in the sidebar (only visible
when at least one of the 4 module keys is enabled for the company, same pattern every other
module's sidebar entry already follows).

1. Sitara Drapes Dashboard — a stat-tile row (recent sales, total sales, total sales this
   month, number of orders, total expenses, stock in hand, pending orders) fed from
   GET /dashboard, plus a simple recent-orders list below it (from the same response's
   `recentSales`).

2. People — one screen with 3 tabs/sub-sections: Weavers, Vendors, Customers. Each is a
   simple list + add/edit/delete form (name required, the rest optional) — Weavers and
   Vendors are identical in shape, Customers additionally has the 4-option source dropdown
   described above.

3. Stocks — one screen with 2 tabs: Inventory (the Products list — name, sku, vendor, weaver,
   stock, unit, with add/edit/delete) and Purchases (purchase order list with a prominent
   "Add Purchase" button opening the vendor + line-items form described in POST
   /purchase-orders above; clicking a PO shows its items).

4. Orders — a list (filterable by status and by source) showing order number, customer,
   status, total, and how long it's been in the current status (compute client-side from
   `statusChangedAt` — no need to wait for a backend "days stale" field). Each row/detail view
   needs a status-change control (dropdown or buttons) calling PATCH /orders/:id/status, and a
   manual "Add Order" button for the GPay/DM case (POST /orders above).

Keep this additive — don't touch any existing module's screens or the company-creation form
beyond adding the one new checkbox.

---

## 16. Sitara Bespoke follow-up — dashboard analytics, customer info on orders

**Status: backend built — updates to the screens from Prompt 15, not new screens.**

**Endpoints** (both already exist from Prompt 15 — these are field additions to their responses):
```
GET  /orders  (and GET /orders/:id, and recentSales inside GET /dashboard)
  Order objects now also include: customerName, customerCity (flat fields, not nested under
  a customer object) — populated automatically for BigCommerce-synced orders. Both are null
  when there's no linked customer (rare: an order synced before a fix, or a manual order with
  no customerId given). Use these directly instead of cross-referencing GET /customers.

PATCH /orders/:id/status
  Valid status values are now the full BigCommerce list, not the shorter one from Prompt 15:
  "incomplete", "pending", "awaiting_payment", "awaiting_fulfillment", "awaiting_shipment",
  "awaiting_pickup", "partially_shipped", "shipped", "completed", "cancelled", "declined",
  "refunded", "partially_refunded", "disputed", "manual_verification_required", "verified".
  If your status dropdown/control only has the original 7 values, update it to this full list.

GET  /dashboard
  Now also returns: topProducts, topRegions.
  topProducts: array (up to 10) of { productName, totalQuantity, totalRevenue }, sorted by
  totalQuantity descending — the best-sellers list.
  topRegions: array (up to 10) of { city, orderCount, revenue }, sorted by revenue descending
  — orders grouped by the customer's city. Orders with no linked customer or no city on file
  are excluded rather than lumped into an "unknown" bucket.

GET  /customers  |  POST /customers  |  PATCH /customers/:id
  Customer objects now also include: city (nullable — populated automatically from
  BigCommerce's billing address for synced customers; a plain optional text field for
  manually-added ones).
```

```
Update the Sitara Bespoke screens built from Prompt 15 — no new screens, just these changes:

1. Orders (list + detail): show the new customerName/customerCity fields directly on each
   order — remove any client-side lookup against GET /customers you may have built to get a
   name, it's no longer needed.

2. Orders: update the status dropdown/control to the full 16-value list above, if it only has
   the original 7.

3. Orders: after PATCH /orders/:id/status, if the response's bigcommerceSyncError is non-null,
   show it as a small dismissible warning next to the (already-updated) status — the status
   change itself still succeeded, this only means the push back to BigCommerce failed.

4. Dashboard: add two new sections — "Top Products" (topProducts, ranked list/table) and "Top
   Regions" (topRegions, ranked list/table) — same simple stat-tile/list style as the existing
   dashboard sections.

5. Customers screen: optionally show the new city field per customer (not required for
   anything else to function).

Keep this additive — don't change anything about the screens beyond what's listed above.
```

---

## 17. Sitara Bespoke — live updates without refreshing

**Status: no backend change needed — every write already emits a socket event, same room
(`io.to(company.slug)`) your other modules already use. This is purely wiring the Sitara
screens up to listen, the same way your other modules' screens presumably already do.**

**Events already emitted** (payload is the same shape `GET`/`POST`/`PATCH` for that resource
already returns):
```
sitara:weaver_created / sitara:weaver_updated / sitara:weaver_deleted   (deleted payload: { id })
sitara:vendor_created / sitara:vendor_updated / sitara:vendor_deleted   (deleted payload: { id })
sitara:customer_created / sitara:customer_updated / sitara:customer_deleted (deleted payload: { id })
sitara:product_created / sitara:product_updated / sitara:product_deleted (deleted payload: { id })
sitara:po_created / sitara:po_updated / sitara:po_deleted (purchase orders; deleted payload: { id })
sitara:order_created / sitara:order_updated
```

```
Wire the Sitara Bespoke screens (Dashboard, People, Stocks, Orders) up to the same socket.io
room every other module's screens already join for this company. Look at how an existing
screen (e.g. Sales or CRM) subscribes to its own events and updates its local state/re-fetches
— apply the exact same pattern here for the sitara:* events listed above, so:

- Weavers/Vendors/Customers/Products lists update live on create/update/delete.
- Purchase orders list updates live on create/update/delete.
- Orders list/detail updates live on create/update (there's no order-delete event — orders
  aren't deletable through the UI).
- Dashboard numbers (totals, recent orders, top products/regions) refresh when an order or
  product event comes in — either by re-fetching GET /dashboard on the relevant events, or by
  patching state locally if that's the pattern already used elsewhere.

Don't change how any other module's real-time updates work — this is only adding the missing
Sitara subscriptions.
```

---

## 18. Sitara Bespoke — Razorpay reconciliation section

**Status: backend built (webhook + backfill both in place) — needs a real payment run through
before the matching logic is fully verified (see chat) — frontend change required, new section.**

**Endpoint:**
```
GET  /razorpay-payments
  -> [ { id, razorpayPaymentId, amount, status, orderId, matched, orderNumber, customerName,
         customerEmail, capturedAt, createdAt }, ... ]
  Every known Razorpay payment, newest first. `matched` is true when it's been linked to a
  real sitara_orders row (matching is done by customer email/phone + amount, not a direct
  order reference — Razorpay itself doesn't carry one). When matched: orderNumber/
  customerName/customerEmail are populated. When NOT matched (matched: false, those three
  null) — that's the actual "did we miss a sale" signal: a real payment came through Razorpay
  with no corresponding order in the system.
```

```
Add a new "Razorpay" section to Sitara Bespoke (sidebar, alongside Dashboard/People/Stocks/
Orders), fed from GET /razorpay-payments.

Show it as a list/table: payment id, amount, status, captured date, and a clear visual
distinction between matched and unmatched rows — e.g. matched rows show the linked order
number + customer name; unmatched rows show something like "⚠ No matching order found" in a
warning color, since these are the ones that actually need someone to look into (a real
payment with nothing recorded against it — possibly a manual/DM sale that was paid via this
same Razorpay account but never entered into Sitara Bespoke, or a sync gap).

Sort or filter so unmatched payments are easy to find (e.g. a "Show unmatched only" toggle,
or just sort unmatched-first) — that's the primary reason this section exists.

Keep this additive — a new section, not a change to any existing screen.
```

---

## 19. Sitara Bespoke — logic change: purchase orders now use Weavers, Razorpay/Orders regrouped under a new "Business" section with Expenses

**Status: backend built — this changes the meaning of an existing field (Purchases) and asks
for a sidebar regroup, not just new additive screens. Read carefully before implementing.**

**Why:** stock purchases are made from weavers (who supply the sarees), not vendors. Vendors
are for unrelated business expenses — electricity, rent, anything else — which is a brand new
feature. Since Orders and Razorpay are both "money coming in/reconciliation" concerns and
Expenses is "money going out", all three now live together under one new **"Business"**
sidebar section, replacing the standalone "Orders" and "Razorpay" entries from Prompts 15/18.

**1. Breaking field change — Purchases (Stocks section, from Prompt 15 #3):**
The "Add Purchase" form and purchase-order list now use a **Weaver** dropdown (from
GET /weavers), not a Vendor dropdown.
```
POST /purchase-orders
  Body: { weaverId, orderDate?, notes?, items: [{ productId, quantity, unitPrice }] }
  (was `vendorId` — rename the field and swap the dropdown's data source to GET /weavers)

GET /purchase-orders  |  GET /purchase-orders/:id
  Purchase order objects now have `weaverId` instead of `vendorId` — show the weaver's name
  (looked up from GET /weavers) wherever the vendor name used to be shown.
```
Vendors are unaffected everywhere else (People section, Prompt 15 #2 — unchanged) — they're
just no longer used for purchases.

**2. New: Expenses**
```
GET  /expenses  |  POST /expenses  |  PATCH /expenses/:id  |  DELETE /expenses/:id
  Expense: { id, vendorId, category, description, amount, expenseDate, createdBy, createdAt,
             updatedAt }.
  POST body: { vendorId, category, description?, amount, expenseDate? }
    - vendorId: dropdown from GET /vendors (required)
    - category: free-text field, NOT a fixed dropdown — e.g. "Electricity", "Rent", "Repairs",
      whatever the user types (placeholder examples are fine, but don't restrict input)
    - description: optional free-text notes
    - amount: required number
    - expenseDate: optional, defaults to today if omitted
  Real-time: sitara:expense_created / sitara:expense_updated / sitara:expense_deleted socket
  events on the company room, same pattern as every other Sitara real-time event from Prompt 17.
```

**3. Sidebar regroup — new "Business" section:**
Replace the standalone "Orders" (Prompt 15 #4) and "Razorpay" (Prompt 18) sidebar entries with
one **"Business"** section containing three tabs:
- **Orders** — exactly the screen from Prompt 15 #4 (no endpoint changes), just moved here.
- **Razorpay** — exactly the screen from Prompt 18 (no endpoint changes), just moved here.
- **Expenses** — new tab: a list (sortable/filterable by date or category) + add/edit/delete
  form per the Expenses endpoints above. Show vendor name (looked up from GET /vendors), not
  just the raw ID.

Final sidebar shape for Sitara Bespoke: Dashboard, People, Stocks, **Business** (Orders /
Razorpay / Expenses tabs). Dashboard's `totalExpenses` stat (Prompt 15, currently hardcoded to
0) can now be wired to a real sum of GET /expenses amounts if convenient, but that's optional —
not a backend contract change either way.

---

## 20. BUG — sidebar shows modules a custom role doesn't have permission for

**Status: backend needs no changes — confirmed via direct DB inspection that this is a
frontend nav-filtering bug, not a data/config problem. Affects every company using custom
roles, not just Sitara — found there by accident.**

**Repro (real data):** A custom role named "Sitara drapes users" has
`permissions: ["attendance","messages"]` (confirmed straight from the `custom_roles` table —
GET `/api/:slug/roles` returns the same thing: `[{ id, name, permissions: [...] }, ...]`). A
user assigned that role (their `role` field holds the custom role's `id`, e.g. `"r17888..."`,
not a builtin string like `"superadmin"`) still sees **both** "Dashboard" and "Sitara Bespoke"
in the sidebar — neither of which is in that role's permissions list at all.

**Root cause:** the backend has no per-route permission enforcement tied to
`custom_roles.permissions` — it only gates by the company's `enabled_modules` (via
`requireModule`), which is intentional (module gating is a company-wide setting; permission
scoping within that is meant to be handled by the frontend UI only, for know-your-nav /
UX purposes). So the sidebar must currently be computing visible nav items from
`enabled_modules` alone, ignoring the logged-in user's own role's permission list.

**Fix:** wherever the sidebar decides which nav items to render, it needs to intersect two
things, not just check `enabled_modules`:
1. The company's `enabled_modules` (already being checked, keep this).
2. The current user's own permission set:
   - If `user.role === 'superadmin'` (or whatever the builtin top role's exact value is), skip
     this check entirely — superadmins should always see everything enabled_modules allows.
   - Otherwise, `user.role` is a custom role's `id` — look it up via GET `/api/:slug/roles`
     (fetch once, e.g. on login/app-load, and cache in whatever global user/auth state already
     holds the logged-in user) to get that role's `permissions` array, and only show a nav item
     if its module key is in BOTH `enabled_modules` AND that role's `permissions`.

Test with the exact repro above: log in as a non-superadmin user whose custom role only has
`["attendance","messages"]` — after the fix, only Attendance, History, and Messages should
appear in the sidebar, nothing else, regardless of what the company has enabled overall.

---

## 21. CAJO Inventory — Purchases form changes + Traceability for purchased serial-tracked items

**Status: backend built — three separate changes to the existing Inventory/Purchases and
Traceability screens (CAJO tenant, `inventory` + `manufacturing` modules). Not additive-only —
item #1 is a pure layout change, item #2 exposes an already-existing field, item #3 exposes a
new field, item #4 is a new data source for the Traceability page.**

**1. Make Purchase / Edit Purchase — move "Vendor Code" up (pure layout change, no API change):**
"Vendor Code" (the per-item field, `vendorItemCode` on each line — search-by-item, Quantity,
Lead Time, Unit Cost, Freight, Import Charges row) should visually move up within the item
card so it appears near the top of that card, above the other per-item fields. This is a
design/layout instruction only — the field itself is unchanged (still per line item, still the
same `vendorItemCode` field on `POST/PATCH .../purchases/:id/items/:lineId`), just repositioned.
Do not remove it or change what it does — only where it sits in the card.

**2. Make Purchase / Edit Purchase — add "Invoice Number" to the top/header section:**
`inv_purchases` already has an `invoiceNumber` field (`GET/POST/PATCH /api/:slug/inventory/purchases`
already read/write it — it just wasn't exposed in these two forms before now, only used
internally at receiving time). Add an "Invoice Number" text input to the top header section of
both the Make Purchase form (alongside Vendor / PO Number / Purchase Date) and the Edit
Purchase form, wired to the existing `invoiceNumber` field — no new endpoint needed.

**3. Edit Purchase — add "Receive Date":**
Add a "Receive Date" field to the Edit Purchase form's header section (alongside Purchase Date
/ PO Number / Vendor), marking the actual date of delivery. This uses `receivedDate` on
`PATCH /api/:slug/inventory/purchases/:id` (newly writable — it was already readable/auto-set
at receiving time, now the Edit form can override it to the real delivery date).

**4. Traceability page — show purchased serial-tracked items too, not just manufactured ones:**
```
GET  /api/:slug/inventory/serial-units
  -> [ { itemId, itemName, units: [{ id, itemId, lotId, purchaseItemId, unitNumber,
         serialNumber, createdAt }, ...] }, ... ]
  One group per item that has at least one received unit awaiting/holding a serial number.
  Units are auto-created (serialNumber: null) whenever a purchase line for a serial_tracked
  item (inv_items.serialTracked) is received via /purchases/:id/receive or /receive-lines —
  no separate "mark as traceable" action needed, it's automatic based on that item flag.

PATCH /api/:slug/inventory/serial-units/:unitId — body: { serialNumber }
  Assigns/updates one unit's serial number. Same conflict behavior as Manufacturing's existing
  serial assignment (400 if that serial is already used anywhere — checked across both
  purchased AND manufactured units).
  Real-time: inv:serial_unit_updated socket event on the company room.
```
The Traceability page currently only shows manufactured assembly groups (e.g. "PACE R" / "PACE
L", from `GET /manufacturing/assemblies` + units). Add the groups from `GET /serial-units`
alongside them, in the same visual style (item name header, a table of Unit # / Serial Number
input / Save button per row) — these don't have a "BOM: X → X" subtitle since they were
purchased, not built, so just omit that subtitle for this kind of group. This is what makes a
serial-tracked item received via a plain Purchase Order (never manufactured) actually get a
place to assign its serial number, which today it doesn't have anywhere.

---

## 22. Sitara Bespoke — customer address, search/filter, and stale-order highlighting

**Status: backend built for 3 of the 4 asks below. The 4th (site visits on the dashboard) is
blocked — see the note at the end, needs your input before it can be built at all.**

**1. Customer detail — full address:**
```
GET  /api/:slug/sitara/customers/:id  — NEW endpoint, single customer detail.
  Customer now also has: addressLine1, addressLine2, state, postalCode, country (all
  nullable strings) alongside the existing city field. Populated automatically for
  BigCommerce-synced customers (from billing_address); editable for manual ones.

POST /customers and PATCH /customers/:id now also accept:
  addressLine1?, addressLine2?, state?, postalCode?, country? (same shape as the response).
```
Wire the "click a customer to see details" view to `GET /customers/:id` (new) instead of
relying on whatever the list already had in memory, and show the full address there — the list
view itself doesn't need to change, just the detail view.

**2. Search / filter bars — add `?search=` (and a couple of relevant filters) to every list
endpoint that didn't already have one:**
```
GET /weavers?search=...       — matches name/email/phone
GET /vendors?search=...       — matches name/email/phone
GET /customers?search=...&source=...   — search matches name/email/phone
GET /products?search=...      — matches name/sku
GET /purchase-orders?search=...&status=...&weaverId=...   — search matches PO number
GET /expenses?search=...&category=...&vendorId=...        — search matches category/description
GET /orders?search=...&status=...&source=...              — search matches order number OR
  customer name (status/source already existed, search is new)
```
All params are optional query-string additions — omitting them returns everything, exactly as
before. Add a search input (and the relevant dropdown filters) to People (all 3 tabs), Stocks
(both tabs), and Business (Orders/Expenses tabs) — Razorpay's reconciliation list can stay as
it is unless you want a search there too later, not required now.

**3. Stale/incomplete orders — highlight + surface first:**
Every order object (from `GET /orders`, `GET /orders/:id`, the dashboard's `recentSales`, and
any create/update response) now includes `isStale: boolean`. `true` means the order's status
hasn't changed in more than `SITARA_STALE_ORDER_DAYS` (default 3 days) AND it isn't in a
terminal status (completed/cancelled/declined/refunded/partially_refunded/verified) — i.e. it's
genuinely stuck, not just old-but-done. `GET /orders` and the dashboard's `recentSales` already
come back with stale orders sorted first (oldest-unchanged first among them) — no client-side
sorting needed, just render in the order given. On the frontend: give a stale order (`isStale:
true`) a red highlight/badge in both the Orders list and the dashboard's recent-orders list.

**4. BLOCKED — "number of site visits" on the dashboard:**
Checked BigCommerce's own API for this — it does NOT expose actual visitor/traffic numbers.
The only relevant endpoint (`Get Web Analytics Provider`) just tells you *which* provider is
configured (e.g. "Google Analytics"), not any numbers. To build this for real, tell me: does
Sitara's storefront actually have Google Analytics (or another analytics tool) connected today?
If yes, which one, and do you have (or can you get) API access to it — that's a separate
integration with its own credentials, unrelated to the BigCommerce setup already in place. Not
started until that's answered.

---

## 23. CAJO — manual serial-number add on Edit Item, BOM manufacturing price, PO delivery traceability

**Status: backend built for all three.**

**1. Edit Item (Inventory) — add a serial number right when marking an item serial_tracked:**
```
POST /api/:slug/inventory/items/:id/serial-units — body: { serialNumber? }
  Manually registers one new traceable unit for this item — for stock that predates the item
  being marked serial_tracked (so it never went through a Purchase receiving event). 400s if
  the item isn't serial_tracked, or if serialNumber is already used anywhere (checked against
  both purchased and manufactured units, same as the existing PATCH /serial-units/:unitId).
  Real-time: inv:serial_unit_updated.

GET /api/:slug/inventory/items?serialTracked=true
  NEW filter on the existing items list endpoint — returns only serial_tracked items,
  regardless of whether they have any serial units yet. Use this to populate a "browse
  traceable items" dropdown on the Traceability page (from Prompt 21) — the existing
  GET /serial-units only returns items that already HAVE at least one unit, so a
  freshly-flagged item with zero units wouldn't appear there yet.
```
On the Edit Item modal: when the "Serial tracked" checkbox is ticked (whether just now or
already was), show a small "Add serial number" input + button right there, calling the new
POST endpoint. On the Traceability page: add a dropdown (sourced from the new `serialTracked`
filter) to pick any traceable item and jump to/create its entry, even before it has units.

**2. BOM detail — manufacturing price:**
```
GET /api/:slug/manufacturing/boms/:id now also returns: manufacturingPrice (number)
  = sum across every BOM line of (component's current avg_cost × quantityPerUnit) — the
  live production cost of one finished unit under this BOM. Computed fresh on every read from
  each component's current cost, not stored, so it's always up to date if a component's cost
  changes later.
```
Show this in the top-right corner of the BOM detail view, labeled something like "Production
Cost" or "Manufacturing Price".

**3. Customer PO — which serial-numbered unit was delivered:**
```
GET /api/:slug/crm/customer-purchase-orders/:id/history
  Each entry in `sales` now also includes: items: [{ itemId, itemName, serialNumber, quantity,
  unitPrice, lineTotal }] — serialNumber is the specific manufactured unit's serial (from
  Manufacturing's mfg_assembly_units, via Prompt 21/Traceability's serial assignment), null if
  that line item isn't linked to a serialized unit.
```
On the customer PO detail/history view (the expandable row mentioned in the existing endpoint's
own comment), show each sale's line items with their serial numbers — this is what lets you
answer "which physical unit did we send this customer" directly from the PO screen.

---

## 24. CAJO Traceability — which serialized component built which specific assembly unit

**Status: backend built.**

```
GET /api/:slug/manufacturing/assemblies/:id
  Each entry in `units` now also includes:
    componentsUsed: [{ componentItemId, componentItemName, serialNumber }]
  This is PER UNIT (e.g. "PACE R Unit #1" specifically), distinct from the existing top-level
  `componentsUsed` array on the response (which stays as the aggregate/total-used-per-component
  summary — unchanged, still there). No quantity field on purpose — this is just "which
  serialized component, with its already-assigned serial number", nothing to re-enter here.
```

**How it's populated:** at build time, for every BOM component that's `serial_tracked`, each
physical piece consumed gets linked to a real serialized unit (from `inv_purchase_serial_units`
— assigned earlier via Inventory's Edit Item flow, Prompt 23) whenever one is available,
oldest-first. This is per physical piece, not all-or-nothing per build — if a component only has
partial serial coverage (say 3 of the 5 pieces needed have an assigned serial on hand), the
units that got a real piece show it in `componentsUsed`; the rest are just omitted from that
unit's list, nothing else about the build is blocked or held back either way.

On the Traceability page (Prompt 21), in the unit detail box where a serial is assigned to a
unit (e.g. "PACE R Unit #1"), add a small "Components used" list below it — one row per entry
in that unit's `componentsUsed`, showing the component's name and its serial number. Omit the
section entirely (or show "No serialized components recorded") when the array is empty.

---

## 25. BUG — Edit Item's "Add Serial Number" fires before the serial_tracked checkbox is saved

**Status: confirmed via direct DB inspection (2026-09-22) — PACE L and PACE R both show
`serialTracked: false` in the database despite being ticked in the Edit Item modal and having a
serial typed into "Add Serial Number". The POST silently succeeds against stale client state or
the checkbox change was never actually persisted — either way, the item never really becomes
serial_tracked, so nothing downstream (Traceability, BOM builds) can pick it up.**

**Root cause:** ticking "Track Serial Numbers" in the Edit Item modal only changes local form
state. `POST /api/:slug/inventory/items/:id/serial-units` (Prompt 23) requires
`inv_items.serial_tracked` to already be `true` in the database (it 400s otherwise:
`"This item is not marked serial_tracked."`) — but the modal lets you type into "Add Serial
Number" and click Add before "Save Item" has ever run a `PATCH /items/:id` with
`{ serialTracked: true }`.

**Fix — pick one:**
1. Disable/hide the "Add Serial Number" input until the item has actually been saved with
   `serialTracked: true` (i.e. only show it when editing an already-serial-tracked item).
2. Or, better UX: the instant "Track Serial Numbers" is ticked, immediately fire
   `PATCH /items/:id` with `{ serialTracked: true }` on its own (before touching "Add Serial
   Number"), so the backend is in sync right away without waiting for the full form save.

Verify the fix by re-checking the item after ticking + adding a serial — `GET /items?serialTracked=true`
(Prompt 23) should include it immediately.

---

## 26. LOGIC CHANGE (2026-09-22) — serials for BOM components are entered at build time, not pre-registered in Inventory

**Status: backend built. This changes/retracts part of Prompt 23 and makes Prompt 25 moot —
read this whole entry before touching either of those again.**

**Why:** a component's real-world serial is different every single time a physical piece is
actually used — pre-registering one serial "on the item" in Inventory (Prompt 23's "Add Serial
Number" box) doesn't match that. Serials now get typed in fresh, per physical piece, at the
moment an assembly is actually built.

**1. Remove the "Add Serial Number" input from the Edit Item modal entirely.** Keep the "Track
Serial Numbers" checkbox (still writes `serialTracked` via `PATCH /items/:id` same as before) —
just delete the box/button next to it and the `POST /items/:id/serial-units` call tied to it.
This also makes **Prompt 25 moot** — there's no longer a dependent action to sequence after the
checkbox save, so that bug's fix isn't needed (skip it if not already done).

**2. Build Assembly form — new serial inputs, driven by the BOM's own lines:**
```
GET /api/:slug/manufacturing/boms/:id
  Each entry in `lines` now also includes: componentItemName, componentSerialTracked (bool).
  Use componentSerialTracked to decide which lines need serial inputs at all.
```
For every BOM line where `componentSerialTracked` is true, the Build Assembly form needs
`quantityPerUnit × quantityBuilt` individual serial-number text inputs for that component (not
one — one PER PHYSICAL PIECE). E.g. a component used at quantityPerUnit=2, building
quantityBuilt=5 units, needs 10 separate inputs. Recompute the input count live as the user
changes quantityBuilt. Group them clearly per component (e.g. "Omron — piece 1", "piece 2", ...)
so it's obvious which piece is which; order matters (see below).

```
POST /api/:slug/manufacturing/assemblies — body gains:
  componentSerials: { [componentItemId]: ['SN-a', 'SN-b', ...] }
  Flat array per component, in order: the first quantityPerUnit entries go to unit 1, the next
  quantityPerUnit to unit 2, and so on. Any slot's serial is optional — send '' (or null) for a
  piece whose serial isn't known, anywhere in the array, not just at the end; positions are
  preserved so later entries still land on the right piece. That slot just won't have a
  traceability link, nothing else about the build is blocked. 400s if any serial collides with
  one already used anywhere (checked across every existing serial in the system) or is
  duplicated within the same submission.
```

The unit's own serial-number assignment is unchanged. `componentsUsed`'s shape changes slightly
— see Prompt 27 below, which supersedes Prompt 24's version of that field.

---

## 27. Traceability — retroactively assign/edit a component's serial on ANY unit (already-built or new)

**Status: backend built. Supersedes Prompt 24's `componentsUsed` shape — re-read this instead
of that one.**

**Why:** entering a serial at build time (Prompt 26) and entering it later by hand, retroactively,
on a unit that's already built (even one built weeks ago, before this feature existed) are now
fully equivalent — same data, same result, either order.

```
GET /api/:slug/manufacturing/assemblies/:id
  Each entry in `units[].componentsUsed` is now: { assemblyItemId, componentItemId,
    componentItemName, serialNumber }
  serialNumber is null for a slot that hasn't been filled in yet. Every physical piece of every
  serial_tracked component used in that unit gets its OWN entry here now — including ones from
  assemblies built before this feature existed, or pieces that were skipped at build time — not
  just already-linked ones like before. assemblyItemId is what you PATCH (see below); note two
  still-unassigned slots from the SAME component/unit can share the same assemblyItemId until
  the first one is actually filled in (see the endpoint's own comment for why — each PATCH call
  "peels off" one piece at a time from an old, not-yet-individually-serialized row).

PATCH /api/:slug/manufacturing/assembly-items/:assemblyItemId/serial — body: { serialNumber }
  Assigns (if serialNumber was null) or edits (if it already had a value) one component-piece's
  serial. Works on any unit, any assembly, any age. 400s on a serial collision, same rules as
  everywhere else (checked across the whole system).
```

On the Traceability page, in each unit's expanded "Components used" list, every entry (already
in your DB or not) should now be editable: show the current serial (or an empty input if null),
and call the PATCH endpoint with whatever the user types — same control for filling in a blank
slot and correcting an existing value. This works uniformly for units built today and units
built months ago; there's no separate "old assembly" UI needed.

---

## 28. CAJO Inventory — currency selector on Purchase Orders

**Status: backend built, applied to the live database.**

```
inv_purchases now has a `currency` field (ISO 4217 code, e.g. "USD", "INR", "EUR").

GET  /api/:slug/inventory/purchases  |  GET /purchases/:id  |  GET /purchases/all-items
  Every purchase object now includes: currency (string, e.g. "INR")

POST /api/:slug/inventory/purchases — body gains: currency? (optional)
  Defaults to the selected vendor's own currency (inv_vendors.currency) if omitted — so the
  dropdown can pre-fill from the vendor once one's picked, but the user can still change it for
  this specific PO.

PATCH /api/:slug/inventory/purchases/:id — body gains: currency?
```

Add a "Currency" dropdown to both the Make Purchase and Edit Purchase forms (header section,
alongside Vendor/PO Number/Purchase Date), pre-filled from the selected vendor's currency but
changeable. Use the full ISO 4217 list below — paste directly:

```js
const CURRENCIES = [
  { code: 'AED', name: 'UAE Dirham' }, { code: 'AFN', name: 'Afghan Afghani' },
  { code: 'ALL', name: 'Albanian Lek' }, { code: 'AMD', name: 'Armenian Dram' },
  { code: 'ANG', name: 'Netherlands Antillean Guilder' }, { code: 'AOA', name: 'Angolan Kwanza' },
  { code: 'ARS', name: 'Argentine Peso' }, { code: 'AUD', name: 'Australian Dollar' },
  { code: 'AWG', name: 'Aruban Florin' }, { code: 'AZN', name: 'Azerbaijani Manat' },
  { code: 'BAM', name: 'Bosnia-Herzegovina Convertible Mark' }, { code: 'BBD', name: 'Barbadian Dollar' },
  { code: 'BDT', name: 'Bangladeshi Taka' }, { code: 'BGN', name: 'Bulgarian Lev' },
  { code: 'BHD', name: 'Bahraini Dinar' }, { code: 'BIF', name: 'Burundian Franc' },
  { code: 'BMD', name: 'Bermudan Dollar' }, { code: 'BND', name: 'Brunei Dollar' },
  { code: 'BOB', name: 'Bolivian Boliviano' }, { code: 'BRL', name: 'Brazilian Real' },
  { code: 'BSD', name: 'Bahamian Dollar' }, { code: 'BTN', name: 'Bhutanese Ngultrum' },
  { code: 'BWP', name: 'Botswanan Pula' }, { code: 'BYN', name: 'Belarusian Ruble' },
  { code: 'BZD', name: 'Belize Dollar' }, { code: 'CAD', name: 'Canadian Dollar' },
  { code: 'CDF', name: 'Congolese Franc' }, { code: 'CHF', name: 'Swiss Franc' },
  { code: 'CLP', name: 'Chilean Peso' }, { code: 'CNY', name: 'Chinese Yuan' },
  { code: 'COP', name: 'Colombian Peso' }, { code: 'CRC', name: 'Costa Rican Colón' },
  { code: 'CUP', name: 'Cuban Peso' }, { code: 'CVE', name: 'Cape Verdean Escudo' },
  { code: 'CZK', name: 'Czech Koruna' }, { code: 'DJF', name: 'Djiboutian Franc' },
  { code: 'DKK', name: 'Danish Krone' }, { code: 'DOP', name: 'Dominican Peso' },
  { code: 'DZD', name: 'Algerian Dinar' }, { code: 'EGP', name: 'Egyptian Pound' },
  { code: 'ERN', name: 'Eritrean Nakfa' }, { code: 'ETB', name: 'Ethiopian Birr' },
  { code: 'EUR', name: 'Euro' }, { code: 'FJD', name: 'Fijian Dollar' },
  { code: 'FKP', name: 'Falkland Islands Pound' }, { code: 'GBP', name: 'British Pound' },
  { code: 'GEL', name: 'Georgian Lari' }, { code: 'GHS', name: 'Ghanaian Cedi' },
  { code: 'GIP', name: 'Gibraltar Pound' }, { code: 'GMD', name: 'Gambian Dalasi' },
  { code: 'GNF', name: 'Guinean Franc' }, { code: 'GTQ', name: 'Guatemalan Quetzal' },
  { code: 'GYD', name: 'Guyanaese Dollar' }, { code: 'HKD', name: 'Hong Kong Dollar' },
  { code: 'HNL', name: 'Honduran Lempira' }, { code: 'HRK', name: 'Croatian Kuna' },
  { code: 'HTG', name: 'Haitian Gourde' }, { code: 'HUF', name: 'Hungarian Forint' },
  { code: 'IDR', name: 'Indonesian Rupiah' }, { code: 'ILS', name: 'Israeli Shekel' },
  { code: 'INR', name: 'Indian Rupee' }, { code: 'IQD', name: 'Iraqi Dinar' },
  { code: 'IRR', name: 'Iranian Rial' }, { code: 'ISK', name: 'Icelandic Króna' },
  { code: 'JMD', name: 'Jamaican Dollar' }, { code: 'JOD', name: 'Jordanian Dinar' },
  { code: 'JPY', name: 'Japanese Yen' }, { code: 'KES', name: 'Kenyan Shilling' },
  { code: 'KGS', name: 'Kyrgystani Som' }, { code: 'KHR', name: 'Cambodian Riel' },
  { code: 'KMF', name: 'Comorian Franc' }, { code: 'KPW', name: 'North Korean Won' },
  { code: 'KRW', name: 'South Korean Won' }, { code: 'KWD', name: 'Kuwaiti Dinar' },
  { code: 'KYD', name: 'Cayman Islands Dollar' }, { code: 'KZT', name: 'Kazakhstani Tenge' },
  { code: 'LAK', name: 'Laotian Kip' }, { code: 'LBP', name: 'Lebanese Pound' },
  { code: 'LKR', name: 'Sri Lankan Rupee' }, { code: 'LRD', name: 'Liberian Dollar' },
  { code: 'LSL', name: 'Lesotho Loti' }, { code: 'LYD', name: 'Libyan Dinar' },
  { code: 'MAD', name: 'Moroccan Dirham' }, { code: 'MDL', name: 'Moldovan Leu' },
  { code: 'MGA', name: 'Malagasy Ariary' }, { code: 'MKD', name: 'Macedonian Denar' },
  { code: 'MMK', name: 'Myanma Kyat' }, { code: 'MNT', name: 'Mongolian Tugrik' },
  { code: 'MOP', name: 'Macanese Pataca' }, { code: 'MRU', name: 'Mauritanian Ouguiya' },
  { code: 'MUR', name: 'Mauritian Rupee' }, { code: 'MVR', name: 'Maldivian Rufiyaa' },
  { code: 'MWK', name: 'Malawian Kwacha' }, { code: 'MXN', name: 'Mexican Peso' },
  { code: 'MYR', name: 'Malaysian Ringgit' }, { code: 'MZN', name: 'Mozambican Metical' },
  { code: 'NAD', name: 'Namibian Dollar' }, { code: 'NGN', name: 'Nigerian Naira' },
  { code: 'NIO', name: 'Nicaraguan Córdoba' }, { code: 'NOK', name: 'Norwegian Krone' },
  { code: 'NPR', name: 'Nepalese Rupee' }, { code: 'NZD', name: 'New Zealand Dollar' },
  { code: 'OMR', name: 'Omani Rial' }, { code: 'PAB', name: 'Panamanian Balboa' },
  { code: 'PEN', name: 'Peruvian Sol' }, { code: 'PGK', name: 'Papua New Guinean Kina' },
  { code: 'PHP', name: 'Philippine Peso' }, { code: 'PKR', name: 'Pakistani Rupee' },
  { code: 'PLN', name: 'Polish Złoty' }, { code: 'PYG', name: 'Paraguayan Guarani' },
  { code: 'QAR', name: 'Qatari Rial' }, { code: 'RON', name: 'Romanian Leu' },
  { code: 'RSD', name: 'Serbian Dinar' }, { code: 'RUB', name: 'Russian Ruble' },
  { code: 'RWF', name: 'Rwandan Franc' }, { code: 'SAR', name: 'Saudi Riyal' },
  { code: 'SBD', name: 'Solomon Islands Dollar' }, { code: 'SCR', name: 'Seychellois Rupee' },
  { code: 'SDG', name: 'Sudanese Pound' }, { code: 'SEK', name: 'Swedish Krona' },
  { code: 'SGD', name: 'Singapore Dollar' }, { code: 'SHP', name: 'Saint Helena Pound' },
  { code: 'SLE', name: 'Sierra Leonean Leone' }, { code: 'SOS', name: 'Somali Shilling' },
  { code: 'SRD', name: 'Surinamese Dollar' }, { code: 'SSP', name: 'South Sudanese Pound' },
  { code: 'STN', name: 'São Tomé and Príncipe Dobra' }, { code: 'SYP', name: 'Syrian Pound' },
  { code: 'SZL', name: 'Swazi Lilangeni' }, { code: 'THB', name: 'Thai Baht' },
  { code: 'TJS', name: 'Tajikistani Somoni' }, { code: 'TMT', name: 'Turkmenistani Manat' },
  { code: 'TND', name: 'Tunisian Dinar' }, { code: 'TOP', name: "Tongan Pa'anga" },
  { code: 'TRY', name: 'Turkish Lira' }, { code: 'TTD', name: 'Trinidad and Tobago Dollar' },
  { code: 'TWD', name: 'New Taiwan Dollar' }, { code: 'TZS', name: 'Tanzanian Shilling' },
  { code: 'UAH', name: 'Ukrainian Hryvnia' }, { code: 'UGX', name: 'Ugandan Shilling' },
  { code: 'USD', name: 'US Dollar' }, { code: 'UYU', name: 'Uruguayan Peso' },
  { code: 'UZS', name: 'Uzbekistani Som' }, { code: 'VES', name: 'Venezuelan Bolívar' },
  { code: 'VND', name: 'Vietnamese Dong' }, { code: 'VUV', name: 'Vanuatu Vatu' },
  { code: 'WST', name: 'Samoan Tala' }, { code: 'XAF', name: 'Central African CFA Franc' },
  { code: 'XCD', name: 'East Caribbean Dollar' }, { code: 'XOF', name: 'West African CFA Franc' },
  { code: 'XPF', name: 'CFP Franc' }, { code: 'YER', name: 'Yemeni Rial' },
  { code: 'ZAR', name: 'South African Rand' }, { code: 'ZMW', name: 'Zambian Kwacha' },
  { code: 'ZWL', name: 'Zimbabwean Dollar' },
];
```

Render each option as e.g. "INR — Indian Rupee". Store/send just the `code` field as the
`currency` value.

---

## 29. Sitara Bespoke — mark an order excluded from sales reporting

**Status: backend built, applied to the live database (2026-09-24). Root cause was NOT a backend
double-counting bug — see the note below if you're wondering why the dashboard numbers looked
wrong.**

**Why this exists:** BC-100, 101, 102, 103, 105, 106, 107, 108 turned out to be real checkout
tests the merchant ran on the live BigCommerce store — one of them alone (BC-101) was ₹1,97,750,
wildly out of line with every real order. Deleting them locally didn't help — since they still
exist on BigCommerce itself, every backfill re-created them. This flag lets an order stay fully
visible and keep syncing normally, while being excluded from the dashboard's sales figures for
good (it's never touched again by the BigCommerce sync, so it survives every future re-sync of
that same order).

```
Order objects (from GET /orders, GET /orders/:id, dashboard's recentSales, create/update
responses) now include: excludedFromReporting (boolean).

PATCH /api/:slug/sitara/orders/:id/exclude-from-reporting — body: { excluded: boolean }
  Toggles the flag. Real-time: sitara:order_updated socket event, same as every other order
  update.
```

**What changed on the dashboard:** `GET /dashboard`'s `totalSales`, `totalSalesThisMonth`,
`orderCount`, `pendingOrderCount`, `recentSales`, `topProducts`, and `topRegions` all now
silently exclude any order with this flag set. The 8 known test orders above are already
flagged in the live database — you should see the dashboard numbers correct themselves without
any frontend change needed for that part.

**Frontend prompt:** on the Orders list/detail view, add a small "Exclude from reporting"
toggle or menu action per order (maybe tucked into a row's overflow menu rather than a
prominent button, since this is a rare/administrative action) — calling the PATCH endpoint
above. Show a subtle badge (e.g. "Excluded" or a muted icon) on any order that already has
`excludedFromReporting: true`, so it's clear at a glance why an order isn't reflected in the
sales numbers.

---

## 30. AIDA — pick the LLM provider and model per conversation

**Status: backend built AND frontend implemented (2026-09-24, confirmed done in both
`index.html` and `masteradmin.html`) for Anthropic + OpenAI. Backend support for 3 MORE
providers (Groq, OpenRouter, Gemini) was added the same day, code-complete but with no API
keys configured yet — see the note below. No frontend change needed for these three: the
existing dropdown already renders whatever `GET /aida/models` returns, so they'll just appear
once their keys are added server-side.**

**Why this exists:** AIDA can now run a turn on any of 5 providers, and on a specific model
within whichever one is picked, instead of always using one fixed model baked into the
server's environment config. This is a manual, per-request choice for now — there's no
automatic "use GPT for X, Claude for Y" routing, and no per-user persistence yet (the picked
provider/model applies only to the request it's sent with — treat it as a plain in-memory
selection in the chat UI's state, not something that needs to survive a page reload yet).

**Note on Groq/OpenRouter/Gemini specifically:** none of the three have an API key configured
in any environment yet, so `GET /models`' `providers` array won't include them until that
happens (it filters to only providers with a real key set — see below). Groq and OpenRouter
have free tiers; OpenRouter's single key is also the easiest way to get Kimi K2 (Moonshot AI)
without a dedicated integration. Their model lists were sourced from each provider's own live
docs on 2026-09-24 but NOT hands-on tested against a real key yet (unlike Anthropic/OpenAI's
lists, which were verified with a real API round-trip) — treat the exact model ids as
best-known-at-build-time until someone adds real keys and confirms them.

```
GET /api/:slug/aida/models   (also mounted for masteradmin's AIDA router the same way)
  → 200 {
      providers: ["anthropic", "openai"],       // only providers this server actually has a key for
      models: {
        anthropic: [
          { id: "claude-sonnet-5", label: "Sonnet 5" },
          { id: "claude-opus-5", label: "Opus 5" },
          { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
          { id: "claude-fable-5-1", label: "Fable 5.1" }
        ],
        openai: [
          { id: "gpt-4o", label: "GPT-4o" },
          { id: "gpt-4o-mini", label: "GPT-4o Mini" },
          { id: "gpt-5", label: "GPT-5" },
          { id: "gpt-5-mini", label: "GPT-5 Mini" },
          { id: "gpt-6-astra", label: "GPT-6 Astra" }
        ],
        groq: [ /* only appears in `providers` once GROQ_API_KEY is set */
          { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B" },
          { id: "llama-3.1-8b-instant", label: "Llama 3.1 8B (fast)" },
          { id: "openai/gpt-oss-120b", label: "GPT-OSS 120B" },
          { id: "openai/gpt-oss-20b", label: "GPT-OSS 20B (fast)" }
        ],
        openrouter: [ /* only appears in `providers` once OPENROUTER_API_KEY is set */
          { id: "moonshotai/kimi-k2", label: "Kimi K2 (Moonshot)" },
          { id: "deepseek/deepseek-chat", label: "DeepSeek Chat" },
          { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B" }
        ],
        gemini: [ /* only appears in `providers` once GEMINI_API_KEY is set */
          { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
          { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
          { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (Preview)" }
        ]
      },
      default: { provider: "anthropic", model: "claude-sonnet-5" }   // whatever this server's env defaults to
    }
  Call this once when the AIDA chat panel opens, to populate the dropdown. `providers` is
  filtered server-side to whichever provider(s) actually have an API key configured — don't
  assume both are always present (a server with only an Anthropic key configured will return
  `providers: ["anthropic"]` and `models` will only have that one key populated with entries;
  render only what's in `providers`).

POST /api/:slug/aida/chat   (also masteradmin's AIDA chat endpoint — same shape)
  body: { message: string, voice?: boolean, provider?: "anthropic"|"openai", model?: string }
  `provider` and `model` are both OPTIONAL — omit both to get this server's configured default
  (existing behavior, unchanged for any caller that doesn't send them). If you send `model`
  without `provider`, it's validated against the SERVER's default provider's model list, not
  the one you might expect — always send both together once the user has picked a specific
  model, to avoid that mismatch.
  400 errors you should show inline near the dropdown, not as a generic chat error:
    - { error: "provider must be one of: anthropic, openai" }
    - { error: "AIDA isn't configured for openai on this server yet." }  (key not configured)
    - { error: "model must be one of: claude-sonnet-5, claude-opus-5, ... (for provider \"anthropic\")" }

  → 200 response now ALSO includes: { reply, toolCalls, provider, model, ... }
    `provider`/`model` here are the ACTUAL ones the server resolved and ran this turn on —
    not just an echo of what you sent. This is the only reliable way to confirm which model
    answered a given message: don't trust the reply text itself (asking AIDA "which model are
    you" is not reliable — it'll self-identify based on its own training, not on server state,
    and can be wrong or inconsistent turn to turn). Show this next to each AIDA reply, even
    subtly (e.g. a small caption under the message bubble: "Sonnet 5" / "GPT-4o" — map the
    returned `model` id to its `label` from `GET /models`' list) — this was a real gap users hit:
    picking a model in the UI with no way to confirm afterward that it was actually used.
```

**Frontend prompt:** in the AIDA chat UI — masteradmin's AIDA panel first, tenant-facing AIDA
chat second — add a compact two-level dropdown near the chat input (e.g. a small pill/button
showing the current model name, opening a menu grouped by provider). On open, call
`GET /aida/models` once and render one group per entry in `providers`, each listing that
provider's models from `models[provider]` with their `label` (not the raw `id`) as the visible
text. Default the selection to the `default` field from that same response. Keep the
selection in local component state; on every `POST /chat` (and the streaming/voice call, if the
UI supports voice) include the currently-selected `provider` and `model` in the request body.
No need to persist the choice anywhere (session storage, backend, etc.) for this phase — it's
fine if it resets to the server default on a fresh page load. If a chat request comes back with
one of the 400 errors above, surface it as a small inline notice near the dropdown (not a
generic "message failed" toast), since it means the selection itself is the problem.
Additionally, render the response's `provider`/`model` fields as a small caption under (or
next to) each AIDA reply bubble, using the matching `label` from `GET /models`, so the user can
always confirm afterward which model actually generated a given reply — the dropdown selection
alone isn't proof of that, since a request can silently fail validation, fall back, or be sent
before a selection change is applied.

---

## 31. Tenant — "Report a bug/feature" button

**Status: backend built (2026-09-25, revised same day into a two-stage flow — see below), not
yet wired into any frontend. The report-submission endpoint needs no frontend beyond the form
itself; the NEW plan-approval endpoint (added in the revision) needs a small UI for a company's
manager/developer/tester to actually act on — see "New: plan-approval UI" below.**

**Why this exists:** any tenant user can now report something wrong (or a feature they want)
directly from inside the app, and it feeds into AIDA's existing coding-agent pipeline — the same
one that already opens real PRs for masteradmin-triggered fixes. The system figures out on its
own whether the report is likely a frontend (something visual/interactive) or backend (data/
calculation/logic) issue — the user never has to know or guess which repo anything lives in.

**This is now a TWO-stage pipeline, each with its own separate human-approval gate** (revised
after the original single-stage design, per explicit follow-up): AIDA first writes a short
plan of action and gets that approved BEFORE touching any code, then only after that separately
opens a real PR which itself still needs a second, separate approval before merging. Nothing is
ever pushed to production without a masteradmin explicitly approving the final PR — the report
button does not grant any tenant user new ability to change code themselves, at either stage.

```
POST /api/:slug/aida/report-issue
  body: { type: "bug" | "feature", description: string, screenshotUrl?: string }
  → 200 { jobId: string, status: "queued" }
  400 errors:
    - { error: 'type must be "bug" or "feature"' }
    - { error: "description is required" }
```

**What happens after the 200 response, stage 1 ("plan")** — none of this needs frontend
handling for the reporting user, it all runs server-side: the job classifies which repo the
report likely belongs to, has the LLM write a short plan (a one/two-sentence summary + a
handful of action-item bullets — NOT code, nothing has been touched yet), then notifies people
and lands at `awaiting_approval`:
- The master admin gets a WhatsApp message with the plan (once WhatsApp is actually configured
  server-side — it isn't yet on this server).
- This company's `manager`/`developer`/`tester`-role users get a real, durable message posted
  into the existing Messages module, in a conversation named **"AIDA Reports"** (auto-created the
  first time it's needed, with those role-holders as members) — sent from an account literally
  named "AIDA". Requires this company to have the `messages` module enabled; if it doesn't, this
  notification is silently skipped (the master-admin WhatsApp one still happens).

**New: plan-approval endpoints** (this is the part needing new UI):
```
POST /api/:slug/aida/report-issue-jobs/:id/approve
POST /api/:slug/aida/report-issue-jobs/:id/reject
  Auth: Bearer token — accepts EITHER a master-admin token OR a tenant token whose role is
  manager/developer/tester AND whose company slug matches the URL's :slug. Any other tenant
  role gets 403.
  → 200 { job: {...} }   (approve resumes the job — see stage 2 below; reject just marks it rejected)
  400/403/404 errors:
    - { error: "This endpoint only approves/rejects the plan stage of a user_reported_issue job." }
    - { error: "This job does not belong to this company." }
    - { error: "Job is not awaiting approval (status: ...)" }
    - { error: "Only this company's manager/developer/tester, or a master admin, can approve or reject this." }
```
This is a NEW capability: for the first time, a non-masteradmin tenant user (with one of those
3 roles) can approve/reject something in AIDA's job pipeline — but ONLY the plan stage of their
own company's reports, never anything else.

**Stage 2 ("build")** only starts after a plan is approved — a brand new job (kind
`user_reported_issue_build`) opens a real sandbox, runs the coding agent, and (if it produces a
real change) opens a PR, landing at its OWN `awaiting_approval`. That second gate is
UNCHANGED from before this revision — still master-admin-only, via the existing
`POST /api/masteradmin/aida/jobs/:id/approve`/`reject` (no new UI needed for that part, same as
`dev_repo_fix` jobs already work).

**What's explicitly NOT built in this phase:** no way for the ORIGINAL reporting user to see
their report's status (no `GET` endpoint for it) — the 200 from `/report-issue` is just
"submitted", nothing more. No screenshot upload/storage — `screenshotUrl` expects an
already-hosted URL; skip the screenshot field if there's no existing upload mechanism to point
at. No persistence/read tracking beyond what the Messages module already does natively.

**Frontend prompt — two separate pieces:**

1. **The report button** (submission side, tenant-facing, every page): add it to the TOP HEADER
   BAR, alongside the existing icon buttons there (the theme toggle "Aa" and the notification
   bell, top-right) — same rounded-square icon-button style, same row, placed next to them (e.g.
   immediately to their left). Use a bug/flag-style icon consistent with those two in weight and
   size. Clicking it opens a small form/modal: type toggle (Bug / Feature idea), required
   multi-line description, optional screenshot only if there's an existing upload mechanism to
   reuse. POSTs to `/report-issue`; on success show a brief honest confirmation ("Thanks — this
   has been sent to the team.") and close the form — don't imply trackable progress. Show 400s
   inline in the form, not as a toast. (This replaces the earlier "floating button" placement
   suggestion — header icon row is the confirmed placement.)

2. **The plan-approval UI** (manager/developer/tester-facing, this is new): when a message from
   "AIDA" appears in the "AIDA Reports" conversation in the Messages module, render it with two
   extra inline actions — "Approve" and "Reject" — instead of (or alongside) the normal reply
   box, so a manager/developer/tester can act right from that conversation without needing to
   know a job id. You'll need the job id to call the approve/reject endpoints above; the
   simplest option is having AIDA's message text end with a bare `job_...` id you parse out
   client-side (ask backend if you'd rather it be passed some other way — this wasn't
   pre-agreed, use your judgment on the cleanest wire format). After a click, replace those two
   buttons with a plain status line ("Approved by You" / "Rejected by You") using the response's
   `job.status`. Master admins can also approve/reject the same job from the existing AIDA Job
   panel — no new masteradmin UI needed, just make sure whichever action happens first (from
   either surface) is reflected if the other surface is later viewed (a stale "Approve/Reject"
   button on an already-resolved job should show the resolved state instead, not error out).

---

## 32. BUG FIX — "Approve"/"Reject" on AIDA's message do nothing (Prompt 31 not actually wired up)

**Status: confirmed real bug, live-verified against production data (2026-09-28), not yet fixed.**

**What's actually happening right now:** in the "AIDA Reports" conversation, whatever was built
for Prompt 31's "plan-approval UI" renders "Approve"/"Reject" as what LOOKS like inline actions,
but they're actually just being sent as plain typed chat messages — same visual bubble style,
same read-receipt checkmarks, as any normal message a person types and sends. Clicking them does
NOT call `POST /api/:slug/aida/report-issue-jobs/:id/approve` (or `/reject`) at all.

**Proof, not a guess:** a real report was submitted ("Birthday notifications fail to pop up"),
its plan was posted to the conversation, and Shubham (role: manager) sent something that reads
as "Approve" in the chat. Checking the actual job row in the database immediately after:
```
{ id: 'job_1790572930829_1s2b26', status: 'awaiting_approval', ... }
```
Still `awaiting_approval` — if the real endpoint had been called, this would be `'approved'`
then `'completed'` (with a new stage-2 build job spawned). It never moved. The backend side of
this entire pipeline is confirmed working correctly (job creation, classification, plan
generation, notification delivery all verified) — this is purely a frontend gap.

**Also fixed server-side as part of diagnosing this**: AIDA's plan message previously had NO
job id anywhere in its text at all — meaning even a correctly-built Approve button would have
had nothing reliable to call the endpoint with. This is now fixed: every plan message posted
into the Messages module ends with a line in this EXACT format:
```
Job ID: job_1790572930829_1s2b26
```
Job ids always match `job_<digits>_<alphanumeric>` (see `jobStore.js`'s `newId()`) — extract
with a regex like `/Job ID:\s*(job_\w+)/` (or just `/job_\d+_[a-z0-9]+/i` against the whole
message text) rather than assuming it's always the literal last line, in case message formatting
changes later.

**What needs to actually be built:**
1. When rendering a message whose `senderName`/`senderId` is AIDA's system user AND its text
   contains a `job_...` id, render two REAL buttons — "Approve" and "Reject" — as actual UI
   elements (not a text input, not something that sends a chat message), each calling:
   ```
   POST /api/:slug/aida/report-issue-jobs/{jobId}/approve
   POST /api/:slug/aida/report-issue-jobs/{jobId}/reject
   Auth: Bearer <the normal tenant session token>
   → 200 { job: {...} }
   400/403/404 errors (show inline near the buttons, not as a generic toast):
     - { error: "This endpoint only approves/rejects the plan stage of a user_reported_issue job." }
     - { error: "This job does not belong to this company." }
     - { error: "Job is not awaiting approval (status: ...)" }
     - { error: "Only this company's manager/developer/tester, or a master admin, can approve or reject this." }
   ```
2. On success, replace the two buttons with a plain status line ("Approved" / "Rejected") —
   don't leave them clickable again, and don't let a second click re-fire the request.
3. If the conversation is reopened later and the job is already resolved (approved/rejected/
   completed/failed — anything other than `awaiting_approval`), show the resolved status
   instead of live buttons — don't show clickable Approve/Reject on a job that's already been
   acted on, and don't error out if someone clicks a stale one anyway (just treat the 400 from
   "Job is not awaiting approval" as "someone else already acted, refresh the status").
4. Once approved, AIDA posts follow-up messages into this SAME conversation as things happen
   (an immediate "✅ Plan approved by..." acknowledgment, then later "🔧 fix ready" / "⚠️ wasn't
   able to produce a fix" / etc.) — these need no special rendering, they're just normal
   messages from AIDA like the plan itself, but don't assume the conversation is "done" after
   the plan message; more will arrive. **See Prompt 33 below — the "fix ready" message is its
   own separate approval step, with its own job id, its own endpoint contract nuances, and (for
   bug reports only) a wider set of people who can act on it.**

---

## 33. AIDA bug/feature pipeline — the FULL current message/approval contract (supersedes parts of #31/#32)

**Status: backend built and tested (2026-09-28) — this is the authoritative spec for everything
the "AIDA Reports" conversation can show you. Written in response to an explicit request for
the exact contract before implementing further, since #31/#32 described behavior without always
giving the literal wire format.**

There are now TWO separate messages from AIDA per report, each with its OWN job id and its OWN
approval step — do not assume one "Approve" button handles the whole lifecycle.

### Message 1 — the PLAN (unchanged from #31/#32)

Posted as soon as a report comes in, before anything is built. Ends with:
```
Job ID: job_xxxxxxxxxxxxx_xxxxxx
```
Approve/reject it via:
```
POST /api/:slug/aida/report-issue-jobs/{jobId}/approve
POST /api/:slug/aida/report-issue-jobs/{jobId}/reject
Auth: Bearer <normal tenant session token> (this company's manager/developer/tester — ANY of
      the three — or a master admin token)
→ 200 { job: {...} }
```
Approving this does NOT merge anything — it only tells AIDA to start building. The response's
`job.status` becomes `'completed'` (stage 1 is done, a new stage-2 job now exists behind the
scenes) — there is nothing further to show for THIS message once it resolves besides the plain
"Approved"/"Rejected" status line from #32.

### Message 2 — the FIX (new — this is the one #32 was missing detail on)

Posted once AIDA finishes building, into the SAME "AIDA Reports" conversation, as a DIFFERENT
message with a DIFFERENT job id (the stage-2 build job, not the plan job). Real example text:
```
🔧 A fix is ready — a pull request has been opened and is now pending final review — you
(developer/tester) or the master admin can approve this.

<AIDA's own summary of what it changed, free text, length varies>

Preview: https://example-preview-url.azurestaticapps.net
PR: https://github.com/owner/repo/pull/123
Type: bug
Job ID: job_yyyyyyyyyyyyy_yyyyyy
```
Exact parseable fields, each on its own line, each optional except `Type`/`Job ID` which are
always present:
- `Preview: <url>` — a REAL, live, clickable staging URL for the tester to actually try the fix
  on — only present when a preview environment resolved (backend-repo fixes get this
  immediately; frontend-repo fixes may get it in a LATER separate message once Azure Static Web
  Apps finishes building the PR preview, 1-3 minutes later — same conversation, watch for a
  message starting `🔗 The staging link for this fix is ready`). Extract with
  `/Preview:\s*(\S+)/`.
- `PR: <url>` — the GitHub PR page (for reviewing the actual diff/code), always present once a
  fix reaches this stage. Extract with `/PR:\s*(\S+)/`.
- `Type: bug` or `Type: feature` — **this is how you know whether to show the Approve/Reject
  buttons on THIS message at all.** Extract with `/Type:\s*(bug|feature)/`.
- `Job ID: job_...` — same format/regex as message 1, but note this is a DIFFERENT job id than
  the plan message's — don't reuse the plan's job id here.

Not every report reaches this message — AIDA may instead post one of these terminal messages
with NO approve/reject action needed (just display them, same `Type`/`Job ID` suffix on each
for consistency, but no buttons):
- `ℹ️ AIDA investigated but found nothing to change: ...` — nothing to review, nothing to do.
- `⚠️ AIDA wasn't able to produce a fix: ...` — same, nothing to review.
- `⚠️ ...had to stop: ...` / `⚠️ The plan was approved, but ...isn't configured...` — a real
  server-side problem occurred; nothing actionable for a normal user either way.

### Approve/reject on Message 2 — narrower rules than Message 1, read carefully

```
POST /api/:slug/aida/report-issue-jobs/{jobId}/approve   (same endpoint path as message 1 —
POST /api/:slug/aida/report-issue-jobs/{jobId}/reject     it now handles BOTH stages)
Auth: Bearer <token>
→ 200 { job: {...} }
400/403/404 errors:
  - { error: "This endpoint only approves/rejects a user-reported plan, or the final fix for a BUG report (not a feature request)." }
  - { error: "Only this company's developer or tester, or a master admin, can approve or reject the final fix for a bug." }
  - { error: "This job does not belong to this company." }
  - { error: "Job is not awaiting approval (status: ...)" }
```
**Only show Approve/Reject on Message 2 when `Type: bug`.** For `Type: feature`, there is
nothing this company's users can do on this message — a master admin has to act from the
existing AIDA Job panel instead (not this Messages conversation). Don't render buttons at all
for a feature-type Message 2; a plain "pending master admin review" status line is enough.

For `Type: bug` Message 2s specifically, note the role set is NARROWER than Message 1's:
**`manager` cannot approve/reject Message 2**, even though they could act on Message 1 — only
`developer`/`tester` (or master admin). If a manager's session token calls this endpoint on a
bug-type Message 2, they'll get the 403 above — treat it the same as any other 403 (show the
error inline, don't retry).

On success, `job.status` becomes `'approved'`→(merge happens automatically server-side)→
`'completed'`, or `'rejected'`. AIDA then posts a THIRD message into the same conversation
confirming the outcome ("✅ Merged by ... — this fix is now live." / "❌ Fix rejected by ... —
the pull request has been closed without merging.") — again, plain text, no action needed,
just display it.

### Summary of what to actually build (if not already covered by #32's work)

1. Parse every AIDA message for a trailing `Job ID: job_...` line — that's the id for THAT
   specific message's approve/reject calls, never reuse another message's id.
2. For a message containing `Preview:`/`PR:`/`Type:` lines (i.e., Message 2's shape): render the
   Preview link and PR link as real clickable links; only render Approve/Reject buttons when
   `Type: bug` — never for `Type: feature`.
3. Same button-replacement/stale-state handling as #32 already asked for, applies equally to
   Message 2's buttons.

---

## 34. CAJO Inventory — Invoice Number popup when Received Quantity is increased (per partial receipt)

**Status: backend built. Additive to the existing Edit Purchase → Received Quantity save flow
(Not Received / Partially Received / Fully Received controls + % slider, which already calls
`POST /purchases/:id/receive-lines`). Do not change anything else in that flow. Apply
`patch_16_inv_stock_lots_invoice_number.sql` to each live tenant DB before or with this release.**

A purchase can be received in several partial deliveries, and each delivery has its own
vendor invoice. The backend now stores an invoice number for each receipt, not just once per
PO. The PO header's existing `invoiceNumber` field (Prompt 21 #2) is unchanged and separate.
Leave it as it is.

```
POST /api/:slug/inventory/purchases/:id/receive-lines
  body: { lines: [{ purchaseItemId, quantityReceived }], invoiceNumber? }   <- invoiceNumber is NEW
  - invoiceNumber is REQUIRED if at least one line's new quantityReceived is greater than that
    line's currently saved quantityReceived. Otherwise it's ignored/optional (reductions and
    no-change saves work exactly as before).
  - Missing/blank on an increase -> 400
      { error: "Invoice number is required when received quantity is increased.",
        code: "INVOICE_NUMBER_REQUIRED" }
    Nothing is saved in that case (no quantities, no lots, no status change).
  - Max 100 characters (400 otherwise). The server trims whitespace.
  - The invoice is stored against the quantity newly received in THIS call only (every line
    that increased in this save gets the same invoice).
  - Response is unchanged: { ...purchase, items: [...] }

POST /api/:slug/inventory/purchases/:id/receive   (receive-all, unchanged contract)
  - Its existing optional invoiceNumber is now also stored against that receipt.

GET /api/:slug/inventory/purchases/:id/receipts   (NEW, read-only)
  -> [ { lotId, lotRef, purchaseItemId, itemId, quantityReceived, invoiceNumber,
         receivedDate, createdAt }, ... ]   oldest first
  One row per line per delivery. invoiceNumber is null for receipts made before this feature.

GET /api/:slug/inventory/items/:id/lots   -> each lot now also includes invoiceNumber (nullable)
```

### What to build

1. In the Edit Purchase modal's Save handler for received quantities, **before** the existing
   `receive-lines` call, compare each line's new Received Quantity with the **last saved**
   value (the `quantityReceived` from the purchase/items you loaded, not the value from the
   previous keystroke or slider position).
2. **If any line increased:** open an "Invoice Number" modal:
   - Title: "Invoice Number for this receipt". Optionally show a short summary of what's being
     received, e.g. "Item A: +3, Item B: +1".
   - A single required text input (maxLength 100) with **Confirm** and **Cancel** buttons.
   - Disable Confirm until the trimmed value is non-empty. Show an inline error if the user
     tries to submit a blank value.
   - **Confirm** → call the existing `receive-lines` request unchanged, just add
     `invoiceNumber` to the body. Keep the existing success handling as it is: refresh,
     toast, status badge and socket updates.
   - **Cancel** or closing the modal → do **not** call the API. Keep the user's unsaved edits
     in the form so they can try again or revert.
   - Start the input empty each time. Every receipt has its own invoice, so don't pre-fill it
     from the PO header's invoiceNumber or from a previous receipt.
3. **If nothing increased** (no change, or only reductions): don't show the modal. Save
   exactly as today, without `invoiceNumber`.
4. If the API still returns `code: "INVOICE_NUMBER_REQUIRED"`, for example because another
   user saved in the meantime, reopen the modal instead of showing a generic error.
5. Optional but recommended: add a small "Receipts" list in Edit Purchase from
   `GET /purchases/:id/receipts`, showing Date / Item / Qty / Invoice No. Show "—" when the
   invoice is null. This is where the separate invoices for each partial receipt become
   visible.

Don't change the Not Received / Partially Received / Fully Received controls, the % slider,
the PO header Invoice Number field, or any other Purchases screen.

---

## 35. BUG — Edit Purchase shows stale Quantity Received / Remaining (and Save can silently undo a receipt)

**Status: frontend bug + small backend guard (built). Follow-up to #34.**

**Symptom:** a line ordered 10 had two receipts of 2 (the Receipts table shows both, with
invoices PO1001 and 2001). But Edit Purchase showed Quantity Received **0** and Remaining
**10**, when it should show 4 and 6.

**Cause (frontend):** `openInvPurchaseEditModal` fills the line fields from the in-memory
`invPurchaseLinesCache[id]` when it has an entry, and only fetches when it doesn't. That cache
goes stale:
- no socket event updates it (`inv:purchase_updated` only carries the purchase header, not the
  lines), so another tab or user receiving stock is never reflected;
- `loadInvPurchaseLinesBulk()` can be in flight when Save clears the cache. When it finishes,
  it writes the old lines back with `Object.assign`.

Because Save sends Quantity Received for **every** line, clicking Save Changes on a stale
form (even just to edit the header) sends the old value, e.g. 0. The backend treats that as a
**reduction**: it takes the received stock back out and no invoice popup appears. The receipt
rows stay, which is why Receipts and Remaining disagree.

### Fix

1. **Always load fresh lines when opening Edit Purchase.** In `openInvPurchaseEditModal`,
   replace
   `const lines=invPurchaseLinesCache[id] || await loadInvPurchaseLines(id);`
   with
   `const lines=await loadInvPurchaseLines(id); if(invEditPurchaseId!==id) return;`
   (`loadInvPurchaseLines` already refreshes the cache entry). Remaining, the status pill and
   `data-saved-received` then all come from the server's current `quantityReceived`.

2. **Send the value the form was loaded with.** In `saveInvPurchaseEdit`, add
   `previousQuantityReceived` to each `receive-lines` line, taken from the row's
   `data-saved-received`:
   ```js
   receiveUpdates.push({ purchaseItemId: lineId, quantityReceived,
                         previousQuantityReceived: Number(row.dataset.savedReceived || 0) });
   ```
   Backend contract (new, optional field; omitting it behaves exactly as before):
   ```
   POST /api/:slug/inventory/purchases/:id/receive-lines
     lines[].previousQuantityReceived?  — the quantityReceived the form was loaded with
     If it no longer matches the saved value -> 409, and nothing is saved:
       { error: "Received quantities were changed since this form was opened. Reload the purchase and try again.",
         code: "RECEIVED_QUANTITY_CHANGED" }
   ```
3. **Handle the 409.** In the `receive-lines` loop, on `code === 'RECEIVED_QUANTITY_CHANGED'`,
   show a warning toast with the error text and reopen the modal with fresh data
   (`openInvPurchaseEditModal(invEditPurchaseId)`). Don't retry automatically, and keep the
   generic error handling for everything else.
4. **Keep the bulk loader from overwriting fresh data.** In `loadInvPurchaseLinesBulk`, record
   a counter or timestamp when the request starts, and skip the `Object.assign` if the cache
   was cleared after that point (e.g. bump a `invPurchaseLinesCacheGen` counter wherever the
   code does `invPurchaseLinesCache={}`).

Don't change the #34 invoice popup, the Receipts list, or any other part of the form.

**Existing test data:** after fix #1, reopen the purchase. If it now shows 4 / 6, only the
display was stale and nothing needs doing. If it still shows 0 / 10, a stale save already
reversed the receipts. Re-enter the real received quantity: it will ask for an invoice and
record a new receipt, and the two old receipt rows stay in the Receipts list as history.

---

## 36. Zoho Books — new standalone module (masteradmin connection management + tenant-side views)

**Status: backend fully built and live-tested against a real Zoho org (2026-10-07/08) — real
OAuth connect, real invoices/bills/expenses/contacts/bank-accounts pulled correctly (confirmed:
239 real contacts, 600+ real invoices, pagination-verified), Sitara Drapes correctly isolated
from OG Plus's shared org via three known placeholder customer contacts, and an outbound
invoice push wired into CAJO's existing Sales module. Zero frontend exists yet — this is a
complete standalone module, same category as Sitara's own dedicated module suite, NOT an
extension of an existing module.**

**Why this is its OWN module, not bolted onto Sales/CRM:** confirmed live that OG Plus (the
first company connected) doesn't even use the generic Sales module at all — its real
invoicing already lives entirely in Zoho, which is the whole reason this integration exists.
CAJO is the one company with a generic Sales module, and its sales now auto-push to Zoho
in the background — but viewing/managing Zoho Books data is its own thing, gated by its own
`zoho_books` module flag, same pattern as `attendance` or `hr_dashboard`.

**Architecture recap, so the UI design makes sense:** a Zoho "connection" is per ZOHO
ORGANIZATION, not per OG Track company — Sitara Drapes (its own separate OG Track tenant)
books through OG Plus's own Zoho org, isolated by three specific placeholder customer
contacts (NOT a "Branch"/"Location" — confirmed live that feature is disabled on this org).
CAJO will get its own separate connection when connected. P&L/Balance Sheet reports are
NOT available for a company isolated this way (Zoho has no way to filter a report to
specific customers) — the API returns a clear error for that case; the UI needs to handle
it gracefully, not treat it as a generic failure.

### Part A — Masteradmin: module checkbox + connection management (NEW page)

1. **Add `zoho_books` as a checkbox** in masteradmin.html's existing ALL_MODULES-style
   per-company module list, exactly like every other module checkbox. (OG Plus already has
   it enabled directly in the database as a stopgap since no checkbox exists yet — the
   checkbox should reflect that company's real current state when it's added.)
2. **New masteradmin page/section, e.g. "Zoho Books"** (sidebar entry or a tab under an
   existing Integrations-style area if one exists) showing:
   - A list of every existing connection (`GET /api/masteradmin/zoho/connections`) — each
     with its real Zoho org name, org id, connected-by, connected-at, and which OG Track
     companies are linked to it.
   - A **"Connect"** button per company that has `zoho_books` enabled but no link yet —
     calls `GET /api/masteradmin/zoho/connect?companyId=X`, which returns `{ authUrl }`;
     open that URL in a new tab/window (it's Zoho's real OAuth consent screen — the browser
     needs to navigate there directly, this can't be an XHR/fetch). After the human approves
     on Zoho's side, Zoho redirects back to our own backend's callback route directly (not
     back to this frontend) and shows a plain confirmation page — the masteradmin UI should
     just let the human close that tab and refresh the connections list afterward.
   - A **"Link another company to this connection"** action per existing connection — for
     the Sitara-style case (a second company sharing OG Plus's org). Needs: a company
     picker, and a way to specify its isolation — either pick from
     `GET /api/masteradmin/zoho/connections/:connectionId/branches` (real Zoho Locations, if
     that org has them enabled) OR manually enter a list of Zoho customer contact_ids (the
     Sitara case) — this second option needs a free-text/multi-input field since there's no
     dedicated "list candidate customer contacts" endpoint yet; ask backend for one if this
     turns out to be a common real workflow beyond Sitara's one-off setup.
     `POST /api/masteradmin/zoho/connections/:connectionId/link-company` — body
     `{ companyId, branchId? }` (branchId is the ONLY param this endpoint currently accepts;
     the customer-ids-filter path was set up directly via a one-off script for Sitara, not
     through this endpoint yet — flag to backend if the UI needs to set that itself).

```
GET /api/masteradmin/zoho/connections
  → 200 {
      connections: [{ id, display_name, zoho_organization_id, connected_at, connected_by }],
      links: [{ companyId, companyName, companySlug, branchId, connectionId, connectionName }]
    }

GET /api/masteradmin/zoho/connect?companyId=<id>
  → 200 { authUrl: "https://accounts.zoho.in/oauth/v2/auth?..." }   — navigate the browser here directly
  → 400 if Zoho isn't configured server-side, or companyId is missing/unknown

POST /api/masteradmin/zoho/connections/:connectionId/link-company
  body: { companyId, branchId? }
  → 200 { ok: true }
  → 404 if connectionId doesn't exist

GET /api/masteradmin/zoho/connections/:connectionId/branches
  → 200 { branches: [{ branch_id, branch_name, ... }] }   — empty array is normal (most orgs don't use Locations)
  → 404 if no company is linked to this connection yet (link one first, even unbranched)
```

### Part B — Tenant side: the actual "Zoho Books" section

New sidebar entry, gated by the `zoho_books` module (same as any other module-gated nav item)
AND visible only to `accounts_manager`/`superadmin` roles specifically — narrower than most
modules, since this is real financial data. A user without that role should simply not see
the nav entry at all (the backend already 403s if someone calls the API directly without the
right role, so this is a UI nicety, not the actual security boundary).

Sub-sections (tabs or separate pages, your call):
- **Invoices** — `GET /api/:slug/zoho/invoices?status=` (status is optional, Zoho's own
  values: draft/sent/overdue/paid/void/...). Show date, customer, invoice number, amount,
  status.
- **Bills** — `GET /api/:slug/zoho/bills?status=`. Same shape idea, vendor-side.
- **Expenses** — `GET /api/:slug/zoho/expenses`.
- **Contacts** — `GET /api/:slug/zoho/contacts?type=customer|vendor` (omit `type` for both).
- **Bank Accounts** — `GET /api/:slug/zoho/bank-accounts`.
- **Reports** — `GET /api/:slug/zoho/reports/profit-and-loss?from=YYYY-MM-DD&to=YYYY-MM-DD`
  and `GET /api/:slug/zoho/reports/balance-sheet?to=YYYY-MM-DD`. **Important:** for a
  company isolated via customer-contact filtering (Sitara today, possibly others later),
  both of these return a `502` with a clear human-readable message explaining reports aren't
  available for this company — show that message plainly (e.g. an info banner), not a
  generic "something went wrong" error state.

All six endpoints share the same two real error cases to handle distinctly from a generic
failure:
```
403 { error: "Module \"zoho_books\" is not enabled for this company." }
  — shouldn't normally be reachable if the nav entry is correctly gated, but handle it.

409 { error: "This company has no Zoho Books connection linked yet — ask master admin to connect it." }
  — real, expected state for a newly-enabled company before masteradmin connects it. Show
  this as a clear "not connected yet" empty state, not an error toast.
```

Raw Zoho field names come through as-is from Zoho's own API shape (e.g. an invoice has
`invoice_id`, `invoice_number`, `customer_name`, `total`, `status`, `date` — snake_case,
unlike the rest of this codebase's camelCase convention) since these are pass-through reads,
not mapped through this app's own row-mapper pattern. Don't assume camelCase for anything
under these six endpoints.

### Part C — Sales module (CAJO): show Zoho sync status per sale

Every sale object from `GET /api/:slug/sales`, `POST /api/:slug/sales`, and the
`sales:sale_created` socket event now ALSO includes:
```
zohoInvoiceId: string | null     — Zoho's own invoice id once synced
zohoSyncStatus: "synced" | "failed" | null   — null = no Zoho connection/module for this company, not an error
zohoSyncError: string | null     — only set when zohoSyncStatus is "failed"
```
These are **null at creation time** even for a Zoho-connected company — the push happens
asynchronously right after the sale is created, not inside the same request. A NEW socket
event, `sales:zoho_sync_updated`, fires once the push actually finishes (success or
failure) with the full updated sale object — listen for it and patch the matching row in
whatever sales list/detail view is open, the same way `sales:sale_created` is already
handled. On the sales list/detail view, show a small status indicator per row: nothing for
`null`, a subtle "Synced to Zoho" badge (maybe linking to `zohoInvoiceId` if useful) for
`"synced"`, and a visible warning badge with `zohoSyncError` in a tooltip for `"failed"` —
this is the only way a human finds out a push silently failed, since it never blocks or
shows up as an error on the sale itself.

---

## 37. URGENT BUG FIX — Zoho Books tabs (#36) fetch in an uncontrolled loop, triggered Zoho's rate limit

**Status: live-confirmed 2026-10-08 — the Invoices tab on `aida.sanj.co/ogplus`'s Zoho Books
page fired thousands of identical `GET .../api/ogplus/zoho/invoices` requests in a tight loop
(3972+ console errors in one session). This flooded Zoho's own token-refresh endpoint hard
enough that Zoho's abuse protection kicked in and started rejecting every refresh with
`"You have made too many requests continuously. Please try again after some time."` — a real,
confirmed rate-limit response from Zoho itself, not a credentials or backend bug (Azure's
ZOHO_CLIENT_ID/SECRET are correctly configured; a single manual token-refresh call made
directly, outside any loop, returned this exact message). This needs fixing before anyone
reopens that page again — reopening it unfixed will just reproduce the same flood immediately
and risk Zoho escalating from a temporary throttle to actually revoking the connection's
refresh token (which would mean reconnecting OG Plus to Zoho from scratch).**

**What almost certainly happened, based on the symptom (not guessed blindly — these are the
two patterns that produce exactly this behavior):**
- A `useEffect` (or equivalent) that fetches on mount but has a missing/unstable dependency
  array, so it re-runs on every render instead of once — each render re-fires the fetch,
  which on failure likely re-renders (e.g. to show the error state), which fires the fetch
  again, forever.
- OR an error handler that reacts to a failed fetch by immediately retrying, with no backoff
  and no retry cap — every failure immediately becomes another attempt.

**Required fix, applies to ALL SIX Zoho Books endpoints from #36** (Invoices, Bills, Expenses,
Contacts, Bank Accounts, both Reports — not just the Invoices tab that happened to be open
when this was caught):

1. **Fetch exactly once per real reason to fetch** — on initial mount of that tab, and again
   only when the user explicitly changes something that should change the data (e.g. the
   status filter dropdown, or switching to a different tab). Never on every render. If using
   React, this means a correct, minimal dependency array (e.g. `[slug, statusFilter]`, not
   left empty by mistake or including something that changes every render like a new object/
   function reference).
2. **On a failed fetch, show the error ONCE and stop** — no automatic retry, ever, for this
   page. If a retry affordance is wanted, make it a manual "Retry" button the human has to
   click — never something that fires again on its own.
3. **No polling/interval for this page at all.** Zoho data doesn't need live polling — if
   there's a `setInterval`/`setTimeout`-based refresh anywhere in this component or a shared
   hook it's using, remove it for this page specifically.
4. **If a shared data-fetching hook is used across tabs**, check it isn't re-created (and
   therefore re-triggered) every time its parent re-renders — e.g. an inline function/object
   passed as a hook dependency that's a new reference every render looks "unchanged" to the
   developer but isn't to React's dependency comparison.

**Before calling this fixed:** open DevTools' Network tab, open the Zoho Books page once, and
confirm EXACTLY ONE request fires per tab per load — not zero (broken), not two-or-more
(partially fixed), not continuous (not fixed at all). Do this check before reloading the page
again casually; given the rate-limit is still likely active, even a careful manual test should
wait a while after the last flood before trying, and should be a single page load, not a
reload-and-check loop.

---

## 38. Sitara Drapes — "Send Confirmation Email" button + customer address in Orders view

**Status: backend built and tested 2026-10-12. Replaces an earlier automatic-BigCommerce-
recreation approach that was tried and deliberately abandoned the same day — see the note below
if you're wondering why this is manual-only. No frontend exists yet for either piece.**

**Why this exists:** BigCommerce sometimes silently drops a real paid order (the customer pays
via Razorpay, but a failed post-payment redirect causes BigCommerce to soft-delete the order —
hidden from the customer's own account, even though the money is real and the order often still
looks fine internally). The original plan was to detect this and automatically recreate the
order on BigCommerce — that was built, deployed, and **caused a real incident**: the detection
signal turned out to be unreliable (a completely normal, healthy order also matched it) and the
automatic trigger created 53 duplicate orders on the live store before it was caught and
disabled. The automatic version is now fully off. This prompt is the replacement: a deliberately
simple, manual, staff-triggered action that never touches BigCommerce at all — just sends the
customer a real confirmation email on request, which is the actual thing that matters to them.

### Part A — "Send Confirmation Email" action

Add a button/menu action on each order (in the row's overflow menu, or wherever per-order
actions already live) — works for **any** order, not just a specific status, though showing it
most prominently for `awaiting_fulfillment` orders (the common "customer asks, did my order go
through?" case) makes sense. Calls:

```
POST /api/:slug/sitara/orders/:id/send-confirmation-email
  → 200 { sent: true, to: "customer@email.com" }
  → 400 { error: "This order has no items to list in the email." }
  → 502 { error: "..." }  — e.g. "This order has no customer email on file to send to.",
                             or "Email is not configured." (SITARA_ORDER_EMAIL_SENDER not set up yet)
```

No body needed — it looks up the order's own items/customer server-side and sends a complete,
nicely formatted email (order number, item list with quantities/prices, total, shipping
address) from Sitara's own branded sender. Show a toast/confirmation on success ("Sent to
{email}"), and surface the error message plainly on failure — the 502 cases are real, expected
states (no email configured yet, or no customer email on file), not generic failures.

**The real workflow this supports:** a customer emails/messages saying they didn't get a
confirmation → staff opens the Orders view, searches for that customer, clicks Send on their
order → done. No BigCommerce involved at any point.

### Part B — Customer address details in the Orders view

Every order object from `GET /api/:slug/sitara/orders` and `GET /api/:slug/sitara/orders/:id`
now ALSO includes (previously only `customerName`/`customerCity` were there):
```
customerEmail: string | null
customerPhone: string | null
customerAddressLine1: string | null
customerAddressLine2: string | null
customerState: string | null
customerPostalCode: string | null
customerCountry: string | null
```
Show these in the order detail/expanded row view (email and phone are also useful right next to
the Send Confirmation Email button, to confirm there's actually an address/email on file before
clicking it). All nullable — a cart-recovered or manually-entered order may genuinely have no
address on file yet; show a plain "No address on file" rather than blank space.

---

## 39. BUG FIX — Sitara Orders shows "No email on file" even though #38's API already returns it

**Status: confirmed live 2026-10-12 — the backend is NOT the problem.** A direct, raw API call
to production for the exact order shown in the screenshot (BC-459) returns the real data
correctly:
```json
{
  "customerEmail": "shubhamb0439@gmail.com",
  "customerPhone": "+918310066102",
  "customerAddressLine1": "gottigere",
  "customerState": "Karnataka",
  "customerPostalCode": "560083",
  "customerCountry": "India",
  ...
}
```
But the built UI shows "No email on file" (in red) and no address at all for this same order.
This means the component rendering the CUSTOMER section in the order row/detail view isn't
actually reading `customerEmail`/`customerAddressLine1`/`customerPhone`/etc. from the order
object the API already returns — it's either reading the wrong field name, falling through to a
hardcoded/placeholder "No email on file" string unconditionally, or working from a stale
type/interface that was defined before #38 added these fields and never got updated.

**Fix:** find the component that renders that CUSTOMER block (the one showing name, "No email on
file", city in the screenshot) and make it read directly from the SAME order object already
returned by `GET /api/:slug/sitara/orders` — specifically `customerEmail`, `customerPhone`,
`customerAddressLine1`, `customerAddressLine2`, `customerState`, `customerPostalCode`,
`customerCountry` (all already present on every order, confirmed above). Only show a "No email
on file" / "No address on file" fallback when the field is ACTUALLY `null` — not unconditionally.
If this is TypeScript, check whether the Order type/interface even declares these fields at all;
if it predates #38, it may be silently dropping them even though the raw API response has them.

**Separately, verify Send Confirmation Email is actually working** — triggered it directly for
this exact order (BC-459, `sord_1791793145575xf9h`) and the backend confirms
`{"sent":true,"to":"shubhamb0439@gmail.com"}`, a real successful send through Azure
Communication Services. If the button in the UI still shows no feedback either way (success or
error toast) after clicking, that's the same kind of gap as the customer-field issue above — the
button's response handling isn't surfacing what the API already tells it. If the email genuinely
never arrives despite the API reporting success, that's a mail-delivery/spam-filtering question
(check the spam folder first), not a frontend bug.

---

## 40. AIDA — multi-chat history (masteradmin), like ChatGPT's conversation sidebar

**Status: backend built and live-tested 2026-10-14 (not yet wired into masteradmin.html's
Messages panel) — this entry is a pure frontend build against endpoints that already exist and
work.**

**Why this exists:** today, masteradmin.html's Messages panel restores history on load via
`GET /api/masteradmin/aida/history`, which reads `sessionMemory.js` — an in-memory, single
rolling window per admin (not per-conversation), capped at 20 messages, that expires after 2
hours and is shared across EVERY surface the same admin uses (web, the Android app, WhatsApp) —
because it's keyed only by adminId, not by any notion of a separate "thread." That's actually WHY
a screenshot this session showed old/unrelated exchanges mixed in when switching devices: it's
not a bug in the new work, it's `/history` doing exactly what it was ever designed to do (one
continuous rolling buffer, nothing more) — now visibly a problem since there's no way to start a
clean thread or see past ones separately.

A real, durable, multi-thread store now exists alongside it — `src/aida/conversationStore.js`,
backed by two new OGCore tables (`ai_conversations`/`ai_conversation_messages`). **`/history` is
NOT being removed** (nothing else depends on this prompt to keep working), but the Messages panel
should stop calling it and use the three endpoints below instead, which give you real, separate,
nameable conversations plus a working "start a new chat" — exactly the ChatGPT-style sidebar
being asked for.

**Scope: masteradmin only** (not the tenant-facing AIDA chat) — matches where this was asked for.

```
GET /api/masteradmin/aida/conversations
  → 200 { conversations: [
      { id: "conv_...", title: "When is Pooja's birthday" | null, createdAt, updatedAt, lastMessageAt }
    ] }
  Ordered most-recently-active first. `title` is auto-filled from that conversation's first
  message once one exists — null only for a just-created, still-empty conversation. Call this to
  populate the history sidebar/list.

POST /api/masteradmin/aida/conversations
  body: { title?: string }   (optional — normally omit it, auto-fills from the first message)
  → 200 { conversation: { id, title: null, createdAt, updatedAt, lastMessageAt } }
  "Start a new chat": creates a fresh, EMPTY thread. Clear the visible transcript and remember
  this id as the active conversation — the next message sent with it becomes that thread's first
  turn, instead of continuing whatever was active before.

GET /api/masteradmin/aida/conversations/:id/messages
  → 200 { conversation: {...}, messages: [{ role: "user"|"assistant", content: string, createdAt }] }
  Opening a past chat from the sidebar — loads its full transcript. Render exactly like the
  existing Messages panel already renders `GET /history`'s `messages` (same role/content shape,
  just `content` instead of `text` — map accordingly).

POST /api/masteradmin/aida/chat   (and POST /voice-input, same contract)
  body ALSO now accepts: { ..., conversationId?: string }
  → 200 response ALSO now includes: { ..., conversationId: string }
  Pass the currently-active conversationId (from opening an old chat, or from "new chat") on
  EVERY send once you have one. Omit it entirely only on first load before any conversation has
  been resolved yet — the server will auto-pick whichever conversation was most recently active
  for this admin (continuing it from wherever it was left, including another device) and hand
  its id back in the response; store that as the active conversation from then on.
```

**Frontend prompt:** add a collapsible sidebar (or a slide-in panel, whichever fits
masteradmin.html's existing layout conventions) to the AIDA Messages panel — a "+ New chat"
button at the top, then a scrollable list from `GET /conversations` below it (each row: `title`
or "New conversation" if null, with `lastMessageAt` shown small/muted). Clicking a row calls
`GET /conversations/:id/messages`, replaces the visible transcript with it, and sets it as the
active conversation. Clicking "+ New chat" calls `POST /conversations`, clears the transcript,
and sets the NEW id as active — don't call this automatically on page load, only on an explicit
click (a fresh page load should instead silently restore the admin's own most-recently-active
conversation, same auto-resolve behavior described above, so reopening the panel shows the same
ongoing chat rather than a blank one every time).

On first load of the Messages panel in a session: call `GET /conversations`, take the first
result (most recent) if any exist, call `GET /conversations/:id/messages` for it, and render that
as the initial transcript with its id set active — replacing the current `GET /history` call
entirely. If `GET /conversations` comes back empty (a genuinely new admin), just show the normal
empty-chat state and let the first message sent create a conversation implicitly (conversationId
omitted on that first send, then stored from the response).

Every `POST /chat` and the voice/mic request (if the mic feature in this panel calls `/voice-input`
instead) needs the active conversationId threaded through, and its response's conversationId
stored back — this is what keeps every subsequent message landing in the SAME thread rather than
occasionally drifting onto a different "most recently active" one server-side.

## 41. AIDA — render charts (pie/doughnut/bar/line) instead of a raw code block

**Status: backend built and unit-tested 2026-10-21 — this entry is a pure frontend build.**

**Why this exists:** AIDA's reply is plain text, and the chat UI already auto-renders any real
URL appearing in it as a preview card — that mechanism is untouched by this prompt. This is the
same idea applied to charts: when asked to visualize data ("show me a pie chart of leads by
status", "graph this month's sales"), AIDA now calls a new `render_chart` tool that validates real
numbers (gathered from whatever data tool it already called earlier in the same turn — it never
invents values) and hands back a canonical JSON block, which AIDA is instructed to copy verbatim
into its reply as a fenced code block tagged `aida-chart`:

````
```aida-chart
{"type":"pie","title":"Leads by status","labels":["Open","Won","Lost"],"series":[{"label":null,"values":[12,5,3]}]}
```
````

- `type`: `"pie"`, `"doughnut"`, `"bar"`, or `"line"`.
- `title`: short human-readable chart title.
- `labels`: category names along the shared axis (or pie/doughnut's slices).
- `series`: one entry per data series — `{ label: string|null, values: number[] }`, `values`
  always the same length as `labels`, same order. `pie`/`doughnut` always have exactly one series
  (label is `null` in that case — there's nothing to name when there's only one slice set);
  `bar`/`line` can have one or several (e.g. "2025" vs "2026" as two bars per month).

**What to build:** wherever the chat currently renders an assistant message's markdown (code
blocks, etc. already render somehow — find that existing renderer rather than building a second
one), detect a fenced block whose language tag is exactly `aida-chart`. Parse its contents as
JSON and render an actual chart in its place instead of a literal code block — everything else in
the message (the text around it) renders exactly as it does today. If the JSON fails to parse for
any reason, fall back to rendering it as a normal code block rather than crashing or showing
nothing — this should never be reachable given the backend's own validation, but a render crash
from one malformed block shouldn't take down the whole message.

**Chart library:** Chart.js is a good fit here — lightweight, canvas-based, no framework
dependency, widely documented, and maps cleanly onto all four of these chart types with minimal
config (`type: 'pie'|'doughnut'|'bar'|'line'`, `data: { labels, datasets: series.map(s => ({
label: s.label, data: s.values })) }`). Use whatever's already a dependency if something
equivalent is already in the project; don't add a second charting library if one already exists.

**Make it actually look good, not just functional** (per the original ask — "present data in a
better way... something like that" / "beautiful"):
- Reuse AIDA's own brand red (`#B7252D`, the color already used in the AIDA badge/icon elsewhere
  in this app) as the primary accent — a single-series bar/line/doughnut in that color (or a
  tasteful gradient from it) will feel like it belongs to AIDA specifically, not a generic default
  chart. For a pie/doughnut with several slices, a small coordinated palette built outward from
  that same red (varying lightness/hue) reads better than Chart.js's default rainbow.
- Real chart-level animation on first render (Chart.js's default animation is already decent —
  don't disable it for the sake of simplicity).
- A proper legend when there's more than one series or more than ~4 pie slices; skip the legend
  entirely for a simple single-series chart with visible value labels instead — a legend repeating
  what's already labeled on the chart itself is just noise.
- Tooltips on hover showing the exact value.
- Respect the app's existing light/dark theme if it has one (axis labels, gridlines, and legend
  text need a color that's readable on both).
- Give the chart a sensible fixed-ish height (e.g. 280-320px) inside the chat bubble, full width
  of the message column, responsive on resize — a chart that's free to grow unbounded vertically
  inside a scrolling chat looks broken.

**Not in scope for this pass:** click-through/drill-down interactivity beyond hover tooltips, and
exporting the chart as an image — both real candidates for later, not asked for now.

## 42. AIDA — "Skills" panel in the "+" menu (masteradmin only)

**Status: backend built 2026-10-26/27 — this entry is a pure frontend build against endpoints that
already exist and work.**

**Why this exists:** mirrors Claude's own Skills UI — a masteradmin-only way to see everything AIDA
can currently do, and to describe a brand-new capability and have AIDA build it. **Scope,
confirmed explicitly: masteradmin only** — do not add this to the tenant-facing AIDA chat.

```
GET /api/masteradmin/aida/tools
  → 200 { tools: [{ name: "masteradmin_sitara_get_dashboard", description: "...", category: "Sitara Drapes" }, ...] }
  Already existed before this entry (used for an older "what can you help with?" empty state) — now
  also carries a `category` field per tool, added specifically for this panel (e.g. "Sitara Drapes",
  "CRM", "Coding Agent", "Zoho Books", "Documents", "Email & Contacts", "Companies", "Charts",
  "Memory", "Messaging", "Other"). Call this to populate the browse view — read-only, no toggling.

POST /api/masteradmin/aida/skills/propose
  body: { description: string }
  → 200 { jobId: "job_...", status: "queued" }
  "+ New skill": a text box where the master admin describes what they want AIDA to be able to do,
  in their own words (e.g. "let AIDA send a Slack DM when a job fails"). Submitting this creates a
  job that goes through AIDA's existing plan-then-build pipeline: it lands in the SAME masteradmin
  Job panel you already have built (GET /api/masteradmin/aida/jobs, POST .../jobs/:id/approve|
  reject) — no new job-tracking UI needed, it's indistinguishable from any other job once created.
  The job's own plan/progress/approval flow is identical to every other job kind already shown
  there (e.g. the bug/feature report pipeline, #31-#33) — just reuse that existing rendering.
```

**What to build:**
- A "Skills" entry in the "+" (attachment/actions) menu of the masteradmin chat, opening a panel
  with two parts:
  1. **Browse** (default view): call `GET /tools`, group the list by `category`, render as a
     simple scannable list (category headers, tool name + description underneath — the raw tool
     names are developer-ish, e.g. `masteradmin_sitara_get_dashboard`; consider a light
     humanization pass like replacing underscores with spaces and dropping the `masteradmin_`
     prefix for display, but that's a styling choice, not a data contract).
  2. **"+ New skill"** (a button/tab within the same panel): a text box + submit button calling
     `POST /skills/propose`. On success, close the panel (or show a brief confirmation) and let the
     existing Job panel pick it up normally — don't build a second progress UI for this.
- No live/real-time element needed in the Skills panel itself beyond the initial `GET /tools` call
  — everything about tracking a proposed skill's progress already happens in the existing Job
  panel, which already has its own live updates.

**A second, related but separate capability also shipped alongside this** (not part of the Skills
panel UI itself, but worth knowing about since it surfaces through the SAME Job panel): AIDA can
now generate real PowerPoint/Excel/Word/PDF files via a new `generate_document` tool, invoked
conversationally (e.g. "make me a pptx about X") rather than through this panel. A real one can
take **over two minutes** — it's a background job like any other, and once complete, its result
carries a `fileUrl` which (same as the chart/company-link work in #40/#41) will already show up as
a real URL in AIDA's own reply text once it reports back — no special-case rendering needed for
this specifically, beyond whatever the chat already does with a plain URL in a message.

**Not in scope for this pass:** editing/disabling an existing skill from this panel (browse +
propose-new only), and any UI for Anthropic-native custom Skill uploads (a different, not-yet-built
mechanism — see the backend plan's own notes on this if it comes up later).

## 43. AIDA model picker — correct spelling, highlight the cheapest, capability labels

**Status: pure frontend — the underlying data is already correct, this is styling/copy only.**

**Why this exists:** post-demo feedback. Checked against the real, live `config.aida.models` list
before writing this (not assumed) — the model label is already exactly **"GPT-4o Mini"**, so
nothing needs fixing in the data itself. "Correct the spelling to OpenAI" refers to wherever the
PROVIDER name renders in the picker UI, not the model list.

**What to build, all in the existing provider → model dropdown:**
- Fix "OpenAi"/"openai"/however the provider label currently renders to read **"OpenAI"** correctly
  capitalized, wherever it appears in the picker.
- Highlight **GPT-4o Mini** in green (or a green accent/badge) as the cheapest option — it's
  already in the list returned by `GET /aida/models`, just needs a visual callout.
- Every model's description/supporting text renders in *italics*, **except** the cheapest model's
  (GPT-4o Mini) description, which stays normal weight/style — a deliberate visual exception, not
  an oversight.
- Add three capability labels — **Technical**, **General conversation**, **Communication &
  writing** — shown near the picker (e.g. as small tags/sections), with **Opus 5**
  (`claude-opus-5`, confirmed live and currently selectable) marked as the preferred model across
  all three. This is a styling/labeling layer on top of the existing model list — it doesn't change
  which models are selectable or how selection is sent to the backend.

**Not in scope:** changing the actual selectable model list, or how a selection is transmitted —
`POST /chat`'s `provider`/`model` fields are unchanged.

## 44. "AIDA Job" → "Job Card" — rename

**Status: pure frontend copy change — nothing on the backend is named this.**

**Why this exists:** post-demo feedback. Confirmed directly: job `kind` values
(`dev_repo_fix`, `create_module`, `generate_document`, etc.) are internal slugs that were never
user-facing text — there is nothing backend-side to rename, and no API shape changes here.

**What to build:** find every place the frontend currently renders the literal words "AIDA Job" —
menu labels, panel headings, buttons, empty states — and change the displayed text to "Job Card".
Purely a find-and-replace of UI copy; the underlying `GET /jobs`, `POST /jobs/:id/approve|reject`
endpoints and their data shapes are completely unchanged.

## 45. App-wide icon system — minimal line icons + real connector logos

**Status: pure frontend/design — a genuinely app-wide pass, bigger than a typical single-feature
prompt. Confirmed direction with the user before writing this (not guessed):**
- **General icon style → minimal line icons** (Lucide/Feather-style): thin, consistent stroke
  weight, single color, no gradients/bevels/multi-color cartoon style — the look used by Linear,
  Notion, Stripe, and most premium B2B SaaS today.
- **OAuth connector icons (Google Drive/GitHub/Notion/Slack, #36's connectors feature) → each
  provider's REAL official logo**, not a generic icon — these need brand recognition specifically,
  so they're the one deliberate exception to "everything is a single-color line icon." Slack's own
  mark is itself multi-colored even in minimal contexts — keep it as-is rather than forcing it to
  one color, since that IS their real brand mark.

**Why this exists:** post-demo feedback ("make all icons look premium not cartoonish"), confirmed
to mean the WHOLE app's icon set, not just one screen.

**What to build:**
- Adopt **Lucide** (lucide.dev — MIT-licensed, large icon set, consistent 24×24 grid, 2px default
  stroke, tree-shakeable) as the app's single icon library for every generic UI icon: nav items,
  menu entries, buttons, status indicators, empty states, the Skills panel's own icons, etc. If a
  different icon library is already a dependency and covers the same minimal-line aesthetic, reuse
  it instead of adding a second one — the STYLE (thin, consistent, single-color) matters more than
  the specific package, but don't end up with two icon libraries doing the same job.
- Default icon color: neutral ink/gray (whatever the app's existing text-soft color token is);
  active/selected state: AIDA's own brand red (`#B7252D`, already used for the AIDA badge and the
  chart work in #41) — gives selected states a consistent, on-brand accent instead of each screen
  picking its own.
- For the 4 OAuth connector buttons specifically: source each provider's real, current official SVG
  mark (Simple Icons — simpleicons.org — is a clean, practical source for all 4: Google Drive,
  GitHub, Notion, Slack) and render those at a consistent size alongside the connect/disconnect
  button, rather than a generic cloud/plug/lock icon standing in for "integration."
- Since this is genuinely app-wide, rather than hand-converting every icon in one pass: inventory
  every current icon usage first (search the frontend for whatever icon mechanism is currently in
  use — emoji, inline SVGs, an existing icon component), then do the swap systematically through a
  single shared icon component/wrapper if one doesn't already exist, so any NEW icon added later
  automatically stays consistent with this system instead of drifting back to ad-hoc choices.

**Not in scope for this pass:** animated/micro-interaction icon states (e.g. a spinner replacing an
icon mid-action) beyond whatever already exists — this is about the icons' visual style/consistency,
not adding new interaction behavior.

## 46. Chat interaction polish — thinking animation + response popup

**Status: pure frontend — no backend changes, endpoints already exist for everything underneath.**

**Why this exists:** post-demo feedback, the two purely-cosmetic pieces of that ask (the mic-in-
input-field part is already covered by the existing `POST /voice-input` endpoint and just needs UI
placement, not a new prompt).

**What to build:**
- **Thinking animation:** while AIDA is generating a reply (the window between sending a message
  and the first token/response arriving), show a clear animated "thinking" state in the chat —
  whatever fits the app's existing motion language, as long as it unambiguously signals "working on
  it," not just a static spinner that could read as frozen.
- **Response popup:** once AIDA's reply is ready, optionally surface it in a dismissible popup
  originating from the AIDA interface (distinct from the existing inline URL/chart-preview-card
  mechanism, which stays as-is for links/charts embedded within a normal reply) — the user can close
  it manually, and there's a setting to turn this popup behavior on/off entirely (defaulting to
  whichever the frontend judges least disruptive, e.g. off, showing replies inline as today, unless
  there's an existing settings panel convention to follow instead).

**Not in scope for this pass:** the long-running-response notice card + email-when-ready (that
needs a scoping decision on which turns qualify before it's buildable — separate, larger piece, not
bundled into this purely-cosmetic prompt).

## 47. AIDA Flows — masteradmin-only workflow automation builder (n8n-style)

**Status: backend built 2026-10-27 — linear step-chain execution engine, three trigger types,
full CRUD, all wired and loading cleanly. This entry is the (substantial) frontend build.**

**Why this exists:** a direct follow-up to the Skills panel (#42) — "something like n8n, with the
ability to build custom nodes if one isn't available." **Masteradmin only**, same as #42 — add a
third tab, **Flows**, alongside Browse / + New skill in that same panel, not a separate menu entry.

**What a "flow" actually is:** one trigger + an ordered, LINEAR chain of steps (no branching in v1
— confirmed scope). Each step calls one of AIDA's own existing tools (the "node library" — the
SAME tools already available in masteradmin chat, ~65 of them, each with a real JSON Schema for its
inputs). A step's config can reference an earlier step's actual output with
`{{step0.output.someField}}` syntax, resolved by the backend at run time — there is no
expression/scripting language beyond that simple field lookup.

```
GET /api/masteradmin/aida/flows/available-nodes
  → 200 { nodes: [{ name: "masteradmin_list_companies", description: "...", inputSchema: {...} }, ...] }
  The node palette. Approval-gated/destructive tools (anything with a `confirmed` field in its
  schema — e.g. dev_approve_job) are already excluded server-side; whatever comes back here is
  safe to drop into a flow.

GET /api/masteradmin/aida/flows
  → 200 { flows: [{ id, name, description, triggerType, triggerConfig, status, createdAt, ... }] }
  List view — note NO `steps` here (keep the list light); fetch one flow's full detail separately.

POST /api/masteradmin/aida/flows
  body: { name, description?, triggerType: "manual"|"schedule"|"webhook",
          triggerConfig?: { everyMinutes?: number } | { dailyAt?: "HH:MM" },  // omit entirely for manual; omit for webhook too — the secret is minted server-side
          steps: [{ toolName: string, config: object }, ...] }
  → 200 { flow: {..., steps: [...] } }
  → 400 if any toolName isn't in available-nodes, or steps is empty.
  Creating a "webhook" flow — do NOT send a trigger config; the server mints a real random secret
  and the created flow's `triggerConfig.webhookSecret` comes back in the response — show the full
  callable URL once, right after creation: POST https://<backend-host>/api/aida/flows-webhook/<flowId>/<webhookSecret>

GET /api/masteradmin/aida/flows/:id          → 200 { flow: {..., steps: [...] } }
PUT /api/masteradmin/aida/flows/:id          body: any of { name, description, triggerConfig, status: "active"|"paused", steps }
DELETE /api/masteradmin/aida/flows/:id       → 200 { ok: true }

POST /api/masteradmin/aida/flows/:id/run
  body: { testTriggerPayload?: object }
  → 200 { runId, status: "running" }
  "Test now" button — show this on EVERY flow regardless of its configured triggerType (schedule/
  webhook/whatsapp/email all run through this exact endpoint too, not just manual-trigger flows).
  Returns immediately, does NOT wait for the flow to finish (a step can genuinely take minutes, e.g.
  generate_document) — poll run status separately. For a whatsapp/email-trigger flow specifically:
  if any step references {{trigger.output.x}}, prompt for mock test data first (e.g. a small form —
  "from" + "body" for whatsapp, "from" + "subject" + "body" for email) and send it as
  `testTriggerPayload` so the test run exercises those steps with realistic values instead of
  nothing — a flow with no {{trigger...}} references doesn't need this prompt at all, just run it.

GET /api/masteradmin/aida/flows/:id/runs     → 200 { runs: [{ id, status, triggeredBy, startedAt, finishedAt, errorMessage }] }
GET /api/masteradmin/aida/flows/runs/:runId  → 200 { run: {...}, steps: [{ stepId, status, input, output, errorMessage, startedAt, finishedAt }] }
  Run history + a real per-step trace for debugging ("step 2 got THIS input, returned THIS, step 3
  never ran because step 2 failed").
```

**What to build:**
1. **Flows tab** (in the existing Skills panel): a list of existing flows (name, trigger type badge,
   active/paused toggle, last-run status) with a "+ New flow" button.
2. **Flow builder**: a visual canvas or a simple ordered list (your call on visual sophistication —
   a vertical list of step cards with drag-to-reorder is a perfectly reasonable v1, doesn't have to
   be a full node-graph canvas) where each step is: pick a tool from `available-nodes` (searchable by
   name/description/category — same categories as #42's Skills browse), then a config form generated
   FROM that tool's real `inputSchema` (same JSON-Schema-driven form-generation concept needed for
   Skills' own node config). For any field, allow typing a literal value OR picking "use output from
   step N" (a dropdown of earlier steps + a field-path input) — that's what becomes the
   `{{stepN.output.x}}` string sent to the backend. **A text field can mix literal text with ONE OR
   MORE `{{...}}` references** — e.g. `"Today: {{step0.output.presentCount}} present, {{step0.output.absentCount}} absent"`
   resolves to a real composed sentence, not just a bare value (confirmed working 2026-10-28). Only
   a field whose ENTIRE value is a single `{{...}}` reference, with nothing else around it, gets the
   raw typed value back (number/array/object) instead of a string — relevant if a step needs to pass
   a whole object/array from an earlier step into another tool's argument, not just build a message.
   **Skip rendering a `confirmed` field if a tool's schema has one** (`message_contact`/`send_email`/
   `reply_to_email` all do) — the backend always forces this to `true` for these specific tools when
   called from a flow (your own step config IS the confirmation), so a visible checkbox for it would
   be confusing and do nothing either way. **Also skip `includeAttachment` on `message_contact`/
   `send_email`** specifically — it means "attach whatever file a human just sent AIDA in this live
   chat," which can never apply to an unattended flow; the backend force-clears it to `false`
   regardless of what's sent, so don't offer it as a step option for these two tools at all.
   Also expose `{{trigger.output.path}}` as a third config option (alongside literal value / step
   output) for flows with a `whatsapp`/`email` trigger — e.g. a field-path input for
   `trigger.output.from` or `trigger.output.body` so a step can act on what actually arrived.
3. **Trigger picker** when creating a flow: Manual / Schedule (every N minutes, or daily at a
   specific time) / Webhook (shows the generated secret URL once, with a copy button — it is NOT
   retrievable again after creation unless you also expose `triggerConfig` on the detail GET, which
   you should, but still only show the full callable URL prominently once, since it's a bearer
   secret).
4. **Run history view**: per flow, a list of past runs (status, when, how triggered) — clicking one
   shows the real step-by-step trace (what each step received, what it returned, which step failed
   if any) — this is the main debugging surface for "why didn't my flow do what I expected."
5. **"Build a custom node" entry point**: when building a step, if the desired action isn't in
   `available-nodes`, a link/button to the SAME "+ New skill" flow already built in #42
   (`POST /skills/propose`) — describe it, it goes through AIDA's existing plan-then-build pipeline.
   Once that's approved and deployed (a real build-and-deploy cycle, not instant), the new tool
   appears in `available-nodes` automatically and can be added to the flow as a normal step — no
   special "pending node" UI needed for this gap.

**Not in scope for this pass:** branching/conditional steps, loops, and any visual node-graph/canvas
sophistication beyond what's needed to configure a straight linear chain — all deferred, confirmed
as v1 scope on the backend side already.

## 48. AIDA Flows step config — two real fixes from live testing (2026-10-28)

**Status: backend fixed and verified live (a real attendance-summary-by-email flow was built and
run end to end). This entry is the small frontend follow-up — one field to hide, one optional UX
improvement, nothing else in #47 changes.**

**Why this exists:** the Flows step-config form (#47) is already built and in use — live-tested it
by building a real flow (Manual trigger → `masteradmin_attendance_get_daily_summary` →
`send_email`) and hit two real bugs, both now fixed backend-side. One of them needs a small form
change; the other is optional.

1. **Hide `includeAttachment` entirely for `message_contact` and `send_email` steps** (required —
   the current form shows it, per screenshot, and it should never have been offered for these two
   tools in a flow). This field means "attach the file a human just sent AIDA in this live chat" —
   there is no live chat session in an unattended flow run, so it can never do anything. The backend
   now force-clears it to `false` regardless of what's sent, so leaving the checkbox visible is
   actively misleading (it looks like a real option; it silently does nothing). `reply_to_email`
   doesn't have this field at all, nothing to change there.

2. **Optional UX improvement — insert a reference INTO a text field, not just replace it.** Backend
   now supports mixing literal text with one or more `{{stepN.output.x}}` / `{{trigger.output.x}}`
   references in the SAME field — e.g. `"Today: {{step0.output.presentCount}} present, {{step0.output.absentCount}} absent"`
   resolves to a real composed sentence (confirmed live). Today's "Value / From earlier step" toggle
   looks like an either/or choice (type a literal value, OR pick one whole step-output reference) —
   if that's genuinely how it works, a user can still get a composed message today by just typing
   the `{{...}}` syntax directly into the "Value" text box by hand (no frontend change strictly
   required for this to work). But a better experience would let the "From earlier step" picker
   INSERT a `{{stepN.output.x}}` token at the cursor position inside an existing text value, so
   building a message like the one above doesn't require hand-typing the exact reference syntax.
   Purely a nice-to-have — skip it if it's not a quick addition.

**One more thing, still an open question from earlier, not yet decided — not a required change:**
the `confirmed` field for `message_contact`/`send_email`/`reply_to_email` is currently shown with a
custom "⚠️ confirmed" warning explaining it should be left on. It's functionally harmless (the
backend always forces it to `true` regardless of this toggle's state), but per #47's original spec
it could just be hidden entirely instead, same as `includeAttachment` above. Your call whether
that's worth doing — not blocking anything either way.

## 49. AIDA Flows v2 — friendly company picker + real DAG/branching canvas (NEW, 2026-10-28)

**Status: backend built. One SQL patch (`patch_18_ai_flows_dag.sql`) is written but NOT YET applied
to the live database — the DAG-specific parts of this (saving/loading `dependsOn`, the `skipped` run
status) won't work correctly until that's run. The rest (Part 1, the company picker) has no backend
dependency and can ship independently/first.**

**Why this exists:** a follow-up to #47 — three real asks: stop typing a raw company slug by hand
when configuring a cross-tenant step, make a real branching flow possible (not just a straight
line), and let AIDA build brand-new actions it doesn't have yet with less ceremony (that third part
is backend-only — the existing "+ New skill" flow from #47/#42 already covers it from the frontend's
side, nothing new to build there).

### Part 1 — Friendly company picker (small, no new endpoint)

Every `masteradmin_*` cross-tenant tool's `inputSchema` has a property literally named
`companySlug` (confirmed: this is injected identically by one shared wrapper for all ~27 of these
tools — the property name never varies). Today the step-config form renders this as a free-text
box, forcing you to know/type the exact slug (e.g. "sitara-drapes") by hand.

**Fix:** whenever the step-config form generator sees a property named exactly `companySlug` in
ANY tool's schema (check the property name, not the tool name — this works for every cross-tenant
tool automatically, present and future), render a real dropdown of company names instead of a text
box. Fetch the list from the already-existing `GET /api/masteradmin/companies` (same data the
Skills panel/company-switcher already use) — show each company's name, submit its `slug` as the
field's value. No other `inputSchema` property needs this special-case treatment; only the exact
name `companySlug`.

### Part 2 — "Build a custom action" — no frontend change needed

Confirmed: this is entirely a backend convention (new AI-built tools now land in
`src/aida/tools/actions/` and can auto-merge without a human approval step when their own tests pass
and the change stays narrowly scoped to that folder). The existing "+ New skill" entry point (#47,
item 5 / #42) already covers the frontend side completely as-is — nothing to add here. The only
visible difference: some newly-built actions will now show up in `available-nodes` noticeably
faster (no approval wait), which needs no UI change to work.

### Part 3 — Real branching (DAG), not just a straight line

The backend now supports a step depending on ANY number of earlier steps (not just "the one right
before it"), and multiple steps can share zero dependencies, meaning they run in PARALLEL
automatically (e.g. a "Sitara orders" step and a "Razorpay payments" step, both independent root
steps, both start at the same time) — then a later step (e.g. "Compare orders vs payments") can
depend on BOTH of them finishing, reading both of their outputs. This needs a real graph UI now, not
the vertical reorderable list #47 described as sufficient for a strictly linear v1.

**Recommended:** adopt a node-graph canvas library — **React Flow** is purpose-built for exactly
this (draggable nodes, connectable edges, pan/zoom, multiple connections in and out of a node,
natively) — rather than hand-rolling connection-drawing logic.

**How a connection maps to the data model:** dragging a connection FROM one step's output handle TO
another step's input handle is literally how that second step's dependency gets set — there's no
separate "pick your dependencies" dropdown to build. When you submit the flow, each step is just its
position in the `steps` array plus a `dependsOn` array of OTHER steps' ARRAY INDICES (not real ids —
real ids don't exist yet for steps you haven't saved), e.g.:

```
POST /api/masteradmin/aida/flows
body: {
  name: "...", triggerType: "schedule", triggerConfig: {...},
  steps: [
    { toolName: "masteradmin_sitara_get_orders", config: {...} },        // index 0 — no dependsOn = root, runs immediately
    { toolName: "masteradmin_get_razorpay_payments", config: {...} },    // index 1 — no dependsOn = ALSO a root, runs in parallel with 0
    { toolName: "compare_orders_vs_payments", config: {...}, dependsOn: [0, 1] },  // index 2 — waits for BOTH 0 and 1
    { toolName: "generate_document", config: {...}, dependsOn: [2] },
    { toolName: "send_email", config: {...}, dependsOn: [3] },
  ]
}
```

Omitting `dependsOn` entirely on a step (vs. sending an explicit empty array) matters: a step with
NO `dependsOn` field at all defaults to the OLD behavior (depends on whatever step comes right
before it in the array — this is what keeps every existing, already-saved flow working exactly as
before without needing to be rebuilt). Once you're building with the new graph canvas, **always
send an explicit `dependsOn` array for every step** (use `[]` for a deliberate parallel root) rather
than omitting it, so there's no ambiguity about what the canvas actually drew.

**Reading a flow back** (`GET /flows/:id`): each step in the response now includes
`dependsOnStepIds` — an array of other steps' REAL ids (not indices) once persisted. Use these real
ids to redraw the saved connections on the canvas (map each id back to that step's position/node).

**Referencing another step's output** — two forms both work, use the real step id form going
forward: the OLD `{{step0.output.fieldPath}}` (positional — still works for simple linear chains,
where "step 0" is unambiguous) and the NEW `{{step_<realStepId>.output.fieldPath}}` (stable,
branching-safe — always refers to the exact same step no matter how the graph is arranged). When a
config form lets you pick "use output from an earlier step," show the step's real node LABEL (e.g.
the tool's friendly name, "Sitara Orders," "Razorpay Payments") rather than "Step 2" — a position
stops being a meaningful human-facing concept once a flow branches — and insert the `{{step_<id>...}}`
form under the hood. Only an upstream step (one actually connected via an edge leading into this
step, directly or transitively) should be offered as a reference source — don't offer every step in
the whole flow regardless of connection.

**Run trace view** (`GET /flows/runs/:runId`): each step's status can now also be `"skipped"`
(new, alongside the existing `"completed"`/`"failed"`) — shown when an upstream dependency failed or
was itself skipped, so that step never ran at all. Render it visibly distinct from both success and
failure (e.g. a greyed-out/dashed state) — a run can be a genuine mix of completed, failed, AND
skipped steps in the same run (independent branches that don't depend on a failure keep completing
normally), so the trace view needs to show all three states clearly, not just a binary pass/fail per
step.

**Not in scope for this pass:** conditional/branching logic based on a step's OUTPUT value (e.g.
"only run this step if X > 10") — today's branching is purely about WHICH steps feed INTO which
others, not conditional execution paths.

## 50. Real tool category/subcategory (replaces #42's guessed categories) — SUPERSEDES PART OF #42

**Status: backend done, 2026-10-28.** The flat ~66-tool list (Skills browse panel + Flows node
palette, both backed by the same tool registry) was genuinely confusing to scan. `category` used
to be guessed from each tool's NAME (a `categorizeToolName()` heuristic in the backend) — that
heuristic is now gone entirely, replaced with real metadata declared directly on every tool
(`category`, and now also `subcategory` for groups big enough to need it). **If you already built
#42's browse view against the old category names, the exact label strings have changed** (see the
mapping below) — re-point the grouping logic at the new ones; nothing else about the endpoint's
shape changed.

```
GET /api/masteradmin/aida/tools
  → 200 { tools: [{ name, description, category, subcategory }, ...] }
  subcategory is null for most tools — only present where a category has enough tools to need a
  second level (see below). Group by category first, then by subcategory within it when present
  (render tools with no subcategory directly under the category, not in an "Other" bucket).

GET /api/masteradmin/aida/flows/available-nodes
  → 200 { nodes: [{ name, description, inputSchema, category, subcategory }, ...] }
  Same two new fields, for the Flows node palette (#47/#49) — group the node picker the same way.
```

**The real category list now** (was 10 guessed, loosely-named ones before — now 16, with 5 of them
subcategorized):

| Category | Subcategories | Was called (old, now gone) |
|---|---|---|
| Attendance, Projects, CRM, Inventory, Finance, HR | — | same names, unchanged |
| Sitara Drapes | Dashboard, Orders, Customers, Products, Weavers & Vendors, Purchase Orders, Finance | "Sitara Drapes" (flat, no subgroups) |
| Company Management | — | "Companies" |
| Communication | Email, WhatsApp, Contacts, In-App Messages | "Email & Contacts" / "Messaging" (now one category, properly split) |
| Memory | — | "Memory" (unchanged) |
| Accounting | — | "Zoho Books" |
| Developer Tools | — | "Coding Agent" |
| Documents | — | "Documents" (unchanged) |
| Web Research | — | "Web Research" (unchanged) |
| Data Visualization | — | "Charts" |
| Custom Actions | — | didn't exist before — where a brand-new, AI-built action (#16 part 2) lands by default |

**What to build/update:** a two-level grouped list (category header, subcategory sub-header where
present, tools underneath) instead of a flat category list — collapsible per category is a
reasonable default given how many there now are (16). This applies to BOTH the Skills browse panel
(#42) and the Flows node palette (#47/#49) since they share the same data shape now. No other
behavior changes — this is purely a grouping/labeling update.

## 51. Fix the "logged out after ~12-24 hours" issue — refresh tokens (both tenant and master admin)

**Status: backend done, 2026-10-29. This is the actual fix — nothing changes until the frontend
calls the new endpoints.** Root cause, confirmed directly in the code: access tokens (both tenant
and master-admin logins) have always expired after a fixed **12 hours**, and there was no refresh
mechanism at all — once expired, every API call just started failing with 401 until the person
logged in again by hand. That's now fixed with a standard refresh-token pair.

```
POST /api/:slug/users/login          (tenant — existing route, response shape changed)
POST /api/masteradmin/login          (master admin — existing route, response shape changed)
  → 200 { token, refreshToken, user/admin: {...} }
  Both now return a SECOND field, refreshToken, alongside the existing token. Store BOTH —
  refreshToken lasts 30 days, token (the one sent as `Authorization: Bearer <token>` on every
  normal API call, completely unchanged) still lasts 12 hours as before.

POST /api/:slug/users/refresh        (tenant — NEW)
POST /api/masteradmin/refresh        (master admin — NEW)
  body: { refreshToken }
  → 200 { token, refreshToken }                       (a FRESH pair — rotate your stored refreshToken too)
  → 401 { error: "..." }  — refresh token itself expired/invalid, or the account is no longer
                             active — this is the one case that genuinely needs a real re-login,
                             clear any stored tokens and send them to the login screen.
```

**What to build:** wherever API calls are made from (an axios instance, a fetch wrapper — whatever
this frontend already centralizes requests through), add the standard interceptor pattern:
1. On login, store both `token` and `refreshToken` (e.g. alongside each other in whatever storage
   already holds the session — localStorage/sessionStorage, same place `token` already lives).
2. On every 401 response from a normal API call (not from `/login` or `/refresh` themselves — don't
   loop), before giving up: call the matching `/refresh` endpoint with the stored `refreshToken`.
   - If it succeeds: store the new `token`/`refreshToken` pair, retry the ORIGINAL request once with
     the new token, and the user never sees anything — no redirect, no flash of a login screen.
   - If it fails (401 from `/refresh` itself): clear stored tokens and redirect to login — this is
     the only case where a real re-login is unavoidable (the refresh token itself is more than 30
     days old, or the account was deactivated).
3. Guard against a refresh stampede: if several API calls 401 around the same moment (common right
   when a token expires), don't fire multiple simultaneous `/refresh` calls — queue the other
   requests behind the first refresh in flight and retry them all once it resolves, a standard
   single-flight pattern for this exact scenario.

**Not in scope / known limitation (backend, not something to work around in the frontend):** there's
no "log out this device remotely" yet — a refresh token can't be individually revoked before it
naturally expires in 30 days. Not a blocker for this fix; flagged here so it's not assumed to exist.

## 52. AIDA Flows — a dedicated "Compare Datasets" config modal (replaces the generic form for this one node)

**Status: backend tool (`compare_datasets`) exists and is merged — not yet verified end to end,
because the generic step-config form has been blocking real testing (see the bugs below). This
entry is purely frontend — no backend change needed to ship it.**

**Why this exists:** the generic "Value / From earlier step" step-config form (#47/#48) works fine
for nodes whose fields are each a single literal value or a single step-output reference. It breaks
down for `compare_datasets`, which needs two ARRAY inputs (`leftRows`/`rightRows`, each a reference
to an earlier step's output), two plain field-NAME strings (`leftKey`/`rightKey` — never a
reference), an optional list of filter conditions, and an optional list of output-field mappings.
Live-tested this twice and hit two real, confusing bugs: (1) the reference fields (`leftRows`/
`rightRows`) weren't being included in the saved config at all, while the plain fields saved fine;
(2) a later attempt attached the reference-picker mechanism to the WRONG fields (`leftKey`/
`rightKey`, producing stray `leftKey_picker`/`rightKey_picker` keys with an empty, unresolved path),
while `leftRows`/`rightRows` were still missing entirely. Rather than keep patching the generic form
for this one oddly-shaped node, build one dedicated modal specifically for it.

**Trigger:** when the step-config panel opens for a step whose `toolName === 'compare_datasets'`,
show this dedicated modal INSTEAD of the generic auto-generated form. Every other node keeps using
the generic form unchanged — this is a one-off special case, not a rebuild of the step-config system.

**Layout — four plain-language sections, no raw JSON or `{{...}}` syntax visible anywhere:**

1. **"Compare..."** — two pickers, "Left side" and "Right side," each a dropdown of this node's OWN
   upstream connected steps (the same list already shown under "Runs after" — don't offer steps this
   node isn't actually connected to). Next to each, a small "which list" field (pre-filled with a
   best-guess default per known tool — e.g. default to whichever key in that tool's output isn't
   `count`; fall back to an editable text box if the tool is unrecognized) — this is the array field
   name (e.g. `payments`, `orders`). Internally these two pickers compose into the exact same
   `leftRows`/`rightRows` reference strings (`{{step_<id>.output.<path>}}`) the backend already
   expects — the user never sees or types that syntax.

2. **"Match them by"** — two plain labeled text boxes, "Left field" and "Right field" (these save as
   `leftKey`/`rightKey`), each with a short inline example (e.g. "e.g. orderId") so it's unambiguous
   these are plain field NAMES, not references. **Structurally important: these two inputs must never
   be reference-pickable** — no "From earlier step" toggle, no picker button, nothing that could
   attach a `{{...}}` token to them. That's exactly what went wrong last time.

3. **"Only keep matches where (optional)"** — a repeatable row: `[field name] [is / is not / greater
   than / less than] [value]`, with a "+ Add condition" link below. Builds the `rightFilters` array
   (`[{field, op, value}]`, `op` one of `eq`/`neq`/`gt`/`lt`) under the hood. Zero rows = omit the key
   entirely.

4. **"Include in the result (optional)"** — a repeatable row: `[Pull from: left/right] [field name] →
   [show as: label]`, with a "+ Add field" link. Builds the `projectFields` array
   (`[{as, from, field}]`). Zero rows = omit the key entirely (the tool already falls back to
   merging every field from both sides when this is left out).

5. **A small read-only preview** at the bottom of the modal showing the exact JSON that will actually
   be saved for this step — not editable, just a sanity-check so a mistake is visible before saving
   instead of silently producing an empty `{}` at run time like before.

**Saved payload must be exactly** `{leftRows, rightRows, leftKey, rightKey, rightFilters?,
projectFields?}` — matching `compareDatasets.js`'s real `inputSchema` field names precisely. No
`_picker`-suffixed or other extra keys should ever be written — those were leftover internal UI
state leaking into the saved config last time; this dedicated modal should own its own output
construction cleanly instead of reusing the generic form's internals.

**General pattern worth keeping in mind for later:** any future node whose inputs aren't simple
single values (another multi-array or multi-condition tool) should get its own small dedicated modal
the same way, rather than forcing it through the generic single-value form and hitting the same
class of bug again.

## 53. BUG FIX — #52's Compare Datasets modal still saves stale `leftKey_picker`/`rightKey_picker`

**Status: #52 is built and mostly working (the live preview correctly shows real
`leftRows`/`rightRows`/`leftKey`/`rightKey` values) — but live-tested saving it twice and both times
the actual saved config still contained `leftKey_picker`/`rightKey_picker` keys with a stale,
unresolved reference value (`{{step_..._output.}}`, empty path) — fields that don't exist anywhere
in #52's own UI. This is a real, blocking bug, not a one-off mistake.**

**Root cause:** the save handler is building its payload by spreading/merging onto whatever config
was previously loaded for this step (from before the modal was rebuilt, or from an earlier bad
save), then adding the new known fields on top — so any key that was EVER saved for this step in the
past keeps getting carried forward forever, even though the current UI has no way to produce or
show it anymore.

**Fix:** when saving a `compare_datasets` step, build the config as a **brand-new object containing
only** `{leftRows, rightRows, leftKey, rightKey, rightFilters, projectFields}` (omitting
`rightFilters`/`projectFields` entirely when empty, per #52) — never spread the step's previously-
loaded config into the new payload. Same applies when the modal first opens to edit an existing
step: only read the six known field names back out of the stored config; don't carry any
unrecognized key into the modal's local editing state at all, so there's nothing stale left to
re-save even by accident.

## 54. URGENT BUG FIX — the generic "From earlier step" picker never writes into the real field at all (affects EVERY node, not just Compare Datasets)

**Status: this is the actual root cause behind #53 and several other live-tested failures this
session — it is NOT specific to Compare Datasets. Confirmed on two completely ordinary nodes with
simple single-value fields (Make Pdf, Send Email), which rules out anything about #52's dedicated
modal. This is the single highest-priority fix in this whole batch — nothing that uses "From earlier
step" on ANY node can actually work until this is fixed.**

**Confirmed live** — a `make_pdf` step's saved config came back as:
```json
{ "title": "pdf", "title_picker": "{{step_..._output.}}", "text_picker": "{{step_..._output.}}" }
```
`text` and `rows` (both set to "From earlier step") are missing entirely — `title_picker`/
`text_picker` are present instead, and nothing anywhere reads a `*_picker` key.

A `send_email` step's saved config came back as:
```json
{
  "name": "shubham", "subject": "test", "body": "test",
  "to_picker": "{{step_..._output.}}", "name_picker": "{{step_..._output.}}",
  "subject_picker": "{{step_..._output.}}", "body_picker": "{{step_..._output.}}",
  "attachFileUrl_picker": "{{step_..._output.}}",
  "confirmed": true, "includeAttachment": false
}
```
`name`/`subject`/`body` saved correctly (left in "Value" mode) — but `to` and `attachFileUrl` (both
set to "From earlier step") are missing entirely, and EVERY field — even the ones that already saved
correctly — picked up a `_picker`-suffixed sibling key nobody reads.

**Root cause:** the "From earlier step" picker widget is writing its own internal selection state
into a shadow key (`<fieldName>_picker`) instead of writing the composed `{{step_<id>.output.<path>}}`
string into the actual field name the backend reads (`to`, `text`, `rows`, `attachFileUrl`, etc.).
The backend only ever resolves the real field names — a `*_picker` key is invisible to it. On top of
that, the path portion inside these shadow values is itself empty (`.output.}}`, nothing between
`output.` and the closing braces) — a second, compounding bug in the picker's own field-path input.

**Fix:** wherever the "From earlier step" picker commits a value (on selecting a step, typing the
field path, or both), it must write the final `{{step_<id>.output.<path>}}` string directly into the
SAME key the "Value" toggle would have used (`to`, `attachFileUrl`, `text`, `rows`, `leftRows`, etc.)
— never a separate `<fieldName>_picker` key. If a `_picker`-style key exists anywhere as internal
component state for the picker's own re-rendering, it must never be included in the object actually
sent to the save endpoint — only the real, backend-recognized field names belong in that payload.
This single fix should resolve every "From earlier step" field across every node in Flows at once —
re-test #52/#53's Compare Datasets node after this lands too, since it may turn out to be the same
root cause there as well, on top of #53's stale-key issue.
behavior changes — this is purely a grouping/labeling update.

## 55. Profile picture upload (masteradmin) — backend already built, needs a UI

**Status: backend done — `platform_admins` gained a `profile_picture_url` column
(`patch_19_platform_admins_profile_picture.sql`, needs running), `POST /api/masteradmin/login`'s
`admin` object now includes `profilePictureUrl`, and a new endpoint handles the upload. The Android
app already has this wired into a Profile popup card; this entry is the matching web-side UI.**

**Why this exists:** asked directly — a profile picture that's the same person across every surface
(the Android app and the masteradmin web panel), not something set separately per device.

**New endpoint:**
```
POST /api/masteradmin/profile-picture
  multipart, field name "file" — PNG/JPEG/SVG, 5MB max (same constraints as the existing company-logo
  upload already on this same page, reuse that same file-picker/validation pattern)
  Auth: masteradmin Bearer token (same as every other masteradmin call)
  → 200 { profilePictureUrl: "https://....blob.core.windows.net/branding-logos/profile-pictures/..." }
  → 400 { error: "file is required" }
```
The uploaded URL is stored server-side against the signed-in admin's own row — no separate "save"
step needed, the upload itself persists it. `POST /api/masteradmin/login`'s response now also
includes `admin.profilePictureUrl` (null until first set) — store it alongside whatever this page
already keeps from login (name/email), the same way.

**What to build:** wherever the masteradmin panel shows the admin's own identity (a profile menu,
settings page, or wherever is the natural home here), add:
- The current profile picture (or a plain placeholder circle if `profilePictureUrl` is null) —
  circular, clickable.
- Clicking it opens a file picker (image only), and on pick, immediately POSTs the file to the new
  endpoint — on success, update whatever local state/avatar display reads this value; on failure,
  show the error inline, same pattern as the logo-upload failure handling already on this page.

**Verification:** upload a real image, confirm the returned URL loads as a real picture (not a
broken image), and confirm a fresh login afterward shows the SAME picture without re-uploading —
proving it's actually persisted server-side, not just held in this session's local state.

## 56. A live "preview ready" toast/card while the AIDA panel is open — no backend work needed

**Status: the backend already does everything this needs — the moment a job's preview URL
resolves, it's persisted AND broadcast live over the exact same `aida:job` socket event every other
job update already uses (`previewResolver.js`'s `tryResolvePreviewUrl()` calls
`jobRunner.emitJobUpdate(updated)` the instant it finds one). This is purely a frontend addition:
react to a field that's already arriving on a socket event this page is presumably already
subscribed to for the Job panel's own live updates.**

**Why this exists:** today, finding out a preview is ready means either getting the WhatsApp ping
(easy to miss if you're not on your phone) or manually reopening the Job panel to check. If the AIDA
panel is already open and watching the live job stream, it should just show you right there — no
reason to make you go find out.

**What to watch for, on the existing `aida:job` socket listener:** an incoming job update whose
`result.previewUrl` (for `dev_repo_fix` / `user_reported_issue_build`) — or `result.previewUrls.
frontendUrl` / `result.previewUrls.backendUrl` (for `create_module`) — is present now but wasn't on
the previous update you had for that same job id. That transition (`null`/absent → a real URL) is
the actual "ready" moment, not just "the field exists" — a `create_module` job may legitimately
already carry a known `backendUrl` from the start (same fixed-slot URL `dev_repo_fix` gets
immediately) while `frontendUrl` is still pending, so compare against this job's own previous state,
not just presence.

**What to build:** a small dismissible toast/card — "🔗 Preview ready — `<job summary/moduleName>`"
with the real URL as a clickable link (and each additional link, frontend/backend, on `create_module`
jobs with both) — that appears the moment this transition is detected on the socket stream, stays
up for a reasonable interval (e.g. 8-10s, mirroring how a toast normally behaves on this page) or
until dismissed, and does nothing if the AIDA panel isn't open (which is already true for free — a
closed panel isn't subscribed to the socket event at all).

**Verification:** trigger a real `dev_repo_fix` job while the panel is open — since its preview URL
is known immediately, the card should appear right as the job reaches `awaiting_approval`. Separately
trigger a frontend-touching job and confirm the card appears 1-3 minutes later, once Azure's Static
Web Apps build actually finishes and the poller picks up the resolved URL — not before.

---

## 57. "Sign in with Microsoft" on the masteradmin login page (AIDA roadmap item 18 — MFA)

**Status: backend built and live-tested (routes respond correctly; not yet usable end-to-end — needs
real Entra app credentials, see below).** This is an ADDITIONAL, optional sign-in path next to the
existing email/password form — nothing about the current login changes for anyone who doesn't use it.

**What to build on the masteradmin login page:**
- A "Sign in with Microsoft" button alongside the existing password form. Clicking it just navigates
  the browser (full page redirect, not a fetch/XHR) to `GET /api/masteradmin/sso/login` — the backend
  takes it from there (redirects to Microsoft, then back).
- A new small route/page in this frontend app that Microsoft's sign-in flow eventually lands back on
  — whatever exact URL you choose, give that EXACT full URL to whoever configures this server's
  `MS_SSO_FRONTEND_CALLBACK_URL` env var (it's read verbatim, not derived from anything). On load, that
  page reads its own query string:
  - `?code=<opaque>` (success) — POST it as JSON to `POST /api/masteradmin/sso/exchange` with body
    `{ code }`. A 200 response is `{ token, refreshToken, admin: { id, name, email, profilePictureUrl } }`
    — store it exactly the way the existing password `/login` response is stored today, then redirect
    into the normal masteradmin app (same place `/login` sends a user after success). A 400 means the
    code was already used or expired (e.g. the page got reloaded) — show a plain "please sign in again"
    message with a link back to the login page, don't retry automatically.
  - `?error=<message>` (failure — e.g. no matching master admin account for that Microsoft identity, or
    the account isn't active) — show that message on the login page the same way a wrong-password error
    shows today.
- If a password-login attempt ever comes back `403` with `{ ssoOnly: true, ssoLoginUrl }` in the body
  (only possible for an account explicitly switched to Microsoft-only — not the default for anyone
  today), show a message pointing them at the "Sign in with Microsoft" button instead of a generic
  "wrong password" error.

**Why the extra round trip (`code` → `/sso/exchange`) instead of the callback just handing back the
real token directly:** keeps the actual session tokens out of the browser's URL bar/history/referrer
and any server access logs along the way — the `code` is single-use and expires in 60 seconds either
way, so there's nothing to gain by skipping this step.

**Real prerequisite before this works at all (not a frontend blocker, just can't be tested until
it's done):** a Microsoft Entra app registration with a delegated `openid profile email` scope and
this frontend's real callback URL registered as a redirect URI — `MS_SSO_TENANT_ID`/`MS_SSO_CLIENT_ID`/
`MS_SSO_CLIENT_SECRET`/`MS_SSO_REDIRECT_URI`/`MS_SSO_FRONTEND_CALLBACK_URL` all need to be set on the
server before `GET /api/masteradmin/sso/login` does anything but return a 503.

**Verification:** once the server-side env vars are set, click the button, complete a real Microsoft
sign-in, confirm it lands back in the masteradmin app logged in exactly like a normal password login
would; confirm a second sign-in (same Microsoft account) logs in instantly without any "create account"
step. Separately, reload the callback page after a successful exchange (so the `code` is replayed) and
confirm it shows the "please sign in again" message rather than erroring or hanging.

---

## 58. "Sign in with Microsoft" on EVERY company's tenant login page (AIDA roadmap item 18 Phase 2)

**Status: backend built — not yet usable end-to-end (needs real Entra app credentials; see below).**
Same idea as #57, but for regular company logins (every tenant, by default), not masteradmin — and
one real difference in the flow worth reading carefully before building this.

**What to build on the tenant login page** (the one at `/<slug>/login` or wherever a company's own
users sign in today):
- A "Sign in with Microsoft" button next to the existing password form. Clicking it does a full page
  redirect (not a fetch/XHR) to `GET /api/<slug>/users/sso/login` — note this one DOES need the
  company's slug in the URL (unlike masteradmin, which has no slug).
- **The callback page is SHARED across every company** (one fixed URL registered with Microsoft,
  the same for every tenant) — build ONE route/page for this, e.g. `/sso-callback.html`, and give that
  exact full URL to whoever sets `TENANT_SSO_FRONTEND_CALLBACK_URL` on the server. On load, it reads:
  - `?code=<opaque>&slug=<company-slug>` (success) — POST the code as JSON to
    `POST /api/tenant-sso/exchange` with body `{ code }`. A 200 response is
    `{ token, refreshToken, user: {...} }` — store it exactly like the existing per-company password
    `/login` response is stored today, then redirect into THAT company's app using the `slug` query
    param (since this one callback page serves every company, it needs the slug to know where to send
    the browser next — the existing password-login flow already knows the slug from the URL the person
    started on, this page has to read it back out of its own query string instead).
  - `?error=<message>&slug=<company-slug>` (failure) — show the message; if `slug` is present, offer a
    link back to that company's own login page.
- If a password-login attempt ever comes back `403` with `{ ssoOnly: true, ssoLoginUrl }`, show a
  message pointing at Microsoft sign-in instead of "wrong password" — same as #57, only relevant for
  an account explicitly switched to Microsoft-only later, not anyone today.

**Why this works for literally any company, with zero per-company Entra setup:** the Microsoft app
registration behind this is configured to accept sign-ins from ANY organization's Microsoft 365 AND
personal Microsoft accounts (outlook.com/hotmail.com) — so any tenant user can sign in with whatever
Microsoft identity they actually have, not just ones from your own organization. It still only ever
LOGS IN an existing user — the email on the Microsoft account has to already match an active user row
at that specific company, exactly like masteradmin's own SSO; it never creates a new account.

**Real prerequisite before this works at all:** a separate Entra app registration (registered as
"Accounts in any organizational directory and personal Microsoft accounts") plus
`TENANT_SSO_CLIENT_ID`/`TENANT_SSO_CLIENT_SECRET`/`TENANT_SSO_REDIRECT_URI`/
`TENANT_SSO_FRONTEND_CALLBACK_URL` set on the server — until then `GET /api/<slug>/users/sso/login`
just returns a 503 (confirmed live for a real company slug).

**Verification:** once configured, click the button from a real company's login page, sign in with a
Microsoft account whose email matches an existing active user at that company, confirm it lands back
in THAT company's app, logged in. Separately try a Microsoft account whose email doesn't match anyone
at that company and confirm it shows the "no matching account" message rather than creating one.

---

## 59. AIDA chat should show a job's result on its own, without being asked (new socket event)

**Status: backend built and live-verified 2026-11-10 — needs one small frontend listener to actually
show up live; without it, the message still appears on a reload (see why below).**

**The bug this fixes:** ask AIDA (in its own chat, not WhatsApp) to build something — it creates a job,
gives you the job id, and that's the last you hear from it. Once the job actually finishes (PR opened,
preview link resolved), nothing new ever showed up in the chat — you had to go ask "what's the status"
or open the separate Jobs panel. WhatsApp already gets a proactive "🔗 preview ready" message the moment
this happens; AIDA's own chat never did, because nothing on the backend ever wrote a follow-up message
into the chat transcript for it — only a raw `aida:job` event (meant for the Jobs panel, not the chat
feed) fired. That's now fixed server-side.

**What changed, concretely:** the moment a masteradmin-created job (`dev_repo_fix`, `create_module`,
etc.) lands at `awaiting_approval` with a real link to show (a PR, a live preview URL), the backend now:
1. Writes a real, persisted assistant message into that admin's own AIDA conversation (same table/API
   `GET /api/masteradmin/aida/conversations/:id/messages` already reads) — so it's there permanently,
   survives a reload, and needs no new endpoint to read.
2. Emits a NEW socket event, `aida:chatMessage`, to the same `masteradmin:<userId>` room the existing
   `aida:job` event already uses — fired live, the moment it happens, same room-join you already have.

**Event payload:**
```
socket.on("aida:chatMessage", (msg) => {
  // msg = {
  //   conversationId: "conv_...",
  //   role: "assistant",
  //   content: "🔗 \"My New Page\" is ready for review — Frontend: https://...\n(job job_...)",
  //   createdAt: "2026-11-10T04:22:50.586Z",
  // }
});
```

**What to build:**
1. Listen for `aida:chatMessage` on the socket connection you already hold open for `aida:job`/other
   real-time AIDA events (no new connection/room-join needed).
2. If `msg.conversationId` matches whichever conversation is CURRENTLY open on screen, append it to the
   visible message list immediately, styled exactly like any other AIDA assistant reply (it's plain
   text — the preview/PR link inside `content` should render the same way a link in a normal AIDA reply
   already does, whatever that existing handling is).
3. If it's for a DIFFERENT conversation than the one currently open (the admin switched chats, or has
   this one open on another device), it's up to you how visible to make it — at minimum, make sure that
   conversation moves to the top of the conversation list (its `last_message_at` is already bumped
   server-side, so `GET /conversations` already sorts it there — just re-fetch or re-sort that list on
   receiving the event) and/or show a small unread indicator on it, same as you'd handle an unread
   message in any chat-list UI.
4. No action needed for the "page was just reloaded, nobody's listening to the socket yet" case — the
   message is already a normal row in that conversation's history, so it shows up automatically next
   time `GET /conversations/:id/messages` is called for it, exactly like any other past message.

**Scope note:** this only fires for jobs created directly in masteradmin's own AIDA chat — a
tenant-created job (e.g. `user_reported_issue_build`) already has its own, separate notification path
into that tenant's Messages module, unrelated to this event; nothing new needed there.

**Verification:** ask AIDA in chat to build something small (a test page is fine), note the job id it
gives you, then either watch the open chat tab for the message to appear live once the job finishes, or
reload the page afterward and confirm the message shows up in that conversation's history either way.

---

## 60. CAJO Inventory — "Inward Outward" (two separate modals: send to / receive from a customer) + total stock value tile

**Status: backend built and live-applied to CAJO's real tenant database (cajo_erp) — all three SQL
patches (`patch_24_inv_stock_issues_customer.sql`, `patch_25_inv_stock_returns.sql`,
`patch_26_inv_stock_issues_returns_batch.sql`) have already been run against it, confirmed via
direct schema checks. Test suite passes (79/79). Revised twice, per explicit follow-up: (1) Inward
and Outward are two separate modals/forms, not one form with a signed quantity; (2) both modals now
support MULTIPLE items in one submission, not just one item at a time, and the Inward modal has no
unit-cost field at all.**

**The problem this solves:** when a manufactured product (e.g. a laser) has a part fail after
delivery, a replacement part today has no clean way to leave inventory — someone has to either
fudge it through a manual stock adjustment (which has no concept of "who it went to") or skip
recording it at all, leaving real stock figures wrong. This adds two proper actions — send a part
to a customer (deducts stock) and receive a part back from a customer (adds stock back) — each
with its own history to look back on.

**New section — "Inward Outward" (placed under Purchase Order in the Inventory nav, per the
request). Two separate modals/buttons inside it: "Outward" and "Inward" — do not merge them into
one form, they hit different endpoints and mean different things.**

### Outward — stock leaving for a customer (now supports multiple items per submission)

Pick a customer ONCE (reuse the CRM module's existing customer-picker — same data as
`GET /api/:slug/crm/customers` or wherever that list already comes from elsewhere in the app),
then add one or more item rows — each row picks an item (same data as
`GET /api/:slug/inventory/items`) and a quantity. A "+ Add item" button adds another row; each row
gets its own remove button. One shared optional notes/details field and one shared optional date
for the whole submission (not per-row). On submit:

```
POST /api/:slug/inventory/items/issue-batch
  body: { customerId, issueDate?, details?, lines: [{ itemId, quantity }, ...] }
  -> { batchId, results: [{ issueId, itemId, consumed: [...], item: { ...updated item, stock: <new LOWER stock> } }, ...] }
```

Each line is deducted independently (FIFO against that item's own stock lots) but all of them
share one `batchId`, so the history view can show "this one Outward transaction covered 3 items."
The WHOLE submission is validated up front (every item must exist, every quantity must be
positive, the customer id must exist if given) before anything is touched — if any line is
invalid, nothing in the batch is applied; show the 400 error inline rather than partially
submitting. The old single-item endpoint (`POST /items/:itemId/issue`) still exists and still
works unchanged, for anything else in the app still using it — this new batch endpoint is what the
Outward modal itself should call now.

Outward history:
```
GET /api/:slug/inventory/issues?customerId=&itemId=&dateFrom=&dateTo=
  -> [ { id, batchId, itemId, itemName, itemCode, quantity, issueDate, details,
         customerId, customerName, createdBy, createdAt }, ... ]
  Sorted newest first. All query params optional. customerName is a point-in-time snapshot,
  so it still shows correctly even if that customer is later renamed. Rows with no customerId
  (older/plain internal-consumption issues, from before this feature) are real too — show
  customerName as blank/"—" for those rather than hiding them. Rows sharing the same batchId came
  from one multi-item submission — group them under one entry in the history table (e.g. an
  expandable row listing each item) rather than showing N unrelated-looking single-item rows;
  batchId is null for older/legacy single-item rows, which just display as their own single row.
```

### Inward — stock coming back from a customer (now supports multiple items per submission)

Same shape as Outward: pick a customer once, add one or more item rows (item + quantity each),
one shared optional notes/details field and date for the whole submission. **No unit-cost field
anywhere in this form** — every line is valued at that item's own current average cost
automatically, the backend never asks for or accepts an override. On submit:

```
POST /api/:slug/inventory/items/receive-from-customer-batch
  body: { customerId, returnDate?, details?, lines: [{ itemId, quantity }, ...] }
  -> { batchId, results: [{ returnId, lotId, itemId, item: { ...updated item, stock: <new HIGHER stock> } }, ...] }
```

Same batch semantics as Outward's batch endpoint above (shared `batchId`, whole submission
validated before anything is applied). Each line ADDS to stock immediately (a real new stock lot
per line) — the returned quantity becomes normal stock again, available for a future
Outward/sale/assembly like anything else, not held in a separate pool. The old single-item endpoint
(`POST /items/:itemId/receive-from-customer`) still exists unchanged — this new batch endpoint is
what the Inward modal itself should call now.

Inward history (its own separate list, not merged with Outward's):
```
GET /api/:slug/inventory/returns?customerId=&itemId=&dateFrom=&dateTo=
  -> [ { id, batchId, itemId, itemName, itemCode, quantity, returnDate, details,
         customerId, customerName, createdBy, createdAt }, ... ]
  Same shape/sorting/filter/batch-grouping conventions as /issues above.
```

**UI suggestion:** two buttons ("Record Outward" / "Record Inward") opening their own modal. Inside
each modal, an "add item" row-list (item picker + quantity, with a way to add/remove rows) above
the shared customer/date/notes fields — like a simple line-item form, not a single-row form.
Either two separate history tables (Outward History / Inward History) or one combined table with a
Direction column (Outward/Inward) pulling from both endpoints — whichever reads more clearly; both
endpoints already return distinct, clearly-labeled data either way, with batchId telling you which
rows belong to the same submission.

**Inventory page — total stock value tile at the top:**

```
GET /api/:slug/inventory/items/summary
  -> { totalItems: <count>, totalStockValue: <number>, asOf: <timestamp> }
```

`totalStockValue` is the sum, across every item, of `stock × avgCost` (the same weighted-average
cost already shown per-item elsewhere in Inventory — there's no separate "sale price" field on an
item in this module, so this is a cost-basis valuation, not a sale-value one; worth labeling the
tile something like "Total Stock Value (at cost)" rather than implying it's sale value). Call this
once when the Inventory page loads (and again after any stock-changing action, same refresh
trigger you'd already use to re-fetch `GET /items`) and show it as a prominent summary tile/card
at the top of the page — a big number, similar treatment to any other summary stat the app already
uses elsewhere (e.g. a dashboard KPI tile), not buried in a table. An Inward return raises this
number, an Outward issue lowers it, same as the per-item stock figures already do.

**Verification:** submit a real Outward batch with 2+ items for one customer, confirm all items'
stock drops and all lines show up in `/issues` sharing one `batchId`; separately submit a real
Inward batch, confirm stock rises on every line and they show up in `/returns` sharing their own
`batchId` (a different list from Outward's); confirm the Inventory page's total-value tile
recalculates correctly after each action.

## 61. CAJO Purchase Order — Vendor list: "Total Value" column replacing Contact, and per-line "Total Value" rename

**Status: backend built and live (no new DB patch needed — both changes are computed, read-only
fields added on top of what already existed). Test suite passes (79/79). The currency-conversion
button that was originally bundled into this entry has been split out into its own entry (#62) —
build that one separately, it's unrelated to the two column changes below.**

**The problem this solves:** the Vendors list currently shows a "Contact" column that's just a
dash for every row (never populated), while the real useful number — how much has actually been
spent with each vendor — isn't shown anywhere at the list level. Separately, a Purchase History
line's "Total Lead Time" column was actually showing a MONEY figure (e.g. "INR 58,000" for 100
units at INR 580), not a lead time at all — a mislabeled column, not a real lead-time total.

### Vendor list — replace "Contact" with "Total Value"

```
GET /api/:slug/inventory/vendors
  -> [ { id, vendorCode, name, legalName, vendorGroup, contactName, email, phone, address,
         currency, ratingPrice, ratingQuality, ratingLeadTime, ratingAverage, notes,
         totalValue, totalValueCurrency, createdAt, updatedAt }, ... ]
```

`totalValue` is new — the sum, across EVERY purchase order ever placed with that vendor, of each
line's `(unitCost × quantityOrdered) + freightCost + importCharges`, with every PO's amount first
converted to `totalValueCurrency` (always `"INR"` right now) using that PO's own real historical
exchange rate as of its order date — so a vendor billed partly in USD and partly in EUR still gets
one correct, apples-to-apples total, not raw numbers added across currencies. In the Vendors table,
drop the "Contact" column entirely and show `totalValue` in its place (formatted as currency, e.g.
"₹62,500") — `contactName`/`email`/`phone` are still in the API response if needed elsewhere (e.g.
a vendor detail panel), just not as a list column anymore.

### Purchase History — rename the per-line "Total Lead Time" column to "Total Value"

```
GET /api/:slug/inventory/purchases/:id
  -> { ...purchase, items: [{ id, purchaseId, itemId, vendorItemCode, quantityOrdered,
         quantityReceived, unitCost, freightCost, importCharges, leadTimeDays,
         effectiveUnitCost, totalValue }, ...] }
```

`totalValue` is new on each purchase-item line — `(unitCost × quantityOrdered) + freightCost +
importCharges`, in that PO's own currency (not yet converted — see entry #62 for the separate
currency-display toggle that lets you view it in a different one). **Rename the column header from
"Total Lead Time" to "Total Value"** and bind it to this new field instead of whatever was computed
client-side before — `leadTimeDays` is a real, separate field (an actual day count) that's
unrelated and unaffected by this rename.

**Verification:** load the Vendors list, confirm "Contact" is gone and "Total Value" shows a real
number for a vendor with purchase history (and 0 for one with none); open a Purchase History entry
and confirm the column now reads "Total Value" with the same number that used to show under "Total
Lead Time".

## 62. CAJO — global currency-conversion toolbar button (CAJO-only)

**Status: backend built and live. Test suite passes (79/79). No DB patch needed — this reuses
`GET /api/:slug/inventory/fx-rates`, which already exists and already works the same way regardless
of which page calls it. This was originally drafted as part of entry #61 and is now its own
separate piece of work — unrelated to that entry's Vendor/Purchase-History column changes.**

**The problem this solves:** CAJO genuinely places purchase orders in a mix of currencies
(INR/USD/EUR) — that's staying as-is — but there's currently no way to glance at everything
converted into one currency at a time. A currency selector was first built embedded inside the
Vendors page, then revised per explicit follow-up: it needs to be a **global** control, not a
per-page one.

**This is NOT a per-page control.** It belongs in the app's main top toolbar (the same bar that
already has the bug-report button and similar global icons), not embedded inside the Vendors or
Purchase History pages themselves. Picking a currency there applies to every page in the app that
shows a money amount — the user shouldn't have to re-pick it per page.

**Scope it to CAJO only.** This toolbar icon/button should render only when the logged-in
company's slug is `cajo` — hide it completely for every other tenant. (Every other tenant's data
is plain single-currency INR already, so this control has nothing to do for them; CAJO is
currently the one real multi-currency case in the whole app.)

**Why one global fetch genuinely covers the whole app, not just Vendors/Purchase History:**
confirmed directly in the backend — currency as a real, stored concept exists ONLY on
`inv_vendors`/`inv_purchases` (CAJO's vendor/PO data). Every other money figure anywhere else in
the app (Sales prices, the Inventory stock-value tile, Manufacturing BOM costs, an item's
`avgCost`) is already stored in plain INR — there's no second currency hiding anywhere else to
convert. So the SAME rates from one `/fx-rates` call cover literally every screen: an INR figure
anywhere just multiplies by `rates['INR']`, same as a vendor's `totalValue` (entry #61) already
does.

**Implementation — a global currency-selection state** (React context, a small store, or
equivalent — whatever this app's existing global-state pattern is), set once from the toolbar:

```
GET /api/:slug/inventory/fx-rates?to=USD
  -> { to: "USD", rates: { INR: 0.012, EUR: 1.05, USD: 1 }, asOf: "2026-11-11T10:00:00.000Z" }
```

(Despite the URL living under `/inventory`, call this from the global toolbar component regardless
of which page is currently open — it's a cross-module endpoint in practice, just hosted there
because that's where currency data actually lives.) Persist the selected target currency (e.g. in
that global store, optionally mirrored to `localStorage` so it survives a refresh) and re-fetch
`/fx-rates` whenever it changes. `rates` has one entry per currency actually in use (plus the
target itself) — "multiply an amount in that currency by this number to get it in `to`."

**Every page that renders a money figure reads from this same global selected-currency state:**
- Vendors list `totalValue` and Purchase History's `unitCost`/`totalValue`/`effectiveUnitCost` (see
  entry #61) — using each amount's own real currency (`totalValue` is always INR; a PO line uses
  that PO's own `currency`).
- Inventory's stock-value tile, item `avgCost`, Sales prices, Manufacturing costs — all already
  plain INR, so always multiply by `rates['INR']`.

This is purely a view-time conversion — never calls any POST/PATCH, never changes what's actually
stored; switching back to the default (INR, or "off") just shows the original, un-converted
numbers everywhere again. Cache the last `/fx-rates` response per target currency so switching
pages doesn't force a re-fetch. If a particular currency comes back `null` in `rates` (a real
exchange-rate lookup failure), show that figure in its own original currency rather than guessing.

**Verification:** confirm the currency toolbar button is visible when logged into CAJO and
completely absent for any other tenant. Pick a target currency from the toolbar, then visit
Vendors, Purchase History, AND the Inventory stock-value tile (or any other page showing a money
figure) without touching the selector again — confirm all of them show converted amounts using the
same selection. Switch back to the default and confirm every page returns to its original figures.

## 63. Sitara Drapes — expense/PO receipt attachments, and an Orders export button

**Status: backend built and live-applied to Sitara's real production database (sitara_drapes) —
patch_27_sitara_attachments.sql has already been run against it, confirmed via direct schema
checks. Test suite passes (79/79).**

**The problem this solves:** today there's no way to attach a bill/invoice photo to an Expense, or
a supporting document to a weaver Purchase Order — both just sit as bare numbers with no proof
attached. Separately, the Orders page has no way to pull a date-ranged list out for someone who
needs the raw data (accounting, a one-off customer-data request, etc.) — the screenshot showing
the Expenses page (with no upload affordance at all, and no vendor names shown for any row either —
that's a separate, pre-existing display gap worth flagging to whoever owns that page, not part of
this spec) is what prompted this.

### 1. Expenses — attach a bill/invoice (photo or PDF)

In the "+ Add Expense" form (and the Edit form), add an attachment field — a file picker accepting
images and PDFs. On file select, upload it via the EXISTING generic upload endpoint (already live,
used elsewhere in the app for logos/profile pictures):

```
POST /api/:slug/upload   (multipart/form-data, field name: file)
  -> { url, name, type, size }
```

Then include the returned `url`/`name` when creating or updating the expense:

```
POST /api/:slug/sitara/expenses
  body: { vendorId, category, description?, amount, expenseDate?, attachmentUrl?, attachmentName? }

PATCH /api/:slug/sitara/expenses/:id
  body: { ...any of the above fields, attachmentUrl?, attachmentName? }
```

`GET /api/:slug/sitara/expenses` now also returns `attachmentUrl`/`attachmentName` per row (both
`null` for an expense with nothing attached). In the Expenses table, show a small "View receipt"
link/icon when `attachmentUrl` is present (opens the file in a new tab — it's a real URL, not
something that needs special handling) — no icon/column content at all when it's `null`. One
attachment per expense, not a multi-file gallery; re-uploading replaces the previous one (same
two-step upload-then-save pattern as everywhere else in the app that already does this).

### 2. Weaver Purchase Orders — attach a supporting document

Identical pattern, one level up (one attachment per PO, not per line item). In the "Add Purchase
Order" form:

```
POST /api/:slug/sitara/purchase-orders
  body: { weaverId, orderDate?, notes?, attachmentUrl?, attachmentName?, items: [...] }

PATCH /api/:slug/sitara/purchase-orders/:id
  body: { status?, notes?, attachmentUrl?, attachmentName? }
```

Same `POST /api/:slug/upload` flow as above to get the URL first. `GET /purchase-orders` and
`GET /purchase-orders/:id` both now include `attachmentUrl`/`attachmentName` on the PO object — show
the same "View document" link in the PO list/detail view.

### 3. Orders — export button, custom date range, XLSX/CSV

Add an "Export" button on the Orders page, opening a small picker: a date range (From/To) plus
optionally a format choice (Excel is the sensible default; CSV as a secondary option). On submit:

```
GET /api/:slug/sitara/orders/export?createdFrom=2026-11-01&createdTo=2026-11-11&format=xlsx
```

Downloads directly as a file (the response IS the file — `Content-Disposition: attachment`, so a
plain link/window-location navigation or a hidden-anchor-click pattern works, no need to handle the
response as JSON). Same filter params as the existing Orders list (`status`, `source`, `search`,
`productId` all work here too, in case you want "export exactly what's currently filtered/visible"
as a secondary convenience) — `createdFrom`/`createdTo` are the two that matter for "custom date
range," using the same date-picker component the Orders page might already have elsewhere.

**Exact columns, one row per product line (not one row per order)** — so quantity/price are precise
per product, not bundled into a summary string: Order Date, Order Number, Customer Name, Email,
Phone, Address (full address, one combined column), Product, Quantity, Unit Price, Line Total,
Order Status, Order Total, Channel. An order with multiple products produces multiple rows (same
order-level fields repeated on each), matching how a spreadsheet person would actually want to
pivot/filter this data.

**Verification:** attach a real photo to a new expense, confirm it saves and "View receipt" opens
the correct image; same for a PO document. Pick a real date range on the Orders export, confirm the
downloaded file's row count matches that same range filtered on the Orders list page, and that a
multi-product order appears as multiple rows with the right per-line quantity/price.

---

## 64. Inventory → "Inward Outward" — delete a transaction (with stock reversal + confirmation)

**Status: backend built and tested (79/79 tests pass).** Adds the missing Delete option on both
the Outward History and Inward History lists built in #60 above — today a submitted Inward/Outward
transaction can never be removed. Deleting correctly reverses the stock change it made (an Outward
delete adds the quantity back, an Inward delete deducts it again), atomically — either the whole
transaction's stock is reversed and every row removed, or (if the backend's safety check below
blocks it) nothing happens at all.

**Two endpoints per direction** — #60's history rows group a multi-item submission under one
`batchId`; which one to call depends on whether the row being deleted has a `batchId` or not:

```
DELETE /api/:slug/inventory/issues/:id            -- a single-line Outward row (no batchId, or
                                                       deleting just one line out of a batch)
DELETE /api/:slug/inventory/issues/batch/:batchId  -- a whole multi-item Outward transaction at once

DELETE /api/:slug/inventory/returns/:id            -- a single-line Inward row
DELETE /api/:slug/inventory/returns/batch/:batchId  -- a whole multi-item Inward transaction at once

  -> { success: true }   on success
  -> { error: "..." }    (400) if the backend's safety check refuses the delete (see below) — show
                          this message to the user as-is, it already explains why in plain English
```

**Since #60's history table already groups a batch under one entry** (an expandable row listing
each item, or one row with a child item list — whichever you built), put ONE Delete button on that
whole grouped entry: if the entry has a real `batchId`, call the `/batch/:batchId` endpoint; if
`batchId` is `null` (an older/legacy single-item row, or a submission that only ever had one line),
call the plain `/:id` endpoint with that row's own `id` instead. Either way it's one button per
history entry, not one per line inside it.

**Confirmation popup (required, per the original request) — before either call fires:**
"Are you sure you want to delete this transaction? This will reverse the stock change it made."
Only call the DELETE endpoint after the user confirms; cancel does nothing.

**After a successful delete:** remove that entry from the history list immediately and re-fetch
`GET /api/:slug/inventory/items/summary` (the total-stock-value tile from #60) plus whichever stock
figures are currently on screen for the affected item(s) — same refresh you already trigger after
any other stock-changing action in this module. Show a success toast/message. On a 400 error, show
that message in place of a generic failure (see below for what it actually means).

**Real safety check you'll see surfaced as a 400 — not a bug, explain it rather than retrying:**
an Inward (customer-return) transaction can't always be deleted — if some of the stock it added was
already sent back out via a *later* Outward transaction, reversing it would drive that stock
negative, so the backend refuses with: *"Some of this returned stock has already been issued back
out and cannot be safely reversed. Reverse or edit the later Outward transaction(s) first."* Outward
deletes don't have this limitation (reversing an Outward issue is always safe, regardless of what's
happened since) — only Inward deletes can hit this message.

**Verification:** submit a single-item Outward transaction, delete it from history, confirm the
item's stock and the total-stock-value tile both go back up to what they were before, and the row
disappears. Submit a multi-item Inward batch (2+ items), delete the whole batch via one button,
confirm every item's stock drops back down and both rows disappear together. Then: submit an Inward
transaction for item X, submit a later Outward transaction that consumes some of that same returned
stock, and confirm deleting the original Inward transaction now correctly fails with the message
above instead of corrupting stock.

---

## 65. Purchase Order — add a new line item to an already-created PO

**Status: backend built and tested (79/79 tests pass).** Today the Edit Purchase modal can only
edit the quantity/cost/etc. of a line that's already on the PO (`PATCH
/api/:slug/inventory/purchases/:purchaseId/items/:lineId`) — there was no way to add a brand-new
item to a PO once it had already been created. This adds that.

```
POST /api/:slug/inventory/purchases/:id/items
  body: { lines: [{ itemId, quantityOrdered, unitCost?, freightCost?, importCharges?,
                     leadTimeDays?, vendorItemCode? }, ...] }
  -> { ...purchase, items: [...every line on the PO, including the new one(s)] }
```

Same line shape as the "Make Purchase" form already uses when creating a PO (`POST
/api/:slug/inventory/purchases`'s own `lines` array) — reuse that same item-row UI (item picker +
quantity + unit cost, etc.) inside the Edit Purchase modal, behind an "+ Add item" button, so adding
a line to an existing PO feels the same as adding one while creating it. Accepts one or more lines
in a single call — if someone adds 2 new items before saving, send both in one `lines` array rather
than two separate calls. New lines start with `quantityReceived: 0`, same as a freshly-created PO.

**One real side effect worth knowing about:** if the PO was already marked "Received" and someone
adds a new (unreceived) item to it, the backend automatically moves its status back to "Partial" —
it's no longer accurate to call it fully received once there's real outstanding quantity on it
again. Refresh whatever shows the PO's status badge after this call succeeds, same as you already
do after `/receive-lines`. Adding an item to a cancelled PO is blocked with a 400 ("Purchase was
cancelled.") — show that inline rather than retrying.

**Verification:** open an existing PO that's already fully "Received," add a new item via the Edit
Purchase modal, confirm it saves, the new line appears in the PO's item list with 0 received, and
the PO's status badge now shows "Partial" instead of "Received."

## 66. Inventory → "Inward Outward" — Vendor support on Inward, and an Invoice Number field on both

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). Both SQL patches have
been run against the real tenant database. Builds directly on #60 above — read that one first for
the base Inward/Outward shape; this only adds new optional fields to the same endpoints.**

### Vendor support (Inward only)

Today's Inward modal only lets you pick a customer. Stock can also come back from a VENDOR (e.g. a
defective unit sent back for replacement) — add an optional vendor picker alongside the existing
customer picker in the Inward modal (same vendor data as wherever the Purchase Order module already
lists vendors, e.g. `GET /api/:slug/inventory/vendors`). **At least one of customer or vendor must
be picked — both may be picked together**, the backend rejects neither being set with a 400
(`"Select a customer or a vendor"`).

```
POST /api/:slug/inventory/items/:id/receive-from-customer
POST /api/:slug/inventory/items/receive-from-customer-batch
  body gains: vendorId? (alongside the existing customerId?)
  -> unchanged response shape

GET /api/:slug/inventory/returns?vendorId=...
  -> each row gains: vendorId, vendorName (alongside the existing customerId/customerName)
```

`vendorName` is a point-in-time snapshot (same reasoning as `customerName`) — it keeps showing
correctly even if that vendor is later renamed. Show both a Customer and a Vendor column in the
Inward history table; a row may have one, the other, or both filled in, blank/"—" for whichever is
absent. A vendor id that doesn't exist returns a 400 (`"Vendor not found"`) — show inline.

### Invoice Number (both Inward and Outward)

New optional free-text field on every Inward and Outward form — a single field per submission
(applies to the whole batch when multiple items are in one submission, not per line), max 100
characters (the backend 400s with `"Invoice number must be 100 characters or fewer."` past that,
show it inline).

```
POST /api/:slug/inventory/items/:id/issue
POST /api/:slug/inventory/items/issue-batch
POST /api/:slug/inventory/items/:id/receive-from-customer
POST /api/:slug/inventory/items/receive-from-customer-batch
  body gains: invoiceNumber? (string, optional, ≤100 chars)

GET /api/:slug/inventory/issues?invoiceNumber=...
GET /api/:slug/inventory/returns?invoiceNumber=...
  -> each row gains: invoiceNumber (string | null)
  ?invoiceNumber= does a partial, case-insensitive match — wire it into the same search/filter bar
  the Customer/Vendor filters already use, not a separate exact-match lookup.
```

Add an "Invoice Number" column to both the Outward and Inward history tables, and an "Invoice
Number" text input to both modals, right alongside the existing notes/details field. Leaving it
blank is fine everywhere — every existing row without one just shows blank/"—".

**Verification:** record an Inward return against a vendor only (no customer), confirm it saves and
shows the vendor's name in history with the customer column blank; record one against both a
customer and a vendor, confirm both show. Record an Outward issue with an invoice number, confirm it
shows in Outward history and that filtering by a partial/lowercase fragment of it still finds the
row. Try a 101-character invoice number and confirm the form shows the inline 400 error rather than
silently failing.

## 67. Executive Overview dashboard — KPI cards open a details list on click

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). No database changes
were needed at all.** Today clicking any of the 12 KPI cards on the Executive Overview dashboard
(Total Employees, Present Today, Absent Today, On Leave, Late Check-ins, Remote Workers, Open
Positions, In Pipeline, Interviews Today, Offers Released, Pending Approvals, Active Projects) does
nothing. This adds one endpoint that returns the real list of records behind whichever card was
clicked, so a click can open a modal/drawer showing that list.

```
GET /api/:slug/dashboard/kpi/:kpiKey?date=YYYY-MM-DD
  kpiKey: total_employees | present_today | absent_today | on_leave | late_checkins |
          remote_workers | open_positions | in_pipeline | interviews_today |
          offers_released | pending_approvals | active_projects
  date: optional, defaults to today

  -> 200 { kpiKey, title, count, columns: [{ key, label }, ...], rows: [{...}, ...], link }
     404 { error: "MODULE_DISABLED" }   — if that card's module isn't enabled for this company
     403                                 — if the logged-in user isn't a superadmin
     400 { error: "date must be in YYYY-MM-DD format" }
```

Call this when a card is clicked, using the same `date` the dashboard itself is currently showing
(so the list's `count` always matches the number already printed on the card — same filters, same
9:30 AM late-check-in rule, same day, every time). Render the returned `columns`/`rows` as a simple
table inside a modal or slide-over — `columns` already gives you the right header labels per card,
no per-kpiKey table layout needs to be hand-built on the frontend. Rows are capped at 500 (sorted
sensibly), but `count` always reflects the true total even when more than 500 exist — show both
("Showing 500 of 1,284") if they differ. `link`, when present, names an existing page/view this data
already has its own fuller view on (e.g. the Attendance or HR module) — show a "View in <module>"
button using it if you want a way to jump to the fuller page instead of just the inline list.

Two things worth knowing: **"Remote Workers" will currently always show 0 rows** — no attendance
record in this app is ever actually marked remote today, this is a pre-existing data gap, not a bug
in this endpoint. And **this whole endpoint is superadmin-only** (403 for anyone else), matching how
the Executive Overview page itself is already gated today.

**Verification:** for each of the 12 cards, click it and confirm the returned `count` exactly
matches the number already shown on that card for the same date; confirm a card whose module is
disabled for a given company 404s with `MODULE_DISABLED` instead of showing an empty list; confirm
a non-superadmin user gets a 403 rather than seeing the modal at all.

## 68. Sitara Orders — show the linked Razorpay payment ID (and order date) in the Orders list/detail

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). No database change —
this surfaces data that already existed (the orders page just never showed it).**

`GET /api/:slug/sitara/orders`, `GET /api/:slug/sitara/orders/:id`, and the existing
`GET /api/:slug/sitara/orders/export` now all return the same new field:

```
razorpayId: string | null   // e.g. "pay_U65KXvx1qEu4mx", or "pay_abc, pay_def" if more than one
                             // payment is linked to that order (rare), or null if none yet
```

`createdAt` was already on every order object returned by these same endpoints (the order's real
creation date/time) — nothing new needed there, just wire it into whatever view shows the Razorpay
ID.

**Where to show it:** add a "Razorpay Payment ID" column to the Orders list table (or into the
row's expandable detail / dropdown, whichever this page already uses for secondary fields), showing
`razorpayId` next to the order's `createdAt` date — this is specifically so a staff member can
reconcile an order against Razorpay's own dashboard by eye (same payment ID, same date) without
needing a separate tool. Show "—" when `razorpayId` is null (a payment hasn't been matched to that
order yet — this is a real, occasionally-expected state, not a loading glitch). If an order's
`razorpayId` contains a comma (more than one payment matched to it), that's worth flagging visually
(e.g. a small warning icon) since it usually means a duplicate/retried payment — worth a second
look, not necessarily wrong.

**Verification:** open the Orders list, confirm a recent order that has a real Razorpay payment
shows its payment id and date together; confirm an order with no payment yet shows "—" rather than
blank/undefined; cross-check one real ID against Razorpay's own dashboard to confirm it's the exact
same payment.

**FIX NEEDED (confirmed live 2026-12-02): the Orders search box doesn't find a Razorpay payment
ID, even though it correctly finds an order number.** The backend's `GET /orders?search=...`
already matches order number, customer name, AND a linked Razorpay payment id in one query
(confirmed directly against production — searching a real payment id through this exact endpoint
correctly returns its order). Since order-number search works but payment-ID search doesn't, the
Orders page is almost certainly filtering **client-side** over whatever order list it already has
in memory (likely checking only `orderNumber`/`customerName`), rather than sending every search
keystroke to the backend's `search` query param. Fix: make the search box always call
`GET /orders?search=<term>` (debounced as it already presumably does for order-number search) and
render whatever comes back — don't special-case or client-side-filter on top of it. This also means
the search box will then correctly find a payment by partial ID without any other code change,
since the backend already handles it.

## 69. Sitara Orders — show whether a payment was international, and a filter for it

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). New SQL patch
(`sql/patch_sitara_razorpay_payments_method_international.sql`) adds two nullable columns —
needs to be run once before this is populated with real data.**

**Real limitation worth knowing before building the UI**: Razorpay only flags international vs.
domestic for **card** payments (`card.international`) — UPI, netbanking and wallet have no such
concept at all (UPI is domestic-only by design), so those are always treated as "Local," not
"Unknown." In practice this means the badge/filter will mostly matter for the card-paid minority of
orders — most of this store's traffic is UPI, so don't expect it to show "International" often.

```
GET /api/:slug/sitara/orders
GET /api/:slug/sitara/orders/:id
GET /api/:slug/sitara/orders/export
  -> each order gains: isInternationalPayment: boolean   // true only for a card payment Razorpay
                                                          // itself flagged as international
GET /api/:slug/sitara/orders?international=true    // only international-payment orders
GET /api/:slug/sitara/orders?international=false   // only local-payment orders (default/most orders)
```

**Where to show it:** a small "International" badge/tag next to (or inside the same dropdown/detail
area as) the Razorpay Payment ID from #68 above — e.g. a small flag or globe icon with "International
Payment" text, shown only when `isInternationalPayment` is true (don't show a "Local" badge on every
other order, that would be visual noise for the common case). Add an "International only" toggle/
filter to the same filter bar the Orders page already has (Status/Source/Dates/Products), wired to
the new `?international=true` query param.

**One real backend step needed once, after this is deployed**: run `POST
/api/:slug/sitara/razorpay/backfill` once — this re-fetches every Razorpay payment ever (not just
recent ones) and fills in the new method/international columns retroactively, so older orders show
the correct badge too, not just ones captured after this shipped. The regular 10-minute scheduler
only covers the trailing 45 days on its own.

**Verification:** find (or wait for) a real order paid by an international card, confirm the badge
shows and `?international=true` includes it; confirm a UPI-paid order never shows the badge and is
excluded by `?international=true`; confirm `?international=false` returns the bulk of normal orders.

## 70. Manufacturing — link on-hold assemblies to the vendor Purchase Orders raised to cover them

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). Needs the SQL in
`sql/patch_mfg_assembly_purchase_links.sql` run once (new table, no FKs, no existing data touched).**

Builds on the existing "on-hold assembly" feature (an assembly created when component stock was
short — see its own Assembly page / shortages list). This lets someone record "I raised PO #123 to
cover the missing bolts on this on-hold assembly" and see that link from either side — the Assembly
page, or the Purchases page. **The link is pure tracking/bookkeeping — it never affects whether an
assembly is actually ready to build.** "Ready to build" always comes from real current stock, exactly
as it did before this feature existed; linking a PO to an assembly does not make it buildable by
itself, and an assembly can become buildable (stock simply arrived some other way) with no PO ever
linked at all.

### 1. Create a purchase AND link it to one or more on-hold assemblies in one step

`POST /api/:slug/inventory/purchases` gains an optional field, alongside the existing `lines`:

```
POST /api/:slug/inventory/purchases
{
  poNumber, vendorId, orderDate, expectedDate, invoiceNumber, currency, notes,
  lines: [ ... ],                      // unchanged — existing PO line items
  assemblyLinks: [                      // NEW, optional
    { assemblyId: "asm_123", componentItemId: "item_456", quantity: 10 },
    { assemblyId: "asm_789" }           // componentItemId/quantity are both optional
  ]
}
```

- `assemblyId` is required on every entry; the assembly must exist and must currently be `on_hold`
  (a 400 is returned by name otherwise: `"Assembly <number> is not on hold — only an on-hold assembly
  can be linked to a purchase."`).
- `componentItemId` is optional, but if given it must be one of the item IDs in this same PO's
  `lines` (400: `"componentItemId <id> is not one of this purchase's line items."`) — the idea being
  "this specific PO line is what's meant to cover that specific missing component."
- `quantity` is optional free-form bookkeeping (how many of that component this PO is meant to
  cover) — not validated against the actual shortage amount.
- A bad link in the array fails the WHOLE request before anything is created — no half-created
  purchase is ever left behind.

Response (200) is the existing purchase-creation shape plus one new array:

```
{
  ...existing purchase fields (id, poNumber, vendorId, status, ...),
  items: [ ... ],                       // unchanged
  assemblyLinks: [
    { id, assemblyId, purchaseId, componentItemId, quantity, createdBy, createdAt }
  ]
}
```

### 2. Link an EXISTING purchase to an on-hold assembly (from the Assembly page)

```
POST /api/:slug/manufacturing/assemblies/:id/purchase-links
{ purchaseId: "po_123", componentItemId: "item_456", quantity: 10 }   // componentItemId/quantity optional
```

- 404 if the assembly doesn't exist; 400 `"Only an on-hold assembly can be linked to a purchase."` if
  it isn't `on_hold`.
- 400 `"Purchase not found"` if `purchaseId` doesn't resolve.
- 400 `"componentItemId is not one of this purchase's line items."` — same rule as above.

Response (200) — the full assembly object (same shape `GET /assemblies/:id` already returns) plus its
current `linkedPurchases` (see shape in section 4 below), so the Assembly page can just replace its
local state with the response:

```
{ ...assembly fields, linkedPurchases: [ { linkId, purchaseId, poNumber, vendorName, status,
  componentItemId, componentName, quantityLinked, quantityReceived }, ... ] }
```

### 3. Unlink

```
DELETE /api/:slug/manufacturing/assemblies/:id/purchase-links/:linkId
```

- 404 if the assembly or that specific link (on that assembly) doesn't exist.
- **Not restricted to on-hold** — a link can be removed even after the assembly has been built or
  reversed (it's just correcting/tidying a historical record at that point).
- Response (200): same `{ ...assembly fields, linkedPurchases: [...] }` shape as section 2.

### 4. Seeing the links — Assembly page (GET endpoints)

`GET /api/:slug/manufacturing/assemblies` — every `on_hold` row now also carries:

```
linkedPurchases: [
  {
    linkId, purchaseId, poNumber, vendorName,
    status,              // the PURCHASE's status: pending | partial | received | cancelled
    componentItemId, componentName,   // null/null if the link wasn't tied to a specific component
    quantityLinked,      // the quantity recorded when linking (nullable, pure bookkeeping)
    quantityReceived,    // how much of that component has actually been received on that PO so far
                          // (null if componentItemId is null — nothing specific to check)
  }
]
```
(`completed`/`reversed` rows get `linkedPurchases: null`, same convention as their `shortages`/
`readyToBuild` fields.)

`GET /api/:slug/manufacturing/assemblies/:id` — now ALWAYS includes `linkedPurchases` in the same
shape as above (regardless of status — links are kept and still shown after an assembly is built or
reversed, for history; `shortages`/`readyToBuild` stay `on_hold`-only as before).

### 5. Seeing the links — Purchases page (GET endpoints)

`GET /api/:slug/inventory/purchases` — every purchase now also carries:

```
linkedAssemblies: [
  { assemblyId, assemblyNumber, name, status, readyToBuild }
  // status: on_hold | completed | reversed (the ASSEMBLY's status)
  // readyToBuild: true/false if status is on_hold (computed fresh from current stock), else null
]
```

New optional filter: `GET /api/:slug/inventory/purchases?forAssemblies=true` — returns only
purchases that have at least one assembly link (combinable with the existing `?status=`/`?vendorId=`
filters). Useful for a "Purchases for Manufacturing" view.

`GET /api/:slug/inventory/purchases/all-items` and `GET /api/:slug/inventory/purchases/:id` — every
purchase LINE now also carries:

```
assemblyLinks: [
  { linkId, assemblyId, assemblyNumber, name, status, quantity }
]
```
(empty array if that specific line isn't linked to anything — this only ever matches links that were
tied to that exact component via `componentItemId`; a link with no `componentItemId` only shows up
under the purchase's own `linkedAssemblies`, not under any one line.)

### 6. Real-time refresh

Creating/deleting a link emits the SAME existing socket events both pages already listen for —
`mfg:assembly_updated` (full assembly payload) and `inv:purchase_updated` (full purchase payload) —
so no new socket event name to wire up; both pages should already refresh on these if they're
handling them for any other reason (e.g. a build or a receive).

### Suggested UI

- **Assembly page** (on an on-hold assembly's detail view): a small "Linked Purchases" section
  listing each linked PO (number, vendor, status, which component, qty linked/received), with a
  "Link a purchase" button opening a small picker (search/select an existing PO, optionally pick
  one of its line items as the component, optionally enter a quantity) and an unlink (×) per row.
- **Purchases page**: a small badge/icon on any PO row that has `linkedAssemblies.length > 0` (e.g.
  "Linked to 2 assemblies"), expandable to show which ones and their status; add a
  "For Manufacturing" filter toggle wired to `?forAssemblies=true`.
- **Create Purchase modal**: an optional "Link to on-hold assembly" step — if the PO is being raised
  specifically to cover a shortage (e.g. reached via a "Buy this" action from the Shortages list),
  pre-fill `assemblyLinks` with that assembly/component already selected.

### How to test

1. Run `sql/patch_mfg_assembly_purchase_links.sql` once.
2. Create an on-hold assembly (insufficient stock + `allowOnHold: true` on `POST /assemblies`).
3. Create a purchase with `assemblyLinks` pointing at it — confirm the response includes the new
   link, and `GET /assemblies` now shows it under `linkedPurchases`.
4. From the Purchases side, confirm that same purchase's `linkedAssemblies` shows the assembly with
   the correct `readyToBuild` (should be `false` until real stock catches up).
5. Receive the purchase (or enough of it) — confirm `quantityReceived` updates and, once the
   assembly's actual stock requirement is met, `readyToBuild` flips to `true` — purely from stock,
   with the link untouched.
6. Unlink via the DELETE endpoint — confirm it disappears from both sides.
7. Delete the purchase entirely — confirm its links are gone from the assembly's `linkedPurchases`
   (deleting a purchase removes its links; deleting an on-hold assembly does NOT remove its links,
   they just stop resolving to anything useful on the purchase side).
8. Try linking a `completed` (not on-hold) assembly — confirm it's rejected with a clear error.

---

## 71. BUG FIX — "This assembly is for a Purchase Order" checkbox shows no PO dropdown

**Status: backend already supports this fully, no backend change needed — this is a pure
frontend gap.** On the Create Assembly modal (Manufacturing), ticking "This assembly is for a
Purchase Order" currently does nothing visible — no dropdown (and no free-text field) appears
for picking which customer PO this assembly batch is for, even though real, open customer POs
exist for the selected BOM. Confirmed by reading the code: `mfg_assemblies.customer_po_number`
is a plain, unenforced string column (no FK, matching the exact same "no foreign keys" pattern
used in prompt #70's purchase-links table) — `POST /assemblies` and `PATCH /assemblies/:id`
already accept any string for `customerPoNumber` and just store it as-is. The only missing
piece is the UI to let the user PICK a real customer PO instead of leaving the field with
nothing to select.

**Real data is already available** via the existing CRM endpoint:
```
GET /api/:slug/crm/customer-purchase-orders?status=open
```
Each row already includes everything needed to build this dropdown, with no new backend work:
```json
[{
  "id": "cpo_...", "poNumber": "PO-1042", "customerId": "...", "status": "open",
  "customerName": "Ishida Inspira", "customerEmail": "...", "totalQuantity": 5,
  "items": [
    { "id": "...", "bomId": "bom_...", "bomName": "Compact UV → Ishida Inspira LH Model",
      "assemblyQuantity": 5, "quantityFulfilled": 0, "unitPrice": ..., "lineTotal": ... }
  ]
}]
```

**One important thing to check FIRST, before touching any frontend code**: `GET /api/:slug/crm/*`
is gated behind the `crm` module (`requireModule('crm')` in `server.js`), which is SEPARATE from
the `manufacturing` module this screen otherwise lives under. If a company has Manufacturing
enabled but not CRM, this call 403s and the dropdown would correctly have nothing to show — for
Cajo specifically, confirm in masteradmin that the `crm` module is enabled for that company
before assuming this is purely a frontend bug. If CRM turns out to be disabled somewhere, the
fix below should still fail soft (see step 4), not break the checkbox/modal entirely.

```
Fix the Create Assembly modal so ticking "This assembly is for a Purchase Order" actually shows
a way to pick a real customer PO, instead of showing nothing.

1. Find the Create Assembly modal's "This assembly is for a Purchase Order" checkbox (Manufacturing
   module — the same modal with "Select BOM", "Assembly Name", "Quantity", "Will draw from" stock
   sections already built per prompt #8). When checked, call
   GET /api/:slug/crm/customer-purchase-orders?status=open (only once the BOM has been selected,
   since filtering below needs it).
2. Filter the returned list down to POs whose `items` array contains at least one entry with
   `bomId` equal to the currently-selected BOM's id — this is the same BOM shown at the top of
   the modal ("Compact UV -> Ishida Inspira LH Model" in the screenshot). Render each match as a
   dropdown option, something like "PO-1042 -- Ishida Inspira (needs 5, 0 fulfilled so far)" using
   that PO's `poNumber`, `customerName`, and the matching item's `assemblyQuantity`/
   `quantityFulfilled`. If zero POs match the selected BOM, show a plain inline message ("No open
   customer POs reference this BOM yet") rather than an empty/broken-looking dropdown.
3. On selecting a PO, store its `poNumber` (plain string, e.g. "PO-1042") as the value that gets
   sent as `customerPoNumber` in the existing POST /assemblies / PATCH /assemblies/:id request
   bodies -- no new field name, this is the exact field the backend already accepts and stores
   as-is (unvalidated, no FK) -- so no backend change is needed for the happy path.
4. Fail-soft handling: if the GET call 403s (CRM module not enabled for this company) or errors
   for any other reason, don't block the checkbox or the rest of the modal -- fall back to a
   plain free-text input for the PO reference (still mapped to the same `customerPoNumber` field)
   so manufacturing can still record a reference by hand even without CRM enabled.
5. Unchecking the box should clear whatever was selected/typed (send `customerPoNumber: null` on
   submit, matching today's behavior for assemblies with no PO).

Do not change anything about POST /assemblies' actual request shape beyond this `customerPoNumber`
string, and do not add any new backend endpoint -- GET /crm/customer-purchase-orders already
returns everything this dropdown needs.
```

### How to test

1. Confirm `crm` module is enabled for the company (Cajo) in masteradmin -- if it isn't, turn it
   on first; this dropdown fetch will 403 until it is.
2. Create an open customer PO (CRM module) with a line referencing the same BOM you're about to
   build an assembly from.
3. Open Create Assembly, select that BOM, tick "This assembly is for a Purchase Order" -- confirm
   the dropdown now appears and lists that PO (with customer name and needed/fulfilled quantity).
4. Create the assembly with that PO selected -- confirm `GET /assemblies/:id` shows the correct
   `customerPoNumber` string back.
5. Untick the box before submitting -- confirm `customerPoNumber` is sent as `null`/omitted.
6. Select a BOM with zero matching open customer POs -- confirm the dropdown shows a clear
   "no matching POs" message instead of appearing empty/broken.

---

## 72. Create Assembly — edit the component list (add/remove components) + a search bar

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). Needs no SQL —
reuses the existing `pending_details` JSON column, no schema change.** Today the Create
Assembly screen's "Required Components & Stock Sources" list (the "WILL DRAW FROM" section
shown in the screenshot) is a fixed, read-only reflection of the selected BOM's own lines —
there's no way to add a component the BOM doesn't have, remove one it does, or change a
quantity, just for this one batch. This adds exactly that, WITHOUT ever touching the BOM
itself (the master recipe stays exactly as it was before and after) — it's a one-off override
for this one build only.

**How it works, conceptually:** `POST /assemblies` already derives its component requirements
purely from `mfg_bom_lines` for the selected BOM. It now ALSO accepts an optional
`componentOverrides` array — when present, it REPLACES the BOM's lines entirely for this one
build (not a merge/patch of individual lines). The actual components consumed, recorded per
assembly in `mfg_assembly_items`, always reflect whatever was *actually* used — so every
existing traceability/history view (componentsUsed, per-unit component trace) already shows
the real, edited list with zero further changes needed there. For an **on-hold** assembly (not
enough stock yet), the override is saved in `pending_details` alongside the existing serial
data, and `POST /assemblies/:id/build` (the "build it now that stock arrived" action) replays
with that SAME saved override, not the BOM's current lines — so an edit made at creation time
survives all the way through to the eventual build.

### New/changed request shapes

**1. `POST /api/:slug/manufacturing/assemblies`** gains an optional field:
```
POST /api/:slug/manufacturing/assemblies
{
  bomId, quantityBuilt, name, customerPoNumber, notes, serialNumbers, componentSerials,
  allowOnHold,
  componentOverrides: [                 // NEW, optional
    { componentItemId: "item_123", quantityPerUnit: 2 },
    { componentItemId: "item_456", quantityPerUnit: 1 }
  ]
}
```
- Omit this field entirely (or send an empty array) to build with the BOM's own lines exactly
  as today — fully backward compatible, no behavior change for any existing caller.
- When given, it must be a **non-empty** array and it REPLACES the BOM's lines wholesale for
  this build — if you want "BOM's lines, but with one extra item," start from the BOM's own
  lines (already returned by `GET /boms/:id`) and add to that list client-side before sending
  it, rather than sending just the new item alone.
- Each entry needs a real `componentItemId` (validated against `inv_items` — 400 "Component
  item not found: ..." if not) and a positive `quantityPerUnit` (400 otherwise). No duplicate
  `componentItemId` within the array (400 "The same component appears twice in the list —
  combine them into one line instead.").
- Everything else about this endpoint — `allowOnHold`, the response shape, shortages, sockets
  — is completely unchanged.

**2. NEW endpoint — live availability preview for an edited (not-yet-saved) component list:**
```
POST /api/:slug/manufacturing/components/vendor-check
{
  lines: [{ componentItemId: "item_123", quantityPerUnit: 2 }, ...],
  quantity: 5          // the assembly's quantityBuilt
}
```
Same response shape as the existing `GET /boms/:id/vendor-check` (the one already powering the
screenshot's "WILL DRAW FROM" boxes):
```json
{
  "quantity": 5,
  "canBuild": false,
  "lines": [
    {
      "componentItemId": "item_123", "componentName": "Model R - Viva3088 RevA",
      "required": 5, "totalAvailable": 0, "sufficient": false,
      "vendors": []
    }
  ]
}
```
Call THIS endpoint (instead of the BOM-based one) for the "Required Components & Stock
Sources" preview the moment the user edits the list (adds/removes/requantifies a component) —
the BOM-based endpoint only ever reflects the BOM's own saved lines, so it can't preview an
edit that hasn't been saved anywhere yet. Validation errors (bad componentItemId, non-positive
quantity, duplicate) come back the same way as `POST /assemblies` above, as a 400 with a plain
`error` string.

### Frontend changes

```
On the Create Assembly modal's "Required Components & Stock Sources" section:

1. When a BOM is selected, seed an in-memory, EDITABLE component list from
   GET /boms/:id (its `lines`: componentItemId, quantityPerUnit, componentItemName,
   componentSerialTracked) -- this is the starting point, not a fixed display.
2. Add a search bar above the list (reuse the exact same item-search pattern the BOM Builder's
   own "+ Add Component" picker already uses against GET /api/:slug/inventory/items -- filter
   that list client-side by item code/name as the user types, same as there). Selecting a
   search result adds it to the in-memory list with a default quantityPerUnit of 1 (editable
   right after adding) -- skip adding it if that componentItemId is already in the list, or
   update the existing line's quantity instead of adding a duplicate.
3. Add a remove (x) control per row in the list, removing that component from the in-memory
   list. Don't allow removing the LAST remaining row -- an assembly needs at least one
   component (show a clear inline message instead of silently no-op'ing).
4. Let quantityPerUnit be edited inline per row (numeric input, must stay positive).
5. On ANY change to this in-memory list (add/remove/requantify), re-fetch availability via
   POST /api/:slug/manufacturing/components/vendor-check with the CURRENT in-memory list +
   the assembly's quantityBuilt, and re-render the "WILL DRAW FROM" boxes from that response --
   same rendering you already have for the BOM-based vendor-check response, just pointed at
   this new ad-hoc endpoint whenever the list has been edited away from the BOM's own lines.
   Debounce this call while someone is actively typing a quantity (e.g. on blur / a short
   delay), not on every keystroke.
6. On submit, compare the in-memory list against the original BOM lines it started from --
   if unchanged, don't send componentOverrides at all (cleaner payload, matches today's
   behavior exactly). If changed in ANY way (added, removed, or any quantity differs), send
   the CURRENT FULL in-memory list as componentOverrides -- not just the lines that changed.
7. This edited list is per-build only -- there is no "save back to the BOM" action here. If
   someone wants to make an edit permanent, that's a separate, existing flow (editing the BOM
   itself via PATCH /boms/:id) -- don't conflate the two in this UI.

Do not change anything about serial-number entry, the "This assembly is for a Purchase Order"
section (#71), or how the final POST /assemblies / POST /assemblies/:id/build calls work beyond
adding this one new optional field.
```

### How to test

1. Open Create Assembly, pick a BOM, confirm the component list matches the BOM's lines and a
   search bar is available above it.
2. Search for and add a component NOT in the BOM -- confirm it appears in the list with a
   default quantity, and the "WILL DRAW FROM" preview updates to include it (calling the new
   `POST /components/vendor-check`, not the BOM-based one).
3. Remove one of the BOM's own original components -- confirm it's no longer required and the
   preview updates accordingly. Try removing every row down to one and confirm the last one
   can't be removed.
4. Change a quantity -- confirm the preview's `required`/`sufficient` recompute for that line.
5. Submit with an edited list -- confirm the created assembly's actual component usage
   (`GET /assemblies/:id`'s `componentsUsed`) matches the edited list, not the original BOM.
6. Put it on hold (insufficient stock + edited list), then later build it via the existing
   "Build" action -- confirm it still uses the SAME edited list, not the BOM's current lines,
   even if the BOM itself was changed in the meantime.
7. Submit with the list unchanged from the BOM -- confirm the request does NOT include
   `componentOverrides` and behaves exactly as before this feature existed.
8. Try adding the same component twice, or a zero/negative quantity -- confirm the submit (and/or
   the live preview call) is rejected with a clear error.

---

## 73. Customer PO fulfilment is now based on real quantities, with partial progress

**Status: backend built and tested. No SQL change — the status CHECK constraint is unchanged
(no 'partial' value is ever stored), and `quantity_fulfilled` already existed as a column, it
was just never updated.** Previously a customer PO was marked "Fulfilled" the moment every
linked sale had *any* delivered delivery, regardless of how many units that covered — a PO for
50 units became "Fulfilled" after selling and delivering just 10. This is now based on actual
sold/delivered quantities per line, with a real partial state exposed to the frontend.

**No new fields are hidden behind a flag** — every existing caller of these endpoints
automatically starts receiving the new fields below; nothing has to opt in.

### Changed response shapes

**`GET /api/:slug/crm/customer-purchase-orders`** and **`GET /customer-purchase-orders/:id`**
— each PO gains a `fulfilment` object, and each item in `items[]` gains three new fields
(`quantityFulfilled` is unchanged as a field name, but is now always accurate — it equals
`quantitySold`):
```json
{
  "id": "cpo_1", "poNumber": "PO-1042", "status": "open",
  "fulfilment": {
    "ordered": 50, "sold": 10, "delivered": 10, "remaining": 40,
    "percent": 20, "state": "partial"
  },
  "items": [
    {
      "id": "cpoi_1", "bomId": "bom_1", "bomName": "...",
      "assemblyQuantity": 50,
      "quantityFulfilled": 10, "quantitySold": 10, "quantityDelivered": 10, "quantityRemaining": 40,
      "unitPrice": ..., "lineTotal": ...
    }
  ]
}
```
- `fulfilment.state` is `"open"` (nothing sold yet), `"partial"` (some progress but not fully
  sold-and-delivered), or `"fulfilled"` (every line fully sold AND delivered) — for a PO a human
  has set to `"closed"`/`"cancelled"`, `state` is just that same stored status, unchanged.
- The stored `status` column itself still only ever contains `open`/`late`/`fulfilled`/`closed`/
  `cancelled` (never `"partial"`) — `status` auto-flips to `"fulfilled"` only when
  `fulfilment.state` is `"fulfilled"`, and back to `"open"` if it no longer is (closed/cancelled
  are never auto-touched). Use `fulfilment.state`, not `status`, to show partial progress.

**NEW one-time endpoint**, needed because existing data's `quantity_fulfilled`/`status` are
currently wrong (always 0 / prematurely "Fulfilled"): `POST /api/:slug/crm/customer-purchase-orders/recalculate-fulfilment`
— no body, response `{ "success": true, "posRecalculated": 12 }`. Safe to call more than once
(it's the exact same recompute every sale/delivery change already triggers going forward, just
swept across every existing PO once). Call this once per company after this deploys.

### Frontend changes

```
1. Customer PO list/detail pages (CRM module): show real progress instead of just the raw
   status badge. Suggested: a small badge/label using `fulfilment.state`
   ("Open" / "Partial 10/50 (20%)" / "Fulfilled") -- build the "10/50" text from
   `fulfilment.sold`/`fulfilment.ordered`, not from `status` alone. A simple progress bar using
   `fulfilment.percent` works well here too.
2. Per PO line, the same idea at a smaller scale: show `quantitySold`/`assemblyQuantity`
   (e.g. "10 of 50 built & sold") and `quantityRemaining` if you want per-line detail.
3. The Create Assembly "This assembly is for a Purchase Order" dropdown (prompt #71) and the
   New Sale form's PO picker, if they already render `quantityFulfilled`/`assemblyQuantity`,
   need NO code change at all -- they'll automatically show correct numbers once this backend
   change is live, since they already read these exact field names.
4. One masteradmin/ops action: a button that calls
   POST /api/:slug/crm/customer-purchase-orders/recalculate-fulfilment once per company, to fix
   up existing POs' numbers. Can be a plain "Recalculate fulfilment" button on the PO list page,
   or just called once manually (curl/Postman) per company -- your call, it's safe to call
   more than once either way.
```

### How to test

1. Create a customer PO with one line ordering 50 units of a BOM.
2. Confirm `GET /customer-purchase-orders/:id` shows
   `fulfilment: { ordered: 50, sold: 0, delivered: 0, remaining: 50, percent: 0, state: "open" }`.
3. Build and sell 10 units against that PO (sale linked via `customerPoId`). Confirm the PO now
   shows `fulfilment: { ordered: 50, sold: 10, delivered: 0 or 10 depending on delivery, remaining: 40, percent: 20, state: "partial" }`
   and `status` is still `"open"` (NOT "Fulfilled").
4. Mark that sale's delivery as delivered. Confirm `fulfilment.delivered` becomes 10.
5. Sell and deliver the remaining 40. Confirm `fulfilment` now shows
   `sold: 50, delivered: 50, remaining: 0, percent: 100, state: "fulfilled"`, and `status` has
   auto-flipped to `"fulfilled"`.
6. Delete one of those sales. Confirm the PO's `status` flips back to `"open"` and
   `fulfilment` recomputes correctly (not stuck at "fulfilled").
7. On an existing (pre-this-deploy) PO with wrong/zero `quantityFulfilled`, call
   `POST /customer-purchase-orders/recalculate-fulfilment` once, then re-fetch that PO and
   confirm its numbers are now correct.
8. Manually set a PO's `status` to `"closed"` or `"cancelled"` — confirm neither ever auto-flips
   it back to `"open"`/`"fulfilled"` regardless of sales activity, and `fulfilment.state` just
   mirrors that stored status.

---

## 74. Items page tile should show CURRENT stock value, not total purchase spend — move spend to Ops Dashboard

**Status: backend needs no new logic for the stock-value fix — the correct endpoint already
existed (`GET /items/summary`, unchanged). One new endpoint added for the spend figure.** On the
Items page, the "Total Stock Value (at cost)" tile (₹17,81,34,030.84 in the screenshot) is
actually showing the total value of everything ever **purchased** (ordered/delivered PO value,
summed across every purchase order ever placed) — not the value of what's currently sitting in
inventory. Those are two different numbers: a fully-consumed/sold item still counts toward
"total ever purchased" forever, but should count as **zero** toward "value of stock on hand."

**The fix is a data-source swap, not new backend work for the Items page:**
- `GET /api/:slug/inventory/items/summary` already returns exactly "value of what's on hand":
  ```json
  { "totalItems": 473, "totalStockValue": 1234567.89, "asOf": "2026-12-09T..." }
  ```
  `totalStockValue` = sum over every item of `stock × avgCost` (today's stock on hand, valued at
  each item's own weighted-average cost, already in INR). Whatever the Items page tile is
  currently wired to (looks like a client-side sum of purchase-order line totals), point it at
  this endpoint's `totalStockValue` instead.

**New endpoint, for the Ops Dashboard's "Total Spend" tile (the number being removed from Items):**
```
GET /api/:slug/inventory/purchases/summary
```
```json
{ "totalSpend": 17813403.84, "totalOrderedValue": 19500000.00, "currency": "INR", "asOf": "2026-12-09T..." }
```
- `totalSpend` = total **delivered** value across every PO line ever placed (what's actually
  been received and paid for, in effect) — this is almost certainly the number you want for a
  "Total Spend" tile.
- `totalOrderedValue` = total **ordered** value (includes stuff still in transit/undelivered) —
  keep this around in case Ops Dashboard wants an "On Order" or "Committed Spend" tile too, but
  don't label it "Total Spend."
- Both are converted to INR using each PO's own historical order-date FX rate (same approach the
  Vendors page's "Delivered Value" column already uses), so this is safe to sum even though
  vendors are billed in a mix of currencies.

```
Frontend changes:
1. Items page: swap the "Total Stock Value (at cost)" tile's data source to
   GET /api/:slug/inventory/items/summary's `totalStockValue` field (current stock × avg cost),
   instead of whatever purchase-based sum it reads today. Keep the currency-toggle behavior the
   same if it already converts this tile using GET /inventory/fx-rates.
2. Ops Dashboard: add a "Total Spend" tile reading `totalSpend` from the new
   GET /api/:slug/inventory/purchases/summary. Optionally add a second "On Order" / "Committed"
   tile from the same response's `totalOrderedValue` if there's room for it.
3. No change needed to the Vendors page — its per-vendor `totalValue`/`orderedValue` columns are
   unchanged (same numbers as before, just now computed through a shared helper backend-side).
```

### How to test

1. `GET /api/:slug/inventory/items/summary` — confirm `totalStockValue` is noticeably smaller
   than the old Items-page tile number whenever meaningful stock has been sold/consumed (it
   should reflect only what's on hand today).
2. `GET /api/:slug/inventory/purchases/summary` — confirm `totalSpend` is close to (for an
   INR-only tenant, exactly) the old Items-page tile number, since that's the same
   all-time-purchases figure, just relabeled and relocated.
3. Confirm `GET /api/:slug/inventory/vendors` still returns the same `totalValue`/`orderedValue`
   per vendor as before this change (no regression from the shared-helper refactor).

---

## 75. Assembly — "Add Document" button (attach PDFs/photos to an assembly)

**Status: backend built and tested (79/80 tests pass, 1 pre-existing skip). SQL approved and run
(`sql/patch_mfg_assembly_documents.sql`) — new table `mfg_assembly_documents`, nothing else
changed.** Lets a user attach any number of documents (test reports, QC certs, delivery
challans, PDFs, photos) to an assembly, on any assembly at any status (on-hold, built, even
reversed) — documents are just paperwork, they never touch stock, cost, or quantities.

**How it works:** upload the file first through the already-existing generic upload endpoint,
then record it against the assembly:

**1. Upload the file (existing endpoint, unchanged):**
```
POST /api/:slug/upload
Content-Type: multipart/form-data, field name "file"
```
Response:
```json
{ "url": "https://.../tenant-uploads/acme/173...-ab12.pdf", "name": "QC-Report.pdf", "type": "application/pdf", "size": 284113 }
```

**2. Attach it to the assembly (NEW):**
```
POST /api/:slug/manufacturing/assemblies/:id/documents
{ "fileUrl": "<url from step 1>", "fileName": "<name from step 1>", "fileType": "<type from step 1>", "fileSize": <size from step 1> }
```
Response: the full assembly object (same shape `GET /assemblies/:id` returns) plus the updated
`documents` array:
```json
{ "...assembly fields...", "documents": [
  { "id": "mad_...", "assemblyId": "asm_...", "fileUrl": "https://...", "fileName": "QC-Report.pdf",
    "fileType": "application/pdf", "fileSize": 284113, "createdBy": "user_...", "createdAt": "2026-12-09T..." }
] }
```
400 if `fileUrl` or `fileName` is missing; 404 if the assembly doesn't exist.

**3. Remove a document (NEW):**
```
DELETE /api/:slug/manufacturing/assemblies/:id/documents/:docId
```
Same response shape as above (assembly + remaining `documents`). 404 if the assembly or that
specific document doesn't exist.

**4. `GET /api/:slug/manufacturing/assemblies/:id`** (existing endpoint) now also returns
`documents` (same array shape as above, newest first) alongside the fields it already returns
(`units`, `items`, `componentsUsed`, `shortages`, `readyToBuild`, `linkedPurchases`).

**5. `GET /api/:slug/manufacturing/assemblies`** (the list endpoint) now also returns a
`documentCount` (number, 0 if none) on every row — NOT the full `documents` array (that would mean
fetching every document on every assembly just to render a list) — just enough to show a badge
and know whether "no documents yet" vs "has documents."

```
Frontend changes:

1. Assembly LIST page: add a small "Add Document"/paperclip icon-button on each row (next to the
   existing per-row actions). Clicking it, without navigating into the assembly, should:
   a. Open a file picker.
   b. POST the file to /api/:slug/upload, then POST the result to
      /api/:slug/manufacturing/assemblies/:id/documents (same two-step flow as below).
   c. Update that row's `documentCount` locally (or just refetch the list) and show a small badge
      with the count (e.g. a "3" next to the paperclip, hidden/zero-state when documentCount is 0).
   This is a quick-add shortcut — it does not need to show the existing documents list inline on
   the row; viewing/removing individual documents stays in the detail/edit view (step 2 below).
2. Assembly DETAIL/EDIT view: add a full "Documents" section (e.g. near "Order all missing" / the
   component list) that:
   a. Has its own "Add Document" button -> file picker -> same two-step upload-then-attach flow.
   b. Renders the assembly's `documents` list: file name (clickable -> opens fileUrl in a new
      tab), file type/size, uploaded-by/date, and a remove (x) button per row that calls
      DELETE /api/:slug/manufacturing/assemblies/:id/documents/:docId.
3. Both buttons work identically whether the assembly is on-hold, built, or reversed -- don't hide
   or disable either one based on assembly status.
4. Listen for the existing `mfg:assembly_updated` socket event to keep both the list's
   `documentCount` badges and the detail view's documents list in sync when another user
   adds/removes a document.
```

### How to test

1. On the Assembly LIST page, click the paperclip/Add Document icon on any row, pick a PDF.
   Confirm the row's badge count goes from 0 (or hidden) to 1 without navigating away from the
   list.
2. Open that same assembly's detail/edit view — confirm the document just added from the list row
   shows up in its Documents section too (same underlying data, just two entry points).
3. From the detail view, click "Add Document" and add a second file. Confirm both are listed,
   newest first, and the list page's badge for that row now shows 2.
4. Click a document's name/link — confirm it opens the actual uploaded file.
5. Remove a document from the detail view — confirm it disappears from the list and the list
   page's badge count decrements, both surviving a refresh.
6. Try adding a document to an assembly in each status (on_hold, completed, reversed), from both
   the list-row button and the detail view — confirm it works the same in all three (no "can't
   edit a reversed assembly" block, since documents aren't an edit to the build itself).

---

## 76. BUG — Edit Assembly's "Swap" component reverts after Save Changes

**Status: backend confirmed correct, no backend change needed — this is a frontend state bug.**
`PATCH /api/:slug/manufacturing/assemblies/:id` already fully supports replacing the component
list via `componentOverrides` (same contract as #72's Create Assembly editor) — I verified the
whole path: when `componentOverrides` is sent, it's validated and saved into the assembly's
`pending_details.componentOverrides`, and that saved value is what both the PATCH response and
every later `GET /assemblies/:id` return (`pendingDetails.componentOverrides` in the JSON). There
is no backend path that discards or reverts a swapped component once it's actually received in
the request body.

**So the bug is in the Edit Assembly modal's Save handler**, most likely one of:
- The "Swap" picker updates a different piece of state than the one the Save handler reads from
  when building the `componentOverrides` payload (e.g. it updates the component list that drives
  the "WILL DRAW FROM" preview boxes, but Save serializes a separate/stale copy of the component
  rows that never received the swap).
- The Save handler's "did the list change from the original?" check (see #72 step 6 — "if
  unchanged, don't send componentOverrides at all") is comparing against the wrong baseline in
  Edit mode and wrongly concludes nothing changed, so it omits `componentOverrides` from the
  PATCH body entirely — which makes the backend fall back to the assembly's previously-saved
  list (the old, un-swapped one), exactly matching "reverts to the old part".

```
Debug the Edit Assembly "Swap component" flow — after swapping a component and clicking Save
Changes, the swapped component reverts to the old one instead of persisting.

1. Open DevTools Network tab, open Edit Assembly, swap one component for another, click Save
   Changes. Find the PATCH /api/:slug/manufacturing/assemblies/:id request and inspect its body.
2. Check whether `componentOverrides` is present in that body at all, and if so, whether it
   contains the NEW (swapped-to) componentItemId or the OLD one.
   - If `componentOverrides` is missing entirely: the "has the list changed?" comparison before
     submit is wrong for Edit mode — fix it to compare against the list as currently rendered in
     the modal (including the swap), not against the BOM's original lines or some other stale
     baseline. When in doubt for an edit flow, simpler and safer is to always send the full
     current `componentOverrides` list on Save, skipping the "only send if changed" optimization.
   - If `componentOverrides` is present but still has the OLD componentItemId: the Swap action
     isn't writing into the same state array the Save handler reads from. Find where Swap updates
     state vs. where Save reads the component list, and make them the same source of truth.
3. Once the PATCH body is confirmed correct (contains the new componentItemId), re-open the
   assembly and confirm the swapped component is now shown and the backend didn't revert it —
   this closes the loop without needing any backend change, since the backend already persists
   and returns whatever componentOverrides it was sent.
```

### How to test
1. Edit an on-hold assembly, swap a component, Save Changes, re-open the assembly — confirm the
   new component is shown, not the old one.
2. Confirm the "WILL DRAW FROM" / shortages preview for the swapped component matches what's
   actually saved after reopening (no mismatch between the preview shown before Save and the
   persisted result after).
3. Swap a component, then also change quantityPerUnit on another row in the same Save — confirm
   both changes persist together.
4. Repeat for a BUILT (not on-hold) assembly if Swap is enabled there too — confirm the rebuild
   actually consumes the newly-swapped component (check `GET /assemblies/:id`'s `componentsUsed`
   after saving), not the original one.

---

## 77. Traceability — serial numbers on the Assembly list, "add serial later", documents, sold/delivered status

**Status: mostly backend changes, some ALREADY existed and just needs frontend wiring — see the
breakdown below.** This covers four related asks together since they're all "make the Assembly ↔
Traceability pages show more of what the backend already tracks."

### 1. Optional serial number at Create/Edit Assembly — ALREADY SUPPORTED, no backend change
`POST /assemblies` and `PATCH /assemblies/:id` already accept an optional `serialNumbers` array
(one entry per unit built, e.g. `["SN001", "SN002"]` for a quantityBuilt of 2) — any entry can be
left blank/omitted, nothing is required. If the Create/Edit Assembly screen doesn't currently show
a per-unit serial number input, add one (optional, clearly labeled "optional" — don't block
submit if left blank).

### 2. Add a serial number LATER, from the Traceability page — ALREADY SUPPORTED, no backend change
```
PATCH /api/:slug/manufacturing/units/:unitId
{ "serialNumber": "SN12345" }
```
Works on any unit, any time, whether or not it had a serial already — sending `null`/`""` clears
it instead. 400 with `{ error: 'Serial number "SN12345" is already in use' }` if that serial is
already assigned to a different unit. If the Traceability page doesn't currently have an "add/edit
serial number" control for a unit that has none, add one wired to this endpoint.

### 3. Assembly list — show the serial number(s) under the assembly number — NEW backend field
`GET /api/:slug/manufacturing/assemblies` (the list endpoint) now returns a `serialNumbers` field
on every row: an array of whatever serial numbers are assigned to that assembly's units (empty for
an on-hold assembly, since it has no units yet; also empty if units exist but none were given a
serial). Example for `ASM-0066` (quantityBuilt 3, one unit serialized so far):
```json
{ "id": "...", "assemblyNumber": "ASM-0066", "quantityBuilt": 3, "serialNumbers": ["SN0091"], ... }
```
```
On the Assembly list (the screenshot's rows — ASM-0066, ASM-0067, etc.), show the assigned serial
number(s) below the assembly name/number, e.g.:

  Ishida Atlas RH Model
  ASM-0066 · SN0091
  [Completed]

Rules:
- If serialNumbers is empty, show nothing extra (don't print "No serial" — keep it clean).
- If there's exactly one serial, show it directly as above.
- If quantityBuilt > 1 and MULTIPLE units are serialized, don't try to cram a list of serials
  into the row — show a compact form like "3 serialized" (serialNumbers.length) and let the
  existing expand/detail view (which already lists each unit) show the individual serials.
```

### 4. Traceability — assembly documents, and sold/delivered status — NEW backend fields
Two traceability-relevant endpoints gained new fields:

**`GET /api/:slug/manufacturing/units/:serial`** (look up a unit by its serial number — the
traceability page's main lookup) now returns:
```json
{
  "unit": {
    "id": "...", "assemblyId": "...", "unitNumber": 1, "serialNumber": "SN0091",
    "sold": true, "saleId": "sale_...", "saleNumber": "SALE-0042",
    "delivered": true, "deliveryNumber": "DEL-0019", "deliveredDate": "2026-12-01T..."
  },
  "assembly": { ...same shape as GET /assemblies/:id's top-level fields... },
  "components": [ ...unchanged... ],
  "documents": [ { "id": "...", "fileUrl": "...", "fileName": "...", "fileType": "...", ... } ]
}
```
- `sold`/`delivered` are independent booleans, not one combined status — a unit can be sold but
  not yet delivered (`sold: true, delivered: false`), which is the common in-between state.
  `saleNumber`/`deliveryNumber` are null until each respective thing exists.
- `documents` is the PARENT ASSEMBLY's documents (the #75 "Add Document" feature) — a whole build
  can have test reports/QC certs attached, shown here so a traceability lookup by serial doesn't
  need a second request to `GET /assemblies/:id` just to show them.

**`GET /api/:slug/manufacturing/assemblies/:id`** (the Assembly detail view) — each entry in its
`units` array gained the same `sold`/`saleId`/`saleNumber`/`delivered`/`deliveryNumber`/
`deliveredDate` fields (in addition to everything it already had).

```
On the Traceability page (lookup-by-serial view, and/or the Assembly detail's per-unit list):

1. Show a status badge per unit using the new fields:
   - sold: false              -> "In stock" (or no badge, whatever "not yet sold" looks like today)
   - sold: true, delivered: false -> "Sold" (reference saleNumber, e.g. "Sold — SALE-0042")
   - sold: true, delivered: true  -> "Delivered" (reference deliveryNumber/deliveredDate)
2. Show the assembly's `documents` (name, type, a link that opens fileUrl) in the traceability
   lookup result — same rendering already built for the Assembly detail view's Documents section
   (#75), just also surfaced here since someone scanning a serial number may not separately open
   the Assembly detail page.
```

### How to test
1. Build an assembly without entering any serial numbers — confirm Create Assembly doesn't block
   submit, and the assembly list row shows no serial.
2. From Traceability (or wherever units are listed), add a serial number to one of its units via
   the new/updated UI — confirm `PATCH /units/:unitId` is called and the assembly list row now
   shows "assemblyNumber · serial" (or "N serialized" if more than one).
3. Try setting a serial that's already used on a different unit — confirm a clear error, not a
   silent failure.
4. Create a sale for one of these units, then look it up by serial in Traceability — confirm it
   shows "Sold — SALE-xxxx" and no delivery info yet.
5. Mark that sale's delivery as delivered, look the unit up again — confirm it now shows
   "Delivered — DEL-xxxx" with a date.
6. Add a document to the assembly (#75's Add Document), then look up one of its units by serial —
   confirm the document appears in the traceability result without navigating to the Assembly
   detail page separately.

---

## 78. BUG — Adding/moving a Story to a Sprint saves but doesn't show up anywhere

**Status: backend fix done, needs frontend wiring to actually take effect.** `stories.js` and
`sprints.js` were the only two PM modules (vs. `projects.js`, `bugs.js`) that never emitted any
socket event on create/update/delete — so `POST /stories`, `PATCH /stories/:id`,
`POST /sprints`, `PATCH /sprints/:id` etc. all genuinely saved (200, "story saved" is real) but
nothing told a live Sprint board / backlog view to refresh and show the result.

### New socket events (room: the company slug, same as every other module)
```
story:created   — payload: the created story (same shape as GET /stories' rows)
story:updated   — payload: the updated story
story:deleted   — payload: { id }
sprint:created  — payload: the created sprint
sprint:updated  — payload: the updated sprint
sprint:deleted  — payload: { id }
```

### New query param
```
GET /api/:slug/stories?sprintId=<sprintId>
```
Previously only `?projectId=` was recognized — `?sprintId=` now filters server-side too (both can
be combined). If the Sprint board was fetching ALL stories and filtering client-side by
`story.sprintId`, that still works and doesn't need to change; if it wants to ask the backend
directly for just one sprint's stories, it can now use this instead.

```
Wire up the new story:*/sprint:* socket events (same pattern as however project:*/bug:* are
already handled) so the Backlog and Sprint Board views refresh themselves — update the story/
sprint in local state (or refetch) on each event rather than requiring a manual page reload.

Specifically check: after calling POST /stories or PATCH /stories/:id with a sprintId (the "add/
move story to sprint" action), does the Sprint Board actually show the new story once the
story:created/story:updated event arrives? If it still doesn't appear even after a manual full
page refresh (i.e. GET /stories?sprintId=... definitely includes it, confirmed via the Network
tab), that's a SEPARATE frontend bug — likely the board's own filtering/matching logic — not
something this socket-event fix covers.
```

### How to test
1. Open the Sprint Board for a sprint in one browser tab, open the Backlog in another.
2. From the Backlog, add a new story directly into that sprint (or move an existing backlog story
   into it) — confirm the Sprint Board tab updates live, without a manual refresh.
3. Edit a story already in a sprint (title, points, status) — confirm the Sprint Board reflects
   the change live.
4. Delete a story from a sprint — confirm it disappears from the Sprint Board live.
5. Refresh the Sprint Board from a clean load — confirm `GET /stories?sprintId=...` (or however it
   fetches) returns exactly that sprint's stories, including ones just added in steps 2-4.

---

## 79. Purchases — enter freight/import charges when RECEIVING (per invoice), not when creating the PO; edit them later on an already-received line

**Status: backend done, needs a schema patch run first (see "Before this works" below), then
frontend wiring.** Today freight/import charges are entered once, at PO creation, on the PO line
— and spread evenly across the line's FULL ordered quantity, no matter how many separate
deliveries/invoices that line is actually received across. So a PO for 20 units of "Control
Card", received as 10 units against Invoice A and 10 units against Invoice B, had BOTH batches
charged the exact same per-unit freight/import share — even if Invoice A and Invoice B had
completely different freight/import amounts. This also meant an already-received line's
freight/import was effectively frozen — `PATCH /purchases/:purchaseId/items/:lineId` could edit
the PO line's freight/import fields, but that never touched the lot(s) already created from it, so
editing it changed nothing about stock value.

Now freight/import can be entered PER RECEIPT instead — divided only across the quantity in that
specific receiving call — and can be corrected later on that specific receipt, same as the
exchange-rate fix before it. The OLD way (freight/import on the PO line at creation time) still
works exactly as before for anyone who doesn't use the new fields — this is purely additive.

**Update (2026-12-11): freight/import charges are entered directly in INR, and are NEVER
converted — unlike unit price.** Whoever receives a PO pays the courier/customs bill in rupees
regardless of what currency the PO/invoice itself is in, so `freightCost`/`importCharges` (at
receiving, or editing a receipt later) are always rupee amounts, start to finish. Only the unit
price itself converts via the PO's exchange rate; freight/import are added on top, as entered, no
conversion either way. If you later correct a receipt's exchange rate, its `freightCost`/
`importCharges` stay exactly as they were — only the unit-price portion of `unitCost` changes.

### Before this works: a schema patch
`sql/patch_inv_stock_lots_receipt_charges.sql` adds two nullable columns —
`inv_stock_lots.freight_cost`, `import_charges`, both INR — needs to run once per tenant database
before any of the new per-receipt fields below will be accepted. Until it's run, sending them
returns `503` with `code` absent and a message naming the patch file (same pattern as the
exchange-rate columns before it).

### 1. PO creation — freight/import are now optional (they already were)
No change needed here — `freightCost`/`importCharges` on `POST /purchases` and
`POST /purchases/:id/items` were already optional (defaulting to 0). If the new workflow is "don't
enter freight/import at PO creation at all", the create-PO form can simply stop showing those
fields (or keep them as an optional up-front estimate — both are supported).

### 2. Receiving — new optional per-line charges
```
POST /purchases/:id/receive
  body: { ..., lineCharges: { [purchaseItemId]: { freightCost, importCharges } } }
  — applies to the full outstanding quantity /receive always completes for that line.

POST /purchases/:id/receive-lines
  body: { lines: [{ purchaseItemId, quantityReceived, freightCost?, importCharges?, ... }] }
  — applies to just the DELTA this call receives on that line (not its full ordered quantity).
```
Both `freightCost`/`importCharges` are entered directly in INR (rupees) — even on a USD/EUR/etc
PO, since that's genuinely what gets paid for freight/customs. Don't convert them client-side;
send the rupee figure from the invoice as-is. Either field can be sent alone or together; omit
both for a line to keep using the old PO-line amortized share for that receipt (so existing
frontend calls need no changes to keep working). Both are validated as "0 or more" — a negative
value is a 400.

### 3. Editing an already-received line's freight/import
```
PATCH /purchases/:id/receipts/:lotId
  body: { freightCost?, importCharges?, ... same as the existing exchangeRate/date/invoiceNumber edit }
```
Recalculates that one receipt's landed unit cost (and the item's stock/average cost) from the PO
line's unit price plus the new freight/import, divided by that receipt's own received quantity.
Unlike `exchangeRate`, freight/import edits are **never** broadcast via `applyToSameInvoice` to
other receipts under the same invoice number — each receipt's charges are its own invoice amount,
not a rate that applies uniformly across a shipment. Edit each receipt separately if more than one
needs correcting. Response gains `receipt.previousFreightCost`, `receipt.previousImportCharges`,
and `chargesUpdated: true/false`.

### 4. New fields on every receipt
`GET /purchases/:id/receipts` and the `receipt` object returned by the PATCH above now include
`freightCost`/`importCharges` per receipt, always in INR — `null` means this lot still uses the
old PO-line amortized share (received before this feature, or nobody entered them for that
receipt). Display them directly, with no conversion — same as every other rupee figure on the
page.

### One known, intentional side effect
The Vendors / Purchase Summary "Delivered Value" figure already accounts for per-receipt charges
when present (sums each lot's own freight/import, falling back to the old amortized share per lot
otherwise) — no frontend change needed there. "Ordered Value" (the upfront estimate of what the
whole PO will cost) still comes from the PO line's own freight_cost/import_charges fields — if
those are left at 0 under the new workflow, the ordered-value estimate simply won't include a
freight/import guess until something's actually received. That's expected, not a bug: you don't
really know an invoice's freight before the invoice exists.

```
Add freight/import charge inputs to the receiving flow (the "Receive" / partial-receive dialog,
whichever handles POST /purchases/:id/receive and /receive-lines), per line, alongside the
existing invoice number / received date / exchange rate inputs — not on the create-PO form
anymore (that form can drop those fields, or keep them as an optional estimate, your call).

Also add an edit affordance on an already-received line (in the Purchase detail / receipt history
view) to correct freightCost/importCharges after the fact via PATCH /purchases/:id/receipts/:lotId
— same place/pattern as the existing "correct the exchange rate" edit, but call out clearly in the
UI that this only affects the ONE receipt being edited, never other receipts sharing that invoice
(no applyToSameInvoice equivalent for these two fields).

Show the per-receipt freightCost/importCharges (when not null) in the receipt history list — GET
/purchases/:id/receipts already returns them per row.
```

### How to test
1. Create a PO for 20 units of an item, leaving freight/import at 0 (or omitted).
2. Receive 10 units via `/receive-lines` with `freightCost: 500, importCharges: 300` on that line
   (and an invoice number, e.g. "INV-A") — confirm the item's avg cost rose by (500+300)/10 = 80
   per unit for those 10, via `GET /items/:id` or the stock value shown.
3. Receive the other 10 later with a different invoice ("INV-B") and `freightCost: 100,
   importCharges: 0` — confirm THIS batch's landed cost only picked up 100/10 = 10 per unit, not
   the same 80 as the first batch.
4. Open the receipt history (`GET /purchases/:id/receipts`) — confirm each receipt shows its own
   freightCost/importCharges.
5. Edit the first receipt's freightCost down via the new PATCH — confirm the item's avg cost drops
   accordingly, and the SECOND receipt (INV-B) is untouched.

## 80. Purchases — freight/import charges on a receipt are ALWAYS entered/shown in INR, never converted

**Status: backend done.** Follow-up to #79, and a correction of an earlier draft of this same
note. The rule is simple: freight/import are rupee amounts, full stop — unlike `unitCost`, they
are **never** multiplied or divided by any exchange rate, in either direction, on a foreign- or
local-currency PO alike.

```
Whatever currency a PO/invoice is in (USD, EUR, INR, ...), freightCost/importCharges — whether
sent when receiving (POST /purchases/:id/receive's lineCharges, or POST
/purchases/:id/receive-lines's per-line freightCost/importCharges) or edited later (PATCH
/purchases/:id/receipts/:lotId) — are rupee (INR) amounts. Enter/display exactly what the invoice
says to pay in INR for freight/customs — no currency conversion, ever, on these two fields. This
is true going both ways: GET /purchases/:id/receipts and the receipt object from the PATCH above
return freightCost/importCharges as plain INR numbers too — show them as-is.

Only the UNIT PRICE converts via the PO's exchange rate (unchanged from before). If a receipt's
exchangeRate is corrected later (with or without applyToSameInvoice), only the unit-price portion
of unitCost changes — freightCost/importCharges on that receipt stay exactly as they were. There
is no "original currency" version of freight/import to show — INR is the only form these two
fields ever take.
```

### How to test
1. Create a USD PO, receive a line with `freightCost: 500, importCharges: 0` (this is ₹500, not
   $500) at a rate of 85 — confirm the item's landed unit cost includes +500 on top of the
   rate-converted unit price for that quantity, not +42500.
2. `GET /purchases/:id/receipts` — confirm that receipt's `freightCost` reads back as exactly
   `500`.
3. Correct that receipt's `exchangeRate` to 90 via the PATCH (no freightCost/importCharges sent)
   — confirm `freightCost` is still `500` afterwards; only the unit-price part of the item's
   landed cost shifts with the new rate.

## 81. BUG — Purchase receipt "subtotal" ignores freight/import charges entirely

**Status: backend already correct — this is a frontend-only fix.** On the Edit Purchase modal's
Receipts list, each receipt row shows a small subtotal under the Qty column (e.g. `₹78,30,845.00`
under `20`), next to a separate `Freight / Import` column (e.g. `₹1,71,894.00 / ₹6,70,095.34`).
The subtotal is wrong: it's computed as `unit price × rate × qty` only — it never adds in that
same row's own freight/import, even though they're saved and showing right next to it. For the
example above, the subtotal shows `₹78,30,845.00` but should show `₹86,72,834.34`
(`78,30,845 + 1,71,894 + 6,70,095.34`).

```
On the Edit Purchase modal's Receipts list (the table with Qty / Invoice No. / Rate / Freight
/ Import columns, fed by GET /purchases/:id/receipts), the small subtotal shown under each row's
Qty value is wrong — it's being computed client-side as unit price × exchange rate × quantity,
which silently drops that receipt's own freight/import even when they're non-zero (visible in the
same row's Freight / Import column).

Fix: stop recomputing this subtotal from the PO line's unit price. Each receipt object already
returns a `unitCost` field (GET /purchases/:id/receipts) that is the correct fully-landed per-unit
cost in INR — unit price already converted by that receipt's exchange rate, PLUS that receipt's
own freight/import (entered directly in INR, never converted) already divided in. The row's
subtotal should simply be `receipt.unitCost × receipt.quantityReceived`. Do the same wherever else
a per-receipt total/subtotal is shown from this same receipts list (if anywhere else duplicates
this calculation) — there should be exactly one source of truth: unitCost × quantityReceived, no
separate client-side formula.

Do NOT touch the PO-line–level "Correct received total" section (Unit Cost / Freight Charges /
Import Charges / Subtotal fields, used to edit dbo.inv_purchase_items) — that's a different,
older feature (PO-line-level freight/import, PATCH /purchases/:purchaseId/items/:lineId) and is
unrelated to this bug.
```

### How to test
Using the same PO/receipt from the bug report: a receipt with qty 20, unit price $4115, rate
₹95.15/USD, freight ₹1,71,894.00, import ₹6,70,095.34.
1. Open the Edit Purchase modal's Receipts list for that PO line.
2. Confirm the subtotal shown under Qty 20 is now `₹86,72,834.34` (= 78,30,845 + 1,71,894 +
   6,70,095.34), not `₹78,30,845.00`.
3. Edit that receipt's freight down to 0 via the pencil icon — confirm the subtotal drops to
   `₹84,00,940.34` (removes just the freight, keeps the import).
4. Spot-check a receipt with freight/import both at 0 (or `null`, i.e. still on the old PO-line
   amortized share) — confirm its subtotal is unchanged from before this fix.

---

## 82. New tier: Groups — scoped group-admin portal between AIDA (super admin) and companies

**Status: backend already built and tested.** A new tier now sits between the platform
(AIDA, full access to every company) and individual companies: a **group** (e.g. "OGP",
"10Q" in the architecture diagram) owns a set of companies and has its own scoped
admin(s), who manage only their own group's companies — a smaller version of today's
master-admin portal, minus the ability to create groups or other super admins.

```
Build a group-admin portal, reusing the existing master-admin (AIDA) interface rather
than a new one — every API call it needs already exists and is already scoped server-
side by the signed-in admin's role, so no new screens are needed beyond conditional
hiding of a few super-admin-only controls.

1. Login stays exactly as it is today — POST /api/masteradmin/login with email/password,
   no group/slug involved. A group admin and a super admin log in through the SAME form;
   the server already knows which kind of admin they are from their own account.

2. The returned JWT (and the payload from POST /api/masteradmin/refresh and the SSO
   exchange) now carries two new fields on top of what's already there:
     - adminRole: "super_admin" | "group_admin"
     - groupId: string | null (only set for a group_admin)
   Decode/store these alongside the existing token fields. Treat a MISSING adminRole
   (an old token, or a super admin) as "super_admin" — don't require it to be present.

3. Branch the UI on adminRole:
   - "super_admin": today's full master-admin portal, unchanged — sees every company,
     plus a NEW "Groups" section (create a group, edit its branding, create a group's
     first admin — see endpoints below).
   - "group_admin": the SAME companies list/create/edit screens, but they'll already
     only ever return/accept that admin's own group's companies (the backend filters
     automatically — don't add client-side filtering, don't pass a group picker for
     this role at all). Hide the "Groups" section's create/edit controls entirely —
     a group admin manages companies, not groups.

4. New endpoints for the "Groups" section (super_admin only — a group_admin calling
   these beyond GET gets a 403):
   - GET /api/masteradmin/groups — list every group (super admin) or just the caller's
     own (group admin) — { id, name, slug, logo_url, primary_color, secondary_color,
     accent_color, status, created_at }[]
   - POST /api/masteradmin/groups — { name, slug, logo_url?, primary_color?,
     secondary_color?, accent_color? } → the created group
   - PATCH /api/masteradmin/groups/:id — edit branding/status (slug is immutable once set)
   - POST /api/masteradmin/groups/:id/admins — { name, email, password } → creates that
     group's admin account (role: group_admin, locked to that group — same shape as
     today's "create another master admin" form, just scoped)
   - GET /api/masteradmin/groups/:id/admins — list a group's admin accounts

5. Company create/edit already accepts an optional group_id field (POST/PATCH
   /api/masteradmin/companies) — for a super admin, show an optional "Group" picker
   (populated from GET /api/masteradmin/groups) when creating/editing a company; leaving
   it blank is fine (an ungrouped company, same as every company today, until the
   migration backfill assigns the existing ones). For a group_admin, don't show this
   field at all — it's forced server-side to their own group regardless of what's sent.

6. No separate pre-login branded URL — a group admin logs in through the EXACT SAME
   master-admin login page as everyone else, no slug/group involved at login time.
   Branding applies AFTER sign-in instead: GET /api/masteradmin/groups already returns
   just that admin's own group when adminRole is "group_admin" (see point 4) — read its
   logo_url/primary_color/secondary_color/accent_color from that response once logged
   in, and apply them to the dashboard chrome (logo in the header, accent colors) if
   the group has set any, falling back to today's default OG Track branding otherwise.
   A super admin sees no such per-group branding override (they're not scoped to one).

   (GET /api/masteradmin/groups/by-slug/:slug also exists, public/no-auth, same
   shape/purpose as GET /api/companies/by-slug/:slug — unused by this flow since
   there's no pre-login branded URL, but harmless to leave in place for later.)
```

### How to test
1. As a super admin, go to the new Groups section, create a group (e.g. name "OG Plus
   Group", slug "ogp"), then create that group's first admin (its own email/password).
2. Log out, log in as that new group admin via the normal master-admin login page —
   confirm the companies list shows only that group's companies (none of another
   group's, and none of any ungrouped company).
3. Set the group's logo/colors (as the super admin, via the Groups section) — log in as
   that group's admin again and confirm the dashboard now shows that branding, applied
   right after login, not before.
4. Try creating a company as that group admin — confirm no "Group" picker is shown, and
   the created company ends up correctly assigned to their group (visible if a super
   admin checks the company's group_id afterward).
5. Confirm the group admin's portal has no visible way to create a group or another
   super admin — those controls simply aren't there for this role.

---

## 83. BUG — Group admin's logo doesn't show after login (prompt 82 follow-up)

**Status: backend already correct — this is almost certainly a frontend field-name
mismatch, not a missing branding step.** Login and company scoping both work (confirmed
by you) — only the logo isn't rendering once a group admin signs in.

The likely cause: this repo has TWO different group endpoints with TWO different field
shapes for the exact same logo, and prompt 82 point 6 pointed at whichever one this was
built against — worth double-checking which shape the code actually consumed:

```
GET /api/masteradmin/groups (the one you're almost certainly calling after login, since
point 4 of prompt 82 said to use it for the Groups section) returns RAW DB COLUMN NAMES:
  { id, name, slug, logo_url, primary_color, secondary_color, accent_color, status, created_at }
  — note: logo_url (snake_case), NOT logo or logoUrl.

GET /api/masteradmin/groups/by-slug/:slug (the separate PUBLIC lookup, unused by this
flow — see prompt 82) returns a DIFFERENT, camelCased shape:
  { slug, name, logo, primaryColor, secondaryColor, accentColor }
  — note: logo (not logo_url), and camelCase for the colors.

If the branding code was written expecting `logo` or `logoUrl` but is actually reading
the response from GET /api/masteradmin/groups, it's silently reading undefined from a
field that doesn't exist (logo_url is really there, just under a different key) — the
img src ends up empty/undefined, which usually renders as nothing rather than an error,
exactly matching "no visible bug except the logo."

Fix: find wherever the post-login group-branding code reads the logo (and the
primary/secondary/accent colors) from the GET /api/masteradmin/groups response, and
make sure it reads logo_url (not logo or logoUrl), and primary_color /
secondary_color / accent_color (not the camelCase versions) — those only exist on the
OTHER (by-slug) endpoint. Don't change the backend response shape — companies.js's own
GET /api/companies endpoint and others already return raw DB columns the same way, so
this is the established convention to match, not a bug in the API itself.
```

### How to test
1. As a super admin, set a logo and a primary/accent color on a group (e.g. "OGP") via
   the Groups section.
2. Log out, log in as that group's admin.
3. Confirm the dashboard header now actually shows that logo and those colors — not
   blank/default branding.
4. Open the browser's network tab on that login, inspect the GET /api/masteradmin/groups
   response, and confirm the values the UI is now rendering came from logo_url /
   primary_color / secondary_color / accent_color on that exact response — not from a
   separate call to the by-slug endpoint (which this flow doesn't use at all).

---

## 84. Sales — edit the sale number/invoice reference; Assembly — edit a batch's name

**Status: backend already built and tested.** Two small, unrelated edit affordances.

```
1. Sales page: the auto-assigned sale number (SALE-0001, SALE-0002, ...) is now
   editable via the existing PATCH /sales/:id endpoint — send { saleNumber: "..." } in
   the body alongside (or instead of) the existing notes/saleDate/customerPoId fields
   it already accepts. Add an edit control (pencil icon, same pattern as other inline-
   editable fields in this app) next to the sale number so the customer can replace it
   with their own invoice reference.

   Note: saleDate was ALREADY editable server-side before this (same PATCH endpoint,
   { saleDate: "YYYY-MM-DD" }) — if the sales page has no UI for editing it yet, that's
   a pure frontend gap, not a new backend capability; wire up the same pencil-icon
   pattern for it.

   Validation errors to surface from this call: empty sale number ("Sale number cannot
   be empty"), over 50 characters, or a duplicate ("Sale number "X" is already in use" —
   sale numbers are unique across the whole company, case-insensitively) — all come back
   as a 400 with a plain `error` string, same as every other validation error in this app.

2. Assembly batches (the collapsible "Batch: ..." group row shown when several BOMs
   were built together in one go): add an edit control on that batch row to rename it,
   via a NEW endpoint — PATCH /manufacturing/assemblies/batch/:batchId with
   { name: "..." }. This renames only the batch's own group label (what's shown on the
   "Batch: ..." row) — it does NOT change each individual assembly line's own name
   underneath it (e.g. "Ishida Atlas LH Model"), which stays independently editable via
   the existing per-assembly PATCH /assemblies/:id, unrelated to this.

   The response is { batchId, batchName, assemblies: [...] } — update the batch row's
   displayed name from `batchName` directly from this response (don't wait for a
   refetch). Validation: empty name or over 200 characters both come back as a 400 with
   a plain `error` string; a batchId that doesn't exist returns 404.
```

### How to test
1. Open a sale, use the new edit control to change its sale number to something custom
   (e.g. "INV-2026-001") — confirm it saves and displays the new number everywhere that
   sale is shown (list, detail, any PDF/export that reads sale_number).
2. Try renaming a different sale to that SAME sale number — confirm it's rejected with
   "Sale number "INV-2026-001" is already in use", not a raw 500/duplicate-key error.
3. Edit a sale's date via the same pencil-icon pattern — confirm it saves (this was
   already backend-supported; just confirm the UI control itself works end to end).
4. Open an assembly batch (the "Batch: ..." row from a multi-BOM build), rename it, and
   confirm the new name shows immediately on that row — and that the individual
   assembly lines underneath (e.g. "Ishida Atlas LH Model") are UNCHANGED by this.

## 85. OG Plus — Drug Assist: Partner API Keys screen + Ad Campaigns screen

**Status: backend already built and tested. Drug Assist is now a real toggleable module
(key: `drug_assist`), same system as every other module — only companies with it enabled
in their `enabled_modules` can reach any of these routes (including the drug-lookup API
itself). Right now that's only `ogplus`. A company without it enabled gets `403
{ error, module: "drug_assist" }` from all of these, not a 404 — so if you build a fixed
sidebar "is this module available" check anywhere, treat a 403 with `module` in the body
the same way you already treat other modules' 403s, not as a hard error.** Two new,
independent admin screens — not linked to each other in the UI beyond both living
under an "OG Plus / Drug Assist" section. All routes below require the normal logged-in
request (`Authorization: Bearer <token>`), same as any other screen in this app.

```
1. Partner API Keys screen — manages who can call the public drug-lookup API
   (the Chrome extension and the one-line widget script embedded on partner sites
   like GoodRx).

   GET    /api/ogplus/drugs/api-keys            — list all keys
   POST   /api/ogplus/drugs/api-keys             — { label, refSlug? } creates one
   PATCH  /api/ogplus/drugs/api-keys/:id         — { label?, refSlug?, enabled? }

   A created/listed row looks like:
   { id, label, refSlug, apiKey, enabled, createdAt,
     scriptSnippet: '<script src="https://drugassist.us/drugassist-widget.js"
                      data-key="da_...xyz" async></script>' }

   UI: a simple table (label, ref slug, enabled toggle, created date) + "New key"
   button (asks for a label and an optional ref slug). On each row, show the
   `scriptSnippet` in a read-only box with a copy button — that's the literal
   `<script>` tag the partner pastes onto their site. No delete endpoint exists
   (yet) — only enable/disable via the toggle.

   `refSlug` is optional, lowercase letters/numbers/hyphens only (e.g. "goodrx") —
   explain in the form that it's what tags this partner's traffic for the ad
   module below (screen 2); leaving it blank just means this key's clicks won't be
   attributed to any partner for ad purposes, which is fine for e.g. the internal
   Chrome extension's own key.

   Validation errors: empty label, or a refSlug with invalid characters — both come
   back as a plain 400 `{ error: "..." }`.

   Note: revoking a key (toggling `enabled` off) can take up to ~60 seconds to
   actually stop that key from working, due to a short server-side cache — not
   instant. Worth a small note in the UI ("may take up to a minute to take effect")
   rather than implying it's immediate.

2. Ad Campaigns screen — manages the cobrand banner shown on the Drug Assist site's
   drug and diagnosis pages (a separate product, served by a different backend —
   this screen only configures WHAT shows; the other backend renders it). Completely
   independent of screen 1's partner list — not linked by any dropdown or foreign
   key, just a free-text `refSlug` field you type the same value into on both
   screens if you want a given partner's key to trigger their own ad.

   GET    /api/ogplus/drugs/ad-campaigns          — list all campaigns
   POST   /api/ogplus/drugs/ad-campaigns           — create one
   PATCH  /api/ogplus/drugs/ad-campaigns/:id       — edit one
   DELETE /api/ogplus/drugs/ad-campaigns/:id       — remove one

   Body/response fields: { refSlug?, companyName, imageUrl, linkUrl, kickerText?,
   titleText?, pageScope ("drug" | "diagnosis" | "both", default "both"), weight
   (positive number, default 1), enabled }.

   How it's used (for context, not something the UI needs to compute): a campaign
   with refSlug left BLANK is a "house" ad — one is picked at random (weighted by
   `weight`) to show by default. A campaign with a refSlug set only shows to a
   visitor who arrived via that specific partner's widget link, and when it does,
   it replaces the default on BOTH the top and bottom banner slots and the
   right-rail ad is hidden for that visitor.

   UI: a table (company, ref slug or "House ad", page scope, weight, enabled) +
   create/edit form with an image URL field (show a live preview of the image),
   link URL, company name, optional kicker/title text, page scope dropdown, weight
   number input, enabled toggle. Validation: empty companyName/imageUrl/linkUrl, an
   invalid refSlug, an invalid pageScope, or a non-positive weight all come back as
   a plain 400 `{ error: "..." }`; PATCH/DELETE on an unknown id returns 404.
```

### How to test
1. Create a new API key with label "Test Partner" and refSlug "testpartner" — confirm
   the response includes a ready `scriptSnippet` with that key baked in, and copying it
   works.
2. Toggle that key's `enabled` off, then on — confirm the table reflects it immediately
   (the ~60s propagation delay only affects the live API, not this screen's own display).
3. Create a house ad campaign (no refSlug) with a real image URL, companyName, and
   linkUrl, pageScope "both" — confirm it saves and the image preview renders.
4. Create a second campaign with refSlug "testpartner" and pageScope "drug" — confirm
   both campaigns list correctly, and that editing/deleting one doesn't affect the other.
5. Try creating a campaign with an empty companyName or a refSlug containing spaces or
   uppercase letters — confirm both are rejected with a plain error message, not a raw
   500.

## 86. OG Plus — Drug Assist Ad Campaigns: upload button for the banner image (Prompt 85 follow-up)

**Status: backend built and tested.** Prompt 85's "New/Edit ad campaign" form only had a
plain `imageUrl` text field — no way to actually upload a banner image file. This adds the
upload endpoint behind an "Upload image" button; the plain URL field should stay too (for
anyone pasting an already-hosted image URL), the button is just a second way to fill it in.

```
POST /api/ogplus/drugs/ad-campaigns/upload-image
  multipart/form-data, field name "image" (PNG, JPEG, WEBP, or SVG; 5MB max)
  -> { url } on success

  400 { error: "image is required" }       — no file in the request
  400 (multer) if the file fails the type/size check — surface whatever message comes back
```

UI: in the New/Edit ad campaign modal, add an "Upload image" button next to (or instead of
manually typing into) the Image URL field — same pattern as the company logo upload on the
New/Edit Company modal, if you want to match an existing convention in this app: pick a
file, POST it here, then set the form's `imageUrl` field to the returned `url` and show it
in the existing live preview box. This endpoint only uploads and returns a URL — it does NOT
create or touch any campaign row; you still POST/PATCH `/ad-campaigns` separately with that
URL once the form is submitted, same as before.

### How to test
1. Open New ad campaign, click "Upload image", pick a small PNG — confirm the preview box
   updates with the uploaded image (not a broken image icon) and the Image URL field now
   shows a real `https://...blob.core.windows.net/...` URL.
2. Submit the campaign — confirm it saves and shows correctly in the campaigns table/preview
   afterward (i.e. the uploaded URL round-trips through a normal create, same as a
   manually-typed URL would).
3. Try uploading a non-image file (e.g. a .txt renamed to .png, or an actual .pdf) — confirm
   you get a clear error message, not a silent failure or a broken image.

---

## 87. Inventory — show "Inward" (stock received from a vendor via Inward/Outward) on both the Item detail page and the Vendor detail page

**Status: backend already supports this fully — no backend change needed, this is a display gap
only.** The Item detail page already shows "Purchase History" (PO-based receipts), "Assembled
History", "Used History" and "Delivered History" sections, and the Vendor detail page already
shows "Purchase History" (PO-based). Neither page shows the vendor's manual **Inward** entries —
the ones created from the Inventory → Inward/Outward screen's "Inward" form, where you pick a
component and either a customer OR a vendor (not tied to any Purchase Order) and a quantity that
immediately adds to that item's stock. These entries already affect the item's stock number
correctly today — they're just invisible on both detail pages, which makes a stock increase look
unexplained until you go find it in the standalone Inward/Outward history screen.

### Existing endpoint (already live, already used by the Inward/Outward screen itself)
```
GET /api/:slug/inventory/returns?itemId=<itemId>      — every Inward entry for one item
GET /api/:slug/inventory/returns?vendorId=<vendorId>  — every Inward entry for one vendor
```
("Inward" is this app's internal name for an `inv_stock_returns` row — don't be thrown by the
route name `/returns`; it covers both customer returns AND vendor-attributed inward receipts,
distinguished by whether `customerId` or `vendorId` is set on the row.)

Response: an array of
```ts
{
  id: string, batchId: string | null,
  itemId: string, itemName: string | null, itemCode: string | null,
  quantity: number, returnDate: string, details: string | null,
  customerId: string | null, customerName: string | null,
  vendorId: string | null, vendorName: string | null,
  invoiceNumber: string | null,
  createdBy: string | null, createdAt: string,
  unitCost: number | null, totalCost: number | null, currency: 'INR',
}
```
Rows where `vendorId` is set (and `customerId` is null) are the ones relevant here — rows with a
`customerId` instead are genuine customer returns and should keep showing wherever customer
returns already show, if anywhere.

```
Item detail page: add a new "Inward History" section (same table styling as the existing
"Purchase History" table on that page — Date / Vendor / Quantity / Unit Cost / Invoice # /
Notes columns), fetching GET /inventory/returns?itemId=<this item's id> and showing only the
rows where vendorId is set. Put it right after "Purchase History" and before "Assembled
History", so the page reads as: PO receipts, then manual vendor inward, then what happened to
the stock (assembled/used/delivered). Show "No inward history." when the list is empty, same
style as the existing "No assembly/usage/delivery history." empty states on this page.

Vendor detail page: add a new "Inward" section (same table styling as the existing "Purchase
History" table on that page — Date / Item / Quantity / Unit Cost / Invoice # / Notes columns),
fetching GET /inventory/returns?vendorId=<this vendor's id>. Put it right after "Purchase
History". Show an empty state consistent with the rest of that page when there are no inward
entries for this vendor.

Both sections should update live the same way the rest of each page already does if sockets are
wired there (inv:item_updated already fires on every Inward create — no new event needed, just
make sure whatever refetches the page's other data also refetches this).
```

### How to test
1. From Inventory → Inward/Outward, record a new Inward entry for an existing component,
   selecting a **vendor** (not a customer) — note the item, quantity, and vendor used.
2. Open that item's detail page — confirm the new "Inward History" section shows the entry with
   the correct vendor name, quantity, date, and unit cost.
3. Open that vendor's detail page — confirm the new "Inward" section shows the same entry with
   the correct item name, quantity, date, and unit cost.
4. Record a second Inward entry for the same item but with a **customer** instead of a vendor —
   confirm it does NOT appear in either page's new sections (customer-attributed Inward is out of
   scope for this prompt).
5. Delete the vendor-attributed Inward entry from the Inward/Outward screen — confirm it
   disappears from both the item's and the vendor's detail pages.

## 88. Bespoke per-company module forking — no frontend change needed for the API layer (informational)

**Status: no frontend work required for this one — read this before touching anything related to
"module forking" or "bespoke modules" so nobody spends time solving a problem that doesn't exist.**

Backend context: a master/group admin can now ask AIDA (via chat or their own connected Claude) to
fork an existing base module (e.g. Inventory) into a bespoke, per-company COPY of its backend route
code — e.g. Cajo gets its own copy of the inventory logic with a custom field or a different business
rule, while every other company keeps running the shared base module completely unchanged
(`src/utils/moduleVariantDispatch.js`, `companies.module_overrides`).

**The API path never changes.** A bespoke-forked company's frontend still calls the exact same
endpoint it always has (e.g. `GET /api/cajo/inventory/items`) — the backend's dispatch wrapper
transparently routes that request to the bespoke copy instead of the base module's code, with zero
involvement from the frontend. So unless a specific fork's response shape genuinely changes (a new
field, a changed validation message), there is nothing to wire up here — don't add any
`module_overrides`-aware branching to the API client "just in case." If a particular bespoke fork
later needs its own UI (not just backend behavior), that'll come as its own separate, specific prompt
describing exactly what's different — not a generic mechanism to build ahead of time.

## 89. Manufacturing — "Add Document" on each individual serialized UNIT (Prompt 75 follow-up)

**Status: backend built and tested (105/106 tests pass, 1 pre-existing skip). SQL patch written
(`sql/patch_mfg_assembly_unit_documents.sql`) but NOT yet run against any tenant database — ask
Shubham to confirm it's been applied to Cajo before testing this end to end.** Prompt 75 let a
document (test report, QC cert, photo) be attached to a whole assembly BATCH (e.g. "CI001I-1 —
Compact UV, 3 units"). This extends the exact same idea one level deeper: a document can now also
be attached to ONE specific serialized UNIT inside that batch (e.g. just "Unit #1", serial
`CCU2026CCI002I-1`) — for paperwork that belongs to that one physical device, not the whole batch
(e.g. its own individual calibration certificate).

This is the screen the request came from — the Unit list inside an expanded batch row, with each
unit's own serial/status shown (`Unit #1 ... CCU2026CCI002I-1 ... Delivered`). There is currently no
way to attach anything at this row level — only at the batch header above it.

**How it works — identical two-step flow as Prompt 75, just nested one level under a unit:**

**1. Upload the file (existing endpoint, unchanged):**
```
POST /api/:slug/upload
Content-Type: multipart/form-data, field name "file"
```
Response (unchanged): `{ "url": "...", "name": "...", "type": "...", "size": ... }`

**2. Attach it to the UNIT (NEW):**
```
POST /api/:slug/manufacturing/assemblies/:id/units/:unitId/documents
{ "fileUrl": "<url from step 1>", "fileName": "<name>", "fileType": "<type>", "fileSize": <size> }
```
`:unitId` is the unit's own `id` (already present on every object in the assembly's `units` array —
NOT the serial number). Response: that unit's own object (same shape as one entry in `GET
/assemblies/:id`'s `units` array) plus its `documents` array:
```json
{ "...unit fields (id, serialNumber, status, ...)...", "documents": [
  { "id": "mad_...", "assemblyId": "asm_...", "assemblyUnitId": "au_...", "fileUrl": "https://...",
    "fileName": "Calibration-Unit1.pdf", "fileType": "application/pdf", "fileSize": 102400,
    "createdBy": "user_...", "createdAt": "2026-12-24T..." }
] }
```
400 if `fileUrl`/`fileName` is missing; 404 if the assembly or that unit doesn't exist.

**3. Remove a document from a unit (NEW):**
```
DELETE /api/:slug/manufacturing/assemblies/:id/units/:unitId/documents/:docId
```
Same response shape as above (unit + remaining `documents`). 404 if the unit or that specific
document doesn't exist, or if that document belongs to a different unit.

**4. `GET /api/:slug/manufacturing/assemblies/:id`** (existing endpoint) — every entry in the
`units` array now also has its own `documents` array (same shape as above, newest first, empty
when none). This is separate from the assembly-level `documents` field already on the top-level
response — a unit's own documents are never mixed into the batch-level list, and vice versa.

**5. `GET /api/:slug/manufacturing/units/:serial`** (existing single-unit traceability lookup) —
the `unit` object in the response now also has its own `documents` array (same as above). The
top-level `documents` field in that response is unchanged and still means the batch-level list.

```
Frontend changes:

1. In the expanded Unit list under a batch (the screen this request came from — "Unit #1 ...
   CCU2026CCI002I-1 ... Delivered"), add a small "Add Document"/paperclip icon-button on each unit
   row, same visual treatment as the existing per-assembly one from Prompt 75. Clicking it should:
   a. Open a file picker.
   b. POST the file to /api/:slug/upload, then POST the result to
      /api/:slug/manufacturing/assemblies/:id/units/:unitId/documents.
   c. Show a small badge with that unit's document count next to the paperclip (hidden/zero-state
      when there are none) — same convention as the batch-level badge.
2. Expanding a unit row (or however unit detail is shown today) should render that unit's own
   `documents` list: file name (clickable -> opens fileUrl in a new tab), file type/size,
   uploaded-by/date, and a remove (x) button per row calling
   DELETE /api/:slug/manufacturing/assemblies/:id/units/:unitId/documents/:docId.
3. This works identically regardless of the unit's own status (Delivered, in stock, etc.) — don't
   hide or disable it based on status, same reasoning as Prompt 75's batch-level version.
4. Listen for the existing `mfg:assembly_unit_updated` socket event (new — mirrors the existing
   `mfg:assembly_updated` event Prompt 75 already listens for) to keep a unit's document badge/list
   in sync live when another user adds/removes a document on it.
5. Don't confuse this with the batch-level "Add Document" from Prompt 75, which still exists
   unchanged — a batch and its individual units each have their own, separate documents now.
```

### How to test

1. Ask Shubham to confirm `sql/patch_mfg_assembly_unit_documents.sql` has been run against Cajo's
   tenant database before testing any of this — without it, these new endpoints 500 (the column
   they write to doesn't exist yet).
2. Expand a batch with more than one unit, click the new paperclip on one specific unit, attach a
   PDF. Confirm it shows up on THAT unit only — the other units in the same batch, and the batch's
   own Prompt-75 "Add Document" section, must stay unaffected.
3. Refresh the page — confirm the unit's document and badge count survive the refresh.
4. Remove the document from that unit — confirm it disappears and the badge returns to its
   zero-state.
5. Open that same unit via the serial-number traceability lookup (`GET /units/:serial`, wherever
   that's surfaced in the UI) — confirm the same document shows up there too.
6. Attach a document to a batch-level (Prompt 75) section and to one of its units separately —
   confirm the two lists never mix: the batch's documents never show on a unit, and a unit's
   documents never show on the batch.
