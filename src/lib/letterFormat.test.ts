import { describe, expect, it } from "vitest";
import { letterToHtml, parseLetter, toggleBullets, toggleWrap } from "./letterFormat";

describe("parseLetter", () => {
  it("parses bold, italic and bullets", () => {
    const blocks = parseLetter("Hello **world** and *you*\n- first\n- **second**");
    expect(blocks[0]).toEqual({
      kind: "paragraph",
      runs: [
        { text: "Hello ", bold: false, italic: false },
        { text: "world", bold: true, italic: false },
        { text: " and ", bold: false, italic: false },
        { text: "you", bold: false, italic: true },
      ],
    });
    expect(blocks[1]).toEqual({ kind: "bullet", runs: [{ text: "first", bold: false, italic: false }] });
    expect(blocks[2]).toEqual({ kind: "bullet", runs: [{ text: "second", bold: true, italic: false }] });
  });

  it("keeps blank lines as empty paragraphs", () => {
    expect(parseLetter("a\n\nb")[1]).toEqual({ kind: "paragraph", runs: [] });
  });
});

describe("parseLetter, on the breakdown table", () => {
  const TABLE = [
    "| Dispute | Amount | Authority |",
    "|---|---|---|",
    "| Duplicate **lab** panel | -$240.00 | CMS NCCI |",
    "| Upcoded visit | -$185.50 | CMS NCCI |",
  ].join("\n");

  it("reads a pipe table as one table block, not four paragraphs", () => {
    const blocks = parseLetter(TABLE);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("table");
  });

  it("keeps every finding, one row each", () => {
    const block = parseLetter(TABLE)[0];
    if (block.kind !== "table") throw new Error("expected a table");
    expect(block.rows).toHaveLength(2);
    expect(block.rows.map((row) => row.map((cell) => cell.map((run) => run.text).join("")))).toEqual([
      ["Duplicate lab panel", "-$240.00", "CMS NCCI"],
      ["Upcoded visit", "-$185.50", "CMS NCCI"],
    ]);
  });

  it("treats the first row as a header only when the separator says so", () => {
    const withHeader = parseLetter(TABLE)[0];
    if (withHeader.kind !== "table") throw new Error("expected a table");
    expect(withHeader.header?.map((cell) => cell.map((run) => run.text).join(""))).toEqual([
      "Dispute",
      "Amount",
      "Authority",
    ]);

    // No separator: promoting the first row would hide a disputed charge
    // behind a heading.
    const headerless = parseLetter("| Upcoded visit | -$185.50 |")[0];
    if (headerless.kind !== "table") throw new Error("expected a table");
    expect(headerless.header).toBeNull();
    expect(headerless.rows).toHaveLength(1);
  });

  it("never renders the separator row as content", () => {
    const text = parseLetter(TABLE)
      .flatMap((block) => (block.kind === "table" ? [block.header ?? [], ...block.rows] : []))
      .flat()
      .flat()
      .map((run) => run.text)
      .join(" ");
    expect(text).not.toContain("---");
  });

  it("keeps formatting inside a cell", () => {
    const block = parseLetter(TABLE)[0];
    if (block.kind !== "table") throw new Error("expected a table");
    expect(block.rows[0][0]).toEqual([
      { text: "Duplicate ", bold: false, italic: false },
      { text: "lab", bold: true, italic: false },
      { text: " panel", bold: false, italic: false },
    ]);
  });

  it("reads the outer pipes as edges, not as empty cells", () => {
    const block = parseLetter("| a | b |")[0];
    if (block.kind !== "table") throw new Error("expected a table");
    expect(block.rows[0]).toHaveLength(2);
  });

  it("ends the table at the first line that is not one", () => {
    const blocks = parseLetter(`${TABLE}\n\nRespectfully submitted,`);
    expect(blocks.map((block) => block.kind)).toEqual(["table", "paragraph", "paragraph"]);
  });

  it("drops a separator that has no table around it", () => {
    expect(parseLetter("|---|---|")).toEqual([]);
  });
});

