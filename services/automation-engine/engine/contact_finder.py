"""
Looks up a hospital's billing contacts, from a sourced directory first and the federal NPI registry second.

It never guesses. A field the provider does not publish comes back empty
with a note saying so. Hospitals rarely publish a billing email, so most
matches return a postal address and a phone number but no email.

Two sources, in this order:

1. engine/provider_directory.json -- hand-curated, each field traced to the
   hospital's own pages. It is the only source that can carry a billing
   EMAIL, because no public dataset has one. It covers a few dozen
   hospitals, so it cannot be the only source.
2. The NPPES registry (engine/nppes.py) -- CMS's record of every enumerated
   US provider. It gives a mailing address, phone and fax for essentially
   any US facility, which is what makes this work for a hospital nobody has
   curated. It has no email field at all.
3. A web search (engine/contact_search.py) -- for the email the first two
   cannot give. Hospitals publish billing addresses on their own sites even
   though no dataset collects them. The model must say which page it read
   the address on, and that page is then fetched and checked here, so what
   comes back is an address the provider published on its own domain, not
   an address a model produced.

So a directory hit and a registry hit answer different questions, and the
registry never overwrites a curated field. A registry-only answer is enough
to post a letter and to ring the billing line; it is not enough to send an
email, and `billing_email` stays None so the send path still refuses rather
than mailing a guess.
"""

import json
import os
import re
from typing import Any, Dict, List, Optional

from pydantic import BaseModel

from . import contact_search, nppes
from .nppes import ProviderCandidate

DIRECTORY_PATH = os.getenv("PROVIDER_DIRECTORY_PATH") or os.path.join(os.path.dirname(__file__), "provider_directory.json")


class ProviderContact(BaseModel):
    provider_name: Optional[str] = None
    billing_email: Optional[str] = None
    support_email: Optional[str] = None
    phone: Optional[str] = None
    billing_url: Optional[str] = None
    sources: List[str] = []
    verification_status: str = "unverified"  # "verified", "listed", or "unverified"
    notes: str = ""
    # From the NPI registry. A postal address is the one contact detail that
    # is available for almost every US provider, so it is what a customer
    # whose hospital publishes no email is left with.
    mailing_address: Optional[str] = None
    # Where the provider tells patients to POST a payment or a billing
    # dispute. Distinct from mailing_address, which is where it is
    # registered -- usually the clinic itself. A health system routes
    # billing mail somewhere else entirely, and a dispute sent to a
    # hospital's front desk goes unread. Null when none was found.
    billing_address: Optional[str] = None
    billing_address_source_url: Optional[str] = None
    # False when the address was found but could not be checked against
    # the page that published it. Still returned, same as an email.
    billing_address_confirmed: bool = True
    billing_address_unconfirmed_reason: Optional[str] = None
    # True when it is presented as a "remit to"/"mail your payment to"
    # address rather than simply the provider's street address.
    billing_address_is_remit_to: bool = False
    npi: Optional[str] = None
    facility_type: Optional[str] = None
    fax: Optional[str] = None
    # Other facilities that matched the name. One hospital registers several
    # NPIs -- the hospital, its lab, its clinic -- so the caller confirms
    # rather than having one picked for them.
    candidates: List[ProviderCandidate] = []
    # The page a searched-for email was read from, when the email came from
    # the web rather than the directory. Kept so a wrong address can be
    # traced to what published it.
    email_source_url: Optional[str] = None
    # False when the address was found but a check on it did not pass. It
    # is still returned: the customer can read the page we could not, and
    # the alternative is showing them nothing. `email_unconfirmed_reason`
    # says which check failed, in words meant for them.
    email_confirmed: bool = True
    email_unconfirmed_reason: Optional[str] = None


def _normalize(text: str) -> str:
    return " ".join(re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).split())


def _mentions_state(address: str, states: List[str]) -> bool:
    for state in states:
        # Two-letter codes match as whole uppercase words ("NY"), names match in any case.
        pattern = rf"\b{state}\b" if len(state) == 2 else rf"\b{re.escape(state)}\b"
        flags = 0 if len(state) == 2 else re.IGNORECASE
        if re.search(pattern, address, flags):
            return True
    return False


