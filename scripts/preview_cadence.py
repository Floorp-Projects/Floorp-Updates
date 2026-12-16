# SPDX-License-Identifier: MPL-2.0
"""Offline screening for routine Windows release reviews. Never signs or publishes."""

import argparse
import calendar
import json
from datetime import date, timedelta


def review(channel, today, last, change, *, remaining_mb, remaining_signatures,
           reserve_mb, reserve_signatures, size_mb=298, signatures=24):
    if channel not in ("daylight", "starlight"):
        raise ValueError("unsupported channel")
    if any(type(n) is not int or n < 0 for n in (remaining_mb, remaining_signatures)):
        raise ValueError("invalid quota")
    if any(type(n) is not int or n <= 0 for n in (
        reserve_mb, reserve_signatures, size_mb, signatures
    )):
        raise ValueError("positive Stable reserves and estimates required")
    if last and last > today:
        raise ValueError("future release")
    due = None
    if last:
        if channel == "daylight":
            due = last + timedelta(days=14)
        else:
            year, month = last.year + last.month // 12, last.month % 12 + 1
            due = date(year, month, min(last.day, calendar.monthrange(year, month)[1]))
    reasons = []
    if change == "security":
        reasons.append("urgent-manual-review")
    elif channel == "daylight" and change not in ("firefox-major", "daylight-change"):
        reasons.append("no-qualifying-daylight-change")
    elif channel == "starlight" and change != "featurehost-ready":
        reasons.append("featurehost-not-ready")
    if due and today < due and change != "security":
        reasons.append("too-early")
    if remaining_mb - size_mb < reserve_mb:
        reasons.append("protect-stable-volume")
    if remaining_signatures - signatures < reserve_signatures:
        reasons.append("protect-stable-signatures")
    return dict(channel=channel, earliest_routine_date=due.isoformat() if due else None,
                decision="hold" if reasons else "review", reasons=reasons)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("channel", choices=("daylight", "starlight"))
    parser.add_argument("today", type=date.fromisoformat)
    previous = parser.add_mutually_exclusive_group(required=True)
    previous.add_argument("--last", type=date.fromisoformat)
    previous.add_argument("--first", action="store_true")
    parser.add_argument("--change", required=True, choices=(
        "firefox-major", "firefox-minor", "daylight-change", "featurehost-ready",
        "security", "none",
    ))
    for option in ("remaining-mb", "remaining-signatures", "reserve-mb", "reserve-signatures"):
        parser.add_argument("--" + option, required=True, type=int)
    parser.add_argument("--size-mb", type=int, default=298)
    parser.add_argument("--signatures", type=int, default=24)
    args = vars(parser.parse_args())
    args.pop("first")
    try:
        result = review(**args)
    except (ValueError, OverflowError) as error:
        parser.error(str(error))
    print(json.dumps(result))
    raise SystemExit(int(result["decision"] == "hold"))
