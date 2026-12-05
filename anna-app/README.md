# VoiceCare — Anna App

Voice-first clinic booking for receptionists and caregivers. The patient speaks
the request; VoiceCare checks the schedule, reads the slot back, and books only
after an explicit spoken **yes**. A confirmed booking returns a reference code
and a downloadable calendar file.

This is the Anna-native version of
[VoiceCare Scheduler](https://github.com/pham-canh/voicecare-scheduler). The
original Streamlit demo remains in that repo; this app is a static SPA plus a
bundled Python Executa.

**Status:** MVP built and tested locally. The Anna app draft and listing are
created; staging, review, and publishing require an Anna developer login and
have not happened yet.

## Safety model

The consent gate is deterministic Python, not a model prompt:

1. `prepare_booking` validates the slot and writes only a **pending**
   confirmation with a 10-minute TTL.
2. `confirm_booking` classifies the answer as yes / no / unclear. Only a clear
   yes writes a booking. No and unclear never write.
3. The slot is re-checked at confirm time. If it was taken, the tool returns
   `slot_taken` with alternatives and writes nothing.
4. Confirming the same `confirmation_id` twice returns the same booking; it
   never creates a duplicate.
5. The production UI confirms by voice. The local preview has a typed answer so
   the flow can be demoed without a microphone; that path is hidden inside Anna.
6. Raw audio is never stored. Logs contain booking IDs, not patient names or
   phone numbers.

## Architecture

```
bundle/                     static SPA (no bundler)
  index.html                six states, large type, 48px targets
  app.js                    Anna SDK: audio.session, llm.complete, tools.invoke
  parse.js                  pure regex/JSON/consent helpers (node-tested)
executas/voicecare/         bundled Executa, JSON-RPC 2.0 over stdio
  voicecare_plugin.py       booking service + APS reverse-RPC + .ics
  executa.json              distribution metadata for `anna-app apps cut`
  manifest.json             protocol manifest (tools) synced to the platform
  pyproject.toml
tests/
  test_booking.py           Python unit tests (pytest)
  e2e_stdio.py              spawns the plugin and plays the host side
  parse.test.mjs            parser/consent tests (node --test)
  ui_preview.mjs            headless Chrome flow test (local harness)
  ui_llm_mock.mjs           live-mode LLM extraction (mock bridge)
  llm-fixtures.jsonl        canned completion for the LLM test
scripts/
  capture_screenshots.mjs   regenerates the listing screenshots
assets/                     logo + listing screenshots
SPEC.md                     product spec, contracts, test matrix
```

### Tools

| Tool | Writes? | Notes |
|---|---|---|
| `check_availability` | no | Returns `available`, canonical `slot`, and nearby `alternatives`. Outside-hours and past-slot results come back as structured `available:false` outcomes. |
| `prepare_booking` | pending only | Returns `confirmation_id`, a spoken `readback`, and `expires_in`. |
| `confirm_booking` | booking on yes | Returns `booked`, `booking_id`, `summary`, and `ics`, or a reason such as `consent_declined`, `consent_unclear`, `slot_taken`, `confirmation_expired`. |
| `get_booking` | no | Looks up a booking by reference. |

Storage keys (APS `scope="tool"`): `pending/{id}`, `booking/{id}`, and
`bookings/{date}`. The day index is appended with `if_match` so two confirms do
not silently overwrite each other.

The clinic clock defaults to `Asia/Ho_Chi_Minh` and can be overridden with
`VOICECARE_TZ` (an IANA timezone name). Appointment times in the calendar file
are floating local times; no timezone database is embedded in the `.ics`.

## Run locally

Requires Node 22+, Python 3.12+, `uv`, and `@anna-ai/cli`:

```bash
npm install -g @anna-ai/cli
anna-app validate --strict
anna-app dev --no-llm --slug voicecare
# open http://localhost:5180/
```

`--no-llm` disables the LLM bridge, so field extraction falls back to the
regex parser. Add a developer login and drop `--no-llm` to test the LLM path.
The harness mocks ASR/TTS in the browser; real voice latency and recognition
must be tested on Anna staging.

The SPA also supports `?preview=1`, which skips the host handshake and runs the
local demo backend. Inside Anna this flag is never present.

## Listing assets

`assets/` holds the store listing material:

- `logo.png` — 1024×1024 store mark, exported from `logo-square.svg`.
- `screenshot-idle.png`, `screenshot-confirm.png`, `screenshot-booked.png` —
  560×760 @2x captures of the real screens.

Regenerate the screenshots with the harness running on :5180:

```bash
node scripts/capture_screenshots.mjs
```

The script hides the dev-only mode pill and the preview consent box so the
captures show what a user sees inside Anna. `app.json` points `logo_file` and
`screenshots` at these files; `anna-app apps sync-meta` uploads them.

## Tests

```bash
# Python booking core (20 tests)
uv run --python 3.12 --with pytest pytest tests/test_booking.py -q

# Executa protocol + storage + consent gate over stdio
uv run --python 3.12 python tests/e2e_stdio.py

# Parser, slot filling, and consent helpers (13 tests)
node --test tests/parse.test.mjs

# Full UI flow in headless Chrome (harness must be running)
node --test tests/ui_preview.mjs

# LLM extraction path via the mock bridge (second harness on :5190)
anna-app dev --mock-llm tests/llm-fixtures.jsonl --slug voicecare --port 5190 &
node --test tests/ui_llm_mock.mjs
```

The LLM test starts from the harness host page, not `?preview=1`, so the SPA
performs the real host handshake and calls `anna.llm.complete`. The fixture
returns a time that the regex parser cannot infer from "tomorrow morning";
reaching the readback proves the completion was parsed and merged.

## Privacy and limits

See [PRIVACY.md](PRIVACY.md). Known limits:

- English only.
- One clinic schedule per install; no multi-tenant admin, EHR, insurance, or
  payments.
- The first write to a missing day index is not a true compare-and-swap. The
  normal path creates it during `prepare_booking`, and confirm uses its etag.
  A high-concurrency clinic should move the booking store to a transactional
  backend.
- No diagnosis, triage, or medical advice.

## Publishing

The app is a draft on `anna.partners` (app_id 1127). The listing metadata,
logo, and screenshots are already uploaded with `anna-app apps sync-meta`.
The Executa ships as a PyInstaller binary (Linux x86_64) built from
`executas/voicecare/voicecare_plugin.py`; `executa.json` declares the
artifact and `anna-app apps cut` uploads it during the version freeze.

After `anna-app login --host https://anna.partners`:

```bash
anna-app apps sync-meta          # listing fields, logo, screenshots
anna-app apps publish            # push draft + cut 0.1.0, upload Executa binary
anna-app apps submit-review
anna-app apps release 0.1.0      # after approval
```

Build the Linux artifact with Docker (from `executas/voicecare/`):

```bash
docker run --rm -v "$PWD:/src" -w /src python:3.11-slim-bullseye \
  bash -lc 'apt-get update -qq &&
            apt-get install -y -qq --no-install-recommends binutils &&
            pip install pyinstaller==6.11.1 &&
            pyinstaller --onefile --name voicecare-executa voicecare_plugin.py'
tar -czf dist/voicecare-0.1.1-linux-x86_64.tar.gz \
  -C dist voicecare-executa
```

The listing tagline, description, and URLs live in `app.json`; runtime
permissions and the bundled Executa live in `manifest.json`.
