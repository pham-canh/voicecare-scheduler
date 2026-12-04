import assert from "node:assert/strict";
import test from "node:test";

import {
  mergeFields,
  missingField,
  parseJsonObject,
  previewConsent,
  regexExtract,
  todayISO,
} from "../bundle/parse.js";

// Friday, December 4, 2026, 10:00 local time.
const NOW = new Date(2026, 11, 4, 10, 0, 0);

test("dentist is dental, not ENT", () => {
  const fields = regexExtract("dentist tomorrow at 9 for John Doe", NOW);
  assert.equal(fields.specialty, "dental");
  assert.equal(fields.date, "2026-12-05");
  assert.equal(fields.time, "09:00");
  assert.equal(fields.patient_name, "John Doe");
});

test("ear nose throat maps to ENT", () => {
  const fields = regexExtract("ear nose throat friday at 2:30pm for Mary Jane", NOW);
  assert.equal(fields.specialty, "ent");
  assert.equal(fields.date, "2026-12-04");
  assert.equal(fields.time, "14:30");
  assert.equal(fields.patient_name, "Mary Jane");
});

test("ISO date is not captured as a phone number", () => {
  const fields = regexExtract("cardiology 2026-12-07 at 9:30am", NOW);
  assert.equal(fields.specialty, "cardiology");
  assert.equal(fields.date, "2026-12-07");
  assert.equal(fields.time, "09:30");
  assert.equal(fields.phone, "");
});

test("phone number is captured", () => {
  const fields = regexExtract("dental tomorrow at 9 for Bob, phone 090 123 4567", NOW);
  assert.equal(fields.phone, "090 123 4567");
});

test("bare afternoon hour means PM", () => {
  const fields = regexExtract("heart tomorrow at 2 for Bob", NOW);
  assert.equal(fields.specialty, "cardiology");
  assert.equal(fields.time, "14:00");
});

test("correction keeps untouched fields", () => {
  const base = {
    specialty: "cardiology",
    date: "2026-12-05",
    time: "09:00",
    patient_name: "John Doe",
  };
  const text = "no, make it 10";
  const merged = mergeFields(base, null, regexExtract(text, NOW), text);
  assert.equal(merged.specialty, "cardiology");
  assert.equal(merged.date, "2026-12-05");
  assert.equal(merged.time, "10:00");
  assert.equal(merged.patient_name, "John Doe");
});

test("bare time answers are parsed", () => {
  assert.equal(regexExtract("9:30", NOW).time, "09:30");
  assert.equal(regexExtract("2 pm", NOW).time, "14:00");
  assert.equal(regexExtract("10", NOW).time, "10:00");
});

test("bare name answers are parsed", () => {
  assert.equal(regexExtract("John Doe", NOW).patient_name, "John Doe");
  assert.equal(regexExtract("mary jane", NOW).patient_name, "Mary Jane");
});

test("bare filler words are not names", () => {
  assert.equal(regexExtract("no", NOW).patient_name, "");
  assert.equal(regexExtract("tomorrow", NOW).patient_name, "");
  assert.equal(regexExtract("okay", NOW).patient_name, "");
});

test("missing fields are reported in order", () => {
  assert.equal(missingField({}), "specialty");
  assert.equal(missingField({ specialty: "cardiology" }), "date");
  assert.equal(
    missingField({ specialty: "cardiology", date: "2026-12-05" }),
    "time",
  );
  assert.equal(
    missingField({
      specialty: "cardiology",
      date: "2026-12-05",
      time: "09:00",
    }),
    "patient_name",
  );
  assert.equal(
    missingField({
      specialty: "cardiology",
      date: "2026-12-05",
      time: "09:00",
      patient_name: "John Doe",
    }),
    null,
  );
});

test("JSON extraction tolerates prose and fences", () => {
  assert.deepEqual(parseJsonObject('Here:\n```json\n{"time":"09:00"}\n```'), {
    time: "09:00",
  });
  assert.equal(parseJsonObject("no json here"), null);
});

test("preview consent is conservative", () => {
  assert.equal(previewConsent("yes, please"), "yes");
  assert.equal(previewConsent("no, cancel"), "no");
  assert.equal(previewConsent("let me think"), "unclear");
  assert.equal(previewConsent(""), "unclear");
});

test("todayISO uses local calendar date", () => {
  assert.equal(todayISO(NOW), "2026-12-04");
});
