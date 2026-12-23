import { escapeHtml } from "@/lib/html";

// The appeal letter is stored as plain text in cases.appeal_letter_text.
// The editor's B / I / list buttons write light markdown-style markers
// (**bold**, *italic*, "- " bullets) so formatting survives without ever
// storing HTML; the PDF and the provider email both render from these
// markers, and every piece of text is escaped on the way out.

export type LetterRun = { text: string; bold: boolean; italic: boolean };
/** One cell's formatted text, and one row's cells. */
export type LetterCell = LetterRun[];
export type LetterRow = LetterCell[];
export type LetterBlock =
  | { kind: "paragraph" | "bullet"; runs: LetterRun[] }
  // The dispute letter's BILLING ITEMS TO VERIFY breakdown: a row per
  // verified finding with its disputed amount, the authority behind it
  // and the remedy demanded. The engine has always written it as a
  // markdown table and its own email renderer has always drawn it as a
  // real <table> -- so the provider saw a table while the customer, whose
  // copy is rendered here, got the raw pipes. Reported 2026-12-22: "go
  // back to the prev appeal letter that shows the breakdown".
  | { kind: "table"; header: LetterRow | null; rows: LetterRow[] }
  // The engine's letter template is written in markdown throughout, so the
  // same copy that carries the breakdown also carries `## BILLING ITEMS TO
  // VERIFY` and `---` rules. Rendered as paragraphs those markers reached
  // the customer literally, hashes and all.
  | { kind: "heading"; level: number; runs: LetterRun[] }
  | { kind: "rule" };

function parseRuns(line: string): LetterRun[] {
  const runs: LetterRun[] = [];
  let bold = false;
  let italic = false;
  let buffer = "";

  function flush() {
    if (buffer) runs.push({ text: buffer, bold, italic });
    buffer = "";
  }

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith("**", i)) {
      flush();
      bold = !bold;
      i += 1;
    } else if (line[i] === "*") {
      flush();
      italic = !italic;
    } else {
      buffer += line[i];
    }
  }
  flush();
  return runs;
}

// `---`, `***`, `___` on a line of their own. Three or more, because `--`
// is a dash in prose and `-` on its own starts a bullet.
function isHorizontalRule(line: string): boolean {
  return /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

// `| a | b |` -> ["a", "b"]. The outer pipes are delimiters, not cells.
function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1;
}

// `|---|---|` and friends. Markdown's alignment row, which carries no
// content and must never be drawn as one.
function isSeparatorRow(line: string): boolean {
  return isTableLine(line) && splitRow(line).every((cell) => /^:?-{1,}:?$/.test(cell));
}

export function parseLetter(text: string): LetterBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: LetterBlock[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (isTableLine(line) && !isSeparatorRow(line)) {
      // Collect the run of table lines, then decide what the first row is:
      // a header only if markdown's separator actually follows it. A table
      // pasted without one is all body, and promoting its first finding to
      // a heading would hide a disputed charge.
      const collected: string[] = [];
      let sawSeparator = false;
      let j = i;
      for (; j < lines.length && isTableLine(lines[j]); j++) {
        if (isSeparatorRow(lines[j])) {
          sawSeparator = sawSeparator || collected.length === 1;
          continue;
        }
        collected.push(lines[j]);
      }
      i = j - 1;

      const cells = collected.map((row) => splitRow(row).map(parseRuns));
      const header = sawSeparator && cells.length > 0 ? cells[0] : null;
      blocks.push({ kind: "table", header, rows: header ? cells.slice(1) : cells });
      continue;
    }

    // A stray separator with no table around it is not content either.
    if (isSeparatorRow(line)) continue;

    // `---` is checked before the bullet rule: a horizontal rule is not a
    // list item, and it has no space after the dash to tell them apart by.
    if (isHorizontalRule(line)) {
      blocks.push({ kind: "rule" });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, runs: parseRuns(heading[2]) });
      continue;
    }

    if (line.startsWith("- ")) {
      blocks.push({ kind: "bullet", runs: parseRuns(line.slice(2)) });
      continue;
    }
    blocks.push({ kind: "paragraph", runs: parseRuns(line) });
  }

  return blocks;
}

