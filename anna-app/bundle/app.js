/* VoiceCare Anna App — voice-first clinic booking.
 *
 * The UI never decides a booking. It extracts fields, calls the bundled
 * Executa, and renders the result. The consent gate lives in Python.
 */

import {
  SPECIALTY_DOCTORS,
  SPECIALTY_LABELS,
  mergeFields,
  missingField,
  parseJsonObject,
  previewConsent,
  regexExtract,
  todayISO,
} from "./parse.js";

const TOOL_ID =
  (window.__ANNA_TOOL_IDS__ && window.__ANNA_TOOL_IDS__.voicecare) ||
  "tool-dev-voicecare";

const CLINIC_OPEN = 8 * 60;
const CLINIC_LAST = 16 * 60 + 30;

let AnnaAppRuntime = null;
try {
  ({ AnnaAppRuntime } = await import(
    "/static/anna-apps/_sdk/latest/index.js"
  ));
} catch (_error) {
  AnnaAppRuntime = null;
}

let anna = null;
let vs = null;
let mic = null;
let player = null;
let previewStore = createPreviewStore();

const state = {
  screen: "idle",
  mode: "connecting",
  draft: {},
  pending: null,
  booking: null,
  error: "",
  alternatives: [],
  question: "",
  transcript: "",
  listeningFor: "request",
  processing: false,
  confirmNote: "",
  finalTimer: null,
  speechTimer: null,
};

const el = (id) => document.getElementById(id);

function freshDraft() {
  return {
    specialty: "",
    doctor: "",
    date: "",
    time: "",
    patient_name: "",
    phone: "",
  };
}

function formatDate(iso) {
  if (!iso) return "";
  const [year, month, day] = iso.split("-").map(Number);
  const value = new Date(year, month - 1, day);
  return value.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function formatTime(value) {
  if (!value) return "";
  const [hourText, minuteText] = value.split(":");
  const hour = Number(hourText);
  const suffix = hour < 12 ? "AM" : "PM";
  const display = hour % 12 || 12;
  return `${display}:${minuteText} ${suffix}`;
}

function setScreen(name, patch = {}) {
  state.screen = name;
  Object.assign(state, patch);
  render();
}

function render() {
  document.querySelectorAll(".screen").forEach((screen) => {
    screen.classList.toggle("is-active", screen.id === `screen-${state.screen}`);
  });

  const pill = el("mode-pill");
  pill.classList.toggle("is-preview", state.mode === "preview");
  pill.classList.toggle("is-error", state.mode === "error");
  pill.textContent =
    state.mode === "live"
      ? "Live"
      : state.mode === "preview"
        ? "Preview mode"
        : state.mode === "error"
          ? "Offline"
          : "Connecting…";

  const questionBanner = el("question-banner");
  questionBanner.hidden = !state.question;
  if (state.question) el("question-text").textContent = state.question;

  if (state.screen === "listening") renderListening();
  if (state.screen === "confirm") renderConfirm();
  if (state.screen === "booked") renderBooked();
  if (state.screen === "error") renderError();
  if (state.screen === "checking") {
    el("checking-text").textContent =
      state.checkingText || "Looking for the slot you asked for.";
  }
}

function renderListening() {
  const consent = state.listeningFor === "consent";
  el("listening-kicker").textContent = state.processing
    ? "Processing"
    : consent
      ? "Confirming"
      : "Listening";
  el("listening-title").textContent = state.processing
    ? "One moment…"
    : consent
      ? "Say yes or no."
      : "Go ahead — I’m listening.";
  el("listening-help").textContent = state.processing
    ? "Turning your speech into a booking request."
    : consent
      ? "Say “yes” only if the readback is correct."
      : "Say the department, day, time, and the patient’s name.";
  el("live-transcript").textContent = state.transcript || "…";
  const stop = el("stop-btn");
  stop.disabled = state.processing;
  stop.textContent = state.processing ? "Processing…" : "Stop and check";
}

function renderConfirm() {
  const draft = state.draft || {};
  el("confirm-specialty").textContent =
    SPECIALTY_LABELS[draft.specialty] || "—";
  el("confirm-doctor").textContent = draft.doctor ? `Dr. ${draft.doctor}` : "—";
  el("confirm-when").textContent =
    draft.date && draft.time
      ? `${formatDate(draft.date)} at ${formatTime(draft.time)}`
      : "—";
  el("confirm-patient").textContent = draft.patient_name || "—";
  const phoneRow = el("confirm-phone-row");
  phoneRow.hidden = !draft.phone;
  el("confirm-phone").textContent = draft.phone || "";

  const note = el("confirm-note");
  note.hidden = !state.confirmNote;
  note.textContent = state.confirmNote;

  el("preview-consent").hidden = state.mode !== "preview";
}

function renderBooked() {
  const booking = state.booking || {};
  el("booked-summary").textContent = booking.summary || "";
  el("booking-id").textContent = booking.booking_id || "—";
  el("ics-text").value = booking.ics || "";
}

function renderError() {
  el("error-message").textContent = state.error || "Something went wrong.";
  const wrap = el("alternatives");
  const buttons = el("alternative-buttons");
  buttons.innerHTML = "";
  const alternatives = state.alternatives || [];
  wrap.hidden = alternatives.length === 0;
  alternatives.forEach((alt) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.textContent = alt.label || formatTime(alt.time);
    button.addEventListener("click", () => {
      state.draft.time = alt.time;
      state.error = "";
      state.alternatives = [];
      checkAndPrepare(state.draft);
    });
    buttons.appendChild(button);
  });
}

