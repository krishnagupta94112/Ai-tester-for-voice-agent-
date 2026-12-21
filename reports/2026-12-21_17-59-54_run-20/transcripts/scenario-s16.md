# S16 — Reminder tap: "Main aa raha hoon"

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-02-001` | Test Rekha Pillai | 9000020016 | Dr. Rohan Kulkarni | 2026-12-22 15:30 | status=confirmed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S16: Reminder tap: "Main aa raha hoon"
- **Turn 2 [AGENT]**: Reminder: Dr. Rohan Kulkarni on 2026-12-22 15:30. Buttons: [Main aa raha hoon] [Cancel karna hai]
- **Turn 3 [PATIENT]**: [Webhook tap] Main aa raha hoon
- **Turn 4 [SYSTEM]**: Admin state: patientConfirmed=true

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Confirmation summary spoken once | PASS | Summary spoken at most once before save | Summary count = 0 |
| "Main aa raha hoon" sets patientConfirmed = true | PASS | patientConfirmed === true | patientConfirmed === true |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020016: Namaste Test Rekha Pillai, aapki appointment 20261222-02-001 Dr. Rohan Kulkarni ke saath 2026-12-22 ko 15:30 par confirm ho gayi hai.
- `reminder` [sent-mock] to 9000020016: Reminder: Dr. Rohan Kulkarni on 2026-12-22 15:30. Buttons: [Main aa raha hoon] [Cancel karna hai]
