"""Finds a hospital's billing email on the open web, and does not believe the model.

The federal registry has no email field for anyone, and the curated
directory covers a few dozen hospitals. But hospitals do publish billing
email addresses -- on their own websites, on a "Contact Billing" or
"Patient Financial Services" page. That is searchable, and this searches
it.

The whole design problem is that a letter sent to a wrong address is a
disclosure of someone's medical bill to a stranger. A language model asked
for an email address will produce one whether or not it exists, and a
plausible-looking `billing@<hospital>.org` is exactly the kind of thing it
invents. So nothing the model says is trusted on its own:

1. The model searches the web and must return the URL it read the address
   on, not just the address.
2. This module then fetches that URL itself and requires the email to
   appear, verbatim, in the page.
3. The page's domain must match the email's domain -- so the address was
   published by the organisation that owns it, on its own site.

An answer failing any of those is dropped, and the customer types the
address in by hand as before. False negatives are the acceptable failure
here: a hospital that publishes its billing address on a third-party page,
or as a Gmail account, will not be found. A wrong address that looks right
is not recoverable; a miss is.
"""

import html as html_lib
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from pydantic import BaseModel

from engine.env import load_service_env

load_service_env()

API_URL = "https://openrouter.ai/api/v1/chat/completions"

# Same provider the letter generator already uses, so this needs no new
# credential and no new vendor. The search itself is OpenRouter's
# `openrouter:web_search` server tool -- the older `web` plugin and the
# `:online` model suffix are deprecated.
MODEL = os.getenv("CONTACT_SEARCH_MODEL", "deepseek/deepseek-v4.1-flash")
FALLBACK_MODEL = os.getenv("CONTACT_SEARCH_FALLBACK_MODEL", "deepseek/deepseek-v3.2")
MAX_RESULTS = int(os.getenv("CONTACT_SEARCH_MAX_RESULTS", "5"))

# A customer is watching a spinner while this runs, and the search plus the
# model is the slow part. Past this, no email is a better answer than no
# answer.
TIMEOUT_SECONDS = float(os.getenv("CONTACT_SEARCH_TIMEOUT_SECONDS", "20"))
PAGE_TIMEOUT_SECONDS = float(os.getenv("CONTACT_SEARCH_PAGE_TIMEOUT_SECONDS", "6"))
TOTAL_BUDGET_SECONDS = float(os.getenv("CONTACT_SEARCH_BUDGET_SECONDS", "45"))

# The verification fetch reads an arbitrary URL the model chose, so it is
# capped: enough of a contact page to find an address in, not enough for a
# large download to tie the process up.
MAX_PAGE_BYTES = 2_000_000

CACHE_TTL_SECONDS = 60 * 60 * 24
# A search that completed and found nothing is remembered for much less: a
# hospital that publishes nothing today may publish tomorrow, and a lookup
# that merely had a bad run should not be locked in for a day.
EMPTY_CACHE_TTL_SECONDS = 60 * 60
CACHE_MAX_ENTRIES = 512
_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")

# --- what counts as a billing contact ------------------------------------
#
# An address is not a billing contact just because it is an address. On
# 2026-11-11 a search for Matthew Walker Comprehensive Health Center
# returned `shatiqua.jamerson@mwchc.org`, a named member of staff, read
# off npin.cdc.gov -- the CDC's prevention-services directory, which has
# nothing to do with billing. It reached the form as the hospital's
# support email.
#
# Two things were missing. Nothing here knew that a personal mailbox is
# the wrong kind of answer, and the domain check compares the email to the
# page it was found on, so an address on the provider's own domain
# published anywhere passes it.
#
# Writing to a named employee about someone else's medical bill is both
# likely to go unanswered and a disclosure to a person who never asked for
# it. So a personal-looking address is refused outright, confirmed or not.