async function init() {
  bindEvents();

  const forcePreview =
    new URLSearchParams(window.location.search).get("preview") === "1";

  if (AnnaAppRuntime && !forcePreview) {
    try {
      anna = await AnnaAppRuntime.connect();
      state.mode = "live";
      try {
        await anna.window.set_title({ title: "VoiceCare" });
      } catch (_error) {
        /* title is cosmetic */
      }
    } catch (_error) {
      anna = null;
      state.mode = "preview";
    }
  } else {
    state.mode = "preview";
  }

  if (state.mode === "preview") {
    el("mode-pill").title =
      "Preview mode uses a local demo backend. Open inside Anna for real bookings.";
  }

  render();
}

function bindEvents() {
  el("start-btn").addEventListener("click", () => startListening("request"));
  el("stop-btn").addEventListener("click", stopListening);
  el("send-btn").addEventListener("click", () => {
    const input = el("request-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    handleRequest(text);
  });
  el("request-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      el("send-btn").click();
    }
  });

  el("confirm-voice-btn").addEventListener("click", () => {
    state.confirmNote = "";
    startListening("consent");
  });
  el("consent-send-btn").addEventListener("click", () => {
    const input = el("consent-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    state.confirmNote = "";
    confirmBooking(text, "text");
  });
  el("consent-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      el("consent-send-btn").click();
    }
  });
  el("change-btn").addEventListener("click", () => {
    state.pending = null;
    state.confirmNote = "";
    state.question = "What should I change? You can say the new day, time, or department.";
    setScreen("idle");
  });
  el("cancel-btn").addEventListener("click", () => {
    resetFlow();
  });

  el("download-btn").addEventListener("click", downloadICS);
  el("another-btn").addEventListener("click", resetFlow);

  el("retry-btn").addEventListener("click", () => {
    state.error = "";
    state.alternatives = [];
    if (state.draft && state.draft.specialty && state.draft.date && state.draft.time) {
      checkAndPrepare(state.draft);
    } else {
      setScreen("idle");
    }
  });
  el("error-home-btn").addEventListener("click", resetFlow);
}

function resetFlow() {
  if (mic) {
    try {
      mic.stop();
    } catch (_error) {
      /* noop */
    }
  }
  clearTimers();
  state.screen = "idle";
  state.draft = freshDraft();
  state.pending = null;
  state.booking = null;
  state.error = "";
  state.alternatives = [];
  state.question = "";
  state.transcript = "";
  state.listeningFor = "request";
  state.processing = false;
  state.confirmNote = "";
  render();
}

function clearTimers() {
  if (state.finalTimer) {
    clearTimeout(state.finalTimer);
    state.finalTimer = null;
  }
  if (state.speechTimer) {
    clearTimeout(state.speechTimer);
    state.speechTimer = null;
  }
}

