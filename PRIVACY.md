# VoiceCare privacy policy

**Last updated:** 2026-12-04

VoiceCare is a voice-first booking assistant for clinic appointments. It is
designed for a receptionist or caregiver to operate on behalf of a patient.

## What the app collects

- Appointment details: department, doctor, date, and time.
- The patient name used for the booking.
- An optional phone number, only if the person booking provides one.
- A generated confirmation ID and booking reference.

The app does **not** collect or store raw audio, diagnoses, insurance data,
payment data, or government identifiers.

## How the data is used

The data is used only to check a slot, prepare a readback, confirm the booking,
and return a calendar file. It is not used for advertising or model training.

## Where the data is stored

Booking records are stored in Anna Persistent Storage under the app's own
`tool` scope. VoiceCare does not send booking data to a separate third-party
server. Anna's platform terms and privacy policy also apply to data stored in
your Anna account.

Pending confirmations expire after 10 minutes. Confirmed pending records are
kept for up to 24 hours; the booking record itself remains in the app's storage
so it can be looked up by reference. Uninstalling the app removes its storage
according to Anna's platform behavior.

## Logs

The booking service logs booking IDs, not patient names or phone numbers. Raw
audio is not written to disk or logs.

## Medical disclaimer

VoiceCare does not provide diagnosis, triage, or medical advice. It only records
an appointment request. Clinic staff remain responsible for the appointment and
for confirming the patient's identity.

## Contact

Questions or deletion requests:
<https://github.com/pham-canh/voicecare-scheduler/issues>