# Local parts a hospital actually uses for money.
#
# Split by length, because substring matching is only safe for a word long
# enough to be unambiguous. "ar" (accounts receivable) as a substring
# matches Maria, Mark, Barbara and Garcia -- a test caught it classifying
# `maria-lopez@` as a billing department. Anything under six characters
# must therefore appear as a whole dot/underscore/hyphen-delimited segment,
# or be the entire local part.
_ROLE_SUBSTRINGS = (
    "billing", "billings", "patientaccounts", "patientaccount",
    "patientbilling", "patientfinancial", "patientfinance",
    "accounts", "accounting", "accountsreceivable",
    "financialservices", "financialassistance", "finance",
    "support", "customerservice", "customercare", "service",
    "contact", "enquiries", "inquiries", "helpdesk",
    "administration", "office", "reception",
    "payments", "paymybill", "selfpay", "collections", "cashier",
    "healthinfo", "medicalrecords", "privacy", "compliance",
)
_ROLE_SEGMENTS = frozenset(
    {"ar", "hr", "pfs", "bill", "bills", "info", "help", "admin", "pay", "billoffice"}
)
_SEGMENT_SPLIT = re.compile(r"[._\-+]")

# first.last, f.last, first_last, first-last: the shapes of a person.
_PERSONAL_SHAPE = re.compile(r"^[a-z]+[._\-][a-z]{2,}\d{0,3}$")


def _local_part(email: str) -> str:
    return email.split("@", 1)[0].lower()


def is_role_address(email: str) -> bool:
    """True when the local part names a function rather than a person."""
    local = _local_part(email)
    squashed = re.sub(r"[^a-z]", "", local)
    if any(word in squashed for word in _ROLE_SUBSTRINGS):
        return True
    segments = {part for part in _SEGMENT_SPLIT.split(local) if part}
    segments.add(squashed)
    return bool(segments & _ROLE_SEGMENTS)


def is_personal_address(email: str) -> bool:
    """True when the local part looks like somebody's name.

    A role word anywhere in it wins: `billing.office` is punctuated like a
    person and is not one, and `john.smith.billing` is a billing mailbox
    whoever it belongs to.
    """
    if is_role_address(email):
        return False
    local = _local_part(email)
    if _PERSONAL_SHAPE.match(local):
        return True
    # A bare single word that is not a role word -- `shatiqua`, `jsmith` --
    # cannot be told from a person, and guessing in this direction is the
    # expensive mistake.
    return bool(re.fullmatch(r"[a-z]{2,}\d{0,3}", local)) and len(local) > 2


SYSTEM_PROMPT = """You find how to contact a US hospital or clinic about a bill:
an email address, and the postal address a payment or a billing dispute should be sent to.

Rules:
- Search the web. Only report something you have actually seen on a page.
- It must be published on the provider's OWN website.
- Never construct, pattern-match or guess. "billing@" plus the hospital's
  domain is a guess unless you have seen that exact address.
- Report a department mailbox, never an individual member of staff.
- For the postal address, report the one the provider tells patients to send
  payments or billing correspondence to -- a "remit to", "mail your payment
  to" or patient-accounts address. This is often NOT the hospital's street
  address: large systems use a separate billing office or a PO box. If the
  only address published is the hospital's own location, report that and say
  so in `is_remit_to`.
- If you cannot find something, say so. Finding nothing is a correct answer.

Reply with JSON only, no prose and no code fences:
{"billing": {"email": "...", "source_url": "..."},
 "support": {"email": "...", "source_url": "..."},
 "billing_address": {"address": "...", "source_url": "...", "is_remit_to": true}}

Use null for any key you could not find. source_url must be the exact page
you read it on. Give the address on one line, including the ZIP code."""


class AddressFind(BaseModel):
    """A postal address to send a billing dispute to.

    Separate from the NPI registry's `mailing_address`, which is where the
    provider is registered -- usually the clinic itself. A health system
    tells patients to post payments somewhere else entirely: Mass General
    Brigham asks for mail to Patient Billing Solutions in Somerville, not
    to the hospital. Sending a dispute to the front desk of a hospital is
    how it goes unread.
    """

    address: str
    source_url: str
    page_domain: str
    # True when the provider presents this as where to send payments or
    # billing correspondence, rather than it being merely its street
    # address. The model is asked to distinguish them.
    is_remit_to: bool = False
    confirmed: bool = True
    reason: str = ""