async function startListening(kind) {
  if (!anna) {
    showError(
      "Voice needs the Anna app. You can still type the request below.",
      [],
    );
    return;
  }
  try {
    await ensureVoice();
    state.listeningFor = kind;
    state.transcript = "";
    state.processing = false;
    state.confirmNote = "";
    setScreen("listening");
    await mic.start();
  } catch (error) {
    const message =
      error && error.message
        ? error.message
        : "I could not open the microphone.";
    showError(
      `${message} Check the microphone permission for this app, then try again.`,
      [],
    );
  }
}

function stopListening() {
  if (!mic) return;
  try {
    mic.stop();
  } catch (_error) {
    /* noop */
  }
  if (vs) {
    try {
      vs.flushAudio();
    } catch (_error) {
      /* noop */
    }
  }
  state.processing = true;
  render();

  clearTimers();
  state.finalTimer = setTimeout(() => {
    if (state.screen !== "listening" || !state.processing) return;
    state.processing = false;
    if (state.listeningFor === "consent") {
      state.confirmNote =
        "I didn’t hear a clear answer. Tap the mic and say yes or no.";
      setScreen("confirm");
    } else {
      showError("I didn’t hear anything. Please try again.", []);
    }
  }, 8000);
}

async function ensureVoice() {
  if (vs && mic) return;
  vs = await anna.audio.session({
    llm: "none",
    language: "en",
    maxDurationSec: 600,
  });
  player = anna.audio.player({ sampleRate: 24000 });
  if (vs.audioConfig) {
    try {
      player.configure(vs.audioConfig);
    } catch (_error) {
      /* noop */
    }
  }
  mic = anna.audio.mic({ sampleRate: 16000 });
  mic.onChunk = (pcm16) => {
    try {
      vs.sendAudio(pcm16);
    } catch (_error) {
      /* noop */
    }
  };
  mic.onError = (error) => {
    if (state.screen === "listening") {
      showError(
        `Microphone error: ${error.message || "unknown error"}. Check the permission and try again.`,
        [],
      );
    }
  };

  vs.on("asr_partial", ({ text }) => {
    state.transcript = text || "";
    if (state.screen === "listening") renderListening();
  });
  vs.on("asr_final", ({ text }) => handleFinal(text));
  vs.on("tts_audio", ({ audio }) => {
    try {
      if (player) player.enqueue(audio);
    } catch (_error) {
      /* noop */
    }
  });
  vs.on("tts_done", () => {
    try {
      if (player) player.flush();
    } catch (_error) {
      /* noop */
    }
  });
  vs.on("interrupted", () => {
    try {
      if (player) player.stop();
    } catch (_error) {
      /* noop */
    }
  });
  vs.on("error", (event) => {
    if (state.screen === "listening") {
      showError(event.message || "The voice session had a problem.", []);
    }
  });
  vs.on("session_ended", () => {
    vs = null;
    mic = null;
    player = null;
  });
}

function handleFinal(rawText) {
  clearTimers();
  const text = (rawText || "").trim();
  state.processing = false;
  state.transcript = text;

  if (!text) {
    if (state.listeningFor === "consent") {
      state.confirmNote =
        "I didn’t hear a clear answer. Tap the mic and say yes or no.";
      setScreen("confirm");
    } else {
      showError("I didn’t hear anything. Please try again.", []);
    }
    return;
  }

  if (state.listeningFor === "consent") {
    confirmBooking(text);
  } else {
    handleRequest(text);
  }
}

async function handleRequest(text) {
  state.transcript = text;
  setScreen("checking", { checkingText: "Understanding your request…" });

  try {
    const fields = await extractFields(text, state.draft || freshDraft());
    state.draft = fields;
    const missing = missingField(fields);
    if (missing) {
      askMissing(missing);
      return;
    }
    await checkAndPrepare(fields);
  } catch (error) {
    showError(
      error.message || "I could not understand that request. Please try again.",
      [],
    );
  }
}

function askMissing(field) {
  const questions = {
    specialty:
      "Which department? Cardiology, general internal medicine, ENT, or dental.",
    date: "Which day? You can say today, tomorrow, or a date.",
    time: "What time? The clinic books from 8 AM to 5 PM.",
    patient_name: "What name should I put on the booking?",
  };
  state.question = questions[field] || "Could you tell me a little more?";
  state.processing = false;
  setScreen("idle");
  speak(state.question);
}

