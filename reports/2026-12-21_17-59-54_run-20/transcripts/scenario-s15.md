# S15 — Booking confirmation logged once

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-01-001` | Test Amit Sharma | 9000020015 | Dr. Meera Deshmukh | 2026-12-22 10:30 | status=confirmed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S15: Booking confirmation logged once
- **Turn 2 [SYSTEM]**: Booking saved: 20261222-01-001 (Dr. Meera Deshmukh, 2026-12-22 10:30)
- **Turn 3 [AGENT]**: Namaste Test Amit Sharma, aapki appointment 20261222-01-001 Dr. Meera Deshmukh ke saath 2026-12-22 ko 10:30 par confirm ho gayi hai.

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Confirmation summary spoken once | PASS | Summary spoken at most once before save | Summary count = 0 |
| Exactly one WhatsApp booking confirmation logged with ID/doctor/date/time | PASS | 1 confirmation containing Appointment ID, doctor, date, time | count=1, fieldsOk=true |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020015: Namaste Test Amit Sharma, aapki appointment 20261222-01-001 Dr. Meera Deshmukh ke saath 2026-12-22 ko 10:30 par confirm ho gayi hai.
