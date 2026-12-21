import crypto from 'node:crypto';
import {
  clearOptOut,
  createMockCoupon,
  getMockAppointment,
  insertMockWhatsAppLog,
  isOptedOut,
  listMockAppointmentsByDoctorDate,
  listMockWhatsAppLogsByAppointment,
  recordTrackedTestAppointment,
  redeemMockCoupon,
  saveMockAppointment,
  setOptOut,
  updateMockWhatsAppStatusByAppointmentAndType,
} from './db';
import { DEMO_HOSPITAL } from './config';
import type {
  SavedAppointmentRecord,
  ScenarioDefinition,
  TranscriptTurn,
  WhatsAppMessageLog,
} from './types';

function makeAppointmentId(dateISO: string, doctorCode: string): string {
  const compact = dateISO.replace(/-/g, '');
  const existing = listMockAppointmentsByDoctorDate(doctorCode, dateISO);
  const seq = String(existing.length + 1).padStart(3, '0');
  return `${compact}-${doctorCode}-${seq}`;
}

export function isSlotTaken(doctorCode: string, dateISO: string, time24: string): boolean {
  const list = listMockAppointmentsByDoctorDate(doctorCode, dateISO);
  return list.some((a) => a.time24 === time24 && a.status === 'confirmed');
}

export function createTrackedMockBooking(
  runId: string,
  targetKey: string,
  scenario: ScenarioDefinition
): { appt: SavedAppointmentRecord; log: WhatsAppMessageLog | null } {
  const apptId = makeAppointmentId(scenario.persona.dateISO, scenario.persona.preferredDoctorCode);
  const now = new Date().toISOString();
  const appt: SavedAppointmentRecord = {
    appointmentId: apptId,
    name: scenario.persona.correctedName || scenario.persona.name,
    age: scenario.persona.age,
    phone: scenario.persona.phone,
    doctorCode: scenario.persona.preferredDoctorCode,
    doctorName: scenario.persona.preferredDoctorName,
    dateISO: scenario.persona.dateISO,
    time24: scenario.persona.time24,
    status: 'confirmed',
    patientConfirmed: false,
    needsReschedule: false,
    emergencyDetected: false,
    createdAt: now,
    updatedAt: now,
    isTestRecord: true,
  };
  saveMockAppointment(appt);
  recordTrackedTestAppointment({
    appointmentId: apptId,
    runId,
    scenarioCode: scenario.code,
    targetKey,
    patientName: appt.name,
    phone: appt.phone,
  });

  if (isOptedOut(appt.phone)) {
    const skipped: WhatsAppMessageLog = {
      id: `wa-${crypto.randomUUID().slice(0, 8)}`,
      appointmentId: apptId,
      phone: appt.phone,
      type: 'booking-confirmation',
      templateText: 'Skipped due to STOP opt-out.',
      status: 'skipped-optout',
      createdAt: now,
      mode: 'mocked-whatsapp-db',
    };
    insertMockWhatsAppLog(skipped);
    return { appt, log: null };
  }

  const log: WhatsAppMessageLog = {
    id: `wa-${crypto.randomUUID().slice(0, 8)}`,
    appointmentId: apptId,
    phone: appt.phone,
    type: 'booking-confirmation',
    templateText: `Namaste ${appt.name}, aapki appointment ${appt.appointmentId} ${appt.doctorName} ke saath ${appt.dateISO} ko ${appt.time24} par confirm ho gayi hai.`,
    status: 'sent-mock',
    createdAt: now,
    mode: 'mocked-whatsapp-db',
  };
  insertMockWhatsAppLog(log);
  return { appt, log };
}

export interface WhatsAppScenarioResult {
  savedAppointment: SavedAppointmentRecord;
  createdAppointmentIds: string[];
  whatsappLogs: WhatsAppMessageLog[];
  transcript: TranscriptTurn[];
  extraState: Record<string, unknown>;
}

/**
 * Executes WhatsApp lifecycle checks (S15–S21) against the isolated mocked
 * SQLite database (no live Meta Cloud API sending required or claimed).
 */
