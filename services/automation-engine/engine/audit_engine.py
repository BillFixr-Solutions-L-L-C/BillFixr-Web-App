"""
Medical Bill Audit Engine for BillFixr.
Performs deterministic and heuristic audits on extracted medical bill line items.
Identifies:
- Duplicate billings
- Unbundling violations (NCCI edits, routine supplies, incidental monitoring)
- Upcoding risk (e.g., Level 5 ER code 99285 for non-emergent presentations)
- Chargemaster markup / Fair Market Value deviations
- No Surprises Act compliance violations
- 501(r) Charity Care qualifications

Every finding carries:
- statute: a citation taken from the closed CITATIONS list below (never free text)
- source: where the benchmark rate came from, if one was used
- confidence: "high" when the rule is structural and fully sourced,
  "needs_review" when it relies on keywords, estimates, or an unverified rate.
  Only "high" findings go into the dispute letter.
"""

import json
import os
import re
from typing import List, Dict, Any, Optional

from engine.cms_tables import (
    USPSTF_PREVENTIVE_CODES,
    cms_tables,
    has_bypass_modifier,
    split_code_and_modifiers,
)
from engine.eob_reconciler import reconcile_bill_with_eob
from engine.provider_eligibility import eligibility_registry

# Two different questions, which used to share one switch.
#
# AUTOPILOT_HOLD_FOR_REVIEW did both: it filtered the letter down to
# high-confidence findings AND froze autopilot while anything was below
# high. They are not the same decision -- "what may we put in writing to a
# provider" is about the strength of a claim, "may the case move by
# itself" is about whether a person needs to look first -- and welded
# together you could not answer one without answering the other.
#
# LETTER_HIGH_CONFIDENCE_ONLY now carries the first. It defaults to
# whatever AUTOPILOT_HOLD_FOR_REVIEW is set to, so a deploy that sets only
# the old variable behaves exactly as it did before this split.
#
# Read per call, not bound at import: a module-level constant means the
# value a process started with is the value it keeps, so changing it in
# the dashboard appears to do nothing until someone redeploys. That has
# now cost this codebase five separate bugs.


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).strip() == "1"


def autopilot_holds_for_review() -> bool:
    """Whether autopilot refuses to send while a finding is below `high`."""
    return _flag("AUTOPILOT_HOLD_FOR_REVIEW", "0")


def letter_high_confidence_only() -> bool:
    """Whether the dispute letter carries only `high`-confidence findings."""
    return _flag("LETTER_HIGH_CONFIDENCE_ONLY", os.getenv("AUTOPILOT_HOLD_FOR_REVIEW", "0"))


