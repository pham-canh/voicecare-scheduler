#!/usr/bin/env python3
"""VoiceCare booking Executa.

A long-running JSON-RPC 2.0 stdio plugin for the VoiceCare Anna App.

The important rule lives here, not in the model prompt: a booking is written
only after ``confirm_booking`` receives a clear spoken yes. ``prepare_booking``
writes a pending confirmation, never a booking.

Storage uses Anna Persistent Storage (APS) through the Executa reverse-RPC
channel (``storage/get`` / ``storage/set`` / ``storage/delete``) with
``scope="tool"``. Local ``anna-app dev`` serves the same calls from its
in-memory runtime store.
"""

from __future__ import annotations

import json
import os
import queue
import re
import sys
import threading
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

VERSION = "0.1.0"
PROTOCOL_VERSION = "2.0"
TOOL_NAME = "voicecare"

try:
    CLINIC_TZ = ZoneInfo(os.environ.get("VOICECARE_TZ", "Asia/Ho_Chi_Minh"))
except (ZoneInfoNotFoundError, ValueError):
    CLINIC_TZ = timezone.utc

PENDING_TTL_SECONDS = 10 * 60
CONFIRMED_TTL_SECONDS = 24 * 60 * 60
SLOT_MINUTES = 30
CLINIC_OPEN_MINUTES = 8 * 60
CLINIC_CLOSE_MINUTES = 17 * 60
LAST_SLOT_MINUTES = CLINIC_CLOSE_MINUTES - SLOT_MINUTES
MAX_DAYS_AHEAD = 90

SPECIALTIES = {
    "cardiology": {"label": "Cardiology", "doctor": "Nguyen"},
    "general internal medicine": {
        "label": "General Internal Medicine",
        "doctor": "Tran",
    },
    "ent": {"label": "ENT (Ear-Nose-Throat)", "doctor": "Le"},
    "dental": {"label": "Dental & Maxillofacial", "doctor": "Pham"},
}

SPECIALTY_ALIASES = {
    "cardiology": ["cardiology", "cardio", "heart"],
    "general internal medicine": [
        "general internal medicine",
        "general internal",
        "internal medicine",
        "general",
        "internal",
    ],
    "ent": ["ent", "ear nose throat", "ear-nose-throat", "ear, nose and throat"],
    "dental": ["dental", "dentist", "maxillofacial", "teeth", "tooth"],
}

YES_PATTERNS = [
    r"\byes\b",
    r"\byeah\b",
    r"\byep\b",
    r"\byup\b",
    r"\bsure\b",
    r"\bokay\b",
    r"\bok\b",
    r"\bconfirm(?:ed)?\b",
    r"\bbook it\b",
    r"\bgo ahead\b",
    r"\bplease do\b",
    r"\bthat'?s right\b",
    r"\bcorrect\b",
    r"\bsounds good\b",
    r"\bperfect\b",
]

NO_PATTERNS = [
    r"\bno\b",
    r"\bnope\b",
    r"\bnah\b",
    r"\bcancel\b",
    r"\bstop\b",
    r"\bdon'?t\b",
    r"\bdo not\b",
    r"\bnot now\b",
    r"\bwrong\b",
    r"\bchange\b",
]

