"""
AI Negotiation Engine and Inbound Hospital Response Parser for BillFixr.
Handles:
- HIPAA Authorization & Representation packet generation
- DeepSeek V3 analysis of inbound hospital emails/portal messages
- Autonomous counter-offer recommendations with human-in-the-loop approval
"""

import os
import base64
import json
import re
from typing import Dict, Any, List, Optional
import httpx
from engine.env import load_service_env

from database import NegotiationRepository
from engine.config import ADVOCATE_EMAIL
from engine.negotiation_policy import evaluate_negotiation_policy
from engine.payments import completion_fee, savings_amount
from engine.revised_bill import (
    CONFLICTING,
    HIGHER,
    NO_BASELINE,
    NO_REDUCTION,
    UNREADABLE,
    check_revised_bill,
    combine_documents,
    read_attachment,
    read_attachments,
    read_unagreed_balance,
    repeats_the_old_bill,
    save_pdf,
)
from engine.audit_engine import CITATIONS, autopilot_holds_for_review, findings_for_letter

load_service_env()

OPENROUTER_API_KEY = os.getenv("OPENROUTER_API_KEY", "")
REASONING_MODEL = os.getenv("NEGOTIATOR_MODEL", "deepseek/deepseek-v4-pro")
FALLBACK_REASONING_MODEL = os.getenv("NEGOTIATOR_FALLBACK_MODEL", "deepseek/deepseek-v3.2")
OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"

INBOUND_ANALYSIS_SYSTEM_PROMPT = """You are an expert Healthcare Financial Advocate and Inbound Hospital Communications Negotiator.
Your job is to read and analyze an inbound correspondence from a hospital or clinic billing department in response to a patient's medical bill dispute and settlement offer.

Analyze the message carefully and extract:
1. Decision Category: Select exactly ONE from:
   - "OFFER_ACCEPTED" (Hospital explicitly agreed to accept the patient's settlement offer; NEVER use this if the hospital is demanding "payment in full" of the original balance or rejecting the dispute)
   - "COUNTER_OFFER" (Hospital offered a partial discount or a specific reduced dollar amount lower than the original balance)
   - "CHARITY_CARE_DOCS_REQUESTED" (Hospital requests income proof, W-2, tax return, or financial assistance form)
   - "ITEMIZED_BILL_PROVIDED" (Hospital sent or agreed to provide itemized UB-04 / CPT statement)
   - "DISPUTE_REJECTED" (Hospital rejects the dispute, asserts no billing error, or demands the full/original balance)
   - "HIPAA_AUTH_REQUESTED" (Hospital requires signed patient authorization form before proceeding)
   - "GENERAL_INQUIRY" (Hospital acknowledged receipt or requested clarification without a decision)

2. Extracted Dollar Figures:
   - revised_demanded_balance: New balance demanded by hospital (float or null if unchanged)
   - hospital_counter_amount: Discounted settlement figure offered by hospital (float or null; null if they did not reduce the balance)

3. Deal Evaluation:
   - is_great_deal: true ONLY if the hospital accepted our offer OR offered a genuine reduction with real savings (≥40% discount from the patient's original balance or close to the patient's settlement target). NEVER set true if savings are $0 or negative.
   - deal_rating: "excellent", "fair", or "poor"

4. Sentiment: "cooperative", "neutral", or "adversarial"

5. Executive Summary: 1-2 plain, accurate sentences explaining the hospital's response to the patient without jargon.

6. Recommended Action: Concrete guidance on the best next strategic move for the patient.

7. Suggested Next Counter Offer: Suggested next dollar figure to offer (float; never higher than the hospital's demanded balance).

8. Pre-drafted Rebuttal / Reply Letter: A complete, formal, professional reply letter in Markdown using the exact patient, provider, and account details provided—never use bracket placeholders like [Date] or [Your Name], and never invent statutory citations.

Respond ONLY with a valid JSON object matching this structure:
{
  "category": "COUNTER_OFFER",
  "revised_demanded_balance": 175.00,
  "hospital_counter_amount": 175.00,
  "is_great_deal": true,
  "deal_rating": "excellent",
  "sentiment": "cooperative",
  "summary": "Hospital offered a substantial discount reducing the balance to $175.00.",
  "recommended_action": "Auto-accept this excellent settlement offer.",
  "suggested_next_offer": 175.00,
  "drafted_reply_markdown": "Complete formal letter text here..."
}
Do not include any text outside the JSON block.
"""

def generate_hipaa_authorization(
    patient_name: str,
    provider_name: str,
    account_number: str,
    dob: str = "On File"
) -> str:
    """An UNEXECUTED authorization form. Never send this to a provider.

    The patient signs their authorization in the web app, which composes
    the text, records the signature and passes the signed document to
    /api/negotiations/start. This remains only for a negotiation started
    without one -- a QA run, or a caller that predates the field -- so
    the record has something in the column.

    It used to close with "Signed: <name> (Electronically signed &
    verified)" over "Date: Current Date". Read quickly, that is a signed
    form; it was nothing of the kind, and the one document whose entire
    value is that it was executed is the last one to be ambiguous about
    it. It now says what it is, so enclosing it by mistake misleads
    nobody.
    """
    return f"""# DESIGNATION OF AUTHORIZED REPRESENTATIVE & HIPAA RELEASE OF INFORMATION
**(Pursuant to 45 C.F.R. § 164.508 and State Patient Privacy Laws)**

**1. PATIENT IDENTIFICATION:**
- **Patient Name:** {patient_name}
- **Date of Birth:** {dob}
- **Provider / Facility:** {provider_name}
- **Account / Medical Record Number:** {account_number}

**2. APPOINTMENT OF AUTHORIZED ADVOCATE:**
I, **{patient_name}**, hereby designate **BillFixr Patient Financial Advocacy Services** and its authorized agents as my designated personal representative for the sole purpose of reviewing, auditing, disputing, and negotiating the financial and billing records associated with Account #{account_number}.

**3. SCOPE OF AUTHORIZED DISCLOSURE:**
This authorization permits {provider_name} to release and discuss with my designated representative all itemized billing statements, UB-04 / CMS-1500 claim forms, payment histories, chargemaster line-item descriptions, and financial assistance applications. This authorization does **not** grant access to psychotherapy notes or substance abuse records.

**4. REVOCATION & EXPIRATION:**
This authorization remains valid for one (1) year from the date of execution or until written revocation is provided to the billing office. A photocopy or electronic reproduction of this authorization shall be considered as valid as the original.

**NOT EXECUTED:**
This form has not been signed. No signature, date of execution or identity
verification has been recorded for it, and it does not authorize
{provider_name} to disclose anything to anybody. It is a blank awaiting the
patient's signature.
"""

# Statuses where autopilot must not send follow-ups: settled, finished, or waiting on a person.
STOP_FOLLOW_UP_STATUSES = {"HOSPITAL_ACCEPTED", "HELD_FOR_REVIEW", "SETTLEMENT_AGREED", "AWAITING_COMPLETION_FEE", "COMPLETED", "CLOSED_NO_RESPONSE", "CLOSED_PROVIDER_DISPUTED", "SETTLED"}

# Every status the engine can only reach by reading an inbound provider
# email. Kept identical to PROVIDER_RESPONDED in
# src/lib/negotiationStatus.ts -- both halves answer "has the provider
# written back?" and a drift between them is invisible until a hospital
# that already replied is chased for not replying.
#
# DISPATCHED and CLOSED_NO_RESPONSE are the only two the engine sets
# without any inbound mail, which is why neither is here.
PROVIDER_RESPONDED_STATUSES = {
    "IN_REVIEW",
    "HIPAA_AUTH_PENDING",
    "REPLY_RECEIVED",
    "COUNTER_OFFER_RECEIVED",
    # We only counter something they said, so a counter-offer going out
    # means one came in.
    "COUNTER_OFFER_SENT",
    "DISPUTE_ESCALATION",
    "PROVIDER_NO_ERROR",
    "FINANCIAL_ASSISTANCE_REQUIRED",
    "ITEMIZED_BILL_RECEIVED",
    "HOSPITAL_ACCEPTED",
    "HELD_FOR_REVIEW",
    "SETTLEMENT_AGREED",
    "AWAITING_COMPLETION_FEE",
    "COMPLETED",
    # The provider wrote back to refuse. It is an ending, but it is an
    # ending that only exists because they replied.
    "CLOSED_PROVIDER_DISPUTED",
}

# What stops a CHASE, which is not what stops an ACTION.
#
# The distinction is the whole point of this pair, and conflating them is
# a live bug in both directions:
#
#   - STOP_FOLLOW_UP_STATUSES alone was the chase guard, and it lists
#     only the seven endings. A provider who answered and left the
#     negotiation at IN_REVIEW, COUNTER_OFFER_RECEIVED or
#     DISPUTE_ESCALATION was therefore still eligible for "we have not
#     heard from you" follow-ups every time the engine happened to be
#     awake. The web app's cron never did this -- followUpDecision()
#     checks providerHasResponded() first -- so the two halves disagreed
#     and only the engine's half was wrong.
#
#   - The reverse is just as wrong: the rebuttal at DISPUTE_REJECTED and
#     the autopilot settlement below fire precisely BECAUSE the provider
#     wrote back, so they must keep testing STOP_FOLLOW_UP_STATUSES and
#     must NOT test this set. Adding the replied statuses to the single
#     original set would have silently ended the back-and-forth after one
#     exchange.
NO_CHASE_STATUSES = STOP_FOLLOW_UP_STATUSES | PROVIDER_RESPONDED_STATUSES

# A reply is not an answer.
#
# NO_CHASE_STATUSES above is the right guard for "we have not heard from
# you" -- that letter is a lie the moment they write back. But it also
# made any reply a permanent exemption from every chase, and that is a
# second bug wearing the first one's clothes: a hospital that answers
# "this is under review, we will come back to you" and then never does
# was chased by nothing, by any caller, forever.
#
# Asked for on 2026-12-18: "if they reply and say they will follow up and
# they don't, then it triggers the follow up". So the question a chase
# guard has to ask is not "did they ever reply?" but "do they owe us
# something, and is it late?".
#
# Each status below is one where the ball is in the PROVIDER's court,
# mapped to what they owe us. The window is measured from the last
# message on the thread in either direction, so countering or replying
# ourselves restarts their clock rather than leaving them late for an
# answer to a letter we had not yet sent.
PROMISED_REPLY_STATUSES = {
    "IN_REVIEW",
    "REPLY_RECEIVED",
    "COUNTER_OFFER_SENT",
    "DISPUTE_ESCALATION",
    "PROVIDER_NO_ERROR",
}

# The settlement is agreed and the only thing left is the corrected bill.
# Longer, because a billing office reissuing a statement is slower than a
# billing office answering an email, and because this chase is asking for
# a document rather than a decision.
PROMISED_REVISED_BILL_STATUSES = {"HOSPITAL_ACCEPTED", "SETTLEMENT_AGREED"}

# What stands in the thread where a corrected bill's text would be.
#
# The corrected bill is what the completion fee buys, so its words are
# not kept on the timeline. A module constant rather than a literal at
# the one call site because the poller's attachment backfill has to
# recognise it: a message wearing this text is the one message whose
# file must never be attached to it. See backfill_message_attachments.
REVISED_BILL_PLACEHOLDER = (
    "[Revised bill received. Shown after BillFixr has checked it and the completion fee is paid.]"
)

# Deliberately in NEITHER set, and each for its own reason:
#
#   - COUNTER_OFFER_RECEIVED and ITEMIZED_BILL_RECEIVED: the ball is in
#     OUR court. Autopilot acts on both. Chasing here would be chasing a
#     hospital for our own inaction.
#   - HIPAA_AUTH_PENDING: the same, and it was in PROMISED_REPLY_STATUSES
#     until 2026-12-23. The provider has asked for written authorisation
#     from the patient, so the ball is in our court in the most literal
#     sense -- and the chase letter asks them for "a corrected itemized
#     statement, the supporting documentation, or a written decision",
#     every one of which they are entitled to withhold until that
#     authorisation is on file (45 C.F.R. s 164.508). Sending it reads as
#     a system that did not read the reply it is answering. What this
#     status gets instead is answer_authorisation_request(), once, and
#     then it waits on a person -- see ENGINE-GAPS gap 7.
#   - HELD_FOR_REVIEW: waiting on a person at BillFixr, not on them.
#   - FINANCIAL_ASSISTANCE_REQUIRED: the next move is the patient's
#     application, not the provider's.
#   - AWAITING_COMPLETION_FEE, COMPLETED, SETTLED and both closures: over.
PROMISE_CHASE_STATUSES = PROMISED_REPLY_STATUSES | PROMISED_REVISED_BILL_STATUSES

