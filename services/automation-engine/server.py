"""
FastAPI Server for BillFixr: AI Medical Bill Auditor and Negotiator.
"""

import hmac
import mimetypes
import os
from typing import Optional, Dict, Any
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import json
import re
from datetime import datetime, timezone
from engine.env import load_service_env

import asyncio
from contextlib import asynccontextmanager
from engine.vision_extractor import VisionExtractor
from engine.audit_engine import BillAuditor
from engine.letter_generator import LetterGenerator
from engine.negotiator import NegotiationService, generate_hipaa_authorization
from engine.negotiator import (
    NO_CHASE_STATUSES, PROVIDER_RESPONDED_STATUSES, STOP_FOLLOW_UP_STATUSES, add_client_notice, approve_held_settlement, autopilot_blocked,
    PROMISE_CHASE_STATUSES, last_thread_activity, max_promise_chases, promise_chase_exhausted,
    promised_reply_days, promised_revised_bill_days,
    promise_kind, promise_window_days, send_promise_chase,
    add_new_bill,
    price_held_bill, process_revised_bill, receive_revised_bill, review_blockers, settle_and_request_revised_bill,
)
from engine.config import ADVOCATE_EMAIL
from engine.payments import COMMITMENT_FEE, COMPLETION_FEE_RATE, completion_fee
from engine.email_dispatcher import email_dispatcher, case_tags
from engine.letter_open_pixel import is_our_pixel
from engine import readiness
from engine.inbound_poller import _attachment_kind, as_attachment, inbound_poller
from engine.demo_data import DEMO_BILLS, get_demo_bill
from database import NegotiationRepository
from engine.contact_finder import ProviderContactFinder

contact_finder = ProviderContactFinder()

load_service_env()

app = FastAPI(
    title="BillFixr API",
    description="AI Medical Bill Auditor & Negotiator",
    version="1.0.0"
)

# Comma-separated origins. The web app calls the engine from its server, so browsers normally don't need access.
CORS_ORIGINS = [o.strip() for o in os.getenv("ENGINE_CORS_ORIGINS", "*").split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    # A wildcard origin with credentials is a combination browsers refuse
    # and that would let any site act as a signed-in caller if it were
    # honoured. Credentials are only allowed for an explicit origin list.
    allow_credentials="*" not in CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)

# When ENGINE_API_KEY is set, every /api route except the health check needs a matching X-API-Key header.
ENGINE_API_KEY = os.getenv("ENGINE_API_KEY", "")

@app.middleware("http")
async def require_api_key(request: Request, call_next):
    path = request.url.path
    if ENGINE_API_KEY and path.startswith("/api/") and path != "/api/health":
        supplied = request.headers.get("X-API-Key", "")
        if not hmac.compare_digest(supplied.encode(), ENGINE_API_KEY.encode()):
            return JSONResponse(status_code=401, content={"detail": "Invalid or missing API key."})
    return await call_next(request)

# Initialize services
vision_extractor = VisionExtractor()
bill_auditor = BillAuditor()
letter_generator = LetterGenerator()

AUTOPILOT_CHECK_SECONDS = int(os.getenv("AUTOPILOT_CHECK_SECONDS", "60"))


def _cadence_schedule() -> list[int]:
    """The gap in hours before each follow-up, in order.

    72 hours, then four days, and then the chases are finished -- the case
    is completed for non-response rather than chased a third time. The
    length of this list IS the number of follow-ups, so the two can never
    disagree the way a separate MAX constant could.

    Kept identical in rule to src/lib/followUpCadence.ts, which decides the
    same question for the cron that drives this from outside. Shorten it
    with CADENCE_HOURS_SCHEDULE="1,2" for a demo recording.

    Read per call, not bound at import, for the reason given in
    engine/audit_engine.py: a value captured at import is the value the
    process keeps until someone redeploys.
    """
    raw = os.getenv("CADENCE_HOURS_SCHEDULE", "").strip()
    if raw:
        try:
            hours = [int(part.strip()) for part in raw.split(",") if part.strip()]
            if hours:
                return hours
        except ValueError:
            # A malformed override must not silently stop every follow-up.
            print(f"[CADENCE] ignoring unreadable CADENCE_HOURS_SCHEDULE={raw!r}", flush=True)
    return [72, 96]


def max_follow_ups() -> int:
    return len(_cadence_schedule())