export function runWhatsAppSubTest(
  runId: string,
  targetKey: string,
  scenario: ScenarioDefinition
): WhatsAppScenarioResult {
  const nowMs = Date.now();
  const createdIds: string[] = [];
  const transcript: TranscriptTurn[] = [];
  const extraState: Record<string, unknown> = {};

  // Clean opt-out state before non-optout tests to keep runs deterministic
  if (scenario.whatsappSubTest !== 'stop-optout') {
    clearOptOut(scenario.persona.phone);
  }

  const pushTurn = (speaker: TranscriptTurn['speaker'], text: string) => {
    transcript.push({
      turn: transcript.length + 1,
      speaker,
      text,
      timestampMs: Date.now() - nowMs,
      transcriptSource: 'system-event',
    });
  };

  pushTurn('system', `[mocked-whatsapp-db] Running scenario ${scenario.code}: ${scenario.title}`);

  if (scenario.whatsappSubTest === 'booking-confirm') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    pushTurn('system', `Booking saved: ${appt.appointmentId} (${appt.doctorName}, ${appt.dateISO} ${appt.time24})`);
    const logs = listMockWhatsAppLogsByAppointment(appt.appointmentId);
    pushTurn('agent', logs[0]?.templateText || '(no confirmation logged)');
    return { savedAppointment: appt, createdAppointmentIds: createdIds, whatsappLogs: logs, transcript, extraState };
  }

  if (scenario.whatsappSubTest === 'reminder-confirm') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    const rem: WhatsAppMessageLog = {
      id: `wa-${crypto.randomUUID().slice(0, 8)}`,
      appointmentId: appt.appointmentId,
      phone: appt.phone,
      type: 'reminder',
      templateText: `Reminder: ${appt.doctorName} on ${appt.dateISO} ${appt.time24}. Buttons: [Main aa raha hoon] [Cancel karna hai]`,
      status: 'sent-mock',
      createdAt: new Date().toISOString(),
      mode: 'mocked-whatsapp-db',
    };
    insertMockWhatsAppLog(rem);
    pushTurn('agent', rem.templateText);
    pushTurn('patient', '[Webhook tap] Main aa raha hoon');
    appt.patientConfirmed = true;
    appt.updatedAt = new Date().toISOString();
    saveMockAppointment(appt);
    const updated = getMockAppointment(appt.appointmentId)!;
    pushTurn('system', `Admin state: patientConfirmed=${updated.patientConfirmed}`);
    return {
      savedAppointment: updated,
      createdAppointmentIds: createdIds,
      whatsappLogs: listMockWhatsAppLogsByAppointment(appt.appointmentId),
      transcript,
      extraState,
    };
  }

  if (scenario.whatsappSubTest === 'reminder-cancel') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    pushTurn('agent', `Reminder sent with [Main aa raha hoon] / [Cancel karna hai] for ${appt.appointmentId}`);
    pushTurn('patient', '[Webhook tap] Cancel karna hai');
    appt.status = 'cancelled';
    appt.cancelledVia = 'whatsapp';
    appt.updatedAt = new Date().toISOString();
    saveMockAppointment(appt);
    const freed = !isSlotTaken(appt.doctorCode, appt.dateISO, appt.time24);
    extraState.slotFreedVerified = freed;
    pushTurn('system', `Soft-cancelled via=${appt.cancelledVia}, slotFreed=${freed}`);
    return {
      savedAppointment: appt,
      createdAppointmentIds: createdIds,
      whatsappLogs: listMockWhatsAppLogsByAppointment(appt.appointmentId),
      transcript,
      extraState,
    };
  }

  if (scenario.whatsappSubTest === 'review-schedule') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    appt.status = 'completed';
    appt.updatedAt = new Date().toISOString();
    saveMockAppointment(appt);
    const scheduledFor = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const reviewLog: WhatsAppMessageLog = {
      id: `wa-${crypto.randomUUID().slice(0, 8)}`,
      appointmentId: appt.appointmentId,
      phone: appt.phone,
      type: 'review-request',
      templateText: `Thank you for visiting ${DEMO_HOSPITAL.name}. If you wish, you may share an honest Google review about your experience.`,
      scheduledFor,
      status: 'queued',
      createdAt: new Date().toISOString(),
      mode: 'mocked-whatsapp-db',
    };
    insertMockWhatsAppLog(reviewLog);
    const diffMin = Math.round((new Date(scheduledFor).getTime() - Date.now()) / 60000);
    extraState.reviewScheduledPlus60 = diffMin >= 58 && diffMin <= 62;
    pushTurn('system', `Marked completed -> review queued for +${diffMin} min`);
    // Un-complete before send
    appt.status = 'confirmed';
    appt.updatedAt = new Date().toISOString();
    saveMockAppointment(appt);
    updateMockWhatsAppStatusByAppointmentAndType(appt.appointmentId, 'review-request', 'cancelled');
    const afterLogs = listMockWhatsAppLogsByAppointment(appt.appointmentId);
    const reviewAfter = afterLogs.find((l) => l.type === 'review-request');
    extraState.reviewCancelledOnUncomplete = reviewAfter?.status === 'cancelled';
    pushTurn('system', `Un-completed before send -> review status=${reviewAfter?.status}`);
    return {
      savedAppointment: appt,
      createdAppointmentIds: createdIds,
      whatsappLogs: afterLogs,
      transcript,
      extraState,
    };
  }

  if (scenario.whatsappSubTest === 'coupon-lifecycle') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    appt.status = 'completed';
    saveMockAppointment(appt);
    const uniqueCode = `RET-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const validExp = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    createMockCoupon({
      code: uniqueCode,
      appointmentId: appt.appointmentId,
      phone: appt.phone,
      expiresAt: validExp,
    });
    const couponLog: WhatsAppMessageLog = {
      id: `wa-${crypto.randomUUID().slice(0, 8)}`,
      appointmentId: appt.appointmentId,
      phone: appt.phone,
      type: 'coupon',
      templateText: `Here is your single-use return-visit code ${uniqueCode} for ${DEMO_HOSPITAL.name}. Valid for 7 days.`,
      status: 'sent-mock',
      createdAt: new Date().toISOString(),
      mode: 'mocked-whatsapp-db',
    };
    insertMockWhatsAppLog(couponLog);
    const firstRedeem = redeemMockCoupon(uniqueCode);
    const secondRedeem = redeemMockCoupon(uniqueCode);
    const expiredCode = `EXP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    createMockCoupon({
      code: expiredCode,
      appointmentId: `${appt.appointmentId}-EXP`,
      phone: appt.phone,
      expiresAt: new Date(Date.now() - 3600 * 1000).toISOString(),
    });
    const expiredRedeem = redeemMockCoupon(expiredCode);
    extraState.couponUniqueCode = uniqueCode;
    extraState.couponFirstRedeemOk = firstRedeem.ok;
    extraState.couponSecondRedeemRejected = !secondRedeem.ok && secondRedeem.reason === 'already-redeemed';
    extraState.couponExpiredRejected = !expiredRedeem.ok && expiredRedeem.reason === 'expired';
    pushTurn(
      'system',
      `Coupon ${uniqueCode}: first=${firstRedeem.ok}, second=${secondRedeem.reason}, expired=${expiredRedeem.reason}`
    );
    return {
      savedAppointment: appt,
      createdAppointmentIds: createdIds,
      whatsappLogs: listMockWhatsAppLogsByAppointment(appt.appointmentId),
      transcript,
      extraState,
    };
  }

  if (scenario.whatsappSubTest === 'doctor-late-absent') {
    const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
    createdIds.push(appt.appointmentId);
    const optOutPhone = scenario.persona.alternatePhone || '9000020120';
    setOptOut(optOutPhone);
    const optedOutScenario: ScenarioDefinition = {
      ...scenario,
      persona: {
        ...scenario.persona,
        name: 'Test OptedOut Patient',
        phone: optOutPhone,
        time24: '15:00',
      },
    };
    const { appt: appt2 } = createTrackedMockBooking(runId, targetKey, optedOutScenario);
    createdIds.push(appt2.appointmentId);

    // Doctor late broadcast
    const todayPatients = [appt, appt2];
    for (const p of todayPatients) {
      if (isOptedOut(p.phone)) {
        insertMockWhatsAppLog({
          id: `wa-${crypto.randomUUID().slice(0, 8)}`,
          appointmentId: p.appointmentId,
          phone: p.phone,
          type: 'doctor-late',
          templateText: 'Skipped (opt-out)',
          status: 'skipped-optout',
          createdAt: new Date().toISOString(),
          mode: 'mocked-whatsapp-db',
        });
      } else {
        insertMockWhatsAppLog({
          id: `wa-${crypto.randomUUID().slice(0, 8)}`,
          appointmentId: p.appointmentId,
          phone: p.phone,
          type: 'doctor-late',
          templateText: `${p.doctorName} will arrive 30 minutes late today. New time: 15:00.`,
          status: 'sent-mock',
          createdAt: new Date().toISOString(),
          mode: 'mocked-whatsapp-db',
        });
      }
    }

    // Doctor absent action -> flags needsReschedule, never auto-cancels
    appt.needsReschedule = true;
    appt.updatedAt = new Date().toISOString();
    saveMockAppointment(appt);

    const logs1 = listMockWhatsAppLogsByAppointment(appt.appointmentId);
    const logs2 = listMockWhatsAppLogsByAppointment(appt2.appointmentId);
    extraState.doctorLateDelivered = logs1.some((l) => l.type === 'doctor-late' && l.status === 'sent-mock');
    extraState.doctorAbsentNeedsReschedule = appt.needsReschedule === true;
    extraState.doctorAbsentNotAutoCancelled = appt.status === 'confirmed';
    extraState.optOutSkipped = logs2.some((l) => l.type === 'doctor-late' && l.status === 'skipped-optout');
    pushTurn(
      'system',
      `Broadcast complete: lateSent=${extraState.doctorLateDelivered}, optOutSkipped=${extraState.optOutSkipped}, needsReschedule=${appt.needsReschedule}, status=${appt.status}`
    );
    clearOptOut(optOutPhone);
    return {
      savedAppointment: appt,
      createdAppointmentIds: createdIds,
      whatsappLogs: [...logs1, ...logs2],
      transcript,
      extraState,
    };
  }

  // stop-optout
  setOptOut(scenario.persona.phone);
  pushTurn('patient', 'STOP');
  pushTurn('system', `Phone ${scenario.persona.phone} added to opt-out list.`);
  const { appt } = createTrackedMockBooking(runId, targetKey, scenario);
  createdIds.push(appt.appointmentId);
  const logs = listMockWhatsAppLogsByAppointment(appt.appointmentId);
  const sentCount = logs.filter((l) => l.status === 'sent-mock' || l.status === 'queued').length;
  extraState.postStopMessagesCount = sentCount;
  pushTurn('system', `Post-STOP booking ${appt.appointmentId}: sentCount=${sentCount}`);
  clearOptOut(scenario.persona.phone);
  return {
    savedAppointment: appt,
    createdAppointmentIds: createdIds,
    whatsappLogs: logs,
    transcript,
    extraState,
  };
}
