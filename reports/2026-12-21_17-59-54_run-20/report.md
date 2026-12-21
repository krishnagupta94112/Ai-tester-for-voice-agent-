# Dociscan QA Harness Report — run-20261221-31b273

- **Mode:** category
- **Target:** `wss://voice.dociscan.in/ws/demo` (demo)
- **Status:** completed
- **Started:** 2026-12-21T17:59:54.522Z
- **Duration:** 7.23s
- **Results:** 7 passed / 0 failed / 0 error (7 total)

## Summary Table

| Scenario | Title | Category | Transport | Status | Bugs |
| --- | --- | --- | --- | --- | --- |
| S15 | Booking confirmation logged once | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S16 | Reminder tap: "Main aa raha hoon" | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S17 | Reminder tap: "Cancel karna hai" | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S18 | Completion review request (+60 min, no incentives) | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S19 | Return-visit coupon lifecycle (ON mode) | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S20 | Doctor late / absent broadcast with opt-out skip | WhatsApp | mocked-whatsapp-db | PASS | 0 |
| S21 | Patient sends STOP opt-out | WhatsApp | mocked-whatsapp-db | PASS | 0 |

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