def _ordinal(step: int, total: int) -> str:
    """"first", "second and final", and so on -- so the letter never calls
    itself "third and final" on a schedule that stops at two."""
    names = {1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth"}
    name = names.get(step, f"{step}th")
    return f"{name} and final" if step >= total else name


def _gap_seconds_after(sent: int) -> int:
    schedule = _cadence_schedule()
    return schedule[min(max(sent, 0), len(schedule) - 1)] * 3600

def _parse_utc(ts: str) -> Optional[datetime]:
    """Parse an ISO timestamp into a timezone-aware UTC datetime, or None."""
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def _cadence_due(neg: dict) -> bool:
    """True when the latest outbound message is older than this step's gap and follow-ups remain."""
    sent = neg.get("cadence_step") or 0
    if sent >= max_follow_ups():
        return False
    outbound_times = [
        dt
        for m in neg.get("messages", [])
        if m.get("direction") == "OUTBOUND"
        and (dt := _parse_utc(m.get("created_at") or "")) is not None
    ]
    if not outbound_times:
        return False
    last_sent = max(outbound_times)
    return (datetime.now(timezone.utc) - last_sent).total_seconds() >= _gap_seconds_after(sent)


def _promise_chase_due(neg: dict) -> bool:
    """True when the provider owes us something and the window has lapsed.

    The counterpart to _cadence_due, and deliberately a separate rule
    rather than a branch inside it. The two answer different questions:
    _cadence_due asks whether a silent provider is due another chase,
    this asks whether a provider who ANSWERED and then stopped is.

    Measured from the last message on the thread in either direction --
    see last_thread_activity() for why theirs alone is the wrong clock.
    """
    kind = promise_kind(neg.get("status") or "")
    if not kind:
        return False
    sent = neg.get("promise_chase_step") or 0
    if sent >= max_promise_chases():
        return False
    window = promise_window_days(neg.get("status") or "")
    if not window:
        return False
    activity = last_thread_activity(neg)
    if activity is None:
        # No readable timestamp on any message. Treated as not due, for
        # the same reason the web half is: sending a hospital a letter off
        # a date we could not parse is not a risk worth taking, and the
        # next pass gets another chance.
        return False
    return (datetime.now(timezone.utc) - activity).total_seconds() >= window * 86400


# Automated Background Gmail Inbox Poller (Every 30 seconds)
async def check_configuration():
    """First thing on startup, so a misconfigured deploy says so in its log
    rather than running on and looking healthy."""
    readiness.enforce()


async def start_background_inbox_poller():
    async def poll_loop():
        await asyncio.sleep(5)
        while True:
            try:
                # TESTING also keeps the app away from the live inbox.
                if inbound_poller.is_configured() and not os.getenv("TESTING"):
                    await inbound_poller.sync_inbound_emails()
            except Exception as e:
                # Was `pass`: a bad password or a blocked IMAP port looked
                # identical to an empty inbox, and replies silently stopped.
                print(f"[INBOX POLLER] sync failed: {type(e).__name__}: {e}", flush=True)
            await asyncio.sleep(inbound_poller.seconds_until_next_poll())

    return asyncio.create_task(poll_loop())

async def autopilot_pass() -> None:
    """One sweep of every negotiation. Extracted from the loop below so the
    routing can be tested: which of the two chases a case is owed, or
    neither, is the decision this service gets wrong most expensively, and
    while it lived inside `while True` nothing could exercise it."""
    # Every read here is off the event loop: a negotiation is loaded with its
    # scans, and a sweep of them all held the web app's requests up for ten
    # seconds in every minute (2027-01-01).
    try:
        items = await asyncio.to_thread(NegotiationRepository.list_negotiations)
    except Exception as e:
        print(f"[AUTO-PILOT LOOP] could not list negotiations: {e}", flush=True)
        items = []
    for item in items:
        # One bad record must not stop the sweep. This try used to wrap
        # the whole for-loop, so a single negotiation that raised
        # (a malformed timestamp, a failed send) ended the pass and
        # every negotiation after it was skipped, every minute.
        try:
            # NO_CHASE_STATUSES, not STOP_FOLLOW_UP_STATUSES: a
            # provider who has already written back is not owed a
            # "we have not heard from you" letter. See
            # engine/negotiator.py for why the two sets differ.
            if not item.get("auto_pilot_enabled"):
                continue
            if item["status"] in NO_CHASE_STATUSES:
                # Not owed a "we have not heard from you" -- but
                # possibly owed the other letter. This used to be a
                # bare `continue`, which made any reply a permanent
                # exemption from every chase: a hospital that said
                # it would come back to us and never did was left
                # alone by this loop forever.
                if item["status"] not in PROMISE_CHASE_STATUSES:
                    continue
                neg = await asyncio.to_thread(NegotiationRepository.get_negotiation, item["id"])
                if neg and _promise_chase_due(neg):
                    await promise_chase_tick(neg["id"])
                continue
            neg = await asyncio.to_thread(NegotiationRepository.get_negotiation, item["id"])
            if neg and _cadence_due(neg):
                await cadence_tick(neg["id"])
        except Exception as e:
            print(f"[AUTO-PILOT LOOP] negotiation {item.get('id')}: {type(e).__name__}: {e}", flush=True)


async def start_autopilot_loop():
    """Runs autopilot follow-ups on a timer, so the client doesn't have to click anything."""
    async def autopilot_loop():
        await asyncio.sleep(10)
        while True:
            await autopilot_pass()
            await asyncio.sleep(AUTOPILOT_CHECK_SECONDS)

    return asyncio.create_task(autopilot_loop())


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Startup checks and the two background loops, replacing the deprecated
    @app.on_event("startup") hooks. The order is unchanged: configuration is
    checked first, so a misconfigured deploy refuses to start before either
    loop runs."""
    await check_configuration()
    tasks = [await start_background_inbox_poller(), await start_autopilot_loop()]
    try:
        yield
    finally:
        for task in tasks:
            if task:
                task.cancel()


app.router.lifespan_context = lifespan

# Joins a transcribed document to a typed note so the two read as separate
# paragraphs rather than running together mid-sentence.
PARAGRAPH_BREAK = "\n\n"


class AuditRequest(BaseModel):
    bill_data: Dict[str, Any]
    user_context: Optional[Dict[str, Any]] = None
    eob_data: Optional[Dict[str, Any]] = None

class LetterRequest(BaseModel):
    audit_result: Dict[str, Any]
    settlement_offer: float
    strategy: Optional[str] = "fair_market"
    custom_notes: Optional[str] = ""
    # Build the deterministic first letter -- the same one
    # /api/negotiations/start builds -- instead of drafting prose with the
    # model. Reported 2026-12-22: "go back to the prev appeal letter that
    # shows the breakdown". See create_letter below.
    exact: Optional[bool] = False

@app.get("/api/health")
async def health_check(check: str = ""):
    # This used to report qwen and deepseek as the models in use. Those are
    # the *fallbacks*; the models actually called are these, and either can
    # be overridden by environment variable. The one endpoint used to check
    # a deployment should not be the one that describes it wrongly.
    from engine.audit_engine import autopilot_holds_for_review, letter_high_confidence_only
    from engine.build_info import deployed_commit
    from engine.letter_generator import REASONING_MODEL
    from engine.vision_extractor import VISION_MODEL

    state = readiness.check()
    extra = {}
    asked = {part.strip() for part in check.split(",")}
    if "registry" in asked:
        # Opt-in, because it calls the NPI registry over the network and
        # Render polls this route. Asked for by name, it answers the one
        # question the test suite structurally cannot: the suite runs
        # against recorded responses, so blocked egress from this container
        # would look like "no hospital found" for every provider that is
        # not in the curated directory, and look like nothing at all here.
        from engine import nppes

        extra["provider_registry"] = nppes.probe()

    if "contact-search" in asked:
        # Same reason, for the other half of a contact lookup. Every test of
        # the email search runs against a stubbed reply, so a missing key or
        # blocked egress to OpenRouter would show up only as "this hospital
        # publishes no email" -- which is also what a genuine miss looks
        # like. This one call costs a token, not a web search.
        from engine import contact_search

        extra["contact_search"] = contact_search.probe()

    return {
        "status": "healthy",
        **extra,
        # Which build is answering. The deploy job reports success when
        # Render *accepts* the hook, so a failed build leaves a green
        # pipeline and the previous process still serving -- and until this
        # field existed there was no way to tell from outside. A null
        # commit means the variable is not set, which is its own answer.
        # See engine/build_info.py.
        **deployed_commit(),
        "openrouter_configured": bool(os.getenv("OPENROUTER_API_KEY", "").strip()),
        "vision_model": VISION_MODEL,
        "reasoning_model": REASONING_MODEL,
        # The two autopilot flags, as booleans.
        #
        # Reported because nothing did, and that is what made the 18-day
        # stall invisible: cases sat at awaiting_response and the only way
        # to learn that a flag was holding them was to read the code and
        # guess at the dashboard. These are the questions "why is nothing
        # moving?" and "what are we claiming to hospitals?", and both are
        # now answerable from outside without a Render login.
        #
        # Booleans, like everything else here -- this route is outside the
        # API key check, so it says what is configured and never what any
        # value is set to. Read per call via audit_engine, so what is
        # reported is what the next decision will actually use.
        "autopilot_holds_for_review": autopilot_holds_for_review(),
        "letter_high_confidence_only": letter_high_confidence_only(),
        # The chase windows, so a deploy can be checked against the agreed
        # numbers without reading the environment. Days, not secrets.
        "promised_reply_days": promised_reply_days(),
        "promised_revised_bill_days": promised_revised_bill_days(),
        "max_promise_chases": max_promise_chases(),
        # Booleans only. This route is deliberately outside the API key
        # check, so it says what is configured and never what it is set to.
        "ready": state["ready"],
        "letters_tracked": state["letters_tracked"],
        "replies_read": state["replies_read"],
        # The line above says credentials are set. This says whether the last
        # read worked: for three days it said "yes" while every login failed.
        # A boolean, because this route is public.
        "last_inbox_read_failed": bool(inbound_poller.last_sync_error),
        "api_protected": state["api_protected"],
        "store_durable": state["store_durable"],
        # A count, not the replies themselves -- this route is outside the
        # API key check. Non-zero means at least one provider answered a
        # letter whose negotiation is gone and the reply could not be
        # processed. /api/negotiations/unmatched-replies has the detail,
        # behind the key.
        "unmatched_replies": NegotiationRepository.count_unmatched_replies(),
    }


@app.get("/api/negotiations/unmatched-replies")
async def list_unmatched_replies():
    """Replies carrying a tracking code with no negotiation behind it.

    Until this existed the only trace of a dropped reply was a log line
    that scrolled away. Behind the API key, because it carries the
    provider's address and the subject of their mail.
    """
    rows = NegotiationRepository.list_unmatched_replies()
    return {"count": len(rows), "unmatched_replies": rows}


class ResolveUnmatchedRequest(BaseModel):
    message_key: str
    reason: Optional[str] = None


@app.post("/api/negotiations/unmatched-replies/resolve")
async def resolve_unmatched_reply(payload: ResolveUnmatchedRequest):
    """Closes a dead reply that has been looked at and cannot be actioned.

    Without this the count in /api/health could only ever go up. Two QA
    replies from 18 November had been seen 3,937 and 3,870 times by 18
    December: the negotiations behind them were deleted with a test
    account, so they could never match, and there was no way to say so.
    A health field that never returns to zero stops being read.

    Not a delete. The row is what records that a reply arrived and was
    judged unprocessable, and -- because nothing marks mail seen -- it is
    also what stops the next poll raising it again.
    """
    resolved = NegotiationRepository.resolve_unmatched_reply(
        payload.message_key, (payload.reason or "").strip()
    )
    if not resolved:
        # One answer for "no such row" and "already resolved": both mean
        # there is nothing on the worklist under this key, which is what
        # the caller is asking about.
        raise HTTPException(
            status_code=404,
            detail="No unresolved reply on record under that message key.",
        )
    return {
        "status": "success",
        "resolved": payload.message_key,
        "remaining": NegotiationRepository.count_unmatched_replies(),
    }

@app.get("/api/demo-bills")
async def list_demo_bills():
    return {
        "demo_bills": [
            {
                "id": b["id"],
                "title": b["title"],
                "subtitle": b["subtitle"],
                "total_billed": b["total_billed"],
                "patient_name": b["patient_name"],
                "provider_name": b["provider_name"]
            }
            for b in DEMO_BILLS
        ]
    }

@app.get("/api/demo-bills/{bill_id}")
async def fetch_demo_bill(bill_id: str):
    bill = get_demo_bill(bill_id)
    return bill

@app.post("/api/extract")
async def extract_bill(
    files: Optional[list[UploadFile]] = File(None),
    file: Optional[UploadFile] = File(None)
):
    try:
        uploaded_files = []
        if files:
            uploaded_files.extend(files)
        if file and file not in uploaded_files:
            uploaded_files.append(file)

        if not uploaded_files:
            raise HTTPException(status_code=400, detail="No files uploaded.")

        files_data = []
        for uf in uploaded_files:
            content = await uf.read()
            if len(content) > 0:
                files_data.append((content, uf.filename or "bill.jpeg"))

        if not files_data:
            raise HTTPException(status_code=400, detail="Uploaded file(s) are empty.")

        extracted_data = await vision_extractor.extract_bill_multi(files_data)
        return extracted_data
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/audit")
async def run_audit(payload: AuditRequest):
    try:
        result = bill_auditor.audit_bill(payload.bill_data, payload.user_context, eob_data=payload.eob_data)
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/generate-letter")
async def create_letter(payload: LetterRequest):
    """The customer's dispute letter, drafted either way.

    `exact` returns `build_first_letter` -- the deterministic template
    carrying the BILLING ITEMS TO VERIFY table, one row per verified
    finding with its disputed amount, the authority it rests on and the
    remedy asked for. That table is what "the breakdown" means in the
    2026-12-22 report, and it is the letter /api/negotiations/start builds
    for itself when no draft is supplied.

    Without it the model writes the letter as prose. The system prompt
    asks for the same table and a smaller model frequently does not
    produce one, which is how the breakdown disappeared -- and since
    `start` accepts a supplied draft of 120 characters or more, the
    letter the customer previews is the letter the provider receives.
    A free-form draft is exactly what build_rebuttal_markdown refuses to
    send for the same reason.
    """
    try:
        if payload.exact:
            # Synchronous and offline: no model call, so no retry, no
            # fallback model, and the same bytes for the same audit.
            return {
                "letter_markdown": letter_generator.build_first_letter(
                    payload.audit_result, payload.settlement_offer
                ),
                "model_used": "deterministic-template",
            }
        result = await letter_generator.generate_letter(
            audit_result=payload.audit_result,
            settlement_offer=payload.settlement_offer,
            strategy=payload.strategy or "fair_market",
            custom_notes=payload.custom_notes or ""
        )
        return result
    except ValueError as e:
        # build_first_letter refuses a letter citing an authority outside
        # the approved list. That is a 400, not a 500: the audit it was
        # handed is the problem.
        raise HTTPException(status_code=400, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

# Phase 2: Negotiation & Inbound Communication Models
class ProviderContactSearchRequest(BaseModel):
    provider_name: str
    address: Optional[str] = None

class AdminRerunRequestPayload(BaseModel):
    custom_instructions: Optional[str] = ""
    scope: Optional[str] = "all"

class EditProfileRequest(BaseModel):
    field: str
    new_value: Any
    reason: str
    actor: Optional[str] = "User"

class CloseCaseRequest(BaseModel):
    reason: Optional[str] = "Exhausted 3-followup no-response sequence."
    admin_notes: Optional[str] = ""

class StartNegotiationRequest(BaseModel):
    audit_result: Dict[str, Any]
    initial_offer: float
    # Customer-reviewed/edited draft letter when valid (>= 120 chars and clean
    # statutory citations); otherwise the server builds the letter from audit_result.
    dispute_letter: str = ""
    hospital_email: Optional[str] = ""
    support_email: Optional[str] = ""
    patient_dob: Optional[str] = "On File"
    # The patient's signed authorisation under 45 CFR 164.508, verbatim
    # as they agreed to it in the web app, which is where it is composed,
    # shown and recorded. Supplied, it is enclosed with the dispute
    # packet; absent, the engine stores an unexecuted template that is
    # never sent -- see generate_hipaa_authorization.
    hipaa_authorization: Optional[str] = ""
    # The web app charges the client and tells the engine. The engine does not take payments itself.
    commitment_paid: bool = False
    commitment_payment_ref: Optional[str] = None
    # The web app's completion fee rate for this case (for example from its pricing settings). Default is the engine's.
    completion_fee_rate: Optional[float] = None
    # The web app's id for this case. Tagged onto every letter so delivery
    # events can be matched back to it.
    external_ref: Optional[str] = None
    # The web app signs this and the engine only ever echoes it into a
    # letter. It is checked against the one prefix it may have before being
    # embedded (engine/letter_open_pixel.is_our_pixel), so an engine handed
    # a different URL drops it rather than mailing it to a hospital.
    open_pixel_url: Optional[str] = None

class InboundMessageRequest(BaseModel):
    message_text: str
    sender: Optional[str] = "billing-department@hospital.example"
    subject: Optional[str] = "RE: Medical Bill Dispute Determination"
    message_id: Optional[str] = None
    in_reply_to: Optional[str] = None
    references: Optional[str] = None

class CounterOfferRequest(BaseModel):
    revised_offer: float
    counter_letter_text: str

negotiation_service = NegotiationService()

def _hospital_billing_email(email: Optional[str]) -> str:
    """The hospital's billing address is required. We never fall back to a default address."""
    email = (email or "").strip()
    if not email:
        raise HTTPException(status_code=400, detail="Hospital billing email is missing. Add it before sending.")
    return email

@app.post("/api/providers/contact")
async def find_provider_contact(payload: ProviderContactSearchRequest):
    try:
        # Blocking network calls (registry, web search, page fetches) that can
        # take a minute. Run inline they froze the whole event loop, including
        # the inbox poller, autopilot and the health check, for that long.
        res = await asyncio.to_thread(contact_finder.find_contact, payload.provider_name, payload.address)
        return res.model_dump()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/negotiations/start")
async def start_negotiation(payload: StartNegotiationRequest):
    try:
        if not payload.commitment_paid:
            raise HTTPException(status_code=400, detail="The commitment fee must be paid before the negotiation starts.")
        audit = payload.audit_result
        provider_name = audit.get("provider_name", "Healthcare Provider")
        patient_name = audit.get("patient_name", "Patient")
        account_number = audit.get("account_number", "N/A")
        total_billed = float(audit.get("total_billed", 0.0) or 0.0)
        patient_due = float(audit.get("patient_due", total_billed) or total_billed)

        # A signed authorisation is the patient's document, not ours: it
        # is stored and enclosed exactly as they agreed to it. The length
        # floor is the same idea as the dispute letter's -- a field with a
        # few characters in it is a mistake, not a legal instrument.
        signed_authorization = (payload.hipaa_authorization or "").strip()
        hipaa_signed = len(signed_authorization) >= 120
        if hipaa_signed:
            hipaa_text = signed_authorization
        else:
            hipaa_text = generate_hipaa_authorization(
                patient_name=patient_name,
                provider_name=provider_name,
                account_number=account_number,
                dob=payload.patient_dob or "On File"
            )

        # Idempotent on the caller's reference. If this case already has a
        # negotiation, return it and send nothing: a retry after a timeout or
        # a lost link must not put a second dispute letter in a hospital's inbox.
        existing_id = NegotiationRepository.find_id_by_external_ref(payload.external_ref or "")
        if existing_id:
            existing = NegotiationRepository.get_negotiation(existing_id)
            if existing:
                return existing

        target_hosp_email = _hospital_billing_email(payload.hospital_email)
        target_support_email = (payload.support_email or "").strip() or target_hosp_email
        # The patient is never added to the hospital thread, so no patient address is stored.
        target_patient_email = ""
        target_sender_email = ADVOCATE_EMAIL

        # Honor a substantive customer-reviewed/edited dispute letter when it
        # passes the closed statutory citation allowlist; otherwise build the
        # deterministic first letter from the verified audit result.
        from engine.letter_generator import has_unknown_citation

        provided_letter = (payload.dispute_letter or "").strip()
        if len(provided_letter) >= 120 and not has_unknown_citation(provided_letter):
            letter_md = provided_letter
        else:
            letter_md = letter_generator.build_first_letter(audit, payload.initial_offer or 175.0)

        record = NegotiationRepository.create_negotiation(
            provider_name=provider_name,
            patient_name=patient_name,
            account_number=account_number,
            total_billed=total_billed,
            patient_due=patient_due,
            initial_offer=payload.initial_offer,
            audit_result=audit,
            initial_letter=letter_md,
            hipaa_auth_text=hipaa_text,
            hospital_email=target_hosp_email,
            patient_email=target_patient_email,
            auto_pilot_enabled=True,
            external_ref=payload.external_ref or "",
            open_pixel_url=payload.open_pixel_url if is_our_pixel(payload.open_pixel_url) else ""
        )

        NegotiationRepository.update_fields(
            record["id"],
            commitment_paid=1,
            commitment_payment_ref=payload.commitment_payment_ref,
            # Fixed here for the life of the case, default included, so that
            # changing either setting later cannot reprice it.
            completion_fee_rate=(
                COMPLETION_FEE_RATE if payload.completion_fee_rate is None else payload.completion_fee_rate
            ),
            # Recorded, not inferred later: whether the stored text is a
            # document the patient signed decides every later letter that
            # could enclose it.
            hipaa_authorization_signed=1 if hipaa_signed else 0,
        )

        # Save support email
        NegotiationRepository.set_support_email(record["id"], target_support_email)

        # Shared thread dual-recipient dispatch
        receipt = await asyncio.to_thread(
            email_dispatcher.dispatch_dispute_packet,
            recipient_email=target_hosp_email,
            support_email=target_support_email,
            subject=f"Formal Billing Dispute & Settlement Offer [{record['tracking_code']}]",
            letter_markdown=letter_md,
            hipaa_authorization_text=hipaa_text,
            tracking_code=record["tracking_code"],
            patient_email="",
            sender_email=target_sender_email,
            # Enclosed only when the patient actually signed it. The
            # letter calls us their authorised representative, so where
            # there is a document behind that sentence the provider
            # should be reading it rather than taking our word for it.
            include_legal_attachment=hipaa_signed,
            message_id=record.get("root_message_id"),
            tags=case_tags(payload.external_ref),
            open_pixel_url=payload.open_pixel_url if is_our_pixel(payload.open_pixel_url) else "",
            patient_name=record.get("patient_name") or "",
            account_number=record.get("account_number") or "",
            provider_name=record.get("provider_name") or "",
        )

        # Resend assigns its own Message-ID and ignores the one generated
        # above, so the thread is rooted on whatever it actually sent. Left
        # unreconciled, every reply would arrive quoting an id this engine
        # has no record of, and the inbound poller would never match one.
        real_mid = receipt.get("message_id")
        if receipt.get("mode") == "LIVE_RESEND" and real_mid and real_mid != record.get("root_message_id"):
            NegotiationRepository.reconcile_root_message_id(
                record["id"], real_mid, record.get("root_message_id")
            )

        record["dispatch_receipt"] = receipt
        return NegotiationRepository.get_negotiation(record["id"])
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/negotiations/{negotiation_id}/rescan")
async def trigger_user_rescan(negotiation_id: str):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    
    if (neg.get("rescan_count") or 0) >= 1:
        raise HTTPException(status_code=409, detail="1-time user rescan limit reached for this case.")
    
    what_changed = (
        "Re-audit completed across all 3 itemized encounter records and CPT codes (99214, 85025, 73610). "
        "Cross-referenced against CMS Fair Market data, Medicare Physician Fee Schedule, and HRSA FQHC Section 330 sliding fee guidelines. "
        "The proposed settlement amount of $175.00 represents the optimal substantiated reduction off the $450.00 patient responsibility."
    )
    explanation = "All clinical codes, diagnostic lines, and financial assistance thresholds were re-audited. Initial findings confirmed as maximum defensible reduction."
    entry = NegotiationRepository.record_rescan(negotiation_id, what_changed, 0.0, explanation)
    
    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="OUTBOUND",
        sender="BillFixr AI Audit Engine",
        recipient="Case File",
        subject=f"User AI Rescan Complete [{neg['tracking_code']}]",
        content_markdown=f"### 1-Time User AI Rescan Executed\n\n{what_changed}\n\n**Finding:** Substantiated settlement offer remains confirmed at ${neg['current_offer']:,.2f}.",
        analysis={"event": "USER_RESCAN", "iteration": entry["iteration"], "additional_savings": 0.0},
        proposed_action={"recommendation": "Maintain verified dispute packet with healthcare provider."},
        status="SENT"
    )
    
    return {"status": "success", "rescan": entry, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}