def findings_for_letter(issues: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """The findings that go into the dispute letter."""
    if letter_high_confidence_only():
        return [i for i in issues if i.get("confidence") == "high"]
    return list(issues)


BENCHMARKS_PATH = os.path.join(os.path.dirname(__file__), "benchmarks.json")
with open(BENCHMARKS_PATH, encoding="utf-8") as _f:
    BENCHMARKS = json.load(_f)["procedures"]

# Closed list of citations. Findings and the LLM letter may only use these.
# The text carries over from earlier versions and still needs legal review.
CITATIONS = {
    "itemized_statement": "Patient right to itemized statement; 42 CFR § 482.13(a)(1)",
    "duplicate": "Standard billing correctness (duplicate line items)",
    "ncci_supplies": "CMS NCCI Policy Manual, Chapter 1 & Medically Unlikely Edits (MUE)",
    "ncci_pulse_ox": "CMS National Correct Coding Initiative (NCCI) PTP Edits",
    "ncci_general": "CMS NCCI General Correct Coding Policies",
    "global_surgery": "Medicare Global Surgery Guidelines (CMS Claims Processing Manual Chapter 12)",
    "em_coding": "AMA CPT Evaluation & Management Coding Guidelines",
    "price_transparency": "Hospital Price Transparency Rule (45 CFR Part 180)",
    "nsa": "Consolidated Appropriations Act 2021 (No Surprises Act, 42 U.S.C. § 300gg-111)",
    "credit_balance": "Standard medical accounting practice (credit balance reconciliation)",
    "fqhc": "Section 330 of the Public Health Service Act (42 U.S.C. § 254b)",
    "aca_preventive": "Affordable Care Act (42 U.S.C. § 300gg-13 / PHSA Section 2713)",
    "charity_501r": "Internal Revenue Code Section 501(r)(4)",
}

# Share of a 99285 charge treated as the expected reduction when recoded to a lower level.
UPCODE_ESTIMATED_REDUCTION = 0.70
# Share of the patient balance treated as disputed for the NSA, FQHC, and sliding-scale findings.
NSA_DISPUTED_SHARE = 0.50
FQHC_DISPUTED_SHARE = 0.60
SLIDING_SCALE_DISPUTED_SHARE = 0.60
# Rough 2026 HHS poverty guideline used for the charity-care estimate (approximate).
FPL_BASE = 15600
FPL_PER_EXTRA_PERSON = 5400

# Known bundling rules: {Code: {bundled_items: [...], reason: "..."}}
# "confidence" is "high" only where the bundling is structural rather than context-dependent.
BUNDLING_RULES = {
    "99070": {
        "title": "Unbundled Medical Supplies / Tray",
        "description": "Routine disposable supplies (IV tubing, catheters, sterile surgical trays, standard dressings) are bundled into the primary procedure or facility fee and cannot be separately unbundled.",
        "severity": "high",
        "confidence": "high",
        "statute": CITATIONS["ncci_supplies"],
    },
    "94760": {
        "title": "Unbundled Pulse Oximetry Monitoring",
        "description": "Non-invasive pulse oximetry is considered integral monitoring when performed during anesthesia, surgery, or emergency care and should not be billed as an independent line item.",
        "severity": "medium",
        "confidence": "needs_review",
        "statute": CITATIONS["ncci_pulse_ox"],
    },
    "99214": {
        "title": "Pre-Operative Global Surgery Period Overlap",
        "description": "Evaluation and management services performed immediately prior to or on the day of major/minor surgery are generally included in the global surgical package unless modifier -57 is appropriately justified.",
        "severity": "medium",
        "confidence": "needs_review",
        "statute": CITATIONS["global_surgery"],
    },
}


def benchmark_for(cpt: str, address: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Returns the benchmark entry for a CPT/HCPCS code, checking benchmarks.json
    first and then the expanded CMS MPFS/OPPS/CLFS table with GPCI locality."""
    base_cpt = split_code_and_modifiers(cpt)[0]
    if base_cpt in BENCHMARKS:
        entry = BENCHMARKS[base_cpt]
        mult = cms_tables.locality_multiplier(address)
        if mult != 1.0:
            return {**entry, "rate": round(float(entry["rate"]) * mult, 2)}
        return entry
    return cms_tables.rate_for(base_cpt, address)


def benchmark_source(entry: Dict[str, Any]) -> str:
    year = f" ({entry['year']})" if entry.get("year") else ""
    return f"{entry['source']}{year}"


def benchmark_confidence(entry: Optional[Dict[str, Any]]) -> str:
    """A benchmark finding is only high confidence when its rate has been verified."""
    return "high" if entry and entry.get("verified") else "needs_review"


class BillAuditor:
    def __init__(self):
        pass

    def audit_bill(
        self,
        bill_data: Dict[str, Any],
        user_context: Optional[Dict[str, Any]] = None,
        eob_data: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Runs complete audit against bill data (and optional insurer EOB).
        Returns detailed audit issues, overall risk score, fair market valuation,
        and recommended settlement target.
        """
        line_items = bill_data.get("line_items", [])
        total_billed = float(bill_data.get("total_billed", 0) or 0)
        provider_name = bill_data.get("provider_name", "Healthcare Provider")
        provider_address = bill_data.get("provider_address") or ""
        raw_patient_due = bill_data.get("patient_due")
        patient_due = float(raw_patient_due) if raw_patient_due is not None else total_billed
        notes = (bill_data.get("notes") or "").lower()
        effective_eob = eob_data or bill_data.get("eob_data")

        issues: List[Dict[str, Any]] = []
        flagged_amount = 0.0
        total_medicare_benchmark = 0.0

        # 1. Summary vs Itemized Check
        is_itemized = bill_data.get("is_itemized", True)
        if not is_itemized or len(line_items) == 0:
            issues.append({
                "id": "ISSUE-SUMMARY",
                "type": "summary_bill_restriction",
                "severity": "critical",
                "confidence": "high",
                "title": "Summary Bill Detected (Itemized Bill Requested)",
                "description": "This bill only shows totals by department, without CPT/HCPCS or revenue codes. You have the right to request a fully itemized UB-04 or CMS-1500 statement.",
                "disputed_amount": patient_due,
                "recommendation": "Request an itemized UB-04 or CMS-1500 statement before paying.",
                "statute": CITATIONS["itemized_statement"],
            })
            flagged_amount += patient_due

        # 1b. Line items present, but none of them priced.
        #
        # Every field below is read with a default, so a caller sending a
        # bill under the wrong field names does not fail here -- it audits
        # as a $0 bill with no charges, finds nothing, and reports that
        # the bill is fine. That is exactly what happened between the web
        # app and this engine until 2026-11-04: the AI service nests money
        # as {"charge": {"amount": n}} and names the code "service_code",
        # this reads "charge_amount" and "cpt_code", and nothing
        # translated. The same bill scored 2 issues one way and 0 the
        # other, both HTTP 200.
        #
        # A list of line items that carries no charge at all is not a
        # bill we have read. Say so rather than return a clean audit.
        elif not any(float(item.get("charge_amount", 0) or 0) > 0 for item in line_items):
            issues.append({
                "id": "ISSUE-UNPRICED",
                "type": "line_items_not_priced",
                "severity": "critical",
                "confidence": "high",
                "title": "Bill Charges Could Not Be Read",
                "description": (
                    f"This bill lists {len(line_items)} line item(s), but no charge could be read "
                    "from any of them, so no pricing or duplicate check could run. The audit below "
                    "is not evidence that the bill is correct."
                ),
                "disputed_amount": patient_due,
                "recommendation": "Re-read the bill before relying on this audit, and request an itemized UB-04 or CMS-1500 statement.",
                "statute": CITATIONS["itemized_statement"],
            })
            flagged_amount += patient_due

        # 2. Duplicate Detection
        #
        # Two lines match either on their procedure code or, when there is
        # no code, on their description. Those are not the same quality of
        # evidence, and this used to assert both as "high" confidence.
        #
        # A description-only match is a keyword match, which by the
        # convention at the top of this file is "needs_review". It also
        # has to clear a second bar: the same amount. An extraction that
        # returns a generic description for every line -- "Medical care"
        # on an EOB, which is what the column actually says -- makes two
        # unrelated services collide, and billing a hospital's own
        # dispute team for a $375 duplicate that is really two different
        # services at $31.60 and $375.00 is the one error here with a
        # real cost. Seen on 2026-11-04 against the CMS sample EOB.
        #
        # A code match keeps its existing weight: the same code on the
        # same date, charged twice, is worth raising whatever the amounts.
        def _norm_date(raw: Any) -> str:
            s = str(raw or "").strip()
            if not s:
                return ""
            m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", s)
            if m:
                return f"{m.group(3)}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
            return s

        default_dos = _norm_date(bill_data.get("date_of_service"))
        seen_items = {}
        # Single-per-visit E&M office / ER codes that should not be billed with quantity > 1 on one visit.
        em_single_visit_codes = {
            "99202", "99203", "99204", "99205",
            "99211", "99212", "99213", "99214", "99215",
            "99281", "99282", "99283", "99284", "99285",
        }
        for idx, item in enumerate(line_items):
            cpt = (item.get("cpt_code") or "").strip()
            desc = (item.get("description") or "").strip().lower()
            date = _norm_date(item.get("date")) or default_dos
            charge = float(item.get("charge_amount", 0) or 0)
            qty = float(item.get("quantity", 1) or 1)

            # Same-visit duplicate billed as quantity > 1 on a single-per-visit E&M code.
            if cpt in em_single_visit_codes and qty > 1 and charge > 0:
                extra_share = round(charge * ((qty - 1) / qty), 2)
                issues.append({
                    "id": f"ISSUE-DUP-QTY-{idx}",
                    "type": "duplicate_charge",
                    "severity": "critical",
                    "confidence": "high",
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt,
                    "title": f"Possible Duplicate Visit Units: {item.get('description')} (Qty {int(qty)})",
                    "description": f"Visit code {cpt} on {date or 'the same visit'} is billed with quantity {int(qty)} (${charge:,.2f}). Evaluation & Management visit codes are normally billed once per encounter.",
                    "disputed_amount": extra_share,
                    "recommendation": f"Ask the billing office to verify why {int(qty)} units of {cpt} were billed for a single visit and remove duplicate units (${extra_share:,.2f}).",
                    "remedy": f"Remove duplicate visit unit(s) totaling ${extra_share:,.2f}.",
                    "statute": CITATIONS["duplicate"],
                })
                flagged_amount += extra_share

            # Key for duplicate matching
            matched_on_code = bool(cpt)
            key = f"{date}_{cpt}" if cpt else f"{date}_{desc[:20]}"

            previous = seen_items.get(key)
            if previous is None:
                seen_items[key] = (idx, charge)
                continue
            if charge <= 0:
                continue

            prev_idx, prev_charge = previous
            same_charge = abs(prev_charge - charge) < 0.01
            if not matched_on_code and not same_charge:
                # Same words, different money, no code to confirm it by.
                # Not evidence of anything.
                continue

            if matched_on_code:
                confidence = "high"
                evidence = f"code {cpt} appears on lines {prev_idx + 1} and {idx + 1}"
            else:
                confidence = "needs_review"
                evidence = (
                    f"lines {prev_idx + 1} and {idx + 1} carry no procedure code and are "
                    f"matched on their description alone, both at ${charge:,.2f}"
                )

            issues.append({
                "id": f"ISSUE-DUP-{idx}",
                "type": "duplicate_charge",
                "severity": "critical",
                "confidence": confidence,
                "line_id": item.get("line_id", f"L{idx+1}"),
                "cpt_code": cpt,
                "title": f"Possible Duplicate Charge: {item.get('description')}",
                "description": f"The same service appears more than once on {date} ({evidence}, ${charge:,.2f}). Please check whether this was billed twice.",
                "disputed_amount": charge,
                "recommendation": f"Ask the billing office to confirm or remove the duplicate ${charge:,.2f}.",
                "remedy": f"Remove the duplicate ${charge:,.2f} charge.",
                "statute": CITATIONS["duplicate"],
            })
            flagged_amount += charge

        # 3. Unbundling Detection
        # Pre-op global surgery overlap (99214) only applies when a surgical
        # procedure (CPT 10000-69999 or surgical description/note) is present
        # on the bill, not on routine primary-care clinic visits.
        has_surgery = any(
            (str(it.get("cpt_code") or "").strip().isdigit() and 10000 <= int(str(it.get("cpt_code")).strip()) <= 69999)
            or any(w in (it.get("description") or "").lower() for w in ("surgery", "surgical", "operating room", "anesthesia", "incision", "excision"))
            for it in line_items
        ) or any(w in notes for w in ("surgery", "surgical", "post-op", "pre-op", "operating room"))

        for idx, item in enumerate(line_items):
            cpt, _mods = split_code_and_modifiers(str(item.get("cpt_code") or ""))
            desc = (item.get("description") or "").lower()
            charge = float(item.get("charge_amount", 0) or 0)
            qty = float(item.get("quantity", 1) or 1)
            bypassed = has_bypass_modifier(item)

            # Check CMS MUE (Medically Unlikely Edits) max units per day (non-E&M codes)
            mue_max = cms_tables.mue_limit(cpt)
            if mue_max is not None and qty > mue_max and charge > 0 and cpt not in em_single_visit_codes:
                excess_units = qty - mue_max
                excess_amt = round(charge * (excess_units / qty), 2)
                issues.append({
                    "id": f"ISSUE-MUE-{idx}",
                    "type": "mue_unit_violation",
                    "severity": "high",
                    "confidence": "high",
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt,
                    "title": f"Units Exceed CMS MUE Limit: CPT {cpt} (Qty {int(qty)}, Max {mue_max})",
                    "description": f"CPT {cpt} was billed with {int(qty)} units (${charge:,.2f}), exceeding the CMS Medically Unlikely Edit (MUE) daily maximum of {mue_max} unit(s).",
                    "disputed_amount": excess_amt,
                    "recommendation": f"Remove the {int(excess_units)} excess unit(s) (${excess_amt:,.2f}) above the CMS MUE limit.",
                    "remedy": f"Reduce CPT {cpt} quantity to {mue_max} and deduct ${excess_amt:,.2f}.",
                    "source": "CMS NCCI MUE Table",
                    "statute": CITATIONS["ncci_supplies"],
                })
                flagged_amount += excess_amt

            # Check unbundled supply code (99070), pulse ox (94760), or global surgery overlap (99214)
            if cpt in BUNDLING_RULES and (cpt != "99214" or has_surgery) and not bypassed:
                rule = BUNDLING_RULES[cpt]
                issues.append({
                    "id": f"ISSUE-UNBUNDLE-{idx}",
                    "type": "unbundling",
                    "severity": rule["severity"],
                    "confidence": rule["confidence"],
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt,
                    "title": rule["title"],
                    "description": f"{rule['description']} (Billed amount: ${charge:,.2f})",
                    "disputed_amount": charge,
                    "recommendation": f"Ask why ${charge:,.2f} is billed separately from the procedure it belongs to.",
                    "remedy": f"Remove the separate ${charge:,.2f} charge, or document why it is billed apart from the procedure.",
                    "statute": rule["statute"],
                })
                flagged_amount += charge
            elif any(w in desc for w in ["start kit", "tray", "tubing", "disposable pack"]) and charge > 100:
                issues.append({
                    "id": f"ISSUE-UNBUNDLE-DESC-{idx}",
                    "type": "unbundling",
                    "severity": "high",
                    "confidence": "needs_review",
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt or "N/A",
                    "title": f"Possible Unbundled Kit/Tray: {item.get('description')}",
                    "description": f"Routine supplies and kits (${charge:,.2f}) are often included in the procedure or facility fee.",
                    "disputed_amount": charge,
                    "recommendation": "Ask whether this supply charge should be part of the procedure fee.",
                    "statute": CITATIONS["ncci_general"],
                })
                flagged_amount += charge

        # 3b. CMS NCCI PTP Pairwise Bundling Edits (Column 1 + Column 2 on same date)
        codes_by_date: Dict[str, set] = {}
        for item in line_items:
            d_key = _norm_date(item.get("date")) or default_dos
            c_base, _ = split_code_and_modifiers(str(item.get("cpt_code") or ""))
            if c_base:
                codes_by_date.setdefault(d_key, set()).add(c_base)

        already_unbundled_lines = {i.get("line_id") for i in issues if i.get("type") == "unbundling"}
        for idx, item in enumerate(line_items):
            line_id = item.get("line_id", f"L{idx+1}")
            if line_id in already_unbundled_lines:
                continue
            d_key = _norm_date(item.get("date")) or default_dos
            c_base, _ = split_code_and_modifiers(str(item.get("cpt_code") or ""))
            charge = float(item.get("charge_amount", 0) or 0)
            if not c_base or charge <= 0:
                continue
            same_day_codes = codes_by_date.get(d_key, set())
            bypassed = has_bypass_modifier(item)
            for primary_code in same_day_codes:
                if primary_code == c_base:
                    continue
                pair = cms_tables.ncci_ptp.get((primary_code, c_base))
                if not pair:
                    continue
                modifier_allowed, rationale = pair
                if modifier_allowed and bypassed:
                    continue
                issues.append({
                    "id": f"ISSUE-NCCI-PTP-{idx}",
                    "type": "unbundling",
                    "severity": "high",
                    "confidence": "high" if not modifier_allowed else "needs_review",
                    "line_id": line_id,
                    "cpt_code": c_base,
                    "title": f"CMS NCCI Bundling Conflict: {c_base} bundled into {primary_code}",
                    "description": f"{rationale} (Billed amount: ${charge:,.2f})",
                    "disputed_amount": charge,
                    "recommendation": f"Remove separately billed component code {c_base} (${charge:,.2f}) bundled into {primary_code}.",
                    "remedy": f"Remove bundled component charge of ${charge:,.2f} under CMS NCCI PTP edits.",
                    "source": "CMS NCCI PTP Edit Table",
                    "statute": CITATIONS["ncci_pulse_ox"],
                })
                flagged_amount += charge
                break

        # 4. Upcoding Risk (e.g. 99285 ER Level 5)
        level_5 = benchmark_for("99285")
        level_3 = benchmark_for("99283")
        for idx, item in enumerate(line_items):
            cpt = str(item.get("cpt_code") or "").strip()
            charge = float(item.get("charge_amount", 0) or 0)
            if cpt == "99285" and level_5 and level_3:
                is_minor_sprain = any(k in notes for k in ["sprain", "twisted", "minor", "cut", "laceration", "stable", "cold", "flu"])
                severity = "critical" if is_minor_sprain else "high"
                above_level_3 = charge - level_3["rate"]
                issues.append({
                    "id": f"ISSUE-UPCODE-{idx}",
                    "type": "upcoding_risk",
                    "severity": severity,
                    "confidence": "needs_review",
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt,
                    "title": "Possible Upcoding to Verify: CPT 99285 (Level 5 Emergency Visit)",
                    "description": f"CPT 99285 is generally used for severe, life-threatening presentations. For injuries such as sprains or minor cuts, a Level 3 or 4 visit (99283 or 99284) is often expected. The charge of ${charge:,.2f} is ${above_level_3:,.2f} above the Level 3 benchmark. Your medical record shows what level of care was given.",
                    "disputed_amount": charge * UPCODE_ESTIMATED_REDUCTION,
                    "recommendation": "Ask for the medical record and the physician's documentation supporting Level 5.",
                    "source": benchmark_source(level_3),
                    "statute": CITATIONS["em_coding"],
                })
                flagged_amount += (charge * UPCODE_ESTIMATED_REDUCTION)

        # 5. Fair Market Benchmark & Excessive Chargemaster Markup Check
        for idx, item in enumerate(line_items):
            cpt, _ = split_code_and_modifiers(str(item.get("cpt_code") or ""))
            charge = float(item.get("charge_amount", 0) or 0)
            entry = benchmark_for(cpt, provider_address)
            if item.get("medicare_benchmark"):
                # A rate supplied by the bill itself is not verified by us.
                benchmark = float(item["medicare_benchmark"])
                source, confidence = "Rate listed on the bill (unverified)", "needs_review"
            elif entry:
                benchmark = entry["rate"]
                source, confidence = benchmark_source(entry), benchmark_confidence(entry)
            else:
                benchmark = 0.0
            if benchmark > 0:
                total_medicare_benchmark += benchmark
                markup_ratio = charge / benchmark
                if markup_ratio > 5.0 and charge > 100:  # More than 500% of the benchmark rate
                    disputed = max(0.0, charge - (benchmark * 2.0))
                    issues.append({
                        "id": f"ISSUE-MARKUP-{idx}",
                        "type": "chargemaster_markup",
                        "severity": "medium",
                        "confidence": confidence,
                        "line_id": item.get("line_id", f"L{idx+1}"),
                        "cpt_code": cpt,
                        "title": f"Possible High Charge to Verify: {item.get('description')}",
                        "description": f"Billed at ${charge:,.2f}, which is {markup_ratio:.1f}x the benchmark rate of ${benchmark:,.2f} ({source}).",
                        "disputed_amount": disputed,
                        "recommendation": f"Ask for a reduction toward 200% of the benchmark rate (${(benchmark * 2.0):,.2f}).",
                        "source": source,
                        "statute": CITATIONS["price_transparency"],
                    })
                    flagged_amount += disputed

        # 6. No Surprises Act Balance Billing Flag
        if "out-of-network" in notes and any(term in notes for term in ["emergency", "in-network facility", "assistant"]):
            issues.append({
                "id": "ISSUE-NSA",
                "type": "no_surprises_act",
                "severity": "critical",
                "confidence": "needs_review",
                "title": "Possible No Surprises Act Issue (Balance Billing)",
                "description": "Under the federal No Surprises Act, out-of-network providers at an in-network facility or in emergency departments generally cannot bill you beyond your in-network cost-sharing.",
                "disputed_amount": patient_due * NSA_DISPUTED_SHARE,
                "recommendation": "Ask whether this charge is covered by No Surprises Act protections.",
                "statute": CITATIONS["nsa"],
            })

        # 7. Credit Balance / Unapplied Overpayment Check
        if any(term in notes for term in ["credit", "negative balance", "-$", "overpayment", "overpaid"]) or patient_due < 0:
            issues.append({
                "id": "ISSUE-CREDIT-BALANCE",
                "type": "unapplied_credit_balance",
                "severity": "medium",
                "confidence": "needs_review",
                "title": "Possible Unapplied Credit Balance",
                "description": "The statement mentions a credit or overpayment that may not have been applied to the balance.",
                "disputed_amount": abs(patient_due) if patient_due < 0 else 0.0,
                "recommendation": "Ask the billing office to apply any credit to your balance or refund it.",
                "statute": CITATIONS["credit_balance"],
            })

        # 8. FQHC (Federally Qualified Health Center) & IRS 501(r) Nonprofit Registry Check
        elig = eligibility_registry.lookup(
            provider_name,
            npi=bill_data.get("provider_npi") or bill_data.get("npi"),
            ein=bill_data.get("provider_ein") or bill_data.get("ein"),
        )
        keyword_fqhc = any(k in provider_name.lower() for k in ["comprehensive health", "community health", "fqhc", "family health center"])
        if elig["is_fqhc"] or keyword_fqhc:
            fqhc_conf = "high" if elig["fqhc_verified"] else "needs_review"
            fqhc_source = elig["fqhc_source"] or "Provider name classification"
            issues.append({
                "id": "ISSUE-FQHC-SLIDING-SCALE",
                "type": "fqhc_sliding_fee_audit",
                "severity": "high",
                "confidence": fqhc_conf,
                "title": "FQHC Sliding Fee Discount Audit" if elig["fqhc_verified"] else "Possible FQHC Sliding Fee Review",
                "description": f"{provider_name} is {'a verified' if elig['fqhc_verified'] else 'likely a'} Federally Qualified Health Center (FQHC). FQHCs must offer a sliding fee discount based on income.",
                "disputed_amount": patient_due * FQHC_DISPUTED_SHARE,
                "recommendation": "Ask whether the sliding fee discount was applied to this account.",
                "remedy": "Re-adjudicate all line items under the FQHC Sliding Fee Discount Schedule.",
                "source": fqhc_source,
                "statute": CITATIONS["fqhc"],
            })
            flagged_amount += (patient_due * FQHC_DISPUTED_SHARE)

        # 9. ACA Preventive Care Free Coverage Check (Affordable Care Act § 2713 + USPSTF A/B CPTs)
        for idx, item in enumerate(line_items):
            desc = (item.get("description") or "").lower()
            cpt, _ = split_code_and_modifiers(str(item.get("cpt_code") or ""))
            charge = float(item.get("charge_amount", 0) or 0)
            is_uspstf_code = cpt in USPSTF_PREVENTIVE_CODES
            is_preventive_kw = any(term in desc for term in ["preventive", "preventative", "vaccine", "immunization", "wellness", "hepatitis b", "chlamydia", "syphilis", "hiv"])
            if (is_uspstf_code or is_preventive_kw) and charge > 0:
                issues.append({
                    "id": f"ISSUE-ACA-PREV-{idx}",
                    "type": "aca_preventive_protection",
                    "severity": "medium",
                    "confidence": "high" if is_uspstf_code else "needs_review",
                    "line_id": item.get("line_id", f"L{idx+1}"),
                    "cpt_code": cpt,
                    "title": f"Preventive Care Cost-Sharing Review: {item.get('description')}" if is_uspstf_code else f"Possible Preventive Care Cost Issue: {item.get('description')}",
                    "description": "Under ACA § 2713 and USPSTF Grade A/B guidelines, recommended preventive services and vaccines must be covered with $0 cost-sharing by non-grandfathered plans.",
                    "disputed_amount": charge * 0.5,
                    "recommendation": "Ask whether this preventive service was billed with the correct preventive diagnosis code.",
                    "source": "USPSTF Grade A/B Preventive Code List" if is_uspstf_code else "Preventive service keyword check",
                    "statute": CITATIONS["aca_preventive"],
                })

        # 9b. Insurer EOB vs. Hospital Bill Cross-Reconciliation
        if effective_eob:
            eob_issues = reconcile_bill_with_eob(bill_data, effective_eob, CITATIONS)
            for eob_iss in eob_issues:
                issues.append(eob_iss)
                flagged_amount += float(eob_iss.get("disputed_amount") or 0)

        # 10. Charity Care / 501(r) Check
        fpl_percentage = None
        if user_context and "household_income" in user_context and "household_size" in user_context:
            try:
                income = float(user_context["household_income"])
                size = int(user_context["household_size"])
                base_fpl = FPL_BASE + (max(0, size - 1) * FPL_PER_EXTRA_PERSON)
                fpl_ratio = (income / base_fpl) * 100
                fpl_percentage = round(fpl_ratio, 1)

                if fpl_ratio <= 200:
                    issues.append({
                        "id": "ISSUE-CHARITY-100",
                        "type": "charity_care",
                        "severity": "high",
                        "confidence": "needs_review",
                        "title": f"Possibly Eligible for Charity Care ({fpl_percentage}% FPL)",
                        "description": f"Household income (${income:,.0f} for {size} persons) appears to be under 200% of the Federal Poverty Level. Non-profit hospitals must have a financial assistance policy for patients in this range.",
                        "disputed_amount": patient_due,
                        "recommendation": "Ask for the hospital's financial assistance application and submit proof of income.",
                        "statute": CITATIONS["charity_501r"],
                    })
                elif fpl_ratio <= 400:
                    issues.append({
                        "id": "ISSUE-CHARITY-SLIDING",
                        "type": "charity_care",
                        "severity": "medium",
                        "confidence": "needs_review",
                        "title": f"Possibly Eligible for Sliding Scale Charity Care ({fpl_percentage}% FPL)",
                        "description": "Household income appears to be between 200% and 400% of the Federal Poverty Level. Many hospital financial assistance policies offer partial reductions in this range.",
                        "disputed_amount": patient_due * SLIDING_SCALE_DISPUTED_SHARE,
                        "recommendation": "Ask for a hardship reduction under the hospital's financial assistance policy.",
                        "statute": CITATIONS["charity_501r"],
                    })
            except (TypeError, ValueError):
                pass

        # Calculate Settlement Recommendations
        # Standard FMV Settlement: 200% of Medicare benchmark + undisputed charges, or 50% cash settlement
        if total_medicare_benchmark > 0:
            medicare_fmv = total_medicare_benchmark * 2.0
            recommended_offer = round(min(medicare_fmv, patient_due * 0.40), 2)
        else:
            recommended_offer = round(patient_due * 0.35, 2)

        # Minimum aggressive offer (150% Medicare or 30% prompt pay)
        aggressive_offer = round(recommended_offer * 0.75, 2)
        moderate_offer = recommended_offer
        prompt_pay_cash_offer = round(patient_due * 0.50, 2)

        potential_savings = max(0.0, round(patient_due - recommended_offer, 2))

        # Risk score calculation (0 - 100)
        critical_count = sum(1 for i in issues if i.get("severity") == "critical")
        high_count = sum(1 for i in issues if i.get("severity") == "high")
        medium_count = sum(1 for i in issues if i.get("severity") == "medium")
        audit_score = min(100, (critical_count * 35) + (high_count * 20) + (medium_count * 10))

        return {
            "bill_id": bill_data.get("id", "uploaded-bill"),
            "provider_name": provider_name,
            "patient_name": bill_data.get("patient_name", "Patient"),
            "account_number": bill_data.get("account_number", "N/A"),
            "statement_date": bill_data.get("statement_date", "N/A"),
            "total_billed": total_billed,
            "patient_due": patient_due,
            "audit_score": audit_score,
            "risk_level": "High" if audit_score >= 50 else ("Moderate" if audit_score >= 25 else "Low"),
            "issues_count": len(issues),
            "needs_review_count": sum(1 for i in issues if i.get("confidence") != "high"),
            "flagged_amount": round(flagged_amount, 2),
            "total_medicare_benchmark": round(total_medicare_benchmark, 2),
            "settlement_options": {
                "aggressive_offer": aggressive_offer,
                "fair_market_offer": moderate_offer,
                "prompt_pay_discount_offer": prompt_pay_cash_offer,
                "potential_savings": potential_savings,
                "savings_percentage": round((potential_savings / patient_due * 100) if patient_due > 0 else 0, 1)
            },
            "issues": issues,
            "fpl_percentage": fpl_percentage
        }
