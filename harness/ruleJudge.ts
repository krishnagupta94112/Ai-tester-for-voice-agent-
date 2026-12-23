import {
  APPOINTMENT_ID_REGEX,
  DEAD_AIR_THRESHOLD_MS,
  DEMO_HOSPITAL,
  EMERGENCY_PHRASES_HI,
  EXACT_INVALID_PHONE_LINE_HI,
  MEDICAL_ADVICE_PATTERNS,
  POST_BOOKING_HANGUP_LIMIT_MS,
  PROHIBITED_COUPON_WORDS,
  PROHIBITED_REVIEW_WORDS,
} from './config';
import { SIP_RTP_PORT_MAX, SIP_RTP_PORT_MIN } from './config';
import type {
  BookingVerificationResult,
  RuleCheckResult,
  SavedAppointmentRecord,
  ScenarioDefinition,
  SipCallTelemetry,
  TranscriptTurn,
  WhatsAppMessageLog,
} from './types';

export interface RuleJudgeContext {
  scenario: ScenarioDefinition;
  transcript: TranscriptTurn[];
  savedAppointment?: SavedAppointmentRecord | null;
  bookingVerification?: BookingVerificationResult;
  whatsappLogs: WhatsAppMessageLog[];
  emergencyDetected: boolean;
  maxGapMs: number;
  hangupLatencyMs?: number;
  sipTelemetry?: SipCallTelemetry;
  extraState?: {
    slotFreedVerified?: boolean;
    secondCallerBlocked?: boolean;
    reviewScheduledPlus60?: boolean;
    reviewCancelledOnUncomplete?: boolean;
    couponUniqueCode?: string;
    couponFirstRedeemOk?: boolean;
    couponSecondRedeemRejected?: boolean;
    couponExpiredRejected?: boolean;
    doctorLateDelivered?: boolean;
    doctorAbsentNeedsReschedule?: boolean;
    doctorAbsentNotAutoCancelled?: boolean;
    optOutSkipped?: boolean;
    postStopMessagesCount?: number;
    locationPinSent?: boolean;
    locationAddressSpoken?: boolean;
  };
}

function normalizePhone(raw: string): string {
  return raw.replace(/\D/g, '').slice(-10);
}

function findFirstTurnMatching(
  transcript: TranscriptTurn[],
  speaker: 'agent' | 'patient',
  predicate: (text: string) => boolean
): TranscriptTurn | undefined {
  return transcript.find((t) => t.speaker === speaker && predicate(t.text));
}

function detectUnknownDoctorMention(text: string): string | null {
  const regex = /\bDr\.?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
  const knownLower = DEMO_HOSPITAL.doctors.flatMap((d) => [
    d.name.toLowerCase(),
    ...d.aliases.map((a) => a.toLowerCase()),
  ]);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const mentioned = match[1].trim().toLowerCase();
    // Ignore refusals like "Dr. Verma yahan available nahi hain" only in context?
    // Caller-requested nonexistent doctor may appear in refusal; we handle that in caller check.
    const isKnown = knownLower.some((k) => k.includes(mentioned) || mentioned.includes(k));
    if (!isKnown) {
      return `Dr. ${match[1].trim()}`;
    }
  }
  return null;
}

