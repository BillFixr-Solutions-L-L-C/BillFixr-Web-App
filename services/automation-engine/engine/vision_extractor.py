"""
Multimodal Vision Extraction for BillFixr using OpenRouter multimodal models.
Extracts structured medical bill metadata, CPT/HCPCS codes, revenue codes,
and line-item amounts from images and PDF documents.
"""

import asyncio
import os
import json
import base64
import io
import re
import time
from typing import Dict, Any, Optional
import httpx
from engine.env import load_service_env
from PIL import Image
import pypdf

load_service_env()

OPENROUTER_API_KEY = os.getenv("OPENROUTER_API_KEY", "")
VISION_MODEL = os.getenv("VISION_MODEL", "qwen/qwen4-35b-a3b")
FALLBACK_VISION_MODEL = os.getenv("FALLBACK_VISION_MODEL", "google/gemma-4-26b-a4b-it")
# A fixed seed, so the same document asked the same question gets the same
# answer from a provider that supports it. Overridable only to reproduce an
# old reading against a changed prompt.
EXTRACTION_SEED = int(os.getenv("ENGINE_EXTRACTION_SEED", "20261124"))

# Keep each OpenRouter call and the overall extraction safely inside the web
# app's 240s extract timeout (accounting for Render cold starts and up to 15-20
# page multi-chunk bills).
VISION_TIMEOUT_SECONDS = float(os.getenv("VISION_TIMEOUT_SECONDS", "75"))
EXTRACTION_TOTAL_BUDGET_SECONDS = float(os.getenv("EXTRACTION_TOTAL_BUDGET_SECONDS", "210"))
MATH_RETRY_MAX_ELAPSED_SECONDS = float(os.getenv("MATH_RETRY_MAX_ELAPSED_SECONDS", "45"))
VISION_MAX_TOKENS = int(os.getenv("VISION_MAX_TOKENS", "8192"))
OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
# Chunk bills over 3 pages in parallel so 5-to-15+ page statements run
# concurrently (up to 5 chunks = 15 pages in a single parallel wave) without
# piling thousands of tokens and dozens of line items into one slow call.
CHUNK_PAGE_SIZE = int(os.getenv("VISION_CHUNK_PAGE_SIZE", "3"))
CHUNK_MAX_CONCURRENCY = int(os.getenv("VISION_CHUNK_MAX_CONCURRENCY", "5"))

_PLACEHOLDER_STRINGS = frozenset({
    "string",
    "null",
    "n/a",
    "na",
    "none",
    "unknown",
    "nil",
    "not found",
    "yyyy-mm-dd",
})

# Strict JSON Schema enforced via OpenRouter `response_format: {"type": "json_schema"}`.
EXTRACTION_JSON_SCHEMA: Dict[str, Any] = {
    "type": "json_schema",
    "json_schema": {
        "name": "medical_bill_extraction",
        "strict": True,
        "schema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "provider_name": {"type": "string"},
                "provider_address": {"type": "string"},
                "provider_phone": {"type": "string"},
                "provider_email": {"type": "string"},
                "patient_name": {"type": "string"},
                "patient_address": {"type": "string"},
                "account_number": {"type": "string"},
                "statement_date": {"type": "string"},
                "date_of_service": {"type": "string"},
                "is_itemized": {"type": "boolean"},
                "total_billed": {"type": "number"},
                "insurance_paid": {"type": "number"},
                "patient_due": {"type": "number"},
                "notes": {"type": "string"},
                "line_items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "properties": {
                            "line_id": {"type": "string"},
                            "date": {"type": "string"},
                            "cpt_code": {"type": "string"},
                            "revenue_code": {"type": "string"},
                            "description": {"type": "string"},
                            "quantity": {"type": "number"},
                            "charge_amount": {"type": "number"},
                            "category": {"type": "string"},
                        },
                        "required": [
                            "line_id",
                            "date",
                            "cpt_code",
                            "revenue_code",
                            "description",
                            "quantity",
                            "charge_amount",
                            "category",
                        ],
                    },
                },
            },
            "required": [
                "provider_name",
                "provider_address",
                "provider_phone",
                "provider_email",
                "patient_name",
                "patient_address",
                "account_number",
                "statement_date",
                "date_of_service",
                "is_itemized",
                "total_billed",
                "insurance_paid",
                "patient_due",
                "notes",
                "line_items",
            ],
        },
    },
}