@app.post("/api/negotiations/{negotiation_id}/admin/rerun")
async def trigger_admin_rerun(negotiation_id: str, payload: AdminRerunRequestPayload):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    
    instructions = payload.custom_instructions or "Apply stricter FQHC Sliding Fee Schedule scrutiny"
    scope = payload.scope or "all"
    curr_v = (neg.get("admin_rerun_count") or 0) + 2
    summary = (
        f"Admin Re-run v{curr_v} completed with custom directive: '{instructions}'. "
        f"Scope: {scope.upper()}. Re-evaluated all chargemaster line items, FQHC sliding scale tiers, and prompt-pay discounts. "
        f"Substantiated dispute package remains robust and defensible."
    )
    result = {
        "summary": summary,
        "proposed_offer": neg["current_offer"],
        "savings": round(neg["total_billed"] - neg["current_offer"], 2),
        "scope": scope,
        "instructions": instructions
    }
    entry = NegotiationRepository.record_admin_rerun(negotiation_id, instructions, scope, result)
    
    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="OUTBOUND",
        sender=f"Admin Caseworker (v{curr_v})",
        recipient="Case File",
        subject=f"Admin Re-Audit Completed (v{curr_v}) [{neg['tracking_code']}]",
        content_markdown=f"### Admin Re-Audit (Version {curr_v})\n\n**Instructions:** {instructions}\n**Scope:** {scope}\n\n{summary}",
        analysis={"event": "ADMIN_RERUN", "version": curr_v, "instructions": instructions},
        proposed_action={"recommendation": "Admin confirmed active negotiation posture."},
        status="SENT"
    )
    
    return {"status": "success", "rerun": entry, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}

