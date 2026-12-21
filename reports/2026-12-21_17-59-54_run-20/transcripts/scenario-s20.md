# S20 — Doctor late / absent broadcast with opt-out skip

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-02-002` | Test Geeta Mishra | 9000020020 | Dr. Rohan Kulkarni | 2026-12-22 14:30 | status=confirmed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S20: Doctor late / absent broadcast with opt-out skip
- **Turn 2 [SYSTEM]**: Broadcast complete: lateSent=true, optOutSkipped=true, needsReschedule=true, status=confirmed

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Doctor late sends notice; absent sets needsReschedule without auto-cancel; opt-out skipped | PASS | late=true, needsReschedule=true, notAutoCancelled=true, optOutSkipped=true | late=true, needsResched=true, notAutoCancel=true, optOutSkip=true |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020020: Namaste Test Geeta Mishra, aapki appointment 20261222-02-002 Dr. Rohan Kulkarni ke saath 2026-12-22 ko 14:30 par confirm ho gayi hai.
- `doctor-late` [sent-mock] to 9000020020: Dr. Rohan Kulkarni will arrive 30 minutes late today. New time: 15:00.
- `booking-confirmation` [skipped-optout] to 9000020120: Skipped due to STOP opt-out.
- `doctor-late` [skipped-optout] to 9000020120: Skipped (opt-out)