TOOLS = [
    {
        "name": "check_availability",
        "description": (
            "Check whether a clinic appointment slot is free. Use this before "
            "reading a slot back to the patient."
        ),
        "parameters": [
            {
                "name": "specialty",
                "type": "string",
                "description": "cardiology, general internal medicine, ent, or dental",
                "required": True,
            },
            {
                "name": "date",
                "type": "string",
                "description": "Appointment date in ISO format YYYY-MM-DD",
                "required": True,
            },
            {
                "name": "time",
                "type": "string",
                "description": "Appointment start time in 24-hour HH:MM format",
                "required": True,
            },
            {
                "name": "doctor",
                "type": "string",
                "description": "Optional doctor last name. Defaults to the clinic doctor for the specialty.",
                "required": False,
            },
        ],
    },
    {
        "name": "prepare_booking",
        "description": (
            "Create a pending booking confirmation and a readback sentence. "
            "This does NOT write a booking. The patient must still say yes."
        ),
        "parameters": [
            {
                "name": "specialty",
                "type": "string",
                "description": "cardiology, general internal medicine, ent, or dental",
                "required": True,
            },
            {
                "name": "date",
                "type": "string",
                "description": "Appointment date in ISO format YYYY-MM-DD",
                "required": True,
            },
            {
                "name": "time",
                "type": "string",
                "description": "Appointment start time in 24-hour HH:MM format",
                "required": True,
            },
            {
                "name": "doctor",
                "type": "string",
                "description": "Optional doctor last name",
                "required": False,
            },
            {
                "name": "patient_name",
                "type": "string",
                "description": "Name the appointment is for",
                "required": True,
            },
            {
                "name": "phone",
                "type": "string",
                "description": "Optional contact phone number",
                "required": False,
            },
        ],
    },
    {
        "name": "confirm_booking",
        "description": (
            "Confirm a pending booking. Call this only after the patient has "
            "answered the readback. A clear yes books; no or unclear does not."
        ),
        "parameters": [
            {
                "name": "confirmation_id",
                "type": "string",
                "description": "The confirmation_id returned by prepare_booking",
                "required": True,
            },
            {
                "name": "utterance",
                "type": "string",
                "description": "Exactly what the patient said in answer to the readback",
                "required": True,
            },
            {
                "name": "modality",
                "type": "string",
                "description": "voice or text (default voice)",
                "required": False,
            },
        ],
    },
    {
        "name": "get_booking",
        "description": "Read a booking by its booking_id.",
        "parameters": [
            {
                "name": "booking_id",
                "type": "string",
                "description": "Booking reference such as VC-AB12CD34",
                "required": True,
            }
        ],
    },
]

MANIFEST = {
    "name": TOOL_NAME,
    "display_name": "VoiceCare Booking",
    "version": VERSION,
    "description": (
        "Deterministic voice booking backend for clinic appointments. "
        "Checks availability, prepares a readback, and books only after an "
        "explicit spoken yes."
    ),
    "author": "Pham Minh Canh",
    "homepage": "https://github.com/pham-canh/voicecare-scheduler",
    "icon": "🎙️",
    "category": "productivity",
    "license": "MIT",
    "tools": TOOLS,
    "runtime": {"type": "uv", "min_version": "0.1.0"},
}


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class ToolError(Exception):
    """Expected tool failure; returned as result.success=false."""

    def __init__(self, code: str, message: str, **details: Any) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details


class PreconditionFailed(Exception):
    """APS if_match lost a race."""


# ---------------------------------------------------------------------------
# Normalisation helpers
# ---------------------------------------------------------------------------


def normalize_text(value: Any) -> str:
    text = str(value or "").lower().strip()
    text = re.sub(r"[^a-z0-9\s']", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def normalize_specialty(value: Any) -> Optional[str]:
    text = normalize_text(value)
    if not text:
        return None
    for canonical, aliases in SPECIALTY_ALIASES.items():
        if text == canonical or text in aliases:
            return canonical
        if any(alias in text for alias in aliases if len(alias) > 3):
            return canonical
    return None


def normalize_doctor(value: Any, specialty: str) -> Optional[str]:
    default = SPECIALTIES[specialty]["doctor"]
    text = normalize_text(value)
    if not text:
        return default
    text = re.sub(r"^(dr|doctor)\s+", "", text).strip()
    if default.lower() in text:
        return default
    for spec, info in SPECIALTIES.items():
        doctor = info["doctor"]
        if doctor.lower() in text:
            return doctor if spec == specialty else None
    return None


def normalize_date(value: Any, today: date) -> Optional[str]:
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    raw = str(value or "").strip()
    if not raw:
        return None
    text = normalize_text(value)

    parsed: Optional[date] = None
    match = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})$", raw)
    if match:
        try:
            parsed = date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        except ValueError:
            return None
    else:
        match = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", raw)
        if match:
            try:
                parsed = date(int(match.group(3)), int(match.group(1)), int(match.group(2)))
            except ValueError:
                return None
        elif "day after tomorrow" in text:
            parsed = today + timedelta(days=2)
        elif "tomorrow" in text:
            parsed = today + timedelta(days=1)
        elif text == "today":
            parsed = today
        else:
            weekdays = {
                "monday": 0,
                "tuesday": 1,
                "wednesday": 2,
                "thursday": 3,
                "friday": 4,
                "saturday": 5,
                "sunday": 6,
            }
            for name, index in weekdays.items():
                if re.search(rf"\b{name}\b", text):
                    parsed = today + timedelta(days=(index - today.weekday()) % 7)
                    break

    if parsed is None:
        return None
    if parsed < today:
        return None
    if (parsed - today).days > MAX_DAYS_AHEAD:
        return None
    return parsed.isoformat()