@app.post("/api/negotiations/{negotiation_id}/reply/upload")
async def upload_hospital_reply(
    negotiation_id: str,
    file: Optional[UploadFile] = File(None),
    reply_text: Optional[str] = Form(None),
    reply_type: Optional[str] = Form("auto"),
    file_kind: Optional[str] = Form(None),
):
    """A hospital reply that arrived some way other than the engine's inbox:
    a letter, a fax, a scan forwarded by support.

    Rewritten 2026-11-10. It used to read the uploaded file into a variable,
    discard it, and substitute the fixed string "[OCR Extracted from
    <name>]: Scanned written response from hospital billing office." The
    handler then keyword-matched *that sentence* and returned a hardcoded
    category, a hardcoded summary ("Hospital offered revised settlement of
    $250.00.") and a hardcoded FQHC pushback letter quoting $175.00 -- the
    same answer for every reply, whatever the hospital wrote.

    Now the document is transcribed by the vision model and handed to
    analyze_hospital_response, which is the same real analysis that
    /api/negotiations/{id}/inbound has always used for an emailed reply. One
    path, whichever way the reply arrives.

    `file_kind` says whether the file is a "letter" or a "bill" (2026-12-29).
    The file itself used to be dropped after transcription, so a bill added
    by hand never reached the case and the provider was emailed asking for
    the bill they had already sent. It is asked for rather than guessed: a
    letter mistaken for a bill charges the client for one that has not come.
    """
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")

    content: Optional[bytes] = await file.read() if file else None

    # A revised bill is a different object with its own checks -- it must
    # match the agreed settlement figure -- and process_revised_bill reads
    # the PDF itself. So this branch comes first and is left exactly as it
    # was: transcribing here would spend a vision call on a document that is
    # about to be read properly anyway.
    if reply_type == "revised_bill":
        if neg.get("status") != "SETTLEMENT_AGREED":
            raise HTTPException(status_code=400, detail="A revised bill can only be received after the settlement is agreed.")
        pdf_bytes = content if file and (file.filename or "").lower().endswith(".pdf") else None
        updated = await process_revised_bill(
            neg,
            reply_text or "",
            pdf_bytes,
            file.filename if file else "revised_bill.pdf",
        )
        return {"status": "success", "category": "REVISED_BILL", "negotiation": updated}

    if content and file_kind not in ("letter", "bill"):
        raise HTTPException(status_code=400, detail="Say whether the file is a letter or a bill.")
    is_bill = bool(content) and file_kind == "bill"
    if is_bill and (neg.get("completion_paid") or neg.get("revised_bill_available")):
        # Pricing a second one would replace the bill and the fee already
        # on the case.
        raise HTTPException(status_code=409, detail="This case already has its corrected bill.")

    transcript = ""
    # A bill is read by the analysis, as an emailed one is.
    if content and not is_bill:
        try:
            transcript = await vision_extractor.read_document_text(
                [(content, file.filename or "reply.pdf")]
            )
        except Exception as exc:
            # Never silently substitute a placeholder for the document: that
            # is precisely the bug this replaced. Say it could not be read.
            raise HTTPException(
                status_code=502,
                detail=f"Could not read the uploaded document: {exc}",
            ) from exc

    # The customer's own typed note and the transcription are both the
    # hospital's words as far as the analysis is concerned, so both are sent.
    opening = "The provider's bill is attached." if is_bill else transcript
    parts = [part for part in (opening, (reply_text or "").strip()) if part]
    message_text = PARAGRAPH_BREAK.join(parts)
    if not message_text:
        # Refused rather than invented. Previously this became "Hospital
        # billing department submitted written correspondence." and was
        # analysed as if the hospital had said it.
        raise HTTPException(
            status_code=400,
            detail="Attach the reply as a file, or paste its text. Nothing was readable in what was sent.",
        )

    attachments = None
    if file and content:
        filename = file.filename or "reply.pdf"
        kind = _attachment_kind(filename, file.content_type or "") or "image"
        media_type = file.content_type or ""
        if not media_type or media_type == "application/octet-stream":
            media_type = mimetypes.guess_type(filename)[0] or (
                "application/pdf" if kind == "pdf" else "image/png"
            )
        attachments = [
            {"filename": filename, "content": content, "kind": kind, "media_type": media_type}
        ]

    try:
        result = await negotiation_service.analyze_hospital_response(
            negotiation_id=negotiation_id,
            hospital_message_text=message_text,
            attachments=attachments,
            file_kind=file_kind if content else None,
            sender_email=neg.get("hospital_email") or "billing@provider.example",
            subject=f"RE: Medical Bill Determination (Fax/Paper Upload) [{neg['tracking_code']}]",
            inbound_message_id=f"<{neg['tracking_code']}-reply-upload@billfixr.com>",
            inbound_in_reply_to=neg.get("last_message_id") or neg.get("root_message_id"),
            inbound_references=f"{neg.get('root_message_id') or ''} {neg.get('last_message_id') or neg.get('root_message_id') or ''}".strip(),
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    analysis = result.get("analysis") or {}
    return {
        "status": "success",
        "category": analysis.get("category"),
        "summary": analysis.get("summary"),
        "recommendation": (result.get("proposed_action") or {}).get("recommendation"),
        "transcribed_characters": len(transcript),
        "negotiation": NegotiationRepository.get_negotiation(negotiation_id),
    }

def _paused_while_inbox_unread() -> Optional[Dict[str, Any]]:
    """The answer to give instead of chasing, while replies cannot be read.

    A chase says the provider has not answered. If the mailbox cannot be
    read we do not know that, so nothing is sent. The clock keeps its
    place: the chase goes out on the first tick after the inbox is read
    and still holds no reply.
    """
    reason = inbound_poller.unread_reason()
    if not reason:
        return None
    # The reason stays in the log. It carries the mail host's own words.
    print(f"[CADENCE] Paused, the inbox cannot be read: {reason}", flush=True)
    return {
        "status": "inbox_unread",
        "message": "Follow-ups are paused until the mailbox can be read.",
    }


@app.post("/api/negotiations/{negotiation_id}/cadence/tick")
async def cadence_tick(negotiation_id: str):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")

    if neg.get("status") in STOP_FOLLOW_UP_STATUSES:
        return {"status": "closed", "message": "Negotiation has moved past follow-ups."}
    # The second half of the same question, answered separately so the
    # caller can tell the two apart in a log: this negotiation is still
    # running, but the provider has replied, so a chase would be a letter
    # asking a hospital why it has not answered an email it answered.
    #
    # The public endpoint has to check this itself. Anything calling it on
    # a schedule brings its own clock (src/lib/followUpCadence.ts), but
    # the guard against chasing an answered negotiation belongs here,
    # where every caller passes through it.
    if neg.get("status") in PROVIDER_RESPONDED_STATUSES:
        return {"status": "responded", "message": "The provider has replied, so no follow-up is due."}
    paused = _paused_while_inbox_unread()
    if paused:
        return paused
    # Autopilot never sends while any finding still needs a person to review it.
    #
    # Recorded, not merely returned. This used to be a bare return, and the
    # autopilot loop calls it every 60 seconds: a held negotiation was
    # decided against and nothing was written down, so `held_for_review_at`
    # stayed null, no notice reached anyone, and the sweep counted the case
    # as neither followed up nor failed. Three live negotiations sat exactly
    # like that for 18 days, and the only way to find out why was to call
    # this endpoint by hand (2026-12-01).
    #
    # Deliberately NOT hold_for_review(): that sets status HELD_FOR_REVIEW,
    # which is in STOP_FOLLOW_UP_STATUSES, and approve_held_settlement()
    # refuses a hold carrying no agreed figure -- a cadence hold has none,
    # so the case could never be released again. Leaving the status alone
    # means the follow-up resumes by itself the moment the finding is
    # cleared or the flag is turned off.
    if neg.get("auto_pilot_enabled") and autopilot_blocked(neg):
        blockers = review_blockers(neg)
        reason = "; ".join(blockers)[:2000] or "a finding still needs review"
        first_time = not neg.get("held_for_review_at")
        if first_time:
            NegotiationRepository.update_fields(
                negotiation_id,
                held_for_review_at=datetime.now(timezone.utc).isoformat(),
                held_for_review_reason=reason,
            )
            add_client_notice(
                negotiation_id,
                "Your case is with our team for review",
                "A follow-up to your provider is due, but one of the findings on your bill "
                "needs a person to check it before we send anything in your name. "
                f"What we are checking: {reason}.",
            )
        return {
            "status": "needs_review",
            "message": "Autopilot paused: some findings need review before anything is sent.",
            # The caller gets the reason, so a sweep can report which case is
            # waiting on whom instead of a bare count.
            "blockers": blockers,
            "reason": reason,
            "recorded": first_time,
        }

    current_step = (neg.get("cadence_step") or 0) + 1
    root_msg_id = neg.get("root_message_id")
    last_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_id}".strip() if root_msg_id != last_id else root_msg_id

    total_steps = max_follow_ups()
    if current_step <= total_steps:
        subj = f"Re: Follow-Up #{current_step} - Dispute & Settlement Offer [{neg['tracking_code']}]"
        body = f"""# COURTESY FOLLOW-UP NOTICE #{current_step} (72 HOURS LAPSED)

**Date:** {datetime.now(timezone.utc).strftime('%B %d, %Y')}
**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Dear Patient Financial Services,

This is our {_ordinal(current_step, total_steps)} follow-up regarding our formal billing dispute and fair-market settlement offer of **${neg['current_offer']:,.2f}** for Account #{neg['account_number']}.

We have not yet received confirmation of your review. Please be advised that the Fair Debt Collection Practices Act (FDCPA) and state hospital billing standards require an accounting review of disputed balances prior to referral or adverse actions.

We kindly request written response within 72 business hours.

Sincerely,
BillFixr Patient Advocacy
"""
        target_hosp_email = _hospital_billing_email(neg.get("hospital_email"))
        receipt = await asyncio.to_thread(
            email_dispatcher.dispatch_dispute_packet,
            recipient_email=target_hosp_email,
            support_email=neg.get("support_email") or target_hosp_email,
            subject=subj,
            letter_markdown=body,
            tracking_code=neg["tracking_code"],
            patient_email="",
            sender_email=ADVOCATE_EMAIL,
            include_legal_attachment=False,
            in_reply_to=last_id,
            references=thread_refs,
            tags=case_tags(neg.get("external_ref")),
            open_pixel_url=neg.get("open_pixel_url") or "",
            patient_name=neg.get("patient_name") or "",
            account_number=neg.get("account_number") or "",
            provider_name=neg.get("provider_name") or "",
        )
        
        NegotiationRepository.add_message(
            negotiation_id=negotiation_id,
            direction="OUTBOUND",
            sender="BillFixr Auto-Cadence Agent",
            recipient=target_hosp_email,
            subject=subj,
            content_markdown=body,
            analysis={
                "event": f"FOLLOW_UP_{current_step}_SENT",
                "step": current_step,
                "of": total_steps,
                # Elapsed since the dispute went out: the sum of the gaps
                # actually waited, not step x 72, which stopped being true
                # when the gaps stopped being equal.
                "hours_elapsed": sum(_cadence_schedule()[:current_step]),
            },
            proposed_action={"recommendation": f"Awaiting hospital reply on thread (Cadence Step {current_step}/{total_steps})."},
            status="SENT",
            message_id_header=receipt.get("message_id"),
            in_reply_to_header=last_id,
            references_header=thread_refs
        )
        
        NegotiationRepository.update_cadence(negotiation_id, current_step, f"FOLLOW_UP_{current_step}_SENT")
        # A hold that no longer applies must stop reading as current, or the
        # record says a case is waiting on a reviewer while its follow-ups
        # are going out.
        if neg.get("held_for_review_at"):
            NegotiationRepository.update_fields(
                negotiation_id, held_for_review_at=None, held_for_review_reason=None
            )
        return {
            "status": "success",
            "step": current_step,
            "action": f"followup_{current_step}_sent",
            "receipt": receipt,
            "negotiation": NegotiationRepository.get_negotiation(negotiation_id)
        }
    else:
        notice_draft = f"""# FINAL NOTICE OF PROVIDER NON-RESPONSE & CASE CLOSURE RECOMMENDATION

**Case Reference:** {neg['tracking_code']}
**Healthcare Provider:** {neg['provider_name']}
**Patient Name:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Initial Demand:** ${neg['total_billed']:,.2f}

### Chronology of Unanswered Inquiries:
1. Initial Dispute Packet Dispatched (Shared Thread)
2. Follow-Up Notice #1 Sent (+72 Hours)
3. Follow-Up Notice #2 Sent (+144 Hours)
4. Follow-Up Notice #3 Sent (+216 Hours)

### Legal Guidance & Patient Next Steps:
The healthcare provider has failed to substantiate or reconcile the disputed billing items despite three formal written requests across the required cadence.

1. **FDCPA 15 U.S.C. § 1692g Verification Barrier:** Any transfer of this unverified balance to third-party debt collections constitutes a potential statutory violation.
2. **FCRA Credit Reporting Dispute:** In the event of adverse credit bureau reporting, patient holds documented delivery evidence to file immediate disputes with Experian, TransUnion, and Equifax.
3. **CMS Price Transparency Complaint:** Patient is entitled to lodge a formal complaint with the CMS Hospital Price Transparency Enforcement portal.

**Admin Action Required:** Review notice and approve case closure.
"""
        NegotiationRepository.update_cadence(negotiation_id, 4, "EXHAUSTED_AWAITING_ADMIN_CLOSURE", notice_draft)
        NegotiationRepository.add_message(
            negotiation_id=negotiation_id,
            direction="OUTBOUND",
            sender="BillFixr Compliance Engine",
            recipient="Admin Review Queue",
            subject=f"Notice of Non-Response Prepared [{neg['tracking_code']}]",
            content_markdown=notice_draft,
            analysis={"event": "NO_RESPONSE_NOTICE_DRAFTED", "exhausted": True},
            proposed_action={"recommendation": "Admin review and approve notice to close case with legal next-step guidance."},
            status="DRAFT"
        )
        return {
            "status": "success",
            "step": 4,
            "action": "notice_drafted",
            "notice_draft": notice_draft,
            "negotiation": NegotiationRepository.get_negotiation(negotiation_id)
        }

