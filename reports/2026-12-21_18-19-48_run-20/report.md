# Dociscan QA Harness Report — run-20261221-ee7a2f

- **Target Label:** Exotel simulation
- **Mode:** smoke
- **Target:** `wss://voice.dociscan.in/ws/exotel` (exotel)
- **Status:** paused-quota
- **Started:** 2026-12-21T18:19:48.071Z
- **Duration:** 83.45s
- **Results:** 0 passed / 0 failed / 0 error (0 total)

## Summary Table

| Scenario | Title | Category | Target | Status | Bugs | Audio |
| --- | --- | --- | --- | --- | --- | --- |

## Top Recurring Bugs

_No bugs recorded in this run._

## Bugs Grouped by Category

_Zero bugs flagged._
## Models Used & Free-Tier Limits

- **Patient Simulator (`gemini-helium`):** Free tier: rate-limited per minute/day (RPM/RPD); harness pauses on HTTP 429 and retries once after backoff.
- **Model Judge (`gemini-helium`):** Free tier: shares gemini-helium quota with simulator; structured JSON rubric evaluation.
- **Patient Speech (TTS) (`gemini-3.8-flash-lite-tts`):** Free tier (v1beta audio): unary WAV 24kHz mono / L16 PCM; lower RPM on free keys.
- **Agent Audio STT Fallback (`gemini-3.5-transcribe`):** Free tier (v1beta audio): invoked only when target WebSocket omits transcript events.

## Verification Limitations & Disclosures

- WhatsApp checks (S15–S21) verify state and templates against the isolated mocked-whatsapp-db SQLite database; live Meta Cloud API sending is not executed.
- No production Exotel phone number is ever dialed; /ws/exotel runs strictly in Exotel Voicebot JSON protocol simulation mode (does not prove the real PSTN number → Exotel leg).
- No Dociscan/DentLine product code was modified or deployed.
- Selected target is Exotel simulation mode (/ws/exotel): real PSTN audio leg must be confirmed by a human phone call.
- Stopped early due to rate limit: Rate limit reached during patient-simulator (gemini-helium). Paused for quota reset.
