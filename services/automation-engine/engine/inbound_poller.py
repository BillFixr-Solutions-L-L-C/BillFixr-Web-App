"""
Inbound Gmail Poller Service for BillFixr.
Connects via IMAP SSL (imap.gmail.com:993) using configured credentials
to fetch real inbound replies from hospital billing departments, parse tracking tokens,
and feed messages into the AI Negotiator.
"""

import os
import re
import html as html_lib
import imaplib
import time
import email
from email.utils import parseaddr
import asyncio
import logging
from itertools import zip_longest
from typing import List, Dict, Any, Optional
from engine.env import load_service_env

from database import NegotiationRepository
from engine.negotiator import NegotiationService

logger = logging.getLogger("billfixr.inbound")

# What the vision extractor can actually read. PIL opens all of these, and
# process_file_to_images sends anything that is not a PDF straight through
# as an image.
#
# Deliberately a set of extensions AND a set of MIME types: a billing
# portal that sends application/octet-stream is saved by the filename, and
# a scanner that attaches "scan" with no extension at all is saved by the
# type. Both happen.
READABLE_IMAGE_TYPES = {
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
    "image/gif",
    "image/tiff",
    "image/bmp",
}
READABLE_IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".tiff", ".tif", ".bmp")


def _attachment_kind(filename: str, ctype: str) -> Optional[str]:
    """"pdf", "image", or None for something we cannot read."""
    name = (filename or "").lower()
    if ctype == "application/pdf" or name.endswith(".pdf"):
        return "pdf"
    if ctype in READABLE_IMAGE_TYPES or name.endswith(READABLE_IMAGE_EXTENSIONS):
        return "image"
    return None


def as_attachment(filename: str, ctype: str, kind: str, content: bytes) -> Dict[str, Any]:
    """One readable file, in the shape the negotiator takes, however it arrived."""
    return {
        "filename": filename or ("attachment.pdf" if kind == "pdf" else "attachment.png"),
        "content": content,
        "kind": kind,
        # Its own type where that is a real one, so a PDF sent as
        # octet-stream is still stored as a PDF.
        "media_type": ctype if _attachment_kind("", ctype) else (
            "application/pdf" if kind == "pdf" else "image/png"
        ),
    }


def _env_seconds(name: str, default: float) -> float:
    """A positive number of seconds from the environment, or the default.

    Tunable without a deploy, because the right fetch budget depends on
    what a billing office is sending this week -- a thread of five-photo
    scans is a different proposition from one of plain replies. A blank,
    a zero or something unparseable means "use the default" rather than
    "wait forever" or "give up instantly".
    """
    try:
        value = float(os.getenv(name, "") or default)
    except ValueError:
        return default
    return value if value > 0 else default


def collect_readable_attachments(msg) -> tuple[List[Dict[str, Any]], List[str]]:
    """The documents on a message we can read, and the ones we cannot.

    Until 2026-12-23 this took PDFs and nothing else, and said nothing
    about the rest.

    Reported that day: "the provider said the revised bill is sent but
    still saying pending". The body read "A revised bill is attached
    below"; the engine recorded 155 characters of cover note. A billing
    office that scans a statement sends a PNG or a JPEG as often as a PDF
    -- Segun's own test upload two days earlier was a `.png` -- and every
    one of those was walked straight past.

    The vision extractor has always read images: `process_file_to_images`
    sends any non-PDF through as one, which is how an uploaded photo of a
    bill is read in the first place. The gap was never the reader. It was
    this loop.

    Each returned attachment carries its `media_type`, because the bytes
    are stored and served back later and a PNG served as a PDF opens in
    nothing.

    Anything still unreadable -- a .docx, a spreadsheet, a PDF that
    decodes to nothing -- is named in the second return value rather than
    dropped in silence.
    """
    attachments: List[Dict[str, Any]] = []
    skipped: List[str] = []
    for part in msg.walk():
        filename = part.get_filename() or ""
        ctype = part.get_content_type()
        kind = _attachment_kind(filename, ctype)
        if kind is None:
            # A filename is what makes a part an attachment rather than
            # the body or a multipart wrapper.
            if filename:
                skipped.append(f"{filename} ({ctype})")
            continue
        payload = part.get_payload(decode=True)
        if not payload:
            # An attachment that decodes to nothing is not a bill, and
            # saying nothing about it is how this started. This is the
            # worst of the lot: it looks like it was read.
            skipped.append(f"{filename or 'attachment'} ({ctype}, empty)")
            continue
        attachments.append(as_attachment(filename, ctype, kind, payload))
    return attachments, skipped


