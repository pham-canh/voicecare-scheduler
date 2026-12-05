#!/usr/bin/env python3
"""Spawn the VoiceCare Executa and play the host side of the protocol.

Verifies initialize/describe/invoke, storage reverse-RPC, and the consent gate.
"""

from __future__ import annotations

import json
import subprocess
import sys
import threading
from datetime import date, timedelta
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1] / "executas" / "voicecare" / "voicecare_plugin.py"


def next_weekday(start: date) -> date:
    """Pick a future weekday so the test does not fail when today's 09:00 has passed."""
    day = start + timedelta(days=1)
    while day.weekday() >= 5:
        day += timedelta(days=1)
    return day

store: dict[str, dict] = {}
lock = threading.Lock()
counter = 0


def handle_host_request(proc, message):
    global counter
    method = message.get("method")
    params = message.get("params") or {}
    request_id = message.get("id")
    result = None
    error = None
    key = params.get("key")
    with lock:
        if method == "storage/get":
            item = store.get(key)
            result = (
                {"exists": True, "value": item["value"], "etag": item["etag"]}
                if item
                else {"exists": False}
            )
        elif method == "storage/set":
            if_match = params.get("if_match")
            current = store.get(key)
            if if_match is not None and (current is None or current["etag"] != if_match):
                error = {"code": -32023, "message": "PRECONDITION_FAILED"}
            else:
                counter += 1
                etag = f'W/"{counter}"'
                store[key] = {"value": params.get("value"), "etag": etag}
                result = {"etag": etag}
        elif method == "storage/delete":
            store.pop(key, None)
            result = {"deleted": True}
        elif method == "storage/list":
            result = {"keys": sorted(store)}
        else:
            error = {"code": -32601, "message": f"unknown host method {method}"}
    reply = {"jsonrpc": "2.0", "id": request_id}
    if error:
        reply["error"] = error
    else:
        reply["result"] = result
    proc.stdin.write(json.dumps(reply) + "\n")
    proc.stdin.flush()


def call(proc, request_id, method, params=None):
    proc.stdin.write(
        json.dumps(
            {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}
        )
        + "\n"
    )
    proc.stdin.flush()
    while True:
        line = proc.stdout.readline()
        if not line:
            raise SystemExit("plugin closed stdout")
        message = json.loads(line)
        if "method" in message:
            handle_host_request(proc, message)
            continue
        if message.get("id") == request_id:
            return message


def invoke(proc, request_id, tool, args):
    response = call(
        proc,
        request_id,
        "invoke",
        {
            "tool": tool,
            "arguments": args,
            "context": {"invoke_id": f"inv-{request_id}"},
        },
    )
    return response["result"]


def main() -> int:
    proc = subprocess.Popen(
        [sys.executable, str(PLUGIN)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    try:
        init = call(proc, 1, "initialize", {"protocolVersion": "2.0"})
        assert init["result"]["protocolVersion"] == "2.0", init
        assert init["result"]["capabilities"] == {"storage": {}}, init

        described = call(proc, 2, "describe")
        tools = [tool["name"] for tool in described["result"]["tools"]]
        assert tools == [
            "check_availability",
            "prepare_booking",
            "confirm_booking",
            "get_booking",
        ], tools
        assert all(isinstance(t["parameters"], list) for t in described["result"]["tools"])

        slot_date = next_weekday(date.today()).isoformat()

        checked = invoke(
            proc,
            3,
            "check_availability",
            {"specialty": "cardiology", "date": slot_date, "time": "9:00"},
        )
        assert checked["success"] is True, checked
        assert checked["data"]["available"] is True, checked

        prepared = invoke(
            proc,
            4,
            "prepare_booking",
            {
                "specialty": "cardiology",
                "date": slot_date,
                "time": "9:00",
                "patient_name": "John Doe",
            },
        )
        assert prepared["success"] is True, prepared
        confirmation_id = prepared["data"]["confirmation_id"]
        assert prepared["data"]["prepared"] is True
        assert "Say yes to confirm." in prepared["data"]["readback"]

        # No booking may exist after prepare.
        day = store.get(f"bookings/{slot_date}")
        assert day and day["value"] == [], day

        unclear = invoke(
            proc,
            5,
            "confirm_booking",
            {"confirmation_id": confirmation_id, "utterance": "hmm, maybe"},
        )
        assert unclear["data"]["booked"] is False, unclear
        assert unclear["data"]["reason"] == "consent_unclear", unclear
        assert store[f"bookings/{slot_date}"]["value"] == []

        booked = invoke(
            proc,
            6,
            "confirm_booking",
            {"confirmation_id": confirmation_id, "utterance": "yes please"},
        )
        assert booked["data"]["booked"] is True, booked
        booking_id = booked["data"]["booking_id"]
        assert "BEGIN:VCALENDAR" in booked["data"]["ics"]
        assert len(store[f"bookings/{slot_date}"]["value"]) == 1

        again = invoke(
            proc,
            7,
            "confirm_booking",
            {"confirmation_id": confirmation_id, "utterance": "yes please"},
        )
        assert again["data"]["booking_id"] == booking_id, again
        assert len(store[f"bookings/{slot_date}"]["value"]) == 1

        fetched = invoke(proc, 8, "get_booking", {"booking_id": booking_id})
        assert fetched["data"]["found"] is True, fetched

        print("E2E OK:", booking_id)
        return 0
    finally:
        proc.stdin.close()
        proc.wait(timeout=5)


if __name__ == "__main__":
    raise SystemExit(main())
