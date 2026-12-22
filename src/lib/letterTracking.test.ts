import { describe, expect, it } from "vitest";
import { describeProviderEngagement, summarizeLetterEvents, describeLetterDelivery } from "./letterTracking";

const SENT_AT = "2026-10-20T10:00:00Z";
const open = (at: string) => ({ type: "email.opened", occurred_at: at });

describe("summarizeLetterEvents", () => {
  it("counts each open", () => {
    const t = summarizeLetterEvents(
      [{ type: "email.delivered", occurred_at: SENT_AT }, open("2026-10-21T09:00:00Z"), open("2026-10-22T11:00:00Z")],
      SENT_AT,
    );
    expect(t.openCount).toBe(2);
    expect(t.opened).toBe(true);
    expect(t.lastOpenedAt).toBe("2026-10-22T11:00:00Z");
  });

  it("counts one open when the pixel and Resend both report the same one", () => {
    // The live footgun this guards: open_tracking is a domain-wide toggle
    // in Resend's dashboard, and switching it on makes Resend's webhook
    // write an email.opened row alongside the self-hosted pixel's. The two
    // ids can never collide, so counting rows would tell the customer a
    // hospital opened one letter twice.
    const t = summarizeLetterEvents(
      [open("2026-10-21T09:00:12Z"), open("2026-10-21T09:00:41Z")],
      SENT_AT,
    );
    expect(t.openCount).toBe(1);
  });

  it("still counts opens in different minutes separately", () => {
    const t = summarizeLetterEvents(
      [open("2026-10-21T09:00:59Z"), open("2026-10-21T09:01:01Z")],
      SENT_AT,
    );
    expect(t.openCount).toBe(2);
  });

  it("keeps an open whose timestamp will not parse", () => {
    // Evidence of an open is worth more than a tidy number, and two bad
    // rows must not collapse into one -- every NaN is the same value to a
    // Set, so they are keyed on the raw string instead.
    const t = summarizeLetterEvents(
      [{ type: "email.opened", occurred_at: "not a date" }, { type: "email.opened", occurred_at: "also not" }],
      SENT_AT,
    );
    expect(t.opened).toBe(true);
    expect(t.openCount).toBe(2);
  });

  it("takes the latest open regardless of the order events arrive in", () => {
    // Webhooks are not ordered, so the newest timestamp wins rather than
    // the last row seen.
    const t = summarizeLetterEvents([open("2026-10-22T11:00:00Z"), open("2026-10-21T09:00:00Z")], SENT_AT);
    expect(t.lastOpenedAt).toBe("2026-10-22T11:00:00Z");
  });

  it("separates delivered-but-unopened from opened", () => {
    const t = summarizeLetterEvents([{ type: "email.delivered", occurred_at: SENT_AT }], SENT_AT);
    expect(t.delivered).toBe(true);
    expect(t.opened).toBe(false);
    expect(describeLetterDelivery(t)).toBe("Delivered");
  });

  it("does not claim the letter is unopened when no open was recorded", () => {
    // No open event means we did not observe one, not that nobody read
    // it: a blocked tracking pixel looks exactly the same. The copy must
    // not turn that silence into a claim.
    const t = summarizeLetterEvents([{ type: "email.delivered", occurred_at: SENT_AT }], SENT_AT);
    expect(describeLetterDelivery(t)).not.toMatch(/not opened|unopened/i);
  });

  it("reports a bounce ahead of anything else", () => {
    const t = summarizeLetterEvents([{ type: "email.bounced", occurred_at: SENT_AT }], SENT_AT);
    expect(describeLetterDelivery(t)).toBe("Delivery failed");
  });

  it("knows a letter was sent even before any event arrives", () => {
    const t = summarizeLetterEvents([], SENT_AT);
    expect(t.sent).toBe(true);
    expect(describeLetterDelivery(t)).toBe("Sent");
  });

  it("says nothing was sent when nothing was", () => {
    const t = summarizeLetterEvents([], null);
    expect(t.sent).toBe(false);
    expect(describeLetterDelivery(t)).toBe("Not sent yet");
  });

  it("never tells the customer about opens, however many there are", () => {
    // Asked for 2026-12-21: the open figure is the team's, not the
    // customer's. It is still counted -- the admin screen reads it -- so
    // this asserts on what is SAID, not on what is recorded.
    const once = summarizeLetterEvents([open("2026-10-21T09:00:00Z")], SENT_AT);
    const twice = summarizeLetterEvents([open("2026-10-21T09:00:00Z"), open("2026-10-22T09:00:00Z")], SENT_AT);

    expect(once.openCount).toBe(1);
    expect(twice.openCount).toBe(2);
    for (const t of [once, twice]) {
      expect(describeLetterDelivery(t)).not.toMatch(/open/i);
      expect(describeLetterDelivery(t)).toBe("Sent");
    }
  });

  it("still reports a delivery failure, which is the customer's to act on", () => {
    const t = summarizeLetterEvents(
      [{ type: "email.bounced", occurred_at: SENT_AT }, open("2026-10-21T09:00:00Z")],
      SENT_AT,
    );
    expect(describeLetterDelivery(t)).toBe("Delivery failed");
  });
});

