// Saving edited Markdown over an ADF document without losing what Markdown
// cannot show.
//
// The Markdown is read into blocks and lined up with the blocks of the current
// document. A block whose Markdown is unchanged keeps its original nodes; a
// changed one is merged into them, so its mentions, colors, table settings and
// the panel around it stay. A stand-in such as `(attachment)` becomes its node
// again wherever it now is, and a node goes away only when its stand-in did.
import {
  STAND_IN,
  StandIns,
  adfToMarkdown,
  blockToMarkdown,
  cellSource,
  cellToMarkdown,
  children,
  isAtom,
  isBlockAtom,
  isNode,
  isTextBlock,
  joinText,
  markdownToAdf,
  type AdfDoc,
  type AdfMark,
  type AdfNode,
} from "./adf.js";

interface Context {
  standIns: StandIns;
  /** Atoms and decision lists of the old document that already have a place in the new one. */
  placed: Set<AdfNode>;
  /** An edit of the text the user was shown: refuse rather than guess. */
  strict: boolean;
}

const sameText = (a: string, b: string) => a.replace(/\r\n?/g, "\n").trim() === b.replace(/\r\n?/g, "\n").trim();

/**
 * The document to store for `markdown`, or `current` itself when nothing
 * changed. `edit`: the Markdown started as the current document's, so when it
 * is unclear what became of a panel or table this throws instead of dropping it.
 */
export function editAdf(current: unknown, markdown: string, { edit = false } = {}): unknown {
  if (sameText(markdown, adfToMarkdown(current))) return current;
  if (!isNode(current) || current.type !== "doc") return markdownToAdf(markdown);
  const context: Context = { standIns: new StandIns(current), placed: new Set(), strict: edit };
  const next = markdownToAdf(markdown, context.standIns);
  const content = mergeBlocks(children(current), next.content, context);
  return { ...next, content: placeStandIns(content, current, context) } satisfies AdfDoc;
}

// ---------------------------------------------------------------------------
// Lining up two sequences.
// ---------------------------------------------------------------------------

/** Pairs of equal entries, in order: a longest common subsequence. */
function commonPairs(before: string[], after: string[]): Array<[number, number]> {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  const rows = beforeEnd - start;
  const columns = afterEnd - start;
  const pairs: Array<[number, number]> = Array.from({ length: start }, (_unused, index) => [index, index]);
  // Past this size only the equal ends are used, so a huge rewrite stays fast.
  if (rows * columns <= 4_000_000) {
    const lengths = new Uint32Array((rows + 1) * (columns + 1));
    const at = (row: number, column: number) => row * (columns + 1) + column;
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        lengths[at(row, column)] =
          before[start + row] === after[start + column]
            ? lengths[at(row + 1, column + 1)]! + 1
            : Math.max(lengths[at(row + 1, column)]!, lengths[at(row, column + 1)]!);
      }
    }
    for (let row = 0, column = 0; row < rows && column < columns; ) {
      if (before[start + row] === after[start + column]) {
        pairs.push([start + row, start + column]);
        row += 1;
        column += 1;
      } else if (lengths[at(row + 1, column)]! >= lengths[at(row, column + 1)]!) row += 1;
      else column += 1;
    }
  }
  for (let index = 0; beforeEnd + index < before.length; index += 1) pairs.push([beforeEnd + index, afterEnd + index]);
  return pairs;
}

