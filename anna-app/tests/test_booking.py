from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "executas" / "voicecare"))

import voicecare_plugin as vc  # noqa: E402


FIXED = datetime(2026, 12, 4, 8, 0, tzinfo=timezone.utc)


def service(clock=None):
    return vc.BookingService(vc.MemoryStore(), clock=clock or (lambda: FIXED))


def slot(**overrides):
    value = {
        "specialty": "cardiology",
        "date": "2026-12-05",
        "time": "9:00",
    }
    value.update(overrides)
    return value


def prepare(svc, **overrides):
    value = slot(**overrides)
    value.setdefault("patient_name", "John Doe")
    return svc.prepare_booking(value)


def test_check_availability_free():
    result = service().check_availability(slot())
    assert result["available"] is True
    assert result["slot"]["time"] == "09:00"
    assert result["slot"]["doctor"] == "Nguyen"
    assert result["slot"]["date"] == "2026-12-05"


def test_prepare_does_not_book():
    svc = service()
    result = prepare(svc)
    assert result["prepared"] is True
    assert result["confirmation_id"].startswith("CF-")
    day = svc.store.get("bookings/2026-12-05")
    assert day["value"] == []
    pending = svc.store.get(f"pending/{result['confirmation_id']}")
    assert pending["value"]["status"] == "pending"


def test_yes_books_and_returns_ics():
    svc = service()
    prepared = prepare(svc)
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes, book it"}
    )
    assert result["booked"] is True
    assert result["booking_id"].startswith("VC-")
    assert "BEGIN:VCALENDAR" in result["ics"]
    assert "DTSTART:20261205T090000" in result["ics"]
    assert result["summary"].startswith("Cardiology with Dr. Nguyen")


def test_no_does_not_book():
    svc = service()
    prepared = prepare(svc)
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "no, cancel"}
    )
    assert result["booked"] is False
    assert result["reason"] == "consent_declined"
    assert svc.store.get("bookings/2026-12-05")["value"] == []
    pending = svc.store.get(f"pending/{prepared['confirmation_id']}")
    assert pending["value"]["status"] == "cancelled"


def test_unclear_does_not_book():
    svc = service()
    prepared = prepare(svc)
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "let me think"}
    )
    assert result["booked"] is False
    assert result["reason"] == "consent_unclear"
    assert result["needs_confirm"] is True
    assert svc.store.get("bookings/2026-12-05")["value"] == []


def test_double_book_is_blocked():
    svc = service()
    first = prepare(svc)
    assert svc.confirm_booking(
        {"confirmation_id": first["confirmation_id"], "utterance": "yes"}
    )["booked"] is True

    second = prepare(svc)
    assert second["prepared"] is False
    assert second["reason"] == "slot_taken"

    check = svc.check_availability(slot())
    assert check["available"] is False
    assert check["reason"] == "slot_taken"


def test_idempotent_confirm():
    svc = service()
    prepared = prepare(svc)
    first = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    second = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    assert first["booking_id"] == second["booking_id"]
    assert second["already_confirmed"] is True
    assert len(svc.store.get("bookings/2026-12-05")["value"]) == 1


def test_expired_pending():
    now = FIXED
    svc = vc.BookingService(vc.MemoryStore(), clock=lambda: now)
    prepared = prepare(svc)
    now = now + timedelta(minutes=11)
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    assert result["booked"] is False
    assert result["reason"] == "confirmation_expired"


def test_slot_taken_between_prepare_and_confirm():
    svc = service()
    prepared = prepare(svc)
    svc.store.set(
        "bookings/2026-12-05",
        [
            {
                "booking_id": "VC-OTHER001",
                "specialty": "cardiology",
                "doctor": "Nguyen",
                "date": "2026-12-05",
                "time": "09:00",
                "patient_name": "Other Patient",
            }
        ],
    )
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    assert result["booked"] is False
    assert result["reason"] == "slot_taken"


def test_outside_hours():
    result = service().check_availability(slot(time="18:00"))
    assert result["available"] is False
    assert result["reason"] == "outside_hours"
    assert result["alternatives"], result
    assert result["alternatives"][0]["time"] == "16:30"


def test_past_time_today():
    now = FIXED.astimezone(vc.CLINIC_TZ)
    minute = ((now.hour * 60 + now.minute) // 30) * 30
    today = now.date().isoformat()
    result = service().check_availability(
        slot(date=today, time=vc.minutes_to_time(minute))
    )
    assert result["available"] is False
    assert result["reason"] == "time_in_past"


def test_missing_patient_name():
    with pytest.raises(vc.ToolError) as exc:
        service().prepare_booking(slot())
    assert exc.value.code == "missing_patient_name"


def test_invalid_phone():
    with pytest.raises(vc.ToolError) as exc:
        prepare(service(), phone="abc")
    assert exc.value.code == "invalid_phone"


def test_date_is_not_a_phone():
    with pytest.raises(vc.ToolError) as exc:
        prepare(service(), phone="2026-12-05")
    assert exc.value.code == "invalid_phone"


def test_dentist_is_not_ent():
    assert vc.normalize_specialty("dentist") == "dental"
    assert vc.normalize_specialty("ENT") == "ent"


def test_specialty_aliases():
    assert vc.normalize_specialty("heart") == "cardiology"
    assert vc.normalize_specialty("dentist") == "dental"
    assert vc.normalize_specialty("ear nose throat") == "ent"
    assert vc.normalize_specialty("internal") == "general internal medicine"
    assert vc.normalize_specialty("unknown") is None


def test_consent_classification():
    assert vc.classify_consent("yes") == "yes"
    assert vc.classify_consent("yeah, book it") == "yes"
    assert vc.classify_consent("confirmed") == "yes"
    assert vc.classify_consent("no, cancel") == "no"
    assert vc.classify_consent("let me think") == "unclear"
    assert vc.classify_consent("") == "unclear"


def test_ics_escapes_patient_name():
    svc = service()
    prepared = prepare(svc, patient_name="John, Doe")
    result = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    assert "John\\, Doe" in result["ics"]


def test_get_booking():
    svc = service()
    prepared = prepare(svc)
    booked = svc.confirm_booking(
        {"confirmation_id": prepared["confirmation_id"], "utterance": "yes"}
    )
    found = svc.get_booking({"booking_id": booked["booking_id"]})
    assert found["found"] is True
    assert found["booking"]["booking_id"] == booked["booking_id"]
    assert svc.get_booking({"booking_id": "VC-NOPE"})["found"] is False


def test_normalize_date_and_time():
    today = FIXED.date()
    assert vc.normalize_date("tomorrow", today) == "2026-12-05"
    assert vc.normalize_date("day after tomorrow", today) == "2026-12-06"
    assert vc.normalize_date("2026-12-10", today) == "2026-12-10"
    assert vc.normalize_time("9") == "09:00"
    assert vc.normalize_time("2pm") == "14:00"
    assert vc.normalize_time("14:30") == "14:30"
