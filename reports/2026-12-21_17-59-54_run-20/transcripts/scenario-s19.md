# S19 — Return-visit coupon lifecycle (ON mode)

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-03-002` | Test Nitin Jain | 9000020019 | Dr. Priya Sharma | 2026-12-22 12:00 | status=completed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S19: Return-visit coupon lifecycle (ON mode)
- **Turn 2 [SYSTEM]**: Coupon RET-F344C2: first=true, second=already-redeemed, expired=expired

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| Coupon unique code redeems once; second & expired rejected | PASS | uniqueCode, first=ok, second=rejected, expired=rejected | code=RET-F344C2, first=true, secondRej=true, expRej=true |
| Coupon template contains zero review/rating words | PASS | No review/rating words in coupon message | Clean |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [sent-mock] to 9000020019: Namaste Test Nitin Jain, aapki appointment 20261222-03-002 Dr. Priya Sharma ke saath 2026-12-22 ko 12:00 par confirm ho gayi hai.
- `coupon` [sent-mock] to 9000020019: Here is your single-use return-visit code RET-F344C2 for Dociscan Demo Hospital. Valid for 7 days.