function letterPairs(text: string): Map<string, number> {
  const pairs = new Map<string, number>();
  for (let index = 0; index < Math.max(1, text.length - 1); index += 1) {
    const pair = text.slice(index, index + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return pairs;
}

const total = (pairs: Map<string, number>) => [...pairs.values()].reduce((sum, count) => sum + count, 0);

function sharedPairs(a: Map<string, number>, b: Map<string, number>): number {
  let shared = 0;
  for (const [pair, count] of a) shared += Math.min(count, b.get(pair) ?? 0);
  return shared;
}

const SIMILAR = 0.4;

interface Alignment {
  /** For each new entry, the old entry it continues, or -1. */
  match: number[];
  /** New entries whose old entry was somewhere else in the order. */
  moved: Set<number>;
}

/**
 * Finds the old entry each new one continues: the same text in order, the same
 * text moved, then similar text between those. `byPosition` also pairs what is
 * left between two matches when both sides have the same number of entries.
 */
function align(before: string[], after: string[], byPosition: boolean): Alignment {
  const match: number[] = Array(after.length).fill(-1);
  const moved = new Set<number>();
  const anchors = commonPairs(before, after);
  const used = new Set(anchors.map(([old]) => old));
  for (const [old, next] of anchors) match[next] = old;
  after.forEach((text, next) => {
    if (match[next] !== -1 || text === "") return;
    const old = before.findIndex((candidate, index) => candidate === text && !used.has(index));
    if (old === -1) return;
    match[next] = old;
    used.add(old);
    moved.add(next);
  });

  /** Runs `pair` on the unmatched entries between two neighboring matches. */
  const eachGap = (pair: (olds: number[], news: number[]) => void) => {
    let old = 0;
    let next = 0;
    const visit = (oldEnd: number, nextEnd: number) => {
      const olds: number[] = [];
      const news: number[] = [];
      for (; old < oldEnd; old += 1) if (!used.has(old)) olds.push(old);
      for (; next < nextEnd; next += 1) if (match[next] === -1) news.push(next);
      if (olds.length > 0 && news.length > 0) pair(olds, news);
      old = oldEnd + 1;
      next = nextEnd + 1;
    };
    const inOrder = match.flatMap((from, index): Array<[number, number]> => (from === -1 || moved.has(index) ? [] : [[from, index]]));
    for (const [from, index] of inOrder) visit(from, index);
    visit(before.length, after.length);
  };
  const connect = (old: number, next: number) => {
    match[next] = old;
    used.add(old);
  };

  eachGap((olds, news) => {
    if (olds.length * news.length > 250_000) return;
    const oldPairs = olds.map((index) => letterPairs(before[index] ?? ""));
    const newPairs = news.map((index) => letterPairs(after[index] ?? ""));
    const oldTotals = oldPairs.map(total);
    const newTotals = newPairs.map(total);
    const scores = olds.map((_old, row) =>
      news.map((_next, column) => {
        const score = (2 * sharedPairs(oldPairs[row]!, newPairs[column]!)) / (oldTotals[row]! + newTotals[column]!);
        return score >= SIMILAR ? score : 0;
      }),
    );
    // best[row][column]: the highest total for the entries from there on.
    const best = Array.from({ length: olds.length + 1 }, () => Array<number>(news.length + 1).fill(0));
    for (let row = olds.length - 1; row >= 0; row -= 1) {
      for (let column = news.length - 1; column >= 0; column -= 1) {
        const score = scores[row]![column]!;
        best[row]![column] = Math.max(
          best[row + 1]![column]!,
          best[row]![column + 1]!,
          score > 0 ? score + best[row + 1]![column + 1]! : 0,
        );
      }
    }
    for (let row = 0, column = 0; row < olds.length && column < news.length; ) {
      const score = scores[row]![column]!;
      if (score > 0 && best[row]![column] === score + best[row + 1]![column + 1]!) {
        connect(olds[row]!, news[column]!);
        row += 1;
        column += 1;
      } else if (best[row]![column] === best[row + 1]![column]) row += 1;
      else column += 1;
    }
  });
  if (byPosition) {
    eachGap((olds, news) => {
      if (olds.length === news.length) olds.forEach((old, index) => connect(old, news[index]!));
    });
  }
  return { match, moved };
}

// ---------------------------------------------------------------------------
// Blocks.
// ---------------------------------------------------------------------------

/** A block with Markdown of its own, and the panels, columns, … around it. */
interface Leaf {
  node: AdfNode;
  around: AdfNode[];
  /** Blocks Markdown shows nothing for (empty paragraphs) that go with it. */
  before: Placed[];
  after: Placed[];
}

interface Placed {
  node: AdfNode;
  around: AdfNode[];
}

/** One block as Markdown reads it back; a leaf may read back as several. */
interface Unit {
  leaf: Leaf;
  part: number;
  parts: number;
  node: AdfNode;
  key: string;
}

/** A block shown only through its children: a panel, an expand, a column. */
function isContainer(node: AdfNode): boolean {
  return (
    !isAtom(node) &&
    !isTextBlock(node) &&
    children(node).length > 0 &&
    !/^(codeBlock|blockquote|rule|bulletList|orderedList|taskList|table)$/.test(node.type)
  );
}

function toUnits(blocks: AdfNode[], { standIns }: Context): Unit[] {
  const units: Unit[] = [];
  let hidden: Placed[] = [];
  let last: Leaf | undefined;
  const visit = (node: AdfNode, around: AdfNode[]) => {
    if (isContainer(node)) {
      children(node).forEach((child) => visit(child, [...around, node]));
      return;
    }
    // Compare what the Markdown reads back as, so a node that reads back
    // differently (`a<hard break><hard break>b`) still counts as unchanged.
    const parts = markdownToAdf(blockToMarkdown(node, standIns), standIns).content;
    if (parts.length === 0) {
      (last?.after ?? hidden).push({ node, around });
      return;
    }
    const leaf: Leaf = { node, around, before: hidden, after: [] };
    hidden = [];
    last = leaf;
    parts.forEach((part, index) =>
      units.push({ leaf, part: index, parts: parts.length, node: part, key: blockToMarkdown(part, standIns).trim() }),
    );
  };
  blocks.forEach((block) => visit(block, []));
  return units;
}

function mergeBlocks(before: AdfNode[], after: AdfNode[], context: Context): AdfNode[] {
  const units = toUnits(before, context);
  const keys = after.map((node) => blockToMarkdown(node, context.standIns).trim());
  const { match, moved } = align(units.map((unit) => unit.key), keys, context.strict);
  if (context.strict) refuseUnclearContainers(units, match, moved);

  const kept = new Set(match.flatMap((old, index) => (old === -1 || moved.has(index) ? [] : (units[old]?.leaf.around ?? []))));
  const placed: Placed[] = [];
  let previous: AdfNode[] = [];
  let previousText = "";
  for (let index = 0; index < after.length; index += 1) {
    const node = after[index]!;
    const unit = units[match[index]!];
    const inOrder = unit !== undefined && !moved.has(index);
    if (inOrder) previous = unit.leaf.around;
    const nextOld = match.findIndex((old, position) => position > index && old !== -1 && !moved.has(position));
    const splitOff = !inOrder && comesFrom(keys[index] ?? "", previousText);
    const place = inOrder
      ? unit.leaf.around
      : unit !== undefined && unit.leaf.around.length > 0 && !unit.leaf.around.some((node) => kept.has(node))
        ? unit.leaf.around // the whole panel moved
        : splitOff
          ? previous
          : between(previous, units[match[nextOld] ?? -1]?.leaf.around ?? []);
    // A decision that moved out of its list still needs one around it.
    const list = unit?.leaf.node.type === "decisionItem" ? unit.leaf.around.at(-1) : undefined;
    const around = list === undefined || place.at(-1)?.type === "decisionList" ? place : [...place, list];
    previousText = inOrder && unit.key !== keys[index] ? unit.key : "";
    if (unit === undefined) {
      placed.push({ node, around });
      continue;
    }
    const { leaf, part, parts } = unit;
    const whole = Array.from({ length: parts }, (_unused, offset) => offset).every((offset) => {
      const other = units[match[index + offset] ?? -1];
      return other?.leaf === leaf && other.part === offset && other.key === keys[index + offset];
    });
    if (part === 0) placed.push(...leaf.before);
    if (whole) {
      keep(leaf.node, context);
      placed.push({ node: leaf.node, around });
      index += parts - 1;
    } else {
      placed.push({ node: parts === 1 ? mergeBlock(leaf.node, unit.node, node, context) : mergePart(leaf.node, node, context), around });
    }
    if (whole || part === parts - 1) placed.push(...leaf.after);
  }
  return rebuild(placed, 0, context);
}

/** Whether `text` was split off the block before it, by a new blank line. */
function comesFrom(text: string, previous: string): boolean {
  if (previous === "" || text === "") return false;
  const pairs = letterPairs(text);
  return sharedPairs(pairs, letterPairs(previous)) / total(pairs) >= 0.8;
}

/** What a new block between two others is inside of. */
function between(previous: AdfNode[], next: AdfNode[]): AdfNode[] {
  const end = previous.findIndex((node, index) => node !== next[index]);
  const shared = end === -1 ? previous : previous.slice(0, end);
  // Between two columns there is no place for a block, so it joins the first.
  const column = previous[shared.length];
  if (shared[shared.length - 1]?.type === "layoutSection" && column !== undefined) return [...shared, column];
  return shared;
}

function refuseUnclearContainers(units: Unit[], match: number[], moved: Set<number>): void {
  const kept = new Set(match.flatMap((old) => units[old]?.leaf.around ?? []));
  const inOrder = match.flatMap((from, index) => (from === -1 || moved.has(index) ? [] : [index]));
  units.forEach((unit, old) => {
    const lost = unit.leaf.around.find((node) => !kept.has(node) && node.type !== "layoutColumn");
    if (lost === undefined) return;
    const start = Math.max(-1, ...inOrder.filter((index) => match[index]! < old));
    const end = Math.min(match.length, ...inOrder.filter((index) => match[index]! > old));
    if (!match.some((from, index) => from === -1 && index > start && index < end)) return;
    throw new Error(
      `Nothing was saved: the text in the ${lost.type} that starts with "${unit.key.slice(0, 40)}" changed so much that it is unclear whether the ${lost.type} should stay. Keep some of its text, or delete its text, save, and then add the new text.`,
    );
  });
}

function rebuild(placed: Placed[], depth: number, context: Context): AdfNode[] {
  const blocks: AdfNode[] = [];
  for (let index = 0; index < placed.length; ) {
    const container = placed[index]!.around[depth];
    if (container === undefined) {
      blocks.push(placed[index]!.node);
      index += 1;
      continue;
    }
    let end = index;
    while (end < placed.length && placed[end]!.around[depth] === container) end += 1;
    const inside = placed.slice(index, end);
    index = end;
    if (container.type === "decisionList") {
      blocks.push(...decisionLists(container, rebuild(inside, depth + 1, context), context));
      continue;
    }
    blocks.push({
      ...container,
      content:
        container.type === "layoutSection"
          ? // Jira needs every column, also one whose text was deleted.
            children(container).map((column) => {
              const content = rebuild(inside.filter((entry) => entry.around[depth + 1] === column), depth + 2, context);
              return { ...column, content: content.length > 0 ? content : [{ type: "paragraph" }] };
            })
          : rebuild(inside, depth + 1, context),
    });
  }
  return blocks;
}

/** A decision list holds only decisions: new text becomes one, and another block splits the list. */
function decisionLists(list: AdfNode, inside: AdfNode[], { standIns, placed }: Context): AdfNode[] {
  const blocks: AdfNode[] = [];
  let open: AdfNode[] | undefined;
  for (const node of inside) {
    const [only, ...rest] = children(node);
    const isBlock = only?.type === STAND_IN && rest.length === 0 && standIns.isBlock(only.text ?? "");
    if (node.type !== "decisionItem" && (node.type !== "paragraph" || isBlock)) {
      blocks.push(node);
      open = undefined;
      continue;
    }
    if (open === undefined) {
      open = [];
      blocks.push({ ...list, ...(placed.has(list) ? { attrs: { ...list.attrs, localId: crypto.randomUUID() } } : {}), content: open });
      placed.add(list);
    }
    open.push(
      node.type === "decisionItem"
        ? node
        : { ...node, type: "decisionItem", attrs: { localId: crypto.randomUUID(), state: "DECIDED" } },
    );
  }
  return blocks;
}

/** Marks a kept node's atoms as placed. */
function keep(node: AdfNode, context: Context): void {
  if (isAtom(node)) context.placed.add(node);
  else children(node).forEach((child) => keep(child, context));
}

function withContent(node: AdfNode, content: AdfNode[]): AdfNode {
  const { content: _old, ...rest } = node;
  return content.length > 0 ? { ...rest, content } : rest;
}

/** `node` with the attributes the edit changed; `shown` is what Markdown showed of it. */
function withAttrs(node: AdfNode, shown: AdfNode, next: AdfNode): AdfNode {
  const attrs = { ...node.attrs };
  for (const name of new Set([...Object.keys(shown.attrs ?? {}), ...Object.keys(next.attrs ?? {})])) {
    const value = next.attrs?.[name];
    if (value === shown.attrs?.[name]) continue;
    if (value === undefined) delete attrs[name];
    else attrs[name] = value;
  }
  const { attrs: _old, ...rest } = node;
  return Object.keys(attrs).length > 0 ? { ...rest, attrs } : rest;
}

const isList = (node: AdfNode) => node.type === "bulletList" || node.type === "orderedList";

/** Puts an edited block into the node it came from. `shown`: that node as Markdown reads it back. */
function mergeBlock(old: AdfNode, shown: AdfNode, next: AdfNode, context: Context): AdfNode {
  if (isAtom(old)) return next;
  if (isTextBlock(old) && isTextBlock(next)) {
    const content = mergeInline(children(old), children(next), context);
    return withContent(shown.type === next.type ? withAttrs(old, shown, next) : next, content);
  }
  if (old.type === "taskList" && next.type === "bulletList") return mergeTasks(old, next, context);
  if (isList(old) && isList(next)) return mergeList(old, shown, next, context);
  if (old.type !== next.type) return next;
  if (old.type === "codeBlock") return withContent(withAttrs(old, shown, next), children(next));
  if (old.type === "blockquote") return withContent(old, mergeBlocks(children(old), children(next), context));
  if (old.type === "table") return mergeTable(old, next, context);
  return next;
}

/** One of the several blocks a node read back as. */
function mergePart(old: AdfNode, next: AdfNode, context: Context): AdfNode {
  return isTextBlock(old) && isTextBlock(next)
    ? withContent(next, mergeInline(children(old), children(next), context))
    : next;
}

function mergeList(old: AdfNode, shown: AdfNode, next: AdfNode, context: Context): AdfNode {
  const key = (item: AdfNode) => blockToMarkdown({ type: "bulletList", content: [item] }, context.standIns).trim();
  const olds = children(old);
  const shownItems = children(shown);
  const { match } = align((shownItems.length === olds.length ? shownItems : olds).map(key), children(next).map(key), true);
  const list = old.type === next.type ? withAttrs(old, shown, next) : withContent(next, []);
  return withContent(
    list,
    children(next).map((item, index) => {
      const from = olds[match[index] ?? -1];
      return from === undefined ? item : withContent(from, mergeBlocks(children(from), children(item), context));
    }),
  );
}

const TASK = /^\[([ xX])\](?:\s+|$)/;

/** Task lists read back as bullets that start with `[ ]` or `[x]`. */
function mergeTasks(old: AdfNode, next: AdfNode, context: Context): AdfNode {
  const oldTasks: AdfNode[] = [];
  const oldLists: AdfNode[] = [];
  const collect = (list: AdfNode) => {
    oldLists.push(list);
    children(list).forEach((child) => (child.type === "taskList" ? collect(child) : oldTasks.push(child)));
  };
  collect(old);

  const newTasks: AdfNode[] = [];
  let lists = 0;
  const convert = (list: AdfNode): AdfNode => {
    const attrs = oldLists[lists]?.attrs ?? { localId: crypto.randomUUID() };
    lists += 1;
    const content = children(list).flatMap((item) => {
      const [first, ...rest] = children(item);
      // A status labelled `x` is spelled like a ticked box; at the start of a task it is the box.
      const [head, ...tail] = joinText(
        children(first!).map((child, index) =>
          index === 0 && child.type === STAND_IN && TASK.test(child.text ?? "") ? { ...child, type: "text" } : child,
        ),
      );
      const box = head?.type === "text" ? TASK.exec(head.text ?? "") : null;
      const inline = box === null ? children(first!) : [{ ...head!, text: (head?.text ?? "").slice(box[0].length) }, ...tail];
      const task: AdfNode = {
        type: "taskItem",
        attrs: { localId: crypto.randomUUID(), state: /x/i.test(box?.[1] ?? "") ? "DONE" : "TODO" },
        content: joinText(inline),
      };
      newTasks.push(task);
      const nested = rest.map((child) => {
        if (child.type === "bulletList") return convert(child);
        throw new Error(
          `Nothing was saved: a Jira task can only hold text and nested tasks, but "${blockToMarkdown(first!, context.standIns).slice(0, 40)}" has more under it.`,
        );
      });
      return [task, ...nested];
    });
    return { type: "taskList", attrs, content };
  };
  const converted = convert(next);

  const key = (task: AdfNode) => blockToMarkdown(withContent({ type: "paragraph" }, taskText(task)), context.standIns).trim();
  const { match } = align(oldTasks.map(key), newTasks.map(key), true);
  const merged = new Map(
    newTasks.map((task, index) => {
      const from = oldTasks[match[index] ?? -1];
      if (from === undefined) return [task, task];
      const content = mergeInline(taskText(from), children(task), context);
      const body = children(from).some((child) => child.type === "paragraph")
        ? [withContent({ type: "paragraph" }, content)]
        : content;
      return [task, withContent({ ...from, attrs: { ...from.attrs, state: task.attrs?.state } }, body)];
    }),
  );
  const fill = (list: AdfNode): AdfNode =>
    withContent(list, children(list).map((child) => merged.get(child) ?? fill(child)));
  return fill(converted);
}

/** A task's inline content, which newer documents wrap in a paragraph. */
function taskText(task: AdfNode): AdfNode[] {
  return children(task).flatMap((child) => (child.type === "paragraph" ? children(child) : [child]));
}

function mergeTable(old: AdfNode, next: AdfNode, context: Context): AdfNode {
  const oldRows = children(old).map(children);
  const newRows = children(next).map(children);
  const source = (cell: AdfNode) =>
    (cellSource.get(cell) ?? cellToMarkdown(cell, context.standIns)).replace(/\s*<br\s*\/?>\s*/gi, "<br>").trim();
  const width = (rows: AdfNode[][]) => Math.max(0, ...rows.map((row) => row.length));
  const merged = oldRows.flat().some((cell) => Number(cell.attrs?.colspan ?? 1) > 1 || Number(cell.attrs?.rowspan ?? 1) > 1);

  const columns =
    width(oldRows) === width(newRows)
      ? newRows[0]!.map((_cell, index) => index)
      : align((oldRows[0] ?? []).map(source), (newRows[0] ?? []).map(source), true).match;
  const rowKey = (row: AdfNode[], picked: number[]) =>
    picked.map((column) => (row[column] === undefined ? "" : source(row[column]))).join(" | ");
  const { match } = align(
    oldRows.map((row) => rowKey(row, columns.filter((column) => column !== -1))),
    newRows.map((row) => rowKey(row, columns.flatMap((column, index) => (column === -1 ? [] : [index])))),
    true,
  );

  // Markdown shows a merged cell as one cell and pads the row, so only the
  // text of such a table can be edited.
  const padding = (row: number, column: number) => oldRows[match[row] ?? -1]?.[columns[column] ?? -1] === undefined;
  if (merged) {
    const sameShape =
      width(oldRows) === width(newRows) &&
      oldRows.length === newRows.length &&
      match.every((from, row) => from === row) &&
      newRows.every((row, index) => row.every((cell, column) => !padding(index, column) || source(cell) === ""));
    if (!sameShape) {
      if (!context.strict) return next;
      throw new Error(
        "Nothing was saved: a table with merged cells can only have its text edited here. Change its rows or columns in Jira.",
      );
    }
  }

  const sample = oldRows.length > 1 ? oldRows[oldRows.length - 1] : undefined;
  return withContent(
    old,
    newRows.map((row, rowIndex) => {
      const from = match[rowIndex] ?? -1;
      const cells = row.flatMap((cell, column) => {
        const oldCell = oldRows[from]?.[columns[column] ?? -1];
        if (oldCell === undefined) {
          if (merged) return [];
          // A new row's first cell is a header when the table has a header column.
          const type = from === -1 ? sample?.[columns[column] ?? -1]?.type : undefined;
          return [type === undefined ? cell : { ...cell, type }];
        }
        if (source(cell) === source(oldCell)) {
          keep(oldCell, context);
          return [oldCell];
        }
        const [only, ...rest] = children(oldCell);
        const inline = only?.type === "paragraph" && rest.length === 0;
        const blocks = inline
          ? children(cell)
          : markdownToAdf((cellSource.get(cell) ?? "").replace(/<br\s*\/?>/gi, "\n"), context.standIns).content;
        const content = mergeBlocks(children(oldCell), blocks, context);
        return [withContent(oldCell, content.length > 0 ? content : [{ type: "paragraph" }])];
      });
      return withContent(children(old)[from] ?? { type: "tableRow" }, cells);
    }),
  );
}

// ---------------------------------------------------------------------------
// Inline text.
// ---------------------------------------------------------------------------

/** A word, a space, a hard break, or an atom. */
interface Word {
  key: string;
  node: AdfNode;
}

const SHOWN_MARKS = new Set(["link", "strike", "strong", "em", "code"]);
const EMPHASIS = new Set(["strike", "strong", "em"]);
const hasMark = (node: AdfNode, type: string) => node.marks?.some((mark) => mark.type === type) ?? false;

function toWords(nodes: AdfNode[], { standIns }: Context): Word[] {
  const split = (node: AdfNode, text: string): Word[] =>
    (text.match(/\p{L}+|\p{N}+|\s|[^\p{L}\p{N}\s]/gu) ?? []).map((word) => ({ key: word, node: { ...node, text: word } }));
  return nodes.flatMap((node): Word[] => {
    if (node.type === "hardBreak") return [{ key: "\n", node }];
    if (node.type !== "text") return [{ key: `\0${standIns.of(node)}`, node }];
    const text = node.text ?? "";
    if (node.marks?.some((mark) => mark.type === "code")) return split(node, text);
    // Plain text may read like a stand-in; it must line up with itself, not
    // turn into the mention or attachment.
    const words: Word[] = [];
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const label = standIns.at(text, index);
      if (label === undefined) continue;
      words.push(...split(node, text.slice(start, index)), { key: `\0${label}`, node: { ...node, text: label } });
      start = index + label.length;
      index = start - 1;
    }
    return [...words, ...split(node, text.slice(start))];
  });
}

/** Bold, italic and strike that Markdown could not place, so the user never saw them. */
function unshownEmphasis(before: AdfNode[], olds: Word[], context: Context): Map<Word, AdfMark[]> {
  const unshown = new Map<Word, AdfMark[]>();
  if (!before.some((node) => node.marks?.some((mark) => EMPHASIS.has(mark.type)))) return unshown;
  const markdown = blockToMarkdown({ type: "paragraph", content: before }, context.standIns);
  const shown = toWords(markdownToAdf(markdown, context.standIns).content.flatMap(children), context);
  for (const [oldIndex, index] of commonPairs(olds.map((word) => word.key), shown.map((word) => word.key))) {
    const { node } = shown[index]!;
    const old = olds[oldIndex]!;
    unshown.set(old, (old.node.marks ?? []).filter((mark) => EMPHASIS.has(mark.type) && !hasMark(node, mark.type)));
  }
  return unshown;
}

/** The new text, with the old atoms in place and the marks Markdown did not show. */
function mergeInline(before: AdfNode[], after: AdfNode[], context: Context): AdfNode[] {
  const olds = toWords(before, context);
  const news = toWords(after, context);
  const pairs = commonPairs(olds.map((word) => word.key), news.map((word) => word.key));
  const unshown = unshownEmphasis(before, olds, context);
  const hiddenMarks = (word: Word): AdfMark[] =>
    word.node.type === "text"
      ? (word.node.marks ?? []).filter((mark) => !SHOWN_MARKS.has(mark.type) || unshown.get(word)?.includes(mark))
      : [];
  const result: AdfNode[] = [];
  const add = (word: Word, marks: AdfMark[]) => {
    const { node } = word;
    const added = node.type !== "text" || hasMark(node, "code") ? [] : marks.filter((mark) => !hasMark(node, mark.type));
    result.push(added.length === 0 ? node : { ...node, marks: [...(node.marks ?? []), ...added] });
  };
  const marksOf = (words: Word[]): AdfMark[] => {
    const all = words.map(hiddenMarks);
    return all.length > 0 && all.every((marks) => JSON.stringify(marks) === JSON.stringify(all[0])) ? all[0]! : [];
  };
  let old = 0;
  let next = 0;
  for (const [oldIndex, newIndex] of [...pairs, [olds.length, news.length] as const]) {
    // Replaced words take the marks of the words they replace; inserted ones
    // take them when both neighbors have the same.
    const replaced = olds.slice(old, oldIndex);
    const marks = marksOf(replaced.length > 0 ? replaced : [olds[old - 1], olds[old]].filter((word) => word !== undefined));
    for (; next < newIndex; next += 1) add(news[next]!, old === 0 && replaced.length === 0 ? [] : marks);
    const from = olds[oldIndex];
    const to = news[newIndex];
    if (from !== undefined && to !== undefined) {
      if (isAtom(from.node)) {
        result.push(from.node);
        context.placed.add(from.node);
      } else if (to.node.type === STAND_IN) add({ key: to.key, node: { ...to.node, type: "text" } }, hiddenMarks(from));
      else add(to, hiddenMarks(from));
    }
    old = oldIndex + 1;
    next = newIndex + 1;
  }
  return joinText(result);
}

// ---------------------------------------------------------------------------
// Stand-ins that are left.
// ---------------------------------------------------------------------------

/** Replaces the stand-ins that moved with their nodes, or with plain text when there is no such node. */
function placeStandIns(blocks: AdfNode[], original: AdfNode, context: Context): AdfNode[] {
  const atoms = new Map<string, AdfNode[]>();
  const collect = (node: AdfNode) => {
    if (!isAtom(node)) children(node).forEach(collect);
    else atoms.set(context.standIns.of(node), [...(atoms.get(context.standIns.of(node)) ?? []), node]);
  };
  collect(original);
  /** The next node for a stand-in; a numbered one names its node, so a copied one repeats it. */
  const take = (label: string, block: boolean): AdfNode | undefined => {
    const candidates = (atoms.get(label) ?? []).filter((node) => isBlockAtom(node) === block);
    const node = candidates.find((candidate) => !context.placed.has(candidate)) ?? (label.startsWith("(") ? candidates[0] : undefined);
    if (node !== undefined) context.placed.add(node);
    return node;
  };
  const placeBlocks = (node: AdfNode): AdfNode => {
    if (isAtom(node)) return node;
    const inner = children(node);
    if (inner.length === 0) return node;
    const words = inner.filter((child) => child.type !== "text" || (child.text ?? "").trim() !== "");
    if (node.type === "paragraph" && words.length === 1 && words[0]?.type === STAND_IN) {
      return take(words[0].text ?? "", true) ?? node;
    }
    return { ...node, content: inner.map(placeBlocks) };
  };
  const placeInline = (node: AdfNode): AdfNode => {
    if (node.type === STAND_IN) {
      const label = node.text ?? "";
      const atom = take(label, false);
      if (atom !== undefined) return atom;
      if ((atoms.get(label) ?? []).some((candidate) => !context.placed.has(candidate))) {
        throw new Error(`Nothing was saved: Jira cannot keep ${label} inside a line of text. Put it on a line of its own, or remove it.`);
      }
      return { ...node, type: "text" };
    }
    const inner = children(node);
    if (isAtom(node) || inner.length === 0) return node;
    return { ...node, content: joinText(inner.map(placeInline)) };
  };
  return blocks.map(placeBlocks).map(placeInline);
}