EXTRACTION_SYSTEM_PROMPT = """You are an expert US Medical Billing Auditor and Multimodal Document AI.
Your job is to examine images or documents of hospital, clinic, or physician medical bills and extract complete, verbatim structured data with maximum accuracy so downstream billing audit rules can detect every overcharge, duplicate, unbundled supply, upcode, and statutory protection.

Strict Extraction Rules:
1. Provider Details: Provider/Hospital/Clinic name, full mailing/billing address, billing phone, and billing email or dispute address. Read these carefully from the top letterhead, logo banner, remit-to stub, return-address box, or page footer (checking both text and any header image). Leave empty string "" only if genuinely not printed—never invent.
2. Patient & Statement Details: Patient name, patient/guarantor mailing address as printed, account or invoice number, statement date, and date(s) of service (format all dates as YYYY-MM-DD when possible).
3. Classification: Set "is_itemized": true ONLY if the bill lists individual procedures/services with per-line charges; set false if it only shows departmental summary totals (e.g. "Lab: $500").
4. Financials: Extract exact total_billed (gross charges), insurance_paid (insurer payments + contractual adjustments if shown), and patient_due (final balance demanded from patient). Never confuse total_billed with patient_due.
5. Itemized Line Items — CRITICAL:
   - Extract EVERY SINGLE line item across EVERY page without skipping, merging, or summarizing any row (including $0.01/informational CPT codes, labs, supplies, pharmacy, vitals, adjustments, and charges).
   - NEVER deduplicate or collapse identical rows: if the same CPT code, procedure, or supply appears twice on the same date/visit, output BOTH rows as separate entries in line_items so the audit engine can flag the duplicate charge.
   - If a statement prints the service date only on the first row of a visit block, carry that exact YYYY-MM-DD date forward onto every line item in that same visit.
   - For every line item, extract:
     - line_id (sequential: L1, L2, L3, ...)
     - date (YYYY-MM-DD date of service)
     - cpt_code (exact 5-character CPT or HCPCS code if present, else "")
     - revenue_code (3 or 4-digit revenue code if present, e.g. 0250, 0450, else "")
     - description (exact printed description of procedure, test, drug, or supply)
     - quantity (exact billed units as a number, default 1)
     - charge_amount (exact billed dollar amount as a float)
     - category (e.g., Pharmacy, Emergency, Radiology, Laboratory, Surgery, Office Visit, Behavioral Health, Facility Fee, Supplies)
6. Audit Notes ("notes"): Explicitly note any billing/clinical signals printed on the document that affect statutory audits—such as out-of-network status, emergency visit, minor/non-emergent diagnosis, credit/overpayment balance, sliding fee / FQHC notice, surgery/operating room, or preventive/wellness care.

Respond ONLY with a valid JSON object matching this structure:
{
  "provider_name": "string",
  "provider_address": "string",
  "provider_phone": "string",
  "provider_email": "string",
  "patient_name": "string",
  "patient_address": "string",
  "account_number": "string",
  "statement_date": "YYYY-MM-DD",
  "date_of_service": "YYYY-MM-DD",
  "is_itemized": true,
  "total_billed": 0.0,
  "insurance_paid": 0.0,
  "patient_due": 0.0,
  "notes": "Brief summary of clinical encounter, billing flags, credits, or notable charges",
  "line_items": [
    {
      "line_id": "L1",
      "date": "YYYY-MM-DD",
      "cpt_code": "99285",
      "revenue_code": "0450",
      "description": "Emergency Dept Visit Level 5",
      "quantity": 1,
      "charge_amount": 2500.0,
      "category": "Emergency Room"
    }
  ]
}
Do not include any introductory or concluding text outside the JSON block.
"""

