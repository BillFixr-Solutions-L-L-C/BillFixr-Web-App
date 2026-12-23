import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont } from "pdf-lib";
import { parseLetter, type LetterCell, type LetterRow, type LetterRun } from "@/lib/letterFormat";

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 54;
const FONT_SIZE = 11;
const LINE_HEIGHT = 15;
const BULLET_INDENT = 18;
// The breakdown table is set smaller than the body so four columns of
// finding/amount/authority/remedy fit the page width without the authority
// column wrapping to a word a line.
const TABLE_FONT_SIZE = 9;
const TABLE_LINE_HEIGHT = 11;
const CELL_PAD_X = 5;
const CELL_PAD_Y = 4;
const MIN_COL_WIDTH = 40;
const RULE = rgb(0.78, 0.82, 0.86);
// Heading sizes by markdown level; anything deeper than three sits at body
// size and is distinguished by its weight alone.
const HEADING_SIZES = [16, 13.5, 12];

type Fonts = { regular: PDFFont; bold: PDFFont; italic: PDFFont; boldItalic: PDFFont };

function fontFor(fonts: Fonts, run: LetterRun): PDFFont {
  if (run.bold && run.italic) return fonts.boldItalic;
  if (run.bold) return fonts.bold;
  if (run.italic) return fonts.italic;
  return fonts.regular;
}

// The built-in PDF fonts only cover a limited character set; anything
// outside it is replaced with "?" rather than making the whole download
// throw.
function makeSafe(font: PDFFont) {
  const supported = new Set(font.getCharacterSet());
  return (text: string) =>
    Array.from(text)
      .map((ch) => (/\s/.test(ch) ? " " : supported.has(ch.codePointAt(0)!) ? ch : "?"))
      .join("");
}

type Word = { text: string; font: PDFFont };

// Baked into the file itself, unlike the on-screen overlay — a letter
// downloaded while the case is still in progress carries the mark with it.
function stampWatermark(page: ReturnType<PDFDocument["addPage"]>, font: PDFFont, label: string) {
  const size = 46;
  const width = font.widthOfTextAtSize(label, size);
  for (let row = 0; row < 4; row++) {
    page.drawText(label, {
      x: (PAGE_WIDTH - width) / 2 - 60,
      y: 130 + row * 180,
      size,
      font,
      rotate: degrees(24),
      opacity: 0.08,
    });
  }
}