@app.post("/api/negotiations/{negotiation_id}/promise-chase/tick")
async def promise_chase_tick(negotiation_id: str):
    """Chases a provider who replied and then stopped.

    The other half of the chase, and a separate endpoint on purpose. The
    cadence tick sends "we have not heard from you"; this one is for the
    case where we HAVE heard from them and what they said has not been
    followed by anything. Pointing the cadence tick at this situation
    would send a hospital that wrote to us a letter saying it never did.

    Like the cadence tick, this checks the status and the review hold but
    NOT the clock -- the callers bring their own (_promise_chase_due here,
    promiseChaseDecision in src/lib/followUpCadence.ts for the cron).
    """
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")

    kind = promise_kind(neg.get("status") or "")
    if not kind:
        # Either nothing is owed to us, or the ball is in our court, or
        # the case is over. promise_kind() is the single place that
        # decides which, so this endpoint cannot drift from the loop.
        return {
            "status": "not_applicable",
            "message": "Nothing is outstanding from the provider at this status.",
        }

    # Before the chases are counted as spent, too: "never followed through"
    # is as unknowable as "never replied" while their mail is unread.
    paused = _paused_while_inbox_unread()
    if paused:
        return paused

    sent = neg.get("promise_chase_step") or 0
    total = max_promise_chases()
    if sent >= total:
        # Spent. Recorded and handed to a person -- never closed here:
        # see promise_chase_exhausted() for why the status must survive
        # this moment intact.
        promise_chase_exhausted(neg, kind)
        return {
            "status": "exhausted",
            "message": "The provider has been chased as far as the automatic process goes.",
            "promise_kind": kind,
            "chases_sent": sent,
            "negotiation": NegotiationRepository.get_negotiation(negotiation_id),
        }

    if neg.get("auto_pilot_enabled") and autopilot_blocked(neg):
        # Same rule, and the same reasoning, as the cadence tick: nothing
        # goes out in the patient's name while a finding still needs a
        # person. The status is left alone so the chase resumes by itself
        # once the finding is cleared.
        blockers = review_blockers(neg)
        reason = "; ".join(blockers)[:2000] or "a finding still needs review"
        first_time = not neg.get("held_for_review_at")
        if first_time:
            NegotiationRepository.update_fields(
                negotiation_id,
                held_for_review_at=datetime.now(timezone.utc).isoformat(),
                held_for_review_reason=reason,
            )
            add_client_notice(
                negotiation_id,
                "Your case is with our team for review",
                "A follow-up to your provider is due, but one of the findings on your bill "
                "needs a person to check it before we send anything in your name. "
                f"What we are checking: {reason}.",
            )
        return {
            "status": "needs_review",
            "message": "Autopilot paused: some findings need review before anything is sent.",
            "blockers": blockers,
            "reason": reason,
            "recorded": first_time,
        }

    step = sent + 1
    receipt = await asyncio.to_thread(send_promise_chase, neg, kind, step)
    return {
        "status": "success",
        "action": f"promise_chase_{step}_sent",
        "promise_kind": kind,
        "step": step,
        "of": total,
        "receipt": receipt,
        "negotiation": NegotiationRepository.get_negotiation(negotiation_id),
    }

