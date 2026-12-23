import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import zlib from "node:zlib";
import { buildLetterPdf } from "./letterPdf";

type Drawn = { text: string; x: number; y: number; size: number };

// pdf-lib compresses its content streams and writes each drawn word as a
// hex string, so the letter's text cannot be grepped out of the file. These
// tests inflate the streams and decode the draw operators instead -- the
// point of this change is what the customer SEES, and asserting on byte
// counts or on parseLetter's output would not have caught a table that
// renders as a wall of pipes.
function drawnText(bytes: Uint8Array): Drawn[] {
  const buf = Buffer.from(bytes);
  const drawn: Drawn[] = [];
  for (let i = 0; ; ) {
    const start = buf.indexOf("stream", i);
    if (start < 0) break;
    let from = start + "stream".length;
    if (buf[from] === 0x0d) from++;
    if (buf[from] === 0x0a) from++;
    const end = buf.indexOf("endstream", from);
    if (end < 0) break;
    i = end + "endstream".length;

    let content: string;
    try {
      content = zlib.inflateSync(buf.subarray(from, end)).toString("latin1");
    } catch {
      content = buf.subarray(from, end).toString("latin1");
    }
    const op =
      /\/[^\s]+ ([\d.]+) Tf[\s\S]*?1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm\s*<([0-9A-Fa-f]*)> Tj/g;
    for (let m = op.exec(content); m; m = op.exec(content)) {
      const text = (m[4].match(/../g) ?? [])
        .map((pair) => String.fromCharCode(parseInt(pair, 16)))
        .join("");
      drawn.push({ text, x: Number(m[2]), y: Number(m[3]), size: Number(m[1]) });
    }
  }
  return drawn;
}

async function drawnIn(text: string) {
  return drawnText(await buildLetterPdf(text));
}

const BREAKDOWN = [
  "## BILLING ITEMS TO VERIFY",
  "",
  "| Dispute Category | Disputed Amount | Authority | Remedy |",
  "|---|---|---|---|",
  "| Duplicate laboratory panel | -$240.00 | CMS NCCI | Remove the duplicated line |",
  "| Upcoded office visit | -$185.50 | CMS NCCI | Rebill at the correct level |",
].join("\n");

describe("buildLetterPdf", () => {
  // pdf-lib stamps CreationDate and ModDate from `new Date()` when the
  // document is constructed, and those land in a Flate-compressed object
  // stream whose compressed length moves by a byte with the timestamp.
  // Two "identical" PDFs built a second apart are therefore 576 and 577
  // bytes, which made the equality assertion below a coin flip -- it
  // passed here and twice in CI before failing on a third run (#108).
  // Only Date is faked, so nothing that awaits a real timer stalls.
  beforeAll(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") }));
  afterAll(() => vi.useRealTimers());

  it("produces a real PDF", async () => {
    const bytes = await buildLetterPdf("Dear Billing Department,\n\n**Please** review this *charge*.\n- item one");
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
  });

  it("does not throw on characters the built-in fonts can't encode", async () => {
    await expect(buildLetterPdf("Total: $5 ✓ 😀 café")).resolves.toBeInstanceOf(Uint8Array);
  });

  it("bakes a watermark into every page while the case is in progress", async () => {
    const plain = await buildLetterPdf("Dear Billing,");
    const marked = await buildLetterPdf("Dear Billing,", "BillFixr");
    // The stamp is drawn content, so the marked file is strictly larger.
    expect(marked.byteLength).toBeGreaterThan(plain.byteLength);
    await expect(PDFDocument.load(marked)).resolves.toBeTruthy();
  });

  it("produces a clean file once the case is completed", async () => {
    const a = await buildLetterPdf("Dear Billing,", null);
    const b = await buildLetterPdf("Dear Billing,");
    // Byte-identical, not merely the same length: an explicit null
    // watermark and no watermark at all must be the same document, and
    // with the clock frozen that is exactly checkable.
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("draws the breakdown's figures, which is the whole point of it", async () => {
    const words = (await drawnIn(BREAKDOWN)).map((d) => d.text);
    for (const expected of ["-$240.00", "-$185.50", "Duplicate", "Upcoded", "NCCI", "Rebill"]) {
      expect(words).toContain(expected);
    }
  });

  it("never prints the table's own markup at the reader", async () => {
    const words = (await drawnIn(BREAKDOWN)).map((d) => d.text);
    expect(words.some((word) => word.includes("|"))).toBe(false);
    expect(words.some((word) => word.includes("---"))).toBe(false);
    expect(words.some((word) => word.includes("##"))).toBe(false);
  });

  it("lays the breakdown out in columns rather than wrapping it as prose", async () => {
    const drawn = await drawnIn(BREAKDOWN);
    const left = (word: string) => drawn.find((d) => d.text === word)!.x;
    // Both amounts start at the same place: that is a column, and it is
    // what distinguishes a table from four sentences run together.
    expect(left("-$240.00")).toBeCloseTo(left("-$185.50"), 5);
    // And the amount column sits to the right of the category column.
    expect(left("-$240.00")).toBeGreaterThan(left("Duplicate"));
    // Each row is on its own baseline.
    const row = (word: string) => drawn.find((d) => d.text === word)!.y;
    expect(row("-$240.00")).toBeGreaterThan(row("-$185.50"));
  });

  it("sets a heading larger than the body text", async () => {
    const drawn = await drawnIn("## BILLING ITEMS TO VERIFY\n\nDear Billing Department,");
    const heading = drawn.find((d) => d.text === "BILLING")!;
    const body = drawn.find((d) => d.text === "Dear")!;
    expect(heading.size).toBeGreaterThan(body.size);
    expect(drawn.map((d) => d.text)).not.toContain("##");
  });

  it("carries every row onto the next page rather than dropping one", async () => {
    const filler = Array.from({ length: 50 }, (_, i) => `Line ${i} of the letter`).join("\n");
    const rows = Array.from({ length: 30 }, (_, i) => `| Finding ${i} | -$${i}.00 | NCCI | Remove it |`);
    const text = [filler, "| Dispute | Amount | Authority | Remedy |", "|---|---|---|---|", ...rows].join("\n");
    const bytes = await buildLetterPdf(text);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
    const words = drawnText(bytes).map((d) => d.text);
    for (let i = 0; i < 30; i++) expect(words).toContain(`-$${i}.00`);
  });

  it("keeps a row whole instead of splitting it across a page break", async () => {
    const filler = Array.from({ length: 46 }, (_, i) => `Line ${i} of the letter`).join("\n");
    const text = [filler, "| Finding | Amount |", "|---|---|", "| Duplicate panel | -$240.00 |"].join("\n");
    const drawn = drawnText(await buildLetterPdf(text));
    const finding = drawn.find((d) => d.text === "Duplicate")!;
    const amount = drawn.find((d) => d.text === "-$240.00")!;
    // Same baseline means the same page and the same row: half a charge on
    // each side of a break reads as two different charges.
    expect(finding.y).toBeCloseTo(amount.y, 5);
  });

  it("flows a long letter onto extra pages", async () => {
    const long = Array.from({ length: 120 }, (_, i) => `Line ${i} of a very long appeal letter`).join("\n");
    const doc = await PDFDocument.load(await buildLetterPdf(long));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});
