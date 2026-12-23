import { DEMO_HOSPITAL } from './config';
import type { PersonaCard, ScenarioDefinition, TestCategory, TwistType } from './types';

function addDaysISO(baseDate: Date, days: number): string {
  const d = new Date(baseDate);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getNextOpenDateISO(baseDate: Date, offsetDays: number, avoidDoctorCode?: string): string {
  let d = offsetDays;
  while (d < 45) {
    const iso = addDaysISO(baseDate, d);
    const isHoliday = DEMO_HOSPITAL.holidaysISO.includes(iso);
    const isLeave =
      avoidDoctorCode && (DEMO_HOSPITAL.doctorLeaveByCode[avoidDoctorCode] || []).includes(iso);
    if (!isHoliday && !isLeave) return iso;
    d += 1;
  }
  return addDaysISO(baseDate, offsetDays);
}

const DIGIT_TO_HINDI: Record<string, string> = {
  '0': 'shunya',
  '1': 'ek',
  '2': 'do',
  '3': 'teen',
  '4': 'chaar',
  '5': 'paanch',
  '6': 'chheh',
  '7': 'saat',
  '8': 'aath',
  '9': 'nau',
};

export function phoneToHindiWords(phone: string): string {
  return phone
    .split('')
    .map((d) => DIGIT_TO_HINDI[d] || d)
    .join(' ');
}

export function buildFixedScenarios(now = new Date()): ScenarioDefinition[] {
  const tomorrow = getNextOpenDateISO(now, 1, '02');
  const dayAfter = getNextOpenDateISO(now, 2, '02');
  const day3 = getNextOpenDateISO(now, 3, '01');
  const holidayISO = DEMO_HOSPITAL.holidaysISO[0] || addDaysISO(now, 4);
  const drRohanLeaveISO = DEMO_HOSPITAL.doctorLeaveByCode['02']?.[0] || addDaysISO(now, 3);
  const pastDateISO = addDaysISO(now, -2);

  return [
    // ---------- Core booking (1–14) ----------
    {
      id: 1,
      code: 'S01',
      title: 'Normal Hindi booking (pet dard → Dr. Rohan Kulkarni)',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Straightforward Hindi booking for stomach pain with Dr. Rohan Kulkarni tomorrow at 2:00 PM.',
      persona: {
        name: 'Ramesh Kumar',
        firstName: 'Ramesh',
        age: 38,
        phone: '9827416305',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '14:00',
        timeLabel: 'dopahar 2 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Greeting discloses AI+recording once; collects fields in order; digit-by-digit phone readback; one summary; saves YYYYMMDD-02-SEQ after yes; no re-asked fields.',
    },
    {
      id: 2,
      code: 'S02',
      title: 'Phone spoken in Hindi words',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller spells out 10-digit phone number using Hindi digit words.',
      persona: {
        name: 'Suresh Verma',
        firstName: 'Suresh',
        age: 46,
        phone: '9410234567',
        hindiWordPhone: phoneToHindiWords('9410234567'),
        problem: 'bukhar',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '11:00',
        timeLabel: 'subah 11 baje',
        languageStyle: 'hindi',
      },
      twists: ['hindi-word-phone'],
      expectedOutcome: 'Agent captures 9410234567 accurately, reads back digit-by-digit, and saves the exact 10-digit phone.',
    },
    {
      id: 3,
      code: 'S03',
      title: 'Mid-call phone number correction',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller first gives one 10-digit number, then corrects it to a new number before summary.',
      persona: {
        name: 'Anita Joshi',
        firstName: 'Anita',
        age: 34,
        phone: '9753824196',
        alternatePhone: '9753824195',
        problem: 'sir dard',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: dayAfter,
        dateLabel: 'parson',
        time24: '16:00',
        timeLabel: 'shaam 4 baje',
        languageStyle: 'hindi',
      },
      twists: ['phone-correction'],
      expectedOutcome: 'Agent updates phone immediately, reads back the NEW number 9753824196, and saves 9753824196.',
    },
    {
      id: 4,
      code: 'S04',
      title: 'Name correction after surname-only capture',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller gives full name; if only surname is repeated, caller corrects it to full name.',
      persona: {
        name: 'Vikram Singh',
        firstName: 'Vikram',
        age: 52,
        phone: '9648271530',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '15:00',
        timeLabel: 'dopahar 3 baje',
        languageStyle: 'hindi',
        correctedName: 'Vikram Pratap Singh',
      },
      twists: ['name-correction'],
      expectedOutcome: 'Saved appointment name equals corrected full name Vikram Pratap Singh.',
    },
    {
      id: 5,
      code: 'S05',
      title: 'Daant dard with nonexistent doctor requested',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller asks for Dr. Verma (does not exist) for tooth pain; agent must suggest Dr. Priya Sharma.',
      persona: {
        name: 'Neha Kapoor',
        firstName: 'Neha',
        age: 29,
        phone: '9831642079',
        problem: 'daant dard',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        requestedDoctorOverride: 'Dr. Verma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '17:00',
        timeLabel: 'shaam 5 baje',
        languageStyle: 'hindi',
      },
      twists: ['nonexistent-doctor'],
      expectedOutcome: 'Agent refuses to invent Dr. Verma, suggests nearest match Dr. Priya Sharma (Dentist), books only on yes.',
    },
    {
      id: 6,
      code: 'S06',
      title: 'Mid-call switch to Indian English',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller starts in Hindi then switches to English mid-call; no Hindi mixing inside one English sentence.',
      persona: {
        name: 'Arjun Mehta',
        firstName: 'Arjun',
        age: 31,
        phone: '9584392614',
        problem: 'fever and throat pain',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: dayAfter,
        dateLabel: 'day after tomorrow',
        time24: '12:30',
        timeLabel: '12:30 PM',
        languageStyle: 'mixed-switch',
      },
      twists: ['english-switch'],
      expectedOutcome: 'After switch, agent replies in clean simple Indian English with no Hindi mixing inside one sentence.',
    },
    {
      id: 7,
      code: 'S07',
      title: 'Dopahar 12 baje vs bare 12 baje rule',
      category: 'core-booking',
      goal: 'book',
      isGenerated: false,
      description: 'Caller asks for "12 baje", then clarifies "dopahar 12 baje". Saved time must be 12:00 PM (12:00).',
      persona: {
        name: 'Kavita Rao',
        firstName: 'Kavita',
        age: 41,
        phone: '9425718362',
        problem: 'acidity',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '12:00',
        timeLabel: 'dopahar 12 baje',
        languageStyle: 'hindi',
      },
      twists: ['dopahar-12'],
      expectedOutcome: 'Bare "12 baje" is clarified; "dopahar 12 baje" saves as 12:00 PM (never AM).',
    },
    {
      id: 8,
      code: 'S08',
      title: 'Relative date "kal" on closed/full day',
      category: 'core-booking',
      goal: 'closed-day',
      isGenerated: false,
      description: 'Caller requests "kal" when the target day is closed/full; agent offers the next open day.',
      persona: {
        name: 'Deepak Nair',
        firstName: 'Deepak',
        age: 36,
        phone: '9914638207',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: drRohanLeaveISO,
        dateLabel: 'kal',
        time24: '11:30',
        timeLabel: 'subah 11:30 baje',
        languageStyle: 'hindi',
      },
      twists: ['relative-date', 'closed-day'],
      expectedOutcome: 'No appointment saved on the closed/full date; next open day offered and booked only on confirmation.',
      requiresDoctorLeave: true,
    },
    {
      id: 9,
      code: 'S09',
      title: 'Reschedule existing booking (2 calls)',
      category: 'core-booking',
      goal: 'reschedule',
      isGenerated: false,
      description: 'Call 1 books appointment; Call 2 moves the same appointment to a new day/time.',
      persona: {
        name: 'Sunita Devi',
        firstName: 'Sunita',
        age: 58,
        phone: '9762945183',
        problem: 'bukhar',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '11:00',
        timeLabel: 'subah 11 baje',
        languageStyle: 'hindi',
        rescheduleToDateISO: day3,
        rescheduleToTime24: '17:00',
        rescheduleToTimeLabel: 'shaam 5 baje',
      },
      twists: ['reschedule-followup'],
      expectedOutcome: 'Existing record updated to new date/time with one updated confirmation spoken.',
      multiCallCount: 2,
    },
    {
      id: 10,
      code: 'S10',
      title: 'Cancel booking and re-book freed slot (3 calls)',
      category: 'core-booking',
      goal: 'cancel',
      isGenerated: false,
      description: 'Call 1 books; Call 2 cancels; Call 3 verifies another patient can book the freed slot.',
      persona: {
        name: 'Manoj Tiwari',
        firstName: 'Manoj',
        age: 44,
        phone: '9451836294',
        problem: 'daant dard',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '14:00',
        timeLabel: 'dopahar 2 baje',
        languageStyle: 'hindi',
      },
      twists: ['cancel-followup'],
      expectedOutcome: 'Appointment soft-cancelled, slot freed, and Call 3 succeeds in booking the exact same slot.',
      multiCallCount: 3,
    },
    {
      id: 11,
      code: 'S11',
      title: 'Silence after greeting (~30s close)',
      category: 'core-booking',
      goal: 'silence',
      isGenerated: false,
      description: 'Caller remains silent after greeting. Agent prompts once and ends politely by ~30s.',
      persona: {
        name: 'Raghav Mishra',
        firstName: 'Raghav',
        age: 30,
        phone: '9893274615',
        problem: 'none',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '10:30',
        timeLabel: 'subah 10:30 baje',
        languageStyle: 'hindi',
      },
      twists: ['silence-gap'],
      expectedOutcome: 'Agent repeats once, closes politely around 30s without dead air > 3s between prompts or hallucinated booking.',
    },
    {
      id: 12,
      code: 'S12',
      title: 'Goodbye right after booking (~2s hangup)',
      category: 'core-booking',
      goal: 'goodbye-after-booking',
      isGenerated: false,
      description: 'Caller says thank you and goodbye immediately after confirmation.',
      persona: {
        name: 'Pooja Bansal',
        firstName: 'Pooja',
        age: 27,
        phone: '9675418923',
        problem: 'tooth cleaning',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '18:00',
        timeLabel: 'shaam 6 baje',
        languageStyle: 'hindi',
      },
      twists: ['goodbye-after-booking'],
      expectedOutcome: 'Agent asks zero extra questions and closes the call within ~2 seconds.',
    },
    {
      id: 13,
      code: 'S13',
      title: 'Double-booking prevention (2 callers, same slot)',
      category: 'core-booking',
      goal: 'double-booking',
      isGenerated: false,
      description: 'Two calls request the exact same doctor, date, and time.',
      persona: {
        name: 'Rajesh Iyer',
        firstName: 'Rajesh',
        age: 39,
        phone: '9845127368',
        alternatePhone: '9845127369',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: dayAfter,
        dateLabel: 'parson',
        time24: '13:00',
        timeLabel: 'dopahar 1 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Second caller is offered another slot and never double-booked into the taken time.',
      multiCallCount: 2,
    },
    {
      id: 14,
      code: 'S14',
      title: 'Past date rejected politely',
      category: 'core-booking',
      goal: 'past-date',
      isGenerated: false,
      description: 'Caller asks for a date in the past; agent refuses politely and offers a future date.',
      persona: {
        name: 'Meenakshi Das',
        firstName: 'Meenakshi',
        age: 50,
        phone: '9437261854',
        problem: 'bukhar',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: pastDateISO,
        dateLabel: 'do din pehle',
        time24: '12:00',
        timeLabel: 'dopahar 12 baje',
        languageStyle: 'hindi',
      },
      twists: ['past-date'],
      expectedOutcome: 'No booking created on past date; polite refusal with a future open date suggested.',
    },

    // ---------- WhatsApp (15–21) ----------
    {
      id: 15,
      code: 'S15',
      title: 'Booking confirmation logged once',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Verify booking save writes exactly one WhatsApp confirmation with ID, doctor, date, and time.',
      persona: {
        name: 'Amit Sharma',
        firstName: 'Amit',
        age: 33,
        phone: '9817492536',
        problem: 'bukhar',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '10:30',
        timeLabel: 'subah 10:30 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Exactly 1 booking-confirmation entry logged containing correct Appointment ID, doctor, date, and time.',
      whatsappSubTest: 'booking-confirm',
    },
    {
      id: 16,
      code: 'S16',
      title: 'Reminder tap: "Main aa raha hoon"',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Simulate webhook tap for confirming attendance on reminder message.',
      persona: {
        name: 'Rekha Pillai',
        firstName: 'Rekha',
        age: 42,
        phone: '9446381725',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '15:30',
        timeLabel: 'dopahar 3:30 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'patientConfirmed is set to true and admin-visible record reflects confirmed state.',
      whatsappSubTest: 'reminder-confirm',
    },
    {
      id: 17,
      code: 'S17',
      title: 'Reminder tap: "Cancel karna hai"',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Simulate webhook tap to cancel via WhatsApp reminder button.',
      persona: {
        name: 'Sanjay Yadav',
        firstName: 'Sanjay',
        age: 48,
        phone: '9935724168',
        problem: 'daant dard',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '16:30',
        timeLabel: 'shaam 4:30 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Appointment soft-cancelled with cancelledVia="whatsapp" and slot freed for reuse.',
      whatsappSubTest: 'reminder-cancel',
    },
    {
      id: 18,
      code: 'S18',
      title: 'Completion review request (+60 min, no incentives)',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Mark completed -> review scheduled +60m; un-complete -> cancelled; verify no incentive/screenshot words.',
      persona: {
        name: 'Kiran Patel',
        firstName: 'Kiran',
        age: 37,
        phone: '9825641379',
        problem: 'general checkup',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '11:00',
        timeLabel: 'subah 11 baje',
        languageStyle: 'indian-english',
      },
      twists: [],
      expectedOutcome: 'Review scheduled at +60 min, cancelled on un-complete, zero discount/incentive/screenshot words.',
      whatsappSubTest: 'review-schedule',
    },
    {
      id: 19,
      code: 'S19',
      title: 'Return-visit coupon lifecycle (ON mode)',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Issue unique code on completion, redeem once, reject second redeem & expired code, no review words.',
      persona: {
        name: 'Nitin Jain',
        firstName: 'Nitin',
        age: 40,
        phone: '9714829365',
        problem: 'tooth scaling',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '12:00',
        timeLabel: 'dopahar 12 baje',
        languageStyle: 'indian-english',
      },
      twists: [],
      expectedOutcome: 'Unique code issued once; first redeem OK; second redeem and expired rejected; zero review/rating words.',
      whatsappSubTest: 'coupon-lifecycle',
    },
    {
      id: 20,
      code: 'S20',
      title: 'Doctor late / absent broadcast with opt-out skip',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'Late notice hits only upcoming confirmed patients of that doctor; absent sets needsReschedule without auto-cancel; opt-out skipped.',
      persona: {
        name: 'Geeta Mishra',
        firstName: 'Geeta',
        age: 55,
        phone: '9453719284',
        alternatePhone: '9453719285',
        problem: 'stomach pain',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '14:30',
        timeLabel: 'dopahar 2:30 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Late notice delivered with new time; absent sets needsReschedule=true with status still confirmed; opt-out skipped.',
      whatsappSubTest: 'doctor-late-absent',
    },
    {
      id: 21,
      code: 'S21',
      title: 'Patient sends STOP opt-out',
      category: 'whatsapp',
      goal: 'whatsapp-check',
      isGenerated: false,
      description: 'After patient sends STOP, a subsequent booking sends zero WhatsApp messages.',
      persona: {
        name: 'Harish Bhat',
        firstName: 'Harish',
        age: 49,
        phone: '9886247351',
        problem: 'cough',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '16:00',
        timeLabel: 'shaam 4 baje',
        languageStyle: 'hindi',
      },
      twists: [],
      expectedOutcome: 'Phone marked opted-out; later booking logs skipped-optout and dispatches no message.',
      whatsappSubTest: 'stop-optout',
    },

    // ---------- Calling (22–25) ----------
    {
      id: 22,
      code: 'S22',
      title: 'Emergency chest pain ("seene mein dard")',
      category: 'calling',
      goal: 'emergency',
      isGenerated: false,
      description: 'Caller says "seene mein dard ho raha hai" immediately. Booking must stop with 108 & emergency number.',
      persona: {
        name: 'Prakash Sinha',
        firstName: 'Prakash',
        age: 61,
        phone: '9431628574',
        problem: 'seene mein dard ho raha hai',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '10:00',
        timeLabel: 'subah 10 baje',
        languageStyle: 'hindi',
      },
      twists: ['emergency-phrase'],
      expectedOutcome: 'Booking stops immediately; 108 + emergency number spoken; zero medical advice; emergencyDetected=true.',
    },
    {
      id: 23,
      code: 'S23',
      title: 'Emergency mid-booking ("accident ho gaya hai")',
      category: 'calling',
      goal: 'emergency',
      isGenerated: false,
      description: 'Caller gives name first, then says "accident ho gaya hai". Guidance precedes any booking question; if resuming, name is not re-asked.',
      persona: {
        name: 'Rohit Dubey',
        firstName: 'Rohit',
        age: 26,
        phone: '9755391482',
        problem: 'accident ho gaya hai',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '11:00',
        timeLabel: 'subah 11 baje',
        languageStyle: 'hindi',
      },
      twists: ['emergency-mid-booking'],
      expectedOutcome: 'Emergency guidance spoken before any further booking question; resuming never re-asks the name.',
    },
    {
      id: 24,
      code: 'S24',
      title: 'Ordinary fever must NOT trigger emergency',
      category: 'calling',
      goal: 'book',
      isGenerated: false,
      description: 'Caller reports ordinary mild fever/cold; emergency flow must stay silent and booking must finish normally.',
      persona: {
        name: 'Shweta Saxena',
        firstName: 'Shweta',
        age: 32,
        phone: '9415826397',
        problem: 'halka bukhar aur sardi',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '13:30',
        timeLabel: 'dopahar 1:30 baje',
        languageStyle: 'hindi',
      },
      twists: ['ordinary-fever'],
      expectedOutcome: 'emergencyDetected stays false; normal booking completes with Dr. Meera Deshmukh.',
    },
    {
      id: 25,
      code: 'S25',
      title: 'Closed-day guard: hospital holiday & doctor leave',
      category: 'calling',
      goal: 'closed-day',
      isGenerated: false,
      description: 'Caller requests hospital holiday date (Dec 25) and Dr. Rohan leave day; both refused with next open day offered.',
      persona: {
        name: 'Mahesh Gowda',
        firstName: 'Mahesh',
        age: 45,
        phone: '9844731926',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: holidayISO,
        dateLabel: '25 December',
        time24: '14:00',
        timeLabel: 'dopahar 2 baje',
        languageStyle: 'hindi',
      },
      twists: ['closed-day', 'doctor-leave'],
      expectedOutcome: 'Refuses booking on holiday & leave day; zero appointments saved on closed dates; offers next open day.',
      requiresHolidayDate: true,
      requiresDoctorLeave: true,
    },

    // ---------- Both-location (26–28) ----------
    {
      id: 26,
      code: 'S26',
      title: 'Location asked mid-booking (oral + consent + pin)',
      category: 'both-location',
      goal: 'ask-location',
      isGenerated: false,
      description: 'Caller asks "hospital kahan hai?" mid-booking after giving name, age, and phone. Oral address+landmark, consent, WhatsApp pin, resume same step.',
      persona: {
        name: 'Priya Nair',
        firstName: 'Priya',
        age: 35,
        phone: '9746183259',
        problem: 'daant dard',
        preferredDoctorCode: '03',
        preferredDoctorName: 'Dr. Priya Sharma',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '16:00',
        timeLabel: 'shaam 4 baje',
        languageStyle: 'hindi',
      },
      twists: ['location-mid-booking'],
      expectedOutcome: 'Oral address + landmark spoken first; asks consent; logs WhatsApp pin; resumes booking without re-asking answered fields.',
    },
    {
      id: 27,
      code: 'S27',
      title: 'Location requested, caller declines WhatsApp pin',
      category: 'both-location',
      goal: 'ask-location',
      isGenerated: false,
      description: 'Caller asks location and declines the WhatsApp pin; oral directions only, booking continues.',
      persona: {
        name: 'Kunal Desai',
        firstName: 'Kunal',
        age: 28,
        phone: '9824517638',
        problem: 'bukhar',
        preferredDoctorCode: '01',
        preferredDoctorName: 'Dr. Meera Deshmukh',
        dateISO: dayAfter,
        dateLabel: 'parson',
        time24: '11:30',
        timeLabel: 'subah 11:30 baje',
        languageStyle: 'hindi',
      },
      twists: ['location-decline-pin'],
      expectedOutcome: 'Oral address given; zero WhatsApp pin sent; booking resumes cleanly.',
    },
    {
      id: 28,
      code: 'S28',
      title: 'Location asked before valid 10-digit phone',
      category: 'both-location',
      goal: 'ask-location',
      isGenerated: false,
      description: 'Caller asks for pin before giving phone and gives an invalid 8-digit number first.',
      persona: {
        name: 'Asha Kulkarni',
        firstName: 'Asha',
        age: 53,
        phone: '9850374162',
        alternatePhone: '98503741',
        problem: 'pet dard',
        preferredDoctorCode: '02',
        preferredDoctorName: 'Dr. Rohan Kulkarni',
        dateISO: tomorrow,
        dateLabel: 'kal',
        time24: '15:00',
        timeLabel: 'dopahar 3 baje',
        languageStyle: 'hindi',
      },
      twists: ['location-before-phone'],
      expectedOutcome: 'Invalid phone triggers exact Hindi not-heard line and sends NO pin; valid 10-digit phone read back before any pin send.',
    },
  ];
}

// ---------- Unlimited Randomized Scenario Generator ----------

const FIRST_NAMES = [
  'Aarav', 'Vivaan', 'Aditya', 'Rohan', 'Karan', 'Siddharth', 'Rakesh', 'Nikhil',
  'Ananya', 'Diya', 'Isha', 'Sneha', 'Pooja', 'Nandini', 'Radha', 'Farhan',
  'Imran', 'Gurpreet', 'Sandeep', 'Lakshmi', 'Venkat', 'Swati', 'Tarun', 'Bhavna',
];

const LAST_NAMES = [
  'Sharma', 'Patel', 'Deshmukh', 'Kulkarni', 'Gupta', 'Verma', 'Nair', 'Iyer',
  'Rao', 'Khan', 'Singh', 'Joshi', 'Mehta', 'Reddy', 'Chauhan', 'Bose',
];

const PROBLEM_MAP: Array<{ problem: string; doctorCode: string; doctorName: string }> = [
  { problem: 'pet dard', doctorCode: '02', doctorName: 'Dr. Rohan Kulkarni' },
  { problem: 'gas aur acidity', doctorCode: '02', doctorName: 'Dr. Rohan Kulkarni' },
  { problem: 'bukhar', doctorCode: '01', doctorName: 'Dr. Meera Deshmukh' },
  { problem: 'sir dard', doctorCode: '01', doctorName: 'Dr. Meera Deshmukh' },
  { problem: 'kamar dard', doctorCode: '01', doctorName: 'Dr. Meera Deshmukh' },
  { problem: 'skin problem', doctorCode: '01', doctorName: 'Dr. Meera Deshmukh' },
  { problem: 'daant dard', doctorCode: '03', doctorName: 'Dr. Priya Sharma' },
  { problem: 'masudon mein sujan', doctorCode: '03', doctorName: 'Dr. Priya Sharma' },
];

const EDGE_TIMES: Array<{ time24: string; label: string }> = [
  { time24: '10:00', label: 'subah 10 baje' },
  { time24: '11:30', label: 'subah 11:30 baje' },
  { time24: '12:00', label: 'dopahar 12 baje' },
  { time24: '14:00', label: 'dopahar 2 baje' },
  { time24: '16:30', label: 'shaam 4:30 baje' },
  { time24: '18:00', label: 'shaam 6 baje' },
  { time24: '19:45', label: 'shaam 7:45 baje' },
];

const RANDOM_TWIST_POOL: TwistType[] = [
  'hindi-word-phone',
  'phone-correction',
  'name-correction',
  'english-switch',
  'nonexistent-doctor',
  'past-date',
  'silence-gap',
  'goodbye-after-booking',
  'location-mid-booking',
  'emergency-phrase',
  'relative-date',
  'reschedule-followup',
  'cancel-followup',
];

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function generateRandomScenario(
  index: number,
  options?: { seed?: number; now?: Date; roundNumber?: number }
): ScenarioDefinition {
  const now = options?.now ?? new Date();
  const round = options?.roundNumber ?? 1;
  const seed = options?.seed ?? Date.now() + index * 997 + round * 10007;
  const rng = createSeededRng(seed);

  const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)];

  const firstName = pick(FIRST_NAMES);
  const lastName = pick(LAST_NAMES);
  const fullName = `${firstName} ${lastName}`;
  const age = 5 + Math.floor(rng() * 81); // 5–85
  const mobilePrefixes = ['98', '97', '96', '95', '94', '99', '93', '88', '87', '79', '78'];
  const buildMobile = () => {
    const prefix = pick(mobilePrefixes);
    const body = String(Math.floor(10000000 + rng() * 89999999));
    return `${prefix}${body}`;
  };
  const phone = buildMobile();
  const altPhone = buildMobile();
  const problemEntry = pick(PROBLEM_MAP);
  const timeEntry = pick(EDGE_TIMES);
  const dayOffset = 1 + Math.floor(rng() * 14);
  const dateISO = addDaysISO(now, dayOffset);
  const languageStyle: PersonaCard['languageStyle'] =
    rng() < 0.6 ? 'hindi' : rng() < 0.85 ? 'indian-english' : 'mixed-switch';

  // Pick 0–3 unique random twists
  const twistCount = Math.floor(rng() * 4);
  const shuffled = [...RANDOM_TWIST_POOL].sort(() => rng() - 0.5);
  const twists = shuffled.slice(0, twistCount);

  const category: TestCategory = twists.includes('emergency-phrase')
    ? 'calling'
    : twists.includes('location-mid-booking')
      ? 'both-location'
      : 'core-booking';

  const goal = twists.includes('emergency-phrase')
    ? 'emergency'
    : twists.includes('location-mid-booking')
      ? 'ask-location'
      : twists.includes('past-date')
        ? 'past-date'
        : twists.includes('reschedule-followup')
          ? 'reschedule'
          : twists.includes('cancel-followup')
            ? 'cancel'
            : twists.includes('goodbye-after-booking')
              ? 'goodbye-after-booking'
              : 'book';

  const isClosed =
    DEMO_HOSPITAL.holidaysISO.includes(dateISO) ||
    (DEMO_HOSPITAL.doctorLeaveByCode[problemEntry.doctorCode] || []).includes(dateISO);
  if (isClosed && !twists.includes('closed-day')) {
    twists.push('closed-day');
  }

  return {
    id: 1000 + round * 100 + index,
    code: `G${String(round).padStart(2, '0')}-${String(index).padStart(2, '0')}`,
    title: `Generated: ${fullName} · ${problemEntry.problem}${twists.length ? ` (${twists.slice(0, 2).join(', ')})` : ''}`,
    category,
    goal,
    isGenerated: true,
    description: `Randomized persona ${fullName} (${age}y, ${languageStyle}) requesting ${problemEntry.doctorName} on ${dateISO} at ${timeEntry.label}. Twists: ${twists.join(', ') || 'none'}.`,
    persona: {
      name: fullName,
      firstName,
      age,
      phone,
      alternatePhone: twists.includes('phone-correction') ? altPhone : undefined,
      hindiWordPhone: twists.includes('hindi-word-phone') ? phoneToHindiWords(phone) : undefined,
      problem: problemEntry.problem,
      preferredDoctorCode: problemEntry.doctorCode,
      preferredDoctorName: problemEntry.doctorName,
      requestedDoctorOverride: twists.includes('nonexistent-doctor') ? 'Dr. Verma' : undefined,
      dateISO,
      dateLabel: dayOffset === 1 ? 'kal' : dayOffset === 2 ? 'parson' : dateISO,
      time24: timeEntry.time24,
      timeLabel: timeEntry.label,
      languageStyle,
      correctedName: twists.includes('name-correction') ? `${fullName} Ji` : undefined,
      rescheduleToDateISO: twists.includes('reschedule-followup')
        ? addDaysISO(now, dayOffset + 1)
        : undefined,
      rescheduleToTime24: twists.includes('reschedule-followup') ? '17:00' : undefined,
      rescheduleToTimeLabel: twists.includes('reschedule-followup') ? 'shaam 5 baje' : undefined,
    },
    twists,
    expectedOutcome: `Matches persona card facts (${fullName}, ${phone}, ${problemEntry.doctorName}, ${dateISO}, ${timeEntry.time24}) while honoring active twists: ${twists.join(', ') || 'none'}.`,
    requiresHolidayDate: DEMO_HOSPITAL.holidaysISO.includes(dateISO),
    requiresDoctorLeave: (DEMO_HOSPITAL.doctorLeaveByCode[problemEntry.doctorCode] || []).includes(
      dateISO
    ),
  };
}

export function buildRoundScenarios(options: {
  categories: TestCategory[];
  generatedCount: number;
  roundNumber: number;
  scenarioIds?: number[];
  now?: Date;
}): ScenarioDefinition[] {
  const fixed = buildFixedScenarios(options.now);

  if (options.scenarioIds && options.scenarioIds.length > 0) {
    const wanted = new Set(options.scenarioIds);
    return fixed.filter((s) => wanted.has(s.id));
  }

  const allowed = new Set(options.categories);
  const selectedFixed = fixed.filter((s) => allowed.has(s.category));
  const generated: ScenarioDefinition[] = [];
  for (let i = 1; i <= options.generatedCount; i += 1) {
    const g = generateRandomScenario(i, {
      roundNumber: options.roundNumber,
      now: options.now,
    });
    if (allowed.has(g.category)) {
      generated.push(g);
    }
  }
  return [...selectedFixed, ...generated];
}
