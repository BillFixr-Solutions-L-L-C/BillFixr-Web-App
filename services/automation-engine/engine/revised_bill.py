"""
Reads the hospital's revised bill and checks it against the agreed settlement.

The revised bill can arrive as email text, as a PDF attachment, as a scan sent as a PNG or a JPEG,
or any combination. Text PDFs are read directly. Scanned PDFs and images are read by the vision
model. The check runs before the client is asked to pay.
"""

import io
import json
import os
import re
from datetime import datetime
from typing import Any, Dict, List, Optional

import pypdf

AMOUNT_PATTERN = re.compile(r"\d{1,3}(?:,\d{3})*\.\d{2}|\d+\.\d{2}")
BALANCE_DUE_PATTERN = re.compile(
    r"(?:new\s+balance|remaining\s+balance|balance\s+due|amount\s+due|total\s+due|revised\s+balance|patient\s+balance|pay\s+this\s+amount)\s*[:\-]?\s*\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{2})|\d+(?:\.\d{2}))",
    re.IGNORECASE,
)
ACCOUNT_PATTERN = re.compile(
    r"(?:account(?:\s*number|\s*#)?|acct\s*#?|invoice\s*#?)\s*[:\-]?\s*#?([A-Za-z0-9][A-Za-z0-9\-]{2,})",
    re.IGNORECASE,
)
MIN_TEXT_LAYER_CHARS = 40


def extract_revised_bill_fields(text: str) -> Dict[str, Any]:
    """Structurally extracts balance due and account number from revised bill text."""
    body = text or ""
    balance_matches = BALANCE_DUE_PATTERN.findall(body)
    extracted_balance = round(float(balance_matches[-1].replace(",", "")), 2) if balance_matches else None
    acc_m = ACCOUNT_PATTERN.search(body)
    extracted_account = acc_m.group(1).strip() if acc_m else None
    return {
        "extracted_balance_due": extracted_balance,
        "extracted_account_number": extracted_account,
    }


# Why a bill's own figure could not be trusted to set a fee.
UNREADABLE = "unreadable"
CONFLICTING = "conflicting"
NO_REDUCTION = "no_reduction"
HIGHER = "higher"
NO_BASELINE = "no_baseline"

UNCONFIRMED_CENTS = "Unconfirmed figure in cents:"
STATEMENT_DATE_PATTERN = re.compile(
    r"statement\s+date\s*[:\-]?\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/\-]\d{1,2}[/\-]\d{2,4})",
    re.IGNORECASE,
)