class VisionExtractor:
    def __init__(self, api_key: Optional[str] = None):
        self.api_key = api_key or OPENROUTER_API_KEY
        if not self.api_key:
            # Re-read from .env if needed
            load_service_env(override=True)
            self.api_key = os.getenv("OPENROUTER_API_KEY", "")

    @staticmethod
    def _normalize_image_bytes(
        raw_bytes: bytes,
        *,
        max_dim: int = 1536,
        quality: int = 80,
        fallback_name: str = "",
    ) -> str:
        """Converts raw image bytes into a bounded, JPEG-compressed data URL so
        multi-megabyte phone photos and PDF page scans don't stall vision uploads."""
        try:
            pil_img = Image.open(io.BytesIO(raw_bytes))
            if pil_img.mode != "RGB":
                pil_img = pil_img.convert("RGB")
            if max(pil_img.size) > max_dim:
                pil_img.thumbnail((max_dim, max_dim))
            buf = io.BytesIO()
            pil_img.save(buf, format="JPEG", quality=quality)
            b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
            return f"data:image/jpeg;base64,{b64}"
        except Exception:
            b64 = base64.b64encode(raw_bytes).decode("utf-8")
            mime = "image/png" if (fallback_name or "").lower().endswith(".png") else "image/jpeg"
            return f"data:{mime};base64,{b64}"

    @staticmethod
    def _meaningful_text(value: Any) -> str:
        """Returns trimmed text when a field holds real content, else empty string."""
        if not isinstance(value, str):
            return ""
        trimmed = value.strip()
        if not trimmed or trimmed.lower() in _PLACEHOLDER_STRINGS:
            return ""
        return trimmed

    @staticmethod
    def _has_metadata_fields(data: Dict[str, Any]) -> bool:
        """True when a chunk carries identifying hospital/patient metadata (e.g. a
        cover or remit-to page with no itemized charges of its own)."""
        return any(
            VisionExtractor._meaningful_text(data.get(k))
            for k in ("provider_name", "provider_address", "provider_phone", "patient_name", "account_number")
        )

    @staticmethod
    def _rasterize_pdf_pages(file_bytes: bytes, max_pages: int = 20) -> list[str]:
        """Renders vector-drawn or Form-XObject PDF pages to JPEG data URLs via pypdfium2."""
        try:
            import pypdfium2 as pdfium  # type: ignore
        except ImportError:
            return []
        rendered: list[str] = []
        doc = pdfium.PdfDocument(file_bytes)
        try:
            total = min(len(doc), max_pages)
            for idx in range(total):
                page = doc[idx]
                try:
                    # 1.5x (~108 DPI) keeps 8pt CPT codes crisp while halving CPU time on small instances.
                    pil_img = page.render(scale=1.5).to_pil()
                    if pil_img.mode != "RGB":
                        pil_img = pil_img.convert("RGB")
                    if max(pil_img.size) > 1536:
                        pil_img.thumbnail((1536, 1536))
                    buf = io.BytesIO()
                    pil_img.save(buf, format="JPEG", quality=80)
                    b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
                    rendered.append(f"data:image/jpeg;base64,{b64}")
                finally:
                    page.close()
        finally:
            doc.close()
        return rendered

    def process_file_to_images(self, file_bytes: bytes, filename: str) -> list[str]:
        """
        Converts uploaded file (image or PDF) into base64 image data URLs.
        """
        fn_lower = filename.lower()
        b64_images = []

        if fn_lower.endswith(".pdf"):
            # Read up to 20 pages so multi-page itemized bills are not truncated.
            reader = pypdf.PdfReader(io.BytesIO(file_bytes))
            pages = reader.pages[:20]

            # Keep the PDF text layer when meaningful text is present AND always
            # attach page-1 visual context so hospital letterhead logos, remit-to
            # boxes, and graphical headers are NEVER dropped — even when patient
            # addresses/phones also appear in the text layer.
            full_text = "\n".join([page.extract_text() or "" for page in pages]).strip()
            if len(full_text) >= 80:
                results: list[Any] = [("text", full_text)]
                first_page_images = [
                    im for im in (pages[0].images or [])
                    if len(im.data or b"") >= 1024
                ]
                first_page_images.sort(key=lambda im: len(im.data or b""), reverse=True)
                if first_page_images:
                    for top_im in first_page_images[:3]:
                        results.append(
                            self._normalize_image_bytes(
                                top_im.data,
                                max_dim=1024,
                                quality=80,
                                fallback_name=top_im.name or "",
                            )
                        )
                else:
                    # Vector-drawn or Form-XObject letterhead with no embedded
                    # raster image: rasterize page 1 so nothing in the header is lost.
                    page1_raster = self._rasterize_pdf_pages(file_bytes, max_pages=1)
                    if page1_raster:
                        results.extend(page1_raster)
                return results

            # Scanned PDF without a usable text layer: extract and compress embedded
            # images per page without dropping split-strip header/footer images.
            for page in pages:
                images = [im for im in (page.images or []) if len(im.data or b"") >= 1024]
                if not images:
                    continue
                substantial = [im for im in images if len(im.data or b"") >= 4096]
                selected = substantial[:4] if len(substantial) > 1 else [max(images, key=lambda im: len(im.data or b""))]
                for im in selected:
                    b64_images.append(
                        self._normalize_image_bytes(
                            im.data,
                            max_dim=1536,
                            quality=80,
                            fallback_name=im.name or "",
                        )
                    )

            if not b64_images:
                # Vector-drawn or Form-XObject PDF with no usable text layer and
                # no direct embedded images: rasterize pages before giving up.
                b64_images.extend(self._rasterize_pdf_pages(file_bytes, max_pages=20))

            if not b64_images and full_text:
                return [("text", full_text)]
        else:
            # Direct image file (PNG, JPG, WebP)
            b64_images.append(
                self._normalize_image_bytes(
                    file_bytes,
                    max_dim=1536,
                    quality=80,
                    fallback_name=filename,
                )
            )

        return b64_images

    def process_multiple_files(self, files_data: list[tuple[bytes, str]]) -> list[str]:
        """
        Converts multiple uploaded files (images or PDFs) into a combined list of base64 image data URLs.
        """
        all_images = []
        for file_bytes, filename in files_data:
            imgs = self.process_file_to_images(file_bytes, filename)
            all_images.extend(imgs)
        return all_images

    async def extract_bill(self, file_bytes: bytes, filename: str) -> Dict[str, Any]:
        """
        Convenience method for a single uploaded file.
        """
        return await self.extract_bill_multi([(file_bytes, filename)])

    async def read_document_text(self, files_data: list[tuple[bytes, str]]) -> str:
        """
        Transcribes an arbitrary document to plain text.

        This exists for a hospital's *reply* -- a letter, a determination, a
        faxed page -- which is not a bill and must not be forced through the
        bill schema. The caller gets the words and decides what they mean.

        Until 2026-11-10 /api/negotiations/{id}/reply/upload read the
        uploaded file into a variable and then discarded it, substituting the
        fixed string "[OCR Extracted from <name>]: Scanned written response
        from hospital billing office." Everything downstream keyword-matched
        that sentence, so every paper reply was categorised identically
        whatever it actually said.

        Returns "" when there is nothing to read. The caller must treat that
        as "could not read it" and never as "the hospital said nothing".
        """
        if not self.api_key:
            raise ValueError("OPENROUTER_API_KEY is not configured in .env")

        # In a thread, for the reason given in extract_bill_multi: this is
        # synchronous rasterising, and on one worker it starves everything
        # else -- a hospital's faxed reply can be as many pages as a bill.
        processed = await asyncio.to_thread(self.process_multiple_files, files_data)
        if not processed:
            return ""

        text_parts = [item[1].strip() for item in processed if isinstance(item, tuple) and item[0] == "text" and (item[1] or "").strip()]
        image_parts = [item for item in processed if isinstance(item, str) and item.startswith("data:image")]

        # Text-based PDF(s): already transcribed -- exact, free, and better than
        # asking a model to read a picture of it (even if page 1 also carries a
        # letterhead logo image).
        combined_text = "\n\n".join(text_parts)
        if len(combined_text) >= 80 or (text_parts and not image_parts):
            return combined_text

        if not image_parts:
            return ""

        user_content: list[Dict[str, Any]] = [
            {
                "type": "text",
                "text": (
                    f"This is a {len(image_parts)}-page letter or document from a hospital billing "
                    "department. Transcribe every word of it to plain text, in reading order, "
                    "including any amounts, dates, account numbers and reference codes exactly as "
                    "printed. Do not summarise, interpret, correct or add anything. If a passage "
                    "is illegible write [illegible]. Output the transcription only."
                ),
            }
        ]
        if text_parts:
            user_content.append({
                "type": "text",
                "text": "Additional text pages already extracted:\n\n" + "\n\n".join(text_parts),
            })
        for img in image_parts:
            user_content.append({"type": "image_url", "image_url": {"url": img}})

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://billfixr.com",
            "X-Title": "BillFixr AI Negotiator",
        }
        models = [VISION_MODEL, FALLBACK_VISION_MODEL]
        last_error: Exception = RuntimeError("no vision model was tried")
        async with httpx.AsyncClient(timeout=VISION_TIMEOUT_SECONDS) as client:
            for model in models:
                payload = {
                    "model": model,
                    "messages": [{"role": "user", "content": user_content}],
                    # A transcription, so no room for invention.
                    "temperature": 0,
                    "max_tokens": 4000,
                }
                try:
                    resp = await client.post(OPENROUTER_URL, headers=headers, json=payload)
                    if resp.status_code != 200:
                        raise RuntimeError(
                            f"OpenRouter API error (HTTP {resp.status_code}): {resp.text[:300]}"
                        )
                    result = resp.json()
                    return (result["choices"][0]["message"]["content"] or "").strip()
                except Exception as err:  # noqa: BLE001 -- try fallback model
                    last_error = err
                    print(f"[VISION] read_document_text {model} failed: {str(err)[:300]}", flush=True)
        raise RuntimeError(f"Could not transcribe document after {len(models)} attempts: {last_error}")

    @staticmethod
    def _parse_model_json(raw_content: str) -> Dict[str, Any]:
        """Pull a JSON object out of a model reply, repairing a truncated one."""
        cleaned = (raw_content or "").strip()
        if cleaned.startswith("```json"):
            cleaned = cleaned[7:].strip()
        elif cleaned.startswith("```"):
            cleaned = cleaned[3:].strip()
        if cleaned.endswith("```"):
            cleaned = cleaned[:-3].strip()

        if not cleaned.startswith("{") and "{" in cleaned:
            first_brace = cleaned.find("{")
            last_brace = cleaned.rfind("}")
            if last_brace > first_brace:
                cleaned = cleaned[first_brace:last_brace + 1]

        try:
            parsed = json.loads(cleaned)
        except json.JSONDecodeError:
            last_brace = cleaned.rfind("}")
            if last_brace == -1:
                raise ValueError(f"Failed to parse structured JSON from vision response: {raw_content[:300]}")
            attempt = cleaned[:last_brace + 1]
            # The reply was cut off mid line-item: close what is open.
            if attempt.count("[") > attempt.count("]"):
                attempt += "\n  ]\n}"
            elif attempt.count("{") > attempt.count("}"):
                attempt += "\n}"
            try:
                parsed = json.loads(attempt)
            except Exception:
                match = re.search(r"(\{[\s\S]*\})", cleaned)
                if not match:
                    raise ValueError(f"Failed to parse structured JSON from vision response: {raw_content[:300]}")
                parsed = json.loads(match.group(1))
        if not isinstance(parsed, dict):
            raise ValueError("the vision reply was not a JSON object")
        return parsed

    @staticmethod
    def _looks_like_a_bill(data: Dict[str, Any]) -> bool:
        """True when the reading carries something to audit.

        An empty object, or a reply with neither line items nor any total, is
        the model giving up politely. Auditing it would score a $0 bill and
        report it clean, which is the failure the audit's own guard exists for.
        """
        items = data.get("line_items")
        has_items = isinstance(items, list) and len(items) > 0
        has_total = any(
            isinstance(data.get(k), (int, float)) and data.get(k) > 0
            for k in ("total_billed", "patient_due", "total_charges")
        )
        return has_items or has_total

    @staticmethod
    def verify_extraction_math(data: Dict[str, Any]) -> Dict[str, Any]:
        """Checks whether extracted line items reconcile with total_billed and patient_due."""
        items = data.get("line_items") or []
        line_sum = round(sum(float(i.get("charge_amount") or 0) for i in items if isinstance(i, dict)), 2)
        total_billed = round(float(data.get("total_billed") or 0), 2)
        insurance_paid = round(float(data.get("insurance_paid") or 0), 2)
        patient_due = round(float(data.get("patient_due") or 0), 2)

        line_delta = round(abs(line_sum - total_billed), 2) if total_billed > 0 else 0.0
        line_tolerance = max(5.0, round(total_billed * 0.05, 2))
        line_items_match = (not items) or (total_billed <= 0) or (line_delta <= line_tolerance)

        balance_expected = round(max(0.0, total_billed - insurance_paid), 2)
        balance_delta = round(abs(balance_expected - patient_due), 2) if (total_billed > 0 and insurance_paid > 0) else 0.0
        return {
            "line_sum": line_sum,
            "total_billed": total_billed,
            "line_delta": line_delta,
            "line_items_match": line_items_match,
            "balance_delta": balance_delta,
            "passed": line_items_match,
        }

    @staticmethod
    def _address_score(value: str) -> int:
        """Scores postal address completeness so a full street+city+state+ZIP on
        a remit-to/cover page beats a partial city or header fragment on another page."""
        score = len(value)
        if re.search(r"\b\d{5}(?:-\d{4})?\b", value):
            score += 100
        if re.search(r"\b[A-Z]{2}\b", value):
            score += 40
        if re.search(r"\d", value):
            score += 25
        return score

    @staticmethod
    def _merge_chunk_results(chunks: list[Dict[str, Any]]) -> Dict[str, Any]:
        """Merges multi-page extraction chunks into one unified bill record."""
        merged: Dict[str, Any] = {}
        all_items: list[Dict[str, Any]] = []
        notes_parts: list[str] = []
        all_attempts: list[Dict[str, Any]] = []
        for chunk_idx, chunk in enumerate(chunks, start=1):
            for addr_field in ("provider_address", "patient_address"):
                incoming = VisionExtractor._meaningful_text(chunk.get(addr_field))
                if not incoming:
                    continue
                existing = VisionExtractor._meaningful_text(merged.get(addr_field))
                if not existing or VisionExtractor._address_score(incoming) > VisionExtractor._address_score(existing):
                    merged[addr_field] = incoming
            for field in (
                "provider_name", "provider_phone", "provider_email",
                "patient_name", "account_number", "statement_date", "date_of_service",
            ):
                incoming = VisionExtractor._meaningful_text(chunk.get(field))
                if not VisionExtractor._meaningful_text(merged.get(field)) and incoming:
                    merged[field] = incoming
            for num_field in ("total_billed", "insurance_paid", "patient_due"):
                val = float(chunk.get(num_field) or 0)
                if val > float(merged.get(num_field) or 0):
                    merged[num_field] = val
            if chunk.get("is_itemized"):
                merged["is_itemized"] = True
            if chunk.get("notes"):
                note = str(chunk["notes"]).strip()
                if note and note not in notes_parts:
                    notes_parts.append(note)
            for item in chunk.get("line_items") or []:
                if isinstance(item, dict):
                    all_items.append(dict(item))
            if not merged.get("read_by_model") and chunk.get("read_by_model"):
                merged["read_by_model"] = chunk["read_by_model"]
            for att in chunk.get("read_attempts") or []:
                if isinstance(att, dict):
                    all_attempts.append({"chunk": chunk_idx, **att})

        for idx, item in enumerate(all_items, start=1):
            item["line_id"] = f"L{idx}"
        merged.setdefault("total_billed", 0.0)
        merged.setdefault("insurance_paid", 0.0)
        merged.setdefault("patient_due", 0.0)
        merged.setdefault("is_itemized", len(all_items) > 0)
        merged["line_items"] = all_items
        merged["notes"] = " ".join(notes_parts)
        if all_attempts:
            merged["read_attempts"] = all_attempts
        return merged

    async def _invoke_extraction_messages(
        self,
        client: httpx.AsyncClient,
        headers: Dict[str, str],
        messages: list[Dict[str, Any]],
        *,
        deadline: Optional[float] = None,
        models_override: Optional[list[str]] = None,
        per_call_timeout: Optional[float] = None,
        allow_empty_chunk: bool = False,
    ) -> Dict[str, Any]:
        """Runs extraction with strict JSON schema + model fallback chain.

        Every failed attempt is logged and recorded, and every call is bounded by
        the overall extraction deadline so the engine never hangs past the web
        app's timeout budget.
        """
        models = models_override or [VISION_MODEL, FALLBACK_VISION_MODEL]
        call_cap = per_call_timeout or VISION_TIMEOUT_SECONDS
        attempts: list[Dict[str, Any]] = []
        last_error: Exception = RuntimeError("no vision model was tried")
        for attempt, model in enumerate(models):
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining < 5.0:
                    last_error = TimeoutError("extraction time budget exhausted")
                    break
                timeout_for_call = min(call_cap, remaining)
            else:
                timeout_for_call = call_cap

            payload: Dict[str, Any] = {
                "model": model,
                "messages": messages,
                "temperature": 0,
                "seed": EXTRACTION_SEED,
                "max_tokens": VISION_MAX_TOKENS,
                "response_format": EXTRACTION_JSON_SCHEMA,
            }
            try:
                resp = await asyncio.wait_for(
                    client.post(OPENROUTER_URL, headers=headers, json=payload),
                    timeout=timeout_for_call,
                )
                # Some providers/models reject strict json_schema or high max_tokens
                # with a generic HTTP 400 (without naming "response_format" verbatim);
                # retry once without response_format (and safer max_tokens) before failing over.
                if resp.status_code == 400 and "response_format" in payload:
                    payload.pop("response_format", None)
                    if "token" in resp.text.lower() and payload.get("max_tokens", 0) > 4096:
                        payload["max_tokens"] = 4096
                    retry_timeout = timeout_for_call
                    if deadline is not None:
                        retry_timeout = min(call_cap, max(5.0, deadline - time.monotonic()))
                    resp = await asyncio.wait_for(
                        client.post(OPENROUTER_URL, headers=headers, json=payload),
                        timeout=retry_timeout,
                    )
                # If OpenRouter returns HTTP 402 solely because requested max_tokens
                # exceeds remaining credit allowance, clamp max_tokens and retry once.
                if resp.status_code == 402:
                    afford_match = re.search(r"can only afford\s+(\d+)", resp.text or "", re.IGNORECASE)
                    if afford_match:
                        affordable = int(afford_match.group(1))
                        if affordable >= 1024 and affordable < payload.get("max_tokens", 0):
                            payload["max_tokens"] = max(1024, affordable - 100)
                            retry_timeout = timeout_for_call
                            if deadline is not None:
                                retry_timeout = min(call_cap, max(5.0, deadline - time.monotonic()))
                            resp = await asyncio.wait_for(
                                client.post(OPENROUTER_URL, headers=headers, json=payload),
                                timeout=retry_timeout,
                            )
                if resp.status_code != 200:
                    raise RuntimeError(f"OpenRouter API error (HTTP {resp.status_code}): {resp.text[:300]}")
                raw_content = resp.json()["choices"][0]["message"]["content"]
                candidate = self._parse_model_json(raw_content)
                # Individual chunks on a 10-15 page bill can consist purely of
                # cover/letterhead pages or HIPAA/payment-instructions boilerplate
                # with no charges of their own; accept valid JSON per chunk and
                # enforce _looks_like_a_bill on the merged multi-page result.
                usable = self._looks_like_a_bill(candidate) or allow_empty_chunk
                if not usable:
                    raise ValueError("the reading contained no charges and no total")
                candidate["read_by_model"] = model
                # The attempts before this one, so a silent fallback is
                # visible in the reading itself and not only in the log --
                # /api/extract's answer is what the web app stores.
                candidate["read_attempts"] = attempts + [{"model": model, "ok": True}]
                if attempts:
                    print(
                        f"[VISION] read by {model} after {len(attempts)} failed attempt(s): "
                        + "; ".join(f"{a['model']}: {a['error']}" for a in attempts),
                        flush=True,
                    )
                return candidate
            except Exception as err:  # noqa: BLE001 -- try the next model
                err_msg = str(err).strip() or f"{type(err).__name__} (timed out after {timeout_for_call:.0f}s)"
                last_error = err if str(err).strip() else RuntimeError(err_msg)
                attempts.append({"model": model, "ok": False, "error": err_msg[:300]})
                # Logged per attempt, not only when the whole chain fails.
                # engine/letter_generator.py has always done this for the
                # same situation; the extractor was the one place it was
                # missing, and the one place it mattered.
                print(f"[VISION] {model} failed: {err_msg[:300]}", flush=True)
                if attempt < len(models) - 1:
                    sleep_for = min(1.5 * (attempt + 1), 3.0)
                    if deadline is None or (deadline - time.monotonic()) > sleep_for + 5.0:
                        await asyncio.sleep(sleep_for)
        raise RuntimeError(
            f"The bill could not be read after {len(models)} attempts: {last_error}"
        )

    async def extract_bill_multi(self, files_data: list[tuple[bytes, str]]) -> Dict[str, Any]:
        """
        Extracts structured medical bill metadata using multimodal AI.
        Enforces an overall time budget, chunks long image bills (>5 pages) in
        parallel, and runs a bounded math-verification retry only when time allows.
        """
        if not self.api_key:
            raise ValueError("OPENROUTER_API_KEY is not configured in .env")

        started_at = time.monotonic()
        deadline = started_at + EXTRACTION_TOTAL_BUDGET_SECONDS

        # In a worker thread, because this is synchronous pypdf/PIL work:
        # rasterising up to 20 PDF pages, or decoding and resizing an image.
        processed = await asyncio.to_thread(self.process_multiple_files, files_data)
        if not processed:
            raise ValueError("Could not extract readable images or content from uploaded file(s).")

        text_parts = [item[1].strip() for item in processed if isinstance(item, tuple) and item[0] == "text" and (item[1] or "").strip()]
        image_parts = [item for item in processed if isinstance(item, str) and item.startswith("data:image")]

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://billfixr.com",
            "X-Title": "BillFixr AI Negotiator"
        }

        async with httpx.AsyncClient(timeout=VISION_TIMEOUT_SECONDS) as client:
            if len(image_parts) > CHUNK_PAGE_SIZE:
                # Extract long multi-page image bills in concurrent batches of
                # CHUNK_PAGE_SIZE pages so a 10-20 page bill finishes in ~1 chunk
                # duration rather than stacking sequential timeouts.
                total_pages = len(image_parts)
                sem = asyncio.Semaphore(max(1, CHUNK_MAX_CONCURRENCY))

                async def _extract_chunk(start: int) -> Dict[str, Any]:
                    batch = image_parts[start : start + CHUNK_PAGE_SIZE]
                    end = start + len(batch)
                    batch_content: list[Dict[str, Any]] = [
                        {
                            "type": "text",
                            "text": (
                                f"These are pages {start + 1} to {end} of a {total_pages}-page medical bill. "
                                "Extract all provider/patient header details visible on these pages and EVERY "
                                "individual line item on these pages without skipping or merging any row."
                            ),
                        }
                    ]
                    if start == 0 and text_parts:
                        batch_content.append({
                            "type": "text",
                            "text": "Additional extracted text:\n\n" + "\n\n".join(text_parts),
                        })
                    for img in batch:
                        batch_content.append({"type": "image_url", "image_url": {"url": img}})
                    chunk_messages = [
                        {"role": "system", "content": EXTRACTION_SYSTEM_PROMPT},
                        {"role": "user", "content": batch_content},
                    ]
                    async with sem:
                        return await self._invoke_extraction_messages(
                            client,
                            headers,
                            chunk_messages,
                            deadline=deadline,
                            allow_empty_chunk=True,
                        )

                chunk_starts = list(range(0, total_pages, CHUNK_PAGE_SIZE))
                chunk_results = list(await asyncio.gather(*(_extract_chunk(s) for s in chunk_starts)))
                parsed_data = self._merge_chunk_results(chunk_results)
                if not self._looks_like_a_bill(parsed_data):
                    raise RuntimeError("The bill could not be read: no charges or totals were found across all pages.")
            else:
                messages: list[Dict[str, Any]] = [
                    {"role": "system", "content": EXTRACTION_SYSTEM_PROMPT}
                ]
                if text_parts and not image_parts:
                    pdf_text = "\n\n".join(text_parts)
                    messages.append({
                        "role": "user",
                        "content": f"Extract all medical bill data from this document text into the required JSON schema:\n\n{pdf_text}"
                    })
                else:
                    user_content: list[Dict[str, Any]] = [
                        {
                            "type": "text",
                            "text": f"This medical bill contains {len(image_parts) + len(text_parts)} page(s)/document(s). Carefully parse ALL pages. Extract all provider info, patient info, and every individual line item with CPT codes, descriptions, quantities, and charge amounts across all pages into the requested JSON schema."
                        }
                    ]
                    if text_parts:
                        user_content.append({
                            "type": "text",
                            "text": "Extracted text from PDF document(s):\n\n" + "\n\n".join(text_parts),
                        })
                    for img in image_parts:
                        user_content.append({
                            "type": "image_url",
                            "image_url": {"url": img}
                        })
                    messages.append({"role": "user", "content": user_content})

                parsed_data = await self._invoke_extraction_messages(
                    client, headers, messages, deadline=deadline
                )

                # Math self-verification retry pass: only run when plenty of time
                # remains, and cap it to a single fast pass on the winning model so
                # a discrepancy from adjustments/discounts never causes a timeout.
                math_check = self.verify_extraction_math(parsed_data)
                elapsed = time.monotonic() - started_at
                remaining_budget = deadline - time.monotonic()
                if (
                    parsed_data.get("is_itemized")
                    and not math_check["passed"]
                    and elapsed < MATH_RETRY_MAX_ELAPSED_SECONDS
                    and remaining_budget >= 30.0
                ):
                    retry_messages = messages + [
                        {"role": "assistant", "content": json.dumps(parsed_data)},
                        {
                            "role": "user",
                            "content": (
                                f"Math verification found a discrepancy: the extracted line items sum to "
                                f"${math_check['line_sum']:,.2f}, but total_billed is ${math_check['total_billed']:,.2f} "
                                f"(difference of ${math_check['line_delta']:,.2f}). Re-check every page carefully "
                                "for any missed line items, duplicate rows you collapsed, or misread dollar amounts, "
                                "and return the complete corrected JSON."
                            ),
                        },
                    ]
                    winning_model = parsed_data.get("read_by_model")
                    try:
                        retried = await self._invoke_extraction_messages(
                            client,
                            headers,
                            retry_messages,
                            deadline=min(deadline, time.monotonic() + 35.0),
                            models_override=[winning_model] if winning_model else None,
                            per_call_timeout=35.0,
                        )
                        retry_check = self.verify_extraction_math(retried)
                        if retry_check["line_delta"] < math_check["line_delta"]:
                            parsed_data = retried
                            math_check = retry_check
                    except Exception:
                        pass
                parsed_data["math_verification"] = math_check

        if "math_verification" not in parsed_data:
            parsed_data["math_verification"] = self.verify_extraction_math(parsed_data)

        if not parsed_data.get("id"):
            parsed_data["id"] = f"bill-real-{len(files_data)}p"
        return parsed_data