# Where a provider who tells us to wait gets told that we heard them.
#
# Reported 2026-12-22: the hospital wrote that the corrected bill was
# coming and nothing went back to them. #87 is why -- before it, a
# promise was mistaken for the bill itself and moved the case to
# AWAITING_COMPLETION_FEE; #87 correctly stopped that, and stopping was
# the whole of what it did. So the right thing now happens silently: the
# provider's last sight of us is a letter making demands, their answer to
# it vanishes, and the next thing they hear is a chase fourteen days
# later asking where the statement is. A billing office reading that
# thread cannot tell a system that is waiting patiently from one that is
# broken, and this is the same credibility that
# build_promise_chase_markdown is careful not to spend.
#
# Every status here is the provider saying "wait for us", which an
# acknowledgement answers exactly.
#
# It is deliberately an alias rather than a second hand-written set: a
# status that owes us something and is never acknowledged is the reported
# bug, and one that is acknowledged and never chased strands the case. An
# identity test holds the two together.
#
# HIPAA_AUTH_PENDING used to be subtracted here, because thanking a
# provider for asking US for a document answers a question with a
# pleasantry. It is now absent from PROMISE_CHASE_STATUSES itself and
# gets a letter of its own -- answer_authorisation_request() -- so the
# subtraction has gone with it.
ACKNOWLEDGE_STATUSES = PROMISE_CHASE_STATUSES


def promised_reply_days() -> int:
    """How long a "we are looking at it" buys before we ask again.

    Read per call rather than bound at import, like every other flag in
    this service: a value captured at import is the value the process
    keeps until someone redeploys.
    """
    return _positive_int_env("PROMISED_REPLY_DAYS", 7)


def promised_revised_bill_days() -> int:
    """How long a provider gets to produce the corrected bill it agreed to."""
    return _positive_int_env("PROMISED_REVISED_BILL_DAYS", 14)


def max_promise_chases() -> int:
    """Chases per promise before it stops and a person decides.

    It stops rather than closing: see promise_chase_exhausted() for why
    the engine must not write an ending here.
    """
    return _positive_int_env("MAX_PROMISE_CHASES", 2)


def _positive_int_env(name: str, fallback: int) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return fallback
    try:
        value = int(raw)
    except ValueError:
        print(f"[PROMISE] ignoring unreadable {name}={raw!r}", flush=True)
        return fallback
    if value <= 0:
        # Zero would mean "chase instantly, forever". A misconfigured
        # number must not turn into a letter every minute.
        print(f"[PROMISE] ignoring {name}={value} (must be positive)", flush=True)
        return fallback
    return value


def promise_kind(status: str) -> Optional[str]:
    """"reply", "revised_bill", or None when nothing is owed to us."""
    if status in PROMISED_REVISED_BILL_STATUSES:
        return "revised_bill"
    if status in PROMISED_REPLY_STATUSES:
        return "reply"
    return None


def promise_window_days(status: str) -> Optional[int]:
    kind = promise_kind(status)
    if kind == "revised_bill":
        return promised_revised_bill_days()
    if kind == "reply":
        return promised_reply_days()
    return None

# The freeze is AUTOPILOT_HOLD_FOR_REVIEW, read per call in
# engine/audit_engine.py. What goes in the letter is a separate flag,
# LETTER_HIGH_CONFIDENCE_ONLY. Both are off by default.

# What counts as "the provider wants written authorisation from the
# patient" when the remote classifier is unavailable.
#
# Deliberately narrow. "authorized representative" is NOT in here even
# though it is the obvious phrase, because it is in our own letterhead on
# every letter we send -- a reply tail quoting us back would classify the
# hospital's message by our words rather than theirs, which is the trap
# REVISED_BILL_PATTERN fell into and #87 had to undo. Every token here
# names a document or a statute, which a quoted dispute letter does not.
AUTHORISATION_REQUEST_TOKENS = (
    "hipaa",
    "164.508",
    "release of information",
    "authorization form",
    "authorisation form",
    "signed authorization",
    "signed authorisation",
    "authorization to discuss",
    "authorisation to discuss",
    "consent form",
    "power of attorney",
)

REVISED_BILL_PATTERN = re.compile(
    r"(revised|updated|corrected|new|itemized)\s+(itemized\s+)?(bill|statement)",
    re.IGNORECASE,
)


def autopilot_blocked(neg: Dict[str, Any]) -> bool:
    """True when autopilot must hold any send because a finding still needs a person to review it."""
    if not autopilot_holds_for_review():
        return False
    issues = (neg.get("audit_summary") or {}).get("issues", [])
    return any(issue.get("confidence") != "high" for issue in issues)


def review_blockers(neg: Dict[str, Any]) -> List[str]:
    """The findings holding this negotiation, so a hold can say why rather than just stopping."""
    issues = (neg.get("audit_summary") or {}).get("issues", [])
    return [
        (issue.get("description") or issue.get("summary") or issue.get("category") or "unnamed finding")
        for issue in issues
        if issue.get("confidence") != "high"
    ]


def hold_for_review(negotiation_id: str, neg: Dict[str, Any], pending_settlement: Optional[float] = None) -> None:
    """Parks a negotiation for a person, keeping whatever autopilot was about to do.

    `pending_settlement` is the figure autopilot would have accepted. It has
    to be stored: the hold used to write the status alone, so the amount the
    hospital had agreed to was gone and the settlement could not be finished
    later even by hand. approve_held_settlement() reads it back.
    """
    from datetime import datetime, timezone

    blockers = review_blockers(neg)
    fields: Dict[str, Any] = {
        "status": "HELD_FOR_REVIEW",
        "held_for_review_at": datetime.now(timezone.utc).isoformat(),
        "held_for_review_reason": "; ".join(blockers)[:2000] or "a finding still needs review",
    }
    if pending_settlement is not None:
        fields["pending_settlement_amount"] = float(pending_settlement)
    NegotiationRepository.update_fields(negotiation_id, **fields)

    if pending_settlement is not None:
        add_client_notice(
            negotiation_id,
            "Hospital agreed - we are checking it before confirming",
            f"The hospital agreed to ${float(pending_settlement):,.2f}. One of our findings still needs a "
            "person to review it, so we are confirming the details before we accept on your behalf. "
            "Nothing is lost and no deadline is running.",
        )


def approve_held_settlement(neg: Dict[str, Any]) -> Dict[str, Any]:
    """Completes a settlement a reviewer has approved, at the figure that was held.

    Deliberately refuses to invent an amount: if nothing was pending there
    is no agreed figure to accept, and guessing one would commit the client
    to a number no hospital ever offered.
    """
    if neg.get("status") != "HELD_FOR_REVIEW":
        raise ValueError(f"Nothing is held for review on this negotiation (status is {neg.get('status')}).")

    pending = neg.get("pending_settlement_amount")
    if pending is None:
        raise ValueError(
            "This negotiation is held for review but carries no agreed amount, "
            "so there is nothing to accept."
        )

    receipt = settle_and_request_revised_bill(neg, float(pending))
    # Cleared only after the settlement is recorded, so a failure part way
    # through leaves the figure in place for another attempt.
    NegotiationRepository.update_fields(neg["id"], pending_settlement_amount=None)
    return receipt


def add_client_notice(negotiation_id: str, subject: str, body: str) -> None:
    """Shows the client a notice in the case timeline. Notices never leave the app."""
    NegotiationRepository.add_message(
        negotiation_id=negotiation_id,
        direction="SYSTEM",
        sender="BillFixr",
        recipient="Client",
        subject=subject,
        content_markdown=body,
        status="SENT",
    )


def looks_like_revised_bill(text: str, category: str) -> bool:
    """Is this message ABOUT a revised bill? Not the same as carrying one."""
    return category == "ITEMIZED_BILL_PROVIDED" or bool(REVISED_BILL_PATTERN.search(text or ""))


def revised_bill_has_arrived(
    text: str,
    category: str,
    has_document: bool,
    settled_amount: float,
    expected_account: Optional[str] = None,
) -> bool:
    """Is the revised bill HERE, as opposed to promised?

    These are not the same question and treating them as one charged a
    customer for a document that did not exist (reported 2026-12-21). The
    provider wrote "we will send the revised bill shortly"; that matched
    REVISED_BILL_PATTERN -- which is satisfied by any sentence mentioning
    a revised/updated/corrected/new bill, including our own letter quoted
    back in a reply tail -- the case moved to AWAITING_COMPLETION_FEE, and
    the client was asked to pay a share of a saving to unlock a "bill"
    whose entire content was that promise.

    A bill is a document, so the evidence has to be a document:

      - an attachment we can read -- a PDF, or a scan sent as a PNG or
        a JPEG, which is how a great many billing offices send one; or
      - a body that actually carries the figures, which `check_revised_bill`
        already knows how to recognise.

    This argument was called `has_pdf` until 2026-12-23, which was the
    truth about the caller rather than about the question: an image scan
    was not counted as a document, so a provider who attached one had the
    body alone read for figures and, finding none, was treated as having
    promised a bill they had in fact sent.

    Words alone are a promise. A promise leaves the case at
    SETTLEMENT_AGREED, where the promise chase added in #82 asks for the
    bill again after `promised_revised_bill_days` and, when those are
    spent, hands it to an admin. That is exactly the flow Mr Adeniran
    asked for: "if they accept then we move on till we receive the new
    bill".
    """
    if has_document:
        return True
    if not looks_like_revised_bill(text, category):
        return False
    # No attachment, so the body has to be the bill. It is one if the
    # agreed figure, or a zero balance, is actually printed in it.
    check = check_revised_bill(text or "", settled_amount, expected_account=expected_account)
    return bool(check["settled_amount_found"] or check["zero_balance_found"])


def settle_and_request_revised_bill(neg: Dict[str, Any], accepted_amount: float) -> Dict[str, Any]:
    """Accepts the hospital's offer on the shared thread, asks for a revised bill, and tells the client."""
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    provider_name = neg["provider_name"]
    account_number = neg["account_number"]
    total_billed = float(neg.get("total_billed") or accepted_amount)
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the settlement cannot be sent.")

    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Formal Billing Dispute & Settlement Offer [{tracking_code}]"

    body = f"""# SETTLEMENT ACCEPTANCE & REQUEST FOR REVISED BILL

**Date:** {datetime.now(timezone.utc).strftime('%B %d, %Y')}
**Healthcare Provider:** {provider_name}
**Account / Invoice #:** {account_number}
**Dispute Reference:** {tracking_code}

Thank you for reviewing this account. We accept your settlement of **${accepted_amount:,.2f}** in full and final satisfaction of Account #{account_number}, which was originally billed at ${total_billed:,.2f}.

Please send a **revised itemized bill** to this thread showing a balance of **$0.00** after the agreed settlement of ${accepted_amount:,.2f}, and confirm that no further collection activity will occur.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )

    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={"event": "SETTLEMENT_ACCEPTED", "accepted_amount": accepted_amount},
        proposed_action={"recommended_action": "Waiting for the hospital to send a revised bill."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )

    NegotiationRepository.update_fields(
        neg["id"], settled_amount=accepted_amount, current_offer=accepted_amount, status="SETTLEMENT_AGREED"
    )
    add_client_notice(
        neg["id"],
        "Hospital accepted your offer",
        f"The hospital accepted ${accepted_amount:,.2f}. We have asked for a revised bill that shows this amount. You will be notified when it arrives.",
    )
    return receipt


def build_rebuttal_markdown(neg: Dict[str, Any]) -> str:
    """Builds the rebuttal from the audit. Automatic sends use this template, not free-form AI text.

    Free-form drafts can invent offers and cite outside authorities, so they are not sent automatically.
    """
    issues = findings_for_letter((neg.get("audit_summary") or {}).get("issues", []))
    findings = "\n".join(
        f"- {i.get('title')}: ${float(i.get('disputed_amount') or 0):,.2f} ({i.get('statute')})" for i in issues
    ) or "- Request for itemized statement and fee review"
    return f"""# Response to your determination on Account #{neg['account_number']}

Thank you for your response. We do not accept that the full balance is due without the documentation below.

The patient has a right to an itemized statement ({CITATIONS['itemized_statement']}). Before any balance is paid, please provide:

1. A complete itemized UB-04 or CMS-1500 statement for all charges on this account.
2. The supporting documentation for each item below:

{findings}

Our settlement offer of ${float(neg.get('current_offer') or 0):,.2f} remains open for 30 days from the date of this letter.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def build_counter_markdown(neg: Dict[str, Any], next_offer: float, their_offer: float) -> str:
    """Builds the counter from the audit and the policy's figure.

    Template, not free-form AI text, for the same reason
    build_rebuttal_markdown is: a drafted reply can invent an offer, and
    the one number in this letter is the one number that must not be
    invented.
    """
    issues = findings_for_letter((neg.get("audit_summary") or {}).get("issues", []))
    findings = "\n".join(
        f"- {i.get('title')}: ${float(i.get('disputed_amount') or 0):,.2f} ({i.get('statute')})" for i in issues
    ) or "- Request for itemized statement and fee review"
    return f"""# Counter-offer on Account #{neg['account_number']}

Thank you for your response of ${their_offer:,.2f}. We are not able to accept that figure, and we are moving toward you rather than repeating ourselves.

**We offer ${next_offer:,.2f} in full and final settlement of this account.**

This figure reflects the items still in dispute:

{findings}

The patient has a right to an itemized statement ({CITATIONS['itemized_statement']}). If any item above is supported by documentation we have not seen, send it and we will reconsider that item specifically.

This offer is open for 30 days from the date of this letter.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def send_counter_offer(neg: Dict[str, Any], next_offer: float, their_offer: float) -> Dict[str, Any]:
    """Counters the hospital's counter on the shared thread, and moves our offer.

    Until this existed, the multi-round playbook in
    engine/negotiation_policy.py computed COUNTER_MIDPOINT and a figure,
    wrote both into the analysis, and stopped. Nothing sent it. So
    autopilot could accept a good offer and rebut a flat rejection, but
    the middle case -- a hospital that counters too high, which is the
    ordinary case -- went no further than a suggestion sitting in the
    record until an admin happened to open the screen and press Counter.

    Asked for on 2026-12-15: "the engine will continue to prove its
    point" until the revised bill arrives.
    """
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the counter cannot be sent.")

    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Settlement Counter-Offer [{tracking_code}]"
    body = build_counter_markdown(neg, next_offer, their_offer)

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={
            "event": "COUNTER_OFFER_AUTOPILOT",
            "new_offer": float(next_offer),
            "their_offer": float(their_offer),
            "generated_at": datetime.now(timezone.utc).isoformat(),
        },
        proposed_action={"recommended_action": "Waiting for the hospital's response to the counter."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    # Both, together. The offer is what the next round's midpoint is
    # measured from, so a status change without it would have the engine
    # counter against its own previous figure forever.
    NegotiationRepository.update_negotiation_offer(
        negotiation_id=neg["id"],
        new_offer=float(next_offer),
        new_status="COUNTER_OFFER_SENT",
    )
    add_client_notice(
        neg["id"],
        "We countered your provider's offer",
        f"Your provider offered to settle at ${their_offer:,.2f}. We've countered at "
        f"${next_offer:,.2f} and set out the items still in dispute. We'll tell you when they reply.",
    )
    return receipt


def send_dispute_rebuttal(neg: Dict[str, Any]) -> Dict[str, Any]:
    """Answers a rejected dispute on the shared thread, asking for the itemized bill and documentation."""
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the rebuttal cannot be sent.")
    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Formal Billing Dispute & Settlement Offer [{tracking_code}]"
    body = build_rebuttal_markdown(neg)

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={"event": "DISPUTE_REBUTTAL", "generated_at": datetime.now(timezone.utc).isoformat()},
        proposed_action={"recommended_action": "Waiting for the itemized bill and documentation."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    add_client_notice(
        neg["id"],
        "Hospital rejected the dispute",
        "We have answered the hospital's rejection and asked for the itemized bill and the documentation for each disputed item.",
    )
    return receipt


# After this many the provider is not going to be moved by another letter,
# and an automatic reply on their side could keep the two of us going.
MAX_REPEAT_BILL_COUNTERS = 3


def build_repeat_bill_counter_markdown(neg: Dict[str, Any], reply_by: str) -> str:
    """The answer to a provider who sent the disputed bill again."""
    balance = float(neg.get("original_balance_due") or neg.get("total_billed") or 0)
    issues = findings_for_letter((neg.get("audit_summary") or {}).get("issues", []))
    findings = "\n".join(
        f"- {i.get('title')}: ${float(i.get('disputed_amount') or 0):,.2f} ({i.get('statute')})" for i in issues
    )
    decisions = f"\n\nWe also need your decision on each item in dispute:\n\n{findings}" if findings else ""
    return f"""# Corrected bill needed - Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Thank you for your message. The bill attached to it shows the same balance as before, **${balance:,.2f}**, with no correction. We cannot accept it as a revised bill, and our dispute of this account stands.

Please send a corrected statement that shows:

1. The new balance the patient owes.
2. Each charge that was changed or removed, with the old and new amounts.{decisions}

If you have decided that no correction is due, please confirm that in writing and give the reason.