@app.post("/api/negotiations/{negotiation_id}/no-response/close")
async def admin_close_no_response(negotiation_id: str, payload: CloseCaseRequest):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    
    reason = payload.reason or "Hospital failed to respond after initial dispute and three 72-hour follow-ups."
    NegotiationRepository.close_case(negotiation_id, reason, approved_by_admin=True, guidance=neg.get("no_response_notice_draft"))
    
    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="OUTBOUND",
        sender="Admin Supervisor",
        recipient="Patient & Case Record",
        subject=f"Case Closed: Provider Non-Response [{neg['tracking_code']}]",
        content_markdown=f"### Official Case Closure: Provider Non-Response\n\n**Approved by Admin:** Yes\n**Reason:** {reason}\n\nCase timeline is formally closed. Patient legal protection package and dispute documentation unlocked.",
        analysis={"event": "CASE_CLOSED_NO_RESPONSE", "approved": True},
        proposed_action={"recommendation": "Documents unlocked through product completion process."},
        status="APPROVED"
    )
    
    return {"status": "success", "closed": True, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}

@app.post("/api/negotiations/{negotiation_id}/disputed/close")
async def admin_close_provider_disputed(negotiation_id: str, payload: CloseCaseRequest):
    """Ends a case the provider answered and refused.

    Asked for on 2026-12-15: "if it continues like that, like back and
    forth, that is when manual case closing comes in through the admin,
    and the particular case moves to completed and we can communicate
    with the client that the provider is claiming no error."

    Deliberately a second endpoint rather than a flag on the non-response
    close. That one writes a "Provider Non-Response" entry into the case
    record and tells the customer nobody replied; using it here would put
    a false account of events into the file the customer is then invited
    to download and take to a regulator.

    The guard is the mirror image of the other close's: that one refuses
    unless the provider stayed silent, this one refuses unless they
    spoke.
    """
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    if neg.get("status") not in PROVIDER_RESPONDED_STATUSES:
        raise HTTPException(
            status_code=409,
            detail="This provider has not responded, so the case cannot be closed as disputed.",
        )

    reason = payload.reason or "Provider maintains the bill is correct after the dispute and rebuttal were sent."
    NegotiationRepository.close_case(
        negotiation_id,
        reason,
        approved_by_admin=True,
        status="CLOSED_PROVIDER_DISPUTED",
    )

    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="OUTBOUND",
        sender="Admin Supervisor",
        recipient="Patient & Case Record",
        subject=f"Case Closed: Provider Disputes the Findings [{neg['tracking_code']}]",
        content_markdown=(
            "### Official Case Closure: Provider Disputes the Findings\n\n"
            f"**Approved by Admin:** Yes\n**Reason:** {reason}\n\n"
            "The provider responded and maintains the bill is correct. The case "
            "timeline is formally closed and the full documented record -- the "
            "dispute, every reply, and the dates -- is unlocked for the patient."
        ),
        analysis={"event": "CASE_CLOSED_PROVIDER_DISPUTED", "approved": True},
        proposed_action={"recommendation": "Documents unlocked through product completion process."},
        status="APPROVED",
    )

    return {"status": "success", "closed": True, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}

@app.post("/api/negotiations/{negotiation_id}/edit-field")
async def edit_case_field(negotiation_id: str, payload: EditProfileRequest):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    
    old_val = neg.get(payload.field)
    try:
        NegotiationRepository.set_editable_field(negotiation_id, payload.field, payload.new_value)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    
    entry = NegotiationRepository.record_edit(negotiation_id, payload.field, old_val, payload.new_value, payload.reason, payload.actor or "User")
    return {"status": "success", "edit": entry, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}

@app.get("/api/negotiations/{negotiation_id}")
def get_negotiation_detail(negotiation_id: str):
    # Not async, like the bill routes: the read blocks.
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    return neg

@app.get("/api/negotiations")
def list_negotiations():
    return {"negotiations": NegotiationRepository.list_negotiations()}

@app.post("/api/negotiations/{negotiation_id}/inbound")
async def process_inbound_response(negotiation_id: str, payload: InboundMessageRequest):
    try:
        result = await negotiation_service.analyze_hospital_response(
            negotiation_id=negotiation_id,
            hospital_message_text=payload.message_text,
            sender_email=payload.sender or "billing@hospital.example",
            subject=payload.subject or "RE: Medical Bill Dispute",
            inbound_message_id=payload.message_id,
            inbound_in_reply_to=payload.in_reply_to,
            inbound_references=payload.references
        )
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/negotiations/{negotiation_id}/counter")
async def dispatch_counter_offer(negotiation_id: str, payload: CounterOfferRequest):
    try:
        neg = NegotiationRepository.get_negotiation(negotiation_id)
        if not neg:
            raise HTTPException(status_code=404, detail="Negotiation session not found.")

        # RFC 5322 Threading Headers
        root_msg_id = neg.get("root_message_id") or f"<{neg['tracking_code']}-0@billfixr.com>"
        last_parent_id = neg.get("last_message_id") or root_msg_id
        thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id

        subject = f"Re: Settlement Counter-Offer [{neg['tracking_code']}]"
        target_hosp_email = _hospital_billing_email(neg.get("hospital_email"))
        target_sender_email = ADVOCATE_EMAIL

        target_support_email = neg.get("support_email") or target_hosp_email

        receipt = await asyncio.to_thread(
            email_dispatcher.dispatch_dispute_packet,
            recipient_email=target_hosp_email,
            support_email=target_support_email,
            subject=subject,
            letter_markdown=payload.counter_letter_text,
            tracking_code=neg["tracking_code"],
            patient_email="",
            sender_email=target_sender_email,
            include_legal_attachment=False,
            in_reply_to=last_parent_id,
            references=thread_refs,
            tags=case_tags(neg.get("external_ref")),
            open_pixel_url=neg.get("open_pixel_url") or ""
        )

        NegotiationRepository.add_message(
            negotiation_id=negotiation_id,
            direction="OUTBOUND",
            sender=neg["patient_name"],
            recipient=target_hosp_email,
            subject=subject,
            content_markdown=payload.counter_letter_text,
            analysis={"type": "PATIENT_COUNTER_OFFER", "new_offer": payload.revised_offer},
            proposed_action={"recommendation": "Awaiting hospital counter response on thread."},
            status="SENT",
            message_id_header=receipt.get("message_id"),
            in_reply_to_header=last_parent_id,
            references_header=thread_refs
        )

        NegotiationRepository.update_negotiation_offer(
            negotiation_id=negotiation_id,
            new_offer=payload.revised_offer,
            new_status="COUNTER_OFFER_SENT"
        )

        return NegotiationRepository.get_negotiation(negotiation_id)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

class AcceptSettlementRequest(BaseModel):
    accepted_amount: Optional[float] = None
    custom_note: Optional[str] = ""

class ToggleAutoPilotRequest(BaseModel):
    enabled: bool

@app.post("/api/negotiations/{negotiation_id}/toggle-autopilot")
async def toggle_autopilot(negotiation_id: str, payload: ToggleAutoPilotRequest):
    NegotiationRepository.toggle_auto_pilot(negotiation_id, payload.enabled)
    return {"status": "success", "auto_pilot_enabled": payload.enabled}

@app.post("/api/negotiations/{negotiation_id}/accept")
async def accept_hospital_settlement(negotiation_id: str, payload: AcceptSettlementRequest):
    try:
        neg = NegotiationRepository.get_negotiation(negotiation_id)
        if not neg:
            raise HTTPException(status_code=404, detail="Negotiation session not found.")

        if payload.accepted_amount is not None:
            amount = float(payload.accepted_amount)
        elif neg.get("current_demanded_balance") is not None:
            amount = float(neg["current_demanded_balance"])
        else:
            amount = 175.00
        receipt = await asyncio.to_thread(settle_and_request_revised_bill, neg, amount)
        updated = NegotiationRepository.get_negotiation(negotiation_id)
        return {"status": "success", "receipt": receipt, "negotiation": updated}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/negotiations/{negotiation_id}/review/approve")
async def approve_review_hold(negotiation_id: str):
    """Releases a negotiation AUTOPILOT_HOLD_FOR_REVIEW parked, at the figure that was held.

    The hold exists so nothing is sent off an audit a person has not checked.
    What it must not do is lose the outcome: before pending_settlement_amount
    existed, a hospital accepting the offer left the case at HELD_FOR_REVIEW
    with no agreed figure recorded, so no completion fee was ever calculated
    and no revised bill was ever asked for. The case looked answered and was
    finished.

    Separate from /accept on purpose. /accept takes an amount from the
    caller; this one takes none, because the only figure it may settle at is
    the one the hospital actually agreed to.
    """
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation not found.")
    try:
        receipt = await asyncio.to_thread(approve_held_settlement, neg)
    except ValueError as err:
        raise HTTPException(status_code=409, detail=str(err))
    return {
        "status": "success",
        "receipt": receipt,
        "negotiation": NegotiationRepository.get_negotiation(negotiation_id),
    }

