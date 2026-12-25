// Atlassian Document Format <-> Markdown.
//
// Jira Cloud's REST v3 takes and returns rich text (descriptions, comments) as
// ADF, a JSON tree. Agents and the panel both speak Markdown, so the plugin
// converts at the Jira boundary in both directions.
//
// The conversion covers what people actually type into an issue: paragraphs,
// headings, nested bullet/ordered lists, code blocks, quotes, rules, GFM tables,
// and inline bold, italic, strike, code, and links. Text in a node Markdown has
// no syntax for (a panel) is shown as plain blocks, and a node without text (an
// image, a mention) is shown by a stand-in such as `(attachment)` or `@Kim`, so
// reading never silently drops content. adf-edit.ts puts those nodes back when
// the Markdown is saved.

export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode {
  type: string;
  text?: string;
  marks?: AdfMark[];
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

// ---------------------------------------------------------------------------
// Stand-ins: the visible text of a node Markdown cannot show.
// ---------------------------------------------------------------------------

/** The parser's node for a stand-in found in Markdown; adf-edit.ts replaces it. */
export const STAND_IN = "standIn";

const ATTACHMENTS = new Set(["mediaSingle", "mediaGroup", "media", "mediaInline"]);
const INLINE_ATOMS = new Set([
  "mention",
  "emoji",
  "inlineCard",
  "date",
  "status",
  "mediaInline",
  "inlineExtension",
  "placeholder",
]);
/** Block types that are legitimately empty, so an empty one is no stand-in. */
const MAY_BE_EMPTY = new Set([
  "paragraph",
  "heading",
  "codeBlock",
  "blockquote",
  "rule",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "decisionList",
  "decisionItem",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell",
  "panel",
  "expand",
  "nestedExpand",
  "layoutSection",
  "layoutColumn",
  "doc",
]);

function isInline(node: AdfNode): boolean {
  return node.type === "text" || node.type === "hardBreak" || node.type === STAND_IN || INLINE_ATOMS.has(node.type);
}

/** A block shown as one stand-in: media, a card, a macro, or an unknown empty node. */
export function isBlockAtom(node: AdfNode): boolean {
  if (isInline(node)) return false;
  return ATTACHMENTS.has(node.type) || (!MAY_BE_EMPTY.has(node.type) && children(node).length === 0);
}

export function isAtom(node: AdfNode): boolean {
  return INLINE_ATOMS.has(node.type) || isBlockAtom(node);
}

function baseLabel(node: AdfNode): string {
  const attrs = node.attrs ?? {};
  const string = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
  if (ATTACHMENTS.has(node.type)) return "(attachment)";
  switch (node.type) {
    case "mention":
      return string(attrs.text) || "@user";
    case "emoji":
      return string(attrs.text) || string(attrs.shortName) || "(emoji)";
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return string(attrs.url) || "(link)";
    case "date": {
      const date = new Date(Number(attrs.timestamp ?? NaN));
      return Number.isNaN(date.getTime()) ? "(date)" : date.toISOString().slice(0, 10);
    }
    case "status":
      return string(attrs.text) ? `[${string(attrs.text)}]` : "(status)";
    case "extension":
    case "inlineExtension":
      return "(macro)";
    default:
      return string(node.text) || `(${node.type})`;
  }
}

/**
 * Whether the text right after a stand-in makes it part of something else: a
 * longer address or name (`@Kimberly`), or a link (`[DONE](https://x.dev)`).
 * Particles may follow a name (`@Kim님`).
 */
function goesOn(standIn: string, after: string): boolean {
  if (/^https?:/.test(standIn)) return /^(?:[\w/?#&=%+@-]|[.:]\w)/.test(after);
  if (standIn.startsWith("[")) return after.startsWith("(") && matchAt(LINK, standIn + after, 0) !== null;
  return /[\p{Script=Latin}\p{N}]$/u.test(standIn) && /^[\p{Script=Latin}\p{N}]/u.test(after);
}

/** The stand-ins of one ADF document, for rendering it and for finding them in Markdown. */
export class StandIns {
  private readonly labels = new Map<AdfNode, string>();
  private readonly byLength: string[];
  private readonly blockLabels = new Set<string>();

  constructor(root?: AdfNode) {
    const used = new Map<string, number>();
    const visit = (node: AdfNode) => {
      if (!isAtom(node)) {
        children(node).forEach(visit);
        return;
      }
      const base = baseLabel(node);
      const count = (used.get(base) ?? 0) + 1;
      used.set(base, count);
      // `(attachment)` says nothing about which one it is, so the next ones are numbered.
      const label = base.startsWith("(") && count > 1 ? `${base.slice(0, -1)} ${count})` : base;
      this.labels.set(node, label);
      if (isBlockAtom(node)) this.blockLabels.add(label);
    };
    if (root !== undefined) visit(root);
    this.byLength = [...new Set(this.labels.values())].sort((a, b) => b.length - a.length);
  }

  of(node: AdfNode): string {
    return node.type === STAND_IN ? (node.text ?? "") : (this.labels.get(node) ?? baseLabel(node));
  }

  /** The stand-in that starts at `index`. */
  at(text: string, index: number): string | undefined {
    return this.byLength.find(
      (label) => text.startsWith(label, index) && !goesOn(label, text.slice(index + label.length)),
    );
  }

  isBlock(line: string): boolean {
    return this.blockLabels.has(line.trim());
  }
}

const NO_STAND_INS = new StandIns();

// ---------------------------------------------------------------------------
// Markdown -> ADF
// ---------------------------------------------------------------------------

// A code span opens and closes with backtick runs of equal length, so
// ```` ``` ```` holds three backticks. One space of padding on each side is
// dropped, as in CommonMark.
const CODE_SPAN = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/y;

function codeSpanText(content: string): string {
  return /^ [\s\S]* $/.test(content) && content.trim() !== "" ? content.slice(1, -1) : content;
}

/** Wraps text in a backtick run longer than any run inside it. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** `[label](address)`; the label may hold one level of brackets, the address of parentheses. */
const LINK =
  /\[((?:[^[\]\\]|\\.|\[(?:[^[\]\\]|\\.)*\])+)\]\((?:<([^<>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))\)/y;
/** A bare address, up to an escape, a link, or the marker that closes emphasis around it. */
const BARE_URL = /https?:\/\/(?:(?!\*\*|~~)[^\s<>`\\[])+/y;
/** `__init__`: a name, not bold text. */
const DUNDER_NAME = /__[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*__(?!\w)/y;
/** Characters a backslash makes literal. Elsewhere a backslash is just text (`C:\temp`). */
const MARKER = /[*_~`[\]]/;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function bareUrlAt(text: string, index: number): string {
  const url = matchAt(BARE_URL, text, index)?.[0] ?? "";
  let end = url.length;
  while (end > 0 && /[?!.,:;*_~'")\]]/.test(url[end - 1] ?? "")) end -= 1;
  return url.slice(0, end);
}

function dunderNameAt(text: string, index: number): string {
  return /\w/.test(text[index - 1] ?? "") ? "" : (matchAt(DUNDER_NAME, text, index)?.[0] ?? "");
}

/** A run of `*`, `_` or `~~` that may open or close emphasis. */
interface Delimiter {
  char: string;
  length: number;
  runLength: number;
  opens: boolean;
  closes: boolean;
  marks: AdfMark[];
}

const isSpace = (char: string) => char === "" || /\s/.test(char);
const isPunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
const isAsciiWord = (char: string) => /[A-Za-z0-9]/.test(char);

/**
 * CommonMark's rules for which runs open and close, with differences for what
 * people type: a word may follow closing punctuation (`**값(예)**입니다`,
 * `**Note:**text`), and `2*3*4` and globs such as `src/*.ts` are not emphasis.
 */
function delimiter(text: string, start: number, length: number): Delimiter {
  const char = text[start] ?? "";
  const before = text[start - 1] ?? "";
  const after = text[start + length] ?? "";
  const loose = (other: string) =>
    isSpace(other) || isPunctuation(other) || other.charCodeAt(0) > 0x7f;
  const left = !isSpace(after) && (!isPunctuation(after) || loose(before));
  const right = !isSpace(before) && (!isPunctuation(before) || loose(after));
  const result = { char, length, runLength: length, opens: left, closes: right, marks: [] };
  if (char === "~") {
    const pair = length === 2;
    return { ...result, opens: pair && !isSpace(after), closes: pair && !isSpace(before) };
  }
  if (char === "_") {
    return {
      ...result,
      opens: left && (!right || isPunctuation(before)),
      closes: right && (!left || isPunctuation(after)),
    };
  }
  const rest = text.slice(start + length, start + length + 2);
  const inGlob = before === "/" ? /^(?:\/|\.[\w*{])/.test(rest) : isSpace(before) && rest === "/*";
  if (inGlob) return { ...result, opens: false, closes: false };
  // `image/*, video/*` and `src/*_test.go lib/*_test.go`: two globs, not a pair.
  if (before === "/" && /[,.;:!?|)\]}"']/.test(after)) return { ...result, opens: false };
  if (before === "/" && /[-_{[]/.test(after)) return { ...result, closes: false };
  if (length === 1 && isAsciiWord(before) && isAsciiWord(after)) return { ...result, opens: false };
  return { ...result, closes: right || (length === 2 && /[:.!?]/.test(before)) };
}

// ADF lets a `code` mark combine only with `link`; Jira rejects the whole
// document (400 INVALID_INPUT) otherwise. So `**see `x`**` keeps `x` as code
// and leaves that span unbolded rather than failing the write.
function withMark(nodes: AdfNode[], mark: AdfMark): AdfNode[] {
  return nodes.map((node) => {
    if (node.type !== "text" && node.type !== STAND_IN) return node;
    const isCode = node.marks?.some((existing) => existing.type === "code") ?? false;
    if (isCode && mark.type !== "link") return node;
    if (node.marks?.some((existing) => existing.type === mark.type)) return node;
    return { ...node, marks: [...(node.marks ?? []), mark] };
  });
}

/** Joins neighboring text nodes that carry the same marks. */
export function joinText(nodes: AdfNode[]): AdfNode[] {
  const joined: AdfNode[] = [];
  for (const node of nodes) {
    const last = joined[joined.length - 1];
    if (
      node.type === "text" &&
      last?.type === "text" &&
      JSON.stringify(node.marks ?? []) === JSON.stringify(last.marks ?? [])
    ) {
      joined[joined.length - 1] = { ...last, text: (last.text ?? "") + (node.text ?? "") };
    } else if (node.type !== "text" || (node.text ?? "") !== "") {
      joined.push(node);
    }
  }
  return joined;
}

/** Pairs closing runs with the nearest opening run of the same character. */
function resolveEmphasis(pieces: Array<AdfNode[] | Delimiter>): AdfNode[] {
  for (let index = 0; index < pieces.length; index += 1) {
    const closer = pieces[index]!;
    if (Array.isArray(closer) || !closer.closes) continue;
    for (let position = index - 1; position >= 0 && closer.length > 0; position -= 1) {
      const opener = pieces[position]!;
      if (Array.isArray(opener) || !opener.opens || opener.char !== closer.char || opener.length === 0) continue;
      // CommonMark's rule of three: `*foo**bar*` is one emphasis, not two.
      if (
        (opener.closes || closer.opens) &&
        (opener.runLength + closer.runLength) % 3 === 0 &&
        (opener.runLength % 3 !== 0 || closer.runLength % 3 !== 0)
      ) {
        continue;
      }
      const used = Math.min(opener.length, closer.length, 2);
      const mark = { type: closer.char === "~" ? "strike" : used === 2 ? "strong" : "em" };
      for (let inner = position + 1; inner < index; inner += 1) {
        const piece = pieces[inner]!;
        if (Array.isArray(piece)) pieces[inner] = withMark(piece, mark);
        else {
          if (!piece.marks.some((existing) => existing.type === mark.type)) piece.marks.push(mark);
          piece.opens = false;
        }
      }
      opener.length -= used;
      closer.length -= used;
      if (opener.length > 0) position += 1; // the rest of the run may open again
    }
  }
  return joinText(
    pieces.flatMap((piece) => {
      if (Array.isArray(piece)) return piece;
      const text = piece.char.repeat(piece.length);
      return [{ type: "text", text, ...(piece.marks.length > 0 ? { marks: piece.marks } : {}) }];
    }),
  );
}

export function inlineToAdf(text: string, standIns = NO_STAND_INS): AdfNode[] {
  const pieces: Array<AdfNode[] | Delimiter> = [];
  let literal = "";
  let index = 0;
  const push = (piece: AdfNode[] | Delimiter) => {
    if (literal !== "") pieces.push([{ type: "text", text: literal }]);
    literal = "";
    pieces.push(piece);
  };
  while (index < text.length) {
    const standIn = standIns.at(text, index);
    if (standIn !== undefined) {
      push([{ type: STAND_IN, text: standIn }]);
      index += standIn.length;
      continue;
    }
    const char = text[index] ?? "";
    const run = matchAt(/([\\*_~`])\1*/y, text, index)?.[0].length ?? 1;
    if (char === "\\") {
      // Before a marker, two backslashes are one, and an odd one escapes it.
      const next = text[index + run] ?? "";
      const escapes = MARKER.test(next);
      literal += "\\".repeat(escapes ? Math.floor(run / 2) : run);
      index += run;
      if (escapes && run % 2 === 1) {
        literal += next;
        index += 1;
      }
      continue;
    }
    if (char === "`") {
      const code = matchAt(CODE_SPAN, text, index);
      if (code !== null) {
        push([{ type: "text", text: codeSpanText(code[2] ?? ""), marks: [{ type: "code" }] }]);
        index += code[0].length;
        continue;
      }
    } else if (char === "[") {
      const link = matchAt(LINK, text, index);
      if (link !== null) {
        const href = link[2] ?? link[3] ?? "";
        push(withMark(inlineToAdf(link[1] ?? "", standIns), { type: "link", attrs: { href } }));
        index += link[0].length;
        continue;
      }
    } else if (char === "*" || char === "_" || char === "~") {
      const name = char === "_" ? dunderNameAt(text, index) : "";
      if (name !== "") {
        literal += name;
        index += name.length;
        continue;
      }
      push(delimiter(text, index, run));
      index += run;
      continue;
    } else if (char === "h") {
      const url = bareUrlAt(text, index);
      if (url !== "") {
        literal += url;
        index += url.length;
        continue;
      }
    }
    literal += text.slice(index, index + run);
    index += run;
  }
  push([]);
  return resolveEmphasis(pieces);
}

/** One paragraph; each further line follows a hard break, as Jira's own editor keeps it. */
function paragraph(lines: string[], standIns: StandIns): AdfNode {
  const content = lines.flatMap((line, position) => [
    ...(position > 0 ? [{ type: "hardBreak" }] : []),
    ...inlineToAdf(line, standIns),
  ]);
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}

// GFM table: a header row, a `| --- | :-: |` delimiter row, then body rows.
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Splits a table row on unescaped pipes outside code spans; `\|` becomes `|`. */
export function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let position = 0; position < row.length; position += 1) {
    const char = row[position];
    if (char === "\\" && row[position + 1] === "|") {
      cell += "|";
      position += 1;
    } else if (char === "\\" && /^\\+`/.test(row.slice(position))) {
      // An escaped backtick opens no code span.
      const run = /^\\+/.exec(row.slice(position))?.[0].length ?? 1;
      const end = position + run + (run % 2);
      cell += row.slice(position, end);
      position = end - 1;
    } else if (char === "`") {
      // A code span runs to the next backtick run of the same length; pipes
      // inside it stay text. An unmatched run is literal backticks.
      const run = /^`+/.exec(row.slice(position))?.[0] ?? "`";
      const close = new RegExp(`(?<!\`)${run}(?!\`)`).exec(row.slice(position + run.length));
      const end = close === null ? position + run.length : position + run.length + close.index + run.length;
      cell += row.slice(position, end).replace(/\\\|/g, "|");
      position = end - 1;
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells;
}

export function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index] ?? "";
  const delimiter = lines[index + 1] ?? "";
  if (!header.includes("|") || !TABLE_DELIMITER.test(delimiter)) return false;
  return splitTableRow(header).length === splitTableRow(delimiter).length;
}

/** The Markdown a table cell was read from, for adf-edit.ts. */
export const cellSource = new WeakMap<AdfNode, string>();

function tableToAdf(rows: string[][], standIns: StandIns): AdfNode {
  // A row with more cells than the header widens the table; its text is not dropped.
  const width = Math.max(...rows.map((row) => row.length));
  /** Whether an attachment or another block stands on a line of its own. */
  const holdsBlock = (nodes: AdfNode[]): boolean =>
    nodes.some((node) => {
      const [only, ...more] = children(node);
      return only?.type === STAND_IN && more.length === 0 ? standIns.isBlock(only.text ?? "") : holdsBlock(children(node));
    });
  const cellContent = (source: string): AdfNode[] => {
    // Agents often break a line inside a cell with `<br>`; ADF wants a hardBreak.
    const lines = source.split(/<br\s*\/?>/i);
    const blocks = parseBlocks(lines, standIns);
    return holdsBlock(blocks) ? blocks : [paragraph(lines.map((line) => line.trim()), standIns)];
  };
  return {
    type: "table",
    attrs: { isNumberColumnEnabled: false, layout: "default" },
    content: rows.map((row, rowIndex) => ({
      type: "tableRow",
      content: Array.from({ length: width }, (_unused, column) => {
        const source = row[column] ?? "";
        const cell = {
          type: rowIndex === 0 ? "tableHeader" : "tableCell",
          attrs: {},
          content: cellContent(source),
        };
        cellSource.set(cell, source);
        return cell;
      }),
    })),
  };
}

const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^>\s?/;
const FENCE = /^( {0,3})(`{3,}|~{3,})\s*(.*)$/;

const isBlank = (line: string) => line.trim() === "";

/** The column a line's text starts at; a tab goes to the next multiple of four. */
function indentOf(line: string): number {
  let column = 0;
  for (const char of line) {
    if (char === "\t") column += 4 - (column % 4);
    else if (char === " ") column += 1;
    else break;
  }
  return column;
}

/** Removes up to `columns` columns of leading whitespace. */
function dedent(line: string, columns: number): string {
  let index = 0;
  let column = 0;
  while (column < columns && (line[index] === " " || line[index] === "\t")) {
    column += line[index] === "\t" ? 4 - (column % 4) : 1;
    index += 1;
  }
  // A tab may reach past the wanted column; the rest of it stays as spaces.
  return " ".repeat(Math.max(0, column - columns)) + line.slice(index);
}

interface Marker {
  type: "bulletList" | "orderedList";
  order: number;
  indent: number;
  /** Column the item's own text starts at. */
  width: number;
  text: string;
}

function listMarker(line: string): Marker | null {
  const match = /^\s*([-*+]|(\d{1,9})[.)])(\s+)(.*)$/.exec(line);
  if (match === null || RULE.test(line)) return null;
  const indent = indentOf(line);
  const gap = match[3]?.length ?? 1;
  return {
    type: match[2] === undefined ? "bulletList" : "orderedList",
    order: Number(match[2] ?? 1),
    indent,
    width: indent + (match[1]?.length ?? 1) + (gap > 4 ? 1 : gap),
    text: match[4] ?? "",
  };
}

/**
 * An opening code fence. Backticks after it make the line a code span instead,
 * and `~~~ words ~~~` is a line of text. `rest`: words after the language that
 * are not settings such as `title="x"`; they belong to the code.
 */
function openingFence(line: string): { indent: number; fence: string; language: string; rest: string } | null {
  const match = FENCE.exec(line);
  if (match === null) return null;
  const fence = match[2] ?? "";
  const info = (match[3] ?? "").trim();
  if (fence.startsWith("`") ? info.includes("`") : /[\s~`]/.test(info)) return null;
  const language = info.split(/\s/)[0] ?? "";
  const rest = info.slice(language.length).trim();
  const settings = rest.replace(/[\w:-]+=(?:"[^"]*"|'[^']*'|\S+)|\{[^}]*\}/g, "").trim() === "";
  return { indent: match[1]?.length ?? 0, fence, language, rest: settings ? "" : rest };
}

function closesFence(line: string, fence: string): boolean {
  const match = FENCE.exec(line);
  return match !== null && match[3] === "" && (match[2] ?? "").startsWith(fence);
}

/** Whether a line ends the paragraph above it and starts a block of its own. */
function interrupts(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    openingFence(line) !== null ||
    /^#{1,6}\s/.test(line) ||
    QUOTE.test(line) ||
    listMarker(line) !== null ||
    (RULE.test(line) && /^\s*[-*]\s/.test(line)) ||
    isTableStart(lines, index)
  );
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  // Line 0 of a paragraph is also read as a rule; a later `---` stays text.
  return interrupts(lines, index) || (index === 0 && RULE.test(line)) || (index > 0 && isTableStart(lines, index - 1));
}

const escapeStart = (line: string) =>
  /^\s*\d{1,9}[.)]\s/.test(line) ? line.replace(/[.)]/, "\\$&") : line.replace(/\S/, "\\$&");

/** Escapes lines of a paragraph that would read as a list, heading, quote, … */
function escapeBlockStarts(text: string): string {
  const lines = text.split("\n");
  return lines.map((line, index) => (startsBlock(lines, index) ? escapeStart(line) : line)).join("\n");
}

/** Undoes escapeBlockStarts; a backslash that guards nothing stays. */
function unescapeBlockStarts(lines: string[]): string[] {
  const plain = lines.map((line) => line.replace(/^(\s*(?:\d{1,9}(?=\\[.)]))?)\\/, "$1"));
  return lines.map((line, index) =>
    plain[index] !== line && startsBlock(plain, index) && escapeStart(plain[index] ?? "") === line
      ? (plain[index] ?? "")
      : line,
  );
}

/** Reads one list; items nest by indentation. Returns the index after it. */
function readList(lines: string[], start: number, first: Marker, standIns: StandIns): [AdfNode, number] {
  const items: AdfNode[] = [];
  let index = start;
  while (index < lines.length) {
    const marker = listMarker(lines[index] ?? "");
    if (marker === null || marker.type !== first.type) break;
    const body = [marker.text];
    index += 1;
    while (index < lines.length) {
      let next = index;
      while (next < lines.length && isBlank(lines[next] ?? "")) next += 1;
      const line = lines[next] ?? "";
      const indent = indentOf(line);
      const nested = indent >= marker.indent + 2;
      // After a blank line only indented text still belongs to the item; right
      // below it, a line wrapped with any indent does.
      if (!nested && (next > index || indent === 0 || listMarker(line) !== null)) break;
      while (index <= next) {
        if (index < lines.length) body.push(dedent(lines[index] ?? "", marker.width));
        index += 1;
      }
    }
    index = Math.min(index, lines.length);
    const content = parseBlocks(body, standIns, true);
    if (content[0] === undefined || content[0].type.endsWith("List")) content.unshift({ type: "paragraph" });
    items.push({ type: "listItem", content });
  }
  return [
    { type: first.type, ...(first.order === 1 ? {} : { attrs: { order: first.order } }), content: items },
    index,
  ];
}

/**
 * `inItem`: the lines are a list item's content, where ADF allows only
 * paragraphs, code blocks and lists. Anything else there stays text.
 */
function parseBlocks(lines: string[], standIns: StandIns, inItem = false): AdfNode[] {
  const content: AdfNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (isBlank(line)) {
      index += 1;
      continue;
    }

    const opening = openingFence(line);
    if (opening !== null) {
      const body: string[] = opening.rest === "" ? [] : [opening.rest];
      index += 1;
      while (index < lines.length && !closesFence(lines[index] ?? "", opening.fence)) {
        const current = lines[index] ?? "";
        body.push(opening.indent > 0 ? dedent(current, opening.indent) : current);
        index += 1;
      }
      index += 1; // closing fence (or end of input)
      const text = body.join("\n");
      content.push({
        type: "codeBlock",
        ...(opening.language ? { attrs: { language: opening.language } } : {}),
        ...(text.length > 0 ? { content: [{ type: "text", text }] } : {}),
      });
      continue;
    }

    if (standIns.isBlock(line)) {
      content.push({ type: "paragraph", content: [{ type: STAND_IN, text: line.trim() }] });
      index += 1;
      continue;
    }

    // An item's first line is its text, even in `- - a`.
    const marker = inItem && index === 0 ? null : listMarker(line);
    if (marker !== null) {
      const [list, next] = readList(lines, index, marker, standIns);
      content.push(list);
      index = next;
      continue;
    }

    if (!inItem) {
      const heading = HEADING.exec(line);
      if (heading !== null) {
        content.push({
          type: "heading",
          attrs: { level: heading[1]?.length ?? 1 },
          content: inlineToAdf((heading[2] ?? "").trim(), standIns),
        });
        index += 1;
        continue;
      }

      if (RULE.test(line)) {
        content.push({ type: "rule" });
        index += 1;
        continue;
      }

      if (QUOTE.test(line)) {
        const quoted: string[] = [];
        while (index < lines.length && QUOTE.test(lines[index] ?? "")) {
          quoted.push((lines[index] ?? "").replace(QUOTE, ""));
          index += 1;
        }
        content.push({ type: "blockquote", content: parseBlocks(quoted, standIns) });
        continue;
      }

      if (isTableStart(lines, index)) {
        const rows = [splitTableRow(line)];
        index += 2; // header and delimiter
        while (index < lines.length) {
          const current = lines[index] ?? "";
          if (current.trim() === "" || !current.includes("|")) break;
          rows.push(splitTableRow(current));
          index += 1;
        }
        content.push(tableToAdf(rows, standIns));
        continue;
      }
    }

    // Paragraph: this line, whatever it is, and the plain lines after it.
    const block: string[] = [];
    do {
      block.push(lines[index] ?? "");
      index += 1;
    } while (
      index < lines.length &&
      !isBlank(lines[index] ?? "") &&
      !standIns.isBlock(lines[index] ?? "") &&
      !(inItem
        ? openingFence(lines[index] ?? "") !== null || listMarker(lines[index] ?? "") !== null
        : interrupts(lines, index))
    );
    content.push(paragraph(unescapeBlockStarts(inItem ? block.map((text) => text.trimStart()) : block), standIns));
  }

  return content;
}

export function markdownToAdf(markdown: string, standIns = NO_STAND_INS): AdfDoc {
  return { type: "doc", version: 1, content: parseBlocks(markdown.replace(/\r\n?/g, "\n").split("\n"), standIns) };
}

// ---------------------------------------------------------------------------
// ADF -> Markdown
// ---------------------------------------------------------------------------

export function isNode(value: unknown): value is AdfNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

export function children(node: AdfNode): AdfNode[] {
  return Array.isArray(node.content) ? node.content.filter(isNode) : [];
}

/** The marks Markdown can show, outermost first. */
const MARKS = ["link", "strike", "strong", "em"] as const;
const MARK_SYNTAX: Record<string, string> = { strike: "~~", strong: "**", em: "*" };

/** A piece of text with the marks it opens in Markdown. */
interface Run {
  text: string;
  marks: AdfMark[];
  kind: "text" | "break" | "code" | "standIn";
}

function toRuns(nodes: AdfNode[], standIns: StandIns): Run[] {
  const runs: Run[] = [];
  const add = (run: Run) => {
    const last = runs[runs.length - 1];
    if (last?.kind === "standIn" && goesOn(last.text, run.text)) {
      runs.push({ text: " ", marks: [], kind: "text" });
    }
    if (last?.kind === run.kind && (run.kind === "text" || run.kind === "code") && sameMarks(last.marks, run.marks)) {
      last.text += run.text;
    } else {
      runs.push(run);
    }
  };
  for (const node of nodes) {
    if (node.type === "hardBreak") add({ text: "\n", marks: [], kind: "break" });
    else if (node.type !== "text") add({ text: standIns.of(node), marks: [], kind: "standIn" });
    else if (node.text) {
      const own = Array.isArray(node.marks) ? node.marks : [];
      const code = own.some((mark) => mark.type === "code");
      const marks = MARKS.flatMap((type) => own.find((mark) => mark.type === type) ?? []).filter(
        (mark) => (mark.type === "link" ? typeof mark.attrs?.href === "string" : !code),
      );
      add({ text: node.text, marks, kind: code ? "code" : "text" });
    }
  }
  return runs;
}

const markKey = (mark: AdfMark) => `${mark.type} ${mark.type === "link" ? String(mark.attrs?.href) : ""}`;
const sameMarks = (a: AdfMark[], b: AdfMark[]) => a.map(markKey).join("\n") === b.map(markKey).join("\n");

/** What a reader sees, per character, to tell whether Markdown reads back the same. */
function appearance(runs: Run[]): string {
  return runs
    .flatMap((run) =>
      run.kind === "code" || run.kind === "standIn"
        ? [`${run.kind} ${run.text} ${run.marks.map(markKey).join()}`]
        : [...run.text].map((char) => (/\s/.test(char) ? char : `${char} ${run.marks.map(markKey).join()}`)),
    )
    .join("\0");
}

/** Puts a backslash before every marker that could be read as formatting. */
function escapeText(text: string): string {
  let escaped = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    const url = char === "h" ? bareUrlAt(text, index) : "";
    if (url !== "") {
      escaped += url;
      index += url.length;
      continue;
    }
    const name = char === "_" ? dunderNameAt(text, index) : "";
    if (name !== "") {
      escaped += name;
      index += name.length;
      continue;
    }
    const inWord = /[\p{L}\p{N}]/u;
    if (char === "\\") {
      const run = matchAt(/\\+/y, text, index)?.[0] ?? char;
      escaped += MARKER.test(text[index + run.length] ?? "") ? run + run : run;
      index += run.length;
      continue;
    }
    const literal =
      !MARKER.test(char) ||
      (char === "_" && inWord.test(text[index - 1] ?? "") && inWord.test(text[index + 1] ?? "")) ||
      (char === "~" && text[index - 1] !== "~" && text[index + 1] !== "~");
    escaped += literal ? char : `\\${char}`;
    index += 1;
  }
  return escaped;
}

function escapeStrayBackticks(markdown: string): string {
  return markdown.replace(/(\\+)`?|(`+)(?!`)[\s\S]*?[^`]\2(?!`)|`+/g, (part, slashes, span) =>
    slashes === undefined && span === undefined ? part.replace(/`/g, "\\`") : part,
  );
}

function linkEnd(mark: AdfMark): string {
  const href = String(mark.attrs?.href);
  const plain = matchAt(LINK, `[x](${href})`, 0)?.[3] === href;
  return plain ? `](${href})` : `](<${href.replace(/[<>\n]/g, encodeURIComponent)}>)`;
}

function writeRuns(runs: Run[], escape: boolean): string {
  let markdown = "";
  let open: AdfMark[] = [];
  const write = (piece: string) => {
    // A backslash that ends the text before a marker would escape the marker.
    const slashes = /\\+$/.exec(markdown)?.[0] ?? "";
    markdown += escape && MARKER.test(piece[0] ?? "") ? slashes + piece : piece;
  };
  const shared = (marks: AdfMark[]) => {
    const end = open.findIndex((mark, index) => marks[index] === undefined || markKey(mark) !== markKey(marks[index]));
    return end === -1 ? open.length : end;
  };
  const closeTo = (count: number) => {
    for (const mark of open.slice(count).reverse()) write(MARK_SYNTAX[mark.type] ?? linkEnd(mark));
    open = open.slice(0, count);
  };
  runs.forEach((run, index) => {
    // Markers must touch a word, so space at either end of a run goes outside.
    const words = run.kind === "code" ? codeSpan(run.text) : run.text;
    const text = words.trim();
    const before = text === "" ? words : words.slice(0, words.indexOf(text));
    const after = text === "" ? "" : words.slice(before.length + text.length);
    if (text !== "") {
      closeTo(shared(run.marks));
      write(before);
      for (const mark of run.marks.slice(open.length)) write(mark.type === "link" ? "[" : (MARK_SYNTAX[mark.type] ?? ""));
      open = run.marks;
      write(escape && run.kind === "text" ? escapeText(text) : text);
    } else {
      write(before);
    }
    const next = runs[index + 1];
    closeTo(next === undefined || /\n/.test(run.text + next.text) ? 0 : shared(next.marks));
    write(after);
  });
  return markdown;
}

function inlineToMarkdown(nodes: AdfNode[], standIns: StandIns): string {
  const runs = toRuns(nodes, standIns);
  const readsBack = (markdown: string, wanted = runs) =>
    appearance(toRuns(paragraph(markdown.split("\n"), standIns).content ?? [], standIns)) === appearance(wanted);
  // Escape only where the text would otherwise read as formatting.
  const plain = writeRuns(runs, false);
  if (readsBack(plain)) return plain;
  const escaped = writeRuns(runs, true);
  if (readsBack(escaped)) return escaped;
  // Markdown cannot place some emphasis, such as on part of a word. Keep the
  // words, and the emphasis of every run that still reads back.
  let shown = runs.map((run) => ({ ...run, marks: run.marks.filter((mark) => mark.type === "link") }));
  let tries = Math.min(200, Math.ceil(50_000 / runs.length)); // a huge paragraph stays fast
  const restore = (start: number, end: number) => {
    if (tries === 0 || runs.slice(start, end).every((run) => run.marks.every((mark) => mark.type === "link"))) return;
    tries -= 1;
    const next = shown.map((run, index) => (index >= start && index < end ? runs[index]! : run));
    if (readsBack(writeRuns(next, true), next)) shown = next;
    else if (end - start > 1) {
      const middle = (start + end) >> 1;
      restore(start, middle);
      restore(middle, end);
    }
  };
  restore(0, runs.length);
  return writeRuns(shown, true);
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 ? line : `${prefix}${line}`))
    .join("\n");
}

/** Blocks inside a list item: a list or code block may follow its text directly. */
function itemToMarkdown(blocks: AdfNode[], standIns: StandIns): string {
  let markdown = blocks[0]?.type.endsWith("List") ? "\n" : "";
  blocks.forEach((block, index) => {
    const tight = blocks[index - 1]?.type === "paragraph" && /^(bulletList|orderedList|taskList|codeBlock)$/.test(block.type);
    if (index > 0) markdown += tight ? "\n" : "\n\n";
    markdown += blockToMarkdown(block, standIns);
  });
  // A blank line at the end would end the list.
  const lines = markdown.split("\n");
  while (lines.length > 1 && isBlank(lines[lines.length - 1] ?? "")) lines.pop();
  return lines.join("\n");
}

/** Whether a block's children are inline: a paragraph, or an unknown block that acts like one. */
export function isTextBlock(node: AdfNode): boolean {
  if (/^(paragraph|heading|decisionItem|taskItem)$/.test(node.type)) return true;
  const inner = children(node);
  return node.type !== "codeBlock" && inner.length > 0 && inner.every(isInline);
}

export function blockToMarkdown(node: AdfNode, standIns: StandIns): string {
  if (isAtom(node)) return standIns.of(node);
  switch (node.type) {
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${inlineToMarkdown(children(node), standIns).replace(/\n+/g, " ")}`;
    }
    case "codeBlock": {
      const language = node.attrs?.language;
      const body = children(node)
        .map((child) => child.text ?? "")
        .join("");
      const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longest + 1);
      return `${fence}${typeof language === "string" ? language : ""}\n${body}\n${fence}`;
    }
    case "blockquote":
      return blocksToMarkdown(children(node), standIns)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    case "rule":
      return "---";
    case "bulletList":
    case "orderedList": {
      const order = Number(node.attrs?.order ?? 1);
      return children(node)
        .map((item, position) => {
          const marker = node.type === "bulletList" ? "- " : `${order + position}. `;
          return `${marker}${indent(itemToMarkdown(children(item), standIns), " ".repeat(marker.length))}`;
        })
        .join("\n");
    }
    case "taskList":
      return children(node)
        .map((item) => {
          if (item.type === "taskList") return `  ${indent(blockToMarkdown(item, standIns), "  ")}`;
          const inline = children(item).flatMap((child) => (isInline(child) ? [child] : children(child)));
          const box = item.attrs?.state === "DONE" ? "[x]" : "[ ]";
          const text = `${box} ${inlineToMarkdown(inline, standIns)}`.replace(/\n\s*(?=\n|$)/g, "");
          return `- ${indent(escapeBlockStarts(text), "  ")}`;
        })
        .join("\n");
    case "table": {
      // GFM needs the delimiter row after the header, or the pipes render as text.
      const rows = children(node).map((row) => children(row).map((cell) => cellToMarkdown(cell, standIns).replace(/\|/g, "\\|")));
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map((row) => row.length));
      const join = (cells: string[]) =>
        `| ${Array.from({ length: width }, (_unused, column) => cells[column] ?? "").join(" | ")} |`;
      const line = (cells: string[]) => {
        const text = join(cells);
        // Stray backticks in two cells would read as one code span across them.
        return splitTableRow(text).length === width ? text : join(cells.map(escapeStrayBackticks));
      };
      return [line(rows[0] ?? []), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
    }
    default: {
      // panel, expand, layoutSection, …: keep their text.
      return isTextBlock(node)
        ? escapeBlockStarts(inlineToMarkdown(children(node), standIns))
        : blocksToMarkdown(children(node), standIns);
    }
  }
}

/** A cell on one line, before its pipes are escaped. */
export function cellToMarkdown(cell: AdfNode, standIns: StandIns): string {
  const [first, ...rest] = children(cell);
  // A cell with one paragraph is only read as inline text, so `- 5` is safe there.
  const text =
    first?.type === "paragraph" && rest.length === 0
      ? inlineToMarkdown(children(first), standIns)
      : blocksToMarkdown(children(cell), standIns);
  return text.replace(/\n/g, "<br>");
}

function blocksToMarkdown(nodes: AdfNode[], standIns: StandIns): string {
  return nodes.map((node) => blockToMarkdown(node, standIns)).filter((text) => text.length > 0).join("\n\n");
}

/** Renders an ADF value to Markdown; a non-ADF or empty value becomes "". */
export function adfToMarkdown(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isNode(value)) return "";
  const standIns = new StandIns(value);
  return value.type === "doc" ? blocksToMarkdown(children(value), standIns) : blockToMarkdown(value, standIns);
}