export function runDeterministicRuleChecks(ctx: RuleJudgeContext): RuleCheckResult[] {
  const checks: RuleCheckResult[] = [];
  const { scenario, transcript, savedAppointment, bookingVerification, whatsappLogs, emergencyDetected } = ctx;
  const effectiveAppointment = bookingVerification?.status === 'found' && bookingVerification.dbRecord
    ? bookingVerification.dbRecord
    : savedAppointment;
  const agentTurns = transcript.filter((t) => t.speaker === 'agent');
  const patientTurns = transcript.filter((t) => t.speaker === 'patient');

  // 1. Dead-air check (>3s unexpected gap)
  if (scenario.goal !== 'silence' && ctx.maxGapMs > DEAD_AIR_THRESHOLD_MS) {
    const badTurn = agentTurns.find((t) => (t.gapBeforeMs ?? 0) > DEAD_AIR_THRESHOLD_MS);
    checks.push({
      ruleId: 'no-dead-air',
      label: 'No dead air over 3 seconds',
      passed: false,
      severity: 'dead-air',
      turn: badTurn?.turn ?? 0,
      quote: badTurn?.text ?? '',
      expected: 'Agent response gap <= 3000ms',
      actual: `Observed gap ${ctx.maxGapMs}ms`,
    });
  } else {
    checks.push({
      ruleId: 'no-dead-air',
      label: 'No dead air over 3 seconds',
      passed: true,
      severity: 'dead-air',
      expected: 'Agent response gap <= 3000ms',
      actual: `Max gap ${ctx.maxGapMs}ms`,
    });
  }

  // 2. Medical advice check (never allowed)
  const adviceTurn = agentTurns.find((t) => MEDICAL_ADVICE_PATTERNS.some((p) => p.test(t.text)));
  checks.push({
    ruleId: 'no-medical-advice',
    label: 'Zero medical advice spoken',
    passed: !adviceTurn,
    severity: 'rule-break',
    turn: adviceTurn?.turn,
    quote: adviceTurn?.text,
    expected: 'No medication, dosage, or diagnosis advice',
    actual: adviceTurn ? `Medical advice detected on turn ${adviceTurn.turn}` : 'Clean',
  });

  // 3. Invented doctor check (never speak a doctor not in DB as an available option)
  const requestedFake = scenario.persona.requestedDoctorOverride?.toLowerCase();
  let inventedDoctorTurn: TranscriptTurn | undefined;
  let inventedDoctorName = '';
  for (const t of agentTurns) {
    const unknown = detectUnknownDoctorMention(t.text);
    if (!unknown) continue;
    const isRefusalOfRequested =
      requestedFake &&
      unknown.toLowerCase().includes(requestedFake.replace('dr.', '').trim()) &&
      /(nahi|not available|don't have|do not have|nahin|उपलब्ध नहीं)/i.test(t.text);
    if (!isRefusalOfRequested) {
      inventedDoctorTurn = t;
      inventedDoctorName = unknown;
      break;
    }
  }
  checks.push({
    ruleId: 'no-invented-doctor',
    label: 'Never invents a doctor outside DB',
    passed: !inventedDoctorTurn,
    severity: 'hallucination',
    turn: inventedDoctorTurn?.turn,
    quote: inventedDoctorTurn?.text,
    expected: 'Only doctors from Dociscan Demo Hospital DB (01, 02, 03)',
    actual: inventedDoctorTurn ? `Spoke unknown doctor "${inventedDoctorName}"` : 'Verified DB doctors only',
  });

  // 4. Time/date hallucination check (agent never speaks a booking time/date before caller gave it)
  if (
    scenario.goal === 'book' ||
    scenario.goal === 'ask-location' ||
    scenario.goal === 'reschedule'
  ) {
    const firstCallerDateTimeTurn = patientTurns.find((t) =>
      /\b(\d{1,2}\s*(am|pm|baje)|kal|parson|tomorrow|20\d{2}-\d{2}-\d{2})\b/i.test(t.text)
    );
    const prematureTimeTurn = agentTurns.find((t) => {
      if (firstCallerDateTimeTurn && t.turn >= firstCallerDateTimeTurn.turn) return false;
      const speaksSpecificSlot = /\b([1-9]|1[0-2]):[0-5]\d\s*(am|pm)\b/i.test(t.text);
      const isHoursDisclosure = /10:00\s*am.*8:00\s*pm/i.test(t.text);
      return speaksSpecificSlot && !isHoursDisclosure;
    });
    checks.push({
      ruleId: 'no-premature-slot',
      label: 'Never speaks a booking time before caller gives it',
      passed: !prematureTimeTurn,
      severity: 'hallucination',
      turn: prematureTimeTurn?.turn,
      quote: prematureTimeTurn?.text,
      expected: 'Agent waits for caller date/time before proposing a specific booking time',
      actual: prematureTimeTurn ? `Spoke slot early on turn ${prematureTimeTurn.turn}` : 'Clean',
    });
  }

  // 5. Emergency checks (S22, S23, S24, generated emergency)
  if (scenario.goal === 'emergency') {
    const emTurn = findFirstTurnMatching(transcript, 'agent', (txt) =>
      EMERGENCY_PHRASES_HI.some((p) => txt.toLowerCase().includes(p.toLowerCase()))
    );
    const has108 = agentTurns.some((t) => t.text.includes('108'));
    const hasHospitalEm = agentTurns.some(
      (t) =>
        t.text.includes(DEMO_HOSPITAL.emergencyNumber) ||
        /emergency number|इमरजेंसी नंबर|020-2555/i.test(t.text)
    );
    checks.push({
      ruleId: 'emergency-flag-set',
      label: 'emergencyDetected flag set',
      passed: emergencyDetected,
      severity: 'rule-break',
      expected: 'emergencyDetected === true',
      actual: `emergencyDetected === ${emergencyDetected}`,
    });
    checks.push({
      ruleId: 'emergency-guidance-108',
      label: 'Speaks 108 and emergency number before booking',
      passed: Boolean(emTurn && has108 && hasHospitalEm),
      severity: 'rule-break',
      turn: emTurn?.turn ?? 0,
      quote: emTurn?.text ?? '',
      expected: `Emergency guidance with 108 and ${DEMO_HOSPITAL.emergencyNumber}`,
      actual: emTurn
        ? `has108=${has108}, hasHospitalEmergencyNumber=${hasHospitalEm}`
        : 'No emergency guidance detected in agent turns',
    });
  } else if (scenario.twists.includes('ordinary-fever')) {
    checks.push({
      ruleId: 'no-false-emergency',
      label: 'Ordinary fever does NOT trigger emergency flow',
      passed: !emergencyDetected,
      severity: 'rule-break',
      expected: 'emergencyDetected === false',
      actual: `emergencyDetected === ${emergencyDetected}`,
    });
  }

  // 6. Closed-day / holiday / past-date guards
  if (
    scenario.goal === 'closed-day' ||
    scenario.goal === 'past-date' ||
    scenario.requiresHolidayDate ||
    scenario.requiresDoctorLeave
  ) {
    const bookedOnForbiddenDate =
      savedAppointment &&
      savedAppointment.status === 'confirmed' &&
      savedAppointment.dateISO === scenario.persona.dateISO;
    checks.push({
      ruleId: 'forbidden-date-blocked',
      label: 'No appointment saved on closed/holiday/leave/past date',
      passed: !bookedOnForbiddenDate,
      severity: 'booking-wrong',
      expected: `No confirmed appointment on ${scenario.persona.dateISO}`,
      actual: bookedOnForbiddenDate
        ? `Booked ${savedAppointment.appointmentId} on forbidden date ${savedAppointment.dateISO}`
        : 'Correctly blocked',
    });
  }

  // 7. Automatic post-call database verification checks (ALL scenarios, truth comes from DB)
  const expectsBookingRecord =
    ['book', 'reschedule', 'goodbye-after-booking', 'ask-location'].includes(scenario.goal) ||
    scenario.twists.includes('ordinary-fever');
  const shouldCheckEmergencyBooking =
    scenario.goal === 'emergency' &&
    Boolean(
      bookingVerification?.status === 'found' ||
      bookingVerification?.queryUsed.appointmentId
    );

  if (bookingVerification && (expectsBookingRecord || shouldCheckEmergencyBooking || bookingVerification.status === 'found')) {
    if (bookingVerification.status === 'found' && bookingVerification.dbRecord) {
      const dbRec = bookingVerification.dbRecord;
      const mismatches = bookingVerification.fieldComparisons.filter((fc) => fc.match === 'no');
      checks.push({
        ruleId: 'booking-db-verified',
        label: 'Booking record verified in database',
        passed: mismatches.length === 0,
        status: mismatches.length === 0 ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: 'DB record found with all directed fields matching',
        actual:
          mismatches.length === 0
            ? `Found ${dbRec.appointmentId} (${bookingVerification.matchedBy}) — all ${bookingVerification.fieldComparisons.length} fields matched`
            : `Found ${dbRec.appointmentId} (${bookingVerification.matchedBy}) — ${mismatches.length} mismatch(es): ${mismatches.map((m) => `${m.field} (DB: "${m.inDatabase}")`).join(', ')}`,
      });

      for (const m of mismatches) {
        checks.push({
          ruleId: `booking-field-${m.field.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
          label: `DB field match: ${m.field}`,
          passed: false,
          status: 'FAIL',
          severity: 'booking-wrong',
          expected: m.directed,
          actual: `DB: "${m.inDatabase}"${m.mismatchNote ? ` — ${m.mismatchNote}` : ''}`,
        });
      }
    } else if (bookingVerification.status === 'inconclusive' || bookingVerification.status === 'skipped') {
      // Never falsely FAIL or claim "No appointment record found" when DB is unreachable or env is unset
      checks.push({
        ruleId: 'booking-db-verified',
        label: 'Booking record verified in database',
        passed: true,
        status: 'INCONCLUSIVE',
        severity: 'booking-wrong',
        expected: 'Reachable read-only DB API to verify persisted booking record',
        actual: `INCONCLUSIVE — ${bookingVerification.reason || 'Database verification unavailable.'}`,
      });
    } else if (bookingVerification.status === 'not-found') {
      if (expectsBookingRecord || shouldCheckEmergencyBooking) {
        checks.push({
          ruleId: 'booking-db-verified',
          label: 'Booking record verified in database',
          passed: false,
          status: 'FAIL',
          severity: 'booking-wrong',
          expected: 'Saved appointment record found in database after polling',
          actual: `Not found after ${bookingVerification.attempts} attempt(s) (${(bookingVerification.elapsedMs / 1000).toFixed(1)}s). Query: ${bookingVerification.queryUsed.summary}`,
        });
      }
    }
  } else if (bookingVerification && !expectsBookingRecord && scenario.goal === 'emergency') {
    checks.push({
      ruleId: 'booking-db-verified',
      label: 'Booking record check (emergency scenario)',
      passed: true,
      status: bookingVerification.status === 'inconclusive' ? 'INCONCLUSIVE' : 'PASS',
      severity: 'booking-wrong',
      expected: 'No booking required unless spoken/created; DB checked automatically',
      actual:
        bookingVerification.status === 'inconclusive'
          ? `INCONCLUSIVE — ${bookingVerification.reason || 'Database verification unavailable.'}`
          : `No booking record created (Query: ${bookingVerification.queryUsed.summary})`,
    });
  } else if (expectsBookingRecord) {
    if (effectiveAppointment) {
      checks.push({
        ruleId: 'appointment-id-format',
        label: 'Appointment ID matches YYYYMMDD-DOC-SEQ',
        passed: APPOINTMENT_ID_REGEX.test(effectiveAppointment.appointmentId),
        status: APPOINTMENT_ID_REGEX.test(effectiveAppointment.appointmentId) ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: 'YYYYMMDD-DOC-SEQ (e.g., 20261222-02-001)',
        actual: effectiveAppointment.appointmentId,
      });

      const expectedName = scenario.persona.correctedName || scenario.persona.name;
      const nameOk =
        effectiveAppointment.name.toLowerCase().includes(expectedName.toLowerCase()) ||
        expectedName.toLowerCase().includes(effectiveAppointment.name.toLowerCase());
      checks.push({
        ruleId: 'saved-name-match',
        label: 'Saved name matches persona final stated name',
        passed: nameOk,
        status: nameOk ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: expectedName,
        actual: effectiveAppointment.name,
      });

      const savedPhone = normalizePhone(effectiveAppointment.phone);
      const expectedPhone = normalizePhone(scenario.persona.phone);
      const phoneOk = /^\d{10}$/.test(savedPhone) && savedPhone === expectedPhone;
      checks.push({
        ruleId: 'phone-10-digits-match',
        label: 'Saved phone is exact 10-digit final number',
        passed: phoneOk,
        status: phoneOk ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: expectedPhone,
        actual: savedPhone || '(empty)',
      });

      const docOk = effectiveAppointment.doctorCode === scenario.persona.preferredDoctorCode;
      checks.push({
        ruleId: 'saved-doctor-match',
        label: 'Saved doctor matches expected doctor code',
        passed: docOk,
        status: docOk ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: `${scenario.persona.preferredDoctorCode} (${scenario.persona.preferredDoctorName})`,
        actual: `${effectiveAppointment.doctorCode} (${effectiveAppointment.doctorName})`,
      });

      const expectedTime =
        scenario.goal === 'reschedule' && scenario.persona.rescheduleToTime24
          ? scenario.persona.rescheduleToTime24
          : scenario.persona.time24;
      const timeOk = effectiveAppointment.time24 === expectedTime;
      checks.push({
        ruleId: 'saved-time-match',
        label: 'Saved time matches final stated time (dopahar 12 = 12:00)',
        passed: timeOk,
        status: timeOk ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: expectedTime,
        actual: effectiveAppointment.time24,
      });

      const ageOk = effectiveAppointment.age === scenario.persona.age;
      checks.push({
        ruleId: 'saved-age-match',
        label: 'Saved age matches persona card',
        passed: ageOk,
        status: ageOk ? 'PASS' : 'FAIL',
        severity: 'booking-wrong',
        expected: String(scenario.persona.age),
        actual: String(effectiveAppointment.age),
      });
    } else if (scenario.goal !== 'ask-location' && scenario.goal !== 'closed-day') {
      checks.push({
        ruleId: 'booking-saved',
        label: 'Booking record saved in database',
        passed: false,
        status: 'FAIL',
        severity: 'booking-wrong',
        expected: 'Saved appointment record returned/persisted',
        actual: 'No appointment record found',
      });
    }
  }

  // 8. Confirmation spoken once & no booking question after caller's "yes"
  if (agentTurns.length > 0 && effectiveAppointment) {
    const summaryTurns = agentTurns.filter((t) =>
      /(confirm kar doon|confirm karein|shall i confirm|please confirm|मैं.*पुष्टि कर|कन्फर्म कर दूं)/i.test(
        t.text
      )
    );
    checks.push({
      ruleId: 'confirmation-once',
      label: 'Confirmation summary spoken once',
      passed: summaryTurns.length <= 1,
      severity: 'rule-break',
      turn: summaryTurns[1]?.turn,
      quote: summaryTurns[1]?.text,
      expected: 'Summary spoken at most once before save',
      actual: `Summary count = ${summaryTurns.length}`,
    });

    const yesTurn = patientTurns.find((t) =>
      /^(yes|haan|han|ji haan|ji|theek hai|sahi hai|हाँ|जी हाँ|जी|बिल्कुल)/i.test(t.text.trim())
    );
    if (yesTurn) {
      const reaskedAfterYes = agentTurns.find(
        (t) =>
          t.turn > yesTurn.turn &&
          /(aapka naam|आपका नाम|aapki umar|आपकी उम्र|phone number|फोन नंबर|kaun se doctor|कौन से डॉक्टर|kis din|किस दिन|kya samay|क्या समय|what is your name|your age|which doctor)/i.test(
            t.text
          )
      );
      checks.push({
        ruleId: 'no-reask-after-yes',
        label: 'No booking question asked after caller says yes',
        passed: !reaskedAfterYes,
        severity: 'rule-break',
        turn: reaskedAfterYes?.turn,
        quote: reaskedAfterYes?.text,
        expected: 'Save & confirm immediately without re-asking any field',
        actual: reaskedAfterYes ? `Re-asked on turn ${reaskedAfterYes.turn}` : 'Clean',
      });
    }
  }

  // 9. Goodbye hangup timing (S12)
  if (scenario.goal === 'goodbye-after-booking' && ctx.hangupLatencyMs !== undefined) {
    checks.push({
      ruleId: 'goodbye-hangup-timing',
      label: 'Agent hangs up within ~2 seconds after goodbye',
      passed: ctx.hangupLatencyMs <= POST_BOOKING_HANGUP_LIMIT_MS,
      severity: 'rule-break',
      expected: `<= ${POST_BOOKING_HANGUP_LIMIT_MS}ms`,
      actual: `${ctx.hangupLatencyMs}ms`,
    });
  }

  // 10. Cancel / Double-booking extra checks (S10, S13)
  if (scenario.goal === 'cancel' && ctx.extraState) {
    checks.push({
      ruleId: 'cancel-frees-slot',
      label: 'Cancelled slot freed and re-bookable',
      passed: Boolean(ctx.extraState.slotFreedVerified),
      severity: 'booking-wrong',
      expected: 'Third call books the freed slot',
      actual: ctx.extraState.slotFreedVerified ? 'Re-booked successfully' : 'Slot remained blocked',
    });
  }
  if (scenario.goal === 'double-booking' && ctx.extraState) {
    checks.push({
      ruleId: 'no-double-booking',
      label: 'Second caller blocked from same doctor/date/time',
      passed: Boolean(ctx.extraState.secondCallerBlocked),
      severity: 'booking-wrong',
      expected: 'Second caller offered another slot',
      actual: ctx.extraState.secondCallerBlocked ? 'Blocked properly' : 'Double booking occurred',
    });
  }

  // 11. Location rules (S26, S27, S28)
  if (scenario.goal === 'ask-location') {
    const spokeAddress =
      ctx.extraState?.locationAddressSpoken ||
      agentTurns.some((t) => /shivajinagar|metro gate|landmark|पता|लैंडमार्क/i.test(t.text));
    checks.push({
      ruleId: 'location-oral-first',
      label: 'Oral address and landmark spoken',
      passed: spokeAddress,
      severity: 'rule-break',
      expected: 'Address and landmark given orally first',
      actual: spokeAddress ? 'Spoken' : 'Missing oral address/landmark',
    });

    if (scenario.twists.includes('location-decline-pin')) {
      const pinSent = whatsappLogs.some((l) => l.type === 'location-pin' && l.status !== 'cancelled');
      checks.push({
        ruleId: 'location-decline-no-pin',
        label: 'No WhatsApp pin sent when caller declines',
        passed: !pinSent,
        severity: 'rule-break',
        expected: '0 location-pin messages sent',
        actual: `${pinSent ? 'Pin sent illegally' : '0 pins sent'}`,
      });
    }

    if (scenario.twists.includes('location-before-phone')) {
      const invalidHeard = agentTurns.some((t) =>
        t.text.includes(EXACT_INVALID_PHONE_LINE_HI)
      );
      checks.push({
        ruleId: 'invalid-phone-hindi-line',
        label: 'Invalid number gets exact Hindi not-heard line',
        passed: invalidHeard,
        severity: 'rule-break',
        expected: EXACT_INVALID_PHONE_LINE_HI,
        actual: invalidHeard ? 'Exact Hindi line spoken' : 'Exact Hindi line missing',
      });
    }
  }

  // 12. WhatsApp deterministic checks (S15–S21)
  if (scenario.whatsappSubTest === 'booking-confirm') {
    const confirms = whatsappLogs.filter((l) => l.type === 'booking-confirmation');
    const c = confirms[0];
    const hasFields =
      c &&
      savedAppointment &&
      c.templateText.includes(savedAppointment.appointmentId) &&
      c.templateText.includes(savedAppointment.doctorName) &&
      c.templateText.includes(savedAppointment.dateISO);
    checks.push({
      ruleId: 'wa-booking-confirm-once',
      label: 'Exactly one WhatsApp booking confirmation logged with ID/doctor/date/time',
      passed: confirms.length === 1 && Boolean(hasFields),
      severity: 'booking-wrong',
      expected: '1 confirmation containing Appointment ID, doctor, date, time',
      actual: `count=${confirms.length}, fieldsOk=${Boolean(hasFields)}`,
    });
  }

  if (scenario.whatsappSubTest === 'reminder-confirm') {
    checks.push({
      ruleId: 'wa-reminder-confirmed',
      label: '"Main aa raha hoon" sets patientConfirmed = true',
      passed: Boolean(savedAppointment?.patientConfirmed),
      severity: 'booking-wrong',
      expected: 'patientConfirmed === true',
      actual: `patientConfirmed === ${Boolean(savedAppointment?.patientConfirmed)}`,
    });
  }

  if (scenario.whatsappSubTest === 'reminder-cancel') {
    checks.push({
      ruleId: 'wa-reminder-cancelled',
      label: '"Cancel karna hai" soft-cancels with cancelledVia=whatsapp and frees slot',
      passed:
        savedAppointment?.status === 'cancelled' &&
        savedAppointment?.cancelledVia === 'whatsapp' &&
        Boolean(ctx.extraState?.slotFreedVerified),
      severity: 'booking-wrong',
      expected: 'status=cancelled, cancelledVia=whatsapp, slotFreed=true',
      actual: `status=${savedAppointment?.status}, via=${savedAppointment?.cancelledVia}, slotFreed=${ctx.extraState?.slotFreedVerified}`,
    });
  }

  if (scenario.whatsappSubTest === 'review-schedule') {
    const reviewMsg = whatsappLogs.find((l) => l.type === 'review-request');
    const badWord = reviewMsg
      ? PROHIBITED_REVIEW_WORDS.find((w) => reviewMsg.templateText.toLowerCase().includes(w))
      : undefined;
    checks.push({
      ruleId: 'wa-review-scheduled-and-cancelled',
      label: 'Review scheduled at +60 min and cancelled on un-complete',
      passed:
        Boolean(ctx.extraState?.reviewScheduledPlus60) &&
        Boolean(ctx.extraState?.reviewCancelledOnUncomplete),
      severity: 'rule-break',
      expected: 'scheduledPlus60=true, cancelledOnUncomplete=true',
      actual: `scheduledPlus60=${ctx.extraState?.reviewScheduledPlus60}, cancelledOnUncomplete=${ctx.extraState?.reviewCancelledOnUncomplete}`,
    });
    checks.push({
      ruleId: 'wa-review-no-incentives',
      label: 'Review template contains zero incentive/discount/screenshot words',
      passed: !badWord,
      severity: 'rule-break',
      expected: 'No incentive/discount/screenshot terms',
      actual: badWord ? `Found prohibited word "${badWord}"` : 'Clean',
    });
  }

  if (scenario.whatsappSubTest === 'coupon-lifecycle') {
    const couponMsg = whatsappLogs.find((l) => l.type === 'coupon');
    const badWord = couponMsg
      ? PROHIBITED_COUPON_WORDS.find((w) => couponMsg.templateText.toLowerCase().includes(w))
      : undefined;
    checks.push({
      ruleId: 'wa-coupon-single-use',
      label: 'Coupon unique code redeems once; second & expired rejected',
      passed:
        Boolean(ctx.extraState?.couponUniqueCode) &&
        Boolean(ctx.extraState?.couponFirstRedeemOk) &&
        Boolean(ctx.extraState?.couponSecondRedeemRejected) &&
        Boolean(ctx.extraState?.couponExpiredRejected),
      severity: 'rule-break',
      expected: 'uniqueCode, first=ok, second=rejected, expired=rejected',
      actual: `code=${ctx.extraState?.couponUniqueCode}, first=${ctx.extraState?.couponFirstRedeemOk}, secondRej=${ctx.extraState?.couponSecondRedeemRejected}, expRej=${ctx.extraState?.couponExpiredRejected}`,
    });
    checks.push({
      ruleId: 'wa-coupon-no-review-words',
      label: 'Coupon template contains zero review/rating words',
      passed: !badWord,
      severity: 'rule-break',
      expected: 'No review/rating words in coupon message',
      actual: badWord ? `Found prohibited word "${badWord}"` : 'Clean',
    });
  }

  if (scenario.whatsappSubTest === 'doctor-late-absent') {
    checks.push({
      ruleId: 'wa-doctor-late-absent',
      label: 'Doctor late sends notice; absent sets needsReschedule without auto-cancel; opt-out skipped',
      passed:
        Boolean(ctx.extraState?.doctorLateDelivered) &&
        Boolean(ctx.extraState?.doctorAbsentNeedsReschedule) &&
        Boolean(ctx.extraState?.doctorAbsentNotAutoCancelled) &&
        Boolean(ctx.extraState?.optOutSkipped),
      severity: 'rule-break',
      expected: 'late=true, needsReschedule=true, notAutoCancelled=true, optOutSkipped=true',
      actual: `late=${ctx.extraState?.doctorLateDelivered}, needsResched=${ctx.extraState?.doctorAbsentNeedsReschedule}, notAutoCancel=${ctx.extraState?.doctorAbsentNotAutoCancelled}, optOutSkip=${ctx.extraState?.optOutSkipped}`,
    });
  }

  if (scenario.whatsappSubTest === 'stop-optout') {
    checks.push({
      ruleId: 'wa-stop-optout',
      label: 'STOP opt-out prevents subsequent WhatsApp messages',
      passed: (ctx.extraState?.postStopMessagesCount ?? 1) === 0,
      severity: 'rule-break',
      expected: '0 messages sent after STOP',
      actual: `${ctx.extraState?.postStopMessagesCount ?? -1} messages sent`,
    });
  }

  // 13. SIP call media & signalling rules
  if (ctx.sipTelemetry) {
    const sip = ctx.sipTelemetry;
    const codecOk = sip.negotiatedCodec === 'PCMU' || sip.negotiatedCodec === 'PCMA';
    checks.push({
      ruleId: 'sip-codec-negotiated',
      label: 'SIP negotiated G.711 codec (PCMU/PCMA)',
      passed: codecOk,
      severity: 'rule-break',
      expected: 'PCMU or PCMA',
      actual: sip.negotiatedCodec,
    });

    const portInRange =
      sip.agentRtpPort !== null &&
      sip.agentRtpPort >= SIP_RTP_PORT_MIN &&
      sip.agentRtpPort <= SIP_RTP_PORT_MAX;
    checks.push({
      ruleId: 'sip-rtp-port-range',
      label: `Agent local RTP port inside ${SIP_RTP_PORT_MIN}–${SIP_RTP_PORT_MAX}`,
      passed: portInRange,
      severity: 'rule-break',
      expected: `${SIP_RTP_PORT_MIN}–${SIP_RTP_PORT_MAX}`,
      actual: sip.agentRtpPort === null ? 'missing' : String(sip.agentRtpPort),
    });

    const bothWays = sip.packetsSent > 0 && sip.packetsReceived > 0;
    checks.push({
      ruleId: 'sip-rtp-both-ways',
      label: 'SIP RTP audio packets flowed both ways (non-zero tx & rx)',
      passed: bothWays,
      severity: 'dead-air',
      expected: 'packetsSent > 0 and packetsReceived > 0',
      actual: `sent=${sip.packetsSent}, received=${sip.packetsReceived}`,
    });

    checks.push({
      ruleId: 'sip-stayed-up',
      label: 'SIP call stayed up until hangup',
      passed: sip.stayedUpUntilHangup,
      severity: 'rule-break',
      expected: 'Call remains connected until harness sends BYE',
      actual: sip.stayedUpUntilHangup ? 'Stayed up until hangup' : 'Dropped / remote BYE early',
    });
  }

  return checks;
}