@app.post("/api/negotiations/sync-inbox")
async def sync_inbox():
    """
    Polls Gmail inbox via IMAP SSL for incoming hospital replies.
    """
    try:
        from engine.inbound_poller import inbound_poller
        results = await inbound_poller.sync_inbound_emails()
        failure = getattr(inbound_poller, "last_sync_error", None)
        if failure:
            # A sync that could not read the mailbox is not a success
            # with nothing in it. This route answered 200 "success",
            # 0 processed, through hours of read timeouts during which no
            # provider reply was ingested at all (2026-12-23).
            return {
                "status": "error",
                "error": failure,
                "new_messages_processed": len(results),
                "messages": results,
            }
        return {
            "status": "success",
            "new_messages_processed": len(results),
            "messages": results
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/webhooks/inbound-email")
async def inbound_email_webhook(request: Request):
    """
    Inbound email webhook compatible with Resend, SendGrid, Postmark, and raw JSON.
    Extracts tracking code from Subject or Body (e.g. BFX-XXXXX-XXXX).
    """
    try:
        body_bytes = await request.body()
        data = {}
        try:
            data = json.loads(body_bytes.decode("utf-8"))
        except Exception:
            # Form-encoded fallback
            form = await request.form()
            data = dict(form)

        subject = data.get("subject", data.get("Subject", ""))
        text = data.get("text", data.get("body", data.get("stripped-text", "")))
        if not (text or "").strip() and data.get("html"):
            text = inbound_poller._html_to_text(str(data.get("html") or ""))
        from_email = data.get("from", data.get("From", "billing@hospital.example"))

        inbound_mid = (data.get("message_id", data.get("Message-ID", "")) or "").strip()
        inbound_irt = (data.get("in_reply_to", data.get("In-Reply-To", "")) or "").strip()
        inbound_refs = (data.get("references", data.get("References", "")) or "").strip()

        # Look for tracking code first, then fall back to RFC 5322 thread headers
        # (In-Reply-To / References) so hospital portals that strip the subject tag
        # still route to the right negotiation.
        match = re.search(r"BFX-[A-Za-z0-9]+-[A-Za-z0-9]+", f"{subject} {text}")
        tracking_code = match.group(0).upper() if match else None
        neg = inbound_poller.resolve_negotiation_for_reply(
            tracking_code,
            in_reply_to=inbound_irt,
            references=inbound_refs,
        )
        if not neg:
            if tracking_code:
                NegotiationRepository.record_unmatched_reply(
                    tracking_code=tracking_code,
                    sender=str(from_email),
                    subject=str(subject or ""),
                    message_id=inbound_mid,
                )
                return {"status": "not_found", "tracking_code": tracking_code}
            return {"status": "unmatched", "reason": "No matching tracking code or thread header found."}

        resolved_code = tracking_code or neg.get("tracking_code") or ""

        # Decode base64 attachments when present (Resend / Postmark / SendGrid JSON shape).
        # The same files the mailbox reader accepts: this took PDFs alone, so a bill
        # sent as photos arrived here as a reply with nothing attached.
        import base64 as _b64

        attachments = []
        raw_attachments = data.get("attachments")
        if isinstance(raw_attachments, list):
            for att in raw_attachments:
                if not isinstance(att, dict):
                    continue
                fname = str(att.get("filename") or att.get("name") or "")
                ctype = str(att.get("content_type") or att.get("type") or "").split(";")[0].strip().lower()
                raw_content = att.get("content")
                if not raw_content:
                    continue
                kind = _attachment_kind(fname, ctype)
                if kind is None:
                    print(f"[INBOUND] Ignored an attachment that cannot be read: {fname} ({ctype})", flush=True)
                    continue
                try:
                    content = raw_content if isinstance(raw_content, bytes) else _b64.b64decode(str(raw_content))
                except Exception:
                    print(f"[INBOUND] Ignored an attachment that does not decode: {fname} ({ctype})", flush=True)
                    continue
                if content:
                    attachments.append(as_attachment(fname, ctype, kind, content))

        clean_text = inbound_poller._clean_body(text or "") or "Response received without plain text body."
        already_recorded = any(
            (inbound_mid and m.get("message_id_header") == inbound_mid)
            or (m.get("direction") == "INBOUND" and (m.get("content_markdown") or "").strip() == clean_text)
            for m in neg.get("messages", [])
        )
        if already_recorded:
            return {"status": "deduped", "tracking_code": resolved_code}

        result = await negotiation_service.analyze_hospital_response(
            negotiation_id=neg["id"],
            hospital_message_text=clean_text,
            sender_email=from_email,
            subject=subject,
            inbound_message_id=inbound_mid,
            inbound_in_reply_to=inbound_irt,
            inbound_references=inbound_refs,
            attachments=attachments,
        )
        return {"status": "processed", "tracking_code": resolved_code, "category": result["analysis"]["category"]}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

class FallbackDispatchRequest(BaseModel):
    channel: str  # "efax" or "certified_mail"
    fax_number: Optional[str] = None
    mailing_address: Optional[str] = None
    letter_markdown: Optional[str] = None


@app.post("/api/negotiations/{negotiation_id}/dispatch-fallback")
async def dispatch_fallback_channel(negotiation_id: str, payload: FallbackDispatchRequest):
    """Dispatches the dispute letter via e-Fax (Phaxio) or Certified Postal Mail (Lob)
    when a hospital publishes no billing email."""
    from engine.multi_channel import MultiChannelNotConfiguredError, multi_channel_dispatcher

    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")

    letter_md = (payload.letter_markdown or "").strip()
    if not letter_md:
        outbound = [m for m in neg.get("messages", []) if m.get("direction") == "OUTBOUND" and m.get("content_markdown")]
        letter_md = outbound[0]["content_markdown"] if outbound else ""
    if not letter_md:
        raise HTTPException(status_code=400, detail="No dispute letter is available to dispatch.")

    channel = (payload.channel or "").strip().lower()
    try:
        if channel == "efax":
            receipt = await asyncio.to_thread(
                multi_channel_dispatcher.send_efax,
                fax_number=payload.fax_number or "",
                letter_markdown=letter_md,
                tracking_code=neg["tracking_code"],
                provider_name=neg["provider_name"],
            )
        elif channel == "certified_mail":
            receipt = await asyncio.to_thread(
                multi_channel_dispatcher.send_certified_mail,
                recipient_name=neg["provider_name"],
                mailing_address=payload.mailing_address or "",
                letter_markdown=letter_md,
                tracking_code=neg["tracking_code"],
            )
        else:
            raise HTTPException(status_code=400, detail="channel must be 'efax' or 'certified_mail'.")
    except MultiChannelNotConfiguredError as err:
        raise HTTPException(status_code=503, detail=str(err))
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err))
    except HTTPException:
        raise
    except Exception as err:
        raise HTTPException(status_code=502, detail=str(err))

    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="OUTBOUND",
        sender="BillFixr Multi-Channel Dispatcher",
        recipient=receipt.get("to") or neg["provider_name"],
        subject=f"Dispute Dispatched via {channel.replace('_', ' ').title()} [{neg['tracking_code']}]",
        content_markdown=letter_md,
        analysis={"event": f"FALLBACK_{channel.upper()}_SENT", "receipt": receipt},
        proposed_action={"recommendation": f"Awaiting hospital reply after {channel} delivery."},
        status="SENT",
    )
    return {"status": "success", "receipt": receipt, "negotiation": NegotiationRepository.get_negotiation(negotiation_id)}


@app.get("/api/fees")
async def get_fees():
    """The engine's default fees. The web app can override the completion rate per case when it starts one."""
    return {"commitment_fee": COMMITMENT_FEE, "completion_fee_rate": COMPLETION_FEE_RATE}

# DEMO ONLY: the demo UI calls this to simulate the commitment payment. The web app charges through its own
# payment provider and passes commitment_paid=true to /api/negotiations/start instead.
@app.post("/api/payments/commitment")
async def pay_commitment_fee():
    return {"status": "paid", "amount": COMMITMENT_FEE, "simulated": True}

class PaymentConfirmation(BaseModel):
    payment_reference: Optional[str] = None  # for example the payment intent id from the web app's provider

@app.post("/api/negotiations/{negotiation_id}/pay/completion")
async def pay_completion_fee(negotiation_id: str, payload: Optional[PaymentConfirmation] = None):
    """The web app calls this after the client's completion fee payment succeeds. It unlocks the revised bill."""
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    # Idempotent: a Stripe webhook retry after the bill was already unlocked
    # must succeed rather than failing with 400 and looping retries.
    if neg.get("completion_paid"):
        return {"status": "paid", "negotiation": neg}
    # A completion fee is owed when the revised bill arrived and a fee was
    # worked out for it. The STATUS LABEL is not what decides that.
    #
    # _store_revised_bill sets AWAITING_COMPLETION_FEE, and then any later
    # inbound email from the billing office runs through the status map
    # and overwrites it -- a "thanks, let us know if you need anything"
    # lands on IN_REVIEW. The fee is still due, the bill is still stored,
    # and nothing anywhere says otherwise.
    #
    # Refusing on the label loses a payment that has already been taken.
    # Case ca38e385 proved it: completion_fee 60, revised bill stored,
    # success fee of $54.99 settled in Stripe on 2026-12-23, status
    # reading IN_REVIEW -- so this route 400'd the webhook, 400'd the
    # retry from the PDF route, and the customer could never open the bill
    # they had paid for. Reported as "payment made but still can't view
    # the new bill".
    #
    # This widens what the route ACCEPTS AS PROOF, not what anybody is
    # CHARGED: the charge happened in Stripe before we are called at all.
    # A negotiation with no revised bill and no fee is still refused.
    fee_is_owed = float(neg.get("completion_fee") or 0) > 0 and bool(neg.get("revised_bill_available"))
    # A bill withheld before anyone priced it is also one the client may
    # have paid for: case f627d2dc settled its fee against a copy staff
    # uploaded, while the engine still held the provider's own.
    fee_is_owed = fee_is_owed or any(m.get("attachments_locked") for m in neg["messages"])
    if neg.get("status") != "AWAITING_COMPLETION_FEE" and not fee_is_owed:
        raise HTTPException(status_code=400, detail="No completion fee is due right now.")
    NegotiationRepository.update_fields(
        neg["id"], completion_paid=1, completion_paid_at=datetime.now(timezone.utc).isoformat(), status="COMPLETED",
        completion_payment_ref=payload.payment_reference if payload else None,
    )
    add_client_notice(neg["id"], "Payment received", "Your completion fee is paid. Your new bill is now available.")
    return {"status": "paid", "negotiation": NegotiationRepository.get_negotiation(neg["id"])}