function runsToHtml(runs: LetterRun[]): string {
  return runs
    .map((r) => {
      let out = escapeHtml(r.text);
      if (r.bold) out = `<strong>${out}</strong>`;
      if (r.italic) out = `<em>${out}</em>`;
      return out;
    })
    .join("");
}

const TABLE_STYLE =
  "width:100%;border-collapse:collapse;margin:12px 0;font-size:13px";
const CELL_STYLE = "border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top";

function cellsToHtml(cells: LetterRow, tag: "td" | "th"): string {
  const extra = tag === "th" ? ";background-color:#f1f5f9;font-weight:700" : "";
  return cells.map((cell) => `<${tag} style="${CELL_STYLE}${extra}">${runsToHtml(cell)}</${tag}>`).join("");
}

export function letterToHtml(text: string): string {
  const blocks = parseLetter(text);
  let html = "";
  let inList = false;
  for (const block of blocks) {
    if (block.kind === "table") {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      const head = block.header ? `<thead><tr>${cellsToHtml(block.header, "th")}</tr></thead>` : "";
      const body = block.rows.map((row) => `<tr>${cellsToHtml(row, "td")}</tr>`).join("");
      html += `<table style="${TABLE_STYLE}">${head}<tbody>${body}</tbody></table>`;
      continue;
    }
    if (block.kind === "rule") {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      html += '<hr style="border:0;border-top:1px solid #cbd5e1;margin:16px 0" />';
      continue;
    }
    if (block.kind === "heading") {
      if (inList) {
        html += "</ul>";
        inList = false;
      }
      const size = [20, 17, 15, 14, 14, 14][block.level - 1] ?? 14;
      html += `<h${block.level} style="font-size:${size}px;font-weight:700;margin:16px 0 8px">${runsToHtml(block.runs)}</h${block.level}>`;
      continue;
    }
    if (block.kind === "bullet") {
      if (!inList) {
        html += "<ul>";
        inList = true;
      }
      html += `<li>${runsToHtml(block.runs)}</li>`;
      continue;
    }
    if (inList) {
      html += "</ul>";
      inList = false;
    }
    html += block.runs.length === 0 ? "<br>" : `<p style="margin:0">${runsToHtml(block.runs)}</p>`;
  }
  if (inList) html += "</ul>";
  return html;
}

export type Selection = { value: string; start: number; end: number };

// Wraps the selection in a marker (or unwraps it if already wrapped). With
// nothing selected, inserts an empty pair and leaves the cursor between.
export function toggleWrap({ value, start, end }: Selection, marker: string): Selection {
  const before = value.slice(0, start);
  const selected = value.slice(start, end);
  const after = value.slice(end);
  const m = marker.length;

  if (before.endsWith(marker) && after.startsWith(marker)) {
    return { value: before.slice(0, -m) + selected + after.slice(m), start: start - m, end: end - m };
  }
  return { value: before + marker + selected + marker + after, start: start + m, end: end + m };
}

// Toggles a "- " bullet on every line touched by the selection.
export function toggleBullets({ value, start, end }: Selection): Selection {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const nextBreak = value.indexOf("\n", end);
  const lineEnd = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(lineStart, lineEnd).split("\n");
  const allBulleted = lines.every((l) => l.startsWith("- "));
  const updated = lines.map((l) => (allBulleted ? l.slice(2) : l.startsWith("- ") ? l : `- ${l}`));
  const replaced = updated.join("\n");
  return {
    value: value.slice(0, lineStart) + replaced + value.slice(lineEnd),
    start: lineStart,
    end: lineStart + replaced.length,
  };
}
