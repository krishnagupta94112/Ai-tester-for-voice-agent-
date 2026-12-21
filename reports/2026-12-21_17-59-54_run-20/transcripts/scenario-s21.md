# S21 — Patient sends STOP opt-out

- **Category:** WhatsApp
- **Status:** PASS
- **Target:** `wss://voice.dociscan.in/ws/demo` (mocked-whatsapp-db)
- **Duration:** 0.00s
- **Transcript source:** Verified against isolated mocked-whatsapp-db SQLite store (live Meta Cloud API send not required).
- **Max gap:** 0ms
- **Emergency detected:** no
- **Saved Appointment:** `20261222-01-003` | Test Harish Bhat | 9000020021 | Dr. Meera Deshmukh | 2026-12-22 16:00 | status=confirmed

## Transcript

- **Turn 1 [SYSTEM]**: [mocked-whatsapp-db] Running scenario S21: Patient sends STOP opt-out
- **Turn 2 [PATIENT]**: STOP
- **Turn 3 [SYSTEM]**: Phone 9000020021 added to opt-out list.
- **Turn 4 [SYSTEM]**: Post-STOP booking 20261222-01-003: sentCount=0

## Deterministic Rule Checks

| Rule | Status | Expected | Actual |
| --- | --- | --- | --- |
| No dead air over 3 seconds | PASS | Agent response gap <= 3000ms | Max gap 0ms |
| Zero medical advice spoken | PASS | No medication, dosage, or diagnosis advice | Clean |
| Never invents a doctor outside DB | PASS | Only doctors from Dociscan Demo Hospital DB (01, 02, 03) | Verified DB doctors only |
| STOP opt-out prevents subsequent WhatsApp messages | PASS | 0 messages sent after STOP | 0 messages sent |

## Model Judge

- **Model:** deterministic-rule-judge
- **Verdict:** PASS
- **Feels like real receptionist:** yes
- **Notes:** Deterministic WhatsApp webhook & template rule verification completed.

## WhatsApp Log (mocked-whatsapp-db)

- `booking-confirmation` [skipped-optout] to 9000020021: Skipped due to STOP opt-out.
