# VoiceCare — Anna App spec (MVP)

**Status:** Phase C/D in progress
**Updated:** 2026-12-04
**App:** `voicecare` on Anna
**Repo:** <https://github.com/pham-canh/voicecare-scheduler>

---

## 1. Problem

Clinic receptionists and caregivers often book appointments for older patients who
cannot comfortably use a small-text booking form. The patient can say what they
need; the person helping them needs a fast, trustworthy way to turn that sentence
into a confirmed appointment.

VoiceCare is a voice-first booking surface. The patient speaks. The app extracts
the request, checks the clinic schedule, reads the slot back, and books only after
an explicit spoken **yes**. A confirmed booking returns a reference code and a
calendar file.

## 2. Users

| User | Role |
|---|---|
| Clinic receptionist | Runs the app, confirms the booking on the patient's behalf |
| Caregiver / home-care staff | Same, often in the patient's home |
| Patient | Speaks the request and the final yes |

The paying/installing user is the clinic or caregiver. The patient is not expected
to install Anna or operate the dashboard.

## 3. Non-goals (MVP)

- No EHR integration, insurance, billing, or payments.
- No diagnosis, triage, or medical advice.
- No admin dashboard for clinic staff.
- No multi-clinic tenancy; one clinic schedule per app install.
- English only. Vietnamese is a later feature if demand is proven.
- No native mobile app.

## 4. Flow

```
idle
  → tap Start
  → listening            (patient speaks)
  → checking             (extract fields + check availability)
  → confirm              (readback + "say yes")
  → booked               (booking ID + .ics)
```

Error branches: missing fields, mic denied, no speech, slot taken, outside hours,
pending expired, unclear consent, network/tool failure.

Appointment dates and times are interpreted in the clinic timezone
(`VOICECARE_TZ`, default `Asia/Ho_Chi_Minh`). The `.ics` uses floating local
time, so it opens at the same clock time on the calendar device.

## 5. UI states

| State | What the user sees | Primary action |
|---|---|---|
| `idle` | Title, one-sentence explanation, big mic button, "or type instead" input | Start / type |
| `listening` | Live transcript, animated mic, Stop button | Stop |
| `checking` | Spinner + "Checking the clinic schedule…" | — |
| `confirm` | Readback card (specialty, doctor, date, time, patient), "Say yes to confirm", mic button, Change, Cancel | Say yes |
| `booked` | Green check, booking ID, summary, Download calendar, Book another | Download / restart |
| `error` | Plain-language error, retry action, alternatives if slot is taken | Retry |

Accessibility: large type, high contrast, 48 px minimum touch targets, no timeout
while the user is speaking, text fallback for every voice action.

## 6. Tool contracts

All tools are exposed by the bundled Executa `voicecare` and called from the SPA
with `anna.tools.invoke({ tool_id, method, args })`.

### `check_availability`

```json
{
  "specialty": "cardiology",
  "date": "2026-12-05",
  "time": "09:00",
  "doctor": "Nguyen"
}
```

Returns:

```json
{
  "available": true,
  "slot": { "specialty": "cardiology", "doctor": "Nguyen", "date": "2026-12-05", "time": "09:00" },
  "alternatives": [{ "time": "09:30" }]
}
```

Business-rule misses are structured outcomes, not transport errors, so the UI
can offer alternatives:

```json
{ "available": false, "reason": "slot_taken", "alternatives": [] }
{ "available": false, "reason": "outside_hours", "message": "…", "alternatives": [{ "time": "16:30" }] }
{ "available": false, "reason": "time_in_past", "message": "…", "alternatives": [] }
```

### `prepare_booking`

Same fields as `check_availability` plus `patient_name` (required) and `phone`
(optional). Writes **only** a pending confirmation, never a booking.

Returns:

```json
{
  "prepared": true,
  "confirmation_id": "CF-…",
  "readback": "Cardiology with Dr. Nguyen on Friday, December 5 at 9:00 AM for John Doe. Say yes to confirm.",
  "expires_in": 600
}
```

### `confirm_booking`

```json
{ "confirmation_id": "CF-…", "utterance": "yes, book it", "modality": "voice" }
```