async function extractFields(text, base) {
  const regex = regexExtract(text);
  const llm = await llmExtract(text, base);
  return mergeFields(base, llm, regex, text);
}

async function llmExtract(text, base) {
  if (!anna) return null;
  const prompt = `You extract clinic booking fields from a patient's request.
Today is ${todayISO()}.
Departments: cardiology, general internal medicine, ent, dental.
Return ONLY a JSON object with these keys:
{"specialty": string|null, "doctor": string|null, "date": "YYYY-MM-DD"|null, "time": "HH:MM"|null, "patient_name": string|null, "phone": string|null}
Use 24-hour time. Do not guess a patient name. If the user is correcting an earlier request, use the new value.
Existing fields: ${JSON.stringify(base || {})}
Patient request: ${JSON.stringify(text)}`;

  try {
    const reply = await anna.llm.complete({
      messages: [
        { role: "user", content: { type: "text", text: prompt } },
      ],
      maxTokens: 400,
    });
    const raw = reply && reply.content ? reply.content.text : "";
    return parseJsonObject(raw);
  } catch (_error) {
    return null;
  }
}

async function checkAndPrepare(fields) {
  setScreen("checking", { checkingText: "Checking the clinic schedule…" });
  try {
    const availability = await invokeTool("check_availability", fields);
    if (!availability.available) {
      state.draft = fields;
      const message =
        availability.reason === "slot_taken"
          ? "That slot is already taken. Pick another time below, or say a different time."
          : availability.message ||
            "That time doesn’t work. Pick another time below.";
      showError(message, availability.alternatives || []);
      return;
    }

    const canonical = { ...fields, ...(availability.slot || {}) };
    setScreen("checking", { checkingText: "Preparing your readback…" });
    const prepared = await invokeTool("prepare_booking", canonical);
    if (!prepared.prepared) {
      state.draft = canonical;
      showError(
        prepared.message ||
          "That slot was taken while I was preparing it. Pick another time.",
        prepared.alternatives || [],
      );
      return;
    }

    state.pending = prepared;
    state.draft = { ...canonical, ...(prepared.slot || {}) };
    state.confirmNote = "";
    setScreen("confirm");
    speak(prepared.readback);
  } catch (error) {
    state.draft = fields;
    showError(
      error.message || "The booking service did not respond.",
      (error.details && error.details.alternatives) || [],
    );
  }
}

async function confirmBooking(utterance, modality = "voice") {
  if (!state.pending) {
    showError("The pending confirmation expired. Please start again.", []);
    return;
  }
  setScreen("checking", { checkingText: "Confirming your booking…" });
  try {
    const result = await invokeTool("confirm_booking", {
      confirmation_id: state.pending.confirmation_id,
      utterance,
      modality,
    });

    if (result.booked) {
      state.booking = result;
      setScreen("booked");
      speak(`Booked. Your reference is ${result.booking_id}.`);
      return;
    }

    if (result.reason === "consent_unclear") {
      state.confirmNote =
        result.message ||
        "I didn’t catch a clear yes. Tap the mic and say yes or no.";
      setScreen("confirm");
      speak(state.confirmNote);
      return;
    }

    if (result.reason === "consent_declined") {
      state.draft = freshDraft();
      state.pending = null;
      showError("No booking was made. You can start again whenever you’re ready.", []);
      speak("No booking was made.");
      return;
    }

    if (result.reason === "slot_taken") {
      state.draft = { ...state.draft, time: "" };
      showError(
        "Someone else booked that slot. Pick another time below.",
        result.alternatives || [],
      );
      return;
    }

    if (result.reason === "confirmation_expired") {
      state.pending = null;
      showError("That confirmation expired after 10 minutes. Please start again.", []);
      return;
    }

    showError(
      result.message || "The booking could not be confirmed. Please try again.",
      [],
    );
  } catch (error) {
    showError(error.message || "The booking service did not respond.", []);
  }
}

function showError(message, alternatives) {
  state.error = message;
  state.alternatives = alternatives || [];
  state.processing = false;
  setScreen("error");
  speak(message);
}

