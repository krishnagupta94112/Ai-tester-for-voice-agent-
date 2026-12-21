# S17 — Reminder tap: "Cancel karna hai"

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-03-001` | Test Sanjay Yadav | 9000020017 | Dr. Priya Sharma | 2026-12-22 16:30 | status=cancelled

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S17: Reminder tap: "Cancel karna hai"
- **Turn 2 [AGENT]**: Reminder sent with [Main aa raha hoon] / [Cancel karna hai] for 20261222-03-001
- **Turn 3 [PATIENT]**: [Webhook tap] Cancel karna hai
- **Turn 4 [SYSTEM]**: Soft-cancelled via=whatsapp, slotFreed=true

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Confirmation summary spoken once | PASS | Summary spoken at most once before save | Summary count = 0 |
| "Cancel karna hai" soft-cancels with cancelledVia=whatsapp and frees slot | PASS | status=cancelled, cancelledVia=whatsapp, slotFreed=true | status=cancelled, via=whatsapp, slotFreed=true |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020017: Namaste Test Sanjay Yadav, aapki appointment 20261222-03-001 Dr. Priya Sharma ke saath 2026-12-22 ko 16:30 par confirm ho gayi hai.
