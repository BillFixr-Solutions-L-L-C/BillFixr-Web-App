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
import email
from email.utils import parseaddr
import asyncio
import logging
from typing import List, Dict, Any, Optional
from engine.env import load_service_env

from database import NegotiationRepository
from engine.negotiator import NegotiationService

logger = logging.getLogger("billfixr.inbound")

def collect_pdf_attachments(msg) -> tuple[List[Dict[str, Any]], List[str]]:
    """The PDFs on a message, and the attachments that were left behind.

    Only PDFs are read. A hospital that scans a statement sends a PNG or a
    JPEG as often as a PDF, and this loop walked straight past those.

    Reported 2026-12-23: "the provider said the revised bill is sent but
    still saying pending". The body said "A revised bill is attached
    below"; the engine recorded 155 characters of cover note and nothing
    else. Nothing anywhere said whether nothing had been attached, or
    whether something had been attached and dropped -- the only way to
    find out was to open the mailbox by hand.

    So the second return value names what was refused. It does NOT widen
    what is accepted: reading an image bill is a separate piece of work,
    and an unreadable attachment that is merely LOGGED is still an
    unreadable attachment. It makes the question answerable from the
    service log.
    """
    attachments: List[Dict[str, Any]] = []
    skipped: List[str] = []
    for part in msg.walk():
        filename = part.get_filename() or ""
        ctype = part.get_content_type()
        if ctype == "application/pdf" or filename.lower().endswith(".pdf"):
            payload = part.get_payload(decode=True)
            if payload:
                attachments.append({"filename": filename or "attachment.pdf", "content": payload})
            else:
                # An attachment that decodes to nothing is not a bill, and
                # saying nothing about it is how this started.
                skipped.append(f"{filename or 'attachment.pdf'} ({ctype}, empty)")
            continue
        # A filename is what makes a part an attachment rather than the
        # body or a multipart wrapper.
        if filename:
            skipped.append(f"{filename} ({ctype})")
    return attachments, skipped


class InboundEmailPoller:
    def __init__(self):
        self._load_config()
        self.negotiation_service = NegotiationService()
        # Only one sync may run at a time. The background loop and the manual sync button can overlap,
        # and an AI analysis takes seconds, so both would otherwise ingest the same message.
        self._sync_lock = asyncio.Lock()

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
        """Blocking IMAP fetch run off the event loop via asyncio.to_thread."""
        mail = None
        raw_messages: List[bytes] = []
        try:
            mail = imaplib.IMAP4_SSL(self.imap_host, self.imap_port, timeout=15)
            mail.login(self.user, self.password)
            mail.select("inbox")

            status, data = mail.search(None, "ALL")
            if status != "OK" or not data[0]:
                return []

            mail_ids = data[0].split()
            recent_ids = mail_ids[-max_messages:]
            for mid in reversed(recent_ids):
                res, msg_data = mail.fetch(mid, "(RFC822)")
                if res == "OK" and msg_data and msg_data[0] and isinstance(msg_data[0], tuple):
                    raw_messages.append(msg_data[0][1])
        finally:
            if mail:
                try:
                    mail.logout()
                except Exception:
                    pass
        return raw_messages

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

            for raw_bytes in raw_messages:
                msg = email.message_from_bytes(raw_bytes)
                sender = msg.get("From", "")
                subject = msg.get("Subject", "")

                # Skip all messages sent by our own mailbox (including our Re: follow-ups
                # and rebuttals) so we never ingest our own outbound emails as hospital replies.
                sender_addr = parseaddr(sender)[1].strip().lower()
                if self.user and sender_addr == self.user.lower():
                    continue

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

                attachments, skipped = collect_pdf_attachments(msg)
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
                        continue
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
                        continue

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
                    continue
                tracking_code = tracking_code or neg.get("tracking_code") or ""

                # Check if this exact text is already in the negotiation timeline
                clean_text = self._clean_body(body)
                already_recorded = any(
                    inbound_msg_id and m.get("message_id_header") == inbound_msg_id for m in neg.get("messages", [])
                )
                for existing_msg in neg.get("messages", []):
                    if existing_msg.get("direction") == "INBOUND":
                        existing_content = existing_msg.get("content_markdown", "")
                        # Simple substring or length comparison to prevent double ingestion
                        # Exact match only. Partial matches wrongly skip replies that share a header block.
                        if clean_text == existing_content.strip():
                            already_recorded = True
                            break

                if already_recorded:
                    continue

                # Process through AI Negotiator (Auto-Pilot will auto-accept if great deal)
                logger.info(f"Ingesting inbound email from {sender} for negotiation {neg['id']} ({tracking_code})")
                print(f"📥 [INGESTED LIVE GMAIL REPLY] From: {sender} | Tracking: {tracking_code} | Msg-ID: {inbound_msg_id}")
                
                result = await self.negotiation_service.analyze_hospital_response(
                    negotiation_id=neg["id"],
                    hospital_message_text=clean_text,
                    sender_email=sender,
                    subject=subject,
                    inbound_message_id=inbound_msg_id,
                    inbound_in_reply_to=inbound_in_reply_to,
                    inbound_references=inbound_references,
                    attachments=attachments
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

        return processed

inbound_poller = InboundEmailPoller()
