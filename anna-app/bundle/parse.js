/* Pure parsing helpers for the VoiceCare UI.
 *
 * Kept free of DOM and Anna SDK imports so they can be unit-tested with
 * `node --test`. The regex path is the offline fallback; the LLM path is
 * merged over it in app.js.
 */

export const SPECIALTY_LABELS = {
  cardiology: "Cardiology",
  "general internal medicine": "General Internal Medicine",
  ent: "ENT (Ear-Nose-Throat)",
  dental: "Dental & Maxillofacial",
};

export const SPECIALTY_DOCTORS = {
  cardiology: "Nguyen",
  "general internal medicine": "Tran",
  ent: "Le",
  dental: "Pham",
};

export function todayISO(now = new Date()) {
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

export function addDaysISO(days, now = new Date()) {
  const value = new Date(now.getTime());
  value.setDate(value.getDate() + days);
  const local = new Date(value.getTime() - value.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

export function missingField(fields) {
  if (!fields.specialty) return "specialty";
  if (!fields.date) return "date";
  if (!fields.time) return "time";
  if (!fields.patient_name) return "patient_name";
  return null;
}

export function mergeFields(base, llm, regex, text) {
  const merged = { specialty: "", doctor: "", date: "", time: "", patient_name: "", phone: "", ...(base || {}) };
  const correction = /\b(instead|change|actually|correction|not|no)\b/i.test(text);

  if (correction) {
    for (const key of Object.keys(merged)) {
      if (regex[key]) merged[key] = regex[key];
      else if (llm && llm[key]) merged[key] = llm[key];
    }
    return merged;
  }

  for (const key of Object.keys(merged)) {
    if (!merged[key] && llm && llm[key]) merged[key] = llm[key];
    if (!merged[key] && regex[key]) merged[key] = regex[key];
  }
  return merged;
}

export function parseJsonObject(raw) {
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_error) {
    return null;
  }
}

function clockValue(hourText, minuteText, meridiemText) {
  let hour = Number(hourText);
  const minute = Number(minuteText || 0);
  const meridiem = String(meridiemText || "").toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (!meridiem && hour >= 1 && hour <= 7) hour += 12;
  if (hour > 23 || minute > 59) return "";
  let total = hour * 60 + minute;
  total = Math.round(total / 30) * 30;
  if (total >= 24 * 60) total = 23 * 60 + 30;
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function regexExtract(text, now = new Date()) {
  const lower = String(text || "").toLowerCase();
  const result = {
    specialty: "",
    doctor: "",
    date: "",
    time: "",
    patient_name: "",
    phone: "",
  };

  const specialtyAliases = [
    ["cardiology", ["cardiology", "cardio", "heart"]],
    [
      "general internal medicine",
      [
        "general internal medicine",
        "internal medicine",
        "general",
        "internal",
      ],
    ],
    ["ent", ["ent", "ear nose throat", "ear-nose-throat", "ear, nose and throat"]],
    ["dental", ["dental", "dentist", "maxillofacial", "teeth", "tooth"]],
  ];
  const hasWord = (value) =>
    new RegExp(`\\b${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(
      lower,
    );
  for (const [canonical, aliases] of specialtyAliases) {
    if (aliases.some(hasWord)) {
      result.specialty = canonical;
      break;
    }
  }

  const doctorMatch = lower.match(/\b(?:dr\.?|doctor)\s+([a-z]+)/i);
  if (doctorMatch) {
    const candidate = doctorMatch[1].toLowerCase();
    for (const doctor of Object.values(SPECIALTY_DOCTORS)) {
      if (doctor.toLowerCase() === candidate) result.doctor = doctor;
    }
  }

  if (lower.includes("day after tomorrow")) result.date = addDaysISO(2, now);
  else if (lower.includes("tomorrow")) result.date = addDaysISO(1, now);
  else if (lower.includes("today")) result.date = todayISO(now);
  else {
    const iso = lower.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
    if (iso) {
      result.date = `${iso[1]}-${String(iso[2]).padStart(2, "0")}-${String(iso[3]).padStart(2, "0")}`;
    } else {
      const weekdays = [
        "sunday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
      ];
      for (let index = 0; index < weekdays.length; index += 1) {
        if (lower.includes(weekdays[index])) {
          const diff = (index - now.getDay() + 7) % 7;
          result.date = addDaysISO(diff, now);
          break;
        }
      }
    }
  }

  const timeMatch =
    lower.match(
      /\b(?:at|around|by|make it|change to)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i,
    ) ||
    lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (timeMatch) {
    result.time = clockValue(timeMatch[1], timeMatch[2], timeMatch[3]);
  }

  // A bare answer to "What time?" — "9:30", "9 am", or just "10".
  if (!result.time) {
    const bareTime = lower.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
    if (bareTime) {
      result.time = clockValue(bareTime[1], bareTime[2], bareTime[3]);
    }
  }

  const nameMatch =
    text.match(
      /\b(?:for|patient(?: is| name is)?|name is)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/,
    ) || text.match(/\bfor\s+([a-z]+(?:\s+[a-z]+){0,2})/i);
  if (nameMatch) {
    const candidate = nameMatch[1]
      .split(/\s+/)
      .filter((word) => {
        const value = word.toLowerCase();
        return (
          !["cardiology", "general", "internal", "ent", "dental", "today", "tomorrow"].includes(
            value,
          ) &&
          !["at", "on", "in", "the", "a", "an"].includes(value)
        );
      })
      .slice(0, 3)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(" ");
    if (candidate.length >= 2) result.patient_name = candidate;
  }

  // A bare answer to "What name should I book under?" — "John Doe".
  // Only when nothing else was recognised, so "tomorrow" or "9:30" never
  // become a patient name.
  if (
    !result.patient_name &&
    !result.specialty &&
    !result.date &&
    !result.time &&
    !result.phone
  ) {
    const bareName = text
      .trim()
      .match(/^[A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,2}$/);
    if (bareName) {
      const blocked = new Set([
        "yes",
        "no",
        "okay",
        "ok",
        "sure",
        "please",
        "thanks",
        "thank",
        "you",
        "hello",
        "hi",
        "morning",
        "afternoon",
        "evening",
        "doctor",
        "doctor's",
        "dr",
        "cancel",
        "stop",
        "help",
      ]);
      const words = bareName[0].split(/\s+/);
      if (words.every((word) => !blocked.has(word.toLowerCase()))) {
        result.patient_name = words
          .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
          .join(" ");
      }
    }
  }

  const phoneMatch = text.match(/(\+?\d[\d\s\-().]{7,}\d)/);
  if (phoneMatch) {
    const candidate = phoneMatch[1].trim();
    const digits = candidate.replace(/\D/g, "");
    const looksLikeDate = /^\d{4}-\d{2}-\d{2}$/.test(candidate);
    if (!looksLikeDate && digits.length >= 9 && digits.length <= 15) {
      result.phone = candidate;
    }
  }

  return result;
}

export function previewConsent(utterance) {
  const text = String(utterance || "").toLowerCase();
  if (/\b(no|nope|cancel|stop|don'?t|not now)\b/.test(text)) return "no";
  if (/\b(yes|yeah|yep|sure|okay|ok|confirm|book it|go ahead)\b/.test(text)) {
    return "yes";
  }
  return "unclear";
}