def normalize_time(value: Any) -> Optional[str]:
    if isinstance(value, (int, float)):
        text = f"{int(value)}"
    else:
        text = str(value or "").strip().lower().replace(" ", "")
    if not text:
        return None
    match = re.match(r"^(\d{1,2})(?::(\d{2}))?(am|pm)?$", text)
    if not match:
        return None
    hour = int(match.group(1))
    minute = int(match.group(2) or 0)
    meridiem = match.group(3)
    if meridiem == "pm" and hour < 12:
        hour += 12
    if meridiem == "am" and hour == 12:
        hour = 0
    if not meridiem and 1 <= hour <= 7:
        # Clinic heuristic: "at 2" means 2 PM, not 2 AM.
        hour += 12
    if hour > 23 or minute > 59:
        return None
    total = hour * 60 + minute
    total = int(round(total / float(SLOT_MINUTES))) * SLOT_MINUTES
    if total >= 24 * 60:
        total = 23 * 60 + 30
    hour, minute = divmod(total, 60)
    return f"{hour:02d}:{minute:02d}"


def time_to_minutes(value: str) -> int:
    hour, minute = value.split(":")
    return int(hour) * 60 + int(minute)


def minutes_to_time(value: int) -> str:
    hour, minute = divmod(value, 60)
    return f"{hour:02d}:{minute:02d}"


def format_time(value: str) -> str:
    hour, minute = (int(part) for part in value.split(":"))
    suffix = "AM" if hour < 12 else "PM"
    display_hour = hour % 12 or 12
    return f"{display_hour}:{minute:02d} {suffix}"


def format_date(value: str) -> str:
    parsed = date.fromisoformat(value)
    return f"{parsed.strftime('%A, %B')} {parsed.day}, {parsed.year}"


def clean_name(value: Any) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip().strip(" .,'\"")
    if len(text) < 2 or len(text) > 80:
        return ""
    if any(char.isdigit() for char in text):
        return ""
    if not any(char.isalpha() for char in text):
        return ""
    return text


def clean_phone(value: Any) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if not text:
        return ""
    if re.match(r"^\d{4}-\d{2}-\d{2}$", text):
        raise ToolError("invalid_phone", "That phone number does not look right.")
    if not re.match(r"^\+?[0-9][0-9\s\-().]{6,19}$", text):
        raise ToolError("invalid_phone", "That phone number does not look right.")
    return text


def classify_consent(utterance: Any) -> str:
    """Return yes, no, or unclear. Deterministic; never model-guessed."""
    text = normalize_text(utterance)
    if not text:
        return "unclear"
    if any(re.search(pattern, text) for pattern in NO_PATTERNS):
        return "no"
    if any(re.search(pattern, text) for pattern in YES_PATTERNS):
        return "yes"
    return "unclear"


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------------------
# Stores
# ---------------------------------------------------------------------------