class EmailFind(BaseModel):
    email: str
    source_url: str
    # Why this is trustworthy, in the order the checks ran. Carried so a
    # support question about a wrong address can be answered.
    page_domain: str
    # Whether every check passed. An address that fails one is still
    # returned -- see _verify -- but never as a confirmed one.
    confirmed: bool = True
    # Plain words for why it could not be confirmed, shown to the customer.
    reason: str = ""


def _normalize(text: str) -> str:
    return " ".join((text or "").lower().split())


# Second-level public suffixes, where "the last two labels" is the suffix
# itself and would treat every site under it as one organisation. Not the
# full Public Suffix List -- that needs a dependency and a data refresh --
# but the ones a US provider's mail is realistically published under.
_MULTI_LABEL_SUFFIXES = frozenset({
    "co.uk", "org.uk", "ac.uk", "gov.uk", "nhs.uk", "ltd.uk", "plc.uk",
    "com.au", "org.au", "net.au", "edu.au", "gov.au",
    "co.nz", "org.nz", "govt.nz", "ac.nz",
    "co.in", "org.in", "gov.in", "ac.in",
    "co.za", "org.za", "gov.za", "ac.za",
    "com.br", "org.br", "gov.br", "com.mx", "org.mx", "gob.mx",
    "co.jp", "or.jp", "ac.jp", "go.jp", "com.sg", "org.sg", "gov.sg",
    "ca.us", "state.us", "k12.us", "co.us",
})


def _registrable(host: str) -> str:
    """The organisation's domain: 'www.mwchc.org' -> 'mwchc.org',
    'www.foo.co.uk' -> 'foo.co.uk'.

    Still not the full Public Suffix List, which is why this is one check of
    three rather than the only one: the address must also appear verbatim on
    the page it cites.
    """
    labels = (host or "").lower().strip(".").split(".")
    if len(labels) < 2:
        return (host or "").lower()
    if ".".join(labels[-2:]) in _MULTI_LABEL_SUFFIXES and len(labels) >= 3:
        return ".".join(labels[-3:])
    return ".".join(labels[-2:])


def _ip_is_public(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return False
    # An IPv4-mapped IPv6 address ("::ffff:127.0.0.1") is judged by what it maps to.
    mapped = getattr(addr, "ipv4_mapped", None)
    if mapped is not None:
        addr = mapped
    return not (
        addr.is_private or addr.is_loopback or addr.is_link_local
        or addr.is_reserved or addr.is_multicast or addr.is_unspecified
    )


def _is_public_url(url: str) -> bool:
    """Refuse anything that is not a public http(s) address.

    The URL comes from a model, and this process then fetches it. Without
    this, a URL pointing at the container's own network would make the
    health of the deployment readable from outside it.
    """
    try:
        parsed = urllib.parse.urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    host = parsed.hostname
    if host in ("localhost",) or host.endswith(".localhost") or "." not in host:
        return False
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    return bool(infos) and all(_ip_is_public(info[4][0]) for info in infos)


def _chat(payload: Dict[str, Any], api_key: str) -> Dict[str, Any]:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        API_URL,
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://billfixr.com",
            "X-Title": "BillFixr provider contact search",
        },
    )
    with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as res:
        return json.loads(res.read().decode("utf-8", "replace"))


def _connect_public(host: str, port: int, timeout) -> socket.socket:
    """Resolve once, refuse anything non-public, and connect to the address
    that was checked.

    Checking a hostname and then letting the HTTP library resolve it again
    leaves a window where a DNS answer changes between the two (rebinding).
    Connecting to the very IP that passed closes it.
    """
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos or not all(_ip_is_public(info[4][0]) for info in infos):
        raise OSError(f"{host} does not resolve to a public address")
    last: Optional[OSError] = None
    for info in infos:
        try:
            return socket.create_connection((info[4][0], port), timeout)
        except OSError as err:
            last = err
    raise last or OSError(f"could not connect to {host}")