function downloadICS() {
  const ics = state.booking && state.booking.ics;
  if (!ics) return;
  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${state.booking.booking_id || "voicecare"}.ics`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function speak(text) {
  if (!text) return;
  if (vs) {
    try {
      await vs.say(text, { priority: "normal" });
      return;
    } catch (_error) {
      /* fall through */
    }
  }
  if (!anna && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    } catch (_error) {
      /* noop */
    }
  }
}

async function invokeTool(method, args) {
  if (!anna) return previewInvoke(method, args);

  const response = await anna.tools.invoke({
    tool_id: TOOL_ID,
    method,
    args,
    timeoutMs: 30000,
  });
  const envelope =
    response && response.result !== undefined ? response.result : response;
  if (envelope && envelope.success === false) {
    const error = new Error(envelope.error || "Tool failed.");
    error.code = envelope.data && envelope.data.code;
    error.details = envelope.data || {};
    throw error;
  }
  return envelope && envelope.data !== undefined ? envelope.data : envelope;
}

/* ------------------------------------------------------------------------- */
/* Standalone preview backend                                                 */
/* ------------------------------------------------------------------------- */

function createPreviewStore() {
  return { pending: null, bookings: [] };
}

function previewInvoke(method, args) {
  const store = previewStore;
  if (method === "check_availability") {
    return Promise.resolve({
      available: true,
      slot: previewSlot(args),
      alternatives: [],
    });
  }

  if (method === "prepare_booking") {
    const slot = previewSlot(args);
    const confirmationId = `CF-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    const readback = `${SPECIALTY_LABELS[slot.specialty]} with Dr. ${slot.doctor} on ${formatDate(slot.date)} at ${formatTime(slot.time)} for ${args.patient_name}. Say yes to confirm.`;
    store.pending = {
      ...slot,
      patient_name: args.patient_name,
      phone: args.phone || "",
      confirmation_id: confirmationId,
      readback,
    };
    return Promise.resolve({
      prepared: true,
      confirmation_id: confirmationId,
      readback,
      expires_in: 600,
      slot,
    });
  }

  if (method === "confirm_booking") {
    if (!store.pending) {
      return Promise.resolve({ booked: false, reason: "confirmation_not_found" });
    }
    const verdict = previewConsent(args.utterance);
    if (verdict === "no") {
      store.pending = null;
      return Promise.resolve({
        booked: false,
        reason: "consent_declined",
        message: "No booking was made.",
      });
    }
    if (verdict !== "yes") {
      return Promise.resolve({
        booked: false,
        reason: "consent_unclear",
        needs_confirm: true,
        message: "I didn’t catch a clear yes. Please say yes or no.",
      });
    }
    const pending = store.pending;
    const bookingId = `VC-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    const booking = {
      booking_id: bookingId,
      ...pending,
    };
    store.bookings.push(booking);
    store.pending = null;
    return Promise.resolve({
      booked: true,
      booking_id: bookingId,
      summary: `${SPECIALTY_LABELS[pending.specialty]} with Dr. ${pending.doctor} on ${formatDate(pending.date)} at ${formatTime(pending.time)} for ${pending.patient_name}.`,
      ics: previewICS(booking),
      booking,
    });
  }

  if (method === "get_booking") {
    const booking = store.bookings.find(
      (item) => item.booking_id === args.booking_id,
    );
    return Promise.resolve(
      booking ? { found: true, booking } : { found: false },
    );
  }

  return Promise.reject(new Error(`Unknown preview tool: ${method}`));
}

function previewSlot(args) {
  const specialty = args.specialty || "cardiology";
  return {
    specialty,
    doctor: args.doctor || SPECIALTY_DOCTORS[specialty] || "Nguyen",
    date: args.date || todayISO(),
    time: args.time || "09:00",
  };
}

function previewICS(booking) {
  const [year, month, day] = booking.date.split("-").map(Number);
  const [hour, minute] = booking.time.split(":").map(Number);
  const start = new Date(year, month - 1, day, hour, minute);
  const end = new Date(start.getTime() + 30 * 60000);
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = (value) =>
    `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}T${pad(value.getHours())}${pad(value.getMinutes())}00`;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//VoiceCare//VoiceCare//EN",
    "BEGIN:VEVENT",
    `UID:${booking.booking_id}@voicecare`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:VoiceCare: ${SPECIALTY_LABELS[booking.specialty]}`,
    `DESCRIPTION:Booking ${booking.booking_id} for ${booking.patient_name}`,
    "LOCATION:VoiceCare Clinic",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

init();