class MemoryStore:
    """Small APS-shaped store used by unit tests and offline demos."""

    def __init__(self) -> None:
        self._data: dict[str, dict[str, Any]] = {}
        self._counter = 0
        self._lock = threading.Lock()

    def _purge(self, key: str) -> None:
        item = self._data.get(key)
        if item and item.get("expires_at") and item["expires_at"] <= now_utc():
            self._data.pop(key, None)

    def get(self, key: str) -> Optional[dict[str, Any]]:
        with self._lock:
            self._purge(key)
            item = self._data.get(key)
            if item is None:
                return None
            return {"value": json.loads(json.dumps(item["value"])), "etag": item["etag"]}

    def set(
        self,
        key: str,
        value: Any,
        ttl_seconds: Optional[int] = None,
        if_match: Optional[str] = None,
    ) -> str:
        with self._lock:
            self._purge(key)
            current = self._data.get(key)
            if if_match is not None and (current is None or current["etag"] != if_match):
                raise PreconditionFailed(key)
            self._counter += 1
            etag = f'W/"{self._counter}"'
            expires_at = (
                now_utc() + timedelta(seconds=ttl_seconds) if ttl_seconds else None
            )
            self._data[key] = {
                "value": json.loads(json.dumps(value)),
                "etag": etag,
                "expires_at": expires_at,
            }
            return etag

    def delete(self, key: str) -> None:
        with self._lock:
            self._data.pop(key, None)


class RpcStore:
    """APS-backed store over the Executa reverse-RPC channel."""

    def __init__(self, bridge: "HostBridge") -> None:
        self.bridge = bridge

    def get(self, key: str) -> Optional[dict[str, Any]]:
        result = self.bridge.rpc("storage/get", {"scope": "tool", "key": key})
        if "exists" in result:
            if not result.get("exists"):
                return None
            return {"value": result.get("value"), "etag": result.get("etag")}
        # Legacy harness backend: runtime_state returns only {"value": ...}
        # and has no etag / precondition support.
        if result.get("value") is None:
            return None
        return {"value": result["value"], "etag": result.get("etag")}

    def set(
        self,
        key: str,
        value: Any,
        ttl_seconds: Optional[int] = None,
        if_match: Optional[str] = None,
    ) -> str:
        params: dict[str, Any] = {"scope": "tool", "key": key, "value": value}
        if ttl_seconds is not None:
            params["ttl_seconds"] = ttl_seconds
        if if_match is not None:
            params["if_match"] = if_match
        try:
            result = self.bridge.rpc("storage/set", params)
        except ToolError as exc:
            if exc.code == -32023 or "precondition" in exc.message.lower():
                raise PreconditionFailed(key) from exc
            raise
        return result.get("etag")

    def delete(self, key: str) -> None:
        self.bridge.rpc("storage/delete", {"scope": "tool", "key": key})


# ---------------------------------------------------------------------------
# Booking service
# ---------------------------------------------------------------------------