describe("describeProviderEngagement", () => {
  const tracking = (events: { type: string; occurred_at: string }[], sentAt: string | null = SENT_AT) =>
    summarizeLetterEvents(events, sentAt);

  it("ranks a reply above everything else", () => {
    // The whole point of the panel: a reply is proof of reading, so it
    // must not be buried under a delivery line or an open count.
    const e = describeProviderEngagement({
      tracking: tracking([{ type: "email.delivered", occurred_at: SENT_AT }, open("2026-10-21T09:00:00Z")]),
      repliedAt: "2026-10-25T00:00:00Z",
    });
    expect(e.state).toBe("replied");
    expect(e.tone).toBe("done");
  });

  it("reports a reply even when no delivery event was ever recorded", () => {
    // This is the automation engine's case: it sends over its own SMTP, so
    // Resend reports nothing, and the reply is the only evidence there is.
    const e = describeProviderEngagement({ tracking: tracking([]), repliedAt: "2026-10-25T00:00:00Z" });
    expect(e.state).toBe("replied");
  });

  it("never claims a provider read a letter that was only delivered", () => {
    const e = describeProviderEngagement({
      tracking: tracking([{ type: "email.delivered", occurred_at: SENT_AT }]),
      repliedAt: null,
    });
    expect(e.state).toBe("delivered");
    expect(e.headline).not.toMatch(/read/i);
    // And it must say so, rather than leaving "Delivered" to be read as
    // "they have seen it".
    expect(e.caveat).toMatch(/cannot be known/i);
  });

  it("puts a failed delivery above an open, since a bounce is actionable", () => {
    const e = describeProviderEngagement({
      tracking: tracking([{ type: "email.bounced", occurred_at: SENT_AT }, open("2026-10-21T09:00:00Z")]),
      repliedAt: null,
    });
    expect(e.state).toBe("failed");
    expect(e.tone).toBe("failed");
  });

  it("reports an open as evidence, not proof", () => {
    const e = describeProviderEngagement({
      tracking: tracking([{ type: "email.delivered", occurred_at: SENT_AT }, open("2026-10-21T09:00:00Z")]),
      repliedAt: null,
    });
    expect(e.state).toBe("opened");
    expect(e.caveat).toMatch(/not proof/i);
  });

  it("distinguishes sent-but-unconfirmed from delivered", () => {
    const e = describeProviderEngagement({ tracking: tracking([]), repliedAt: null });
    expect(e.state).toBe("sent");
    expect(e.tone).toBe("waiting");
  });

  it("says nothing is being tracked before the letter goes out", () => {
    const e = describeProviderEngagement({ tracking: tracking([], null), repliedAt: null });
    expect(e.state).toBe("not-sent");
  });
});