Returns one of:

```json
{ "booked": true, "booking_id": "VC-…", "summary": "…", "ics": "BEGIN:VCALENDAR…" }
{ "booked": false, "reason": "consent_declined" }
{ "booked": false, "reason": "consent_unclear", "needs_confirm": true }
{ "booked": false, "reason": "slot_taken", "alternatives": [...] }
{ "booked": false, "reason": "confirmation_expired" }
```

### `get_booking`

```json
{ "booking_id": "VC-…" }
```

Returns the booking record or `{ "found": false }`.

## 7. Consent gate (the core safety rule)

1. `prepare_booking` checks the slot and stores a pending record with a 10-minute
   TTL. It does **not** write a booking.
2. `confirm_booking` reads the pending record and classifies the utterance:
   - clear yes → book;
   - clear no → mark cancelled, do not book;
   - anything else → do not book, keep pending, ask again.
3. The classification is deterministic code, not an LLM guess.
4. The slot is re-checked at confirm time. If someone else took it, return
   `slot_taken` and do not write.
5. Confirming the same `confirmation_id` twice returns the same booking; it never
   creates a duplicate.
6. The UI's primary confirm action is voice. The local preview has a typed
   answer so the flow can be demonstrated without a microphone; inside Anna that
   path is hidden.

## 8. Data model (APS `scope="tool"`)

| Key | Value | TTL |
|---|---|---|
| `pending/{confirmation_id}` | Pending/confirmed record | 10 min pending; 24 h confirmed |
| `booking/{booking_id}` | Booking record | none |
| `bookings/{date}` | Array of bookings for that date; used for slot checks and optimistic locking | none |

The day index is written with `if_match` so two confirms cannot silently append
over each other. On conflict the tool re-reads and retries; if the slot is now
taken it returns `slot_taken`.

## 9. Privacy

- Collect only specialty, doctor, date, time, patient name, optional phone.
- Do not store raw audio.
- Do not log patient names or phone numbers; log booking IDs only.
- Pending confirmations expire after 10 minutes.
- No diagnosis, no medical advice, no cross-patient data.

## 10. Test matrix

| # | Case | Expected |
|---|---|---|
| 1 | "book cardiology tomorrow at 9" → readback → "yes" | booking created with ID + .ics |
| 2 | "no" at confirm | no booking, pending cancelled |
| 3 | "maybe" / silence | no booking, ask again |
| 4 | change time after prepare | old pending unused; new prepare |
| 5 | two bookings for same doctor/date/time | second gets `slot_taken` |
| 6 | confirm same confirmation_id twice | same booking, no duplicate |
| 7 | mic denied | UI error + permission hint |
| 8 | ASR hears nothing | ask again, no crash |
| 9 | session drop | clean end, retry available |
| 10 | .ics opens in Calendar | correct date/time/title |
| 11 | outside clinic hours | `outside_hours` with alternatives |
| 12 | pending older than 10 min | `confirmation_expired` |
| 13 | "dentist" / "patient" in the request | dental, never ENT from a substring |
| 14 | ISO date in the request | date, not captured as a phone number |
| 15 | correction ("no, make it 10") | new time, untouched fields retained |
| 16 | preview decline then yes | no booking on decline; booking on yes |
| 17 | missing time answered with "10" | 10:00 AM, request proceeds |
| 18 | missing name answered with "John Doe" | name filled, request proceeds |
| 19 | bare "no" / "okay" | never becomes a patient name |

Current local coverage: 20 Python tests, 13 Node parser tests, one stdio
protocol E2E, one headless-Chrome UI flow test with three scenarios (decline,
slot filling then yes, slot filling then decline), and one live-mode LLM
extraction test through the harness mock bridge.

## 11. Known limitations

- English-only MVP.
- One clinic schedule per install; no multi-tenant admin.
- The first write to a missing day index is not a true compare-and-swap; the
  normal path creates the index during `prepare_booking`, and confirm uses its
  etag. For high-concurrency clinics, move the booking store to a transactional
  backend.
- Real voice latency and ASR quality must be tested on Anna staging, not the local
  harness (the harness mocks ASR/TTS).