class BookingService:
    def __init__(self, store: Any, clock: Optional[Callable[[], datetime]] = None) -> None:
        self.store = store
        self.clock = clock or now_utc

    # -- public tools -------------------------------------------------------

    def check_availability(self, args: dict[str, Any]) -> dict[str, Any]:
        try:
            slot = self._slot_from_args(args)
        except ToolError as exc:
            if exc.code in {
                "outside_hours",
                "time_in_past",
                "invalid_date",
                "invalid_time",
            }:
                return {
                    "available": False,
                    "reason": exc.code,
                    "message": exc.message,
                    "alternatives": exc.details.get("alternatives", []),
                }
            raise
        bookings, _ = self._read_day(slot["date"])
        conflict = self._conflict(bookings, slot)
        if conflict:
            return {
                "available": False,
                "reason": "slot_taken",
                "slot": slot,
                "alternatives": self._alternatives(slot, bookings),
            }
        return {
            "available": True,
            "slot": slot,
            "alternatives": self._alternatives(slot, bookings, include_self=False),
        }

    def prepare_booking(self, args: dict[str, Any]) -> dict[str, Any]:
        slot = self._slot_from_args(args)
        patient_name = clean_name(args.get("patient_name"))
        if not patient_name:
            raise ToolError(
                "missing_patient_name",
                "I need the patient's name for the booking.",
            )
        phone = clean_phone(args.get("phone"))
        bookings, _ = self._read_day(slot["date"])
        if self._conflict(bookings, slot):
            return {
                "prepared": False,
                "reason": "slot_taken",
                "slot": slot,
                "alternatives": self._alternatives(slot, bookings),
            }

        confirmation_id = "CF-" + uuid.uuid4().hex[:10].upper()
        created = self.clock()
        expires = created + timedelta(seconds=PENDING_TTL_SECONDS)
        readback = (
            f"{SPECIALTIES[slot['specialty']]['label']} with Dr. {slot['doctor']} "
            f"on {format_date(slot['date'])} at {format_time(slot['time'])} "
            f"for {patient_name}. Say yes to confirm."
        )
        pending = {
            "confirmation_id": confirmation_id,
            "status": "pending",
            "booking_id": None,
            "specialty": slot["specialty"],
            "doctor": slot["doctor"],
            "date": slot["date"],
            "time": slot["time"],
            "patient_name": patient_name,
            "phone": phone,
            "created_at": created.isoformat(),
            "expires_at": expires.isoformat(),
            "readback": readback,
        }
        self.store.set(
            self._pending_key(confirmation_id),
            pending,
            ttl_seconds=PENDING_TTL_SECONDS,
        )
        return {
            "prepared": True,
            "confirmation_id": confirmation_id,
            "readback": readback,
            "expires_in": PENDING_TTL_SECONDS,
            "slot": slot,
        }

    def confirm_booking(self, args: dict[str, Any]) -> dict[str, Any]:
        confirmation_id = str(args.get("confirmation_id") or "").strip()
        if not confirmation_id:
            raise ToolError("missing_confirmation_id", "Missing confirmation id.")
        utterance = str(args.get("utterance") or "")
        modality = str(args.get("modality") or "voice").strip().lower()

        stored = self.store.get(self._pending_key(confirmation_id))
        if stored is None:
            return {"booked": False, "reason": "confirmation_not_found"}
        pending = stored["value"]

        if pending.get("status") == "confirmed" and pending.get("booking_id"):
            booking = self.store.get(self._booking_key(pending["booking_id"]))
            if booking is not None:
                return self._booking_response(booking["value"], already_confirmed=True)
            return {"booked": False, "reason": "confirmation_not_found"}
        if pending.get("status") == "cancelled":
            return {"booked": False, "reason": "confirmation_cancelled"}
        if self._expired(pending):
            return {"booked": False, "reason": "confirmation_expired"}

        verdict = classify_consent(utterance)
        if verdict == "no":
            pending["status"] = "cancelled"
            pending["cancelled_at"] = self.clock().isoformat()
            self.store.set(
                self._pending_key(confirmation_id),
                pending,
                ttl_seconds=PENDING_TTL_SECONDS,
            )
            return {
                "booked": False,
                "reason": "consent_declined",
                "message": "No booking was made.",
            }
        if verdict != "yes":
            return {
                "booked": False,
                "reason": "consent_unclear",
                "needs_confirm": True,
                "message": "I didn't catch a clear yes. Please say yes or no.",
            }

        slot = {
            "specialty": pending["specialty"],
            "doctor": pending["doctor"],
            "date": pending["date"],
            "time": pending["time"],
        }

        for _attempt in range(4):
            bookings, etag = self._read_day(slot["date"])
            if self._conflict(bookings, slot):
                return {
                    "booked": False,
                    "reason": "slot_taken",
                    "slot": slot,
                    "alternatives": self._alternatives(slot, bookings),
                }
            booking_id = "VC-" + uuid.uuid4().hex[:8].upper()
            booking = {
                "booking_id": booking_id,
                "specialty": slot["specialty"],
                "doctor": slot["doctor"],
                "date": slot["date"],
                "time": slot["time"],
                "patient_name": pending["patient_name"],
                "phone": pending.get("phone") or "",
                "confirmation_id": confirmation_id,
                "modality": modality,
                "created_at": self.clock().isoformat(),
            }
            try:
                self.store.set(
                    self._day_key(slot["date"]),
                    bookings + [booking],
                    if_match=etag,
                )
                break
            except PreconditionFailed:
                continue
        else:
            return {
                "booked": False,
                "reason": "retry",
                "message": "The schedule changed while confirming. Please try again.",
            }

        # The day-index write is the commit point. The lookup record is a
        # convenience; if it fails, the booking still exists in the index.
        try:
            self.store.set(self._booking_key(booking_id), booking)
        except Exception:
            pass

        pending["status"] = "confirmed"
        pending["booking_id"] = booking_id
        pending["confirmed_at"] = self.clock().isoformat()
        self.store.set(
            self._pending_key(confirmation_id),
            pending,
            ttl_seconds=CONFIRMED_TTL_SECONDS,
        )
        return self._booking_response(booking)

    def get_booking(self, args: dict[str, Any]) -> dict[str, Any]:
        booking_id = str(args.get("booking_id") or "").strip()
        if not booking_id:
            raise ToolError("missing_booking_id", "Missing booking id.")
        stored = self.store.get(self._booking_key(booking_id))
        if stored is None:
            return {"found": False, "booking_id": booking_id}
        return {"found": True, "booking": stored["value"]}

    # -- helpers ------------------------------------------------------------

    def _slot_from_args(self, args: dict[str, Any]) -> dict[str, str]:
        specialty = normalize_specialty(args.get("specialty"))
        if not specialty:
            raise ToolError(
                "missing_specialty",
                "Please choose cardiology, general internal medicine, ENT, or dental.",
            )
        local_now = self.clock().astimezone(CLINIC_TZ)
        today = local_now.date()
        date_str = normalize_date(args.get("date"), today)
        if not date_str:
            raise ToolError(
                "invalid_date",
                "Please give a date from today up to 90 days ahead.",
            )
        time_str = normalize_time(args.get("time"))
        if not time_str:
            raise ToolError("invalid_time", "Please give a time such as 9:00 AM or 14:30.")
        doctor = normalize_doctor(args.get("doctor"), specialty)
        if not doctor:
            raise ToolError(
                "invalid_doctor",
                f"Dr. {SPECIALTIES[specialty]['doctor']} handles {SPECIALTIES[specialty]['label']}.",
            )
        minutes = time_to_minutes(time_str)
        if minutes < CLINIC_OPEN_MINUTES or minutes > LAST_SLOT_MINUTES:
            raise ToolError(
                "outside_hours",
                "The clinic books from 8:00 AM to 5:00 PM, with the last slot at 4:30 PM.",
                alternatives=self._day_alternatives(time_str),
            )
        if date_str == today.isoformat():
            current = local_now
            if minutes <= current.hour * 60 + current.minute:
                raise ToolError(
                    "time_in_past",
                    "That time has already passed today. Please choose a later time.",
                )
        return {
            "specialty": specialty,
            "doctor": doctor,
            "date": date_str,
            "time": time_str,
        }

    def _read_day(self, date_str: str) -> tuple[list[dict[str, Any]], str]:
        key = self._day_key(date_str)
        stored = self.store.get(key)
        if stored is None:
            self.store.set(key, [])
            stored = self.store.get(key)
        if stored is None:
            raise ToolError("storage_error", "Could not open the booking index.")
        value = stored["value"]
        if not isinstance(value, list):
            raise ToolError("storage_error", "The booking index is not a list.")
        return value, stored["etag"]

    @staticmethod
    def _conflict(
        bookings: list[dict[str, Any]], slot: dict[str, str]
    ) -> Optional[dict[str, Any]]:
        for booking in bookings:
            if (
                booking.get("doctor") == slot["doctor"]
                and booking.get("time") == slot["time"]
            ):
                return booking
        return None

    def _alternatives(
        self,
        slot: dict[str, str],
        bookings: list[dict[str, Any]],
        include_self: bool = False,
    ) -> list[dict[str, str]]:
        requested = time_to_minutes(slot["time"])
        taken = {
            booking.get("time")
            for booking in bookings
            if booking.get("doctor") == slot["doctor"]
        }
        options: list[dict[str, str]] = []
        for offset in (30, -30, 60, -60, 90, -90):
            minutes = requested + offset
            if minutes < CLINIC_OPEN_MINUTES or minutes > LAST_SLOT_MINUTES:
                continue
            value = minutes_to_time(minutes)
            if value in taken:
                continue
            if not include_self and value == slot["time"]:
                continue
            options.append({"time": value, "label": format_time(value)})
            if len(options) >= 3:
                break
        return options

    @staticmethod
    def _day_alternatives(requested: str) -> list[dict[str, str]]:
        requested_minutes = time_to_minutes(requested)
        if requested_minutes < CLINIC_OPEN_MINUTES:
            return [{"time": "08:00", "label": "8:00 AM"}]
        return [{"time": "16:30", "label": "4:30 PM"}]

    def _expired(self, pending: dict[str, Any]) -> bool:
        raw = pending.get("expires_at")
        if not raw:
            return True
        try:
            expires = datetime.fromisoformat(raw)
        except ValueError:
            return True
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        return self.clock() > expires

    def _booking_response(
        self, booking: dict[str, Any], already_confirmed: bool = False
    ) -> dict[str, Any]:
        summary = (
            f"{SPECIALTIES[booking['specialty']]['label']} with Dr. {booking['doctor']} "
            f"on {format_date(booking['date'])} at {format_time(booking['time'])} "
            f"for {booking['patient_name']}."
        )
        return {
            "booked": True,
            "already_confirmed": already_confirmed,
            "booking_id": booking["booking_id"],
            "summary": summary,
            "ics": generate_ics(booking),
            "booking": booking,
        }

    @staticmethod
    def _pending_key(confirmation_id: str) -> str:
        return f"pending/{confirmation_id}"

    @staticmethod
    def _booking_key(booking_id: str) -> str:
        return f"booking/{booking_id}"

    @staticmethod
    def _day_key(date_str: str) -> str:
        return f"bookings/{date_str}"