class InboundEmailPoller:
    def __init__(self):
        self._load_config()
        self.negotiation_service = NegotiationService()
        # What went wrong on the last sync, or None. See the handler at
        # the end of _sync_inbound_emails_locked.
        self.last_sync_error: Optional[str] = None
        # Whether the mailbox has been read since this process started. A
        # restart clears last_sync_error too, so without this a service that
        # has not looked yet reads the same as one that looked and is fine.
        self.has_read_inbox = False
        # Set by the fetch when mail was waiting and none of it could be read.
        self._fetch_failure: Optional[str] = None
        # Mail already dealt with, by its UID in the mailbox, and the UIDs of
        # the messages the last fetch returned, in the same order. Nothing
        # here marks mail as seen, so without this every poll downloaded the
        # latest fifty messages again and loaded a negotiation, scans and
        # all, for each. That held the service up for over a minute in every
        # one and a half (2027-01-01).
        self._handled: set[bytes] = set()
        self._fetched_uids: List[bytes] = []
        self._uidvalidity: Any = None
        # Only one sync may run at a time. The background loop and the manual sync button can overlap,
        # and an AI analysis takes seconds, so both would otherwise ingest the same message.
        self._sync_lock = asyncio.Lock()

    def seconds_until_next_poll(self) -> float:
        """30 seconds, or ten minutes once the mail host has refused the login.

        A refused login does not fix itself between two polls, and signing in
        120 times an hour to an account that is locked is what a mail host
        takes for an attack.
        """
        refused = re.search(r"authentication|login", self.last_sync_error or "", re.IGNORECASE)
        return 600.0 if refused else 30.0

    def unread_reason(self) -> Optional[str]:
        """Why we cannot say whether a provider has replied, or None if we can.

        Asked before anything that rests on a provider's silence. From
        2026-12-26 the mail host refused every login, and the clock went on
        counting towards "we have not heard from you" letters to hospitals
        that had written back. With no mailbox set up there is nothing to
        wait for, so that is not a reason.
        """
        if not self.is_configured():
            return None
        if self.last_sync_error:
            return self.last_sync_error
        if not self.has_read_inbox:
            return "The mailbox has not been read since the service started."
        return None

    def _load_config(self):
        load_service_env(override=True)
        self.imap_host = os.getenv("IMAP_HOST", "imap.gmail.com")
        self.imap_port = int(os.getenv("IMAP_PORT", "993"))
        self.user = os.getenv("SMTP_USER", "").strip()
        raw_pw = os.getenv("SMTP_PASSWORD", "").strip()
        self.password = raw_pw.replace(" ", "")

    def is_configured(self) -> bool:
        self._load_config()
        # TESTING keeps every inbox check (background loop and the watch) off the live mailbox.
        return bool(self.user and self.password) and not os.getenv("TESTING")

    def _backfill_attachments(self, recorded, attachments, tracking_code) -> bool:
        """Fill in files on a reply recorded before attachments were kept.

        This poller re-reads the latest messages in the mailbox on every
        run and skips the ones it already has, so the files on a reply
        ingested before 2026-12-23T20:32Z would never be stored at all --
        they would sit in the inbox being re-read and thrown away on
        every poll. That is not hypothetical: five JPEG photos of a
        five-page itemised bill were logged as refused on poll after
        poll, while the case screen said the provider had sent a
        line-by-line bill and offered nothing to open.

        Deliberately does NOT re-run the analysis. The reply has already
        been classified, answered and acted on; running it again would
        spend a model call, risk a second letter and could move the
        status. The only thing missing is the files.

        The corrected bill is excluded, and this is the guard that keeps
        the completion fee intact through the backfill. A message the
        engine recognised as that bill carries the placeholder in place
        of its text precisely because the document is withheld until the
        fee is paid; attaching its file here would hand it over through
        a route that checks no fee at all.

        False only when it failed and is worth another try.
        """
        from engine.negotiator import REVISED_BILL_PLACEHOLDER

        if not recorded or not attachments:
            return True
        # Already has them, so there is nothing to fill and a re-poll
        # must not disturb the positions the web app's links are built
        # from.
        if recorded.get("attachments"):
            return True
        if (recorded.get("content_markdown") or "").strip() == REVISED_BILL_PLACEHOLDER:
            print(
                f"[INBOUND] {tracking_code}: not backfilling the corrected bill's file; "
                "that document is released by the completion fee.",
                flush=True,
            )
            return True
        try:
            # Not analysed here, so not priced either: a bill filled in
            # this way is withheld until someone has said what it saves.
            category = (recorded.get("analysis") or {}).get("category")
            filled = NegotiationRepository.backfill_message_attachments(
                recorded["id"], attachments, locked=category == "ITEMIZED_BILL_PROVIDED"
            )
        except Exception as exc:
            # A backfill is a repair, never a reason to fail a poll that
            # has other mail to get through.
            print(f"[INBOUND] {tracking_code}: attachment backfill failed ({exc})", flush=True)
            return False
        if filled:
            print(
                f"[INBOUND] {tracking_code}: attached {filled} file(s) to a reply recorded before "
                "attachments were kept.",
                flush=True,
            )
        return True

    def _clean_body(self, raw_body: str) -> str:
        """Strips quoted reply threads and email footer signatures."""
        lines = []
        for line in raw_body.splitlines():
            # Stop if we hit Gmail's quoted reply line: On ... wrote:
            if re.match(r"^On\s+.+wrote:$", line.strip(), re.IGNORECASE):
                break
            # Skip standard quoted lines
            if line.strip().startswith(">"):
                continue
            lines.append(line)
        cleaned = "\n".join(lines).strip()
        return cleaned or raw_body.strip()

    def resolve_negotiation_for_reply(
        self,
        tracking_code: Optional[str],
        in_reply_to: str = "",
        references: str = "",
    ) -> Optional[Dict[str, Any]]:
        """Resolves a negotiation by tracking code first, falling back to RFC 5322
        In-Reply-To / References headers when a hospital portal strips the subject tag."""
        if tracking_code:
            neg = NegotiationRepository.get_negotiation(tracking_code)
            if neg:
                return neg
        header_tokens: List[str] = []
        for header_val in (in_reply_to, references):
            if header_val:
                header_tokens.extend(re.findall(r"<[^>]+>", header_val))
                stripped = header_val.strip()
                if stripped and stripped not in header_tokens:
                    header_tokens.append(stripped)
        matched_id = NegotiationRepository.find_id_by_message_id(header_tokens)
        if matched_id:
            return NegotiationRepository.get_negotiation(matched_id)
        return None

    def _extract_tracking_code(self, subject: str, body: str) -> Optional[str]:
        # Pattern: BFX-XXXXX-XXXXXX
        match = re.search(r"BFX-[A-Z0-9]{4,10}-[A-Z0-9]{4,10}", subject, re.IGNORECASE)
        if match:
            return match.group(0).upper()
        match = re.search(r"BFX-[A-Z0-9]{4,10}-[A-Z0-9]{4,10}", body, re.IGNORECASE)
        if match:
            return match.group(0).upper()
        return None

    def _html_to_text(self, raw_html: str) -> str:
        """Minimal HTML-to-text converter for HTML-only hospital portal replies."""
        cleaned = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", raw_html or "")
        cleaned = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</tr>|</li>", "\n", cleaned)
        cleaned = re.sub(r"<[^>]+>", " ", cleaned)
        cleaned = html_lib.unescape(cleaned)
        lines = [" ".join(line.split()) for line in cleaned.splitlines()]
        return "\n".join(line for line in lines if line).strip()

    def _fetch_recent_raw_messages(self, max_messages: int) -> List[bytes]:
        """Blocking IMAP fetch run off the event loop via asyncio.to_thread.

        Returns whatever it managed to read, newest first, rather than
        all or nothing.

        That distinction is the whole of this function's history. It used
        to fetch up to fifty full RFC822 messages on a fifteen-second
        socket timeout, inside a single try whose failure threw every
        message away -- including the ones already in hand. On
        2026-12-23 a provider began replying with phone photos of an
        itemised bill, five JPEGs a message, and the inbox filled with
        multi-megabyte mail. Every poll then died the same way:

            22:50-23:00Z  x22  Error during IMAP sync: The read
                               operation timed out

        Twenty-two failures in ten minutes, against a poll every thirty
        seconds. That is not a degraded inbox, it is no inbox: for hours
        no provider reply was ingested at all, and the one symptom
        anybody could see was a bill that would not appear.

        So: a per-message failure stops the run and keeps what was read,
        the newest message is read first so a budget spent part-way
        through still advances the thread, and the whole fetch is bounded
        by time rather than by faith that fifty messages fit in fifteen
        seconds. The next poll picks up where this one stopped.

        A timeout leaves imaplib's connection mid-response, so the loop
        does not try to carry on down the same socket after one -- the
        following command would read the tail of the last reply.
        """
        mail = None
        raw_messages: List[bytes] = []
        self._fetch_failure = None
        self._fetched_uids = []
        timeout = _env_seconds("IMAP_TIMEOUT_SECONDS", 60.0)
        deadline = time.monotonic() + _env_seconds("IMAP_FETCH_BUDGET_SECONDS", 90.0)
        try:
            mail = imaplib.IMAP4_SSL(self.imap_host, self.imap_port, timeout=timeout)
            mail.login(self.user, self.password)
            mail.select("inbox")

            # UIDs are only good for as long as the mailbox says they are.
            uidvalidity = mail.response("UIDVALIDITY")[1]
            if uidvalidity != self._uidvalidity:
                self._handled.clear()
                self._uidvalidity = uidvalidity

            status, data = mail.uid("SEARCH", None, "ALL")
            if status != "OK" or not data[0]:
                return []

            mail_ids = data[0].split()
            recent_ids = [uid for uid in mail_ids[-max_messages:] if uid not in self._handled]
            for mid in reversed(recent_ids):
                if time.monotonic() >= deadline:
                    print(
                        f"[INBOUND] Fetch budget spent after {len(raw_messages)} message(s); "
                        "the rest wait for the next poll.",
                        flush=True,
                    )
                    break
                try:
                    res, msg_data = mail.uid("FETCH", mid, "(RFC822)")
                except Exception as exc:
                    # Keep what we have. Throwing it away is what turned
                    # one heavy message into a dead mailbox.
                    print(
                        f"[INBOUND] Stopped fetching after {len(raw_messages)} message(s): "
                        f"{type(exc).__name__}: {exc}",
                        flush=True,
                    )
                    if not raw_messages:
                        self._fetch_failure = f"{type(exc).__name__}: {exc}"
                    break
                if res == "OK" and msg_data and msg_data[0] and isinstance(msg_data[0], tuple):
                    raw_messages.append(msg_data[0][1])
                    self._fetched_uids.append(mid)
        finally:
            if mail:
                try:
                    mail.logout()
                except Exception:
                    pass
        return raw_messages

    def _read_reply(self, raw_bytes: bytes) -> tuple[Optional[Dict[str, Any]], bool]:
        """One message from the mailbox: a new reply to act on, or None.

        The second value is whether a message with nothing to act on is done
        with for good, so the next poll need not download it again.
        """
        msg = email.message_from_bytes(raw_bytes)
        sender = msg.get("From", "")
        subject = msg.get("Subject", "")

        # Skip all messages sent by our own mailbox (including our Re: follow-ups
        # and rebuttals) so we never ingest our own outbound emails as hospital replies.
        sender_addr = parseaddr(sender)[1].strip().lower()
        if self.user and sender_addr == self.user.lower():
            return None, True

        # Extract plain text body, falling back to HTML-only bodies (common in hospital portals)
        body = ""
        html_body = ""
        if msg.is_multipart():
            for part in msg.walk():
                ctype = part.get_content_type()
                cdispo = str(part.get("Content-Disposition"))
                if "attachment" in cdispo:
                    continue
                if ctype == "text/plain" and not body:
                    payload = part.get_payload(decode=True)
                    if payload:
                        body = payload.decode("utf-8", errors="ignore")
                elif ctype == "text/html" and not html_body:
                    payload = part.get_payload(decode=True)
                    if payload:
                        html_body = payload.decode("utf-8", errors="ignore")
        else:
            payload = msg.get_payload(decode=True)
            if payload:
                decoded = payload.decode("utf-8", errors="ignore")
                if msg.get_content_type() == "text/html":
                    html_body = decoded
                else:
                    body = decoded

        if not body.strip() and html_body.strip():
            body = self._html_to_text(html_body)

        attachments, skipped = collect_readable_attachments(msg)
        if skipped:
            print(
                f"[INBOUND] Ignored {len(skipped)} attachment(s) this poller cannot read: "
                + ", ".join(skipped)
            )

        # Extract RFC 5322 threading headers before matching so replies
        # that dropped the tracking tag from the subject can still match
        # by In-Reply-To / References.
        inbound_msg_id = (msg.get("Message-ID") or "").strip()
        inbound_in_reply_to = (msg.get("In-Reply-To") or "").strip()
        inbound_references = (msg.get("References") or "").strip()

        tracking_code = self._extract_tracking_code(subject, body)
        neg = self.resolve_negotiation_for_reply(
            tracking_code,
            in_reply_to=inbound_in_reply_to,
            references=inbound_references,
        )
        if not neg:
            if not tracking_code:
                return None, True
            # A BFX- code in a reply means this engine sent that
            # letter, so having no negotiation for it is never
            # normal: either the store was wiped, or it was
            # restored from before the letter went out. Nothing can
            # be attributed without the row -- the case id lived on
            # it -- so recording it and saying so is the most that
            # can be done here.
            #
            # Said once per message, not once per poll. This loop
            # re-reads the latest fifteen messages every run and
            # marks nothing as seen, so a dead reply sitting in the
            # inbox used to log the same error on every sync --
            # which at a 30-minute cadence is 48 a day, and trains
            # everyone to scroll past engine errors.
            # Already judged and dismissed by a person. The
            # message stays in the mailbox -- nothing here marks
            # mail seen -- so without this check the next sync
            # puts it straight back on the worklist and the
            # health count climbs off zero again.
            message_key = (inbound_msg_id or "").strip() or f"{tracking_code}|{sender}"
            if NegotiationRepository.is_unmatched_reply_resolved(message_key):
                return None, True

            first_time = NegotiationRepository.record_unmatched_reply(
                tracking_code=tracking_code,
                sender=sender,
                subject=subject or "",
                message_id=inbound_msg_id,
            )
            if first_time:
                logger.error(
                    "Reply for tracking code %s from %s matches no negotiation. "
                    "A letter was sent under this code and its record is gone, so this "
                    "reply cannot be processed.",
                    tracking_code,
                    sender,
                )
                print(
                    f"UNMATCHED REPLY: {tracking_code} from {sender} - no negotiation on record",
                    flush=True,
                )
            else:
                logger.debug(
                    "Unmatched reply %s from %s seen again; already on record.",
                    tracking_code,
                    sender,
                )
            # Looked at again next time: its record may yet be restored.
            return None, False
        tracking_code = tracking_code or neg.get("tracking_code") or ""

        # Check if this exact text is already in the negotiation timeline
        clean_text = self._clean_body(body)
        already_recorded = False
        recorded_as = None
        for m in neg.get("messages", []):
            if inbound_msg_id and m.get("message_id_header") == inbound_msg_id:
                already_recorded = True
                recorded_as = m
                break
        if not already_recorded:
            for existing_msg in neg.get("messages", []):
                if existing_msg.get("direction") == "INBOUND":
                    existing_content = existing_msg.get("content_markdown", "")
                    # Simple substring or length comparison to prevent double ingestion
                    # Exact match only. Partial matches wrongly skip replies that share a header block.
                    if clean_text == existing_content.strip():
                        already_recorded = True
                        recorded_as = existing_msg
                        break

        if already_recorded:
            return None, self._backfill_attachments(recorded_as, attachments, tracking_code)

        return {
            "neg": neg,
            "tracking_code": tracking_code,
            "sender": sender,
            "subject": subject,
            "clean_text": clean_text,
            "message_id": inbound_msg_id,
            "in_reply_to": inbound_in_reply_to,
            "references": inbound_references,
            "attachments": attachments,
        }, False

    async def sync_inbound_emails(self, max_messages: int = 50) -> List[Dict[str, Any]]:
        """
        Polls Gmail inbox via IMAP SSL and processes matching replies.
        Runs one sync at a time.
        """
        async with self._sync_lock:
            return await self._sync_inbound_emails_locked(max_messages)

    async def _sync_inbound_emails_locked(self, max_messages: int = 50) -> List[Dict[str, Any]]:
        if not self.is_configured():
            logger.warning("IMAP not configured. Skipping sync.")
            return []

        processed = []
        try:
            raw_messages = await asyncio.to_thread(self._fetch_recent_raw_messages, max_messages)

            for raw_bytes, uid in zip_longest(raw_messages, self._fetched_uids[: len(raw_messages)]):
                # Off the event loop: parsing megabytes of scans and loading
                # the negotiation both block, and the web app is waiting on
                # the same loop to open a bill.
                reply, settled = await asyncio.to_thread(self._read_reply, raw_bytes)
                if reply is None:
                    if settled and uid:
                        self._handled.add(uid)
                    continue
                neg, tracking_code = reply["neg"], reply["tracking_code"]
                sender, subject, clean_text = reply["sender"], reply["subject"], reply["clean_text"]
                inbound_msg_id = reply["message_id"]

                # Process through AI Negotiator (Auto-Pilot will auto-accept if great deal)
                logger.info(f"Ingesting inbound email from {sender} for negotiation {neg['id']} ({tracking_code})")
                print(f"📥 [INGESTED LIVE GMAIL REPLY] From: {sender} | Tracking: {tracking_code} | Msg-ID: {inbound_msg_id}")
                
                result = await self.negotiation_service.analyze_hospital_response(
                    negotiation_id=neg["id"],
                    hospital_message_text=clean_text,
                    sender_email=sender,
                    subject=subject,
                    inbound_message_id=inbound_msg_id,
                    inbound_in_reply_to=reply["in_reply_to"],
                    inbound_references=reply["references"],
                    attachments=reply["attachments"],
                )

                processed.append({
                    "tracking_code": tracking_code,
                    "negotiation_id": neg["id"],
                    "sender": sender,
                    "subject": subject,
                    "cleaned_body": clean_text,
                    "analysis": result.get("analysis"),
                    "updated_status": result.get("negotiation", {}).get("status")
                })

        except Exception as e:
            logger.error(f"Error during IMAP sync: {e}")
            print(f"Error during IMAP sync: {e}")
            # Recorded, not just logged. /api/negotiations/sync-inbox
            # reported {"status": "success", "new_messages_processed": 0}
            # for a sync that had died on a read timeout and read
            # nothing at all -- indistinguishable, to the only caller
            # who can see it, from an inbox with no new mail. Twenty-two
            # of those an hour said nothing was wrong.
            self.last_sync_error = f"{type(e).__name__}: {e}"
        else:
            # Mail was waiting and none of it could be read. Not an empty inbox.
            self.last_sync_error = self._fetch_failure
            if not self.last_sync_error:
                self.has_read_inbox = True

        return processed

inbound_poller = InboundEmailPoller()