class _PublicHTTPConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = _connect_public(self.host, self.port, self.timeout)


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        sock = _connect_public(self.host, self.port, self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PublicHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_PublicHTTPConnection, req)


class _PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_PublicHTTPSConnection, req, context=self._context)


class _CheckedRedirect(urllib.request.HTTPRedirectHandler):
    """Every hop of a redirect chain must itself be a public http(s) URL.

    The first URL is vetted by _is_public_url, but a public page can answer
    302 -> http://169.254.169.254/ and the library would follow it. The
    connection classes above refuse non-public addresses at connect time;
    this refuses the redirect before a request is even built, and caps it.
    """

    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not _is_public_url(urllib.parse.urljoin(req.full_url, newurl)):
            raise urllib.error.URLError(f"redirect to a non-public address refused: {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch_page(url: str) -> str:
    opener = urllib.request.build_opener(
        _PublicHTTPHandler, _PublicHTTPSHandler(context=ssl.create_default_context()), _CheckedRedirect
    )
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; BillFixr/1.0; +https://billfixr.com)",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    )
    with opener.open(req, timeout=PAGE_TIMEOUT_SECONDS) as res:
        return res.read(MAX_PAGE_BYTES).decode("utf-8", "replace")


def _parse(content: str) -> Dict[str, Any]:
    """Pull the JSON object out of a model reply that may be wrapped in prose."""
    text = (content or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        return {}
    try:
        return json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return {}


_ZIP_RE = re.compile(r"\b\d{5}(?:-\d{4})?\b")


def _squash(text: str) -> str:
    """Lowercase, strip punctuation, collapse whitespace.

    A page writes an address across several lines, inside tags, with or
    without a comma after the city. Comparing the raw strings fails on
    formatting alone, which would reject addresses that are plainly there.
    """
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", (text or "").lower()).split())


def _verify_address(address: str, source_url: str, is_remit_to: bool) -> Optional[AddressFind]:
    """Check a postal address, and say so either way.

    Same contract as _verify for emails: an address that fails a check is
    still returned, marked unconfirmed with a reason, because the customer
    can open the page we could not. What is refused outright is an address
    with no ZIP code or no cited source -- the shapes of something invented
    rather than read.
    """
    address = " ".join((address or "").split())
    source_url = (source_url or "").strip()
    if not address or not source_url:
        return None

    zip_match = _ZIP_RE.search(address)
    # No ZIP is the giveaway. A real US billing address printed for
    # patients to post to always carries one, and a model asked for an
    # address it has not seen tends to produce a street and a city.
    if not zip_match:
        return None

    page_host = urllib.parse.urlparse(source_url).hostname or ""

    def unconfirmed(why: str) -> AddressFind:
        return AddressFind(
            address=address,
            source_url=source_url,
            page_domain=page_host,
            is_remit_to=is_remit_to,
            confirmed=False,
            reason=why,
        )

    if not _is_public_url(source_url):
        return unconfirmed("the page it cites is not a public web address")

    try:
        page = _fetch_page(source_url)
    except Exception as err:  # noqa: BLE001 -- a page we cannot read is a failed check
        return unconfirmed(f"its page could not be read ({type(err).__name__})")

    # The ZIP and something else both have to appear. The ZIP alone is
    # weak -- it covers a whole district -- so a second token from the
    # address has to be on the page too.
    #
    # That second token is NOT "the number the address starts with": a
    # billing address routinely starts with a department, as in "Patient
    # Billing Solutions, 399 Revolution Drive", or with "PO Box". An
    # earlier version anchored to the first character and rejected every
    # such address as unverifiable. So: any number in the address other
    # than the ZIP, and failing that its longest word.
    squashed_page = _squash(page)
    padded_page = f" {squashed_page} "
    zip_code = zip_match.group(0)
    has_zip = _squash(zip_code) in squashed_page

    zip_digits = set(re.findall(r"\d+", zip_code))
    numbers = [n for n in re.findall(r"\d{1,6}", address) if n not in zip_digits]
    if numbers:
        has_second = any(f" {n} " in padded_page for n in numbers)
    else:
        # A rural address with no number at all. Fall back to its longest
        # word, which is the street or the department name.
        words = sorted((w for w in _squash(address).split() if len(w) >= 5), key=len, reverse=True)
        has_second = bool(words) and f" {words[0]} " in padded_page

    if not (has_zip and has_second):
        return unconfirmed("it does not appear on the page it cites")

    return AddressFind(
        address=address,
        source_url=source_url,
        page_domain=page_host,
        is_remit_to=is_remit_to,
    )


def _verify(email: str, source_url: str) -> Optional[EmailFind]:
    """Check the address, and say so either way.

    This used to return None whenever a check failed, which threw the
    address away. In practice that meant throwing away almost all of them:
    of four real hospitals tested, one blocks this fetcher with a 403, one
    has a TLS chain that will not verify, one publishes on a domain that
    does not match its website, and one renders the address with JavaScript
    so it is not in the HTML at all. All four publish a billing address a
    person can read in a browser, and the customer is a person with a
    browser looking at a form they can edit.

    So an address that fails a check now comes back marked `confirmed=
    False` with a reason, and the person decides. What is still refused
    outright is an address that is not an address, or one with no cited
    source at all -- those are the shapes a model invents.

    The private-network guard stays absolute: an unconfirmable address is
    returned, but a URL pointing inside this network is never fetched.
    """
    email = (email or "").strip().strip(".,;:<>()[]").lower()
    source_url = (source_url or "").strip()
    # No email, not an email, or no page it came from: nothing to show.
    if not email or not _EMAIL_RE.fullmatch(email) or not source_url:
        return None

    # A named person is the wrong kind of answer and is refused outright,
    # confirmed or not. The dispute letter carries a patient name, an
    # account number and a balance; sending that to an employee who was
    # listed in some directory is a disclosure to someone who never asked
    # for it, and it will not be actioned either. See is_personal_address.
    if is_personal_address(email):
        return None

    page_host = urllib.parse.urlparse(source_url).hostname or ""
    unconfirmed = lambda why: EmailFind(  # noqa: E731
        email=email, source_url=source_url, page_domain=page_host, confirmed=False, reason=why
    )

    if not _is_public_url(source_url):
        # Never fetched. Returned unconfirmed so nothing disappears silently.
        return unconfirmed("the page it cites is not a public web address")

    email_domain = _registrable(email.split("@", 1)[1])
    if _registrable(page_host) != email_domain:
        # Common and often legitimate: a health system on a legacy mail
        # domain, e.g. partners.org published on massgeneralbrigham.org.
        return unconfirmed(f"it is published on {page_host}, not on its own domain")

    try:
        page = _fetch_page(source_url)
    except Exception as err:  # noqa: BLE001 -- a page we cannot read is a failed check, not an error
        return unconfirmed(f"its page could not be read ({type(err).__name__})")
    # Decode HTML entities (e.g. &#64;, &commat;) and URL-encoded mailto: links
    # so obfuscated addresses that are genuinely published on the page still confirm.
    searchable_page = urllib.parse.unquote(html_lib.unescape(page)).lower()
    if email not in searchable_page:
        return unconfirmed("it does not appear in the page it cites")

    return EmailFind(email=email, source_url=source_url, page_domain=page_host, confirmed=True)


def _annotation_urls(message: Dict[str, Any]) -> List[str]:
    """Pull cited URLs from OpenRouter's web_search message annotations."""
    urls: List[str] = []
    for ann in message.get("annotations") or []:
        if not isinstance(ann, dict):
            continue
        url = None
        if isinstance(ann.get("url_citation"), dict):
            url = ann["url_citation"].get("url")
        elif isinstance(ann.get("url"), str):
            url = ann.get("url")
        if isinstance(url, str) and url.strip().startswith(("http://", "https://")):
            urls.append(url.strip())
    return urls


def _fallback_source_url(email: str, citations: List[str]) -> str:
    """When the model omits source_url in JSON but OpenRouter returned web
    citations, pick the citation matching the email's domain (or the first)."""
    if not citations or "@" not in email:
        return ""
    email_domain = _registrable(email.split("@", 1)[1])
    for url in citations:
        host = urllib.parse.urlparse(url).hostname or ""
        if _registrable(host) == email_domain:
            return url
    return citations[0]


def _ask(question: str, api_key: str) -> Tuple[Dict[str, Any], bool]:
    """One search. Returns (whatever survived verification, whether the call worked).

    The flag matters to the caller: {} from a hospital that publishes
    nothing is an answer worth remembering, but {} from an OpenRouter
    outage is not, and caching it would make "no email" stick for a day.
    """
    models_to_try = [MODEL]
    if FALLBACK_MODEL and FALLBACK_MODEL != MODEL:
        models_to_try.append(FALLBACK_MODEL)

    data: Optional[Dict[str, Any]] = None
    for model_name in models_to_try:
        payload = {
            "model": model_name,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": question},
            ],
            "tools": [{"type": "openrouter:web_search", "parameters": {"max_results": MAX_RESULTS}}],
            "temperature": 0,
        }
        try:
            candidate = _chat(payload, api_key)
        except Exception:  # noqa: BLE001 -- try fallback model before giving up
            continue
        if isinstance(candidate, dict) and candidate.get("error"):
            # OpenRouter reports some rejections as HTTP 200 with an error body.
            continue
        data = candidate
        break

    if data is None:
        return {}, False

    choices = data.get("choices") or []
    message = choices[0].get("message", {}) if choices else {}
    content = (message.get("content") if isinstance(message, dict) else "") or ""
    citations = _annotation_urls(message) if isinstance(message, dict) else []
    parsed = _parse(content)

    found: Dict[str, Any] = {}
    for kind in ("billing", "support"):
        block = parsed.get(kind)
        if not isinstance(block, dict):
            continue
        raw_email = str(block.get("email") or "").strip()
        raw_url = str(block.get("source_url") or "").strip()
        if raw_email and not raw_url and citations:
            raw_url = _fallback_source_url(raw_email, citations)
        checked = _verify(raw_email, raw_url)
        if checked:
            found[kind] = checked

    postal = parsed.get("billing_address")
    if isinstance(postal, dict):
        raw_addr = str(postal.get("address") or "").strip()
        raw_url = str(postal.get("source_url") or "").strip() or (citations[0] if citations else "")
        checked_address = _verify_address(
            raw_addr,
            raw_url,
            bool(postal.get("is_remit_to")),
        )
        if checked_address:
            found["billing_address"] = checked_address
    return found, True


def _better_address(candidate: Optional["AddressFind"], incumbent: Optional["AddressFind"]) -> bool:
    """A remit-to address beats the hospital's street address; confirmed
    beats unconfirmed; anything beats nothing."""
    if candidate is None:
        return False
    if incumbent is None:
        return True
    if candidate.is_remit_to != incumbent.is_remit_to:
        return candidate.is_remit_to
    return bool(candidate.confirmed) and not incumbent.confirmed


def _better(candidate: Optional["EmailFind"], incumbent: Optional["EmailFind"]) -> bool:
    """Is `candidate` a better answer than what we already have?

    Confirmed beats unconfirmed; anything beats nothing. Both are already
    role addresses by the time they reach here -- _verify refuses personal
    ones -- so this only has to rank how well each was checked.
    """
    if candidate is None:
        return False
    if incumbent is None:
        return True
    return bool(candidate.confirmed) and not incumbent.confirmed


def search_emails(provider_name: str, address: Optional[str] = None) -> Dict[str, Any]:
    """Billing and support email for one provider, or {} -- never a guess.

    Searches more than once. The first pass is a plain question and finds
    the easy cases; if it comes back without a confirmed billing address,
    two further passes aim at where hospitals actually publish one -- the
    "pay my bill" page, and patient financial services -- before giving up.

    What it will not do is keep asking until the model produces something.
    Every answer still goes through _verify, a personal mailbox is refused
    outright, and running out of attempts with nothing found is a correct
    outcome: the customer types the address in. A wrong address that looks
    right is not recoverable, and a letter sent to one discloses a
    patient's bill to a stranger.

    Each pass costs a web search, so it stops the moment it has a
    confirmed billing address, and the whole thing is cached per provider.
    """
    if os.getenv("CONTACT_SEARCH_DISABLED", "").strip():
        return {}
    api_key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        load_service_env()
        api_key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if not api_key or not (provider_name or "").strip():
        return {}

    key = f"{_normalize(provider_name)}|{_normalize(address or '')}"
    hit = _cache.get(key)
    if hit:
        age = time.time() - hit[0]
        if age < (CACHE_TTL_SECONDS if hit[1] else EMPTY_CACHE_TTL_SECONDS):
            return hit[1]
        _cache.pop(key, None)

    name = provider_name.strip()
    # The address is what keeps this on the right building. Searching a
    # name alone returned the Nashville campus for a Smyrna clinic.
    where = f"\nAddress on the bill: {address.strip()}" if (address or "").strip() else ""

    # Each attempt looks somewhere different. Repeating the same question
    # would only re-roll the same answer at the same cost.
    attempts = [
        f"Hospital or clinic: {name}{where}\n\n"
        "Find the billing department email, and the patient support email if there is one.",

        f"Hospital or clinic: {name}{where}\n\n"
        "Look specifically at this provider's own website: its \"Pay My Bill\", \"Billing\", "
        "\"Patient Billing\" or \"Contact Us\" page. Report the billing email address printed "
        "on that page, and the page's URL. A department mailbox only -- do not report an "
        "individual member of staff's address.",

        f"Hospital or clinic: {name}{where}\n\n"
        "Look for this provider's Patient Financial Services, Patient Accounts or Business "
        "Office contact details, on its own website. Report the department email address and "
        "the exact page URL. Do not report a named person's address, and do not guess.",
    ]
    max_attempts = max(1, min(len(attempts), int(os.getenv("CONTACT_SEARCH_MAX_ATTEMPTS", "3"))))

    found: Dict[str, Any] = {}
    any_failed = False
    started_at = time.monotonic()
    for idx, question in enumerate(attempts[:max_attempts]):
        if idx > 0 and (time.monotonic() - started_at) >= TOTAL_BUDGET_SECONDS:
            break
        result, worked = _ask(question, api_key)
        any_failed = any_failed or not worked
        for kind in ("billing", "support"):
            if _better(result.get(kind), found.get(kind)):
                found[kind] = result[kind]
        if _better_address(result.get("billing_address"), found.get("billing_address")):
            found["billing_address"] = result["billing_address"]
        # A confirmed billing address is the answer this exists to get.
        # Anything further would be spending a search to improve a field
        # that is already as good as this can make it.
        billing = found.get("billing")
        if billing and billing.confirmed:
            break

    # Never remember "nothing" when part of the search did not run: that is
    # an outage, not a finding.
    if found or not any_failed:
        if len(_cache) >= CACHE_MAX_ENTRIES:
            _cache.pop(min(_cache, key=lambda k: _cache[k][0]), None)
        _cache[key] = (time.time(), found)
    return found


_CRAWL_PATHS = ("/billing", "/pay-my-bill", "/patient-billing", "/contact", "/contact-us", "/financial-assistance")
_PLACEHOLDER_LOCALS = frozenset({"youremail", "yourname", "example", "test", "noreply", "no-reply", "donotreply", "webmaster"})


def crawl_provider_domain(domain_or_url: str, max_pages: int = 4) -> Dict[str, Any]:
    """Directly crawls common billing/contact pages on a provider's own domain
    to find published role emails that search snippets missed."""
    if os.getenv("CONTACT_SEARCH_DISABLED", "").strip():
        return {}
    raw = (domain_or_url or "").strip()
    if not raw:
        return {}
    if not raw.startswith(("http://", "https://")):
        raw = f"https://{raw}"
    parsed = urllib.parse.urlparse(raw)
    host = parsed.hostname or ""
    if not host or not _is_public_url(raw):
        return {}

    base = f"{parsed.scheme}://{host}"
    target_domain = _registrable(host)
    candidate_urls = [raw] + [f"{base}{p}" for p in _CRAWL_PATHS if f"{base}{p}" != raw]

    found: Dict[str, Any] = {}
    fetched = 0
    for url in candidate_urls:
        if fetched >= max_pages or (found.get("billing") and found.get("support")):
            break
        if not _is_public_url(url):
            continue
        fetched += 1
        try:
            page = _fetch_page(url)
        except Exception:
            continue
        decoded = urllib.parse.unquote(html_lib.unescape(page))
        for raw_email in _EMAIL_RE.findall(decoded):
            addr = raw_email.strip().strip(".,;:<>()[]").lower()
            if "@" not in addr:
                continue
            local, dom = addr.split("@", 1)
            if local in _PLACEHOLDER_LOCALS or _registrable(dom) != target_domain:
                continue
            if is_personal_address(addr):
                continue
            find = EmailFind(email=addr, source_url=url, page_domain=host, confirmed=True)
            if any(w in local for w in ("billing", "bill", "account", "finance", "pfs", "pay", "ar")):
                found.setdefault("billing", find)
            else:
                found.setdefault("support", find)
    return found


def probe() -> Dict[str, Any]:
    """Can this deployment run a contact search at all? Never raises.

    Same reason as the registry probe: every test runs against a recorded
    reply, so nothing else would notice that the key is missing, that egress
    to OpenRouter is blocked, or that this account cannot use the web search
    tool -- all three of which look exactly like a hospital that publishes
    no email.

    So the probe asks the way a real lookup asks, web search tool included.
    That costs a search's worth of credit per call, which is why this is
    opt-in via ?check=contact-search and not part of the route Render polls.
    """
    if os.getenv("CONTACT_SEARCH_DISABLED", "").strip():
        return {"reachable": False, "disabled": True}
    if not os.getenv("OPENROUTER_API_KEY", "").strip():
        return {"reachable": False, "disabled": False, "error": "OPENROUTER_API_KEY is not set"}

    started = time.time()
    try:
        data = _chat(
            {
                "model": MODEL,
                "messages": [{"role": "user", "content": "Reply with the single word: ok"}],
                # The same server tool a real lookup uses, at the smallest
                # size it comes in. A plain chat ping would pass on a key
                # that cannot run a web search at all -- and that is the
                # failure this probe exists to catch, because it reaches the
                # customer as "this hospital publishes no email".
                "tools": [{"type": "openrouter:web_search", "parameters": {"max_results": 1}}],
                "max_tokens": 16,
            },
            os.environ["OPENROUTER_API_KEY"],
        )
    except Exception as err:  # noqa: BLE001 -- a health check reports, it does not fail
        return {
            "reachable": False,
            "disabled": False,
            "error": type(err).__name__,
            "elapsed_ms": int((time.time() - started) * 1000),
        }

    # OpenRouter answers some rejections with HTTP 200 and an error in the
    # body -- an unavailable tool among them. So a request that completed is
    # not the same as a search this account is allowed to run.
    rejected = data.get("error") if isinstance(data, dict) else None
    if rejected:
        message = rejected.get("message") if isinstance(rejected, dict) else rejected
        return {
            "reachable": False,
            "disabled": False,
            "error": str(message)[:200],
            "elapsed_ms": int((time.time() - started) * 1000),
        }

    return {
        "reachable": True,
        "disabled": False,
        "model": MODEL,
        "web_search": True,
        "elapsed_ms": int((time.time() - started) * 1000),
    }