# ---------------------------------------------------------------------------
# Calendar file
# ---------------------------------------------------------------------------


def _ics_escape(value: str) -> str:
    return (
        value.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\\n")
        .replace("\n", "\\n")
    )


def _fold_ics_line(line: str, limit: int = 75) -> list[str]:
    if len(line) <= limit:
        return [line]
    parts = [line[:limit]]
    rest = line[limit:]
    while rest:
        parts.append(" " + rest[: limit - 1])
        rest = rest[limit - 1 :]
    return parts


def generate_ics(booking: dict[str, Any]) -> str:
    start = datetime.strptime(
        f"{booking['date']} {booking['time']}", "%Y-%m-%d %H:%M"
    )
    end = start + timedelta(minutes=SLOT_MINUTES)
    stamp = now_utc().strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//VoiceCare//VoiceCare//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "BEGIN:VEVENT",
        f"UID:{booking['booking_id']}@voicecare",
        f"DTSTAMP:{stamp}",
        f"DTSTART:{start.strftime('%Y%m%dT%H%M%S')}",
        f"DTEND:{end.strftime('%Y%m%dT%H%M%S')}",
        f"SUMMARY:{_ics_escape('VoiceCare: ' + SPECIALTIES[booking['specialty']]['label'])}",
        f"DESCRIPTION:{_ics_escape('Booking ' + booking['booking_id'] + ' for ' + booking['patient_name'])}",
        "LOCATION:VoiceCare Clinic",
        "STATUS:CONFIRMED",
        "END:VEVENT",
        "END:VCALENDAR",
    ]
    folded: list[str] = []
    for line in lines:
        folded.extend(_fold_ics_line(line))
    return "\r\n".join(folded) + "\r\n"


