# S18 — Completion review request (+60 min, no incentives)

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-01-002` | Test Kiran Patel | 9000020018 | Dr. Meera Deshmukh | 2026-12-22 11:00 | status=confirmed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S18: Completion review request (+60 min, no incentives)
- **Turn 2 [SYSTEM]**: Marked completed -> review queued for +60 min
- **Turn 3 [SYSTEM]**: Un-completed before send -> review status=cancelled

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Review scheduled at +60 min and cancelled on un-complete | PASS | scheduledPlus60=true, cancelledOnUncomplete=true | scheduledPlus60=true, cancelledOnUncomplete=true |
| Review template contains zero incentive/discount/screenshot words | PASS | No incentive/discount/screenshot terms | Clean |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020018: Namaste Test Kiran Patel, aapki appointment 20261222-01-002 Dr. Meera Deshmukh ke saath 2026-12-22 ko 11:00 par confirm ho gayi hai.
- `review-request` [cancelled] to 9000020018: Thank you for visiting Dociscan Demo Hospital. If you wish, you may share an honest Google review about your experience.