describe("parseLetter, on headings and rules", () => {
  it("reads markdown headings at their level", () => {
    const blocks = parseLetter("# Notice\n## Billing items\n### Terms");
    expect(blocks.map((b) => (b.kind === "heading" ? b.level : b.kind))).toEqual([1, 2, 3]);
    const first = blocks[0];
    if (first.kind !== "heading") throw new Error("expected a heading");
    expect(first.runs.map((run) => run.text).join("")).toBe("Notice");
  });

  it("leaves a hash that is not a heading alone", () => {
    // Account #IMG12345 is not a chapter of the letter.
    expect(parseLetter("Account #IMG12345 is disputed")[0].kind).toBe("paragraph");
    expect(parseLetter("#nospace")[0].kind).toBe("paragraph");
  });

  it("reads a horizontal rule without mistaking it for a bullet", () => {
    expect(parseLetter("---").map((b) => b.kind)).toEqual(["rule"]);
    expect(parseLetter("***").map((b) => b.kind)).toEqual(["rule"]);
    expect(parseLetter("- a dash starts a bullet").map((b) => b.kind)).toEqual(["bullet"]);
    // Two dashes are punctuation in prose, not a rule.
    expect(parseLetter("--").map((b) => b.kind)).toEqual(["paragraph"]);
  });
});

describe("letterToHtml", () => {
  it("draws the breakdown as a real table", () => {
    const html = letterToHtml("| Dispute | Amount |\n|---|---|\n| Upcoded visit | -$185.50 |");
    expect(html).toContain("<table");
    expect(html).toContain("<th");
    expect(html).toContain("Dispute");
    expect(html).toContain("<td");
    expect(html).toContain("-$185.50");
    // The pipes are structure; none of them reach the reader.
    expect(html).not.toContain("|");
  });

  it("escapes cell content", () => {
    const html = letterToHtml("| <script>x</script> | b |");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("closes an open list before starting a table", () => {
    const html = letterToHtml("- a\n| x | y |");
    expect(html.indexOf("</ul>")).toBeLessThan(html.indexOf("<table"));
  });

  it("draws headings and rules instead of printing their markers", () => {
    const html = letterToHtml("## Billing items\n---\ntext");
    expect(html).toContain("<h2");
    expect(html).toContain("Billing items");
    expect(html).toContain("<hr");
    expect(html).not.toContain("##");
  });


  it("escapes HTML in the letter text", () => {
    const html = letterToHtml("<script>alert(1)</script> **<b>x</b>**");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<strong>&lt;b&gt;x&lt;/b&gt;</strong>");
  });

  it("groups consecutive bullets into one list", () => {
    const html = letterToHtml("- a\n- b\ntext");
    expect(html).toBe('<ul><li>a</li><li>b</li></ul><p style="margin:0">text</p>');
  });
});

describe("toggleWrap", () => {
  it("wraps the selection in a marker", () => {
    expect(toggleWrap({ value: "say hello now", start: 4, end: 9 }, "**")).toEqual({
      value: "say **hello** now",
      start: 6,
      end: 11,
    });
  });

  it("unwraps a selection that is already wrapped", () => {
    expect(toggleWrap({ value: "say **hello** now", start: 6, end: 11 }, "**")).toEqual({
      value: "say hello now",
      start: 4,
      end: 9,
    });
  });
});

describe("toggleBullets", () => {
  it("adds a bullet to every selected line", () => {
    const result = toggleBullets({ value: "a\nb\nc", start: 0, end: 3 });
    expect(result.value).toBe("- a\n- b\nc");
  });

  it("removes bullets when every selected line already has one", () => {
    const result = toggleBullets({ value: "- a\n- b", start: 0, end: 7 });
    expect(result.value).toBe("a\nb");
  });
});