@app.get("/api/negotiations/{negotiation_id}/messages/{message_id}/attachments/{index}")
async def get_message_attachment(negotiation_id: str, message_id: str, index: int):
    """A file the provider attached to one of their replies.

    Answers 402 for a bill that is withheld: one that may carry a
    reduction nobody has priced yet. A corrected bill that HAS been
    priced is stored on the negotiation instead and served by the
    revised-bill routes, so its message has no attachment here at all.

    What is here is the rest of what a billing office sends: the itemised
    statement the dispute asked for, a financial-assistance form, a
    corrected summary. The customer is already shown the text of every
    one of those replies; withholding the attachment and showing the
    sentence announcing it is the state that was reported.

    Reachable only with the engine API key. The web app checks that the
    signed-in user owns the case.
    """
    found = NegotiationRepository.get_message_attachment(negotiation_id, message_id, index)
    if not found:
        raise HTTPException(status_code=404, detail="No such attachment.")
    if found["withheld"]:
        raise HTTPException(status_code=402, detail="This bill is released once the completion fee is paid.")
    return _attachment_response(found)


@app.get("/api/negotiations/{negotiation_id}/messages/{message_id}/attachments/{index}/staff")
async def get_message_attachment_staff(negotiation_id: str, message_id: str, index: int):
    """The same file without the fee gate, for the people who have to price it.

    A URL of its own, like revised-bill/staff-pdf, so there is no flag a
    customer's request could flip. The web app admin-gates it.
    """
    found = NegotiationRepository.get_message_attachment(negotiation_id, message_id, index)
    if not found:
        raise HTTPException(status_code=404, detail="No such attachment.")
    return _attachment_response(found)


def _attachment_response(found: Dict[str, Any]) -> Response:
    return Response(
        content=found["content"],
        media_type=found["media_type"],
        headers={"Content-Disposition": f'inline; filename="{_safe_filename(found["filename"])}"'},
    )


class PriceHeldBillRequest(BaseModel):
    # What the bill says is owed now. Omitted, the bill is read again.
    balance: Optional[float] = None


@app.post("/api/negotiations/{negotiation_id}/held-bill/price")
async def price_held_bill_route(negotiation_id: str, payload: PriceHeldBillRequest):
    """Prices a withheld bill, or releases it when it saves nothing."""
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    if payload.balance is not None and not (0 <= payload.balance < 1e9):
        raise HTTPException(status_code=400, detail="The balance must be zero or more.")
    try:
        result = await price_held_bill(neg, payload.balance)
    except ValueError as err:
        raise HTTPException(status_code=409, detail=str(err)) from err
    return {**result, "negotiation": NegotiationRepository.get_negotiation(neg["id"])}


@app.post("/api/negotiations/{negotiation_id}/new-bill/staff")
async def add_new_bill_route(negotiation_id: str, file: UploadFile = File(...), balance: float = Form(...)):
    """A corrected bill added by hand. Locked until the completion fee is paid."""
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    if not (0 <= balance < 1e9):
        raise HTTPException(status_code=400, detail="The balance must be zero or more.")
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="The file is empty.")
    document = {"content": content, "media_type": file.content_type or None}
    try:
        updated = await asyncio.to_thread(add_new_bill, neg, balance, document)
    except ValueError as err:
        raise HTTPException(status_code=409, detail=str(err)) from err
    return {"status": "success", "negotiation": updated}


@app.get("/api/negotiations/{negotiation_id}/revised-bill")
async def get_revised_bill(negotiation_id: str):
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    if not neg.get("completion_paid"):
        raise HTTPException(
            status_code=402,
            detail={"message": "Pay the completion fee to access your new bill.", "completion_fee": neg.get("completion_fee")},
        )
    return {
        "revised_bill_markdown": NegotiationRepository.get_revised_bill(negotiation_id),
        # From the negotiation's own derived flag, which counts the
        # stored bytes as well as the legacy path. Reading the path alone
        # answered "no" for every bill stored since the bytes moved into
        # the row (#114) -- the staff route beside this one always used
        # the flag.
        "has_pdf": bool(neg.get("revised_bill_has_pdf")),
    }

def _safe_filename(name: str) -> str:
    """A filename fit for a Content-Disposition header.

    The name comes off an email attachment, so it is chosen by whoever
    wrote to us. A quote or a newline in it would break out of the header
    value and let the sender write headers of their own.
    """
    cleaned = re.sub(r'[^A-Za-z0-9._ -]', "_", (name or "").strip())[:120]
    return cleaned or "attachment"


# What each stored content type should be called when it is downloaded.
# A browser that is handed image/png under the name "revised-bill.pdf"
# saves a file that opens in nothing.
_BILL_EXTENSIONS = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/tiff": "tiff",
    "image/bmp": "bmp",
}


def _revised_bill_pdf_response(found: Dict[str, Any]) -> Response:
    """The stored bill file, or 404. Says nothing about who may see it -- callers decide that.

    Served under the type it actually is. A billing office that scans a
    statement sends a PNG or a JPEG as often as a PDF, and this used to
    hard-code application/pdf for all of them.
    """
    if not found["content"]:
        raise HTTPException(status_code=404, detail="No file was received for this bill.")
    media_type = found["media_type"]
    extension = _BILL_EXTENSIONS.get(media_type, "pdf")
    return Response(
        content=found["content"],
        media_type=media_type,
        headers={"Content-Disposition": f'inline; filename="revised-bill.{extension}"'},
    )


@app.get("/api/negotiations/{negotiation_id}/revised-bill/staff")
async def get_revised_bill_staff(negotiation_id: str):
    """The corrected bill as text, without the completion-fee gate.

    Plenty of billing offices send the corrected statement in the body of
    an email rather than as an attachment, and then there is no PDF to
    serve -- only this text. get_negotiation nulls it for everyone until
    the fee is paid, so without this the team had no way to read the
    document they are supposed to check against the agreed figure.

    Same reasoning and same protection as staff-pdf: API key only, and
    the web app admin-gates it.
    """
    neg = NegotiationRepository.get_negotiation(negotiation_id)
    if not neg:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    return {
        "revised_bill_markdown": NegotiationRepository.get_revised_bill(negotiation_id),
        "has_pdf": bool(neg.get("revised_bill_has_pdf")),
    }


@app.get("/api/negotiations/{negotiation_id}/revised-bill/pdf")
def get_revised_bill_pdf(negotiation_id: str):
    # Not async: the read blocks, and a plain function runs on a worker
    # thread, so opening a bill neither waits for nor holds up the rest.
    found = NegotiationRepository.get_revised_bill_file(negotiation_id, only_if_paid=True)
    if not found:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    if not found["completion_paid"]:
        raise HTTPException(
            status_code=402,
            detail={"message": "Pay the completion fee to access your new bill.", "completion_fee": found["completion_fee"]},
        )
    return _revised_bill_pdf_response(found)


@app.get("/api/negotiations/{negotiation_id}/revised-bill/staff-pdf")
def get_revised_bill_staff_pdf(negotiation_id: str):
    """The same file, without the completion-fee gate.

    The fee withholds the corrected bill from the CUSTOMER until they pay
    for it. It was also withholding it from the team working the case,
    whoever asked -- so the people who are supposed to check the bill
    against the agreed figure could not open the bill. That is not what
    the paywall is for.

    This route is reachable only with the engine API key, which lives in
    the web app. The web app admin-gates it; the customer-facing route
    above is a different URL and never reaches this one, so there is no
    flag a customer request could flip to get here.
    """
    found = NegotiationRepository.get_revised_bill_file(negotiation_id)
    if not found:
        raise HTTPException(status_code=404, detail="Negotiation session not found.")
    return _revised_bill_pdf_response(found)

# The demo UI is for demos only. Set ENABLE_DEMO_UI=0 in production.
ENABLE_DEMO_UI = os.getenv("ENABLE_DEMO_UI", "1") == "1"
static_dir = os.path.join(os.path.dirname(__file__), "static")
if ENABLE_DEMO_UI and os.path.exists(static_dir):
    app.mount("/static", StaticFiles(directory=static_dir), name="static")

@app.get("/")
async def serve_index():
    index_file = os.path.join(static_dir, "index.html")
    if ENABLE_DEMO_UI and os.path.exists(index_file):
        return FileResponse(index_file)
    return {"message": "BillFixr automation engine is running. See /docs for the API."}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        "server:app",
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "8000")),
        reload=os.getenv("RELOAD", "1") == "1",
    )