class ProviderContactFinder:
    def __init__(self, directory_path: Optional[str] = None):
        with open(directory_path or DIRECTORY_PATH, encoding="utf-8") as f:
            self.providers: List[Dict[str, Any]] = json.load(f)["providers"]

    def _match(self, name: str, address: Optional[str]) -> Optional[Dict[str, Any]]:
        clean_name = _normalize(name)
        for entry in self.providers:
            if not any(re.search(rf"\b{re.escape(_normalize(k))}\b", clean_name) for k in entry["keywords"]):
                continue
            # A similar name in another state is a different hospital. Without an address we cannot tell.
            if address and entry.get("states") and not _mentions_state(address, entry["states"]):
                continue
            return entry
        return None

    def find_contact(self, provider_name: str, address: Optional[str] = None) -> ProviderContact:
        if not (provider_name or "").strip():
            return ProviderContact(notes="No hospital name was given. Enter the hospital's billing email yourself.")

        entry = self._match(provider_name, address)
        registry = nppes.resolve(provider_name, address)

        # Check the self-growing DB of reply-verified hospital emails (addresses
        # that actually answered a previous negotiation).
        db_verified = None
        try:
            from database import NegotiationRepository
            db_verified = NegotiationRepository.find_verified_provider_contact(provider_name)
        except Exception:
            db_verified = None

        if entry is None:
            result = self._from_registry(provider_name, address, registry)
            if db_verified and db_verified.get("billing_email") and not result.billing_email:
                result.billing_email = db_verified["billing_email"]
                result.verification_status = "verified"
                result.email_confirmed = True
                result.provider_name = result.provider_name or db_verified.get("provider_name") or provider_name.strip()
                result.notes = (
                    f"Reply-verified billing email ({db_verified['billing_email']}) from prior hospital correspondence."
                    + (f" {result.notes}" if result.notes else "")
                )
            return result

        # A curated field is traced to the hospital's own page by hand, so
        # it wins. The search (and optional domain crawl) only fills what the entry does not have.
        searched = (
            contact_search.search_emails(provider_name, address)
            if not (entry.get("billing_email") and entry.get("support_email"))
            else {}
        )
        if not entry.get("billing_email") and not searched.get("billing") and entry.get("billing_url"):
            crawled = contact_search.crawl_provider_domain(entry["billing_url"])
            for k in ("billing", "support"):
                if crawled.get(k) and not searched.get(k):
                    searched[k] = crawled[k]
        billing = searched.get("billing")
        support = searched.get("support")
        billing_email = (
            entry.get("billing_email")
            or (db_verified.get("billing_email") if db_verified else None)
            or (billing.email if billing else None)
        )
        support_email = entry.get("support_email") or (support.email if support else None)

        notes = entry.get("notes", "")
        if not billing_email:
            notes = (notes + " " if notes else "") + "This hospital publishes no billing email. Use the phone number or its billing page, or enter an email yourself."
        elif not entry.get("billing_email") and billing:
            notes = (notes + " " if notes else "") + f"Billing email found on {billing.page_domain}."
            if not billing.confirmed:
                notes += f" It could not be confirmed because {billing.reason} - check it before sending."
        if not address and entry.get("states"):
            notes = (notes + " " if notes else "") + "No address was given, so confirm this is the right location."

        # The registry fills the gaps the curated entry leaves and never
        # overwrites it: a field traced to the hospital's own page beats a
        # field the hospital self-reported to CMS and may not have touched
        # in years.
        best = registry[0] if registry else None
        return ProviderContact(
            provider_name=entry["name"],
            billing_email=billing_email,
            support_email=support_email,
            phone=entry.get("phone") or (best.phone if best else None),
            billing_url=entry.get("billing_url"),
            sources=entry.get("sources", [])
            + ([best.source_url] if best and best.source_url else [])
            + [f.source_url for f in (billing, support) if f],
            verification_status=entry.get("verification_status", "unverified"),
            notes=notes,
            mailing_address=best.mailing_address if best else None,
            npi=best.npi if best else None,
            facility_type=best.facility_type if best else None,
            fax=best.fax if best else None,
            candidates=registry,
            email_source_url=(billing.source_url if billing and not entry.get("billing_email") else None),
            # A curated address was checked by a person, so it stands on
            # that regardless of what the search did.
            email_confirmed=(
                True
                if entry.get("billing_email")
                else (billing.confirmed if billing else True)
            ),
            email_unconfirmed_reason=(
                billing.reason
                if billing and not entry.get("billing_email") and not billing.confirmed
                else None
            ),
        )

    def _from_registry(
        self, provider_name: str, address: Optional[str], registry: List[ProviderCandidate]
    ) -> ProviderContact:
        """An answer for a hospital nobody has curated: the registry, plus a search for the email."""
        # The registry has no email field, so this is the only way most
        # hospitals get one at all. It is checked against the page it was
        # published on before it reaches here -- see contact_search.
        searched = contact_search.search_emails(provider_name, address)
        billing = searched.get("billing")
        support = searched.get("support")
        postal = searched.get("billing_address")
        found_note = ""
        if billing:
            found_note = f" Billing email found on {billing.page_domain}."
        elif support:
            found_note = f" Support email found on {support.page_domain}."

        if not registry:
            if not (billing or support or postal):
                return ProviderContact(
                    notes=(
                        f"No billing contact was found for '{provider_name}', in our directory, in the "
                        "federal NPI registry, or on the web. BillFixr does not guess hospital contacts. "
                        "Check the spelling against the name printed on the bill, or enter the billing "
                        "email yourself."
                    )
                )
            # CMS does not know this provider under that name, but its own
            # site publishes an address. That is enough to send to, and it
            # is the only thing a send actually requires.
            return ProviderContact(
                provider_name=provider_name.strip(),
                billing_email=billing.email if billing else None,
                support_email=support.email if support else None,
                sources=[f.source_url for f in (billing, support) if f],
                verification_status="listed",
                notes=(
                    "Not found in the federal NPI registry, so there is no postal address or phone "
                    "number for this one." + found_note
                ).strip(),
                email_source_url=(billing or support).source_url if (billing or support) else None,
                billing_address=postal.address if postal else None,
                billing_address_source_url=postal.source_url if postal else None,
                billing_address_confirmed=postal.confirmed if postal else True,
                billing_address_unconfirmed_reason=(
                    postal.reason if postal and not postal.confirmed else None
                ),
                billing_address_is_remit_to=postal.is_remit_to if postal else False,
            )

        best = registry[0]
        notes = (
            f"Found in the federal NPI registry (NPI {best.npi})"
            + (f", listed as a {best.facility_type.lower()}" if best.facility_type else "")
            + "."
        )
        if postal:
            notes += (
                f" Billing mail goes to: {postal.address}."
                if postal.is_remit_to
                else f" Address published on {postal.page_domain}: {postal.address}."
            )
            if not postal.confirmed:
                notes += f" That address could not be confirmed because {postal.reason}."
        if billing or support:
            notes += found_note
            picked = billing or support
            if not picked.confirmed:
                notes += (
                    f" The address could not be confirmed because {picked.reason}"
                    " - open the page and check it before sending."
                )
        else:
            notes += (
                " The registry carries no email address and none was found on the hospital's own site, "
                "so the postal address and phone number below are what it has. Ring the billing line "
                "for an email, or post the letter."
            )
        if len(registry) > 1:
            notes += f" {len(registry) - 1} other facility match this name - check this is the right one."
        if not address:
            notes += " No address was given, so confirm this is the right location."

        return ProviderContact(
            provider_name=best.name,
            billing_email=billing.email if billing else None,
            support_email=support.email if support else None,
            phone=best.phone,
            billing_url=None,
            sources=([best.source_url] if best.source_url else [])
            + [f.source_url for f in (billing, support) if f],
            # "listed", never "verified": the registry half is self-reported
            # to CMS and goes stale -- it shows a Chicago fax for a hospital
            # in Tennessee. A searched email is checked against the page
            # that published it, and email_source_url says which page that
            # was, but nobody has read it by hand either.
            verification_status="listed",
            notes=notes,
            mailing_address=best.mailing_address,
            npi=best.npi,
            facility_type=best.facility_type,
            fax=best.fax,
            candidates=registry,
            email_source_url=(billing or support).source_url if (billing or support) else None,
            email_confirmed=(billing or support).confirmed if (billing or support) else True,
            email_unconfirmed_reason=(
                (billing or support).reason
                if (billing or support) and not (billing or support).confirmed
                else None
            ),
            billing_address=postal.address if postal else None,
            billing_address_source_url=postal.source_url if postal else None,
            billing_address_confirmed=postal.confirmed if postal else True,
            billing_address_unconfirmed_reason=(
                postal.reason if postal and not postal.confirmed else None
            ),
            billing_address_is_remit_to=postal.is_remit_to if postal else False,
        )