def _as_date(value: Any) -> Optional[str]:
    text = re.sub(r"[.,]", " ", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip().replace("/", "-")
    for shape in ("%Y-%m-%d", "%m-%d-%Y", "%m-%d-%y", "%B %d %Y", "%b %d %Y"):
        try:
            return datetime.strptime(text, shape).date().isoformat()
        except ValueError:
            continue
    return None


def repeats_the_old_bill(
    text: str,
    reading: Optional[Dict[str, Any]],
    original_balance_due: Optional[float],
    original_statement_date: Optional[str],
) -> bool:
    """Did the provider send the bill we are disputing back again?

    Asked for 2026-12-31: only a new bill goes on the case. A bill that
    clearly shows the same balance is not one. Neither is a bill whose
    balance we could not settle on, when it carries the original's own
    statement date AND its balance, and nothing lower. Both are needed: a
    corrected bill can keep the old date, and it can print the old balance.
    """
    reason = (reading or {}).get("reason")
    if reason == NO_REDUCTION:
        return True
    if reason not in (UNREADABLE, CONFLICTING):
        return False
    try:
        baseline = round(float(original_balance_due or 0), 2)
    except (TypeError, ValueError):
        return False
    dates = {_as_date(d) for d in STATEMENT_DATE_PATTERN.findall(text or "")}
    original_date = _as_date(original_statement_date)
    if baseline <= 0 or not original_date or dates != {original_date}:
        return False
    balances = {round(float(m.replace(",", "")), 2) for m in BALANCE_DUE_PATTERN.findall(text or "")}
    balances |= {int(c) / 100 for c in re.findall(re.escape(UNCONFIRMED_CENTS) + r" (\d+)", text or "")}
    return baseline in balances and min(balances) >= baseline


def read_unagreed_balance(text: str, original_balance_due: Optional[float]) -> Dict[str, Any]:
    """What a provider's bill says is owed, when we never agreed a figure.

    The engine's fee has always been a share of (what they owed) minus
    (what we settled at), and `settled` is the number OUR negotiation
    arrived at. A provider who simply reissues a lower bill never
    produces one -- `settled_amount` stays null -- so that arithmetic
    reads the saving as the entire balance and the fee as a fifth of the
    whole bill. Asked for on 2026-12-24 ("to make the payment the
    itemised should also work like the new bill"), the figure therefore
    has to come off the document instead.

    Which makes reading it a money decision, so this function's real job
    is saying when it does NOT know. A fee charged on a misread number is
    worse than no fee: the customer finds out before we do. Every answer
    carries `confident`, and only a confident one may raise a charge --
    anything else is a case for a person, with `reason` saying why.

    Confident means all of:

      - at least one explicitly LABELLED balance ("balance due", "amount
        due", "new balance"...). A bare figure on a statement could be a
        line item, a prior payment or a date;
      - every labelled balance agreeing. Two different "amount due"
        figures is a document we have misread or a statement covering
        more than this account, and picking one would be a guess;
      - a baseline to measure against;
      - a figure that is a real reduction: at or above zero and below
        what they were owed.

    No reduction is its own answer rather than a failure. A provider is
    entitled to reissue the same balance, and there is nothing to charge
    a share of -- the bill is shown, free, and nobody is billed for it.
    """
    body = text or ""
    found = sorted(
        {round(float(m.replace(",", "")), 2) for m in BALANCE_DUE_PATTERN.findall(body)}
    )

    def answer(balance, saving, confident, reason):
        return {"balance": balance, "saving": saving, "confident": confident, "reason": reason}

    if not found:
        return answer(None, None, False, UNREADABLE)
    if len(found) > 1:
        # Reported as a list so a person reading the case sees what we
        # saw rather than being told only that we gave up.
        return answer(None, None, False, CONFLICTING)

    balance = found[0]
    try:
        baseline = round(float(original_balance_due), 2) if original_balance_due else 0.0
    except (TypeError, ValueError):
        baseline = 0.0
    if baseline <= 0:
        return answer(balance, None, False, NO_BASELINE)
    if balance > baseline + 0.009:
        # They are asking for MORE than before. Never a fee, and never
        # silently either -- that is a dispute going backwards.
        return answer(balance, None, False, HIGHER)
    if balance < 0:
        return answer(balance, None, False, UNREADABLE)

    saving = round(baseline - balance, 2)
    if saving < 0.01:
        return answer(balance, 0.0, False, NO_REDUCTION)
    return answer(balance, saving, True, None)


def check_revised_bill(
    text: str,
    settled_amount: float,
    expected_account: Optional[str] = None,
) -> Dict[str, Any]:
    """Structurally checks that the revised bill matches the agreed settlement amount
    (and does not show a higher final Balance Due or a mismatched account number)."""
    settled = round(float(settled_amount), 2)
    amounts = {round(float(a.replace(",", "")), 2) for a in AMOUNT_PATTERN.findall(text or "")}
    settled_found = settled in amounts
    zero_found = 0.0 in amounts

    fields = extract_revised_bill_fields(text or "")
    balance_due = fields["extracted_balance_due"]
    extracted_acc = fields["extracted_account_number"]

    failure_reason = None
    # If the statement explicitly prints a final Balance Due / Amount Due, it MUST
    # match either the agreed settlement amount or $0.00 (zero-balance satisfaction).
    balance_matches = True
    if balance_due is not None:
        balance_matches = (abs(balance_due - settled) < 0.01) or (abs(balance_due) < 0.01)
        if not balance_matches:
            failure_reason = (
                f"Final balance due is ${balance_due:,.2f}, which does not match the agreed "
                f"settlement of ${settled:,.2f} (or $0.00)."
            )

    account_matches = True
    if expected_account and expected_account.upper() != "N/A" and extracted_acc:
        norm_exp = re.sub(r"[^A-Za-z0-9]", "", expected_account).upper()
        norm_got = re.sub(r"[^A-Za-z0-9]", "", extracted_acc).upper()
        if norm_exp and norm_got and norm_exp != norm_got and norm_exp not in norm_got and norm_got not in norm_exp:
            account_matches = False
            failure_reason = f"Account number {extracted_acc} does not match expected account {expected_account}."

    passed = settled_found and balance_matches
    if not passed and not failure_reason:
        failure_reason = f"Agreed settlement amount ${settled:,.2f} was not found on the revised bill."

    return {
        "settled_amount": settled,
        "settled_amount_found": settled_found,
        "zero_balance_found": zero_found,
        "extracted_balance_due": balance_due,
        "extracted_account_number": extracted_acc,
        "account_matches": account_matches,
        "failure_reason": failure_reason,
        "passed": passed,
    }


def _looks_like_pdf(file_bytes: bytes, filename: str = "", media_type: Optional[str] = None) -> bool:
    """Is this a PDF? The bytes first, then the type, then the name.

    The magic number is checked ahead of both because it is the only one
    of the three the sender cannot get wrong, and a PDF arriving as
    `application/octet-stream` named `statement` is a real thing providers
    do.
    """
    if file_bytes[:5] == b"%PDF-":
        return True
    if media_type == "application/pdf":
        return True
    return (filename or "").lower().endswith(".pdf")


def vision_reading_as_text(extracted: Dict[str, Any]) -> str:
    """The vision model's reading, written the way a bill prints it.

    This used to be `json.dumps(extracted)`, and every pattern in this
    module matches PRINTED bills: "Balance due: $300.00". The JSON said
    `"patient_due": 300.0` -- no label we look for, and one decimal place
    where AMOUNT_PATTERN needs two. So no photographed bill could ever be
    priced, however clearly it stated its balance (cases 545ad745,
    569b513a and f627d2dc, reported 2026-12-29).

    The balance is printed only when it can be believed:

      - never when it is zero. The extraction schema defaults to 0.0, so
        a zero means "not found" as often as "nothing owed", and reading
        it as a balance would charge a share of the entire bill;
      - never when it contradicts the page's own totals.

    Left out, the bill is unreadable to read_unagreed_balance and goes to
    a person, which is the right answer to both.
    """
    def money(value: Any) -> float:
        try:
            return round(float(value or 0), 2)
        except (TypeError, ValueError):
            return 0.0

    lines: List[str] = []
    if extracted.get("provider_name"):
        lines.append(f"Provider: {extracted['provider_name']}")
    if extracted.get("account_number"):
        lines.append(f"Account number: {extracted['account_number']}")
    if extracted.get("statement_date"):
        lines.append(f"Statement date: {extracted['statement_date']}")
    for item in extracted.get("line_items") or []:
        if isinstance(item, dict):
            label = " ".join(str(item.get(k) or "") for k in ("date", "cpt_code", "description")).strip()
            lines.append(f"{label}: ${money(item.get('charge_amount')):,.2f}")
    total, paid, due = (money(extracted.get(k)) for k in ("total_billed", "insurance_paid", "patient_due"))
    if total > 0:
        lines.append(f"Total charges: ${total:,.2f}")
    if paid > 0:
        lines.append(f"Insurance paid: ${paid:,.2f}")
    contradicts = total > 0 and paid > 0 and abs(max(0.0, total - paid) - due) > 0.02
    if due > 0 and not contradicts:
        lines.append(f"Balance due: ${due:,.2f}")
    elif due > 0:
        # In cents, so no money pattern takes it for a balance. Only
        # repeats_the_old_bill reads it.
        lines.append(f"{UNCONFIRMED_CENTS} {round(due * 100)}")
    return "\n".join(lines)


async def _read_with_vision(file_bytes: bytes, filename: str, fallback: str = "") -> str:
    """The vision model's reading of a document, or `fallback` if it cannot."""
    return await _read_files_with_vision([(file_bytes, filename)], fallback)


async def _read_files_with_vision(files: List[tuple], fallback: str = "") -> str:
    """One reading of several files, which are the pages of one bill."""
    # TESTING keeps tests off the network.
    if os.getenv("TESTING"):
        return fallback
    try:
        from engine.vision_extractor import VisionExtractor
        extracted = await VisionExtractor().extract_bill_multi(files)
        return vision_reading_as_text(extracted) or fallback
    except Exception as e:
        print(f"Warning: vision model could not read the revised bill ({e}).")
        return fallback


async def read_attachment(
    file_bytes: bytes,
    filename: str = "revised_bill.pdf",
    media_type: Optional[str] = None,
) -> str:
    """Returns the text of an attached bill, whatever shape it arrived in.

    A PDF with a text layer is read directly. A scanned PDF, and an image
    of any kind, go to the vision model -- which has always been able to
    read both; `process_file_to_images` sends anything that is not a PDF
    straight through as an image, and that is how an uploaded photo of a
    bill is read in the first place.

    Called `read_pdf` until 2026-12-23, when the inbound poller started
    accepting image attachments. It had in fact handled an image before
    then, but only by accident: pypdf threw, the text came back empty, and
    the vision fallback picked it up. Relying on an exception for the
    normal path of a supported format is how a format stays
    half-supported, so the branch is now explicit.
    """
    if not _looks_like_pdf(file_bytes, filename, media_type):
        return await _read_with_vision(file_bytes, filename)

    try:
        reader = pypdf.PdfReader(io.BytesIO(file_bytes))
        text = "\n".join((page.extract_text() or "") for page in reader.pages).strip()
    except Exception:
        text = ""
    if len(text) >= MIN_TEXT_LAYER_CHARS:
        return text

    # Scanned PDF: no usable text layer.
    return await _read_with_vision(file_bytes, filename, fallback=text)


async def read_attachments(documents: List[Dict[str, Any]]) -> str:
    """The text of a bill that arrived as one file or as many.

    A billing office photographing a five-page statement sends five
    JPEGs. Only the first was ever read, in whatever order the mail
    client attached them, so the page carrying the balance was usually
    not the one we looked at. Images are therefore read together, in one
    call, as the pages of one document.
    """
    images = [
        d for d in documents if not _looks_like_pdf(d["content"], d["filename"], d.get("media_type"))
    ]
    parts: List[str] = []
    for doc in documents:
        if not any(doc is image for image in images):
            parts.append(await read_attachment(doc["content"], doc["filename"], doc.get("media_type")))
    if images:
        parts.append(await _read_files_with_vision([(d["content"], d["filename"]) for d in images]))
    return "\n".join(p for p in parts if p and p.strip())


def in_page_order(documents: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Files numbered as a sequence, in that sequence; anything else as sent.

    Phone photos are named 1001281044.jpg, 1001281045.jpg... and a mail
    client attaches them in any order it likes. Names that differ only in
    their digits are such a sequence. Names that do not are left alone,
    because the sender's order is then the only evidence there is.
    """
    names = [str(d.get("filename") or "").lower() for d in documents]
    if len({re.sub(r"\d+", "#", n) for n in names}) != 1 or not re.search(r"\d", names[0]):
        return list(documents)
    return sorted(documents, key=lambda d: [int(x) for x in re.findall(r"\d+", d["filename"])])


def combine_documents(documents: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Every page of the bill as the one file the fee releases.

    The negotiation stores a single document. Storing only the first page
    of five would sell the customer a fifth of their bill. One file is
    kept exactly as it came.
    """
    if not documents:
        return None
    if len(documents) == 1:
        return documents[0]
    from PIL import Image, ImageOps

    writer = pypdf.PdfWriter()
    for doc in in_page_order(documents):
        try:
            if _looks_like_pdf(doc["content"], doc["filename"], doc.get("media_type")):
                pdf = doc["content"]
            else:
                # Phones record rotation in EXIF, which a PDF ignores.
                image = ImageOps.exif_transpose(Image.open(io.BytesIO(doc["content"]))).convert("RGB")
                buffer = io.BytesIO()
                image.save(buffer, format="PDF", resolution=150.0)
                pdf = buffer.getvalue()
            pages = list(pypdf.PdfReader(io.BytesIO(pdf)).pages)
            for page in pages:
                writer.add_page(page)
        except Exception as exc:
            print(f"[REVISED-BILL] could not add {doc.get('filename')} to the combined bill ({exc})", flush=True)
    if not writer.pages:
        return documents[0]
    out = io.BytesIO()
    writer.write(out)
    return {"filename": "revised_bill.pdf", "content": out.getvalue(), "media_type": "application/pdf", "kind": "pdf"}


def save_pdf(negotiation_id: str, pdf_bytes: bytes, base_dir: Optional[str] = None) -> str:
    """Stores the revised bill PDF on disk and returns its path."""
    data_dir = os.getenv("ENGINE_DATA_DIR") or os.path.join(os.path.dirname(os.path.dirname(__file__)), "data")
    folder = base_dir or os.path.join(data_dir, "revised_bills")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{negotiation_id}.pdf")
    with open(path, "wb") as f:
        f.write(pdf_bytes)
    return path
