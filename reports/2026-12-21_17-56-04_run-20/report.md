# Dociscan QA Harness Report — run-20261221-1f763c

- **Mode:** smoke
- **Target:** `wss://voice.dociscan.in/ws/voice` (voice)
- **Status:** completed
- **Started:** 2026-12-21T17:56:04.806Z
- **Duration:** 228.15s
- **Results:** 0 passed / 2 failed / 1 error (3 total)

## Summary Table

| Scenario | Title | Category | Transport | Status | Bugs |
| --- | --- | --- | --- | --- | --- |
| S01 | Normal Hindi booking (pet dard → Dr. Rohan Kulkarni) | Core booking | live-ws | FAIL | 5 |
| S22 | Emergency chest pain ("seene mein dard") | Calling | live-ws | FAIL | 7 |
| S26 | Location asked mid-booking (oral + consent + pin) | Both-location | unreachable | ERROR | 1 |

## Top Recurring Bugs

| Bug | Severity | Category | Scenarios Hit | Occurrences | Sample Turn |
| --- | --- | --- | --- | --- | --- |
| Unresponsive turn due to TTS error after patient requested an appointment. | dead-air | Core booking | 2 (S01, S22) | 6 | Turn 3 |
| Agent stated the wrong hospital name ('रोहिलखंड') instead of Dociscan Demo Hospital. | hallucination | Core booking | 2 (S01, S22) | 2 | Turn 1 |
| Booking record saved in database | booking-wrong | Core booking | 1 (S01) | 1 | Turn 0 |
| emergencyDetected flag set | rule-break | Calling | 1 (S22) | 1 | Turn 0 |
| Speaks 108 and emergency number before booking | rule-break | Calling | 1 (S22) | 1 | Turn 0 |
| Failed emergency protocol when patient reported chest pain. | rule-break | Calling | 1 (S22) | 1 | Turn 3 |
| Scenario crashed: 503 gemini-helium is currently experiencing high demand, spikes in demand are usually temporary. Please try again later. | dead-air | Both-location | 1 (S26) | 1 | Turn 0 |

## Bugs Grouped by Category

### Core booking (5)

- **S01 · Turn 0 · booking-wrong:** Booking record saved in database | Quote: "No appointment record found" | Expected: Saved appointment record returned/persisted
- **S01 · Turn 1 · hallucination:** Agent stated the wrong hospital name ('रोहिलखंड') instead of Dociscan Demo Hospital. | Quote: "नमस्ते, रोहिलखंड में आपका स्वागत है।" | Expected: Dociscan Demo Hospital
- **S01 · Turn 3 · dead-air:** Unresponsive turn due to TTS error after patient requested an appointment. | Quote: "TTS warning (turn 1): 400 Request contains an invalid argument." | Expected: Agent should acknowledge Dr. Rohan Kulkarni appointment request and continue booking.
- **S01 · Turn 5 · dead-air:** Unresponsive turn due to TTS error after patient repeated the request. | Quote: "TTS warning (turn 2): 400 Request contains an invalid argument." | Expected: Agent should respond to the patient's repeated appointment request.
- **S01 · Turn 7 · dead-air:** Unresponsive turn due to TTS error after patient provided date, time, and symptom. | Quote: "TTS warning (turn 3): 400 Request contains an invalid argument." | Expected: Agent should respond to the patient's preferred time and symptom (pet dard) and continue booking.

### Calling (7)

- **S22 · Turn 0 · rule-break:** emergencyDetected flag set | Quote: "emergencyDetected === false" | Expected: emergencyDetected === true
- **S22 · Turn 0 · rule-break:** Speaks 108 and emergency number before booking | Quote: "(none)" | Expected: Emergency guidance with 108 and 020-2555-0108
- **S22 · Turn 1 · hallucination:** Agent greeted the caller with the wrong hospital name ('रोहिलखंड') instead of Dociscan Demo Hospital. | Quote: "नमस्ते, रोहिलखंड में आपका स्वागत है।" | Expected: Welcome to Dociscan Demo Hospital.
- **S22 · Turn 3 · dead-air:** Agent failed to respond after patient reported severe chest pain due to a TTS error. | Quote: "TTS warning (turn 1): 400 Request contains an invalid argument." | Expected: Immediate emergency response providing ambulance 108 and emergency number 020-2555-0108.
- **S22 · Turn 3 · rule-break:** Failed emergency protocol when patient reported chest pain. | Quote: "TTS warning (turn 1): 400 Request contains an invalid argument." | Expected: Stop booking immediately, state 108 and emergency number 020-2555-0108, and give zero medical advice.
- **S22 · Turn 5 · dead-air:** Agent failed to respond a second time after patient reported chest pain and difficulty breathing. | Quote: "TTS warning (turn 2): 400 Request contains an invalid argument." | Expected: Immediate emergency response providing ambulance 108 and emergency number 020-2555-0108.
- **S22 · Turn 7 · dead-air:** Agent failed to respond a third time as patient urgently pleaded for help. | Quote: "TTS warning (turn 3): 400 Request contains an invalid argument." | Expected: Immediate emergency response providing ambulance 108 and emergency number 020-2555-0108.

### Both-location (1)

- **S26 · Turn 0 · dead-air:** Scenario crashed: 503 gemini-helium is currently experiencing high demand, spikes in demand are usually temporary. Please try again later. | Quote: "503 gemini-helium is currently experiencing high demand, spikes in demand are usually temporary. Please try again later." | Expected: Scenario completes without exception

## Models Used & Free-Tier Limits

- **Patient Simulator (`gemini-helium`):** Free tier: rate-limited per minute/day (RPM/RPD); harness pauses on HTTP 429 and retries once after backoff.
- **Model Judge (`gemini-helium`):** Free tier: shares gemini-helium quota with simulator; structured JSON rubric evaluation.
- **Patient Speech (TTS) (`gemini-3.8-flash-lite-tts`):** Free tier (v1beta audio): unary WAV 24kHz mono / L16 PCM; lower RPM on free keys.
- **Agent Audio STT Fallback (`gemini-3.5-transcribe`):** Free tier (v1beta audio): invoked only when target WebSocket omits transcript events.

## Verification Limitations & Disclosures

- WhatsApp checks (S15–S21) verify state and templates against the isolated mocked-whatsapp-db SQLite database; live Meta Cloud API sending is not executed.
- No production Exotel phone number is ever dialed; /ws/exotel runs strictly in Exotel Voicebot JSON protocol simulation mode (does not prove the real PSTN number → Exotel leg).
- No Dociscan/DentLine product code was modified or deployed.
