const PLACEHOLDER_AT_RE = /⟦[TS]\d+⟧/y;
const HARD_BREAK_RE = /\r\n|\r|\n/;

interface Atom {
  readonly text: string;
  readonly width: number;
  readonly isPlaceholder: boolean;
  readonly isSpace: boolean;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function tokenizeAtoms(paragraph: string): Atom[] {
  const atoms: Atom[] = [];
  let i = 0;

  while (i < paragraph.length) {
    if (paragraph.charCodeAt(i) === 0x27e6) {
      PLACEHOLDER_AT_RE.lastIndex = i;
      const match = PLACEHOLDER_AT_RE.exec(paragraph);
      if (match !== null) {
        atoms.push({
          text: match[0],
          width: 0,
          isPlaceholder: true,
          isSpace: false,
        });
        i += match[0].length;
        continue;
      }
    }

    const cp = paragraph.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    atoms.push({
      text: ch,
      width: isWideCodePoint(cp) ? 2 : 1,
      isPlaceholder: false,
      isSpace: ch === ' ' || ch === '\t',
    });
    i += ch.length;
  }

  return atoms;
}

interface Segment {
  readonly atoms: readonly Atom[];
  readonly text: string;
  readonly width: number;
  readonly isSpace: boolean;
}

function groupIntoSegments(atoms: readonly Atom[]): Segment[] {
  const segments: Segment[] = [];
  let i = 0;

  while (i < atoms.length) {
    const atom = atoms[i];

    if (atom.isSpace) {
      const start = i;
      let text = '';
      let width = 0;
      while (i < atoms.length && atoms[i].isSpace) {
        text += atoms[i].text;
        width += atoms[i].width;
        i++;
      }
      segments.push({ atoms: atoms.slice(start, i), text, width, isSpace: true });
      continue;
    }

    if (atom.width === 2) {
      segments.push({ atoms: [atom], text: atom.text, width: 2, isSpace: false });
      i++;
      continue;
    }

    // Narrow non-space characters and zero-width placeholders form a word segment
    const start = i;
    let text = '';
    let width = 0;
    while (i < atoms.length && !atoms[i].isSpace && atoms[i].width !== 2) {
      text += atoms[i].text;
      width += atoms[i].width;
      i++;
    }
    segments.push({ atoms: atoms.slice(start, i), text, width, isSpace: false });
  }

  return segments;
}

function wrapParagraph(paragraph: string, maxLineWidth: number): string[] {
  if (paragraph === '') {
    return [''];
  }

  const atoms = tokenizeAtoms(paragraph);
  const segments = groupIntoSegments(atoms);
  const lines: string[] = [];

  let currentLine = '';
  let currentWidth = 0;
  let pendingSpace = '';
  let pendingSpaceWidth = 0;

  const flushLine = (): void => {
    lines.push(currentLine);
    currentLine = '';
    currentWidth = 0;
    pendingSpace = '';
    pendingSpaceWidth = 0;
  };

  for (const seg of segments) {
    if (seg.isSpace) {
      if (currentLine.length === 0) {
        // Preserve leading indentation spaces at the start of a paragraph/line
        if (currentWidth + seg.width <= maxLineWidth || currentLine.length === 0) {
          currentLine += seg.text;
          currentWidth += seg.width;
        }
      } else {
        pendingSpace += seg.text;
        pendingSpaceWidth += seg.width;
      }
      continue;
    }

    // Fits on current line (including any pending space)
    if (currentWidth + pendingSpaceWidth + seg.width <= maxLineWidth) {
      currentLine += pendingSpace + seg.text;
      currentWidth += pendingSpaceWidth + seg.width;
      pendingSpace = '';
      pendingSpaceWidth = 0;
      continue;
    }

    // Doesn't fit on current line; flush current line if it already has visible content
    if (currentLine.length > 0 && currentWidth > 0) {
      flushLine();
    } else {
      pendingSpace = '';
      pendingSpaceWidth = 0;
    }

    // If the segment fits on a fresh line (or is a single wide char on maxLineWidth === 1)
    if (currentWidth + seg.width <= maxLineWidth || seg.atoms.length === 1) {
      currentLine += seg.text;
      currentWidth += seg.width;
      continue;
    }

    // Overlong unbreakable segment: break cleanly on atom boundaries without splitting placeholders
    for (const atom of seg.atoms) {
      if (currentLine.length > 0 && currentWidth > 0 && currentWidth + atom.width > maxLineWidth) {
        flushLine();
      }
      currentLine += atom.text;
      currentWidth += atom.width;
    }
  }

  if (pendingSpace.length > 0 && currentWidth + pendingSpaceWidth <= maxLineWidth) {
    currentLine += pendingSpace;
  }

  if (currentLine.length > 0 || lines.length === 0) {
    lines.push(currentLine);
  }

  return lines;
}

/**
 * Word-wraps a shielded translated dialogue body to `maxLineWidth` visual columns
 * (CJK/wide = 2, ASCII/narrow = 1, `⟦Tk⟧`/`⟦Sk⟧` placeholders = 0), splitting
 * hard line breaks first and never splitting placeholders or UTF-16 surrogate pairs.
 */
export function wordWrapShielded(translatedBody: string, maxLineWidth = 52): string[] {
  if (!Number.isInteger(maxLineWidth) || maxLineWidth < 1) {
    throw new RangeError(
      `maxLineWidth must be a positive integer, received: ${String(maxLineWidth)}`
    );
  }

  if (translatedBody === '') {
    return [''];
  }

  const paragraphs = translatedBody.split(HARD_BREAK_RE);
  const result: string[] = [];
  for (const paragraph of paragraphs) {
    result.push(...wrapParagraph(paragraph, maxLineWidth));
  }
  return result;
}