Our settlement offer of ${float(neg.get('current_offer') or 0):,.2f} remains open. Please reply by {reply_by}, and keep the account on hold, with no collection activity or credit reporting, until this is settled.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def send_repeat_bill_counter(neg: Dict[str, Any]) -> Dict[str, Any]:
    """Tells the provider their bill is the old one, and tells the client we have."""
    from datetime import datetime, timedelta, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the counter cannot be sent.")
    now = datetime.now(timezone.utc)
    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Corrected bill needed [{tracking_code}]"
    body = build_repeat_bill_counter_markdown(neg, (now + timedelta(days=14)).strftime("%B %d, %Y"))

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={"event": "REPEAT_BILL_COUNTERED", "generated_at": now.isoformat()},
        proposed_action={"recommended_action": "Waiting for a corrected bill."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    NegotiationRepository.update_fields(neg["id"], status="COUNTER_OFFER_SENT")
    add_client_notice(
        neg["id"],
        "Your provider sent the same bill again",
        "The bill your provider sent shows the same balance as before, so we haven't added it to your case. "
        "We've written back asking for a corrected one, and you can read our letter below. There is nothing to pay.",
    )
    return receipt


def answer_repeat_bill(neg: Dict[str, Any], by_staff: bool = False) -> bool:
    """Counters a repeat of the old bill, or hands it to a person. True if a letter went.

    `by_staff` is a person having read the bill, which is what the
    autopilot switch and the review hold are there to wait for.
    """
    from datetime import datetime, timezone

    if neg.get("status") in STOP_FOLLOW_UP_STATUSES:
        # Settled, finished or already with someone. A letter now would
        # reopen it.
        return False
    already = sum(
        1 for m in neg.get("messages") or [] if (m.get("analysis") or {}).get("event") == "REPEAT_BILL_COUNTERED"
    )
    why = "it was sent back too many times to keep answering automatically"
    if already < MAX_REPEAT_BILL_COUNTERS:
        if by_staff or (neg.get("auto_pilot_enabled") and not autopilot_blocked(neg)):
            try:
                send_repeat_bill_counter(neg)
                return True
            except Exception as exc:
                print(f"[REPEAT-BILL] {neg.get('tracking_code')}: counter failed ({exc})", flush=True)
                why = "our letter could not be sent"
        else:
            why = "automatic letters are off for this case"
    NegotiationRepository.update_fields(
        neg["id"],
        escalated_at=datetime.now(timezone.utc).isoformat(),
        escalated_reason=f"The provider sent the old bill again, and {why}.",
    )
    add_client_notice(
        neg["id"],
        "Your provider sent the same bill again",
        "The bill your provider sent shows the same balance as before, so we haven't added it to your case. "
        "A member of our team is taking it up with them. There is nothing to pay.",
    )
    return False


def request_bill_correction(neg: Dict[str, Any], check: Dict[str, Any]) -> None:
    """Tells the hospital its revised bill does not show the agreed amount, and tells the client we are on it."""
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the correction request cannot be sent.")
    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Formal Billing Dispute & Settlement Offer [{tracking_code}]"
    body = f"""# REQUEST FOR A CORRECTED REVISED BILL

Account #{neg['account_number']} | Dispute Reference: {tracking_code}

Thank you for the revised statement. It does not show the agreed settlement of **${check['settled_amount']:,.2f}**.

Please send a corrected itemized statement that shows the settled amount of ${check['settled_amount']:,.2f} and a remaining balance of $0.00.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""
    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target, support_email=neg.get("support_email") or target, subject=subject,
        letter_markdown=body, tracking_code=tracking_code, patient_email="",
        sender_email=ADVOCATE_EMAIL, include_legal_attachment=False,
        in_reply_to=last_parent_id, references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"], direction="OUTBOUND", sender="BillFixr Advocate (Auto-Pilot)", recipient=target,
        subject=subject, content_markdown=body,
        analysis={"event": "REVISED_BILL_CORRECTION_REQUESTED", "check": check},
        proposed_action={"recommended_action": "Waiting for a corrected revised bill."},
        status="SENT", message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id, references_header=thread_refs,
    )
    NegotiationRepository.update_fields(neg["id"], status="SETTLEMENT_AGREED")
    add_client_notice(
        neg["id"],
        "Revised bill needs a correction",
        f"The hospital's revised bill does not show the agreed ${check['settled_amount']:,.2f}. We have asked them to correct it.",
    )


def build_revised_bill_acknowledgement_markdown(neg: dict, settled: float) -> str:
    """The thanks owed to a provider who sent the corrected statement.

    It asks for nothing. The settlement is agreed, the statement has
    arrived and check_revised_bill has already confirmed it shows the
    agreed figure, so there is nothing outstanding to raise -- and
    re-stating a conceded settlement invites a billing office to
    reconsider it, which is the same reason
    build_promise_acknowledgement_markdown is careful not to.

    The one thing it does ask is protective rather than new: that
    collection activity and credit reporting stay stopped. A patient
    whose balance is settled can still be reported by a process nobody
    told.
    """
    return f"""# Corrected statement received - Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Thank you for the corrected statement, which we have received and checked. It reflects the agreed settlement of **${settled:,.2f}**, and we are treating this dispute as resolved on that basis.

We are not asking you for anything further on this account. We would ask only that collection activity and any credit reporting on it remain stopped, and that the account be shown as resolved in your system.

It has been a pleasure to deal with your office on this.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def acknowledge_revised_bill(neg: dict, settled: float) -> bool:
    """Thanks the provider for the corrected statement. Once per case.

    Reported 2026-12-23: "The acknowledgement letters are not sent after
    the new bill is received from the provider."

    Nothing went back to them, and the shape of the silence was
    particular. analyze_hospital_response returns early the moment a
    message is recognised as the revised bill -- before the block that
    acknowledges a provider's reply -- so the one message we had spent a
    fortnight asking for was the one message that drew no answer. Worse
    since #107: the provider who promised the statement was told we
    would expect it by a date, then sent it, and heard nothing. And the
    failure path already wrote back (request_bill_correction), so a
    billing office that got it wrong heard from us and one that got it
    right did not.

    The early return is still correct -- the promise acknowledgement
    says "we will expect it", which is the wrong sentence once it has
    arrived. What was missing was this letter.
    """
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    # The master switch. When autopilot is off a person is driving the
    # case, and an automatic thank-you would arrive beside whatever they
    # are writing.
    if not neg.get("auto_pilot_enabled"):
        return False
    target = neg.get("hospital_email") or ""
    if not target:
        return False
    if neg.get("revised_bill_acknowledged_at"):
        return False
    # Deliberately NOT gated on autopilot_blocked(). That gate holds
    # letters that advance a negotiation -- an offer, a rebuttal, a
    # concession -- until a person has looked. This one advances
    # nothing and concedes nothing: it confirms receipt of a document
    # whose figures check_revised_bill has already verified. Holding it
    # would leave the provider in the silence this exists to end, and
    # for a review that is not about anything the letter says.

    tracking_code = neg["tracking_code"]
    now = datetime.now(timezone.utc)
    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Corrected statement received [{tracking_code}]"
    body = build_revised_bill_acknowledgement_markdown(neg, settled)

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={"event": "REVISED_BILL_ACKNOWLEDGED", "settled_amount": settled},
        proposed_action={"recommended_action": "Nothing further is owed by the provider on this account."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    NegotiationRepository.update_fields(neg["id"], revised_bill_acknowledged_at=now.isoformat())
    return True


def _parse_iso_utc(ts: Optional[str]):
    """ISO timestamp -> aware UTC datetime, or None. Mirrors _parse_utc in server.py."""
    from datetime import datetime, timezone

    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def last_thread_activity(neg: Dict[str, Any]):
    """When anything last happened on this thread, in either direction.

    Either direction on purpose. Measuring a provider's lateness from
    their own last message would start their clock at the acceptance and
    not at the settlement letter we sent in answer to it, and would have
    us chase a hospital for not answering a counter-offer we sent this
    morning.
    """
    times = [
        dt
        for m in (neg.get("messages") or [])
        if (dt := _parse_iso_utc(m.get("created_at"))) is not None
    ]
    return max(times) if times else None


def last_provider_contact(neg: Dict[str, Any]):
    """When the provider last wrote. Named in the letter, so it must be theirs."""
    times = [
        dt
        for m in (neg.get("messages") or [])
        if (m.get("direction") == "INBOUND")
        and (dt := _parse_iso_utc(m.get("created_at"))) is not None
    ]
    return max(times) if times else None


def build_promise_chase_markdown(
    neg: Dict[str, Any], kind: str, step: int, total: int, said_on: Optional[str], days_waited: int
) -> str:
    """The letter for a provider who answered and then went quiet.

    Deliberately NOT the cadence follow-up body. That one opens "72 HOURS
    LAPSED / we have not heard from you", which to a billing office that
    did write back reads as a system that cannot see its own inbox -- and
    it is the fastest way to lose the credibility the dispute letter
    bought. This one names what they said and when, and asks for the one
    thing outstanding.
    """
    on_date = f" on {said_on}" if said_on else ""
    final = " This is our final automatic request on this point." if step >= total else ""

    if kind == "revised_bill":
        settled = float(neg.get("settled_amount") or neg.get("current_offer") or 0.0)
        return f"""# Outstanding: corrected statement for Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

We wrote{on_date} to confirm the agreed settlement of **${settled:,.2f}** on this account, and asked for a corrected itemized statement showing a remaining balance of **$0.00**. That statement has not reached us, and {days_waited} days have now passed.

The settlement itself is not in question here -- we are asking only for the document that records it. Please send the corrected itemized statement to this thread, and confirm that no further collection activity will occur on this account.

If the statement has already been issued, please reply with the date it was sent and the address it went to, and we will trace it from our side.{final}

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""

    return f"""# Still outstanding: Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Thank you for your response{on_date}. We are writing because {days_waited} days have passed since then and we have not received the substantive answer it indicated.

Our offer of **${float(neg.get('current_offer') or 0):,.2f}** in full and final settlement of this account remains open, and the items we set out in our dispute remain unanswered. The patient has a right to an itemized statement ({CITATIONS['itemized_statement']}).

To move this forward, please send **one** of the following to this thread:

1. A corrected itemized statement reflecting the adjustments requested, or
2. The documentation supporting each disputed item, so we can review it specifically, or
3. A written decision on the settlement offer above.

If the review is still in progress, a short note with an expected completion date is enough and we will hold.{final}

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def send_promise_chase(neg: Dict[str, Any], kind: str, step: int) -> Dict[str, Any]:
    """Chases what the provider owes us, on the shared thread.

    The status is deliberately left exactly as it was. Every status this
    runs on is one the provider reached by replying, and those are the
    statuses the manual "provider disputes the findings" closure requires
    -- so moving the case here would take the admin's cancel away at the
    precise moment it becomes the right call.
    """
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the follow-up cannot be sent.")

    total = max_promise_chases()
    said_at = last_provider_contact(neg)
    activity = last_thread_activity(neg) or said_at
    now = datetime.now(timezone.utc)
    days_waited = max(int((now - activity).total_seconds() // 86400), 0) if activity else promise_window_days(neg.get("status") or "") or 0

    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = (
        f"Re: Corrected statement outstanding [{tracking_code}]"
        if kind == "revised_bill"
        else f"Re: Dispute & Settlement Offer - still outstanding [{tracking_code}]"
    )
    body = build_promise_chase_markdown(
        neg, kind, step, total, said_at.strftime("%B %d, %Y") if said_at else None, days_waited
    )

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={
            "event": "PROMISE_CHASE",
            "promise_kind": kind,
            "chase_step": int(step),
            "days_waited": days_waited,
            "status_when_sent": neg.get("status"),
            "generated_at": now.isoformat(),
        },
        proposed_action={"recommended_action": "Waiting for the document or decision the provider owes."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    NegotiationRepository.update_fields(
        neg["id"],
        promise_chase_step=int(step),
        promise_chase_last_at=now.isoformat(),
    )
    if kind == "revised_bill":
        add_client_notice(
            neg["id"],
            "We've chased your provider for the corrected bill",
            "Your provider agreed the settlement but hasn't sent the corrected statement yet. "
            "We've asked again. Nothing about the agreed amount changes while we wait.",
        )
    else:
        add_client_notice(
            neg["id"],
            "We've followed up with your provider",
            "Your provider replied but hasn't given us a substantive answer since. "
            "We've written again asking for a decision or the supporting documentation.",
        )
    return receipt


def promise_chase_exhausted(neg: Dict[str, Any], kind: str) -> None:
    """Records that the chases are spent, and stops.

    It must not close the case. CLOSED_NO_RESPONSE is both untrue here --
    they did respond -- and, because it is the one ending that is not a
    "provider responded" status, writing it would make the manual
    "provider disputes the findings" closure impossible from this state.
    Asked for on 2026-12-18: whatever happens in this flow, an admin can
    still cancel and take the case down the disputed-close path. So the
    status is left alone and a person is told.
    """
    from datetime import datetime, timezone

    if neg.get("promise_chase_exhausted_at"):
        return
    reason = (
        "Settlement agreed but the corrected statement never arrived."
        if kind == "revised_bill"
        else "The provider replied but never followed through with a substantive answer."
    )
    NegotiationRepository.update_fields(
        neg["id"],
        promise_chase_exhausted_at=datetime.now(timezone.utc).isoformat(),
        promise_chase_exhausted_reason=reason,
    )
    add_client_notice(
        neg["id"],
        "Your case is with our team",
        "We've followed up with your provider as far as the automatic process goes. "
        "A member of our team is reviewing where this stands and what to do next.",
    )


def build_promise_acknowledgement_markdown(
    neg: Dict[str, Any], kind: str, said_on: Optional[str], expected_by: str
) -> str:
    """The short answer to a provider who has told us to wait.

    Two rules hold this text in place, both learned elsewhere in this
    file:

      - It asks for nothing new. The provider has already been asked;
        asking again in the same breath as thanking them is a chase
        wearing a courtesy's clothes, and it invites a billing office to
        reopen a figure it has already conceded (the same reason
        build_promise_chase_markdown says the settlement is not in
        question).
      - It names the date we will come back on, and that date is the one
        the chase will actually use. A courtesy that quietly sets a
        different clock from the one running is worse than none.
    """
    on_date = f" of {said_on}" if said_on else ""

    if kind == "revised_bill":
        settled = float(neg.get("settled_amount") or neg.get("current_offer") or 0.0)
        return f"""# Received, with thanks - corrected statement to follow

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Thank you for your message{on_date}. We have recorded your confirmation that a corrected itemized statement for Account #{neg['account_number']} is being issued, reflecting the agreed settlement of **${settled:,.2f}**.

No further action is required from you beyond that statement. We have noted it as outstanding on our side and will follow up after **{expected_by}** if it has not reached us by then.

If it has already been issued, a short note giving the date it was sent and the address it went to is enough and we will trace it from our end.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""

    return f"""# Received, with thanks - Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}

Thank you for your message{on_date} regarding Account #{neg['account_number']}. We have recorded it and we understand your review of this account is in progress.

Our offer of **${float(neg.get('current_offer') or 0):,.2f}** in full and final settlement remains open while you consider it. We will hold the account on this footing and will follow up after **{expected_by}** if we have not heard from you before then.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def send_promise_acknowledgement(neg: Dict[str, Any], kind: str, status: str) -> Dict[str, Any]:
    """Answers a provider who has told us to wait, on the shared thread.

    The status is left exactly as it was, for the reason send_promise_chase
    gives: every status this runs on is one the provider reached by
    replying, and those are the statuses the manual "provider disputes the
    findings" closure requires.
    """
    from datetime import datetime, timedelta, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the acknowledgement cannot be sent.")

    now = datetime.now(timezone.utc)
    said_at = last_provider_contact(neg)
    window = promise_window_days(status) or 0
    # From now, not from their message, because the chase is due a window
    # after the last activity on the thread in either direction -- and
    # this acknowledgement is about to become that activity. Dating it
    # from their message would promise a follow-up the chase does not
    # make. See last_thread_activity() and server._promise_chase_due().
    expected_by = (now + timedelta(days=window)).strftime("%B %d, %Y")

    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = (
        f"Re: Corrected statement - confirmation received [{tracking_code}]"
        if kind == "revised_bill"
        else f"Re: Dispute & Settlement Offer - reply received [{tracking_code}]"
    )
    body = build_promise_acknowledgement_markdown(
        neg, kind, said_at.strftime("%B %d, %Y") if said_at else None, expected_by
    )

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        include_legal_attachment=False,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={
            "event": "PROMISE_ACKNOWLEDGED",
            "promise_kind": kind,
            "status_when_sent": status,
            "expected_by": expected_by,
            "generated_at": now.isoformat(),
        },
        proposed_action={"recommended_action": "Waiting for the document or decision the provider owes."},
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    NegotiationRepository.update_fields(
        neg["id"],
        promise_ack_at=now.isoformat(),
        promise_ack_status=status,
    )
    if kind == "revised_bill":
        add_client_notice(
            neg["id"],
            "Your provider is sending the corrected bill",
            "Your provider has confirmed the corrected statement is on its way. We've acknowledged it and "
            f"we're waiting for the document itself. If it hasn't arrived by {expected_by} we'll chase it. "
            "There is nothing to pay until the corrected bill is actually here and we have checked it.",
        )
    else:
        add_client_notice(
            neg["id"],
            "Your provider has replied",
            "Your provider has told us your account is under review. We've confirmed receipt and your offer "
            f"stays on the table. If we haven't heard back by {expected_by} we'll follow up.",
        )
    return receipt


def authorisation_is_signed(neg: Dict[str, Any]) -> bool:
    """Whether this case holds an authorisation the patient actually signed.

    From the recorded flag and not from the text, because the text alone
    cannot be read for this: the engine's own template used to close with
    a signature line and a literal "Current Date", and read quickly it
    looked executed. The web app composes, shows and records the real
    one, and tells us so when the negotiation starts.
    """
    return bool(neg.get("hipaa_authorization_signed")) and bool(
        (neg.get("hipaa_authorization_text") or "").strip()
    )


def build_authorisation_request_answer_markdown(
    neg: Dict[str, Any], said_on: Optional[str], enclosed: bool = False
) -> str:
    """The answer to a provider who wants the patient's written authorisation.

    Two answers, and which one is true depends on the case. Until
    2026-12-23 only the second could be: nothing in this product
    collected a patient signature, and the engine's own form was an
    unexecuted template, so the letter said the authorisation was being
    obtained and asked nothing further of the provider. Patients now sign
    in the web app before any letter goes out, so for a case started
    since then the honest answer is the document itself.

    Neither version may claim an execution that did not happen. That is
    the whole design of this letter: it is the one document whose entire
    value is that it was executed.
    """
    on_date = f" of {said_on}" if said_on else ""
    head = f"""# Authorisation request received - Account #{neg['account_number']}

**Provider:** {neg['provider_name']}
**Patient:** {neg['patient_name']}
**Account #:** {neg['account_number']}
**Tracking Ref:** {neg['tracking_code']}
"""
    if enclosed:
        return head + f"""
Thank you for your message{on_date}. The written authorisation you have asked for is enclosed below. It was signed electronically by {neg['patient_name']}, who gave their full legal name and date of birth and affirmed the designation; the enclosure carries the date of signature, and we retain the record of it.

It appoints us as {neg['patient_name']}'s representative for the billing and financial records of this account only, under 45 C.F.R. 164.508. It does not extend to psychotherapy notes or substance abuse records, and it may be revoked in writing at any time.

With that in your hands, we ask that you respond to the dispute set out in our earlier letter, and that this account remain noted as in dispute with collection activity and credit reporting paused while it is reviewed.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""
    return head + f"""
Thank you for your message{on_date}. We note your requirement for written authorisation from {neg['patient_name']} before this account is discussed with us, and we are obtaining it.

We are not asking you to release any account information until that authorisation is in your hands. We will provide it to this thread, and we will not press the matters set out in our dispute until we have.

In the meantime we ask only that this account be noted as in dispute, and that collection activity and any credit reporting be paused while it remains so.

Sincerely,
**BillFixr Patient Financial Advocacy (Auto-Pilot)**
"""


def answer_authorisation_request(neg: Dict[str, Any]) -> Dict[str, Any]:
    """Answers a provider who asked the patient for written authorisation.

    Once per case. The answer is "we are obtaining it", and a provider who
    has to ask a second time does not need that sentence again -- they
    need the document, which is a person's problem here and not another
    letter's.
    """
    from datetime import datetime, timezone
    from engine.email_dispatcher import email_dispatcher, case_tags

    tracking_code = neg["tracking_code"]
    target = neg.get("hospital_email") or ""
    if not target:
        raise ValueError("Hospital billing email is missing, so the authorisation answer cannot be sent.")

    now = datetime.now(timezone.utc)
    said_at = last_provider_contact(neg)
    root_msg_id = neg.get("root_message_id") or f"<{tracking_code}-0@billfixr.com>"
    last_parent_id = neg.get("last_message_id") or root_msg_id
    thread_refs = f"{root_msg_id} {last_parent_id}".strip() if root_msg_id != last_parent_id else root_msg_id
    subject = f"Re: Authorisation request received [{tracking_code}]"
    enclosed = authorisation_is_signed(neg)
    body = build_authorisation_request_answer_markdown(
        neg, said_at.strftime("%B %d, %Y") if said_at else None, enclosed=enclosed
    )

    receipt = email_dispatcher.dispatch_dispute_packet(
        recipient_email=target,
        support_email=neg.get("support_email") or target,
        subject=subject,
        letter_markdown=body,
        tracking_code=tracking_code,
        patient_email="",
        sender_email=ADVOCATE_EMAIL,
        # This is the one letter whose subject IS the authorisation, so
        # it encloses it -- but only where one was signed. The stored
        # text is otherwise the engine's unexecuted template, and sending
        # that to a covered entity would assert an execution that never
        # happened.
        hipaa_authorization_text=neg.get("hipaa_authorization_text") or "",
        include_legal_attachment=enclosed,
        in_reply_to=last_parent_id,
        references=thread_refs,
        tags=case_tags(neg.get("external_ref")),
        open_pixel_url=neg.get("open_pixel_url") or "",
        # From the record, never scraped back out of the letter --
        # see _letterhead_value in engine/email_dispatcher.py.
        patient_name=neg.get("patient_name") or "",
        account_number=neg.get("account_number") or "",
        provider_name=neg.get("provider_name") or "",
    )
    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="OUTBOUND",
        sender="BillFixr Advocate (Auto-Pilot)",
        recipient=target,
        subject=subject,
        content_markdown=body,
        analysis={
            "event": "AUTHORISATION_REQUEST_ANSWERED",
            "status_when_sent": neg.get("status"),
            "generated_at": now.isoformat(),
        },
        proposed_action={
            "recommended_action": (
                "The signed authorisation has been sent. Press the dispute."
                if enclosed
                else "Obtain the patient's written authorisation. Nothing else moves until it exists."
            )
        },
        status="SENT",
        message_id_header=receipt.get("message_id"),
        in_reply_to_header=last_parent_id,
        references_header=thread_refs,
    )
    NegotiationRepository.update_fields(neg["id"], auth_request_answered_at=now.isoformat())
    if enclosed:
        add_client_notice(
            neg["id"],
            "We sent your provider the authorisation you signed",
            "Your provider asked for written authorisation before discussing this bill with us. We have "
            "sent them the authorisation you signed when you started this case and asked them to answer "
            "the dispute. There is nothing for you to do, and you do not need to contact the provider "
            "yourself.",
        )
    else:
        add_client_notice(
            neg["id"],
            "Your provider needs your written authorisation",
            "Your provider will not discuss this bill with us until they have written authorisation from you. "
            "We have confirmed to them that we are obtaining it and asked them to pause collection activity "
            "meanwhile. Our team will contact you to complete it. Nothing else on your case moves until it is "
            "done, and you do not need to contact the provider yourself.",
        )
    return receipt


def answer_authorisation_request_if_due(neg: Dict[str, Any], status: str, letter_sent: bool) -> bool:
    """Decides whether a provider's authorisation request is owed an answer.

    The refusals are the acknowledgement's, for the same reasons, with one
    of its own: `auth_request_answered_at` is checked rather than the
    status, because unlike a promise this is answered once for the life of
    the case.
    """
    if letter_sent:
        return False
    if status != "HIPAA_AUTH_PENDING":
        return False
    if not neg.get("auto_pilot_enabled"):
        return False
    if autopilot_blocked(neg):
        return False
    if not (neg.get("hospital_email") or ""):
        return False
    if neg.get("auth_request_answered_at"):
        return False
    answer_authorisation_request(neg)
    return True


def acknowledge_promise_if_due(neg: Dict[str, Any], status: str, letter_sent: bool) -> Optional[str]:
    """Decides whether this reply is owed an acknowledgement, and sends it.

    Returns the promise kind acknowledged, or None. Every refusal below is
    load-bearing:

      - `letter_sent`: a counter, a rebuttal or a settlement acceptance
        went out in answer to this very message. That letter already
        tells the provider we read theirs, and a thank-you arriving
        alongside it is two emails where the thread needs one.
      - autopilot off: an admin is driving this thread by hand, and an
        automatic courtesy cutting across them is exactly what turning
        autopilot off is for.
      - `autopilot_blocked`: nothing goes out in the patient's name while
        a finding still needs a person. The same rule the cadence tick
        and the chase both keep.
      - same status as last time: this is what stops a loop. The engine's
        inbox has no auto-reply filter, so our own acknowledgement can
        come back as an out-of-office, be read as GENERAL_INQUIRY, and
        land on the status it was sent from. Once per promise, not once
        per message.
    """
    if letter_sent:
        return None
    if not neg.get("auto_pilot_enabled"):
        return None
    # Deliberately NOT tested against STOP_FOLLOW_UP_STATUSES, which the
    # three sending branches above all use. That set stops the "we have
    # not heard from you" cadence, and it lists SETTLEMENT_AGREED and
    # HOSPITAL_ACCEPTED -- the two statuses this exists for. Checking it
    # here would refuse to acknowledge precisely the promise that was
    # reported. ACKNOWLEDGE_STATUSES already excludes every ending; see
    # the STOP_FOLLOW_UP_STATUSES / PROVIDER_RESPONDED_STATUSES comment
    # above for why the two questions are not the same one.
    if status not in ACKNOWLEDGE_STATUSES:
        return None
    if autopilot_blocked(neg):
        return None
    if not (neg.get("hospital_email") or ""):
        return None
    if (neg.get("promise_ack_status") or "") == status and neg.get("promise_ack_at"):
        return None

    kind = promise_kind(status)
    if not kind:
        return None
    send_promise_acknowledgement(neg, kind, status)
    return kind


_UNPRICED_REASONS = {
    UNREADABLE: "we could not read a final balance on it",
    CONFLICTING: "it shows more than one final balance",
    NO_REDUCTION: "it shows the same balance as before",
    HIGHER: "it asks for more than the original balance",
    NO_BASELINE: "we do not hold an original balance to compare it against",
}


# Replies that carry paperwork which is not a bill, whatever else the
# sentence around it mentions.
_NOT_A_BILL_CATEGORIES = {"HIPAA_AUTH_REQUESTED", "CHARITY_CARE_DOCS_REQUESTED", "DISPUTE_REJECTED"}


def withholds_unpriced_bill(text: str, category: str, reading: Optional[Dict[str, Any]]) -> bool:
    """Should a bill we could not price be held back until it is?

    Changed 2026-12-29. These were left free, on the reasoning that the
    fee buys a reduction and none had been established. In practice "not
    established" meant "we failed to read it": three customers could open
    their corrected bill, unpaid, because it had been photographed.

    So a bill that MAY carry a reduction is held until a person says. One
    we read clearly as saving nothing is not: there is no fee that would
    ever release it.
    """
    if category in _NOT_A_BILL_CATEGORIES or not looks_like_revised_bill(text, category):
        return False
    return (reading or {}).get("reason") not in (NO_REDUCTION, HIGHER)


def _is_old_bill(neg: Dict[str, Any], text: str, reading: Optional[Dict[str, Any]]) -> bool:
    return repeats_the_old_bill(
        text,
        reading,
        neg.get("original_balance_due") or neg.get("total_billed"),
        (neg.get("audit_summary") or {}).get("statement_date"),
    )


async def price_held_bill(neg: Dict[str, Any], balance: Optional[float] = None) -> Dict[str, Any]:
    """Settles what a withheld bill is worth: priced, released, or still held.

    With a `balance`, a person has read the bill and that figure governs.
    Without one the bill is read again, and only a confident reading
    counts -- the same rule as when it first arrived.
    """
    if neg.get("completion_paid") or neg.get("revised_bill_available"):
        raise ValueError("This case already has its corrected bill.")
    if str(neg.get("status") or "").startswith("CLOSED"):
        raise ValueError("This negotiation is closed.")
    held = NegotiationRepository.get_held_bill(neg["id"])
    if not held:
        raise ValueError("There is no bill waiting for an amount on this case.")

    baseline = neg.get("original_balance_due") or neg.get("total_billed")
    text = ""
    if balance is None:
        text = await read_attachments(held["documents"])
        reading = read_unagreed_balance(f"{held['body']}\n{text}", baseline)
    else:
        reading = read_unagreed_balance(f"Balance due: ${float(balance):.2f}", baseline)

    # A figure someone typed settles it. A re-reading may recognise the old
    # bill even where it cannot read the balance.
    if reading["reason"] == NO_REDUCTION or (balance is None and _is_old_bill(neg, text, reading)):
        if held["repeat"]:
            return {"outcome": "repeat", "reading": reading}
        NegotiationRepository.mark_repeat_bill(held["message_id"])
        NegotiationRepository.update_fields(neg["id"], escalated_at=None, escalated_reason=None)
        answer_repeat_bill(NegotiationRepository.get_negotiation(neg["id"]), by_staff=True)
        return {"outcome": "repeat", "reading": reading}
    if reading["reason"] == HIGHER:
        NegotiationRepository.mark_repeat_bill(held["message_id"], False)
        NegotiationRepository.release_held_bills(neg["id"])
        NegotiationRepository.update_fields(neg["id"], escalated_at=None, escalated_reason=None)
        add_client_notice(
            neg["id"],
            "Your provider's bill is ready to view",
            "We checked the bill your provider sent. It does not lower what you owe, so there is no fee "
            "for it and you can open it now.",
        )
        return {"outcome": "released", "reading": reading}
    if not reading["confident"]:
        return {"outcome": "held", "reading": reading}

    document = combine_documents(held["documents"])
    if not document:
        raise ValueError("The bill has no file stored with it.")
    NegotiationRepository.update_fields(
        neg["id"],
        settled_amount=reading["balance"],
        current_offer=reading["balance"],
        escalated_at=None,
        escalated_reason=None,
    )
    receive_revised_bill(
        NegotiationRepository.get_negotiation(neg["id"]),
        "\n\n".join(p.strip() for p in (held["body"], text) if p and p.strip()),
        pdf_bytes=document["content"],
        media_type=document.get("media_type"),
    )
    if held["repeat"]:
        NegotiationRepository.mark_repeat_bill(held["message_id"], False)
    # Last, so a failure above leaves the bill where it was, still held.
    NegotiationRepository.move_bill_off_message(held["message_id"], REVISED_BILL_PLACEHOLDER)
    return {"outcome": "priced", "reading": reading}


def add_new_bill(neg: Dict[str, Any], balance: float, document: Dict[str, Any]) -> Dict[str, Any]:
    """A corrected bill staff were sent some other way, with the balance they read off it.

    It takes the same path as one the provider emails: the fee is a share
    of this reduction, and the client opens the bill once that is paid.
    Filed on the web side alone (until 2026-12-31) it said "Pay to open"
    while the engine knew of no reduction, so no payment was ever taken.
    """
    if neg.get("completion_paid") or neg.get("revised_bill_available"):
        raise ValueError("This case already has its corrected bill.")
    if str(neg.get("status") or "").startswith("CLOSED"):
        raise ValueError("This negotiation is closed.")
    balance = round(float(balance), 2)
    owed = float(neg.get("original_balance_due") or neg.get("total_billed") or 0)
    if balance >= owed:
        raise ValueError(
            f"This is not a new bill: the client already owes ${owed:,.2f}. "
            "Only a bill with a lower balance can be added."
        )
    agreed = neg.get("settled_amount")
    if agreed is not None and balance > float(agreed):
        raise ValueError(
            f"The provider agreed to ${float(agreed):,.2f} and this bill asks for more. "
            "Ask them to correct it before adding it."
        )

    NegotiationRepository.add_message(
        negotiation_id=neg["id"],
        direction="INBOUND",
        sender=neg.get("hospital_email") or neg.get("provider_name") or "Provider",
        recipient="BillFixr",
        subject="New bill",
        content_markdown=REVISED_BILL_PLACEHOLDER,
        analysis={"event": "NEW_BILL_ADDED_BY_STAFF", "balance": balance},
        proposed_action={"recommended_action": "Waiting for the completion fee."},
        status="RECEIVED",
    )
    NegotiationRepository.update_fields(
        neg["id"], settled_amount=balance, current_offer=balance, escalated_at=None, escalated_reason=None
    )
    return receive_revised_bill(
        NegotiationRepository.get_negotiation(neg["id"]),
        f"New bill added by the BillFixr team. Balance due: ${balance:,.2f}",
        pdf_bytes=document["content"],
        media_type=document.get("media_type"),
    )


def _hold_unpriced_bill(
    neg: Dict[str, Any], reading: Optional[Dict[str, Any]], tracking_code: str, withheld: bool = False
) -> None:
    """A provider sent a bill whose reduction we cannot price. Ask a person.

    Never a charge. Whether the file is withheld meanwhile is decided by
    withholds_unpriced_bill, and the notice has to say which. The ways of
    getting this wrong are charging for a document that saved nothing
    (case ca38e385), sitting on one in silence (2026-12-23), and giving
    away the one the fee buys (2026-12-29).

    `NO_REDUCTION` is a complete answer rather than a problem: the
    provider reissued the same balance, there is nothing to take a share
    of, and nobody is billed. It still goes to a person, because a
    statement that moved nothing is worth someone's eyes.
    """
    from datetime import datetime, timezone

    why = _UNPRICED_REASONS.get((reading or {}).get("reason") or "", "we could not price it")
    balance = (reading or {}).get("balance")
    detail = f"{why}." if balance is None else f"{why} (read as ${balance:,.2f})."
    try:
        NegotiationRepository.update_fields(
            neg["id"],
            escalated_at=datetime.now(timezone.utc).isoformat(),
            escalated_reason=f"Provider sent a bill we could not price automatically: {detail}"[:2000],
        )
    except Exception as exc:
        print(f"[UNPRICED-BILL] {tracking_code}: could not flag for review ({exc})", flush=True)
    add_client_notice(
        neg["id"],
        "Your provider sent a bill",
        "We've received the new bill from your provider. A member of our team is confirming how much it "
        "saves you, and we'll let you know as soon as it's ready. There is nothing to pay yet."
        if withheld
        else "We've received a bill from your provider and it's on your case now, free to view. "
        "A member of our team is checking what it changes before anything else happens.",
    )
    print(f"[UNPRICED-BILL] {tracking_code}: held for review -- {detail}", flush=True)


async def process_revised_bill(
    neg: Dict[str, Any],
    email_text: str,
    pdf_bytes: Optional[bytes] = None,
    filename: str = "revised_bill.pdf",
    media_type: Optional[str] = None,
    document_text: Optional[str] = None,
) -> Dict[str, Any]:
    """Reads the email and the attachment, checks the agreed amount, and only then asks the client to pay."""
    # The caller may already have read it. The inbound path does, because
    # it has to read the bill before it can decide whether the bill may
    # set the fee -- and for a photographed statement every read is a
    # vision call, so reading it again here would double the cost of
    # every scan a billing office sends.
    if document_text is not None:
        pdf_text = document_text
    else:
        pdf_text = await read_attachment(pdf_bytes, filename, media_type) if pdf_bytes else ""
    # Checked whether or not there is an attachment.
    #
    # This used to run only `if pdf_bytes`, so a revised bill that arrived
    # in the body of an email -- which is how plenty of billing offices
    # send one -- reached the client with NOTHING verified: not the agreed
    # figure, not the final balance, not even the account number. The one
    # path where we ask a customer for money was the path with no check on
    # it.
    settled = float(neg.get("settled_amount") or neg.get("current_offer") or 0.0)
    check = check_revised_bill(
        f"{email_text}\n{pdf_text}", settled, expected_account=neg.get("account_number")
    )
    if not check["passed"]:
        NegotiationRepository.update_fields(neg["id"], revised_bill_check_json=json.dumps(check))
        request_bill_correction(neg, check)
        return NegotiationRepository.get_negotiation(neg["id"])
    pdf_path = save_pdf(neg["id"], pdf_bytes) if pdf_bytes else None
    bill_text = "\n\n".join(part.strip() for part in (email_text, pdf_text) if part and part.strip())
    return receive_revised_bill(
        neg, bill_text, pdf_path, check, pdf_bytes=pdf_bytes, media_type=media_type
    )


def _acknowledge_revised_bill_quietly(neg: Dict[str, Any], settled: float) -> None:
    """Thanks the provider, and never at the cost of the bill itself.

    The bill is stored and the client already told by the time this
    runs. If the send fails, that is a courtesy lost; raising here would
    unwind nothing that has been written and would only make the caller
    believe the message was never ingested, so it re-ingests it and the
    client is told twice.
    """
    try:
        acknowledge_revised_bill(neg, settled)
    except Exception as exc:
        print(
            f"[REVISED-BILL-ACK] {neg.get('tracking_code')}: acknowledgement failed ({exc})",
            flush=True,
        )


def receive_revised_bill(
    neg: Dict[str, Any],
    bill_text: str,
    pdf_path: Optional[str] = None,
    check: Optional[Dict[str, Any]] = None,
    pdf_bytes: Optional[bytes] = None,
    media_type: Optional[str] = None,
) -> Dict[str, Any]:
    """Stores the hospital's revised bill, works out the completion fee, and asks the client to pay it."""
    from datetime import datetime, timezone

    settled = float(neg.get("settled_amount") or neg.get("current_offer") or 0.0)
    # Compute savings and completion fee against what the patient actually owed
    # (original_balance_due), falling back to total_billed only when absent.
    baseline_due = float(neg.get("original_balance_due") or neg.get("total_billed") or settled)
    fee = completion_fee(baseline_due, settled, neg.get("completion_fee_rate"))
    savings = savings_amount(baseline_due, settled)
    now = datetime.now(timezone.utc).isoformat()
    stored = {"revised_bill_pdf_path": pdf_path, "revised_bill_check_json": json.dumps(check) if check else None}
    # The path above is a file in a container that does not keep files.
    # The bytes go in the row, which does. Only when there are bytes:
    # writing None here would erase a copy we already hold if a second
    # text-only message for the same bill ever came through.
    if pdf_bytes:
        stored["revised_bill_pdf_b64"] = base64.b64encode(pdf_bytes).decode("ascii")
        # Written beside the bytes and only beside them. A scan sent as a
        # PNG served back as application/pdf opens in nothing, and the
        # customer sees the same empty window as the fault reported on
        # 2026-12-23. Null means PDF, which is all the poller accepted
        # before images.
        stored["revised_bill_media_type"] = media_type or "application/pdf"

    if fee <= 0:
        NegotiationRepository.update_fields(
            neg["id"], revised_bill_markdown=bill_text, revised_bill_received_at=now,
            completion_fee=0.0, completion_paid=1, completion_paid_at=now, status="COMPLETED", **stored,
        )
        add_client_notice(neg["id"], "Negotiation complete", "No completion fee is due. Your new bill is available.")
        _acknowledge_revised_bill_quietly(neg, settled)
    else:
        NegotiationRepository.update_fields(
            neg["id"], revised_bill_markdown=bill_text, revised_bill_received_at=now,
            completion_fee=fee, status="AWAITING_COMPLETION_FEE", **stored,
        )
        add_client_notice(
            neg["id"],
            "Negotiation complete: completion fee due",
            f"The hospital has sent your revised bill. You saved ${savings:,.2f}. Pay the completion fee of ${fee:,.2f} to access your new bill. "
            "Any commitment fee you already paid is taken off at checkout.",
        )
        _acknowledge_revised_bill_quietly(neg, settled)
    return NegotiationRepository.get_negotiation(neg["id"])


class NegotiationService:
    def __init__(self, api_key: Optional[str] = None):
        self.api_key = api_key or OPENROUTER_API_KEY
        if not self.api_key:
            load_service_env(override=True)
            self.api_key = os.getenv("OPENROUTER_API_KEY", "")

    async def analyze_hospital_response(
        self,
        negotiation_id: str,
        hospital_message_text: str,
        sender_email: str = "billing@provider.example",
        subject: str = "RE: Medical Bill Dispute",
        inbound_message_id: Optional[str] = None,
        inbound_in_reply_to: Optional[str] = None,
        inbound_references: Optional[str] = None,
        attachments: Optional[List[Dict[str, Any]]] = None,
        file_kind: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        `file_kind` is what a person said an uploaded file is: "bill" or
        "letter". None is an email, where nobody has said and it is worked
        out. A bill is not sent to the model: its own figure governs, and a
        note typed beside it must not settle or counter the case.

        Analyzes an inbound response from the hospital billing department,
        persists the message to SQLite with RFC 5322 threading headers,
        evaluates deal quality, and in Auto-Pilot mode automatically accepts
        and dispatches confirmation on the same thread when a great deal is reached.
        """
        neg = NegotiationRepository.get_negotiation(negotiation_id)
        if not neg:
            raise ValueError(f"Negotiation {negotiation_id} not found.")

        current_offer = float(neg.get("current_offer", 0.0) or 0.0)
        current_demanded = float(neg.get("current_demanded_balance", 0.0) or 0.0)
        total_billed = float(neg.get("total_billed", current_demanded) or current_demanded)
        orig_balance = float(neg.get("original_balance_due", total_billed) or total_billed)
        patient_name = neg["patient_name"]
        provider_name = neg["provider_name"]
        account_number = neg["account_number"]
        tracking_code = neg["tracking_code"]
        auto_pilot_enabled = bool(neg.get("auto_pilot_enabled", 1))
        # Did anything go out to the provider in answer to this message?
        # Read at the end by acknowledge_promise_if_due: a counter, a
        # rebuttal or a settlement acceptance already tells them we read
        # their reply, so a thank-you behind it is a second email the
        # thread does not need.
        letter_sent = False

        # Update last_message_id on negotiation (and in-memory copy so auto-rebuttals
        # and auto-settlements thread directly onto the hospital's reply).
        if inbound_message_id:
            NegotiationRepository.update_threading(negotiation_id, last_message_id=inbound_message_id)
            neg["last_message_id"] = inbound_message_id

        prompt = f"""
Hospital / Provider: {provider_name}
Patient Name: {patient_name}
Account #: {account_number}
Tracking Code: {tracking_code}
Patient Original Balance: ${orig_balance:,.2f}
Patient Previous Settlement Offer: ${current_offer:,.2f}

INBOUND HOSPITAL MESSAGE:
\"\"\"
{hospital_message_text}
\"\"\"

Analyze this hospital response according to the JSON schema.
"""

        analysis_data = {}
        if file_kind == "bill":
            analysis_data = {
                "category": "ITEMIZED_BILL_PROVIDED",
                "summary": "The provider sent a bill, added to the case by our team.",
            }
        elif self.api_key:
            headers = {
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
                "HTTP-Referer": "https://billfixr.com",
                "X-Title": "BillFixr AI Negotiator"
            }
            for model_name in (REASONING_MODEL, FALLBACK_REASONING_MODEL):
                try:
                    payload = {
                        "model": model_name,
                        "messages": [
                            {"role": "system", "content": INBOUND_ANALYSIS_SYSTEM_PROMPT},
                            {"role": "user", "content": prompt}
                        ],
                        "temperature": 0.2,
                        "max_tokens": 2500
                    }

                    async with httpx.AsyncClient(timeout=45.0) as client:
                        resp = await client.post(OPENROUTER_URL, headers=headers, json=payload)
                        if resp.status_code == 200:
                            raw = (resp.json()["choices"][0]["message"]["content"] or "").strip()
                            if "```json" in raw:
                                raw = raw.split("```json")[1].split("```")[0].strip()
                            elif "```" in raw:
                                raw = raw.split("```")[1].split("```")[0].strip()
                            candidate = json.loads(raw)
                            if isinstance(candidate, dict) and "category" in candidate:
                                analysis_data = candidate
                                break
                except Exception as e:
                    print(f"Warning: Remote response analysis failed on {model_name} ({e}), trying fallback.")

        # Heuristic fallback if API analysis is empty
        if not analysis_data or "category" not in analysis_data:
            analysis_data = self._heuristic_analyze_response(
                hospital_message_text,
                current_offer,
                current_demanded,
                patient_name,
                provider_name,
                account_number
            )

        # Map category to updated negotiation status
        cat = analysis_data.get("category", "GENERAL_INQUIRY")
        status_map = {
            "OFFER_ACCEPTED": "HOSPITAL_ACCEPTED",
            "COUNTER_OFFER": "COUNTER_OFFER_RECEIVED",
            "CHARITY_CARE_DOCS_REQUESTED": "FINANCIAL_ASSISTANCE_REQUIRED",
            "ITEMIZED_BILL_PROVIDED": "ITEMIZED_BILL_RECEIVED",
            "DISPUTE_REJECTED": "DISPUTE_ESCALATION",
            "HIPAA_AUTH_REQUESTED": "HIPAA_AUTH_PENDING",
            "GENERAL_INQUIRY": "IN_REVIEW"
        }
        new_status = status_map.get(cat, "IN_REVIEW")
        # After settlement, an itemized or revised bill is the hospital's revised bill.
        # Every readable document on the message, because a photographed
        # bill is one file per page. `kind` is set by
        # collect_readable_attachments; a caller that predates it passes
        # filenames only, so fall back to the extension.
        #
        # A file a person called a letter is kept but is never a bill. A
        # scanned offer reading "new balance: $610.00" would otherwise be
        # priced, and the client charged for a bill nobody has sent.
        documents = [
            a
            for a in (attachments or [] if file_kind != "letter" else [])
            if a.get("kind") in ("pdf", "image") or a["filename"].lower().endswith(".pdf")
        ]
        # The bill has to be HERE, not promised -- see
        # revised_bill_has_arrived(). This used to accept a sentence
        # mentioning a revised bill, so "we will send it shortly" moved
        # the case to AWAITING_COMPLETION_FEE and billed the client for a
        # document nobody had sent.
        bill_is_here = file_kind != "letter" and revised_bill_has_arrived(
            hospital_message_text,
            cat,
            has_document=bool(documents),
            settled_amount=float(neg.get("settled_amount") or neg.get("current_offer") or 0.0),
            expected_account=neg.get("account_number"),
        )
        settlement_agreed = neg.get("status") == "SETTLEMENT_AGREED"

        # Read the attachment ONCE, here, before anything is decided.
        #
        # It used to be read inside process_revised_bill, which only ran
        # once a case had reached SETTLEMENT_AGREED. That is no longer
        # enough: a provider who simply reissues a lower bill never
        # produces an agreed figure, and from 2026-12-24 that document
        # may raise the fee on its own ("to make the payment the itemised
        # should also work like the new bill"). Whether it may do so
        # depends on what it SAYS, so it has to be read before the
        # question can be answered -- and read here rather than twice,
        # because for a photographed bill each read is a vision call.
        document_text = ""
        if bill_is_here and documents:
            try:
                if len(documents) == 1:
                    document_text = await read_attachment(
                        documents[0]["content"], documents[0]["filename"], documents[0].get("media_type")
                    )
                else:
                    document_text = await read_attachments(documents)
            except Exception as exc:
                # An unreadable attachment is a case for a person, not a
                # failed ingestion: the reply itself still has to be
                # recorded and answered.
                print(
                    f"[REVISED-BILL] {tracking_code}: could not read {len(documents)} attached file(s) ({exc})",
                    flush=True,
                )

        # When we agreed a figure, that figure governs and nothing here
        # changes. When we did not, the bill's own balance may stand in
        # for it -- but only when it is unambiguous. See
        # read_unagreed_balance: a fee charged on a misread number is
        # worse than no fee at all.
        unagreed = None
        if bill_is_here and not settlement_agreed:
            unagreed = read_unagreed_balance(
                f"{hospital_message_text}\n{document_text}",
                neg.get("original_balance_due") or neg.get("total_billed"),
            )
            analysis_data["unagreed_bill_reading"] = unagreed
            if unagreed["confident"]:
                # Adopt the provider's own figure as the settled amount,
                # which is what it is: the balance they are now asking
                # for. Everything downstream -- the fee, the check, the
                # letter -- then works off it unchanged.
                NegotiationRepository.update_fields(
                    neg["id"],
                    settled_amount=unagreed["balance"],
                    current_offer=unagreed["balance"],
                )
                neg["settled_amount"] = unagreed["balance"]
                neg["current_offer"] = unagreed["balance"]
                settlement_agreed = True

        is_revised_bill = bill_is_here and settlement_agreed
        withhold = False
        # Only a new bill goes on the case (2026-12-31). The old one sent
        # back is kept for staff, out of the customer's sight, and answered
        # below once the reply itself is recorded.
        repeat_bill = (
            bill_is_here
            and not is_revised_bill
            and bool(documents)
            and cat not in _NOT_A_BILL_CATEGORIES
            and _is_old_bill(neg, f"{hospital_message_text}\n{document_text}", unagreed)
        )
        if repeat_bill:
            withhold = True
            analysis_data["repeat_bill"] = True
        elif bill_is_here and not is_revised_bill:
            # The provider sent a bill we cannot price. Nothing is
            # charged and a person decides what the reduction was; until
            # then the file is kept on the reply but withheld, unless we
            # read it clearly as saving nothing. Silence here is what the
            # whole 2026-12-23 report was about, so the case says plainly
            # that it is waiting on us.
            withhold = bool(documents) and withholds_unpriced_bill(hospital_message_text, cat, unagreed)
            _hold_unpriced_bill(neg, unagreed, tracking_code, withheld=withhold)
            analysis_data["unpriced_bill_held"] = True
        if is_revised_bill:
            new_status = "AWAITING_COMPLETION_FEE"
        elif neg.get("status") == "SETTLEMENT_AGREED":
            # Other messages while we wait for the revised bill must not change the settlement status.
            new_status = "SETTLEMENT_AGREED"
        elif neg.get("status") in ("AWAITING_COMPLETION_FEE", "COMPLETED"):
            # The revised bill has already arrived; the only thing left is
            # the fee. A further note from the billing office -- "thanks",
            # "let us know if you need anything" -- is a GENERAL_INQUIRY,
            # which the map above sends to IN_REVIEW, and that silently
            # erased the one piece of state saying a fee was due.
            #
            # The damage was not cosmetic: pay/completion keyed off this
            # label, so the client paid and the engine refused to record
            # it (case ca38e385, 2026-12-23). That route no longer trusts
            # the label, but the label should also stop lying.
            new_status = neg["status"]
        elif withhold and new_status == "IN_REVIEW":
            # "The new bill is attached" is often classified as a general
            # inquiry. Left at IN_REVIEW, the provider is thanked for a
            # promise and chased for a bill they have already sent.
            new_status = "ITEMIZED_BILL_RECEIVED"
        analysis_data["new_status"] = new_status

        # If hospital revised the balance
        if analysis_data.get("revised_demanded_balance"):
            analysis_data["revised_balance"] = analysis_data["revised_demanded_balance"]

        # Persist inbound message to database
        msg_record = NegotiationRepository.add_message(
            negotiation_id=negotiation_id,
            direction="INBOUND",
            sender=sender_email or provider_name,
            recipient=patient_name,
            subject=subject,
            # The revised bill stays locked until the completion fee is paid, so its text is not kept in the thread.
            content_markdown=REVISED_BILL_PLACEHOLDER if is_revised_bill else hospital_message_text,
            analysis=analysis_data,
            proposed_action={
                "recommended_action": analysis_data.get("recommended_action"),
                "suggested_next_offer": analysis_data.get("suggested_next_offer", current_offer),
                "drafted_reply_markdown": analysis_data.get("drafted_reply_markdown")
            },
            status="RECEIVED",
            message_id_header=inbound_message_id,
            in_reply_to_header=inbound_in_reply_to,
            references_header=inbound_references,
            # Kept with the reply they came on -- an itemised statement,
            # a financial-assistance form, a corrected summary. All of it
            # used to be read for the revised-bill check and then thrown
            # away, so the case screen could say "The provider sent a
            # full line-by-line bill. We're auditing it" above nothing at
            # all (reported 2026-12-23).
            #
            # NOT when this message IS the revised bill. That document is
            # what the completion fee buys: it is stored on the
            # negotiation, behind the fee, and its body is replaced with
            # a placeholder here for exactly that reason. Putting it on
            # the message as well would hand it over through a route that
            # has no fee check, which is the paywall gone -- so the two
            # are deliberately exclusive.
            attachments=None if is_revised_bill else attachments,
            attachments_locked=withhold,
        )

        if is_revised_bill:
            document = combine_documents(documents)
            updated = await process_revised_bill(
                neg,
                hospital_message_text,
                document["content"] if document else None,
                document["filename"] if document else "revised_bill.pdf",
                document.get("media_type") if document else None,
                document_text=document_text,
            )
            return {"message_id": msg_record["id"], "analysis": analysis_data, "negotiation": updated}

        # Autopilot answers a rejected dispute on the same thread instead of waiting for a person.
        if cat == "DISPUTE_REJECTED" and auto_pilot_enabled and neg.get("status") not in STOP_FOLLOW_UP_STATUSES:
            if autopilot_blocked(neg):
                analysis_data["held_for_review"] = True
                analysis_data["held_for_review_reason"] = review_blockers(neg)
                hold_for_review(negotiation_id, neg)
            else:
                send_dispute_rebuttal(neg)
                letter_sent = True
                analysis_data["auto_pilot_executed"] = True

        # Record reply-verified hospital email in the self-growing DB directory
        # ONLY if it is a department/role mailbox (never a bounce, noreply, or
        # individual staff address) so future customers get a proven billing email.
        if sender_email and "@" in sender_email:
            from email.utils import parseaddr
            from engine.contact_search import is_role_address

            clean_sender = parseaddr(sender_email)[1].strip().lower()
            local_part = clean_sender.split("@", 1)[0] if "@" in clean_sender else ""
            is_system_bounce = any(
                bad in local_part for bad in ("mailer-daemon", "postmaster", "noreply", "no-reply", "donotreply", "bounce")
            )
            if (
                clean_sender
                and not clean_sender.endswith(".example")
                and not is_system_bounce
                and is_role_address(clean_sender)
            ):
                try:
                    NegotiationRepository.record_verified_provider_contact(
                        provider_name=provider_name,
                        billing_email=clean_sender,
                        source="reply_verified",
                    )
                except Exception:
                    pass

        # Evaluate Deal Quality & Multi-Round Policy Guardrails for Auto-Pilot
        counter_val = analysis_data.get("hospital_counter_amount") or analysis_data.get("revised_demanded_balance")
        if counter_val is not None:
            try:
                counter_val = float(counter_val)
            except (ValueError, TypeError):
                counter_val = None

        policy = evaluate_negotiation_policy(
            neg=neg,
            category=cat,
            counter_val=counter_val,
            orig_balance=orig_balance,
            current_offer=current_offer,
            is_great_deal_hint=analysis_data.get("is_great_deal") is True,
        )
        analysis_data["policy"] = policy

        is_great_deal = policy["action"] in ("ACCEPT", "HOLD_FOR_HUMAN_APPROVAL")
        accepted_figure = float(policy["accepted_amount"]) if policy.get("accepted_amount") is not None else current_offer
        if cat == "COUNTER_OFFER" and counter_val is not None and orig_balance > 0:
            analysis_data["savings_percentage"] = round(((orig_balance - counter_val) / orig_balance) * 100, 1)
            analysis_data["dollar_savings"] = round(orig_balance - counter_val, 2)
        if is_great_deal:
            analysis_data["is_great_deal"] = True
            analysis_data["deal_rating"] = "excellent"
        elif policy["action"] in ("COUNTER_MIDPOINT", "ESCALATE_SUPERVISORY"):
            analysis_data["suggested_next_offer"] = policy["suggested_next_offer"]

        # The middle of the playbook, which nothing used to act on.
        #
        # ACCEPT and HOLD_FOR_HUMAN_APPROVAL were wired up; DISPUTE_REJECTED
        # got a rebuttal. COUNTER_MIDPOINT -- a hospital that answers with a
        # figure that is simply too high, which is the ordinary case -- only
        # ever wrote a suggested figure into the record and stopped, so the
        # negotiation went no further until an admin opened the screen and
        # pressed Counter.
        #
        # ESCALATE_SUPERVISORY is deliberately NOT sent. It means the round
        # cap is reached, and the right next move is a person deciding
        # whether to keep going or close the case as disputed -- which is
        # exactly the manual ending asked for on 2026-12-15. It is recorded
        # and announced here instead, because until now reaching the cap
        # was silent.
        if (
            auto_pilot_enabled
            and not is_great_deal
            and policy["action"] == "COUNTER_MIDPOINT"
            and neg.get("status") not in STOP_FOLLOW_UP_STATUSES
        ):
            next_offer = float(policy.get("suggested_next_offer") or 0)
            # No room left to move. evaluate_negotiation_policy returns our
            # standing offer when the savings floor leaves nothing to give,
            # and re-sending the figure we already have on the table reads
            # to a billing office as a system stuck in a loop.
            if next_offer <= 0 or next_offer <= float(current_offer or 0):
                analysis_data["counter_not_sent"] = "no movement available within the savings floor"
            elif autopilot_blocked(neg):
                analysis_data["held_for_review"] = True
                analysis_data["held_for_review_reason"] = review_blockers(neg)
                hold_for_review(negotiation_id, neg)
            else:
                print(f"[AUTO-PILOT] {tracking_code}: countering ${next_offer:,.2f}.")
                send_counter_offer(neg, next_offer, float(counter_val or 0))
                letter_sent = True
                analysis_data["auto_pilot_executed"] = True
                analysis_data["new_status"] = "COUNTER_OFFER_SENT"

        if policy["action"] == "ESCALATE_SUPERVISORY" and not neg.get("escalated_at"):
            # Recorded without touching the status. HELD_FOR_REVIEW is in
            # STOP_FOLLOW_UP_STATUSES and approve_held_settlement() refuses
            # a hold carrying no agreed figure -- an escalation has none, so
            # parking it there would leave a case nobody could release. The
            # same trap the cadence hold documents in server.py.
            from datetime import datetime, timezone

            NegotiationRepository.update_fields(
                negotiation_id,
                escalated_at=datetime.now(timezone.utc).isoformat(),
                escalated_reason=str(policy.get("reason") or "")[:2000],
            )
            add_client_notice(
                negotiation_id,
                "Your case is with our team",
                "We've gone as far as the automatic negotiation goes on this one. "
                "A member of our team is reviewing where it stands and what to do next.",
            )
            analysis_data["escalated"] = True

        # AUTONOMOUS AUTO-PILOT SETTLEMENT (with review-hold & human-approval-threshold guardrails)
        if auto_pilot_enabled and is_great_deal and neg.get("status") not in STOP_FOLLOW_UP_STATUSES:
            if autopilot_blocked(neg) or policy["action"] == "HOLD_FOR_HUMAN_APPROVAL":
                analysis_data["held_for_review"] = True
                analysis_data["held_for_review_reason"] = (
                    review_blockers(neg) if autopilot_blocked(neg) else [policy["reason"]]
                )
                analysis_data["pending_settlement_amount"] = accepted_figure
                hold_for_review(negotiation_id, neg, pending_settlement=accepted_figure)
                print(f"[AUTO-PILOT HOLD] {tracking_code}: offer ${accepted_figure:,.2f} held for approval.")
            else:
                print(f"[AUTO-PILOT] {tracking_code}: accepting ${accepted_figure:,.2f} and requesting a revised bill.")
                settle_and_request_revised_bill(neg, accepted_figure)
                letter_sent = True
                analysis_data["auto_pilot_executed"] = True
                analysis_data["new_status"] = "SETTLEMENT_AGREED"

        # A counter or an acceptance above has already answered them.
        if repeat_bill and not letter_sent:
            letter_sent = answer_repeat_bill(NegotiationRepository.get_negotiation(negotiation_id))
            if letter_sent:
                analysis_data["auto_pilot_executed"] = True
                analysis_data["new_status"] = "COUNTER_OFFER_SENT"

        # Read back before the acknowledgement rather than after, for two
        # reasons that both show up in the letter: this record carries the
        # message that has just arrived, so last_provider_contact() names
        # the date the provider actually wrote rather than the one before
        # it; and it carries the status add_message has already applied,
        # which is the status the chase will read.
        updated_neg = NegotiationRepository.get_negotiation(negotiation_id)

        # A provider who tells us to wait is told that we heard them.
        # Reported 2026-12-22: the hospital confirmed the corrected bill
        # was coming and nothing went back at all, so the next thing on
        # the thread was a chase a fortnight later.
        current = updated_neg or neg
        current_status = (updated_neg or {}).get("status") or new_status
        try:
            acknowledged = acknowledge_promise_if_due(current, current_status, letter_sent)
        except Exception as exc:
            # A courtesy must never cost us the analysis. The reply is
            # already recorded and the status already applied; failing
            # the whole call here would leave the caller believing the
            # message was never ingested and re-ingest it.
            print(f"[PROMISE-ACK] {tracking_code}: acknowledgement failed ({exc})", flush=True)
            acknowledged = None
        if acknowledged:
            analysis_data["promise_acknowledged"] = acknowledged
            updated_neg = NegotiationRepository.get_negotiation(negotiation_id)

        # A provider who asked the patient for written authorisation is
        # answered too. Mutually exclusive with the acknowledgement above
        # by status, not by an elif: HIPAA_AUTH_PENDING is no longer in
        # ACKNOWLEDGE_STATUSES, and reading that as control flow here
        # would hide a change to either set.
        try:
            if answer_authorisation_request_if_due(current, current_status, letter_sent):
                analysis_data["authorisation_request_answered"] = True
                updated_neg = NegotiationRepository.get_negotiation(negotiation_id)
        except Exception as exc:
            print(f"[AUTH-REQUEST] {tracking_code}: answer failed ({exc})", flush=True)

        return {
            "message_id": msg_record["id"],
            "analysis": analysis_data,
            "negotiation": updated_neg
        }

    def _heuristic_analyze_response(
        self,
        text: str,
        current_offer: float,
        current_demanded: float,
        patient_name: str,
        provider_name: str,
        account_number: str
    ) -> Dict[str, Any]:
        """
        Fast heuristic analyzer for offline / fallback processing.
        """
        t = text.lower()
        # Look for dollar amounts: e.g. $250.00 or $1,250.00
        raw_amounts = re.findall(r"\$\s*([0-9,]+(?:\.[0-9]{2})?)", text)
        amounts = []
        for a in raw_amounts:
            try:
                amounts.append(float(a.replace(",", "")))
            except ValueError:
                pass
        
        is_explicit_rejection = any(
            w in t
            for w in [
                "remains due",
                "no billing error",
                "no error",
                "coded in accordance",
                "compliant",
                "unable to accept the requested reduction",
                "demand payment in full",
                "full balance remains due",
                "balance is due in full",
                "dispute is denied",
                "claim is denied",
            ]
        )
        is_rejected_or_counter = any(w in t for w in ["cannot accept", "unable to accept", "reject", "instead offer", "counter", "settlement of", "we can offer", "reduce the bill", "discount of"])
        is_accepted = (
            not is_explicit_rejection
            and any(
                w in t
                for w in [
                    "accept your",
                    "we accept",
                    "we have accepted",
                    "settle for your offer",
                    "offer has been accepted",
                    "accepted your settlement",
                    "agreed to your",
                    "agree to settle",
                    "settlement is approved",
                ]
            )
            and not any(neg in t for neg in ["cannot", "unable", "not accept", "decline", "reject"])
        )

        if is_accepted:
            cat = "OFFER_ACCEPTED"
            summary = "Hospital accepted the settlement offer."
            rec = "Auto-Pilot accepting offer and preparing direct provider payment instructions."
            draft = f"Thank you for confirming acceptance of our settlement offer of ${current_offer:,.2f}. Payment will be remitted directly to your billing department upon receipt of an amended zero-balance statement."
            revised_demanded = current_offer
            next_offer = current_offer
            is_great = True
            deal_rating = "excellent"
        elif any(w in t for w in AUTHORISATION_REQUEST_TOKENS):
            # Only the remote model produced HIPAA_AUTH_REQUESTED until
            # 2026-12-23, so whenever OpenRouter was down a hospital
            # demanding written authorisation was filed as a general
            # inquiry -- and now that a general inquiry draws an
            # acknowledgement, it would have drawn "we look forward to
            # your response" to a request for a signed form. That is the
            # brush-off answer_authorisation_request exists to avoid, so
            # the fallback has to recognise the request too.
            cat = "HIPAA_AUTH_REQUESTED"
            summary = "Hospital requires written patient authorisation before discussing the account."
            rec = "Obtain the patient's written authorisation. Nothing else moves until it exists."
            draft = None
            revised_demanded = current_demanded
            next_offer = current_offer
            is_great = False
            deal_rating = "neutral"
        elif any(w in t for w in ["charity", "financial assistance", "w-2", "tax return", "income verification", "sliding fee"]):
            cat = "CHARITY_CARE_DOCS_REQUESTED"
            summary = "Hospital requested documentation for Financial Assistance / Charity Care review."
            rec = "Submit W-2 and pay stubs for potential 100% write-off under the Financial Assistance Policy."
            draft = f"In response to your request, please find attached my financial verification documents to complete the Financial Assistance Policy (FAP) review for Account #{account_number}."
            revised_demanded = current_demanded
            next_offer = 0.00
            is_great = False
            deal_rating = "fair"
        elif is_explicit_rejection:
            # The hospital upholds its charges and offers no new figure.
            cat = "DISPUTE_REJECTED"
            summary = "Hospital rejected the dispute and demands the full balance."
            rec = "Send a rebuttal asking for the itemized bill and documentation."
            draft = None
            revised_demanded = current_demanded
            next_offer = current_offer
            is_great = False
            deal_rating = "neutral"
        elif is_rejected_or_counter:
            cat = "COUNTER_OFFER"
            candidate_counters = [amt for amt in amounts if abs(amt - current_offer) > 1.0]
            counter_val = candidate_counters[-1] if candidate_counters else (amounts[-1] if amounts else round(current_demanded * 0.70, 2))
            summary = f"Hospital countered with an offer of ${counter_val:,.2f}."
            next_offer = round((current_offer + counter_val) / 2, 2)
            
            savings_pct = round(((current_demanded - counter_val) / current_demanded) * 100, 1) if current_demanded > 0 else 0
            is_great = (savings_pct >= 40.0 or counter_val <= (current_offer * 1.5))
            deal_rating = "excellent" if is_great else "fair"

            rec = f"Hospital reduced bill to ${counter_val:,.2f} (Saving {savings_pct}%). " + ("Auto-Pilot accepts this great reduction." if is_great else f"Counter with ${next_offer:,.2f}.")
            draft = f"Thank you for your partial discount offer of ${counter_val:,.2f}. In the interest of an immediate resolution without regulatory dispute escalation, I am prepared to split the difference and remit an immediate settlement payment of ${next_offer:,.2f}."
            revised_demanded = counter_val
        elif any(w in t for w in ["itemized", "cpt", "ub-04", "charges breakdown"]):
            cat = "ITEMIZED_BILL_PROVIDED"
            summary = "Hospital acknowledged request and provided itemized line items."
            rec = "Run detailed CPT audit against newly itemized codes."
            draft = f"Thank you for providing the itemized billing documentation for Account #{account_number}. We are completing our audit and will submit our formal fee schedule adjustment request."
            revised_demanded = current_demanded
            next_offer = current_offer
            is_great = False
            deal_rating = "neutral"
        else:
            cat = "GENERAL_INQUIRY"
            summary = "Hospital acknowledged receipt of billing dispute."
            rec = "Follow up within 14 business days if no amended statement is received."
            draft = f"Thank you for confirming receipt of our dispute regarding Account #{account_number}. We look forward to your formal written determination."
            revised_demanded = current_demanded
            next_offer = current_offer
            is_great = False
            deal_rating = "neutral"

        return {
            "category": cat,
            "revised_demanded_balance": revised_demanded,
            "hospital_counter_amount": revised_demanded if cat == "COUNTER_OFFER" else None,
            "sentiment": "cooperative" if cat in ["OFFER_ACCEPTED", "COUNTER_OFFER"] else "neutral",
            "is_great_deal": is_great,
            "deal_rating": deal_rating,
            "summary": summary,
            "recommended_action": rec,
            "suggested_next_offer": next_offer,
            "drafted_reply_markdown": draft
        }