export async function buildLetterPdf(text: string, watermark?: string | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const fonts: Fonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
    italic: await pdf.embedFont(StandardFonts.HelveticaOblique),
    boldItalic: await pdf.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const safe = makeSafe(fonts.regular);

  function startPage() {
    const created = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    if (watermark) stampWatermark(created, fonts.bold, watermark);
    return created;
  }

  let page = startPage();
  let y = PAGE_HEIGHT - MARGIN;

  function newLine() {
    y -= LINE_HEIGHT;
    if (y < MARGIN) {
      page = startPage();
      y = PAGE_HEIGHT - MARGIN;
    }
  }

  function words(runs: LetterRun[], forceBold: boolean): Word[] {
    return runs.flatMap((run) =>
      run.text
        .split(/(\s+)/)
        .filter((part) => part.length > 0)
        .map((part) => ({
          text: safe(part),
          font: fontFor(fonts, forceBold ? { ...run, bold: true } : run),
        })),
    );
  }

  // Greedy wrap, same rule as the body text, but returning the lines rather
  // than drawing them: a cell's height is not known until its text is laid
  // out, and a row is only as tall as its tallest cell.
  function wrapToLines(cellWords: Word[], maxWidth: number): Word[][] {
    const lines: Word[][] = [];
    let line: Word[] = [];
    let used = 0;
    for (const word of cellWords) {
      const width = word.font.widthOfTextAtSize(word.text, TABLE_FONT_SIZE);
      const isSpace = word.text.trim() === "";
      if (isSpace && line.length === 0) continue;
      if (!isSpace && used + width > maxWidth && line.length > 0) {
        lines.push(line);
        line = [];
        used = 0;
      }
      line.push(word);
      used += width;
    }
    if (line.length > 0) lines.push(line);
    return lines.length > 0 ? lines : [[]];
  }

  function naturalWidth(cell: LetterCell, forceBold: boolean): number {
    return words(cell, forceBold).reduce(
      (total, word) => total + word.font.widthOfTextAtSize(word.text, TABLE_FONT_SIZE),
      0,
    );
  }

  // Share the page width out in proportion to how much text each column
  // actually holds -- an amount column should not be as wide as a remedy.
  function columnWidths(header: LetterRow | null, rows: LetterRow[]): number[] {
    const count = Math.max(header?.length ?? 0, ...rows.map((row) => row.length), 1);
    const available = PAGE_WIDTH - MARGIN * 2;
    const natural = Array.from({ length: count }, (_, i) =>
      Math.max(
        header?.[i] ? naturalWidth(header[i], true) : 0,
        ...rows.map((row) => (row[i] ? naturalWidth(row[i], false) : 0)),
        1,
      ),
    );
    const total = natural.reduce((a, b) => a + b, 0);
    let widths = natural.map((n) => (available * n) / total);

    // Columns that would come out too narrow to fit a word are raised to a
    // floor, and the difference is taken from the roomiest columns.
    const deficit = widths.reduce((sum, w) => sum + Math.max(0, MIN_COL_WIDTH - w), 0);
    if (deficit > 0) {
      const excess = widths.map((w) => Math.max(0, w - MIN_COL_WIDTH));
      const totalExcess = excess.reduce((a, b) => a + b, 0);
      widths = widths.map((w, i) =>
        Math.max(
          8,
          Math.max(MIN_COL_WIDTH, w) - (totalExcess > 0 ? (deficit * excess[i]) / totalExcess : 0),
        ),
      );
    }
    return widths;
  }

  function drawTableRow(cells: LetterRow, widths: number[], isHeader: boolean) {
    const laidOut = widths.map((width, i) =>
      wrapToLines(cells[i] ? words(cells[i], isHeader) : [], width - CELL_PAD_X * 2),
    );
    const tallest = Math.max(...laidOut.map((lines) => lines.length), 1);
    const height = tallest * TABLE_LINE_HEIGHT + CELL_PAD_Y * 2;

    // A row is never split across pages -- half a disputed charge on each
    // side of a page break reads as two different charges.
    if (y - height < MARGIN) {
      page = startPage();
      y = PAGE_HEIGHT - MARGIN;
    }

    const top = y;
    let x = MARGIN;
    laidOut.forEach((lines, i) => {
      let lineY = top - CELL_PAD_Y - TABLE_FONT_SIZE;
      for (const line of lines) {
        let lineX = x + CELL_PAD_X;
        for (const word of line) {
          page.drawText(word.text, { x: lineX, y: lineY, size: TABLE_FONT_SIZE, font: word.font });
          lineX += word.font.widthOfTextAtSize(word.text, TABLE_FONT_SIZE);
        }
        lineY -= TABLE_LINE_HEIGHT;
      }
      x += widths[i];
    });

    const right = MARGIN + widths.reduce((a, b) => a + b, 0);
    page.drawLine({
      start: { x: MARGIN, y: top - height },
      end: { x: right, y: top - height },
      thickness: 0.5,
      color: RULE,
    });
    y = top - height;
  }

  for (const block of parseLetter(text)) {
    if (block.kind === "table") {
      const widths = columnWidths(block.header, block.rows);
      const right = MARGIN + widths.reduce((a, b) => a + b, 0);
      if (y - TABLE_LINE_HEIGHT < MARGIN) {
        page = startPage();
        y = PAGE_HEIGHT - MARGIN;
      }
      page.drawLine({
        start: { x: MARGIN, y },
        end: { x: right, y },
        thickness: 0.5,
        color: RULE,
      });
      if (block.header) drawTableRow(block.header, widths, true);
      for (const row of block.rows) drawTableRow(row, widths, false);
      newLine();
      continue;
    }

    if (block.kind === "rule") {
      if (y - LINE_HEIGHT < MARGIN) {
        page = startPage();
        y = PAGE_HEIGHT - MARGIN;
      }
      y -= LINE_HEIGHT / 2;
      page.drawLine({
        start: { x: MARGIN, y },
        end: { x: PAGE_WIDTH - MARGIN, y },
        thickness: 0.5,
        color: RULE,
      });
      newLine();
      continue;
    }

    const headingSize = block.kind === "heading" ? (HEADING_SIZES[block.level - 1] ?? FONT_SIZE) : FONT_SIZE;
    const indent = block.kind === "bullet" ? BULLET_INDENT : 0;
    const maxWidth = PAGE_WIDTH - MARGIN * 2 - indent;

    const bodyWords = words(block.runs, block.kind === "heading");

    // Headings taller than the body text need the extra height reserved
    // before the first line is drawn, or they overlap the line above.
    if (block.kind === "heading") {
      y -= headingSize - FONT_SIZE + LINE_HEIGHT / 2;
      if (y < MARGIN) {
        page = startPage();
        y = PAGE_HEIGHT - MARGIN;
      }
    }

    let x = MARGIN + indent;
    if (block.kind === "bullet") {
      page.drawText("•", { x: MARGIN + 4, y, size: FONT_SIZE, font: fonts.regular });
    }

    for (const word of bodyWords) {
      const width = word.font.widthOfTextAtSize(word.text, headingSize);
      const isSpace = word.text.trim() === "";
      if (x + width > MARGIN + indent + maxWidth && !isSpace) {
        newLine();
        x = MARGIN + indent;
      }
      if (isSpace && x === MARGIN + indent) continue;
      page.drawText(word.text, { x, y, size: headingSize, font: word.font });
      x += width;
    }
    newLine();
  }

  return pdf.save();
}