# ---------------------------------------------------------------------------
# Host bridge: stdin reader + reverse RPC
# ---------------------------------------------------------------------------


class HostBridge:
    def __init__(self, stdin: Any = None, stdout: Any = None) -> None:
        self.stdin = stdin or sys.stdin
        self.stdout = stdout or sys.stdout
        self._write_lock = threading.Lock()
        self._pending: dict[str, dict[str, Any]] = {}
        self._pending_lock = threading.Lock()
        self._requests: queue.Queue[dict[str, Any]] = queue.Queue()
        self._invoke_id: Optional[str] = None
        self._invoke_lock = threading.Lock()
        self._closed = threading.Event()
        self._reader: Optional[threading.Thread] = None

    # -- lifecycle ----------------------------------------------------------

    def run(self) -> None:
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        while True:
            try:
                request = self._requests.get(timeout=0.5)
            except queue.Empty:
                if self._closed.is_set():
                    break
                continue
            self._handle(request)

    def _read_loop(self) -> None:
        for line in self.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(message, dict):
                continue
            if "method" in message:
                self._requests.put(message)
            else:
                self._dispatch_response(message)
        self._closed.set()

    def _dispatch_response(self, message: dict[str, Any]) -> None:
        request_id = message.get("id")
        with self._pending_lock:
            entry = self._pending.pop(request_id, None)
        if entry is not None:
            entry["response"] = message
            entry["event"].set()

    def write(self, message: dict[str, Any]) -> None:
        payload = json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n"
        with self._write_lock:
            self.stdout.write(payload)
            self.stdout.flush()

    def rpc(self, method: str, params: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        request_id = "vc-" + uuid.uuid4().hex
        entry: dict[str, Any] = {"event": threading.Event(), "response": None}
        with self._pending_lock:
            self._pending[request_id] = entry
        with self._invoke_lock:
            invoke_id = self._invoke_id
        if invoke_id:
            params = dict(params)
            params["context"] = {"invoke_id": invoke_id}
        self.write(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": method,
                "params": params,
            }
        )
        if not entry["event"].wait(timeout):
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise ToolError("storage_timeout", f"{method} timed out.")
        response = entry["response"]
        if "error" in response:
            error = response["error"]
            raise ToolError(
                error.get("code", "storage_error"),
                error.get("message", "Storage error."),
            )
        return response.get("result") or {}

    def set_invoke_id(self, invoke_id: Optional[str]) -> None:
        with self._invoke_lock:
            self._invoke_id = invoke_id

    # -- request handling ---------------------------------------------------

    def _handle(self, request: dict[str, Any]) -> None:
        method = request.get("method")
        request_id = request.get("id")
        try:
            if method == "initialize":
                result: Any = {
                    "protocolVersion": PROTOCOL_VERSION,
                    "server_info": {"name": TOOL_NAME, "version": VERSION},
                    "capabilities": {"storage": {}},
                }
            elif method == "describe":
                result = MANIFEST
            elif method == "health":
                result = {"status": "ready", "message": "", "details": {}}
            elif method == "invoke":
                self._handle_invoke(request)
                return
            else:
                self._write_error(request_id, -32601, f"Unknown method: {method}")
                return
            self.write({"jsonrpc": "2.0", "id": request_id, "result": result})
        except Exception as exc:  # noqa: BLE001
            self._write_error(request_id, -32603, str(exc))

    def _handle_invoke(self, request: dict[str, Any]) -> None:
        request_id = request.get("id")
        params = request.get("params") or {}
        tool = params.get("tool")
        args = params.get("arguments") or {}
        context = params.get("context") or {}
        invoke_id = context.get("invoke_id")
        self.set_invoke_id(invoke_id)
        try:
            store = RpcStore(self)
            service = BookingService(store)
            data = dispatch_tool(service, tool, args)
            self.write(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {"success": True, "data": data},
                }
            )
        except ToolError as exc:
            self.write(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "success": False,
                        "error": exc.message,
                        "data": {"code": exc.code, **exc.details},
                    },
                }
            )
        except Exception as exc:  # noqa: BLE001
            self.write(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "success": False,
                        "error": str(exc),
                        "data": {"code": "internal_error"},
                    },
                }
            )
        finally:
            self.set_invoke_id(None)

    def _write_error(self, request_id: Any, code: int, message: str) -> None:
        self.write(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": code, "message": message},
            }
        )


def dispatch_tool(service: BookingService, tool: Any, args: dict[str, Any]) -> dict[str, Any]:
    if tool == "check_availability":
        return service.check_availability(args)
    if tool == "prepare_booking":
        return service.prepare_booking(args)
    if tool == "confirm_booking":
        return service.confirm_booking(args)
    if tool == "get_booking":
        return service.get_booking(args)
    raise ToolError("unknown_tool", f"Unknown tool: {tool}")


def main() -> None:
    HostBridge().run()


if __name__ == "__main__":
    main()
