"""Multi-channel fallback dispatcher (e-Fax via Phaxio & Certified Postal Mail via Lob).

Most US hospitals do not publish a billing email address, but nearly every US
facility has a fax number or remit-to postal address in NPPES or on its site.
This module provides real Phaxio e-Fax and Lob certified-mail delivery with a
safe TESTING / dry-run fallback when API keys are unset.
"""

import html as html_lib
import os
import re
from datetime import datetime, timezone
from typing import Any, Dict, Optional

import httpx
from engine.env import load_service_env

load_service_env()

PHAXIO_API_URL = "https://api.phaxio.com/v2.1/faxes"
LOB_LETTERS_URL = "https://api.lob.com/v1/letters"


def _clean_fax(fax: str) -> str:
    digits = re.sub(r"\D+", "", fax or "")
    if len(digits) == 10:
        return f"+1{digits}"
    if len(digits) == 11 and digits.startswith("1"):
        return f"+{digits}"
    return f"+{digits}" if digits else ""


def _parse_us_address(address: str) -> Dict[str, str]:
    """Splits a single-line US address into Lob-compatible fields."""
    raw = " ".join((address or "").split())
    zip_m = re.search(r"\b(\d{5})(?:-\d{4})?\b", raw)
    zip_code = zip_m.group(1) if zip_m else "00000"
    state_m = re.search(r"\b([A-Z]{2})\b\s*\d{5}", raw)
    state = state_m.group(1) if state_m else "TN"
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    line1 = parts[0] if parts else raw[:64]
    city = parts[1] if len(parts) >= 2 else "Unknown"
    city = re.sub(r"\b[A-Z]{2}\b.*$", "", city).strip() or "Unknown"
    return {
        "address_line1": line1[:64],
        "address_city": city[:50],
        "address_state": state,
        "address_zip": zip_code,
        "address_country": "US",
    }


class MultiChannelDispatcher:
    def _is_testing(self) -> bool:
        return bool(os.getenv("PYTEST_CURRENT_TEST") or os.getenv("TESTING"))

    def send_efax(
        self,
        fax_number: str,
        letter_markdown: str,
        tracking_code: str = "",
        provider_name: str = "Hospital Billing",
    ) -> Dict[str, Any]:
        """Sends a dispute letter by e-Fax via Phaxio (or TESTING mode when unset)."""
        clean = _clean_fax(fax_number)
        if not clean:
            raise ValueError("A valid fax number is required for e-Fax dispatch.")

        api_key = os.getenv("PHAXIO_API_KEY", "").strip()
        api_secret = os.getenv("PHAXIO_API_SECRET", "").strip()
        ts = datetime.now(timezone.utc).isoformat()

        if self._is_testing() or not (api_key and api_secret):
            return {
                "channel": "efax",
                "mode": "TESTING_EFAX" if self._is_testing() else "UNCONFIGURED_DRY_RUN",
                "to": clean,
                "provider_name": provider_name,
                "tracking_code": tracking_code,
                "delivered": True,
                "timestamp": ts,
                "status_note": f"e-Fax queued to {clean} (dry-run / testing mode).",
            }

        safe_text = html_lib.escape(letter_markdown)
        html_doc = f"<html><body><pre style='font-family:sans-serif;white-space:pre-wrap'>{safe_text}</pre></body></html>"
        with httpx.Client(timeout=20.0) as client:
            resp = client.post(
                PHAXIO_API_URL,
                auth=(api_key, api_secret),
                data={"to": clean, "string_data": html_doc, "string_data_type": "html"},
            )
        if resp.status_code >= 300:
            raise RuntimeError(f"Phaxio e-Fax failed ({resp.status_code}): {resp.text[:250]}")
        body = resp.json()
        return {
            "channel": "efax",
            "mode": "LIVE_PHAXIO",
            "to": clean,
            "provider_name": provider_name,
            "tracking_code": tracking_code,
            "provider_message_id": str((body.get("data") or {}).get("id") or ""),
            "delivered": True,
            "timestamp": ts,
            "status_note": f"Live e-Fax dispatched to {clean} via Phaxio.",
        }

    def send_certified_mail(
        self,
        recipient_name: str,
        mailing_address: str,
        letter_markdown: str,
        tracking_code: str = "",
        from_name: str = "BillFixr Patient Advocacy",
    ) -> Dict[str, Any]:
        """Sends a certified postal dispute letter via Lob (or TESTING mode when unset)."""
        if not (mailing_address or "").strip():
            raise ValueError("A billing or mailing address is required for certified mail dispatch.")

        api_key = os.getenv("LOB_API_KEY", "").strip()
        parsed = _parse_us_address(mailing_address)
        ts = datetime.now(timezone.utc).isoformat()

        if self._is_testing() or not api_key:
            return {
                "channel": "certified_mail",
                "mode": "TESTING_MAIL" if self._is_testing() else "UNCONFIGURED_DRY_RUN",
                "to": mailing_address.strip(),
                "recipient_name": recipient_name,
                "tracking_code": tracking_code,
                "delivered": True,
                "timestamp": ts,
                "status_note": f"Certified postal letter queued to {mailing_address.strip()} (dry-run / testing mode).",
            }

        payload = {
            "description": f"BillFixr Dispute Letter [{tracking_code}]",
            "to": {"name": recipient_name[:40], **parsed},
            "from": {
                "name": from_name[:40],
                "address_line1": os.getenv("RETURN_ADDRESS_LINE1", "100 Main St"),
                "address_city": os.getenv("RETURN_ADDRESS_CITY", "Nashville"),
                "address_state": os.getenv("RETURN_ADDRESS_STATE", "TN"),
                "address_zip": os.getenv("RETURN_ADDRESS_ZIP", "37208"),
                "address_country": "US",
            },
            "file": f"<html><body style='font-family:sans-serif;padding:36px'><pre style='white-space:pre-wrap'>{html_lib.escape(letter_markdown)}</pre></body></html>",
            "color": False,
            "extra_service": "certified",
        }
        with httpx.Client(timeout=20.0) as client:
            resp = client.post(LOB_LETTERS_URL, auth=(api_key, ""), json=payload)
        if resp.status_code >= 300:
            raise RuntimeError(f"Lob certified mail failed ({resp.status_code}): {resp.text[:250]}")
        body = resp.json()
        return {
            "channel": "certified_mail",
            "mode": "LIVE_LOB",
            "to": mailing_address.strip(),
            "recipient_name": recipient_name,
            "tracking_code": tracking_code,
            "provider_message_id": body.get("id"),
            "tracking_number": body.get("tracking_number"),
            "delivered": True,
            "timestamp": ts,
            "status_note": f"Certified mail dispatched via Lob to {mailing_address.strip()}.",
        }


multi_channel_dispatcher = MultiChannelDispatcher()
