// Editing a description or comment through Markdown keeps what Markdown cannot
// show. Goes through JiraClient, so it covers what is actually sent to Jira.
import { describe, expect, it } from "vitest";
import type { AdfNode } from "../adf";
import { JiraClient } from "../jira";

const text = (value: string, ...marks: unknown[]): AdfNode =>
  ({ type: "text", text: value, ...(marks.length > 0 ? { marks } : {}) }) as AdfNode;
const paragraph = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const kim: AdfNode = { type: "mention", attrs: { id: "u-kim", text: "@Kim" } };
const image = (id: string): AdfNode => ({
  type: "mediaSingle",
  attrs: { layout: "center" },
  content: [{ type: "media", attrs: { id, type: "file", collection: "" } }],
});
const panel = (...content: AdfNode[]): AdfNode => ({ type: "panel", attrs: { panelType: "info" }, content });
const cell = (...content: AdfNode[]): AdfNode => ({ type: "tableCell", attrs: { background: "#eee" }, content });
const row = (...content: AdfNode[]): AdfNode => ({ type: "tableRow", content });

function jira(content: AdfNode[]) {
  const state = { type: "doc", version: 1, content };
  const writes: Array<{ path: string; body: any }> = [];
  const client = new JiraClient(
    { siteUrl: "https://acme.atlassian.net", email: "me@acme.dev", apiToken: "tok" },
    async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === "GET") {
        const body = path.includes("/comment/") ? { id: "5", body: state } : { key: "WEB-1", fields: { description: state } };
        return new Response(JSON.stringify(body));
      }
      const body = JSON.parse(String(init.body));
      writes.push({ path, body });
      return path.includes("/comment/") ? new Response(JSON.stringify({ id: "5", body: body.body })) : new Response(null, { status: 204 });
    },
  );
  return {
    client,
    writes,
    /** What the panel does: load the Markdown, change it, save it. */
    async edit(change: (markdown: string) => string) {
      const base = (await client.getIssue("WEB-1")).description;
      await client.updateIssue("WEB-1", { description: change(base), descriptionBase: base } as never);
      const last = writes[writes.length - 1]?.body.fields.description;
      return last === undefined ? undefined : (last?.content ?? null);
    },
    /** What jira_update_issue does: send a whole new description. */
    async replace(description: string) {
      await client.updateIssue("WEB-1", { description });
      return writes[writes.length - 1]?.body.fields.description?.content;
    },
  };
}

describe("editing a description", () => {
  const colored = { type: "textColor", attrs: { color: "#f00" } };
  const original = [
    paragraph(kim, text(" see teh image and my_var_name")),
    image("img-1"),
    panel(paragraph(text("note one")), paragraph(text("note two"))),
    paragraph(text("red words", colored), text(" then plain")),
  ];

  it("keeps the mention, image and panel around a fixed typo", async () => {
    expect(await jira(original).edit((markdown) => markdown.replace("teh", "the"))).toEqual([
      paragraph(kim, text(" see the image and my_var_name")),
      ...original.slice(1),
    ]);
  });

  it("does not write an unchanged draft", async () => {
    const fake = jira(original);
    await fake.edit((markdown) => markdown);
    await fake.edit((markdown) => `${markdown.replace(/\n/g, "\r\n")}\r\n`);
    await fake.replace((await fake.client.getIssue("WEB-1")).description);
    expect(fake.writes).toEqual([]);
  });

  it("keeps the panel when its own text is edited, extended or fully reworded", async () => {
    expect(await jira(original).edit((markdown) => markdown.replace("note one", "note 1"))).toEqual([
      ...original.slice(0, 2),
      panel(paragraph(text("note 1")), paragraph(text("note two"))),
      original[3],
    ]);
    expect(await jira(original).edit((markdown) => markdown.replace("note one\n", "note one\n\nadded\n"))).toEqual([
      ...original.slice(0, 2),
      panel(paragraph(text("note one")), paragraph(text("added")), paragraph(text("note two"))),
      original[3],
    ]);
    expect(await jira([panel(paragraph(text("old")))]).edit(() => "completely different")).toEqual([
      panel(paragraph(text("completely different"))),
    ]);
  });

  it("keeps color and other marks Markdown has no syntax for", async () => {
    expect((await jira(original).edit((markdown) => markdown.replace("red words then", "red wrods then")))?.[3]).toEqual(
      paragraph(text("red wrods", colored), text(" then plain")),
    );
  });

  it("drops a node when its stand-in is removed, and only that one", async () => {
    const images = [image("1"), image("2"), image("3")];
    expect(await jira(images).edit((markdown) => markdown.replace("(attachment 2)\n\n", ""))).toEqual([images[0], images[2]]);
    expect(await jira(original).edit((markdown) => markdown.replace("note one\n\nnote two\n\n", ""))).toEqual([
      original[0],
      original[1],
      original[3],
    ]);
    expect(await jira(original).edit(() => "")).toBeNull();
  });

  it("follows a stand-in that moved", async () => {
    expect(await jira([paragraph(text("intro")), image("1"), paragraph(text("cc "), kim)]).edit(() => "cc nobody\n\n(attachment)\nintro, thanks @Kim")).toEqual([
      paragraph(text("cc nobody")),
      image("1"),
      paragraph(text("intro, thanks "), kim),
    ]);
  });

  it("keeps a panel that moved", async () => {
    const box = panel(paragraph(text("boxed")));
    expect(await jira([box, paragraph(text("one")), paragraph(text("two"))]).edit(() => "one\n\ntwo\n\nboxed")).toEqual([
      paragraph(text("one")),
      paragraph(text("two")),
      box,
    ]);
  });

  it("keeps nested content in lists", async () => {
    const list = (word: string): AdfNode => ({
      type: "bulletList",
      content: [
        { type: "listItem", content: [paragraph(text("a "), kim), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text(word))] }] }] },
        { type: "listItem", content: [paragraph(text("c")), image("in-list")] },
      ],
    });
    expect(await jira([list("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([list("the")]);
  });

  it("keeps task lists as task lists", async () => {
    const task = (id: string, state: string, ...content: AdfNode[]): AdfNode => ({ type: "taskItem", attrs: { localId: id, state }, content });
    const tasks = (...content: AdfNode[]): AdfNode => ({ type: "taskList", attrs: { localId: "l" }, content });
    expect(
      await jira([tasks(task("1", "TODO", text("ask "), kim), tasks(task("2", "TODO", text("sub"))), task("3", "DONE", text("teh end")))]).edit(
        (markdown) => markdown.replace("[ ] ask", "[x] ask").replace("teh", "the"),
      ),
    ).toEqual([tasks(task("1", "DONE", text("ask "), kim), tasks(task("2", "TODO", text("sub"))), task("3", "DONE", text("the end")))]);
  });

  it("keeps table cells' own content and settings", async () => {
    const table = (word: string, ...extra: AdfNode[]): AdfNode => ({
      type: "table",
      attrs: { layout: "wide", width: 900 },
      content: [
        row(cell(paragraph(text("h1"))), cell(paragraph(text("h2")))),
        row(cell(paragraph(text(word))), cell(paragraph(text("one")), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(kim)] }] }, image("c"))),
        ...extra,
      ],
    });
    expect(await jira([table("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([table("the")]);
    expect(await jira([table("a")]).edit((markdown) => markdown.replace("one", "uno").replace(/$/, "\n| x | y |"))).toEqual([
      {
        ...table("a"),
        content: [
          table("a").content![0],
          row(cell(paragraph(text("a"))), cell(paragraph(text("uno")), ...table("a").content![1]!.content![1]!.content!.slice(1))),
          row({ type: "tableCell", attrs: {}, content: [paragraph(text("x"))] }, { type: "tableCell", attrs: {}, content: [paragraph(text("y"))] }),
        ],
      },
    ]);
  });

  it("keeps nested lists and stray backticks in table cells", async () => {
    const lists = (word: string): AdfNode => ({
      type: "bulletList",
      content: [{ type: "listItem", content: [paragraph(text(word)), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(kim)] }] }] }],
    });
    const table = (word: string): AdfNode => ({
      type: "table",
      content: [row(cell(paragraph(text("a ``` b"))), cell(paragraph(text("c ``` d")))), row(cell(paragraph(text("x"))), cell(paragraph(text("y")), lists(word)))],
    });
    expect(await jira([table("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([table("the")]);
  });

  it("keeps an item's trailing line break from splitting the list", async () => {
    const list = (word: string): AdfNode => ({
      type: "bulletList",
      content: [
        { type: "listItem", content: [paragraph(kim, { type: "hardBreak" })] },
        { type: "listItem", content: [paragraph(text(word))] },
      ],
    });
    const content = await jira([list("teh")]).edit((markdown) => markdown.replace("teh", "the"));
    expect(content).toHaveLength(1);
    expect(content?.[0].content).toHaveLength(2);
    expect(JSON.stringify(content)).toContain("u-kim");
  });

  it("keeps a card that is directly followed by a word", async () => {
    const card: AdfNode = { type: "inlineCard", attrs: { url: "https://x.dev/a_b" } };
    expect((await jira([paragraph(card, text("next teh"))]).edit((markdown) => markdown.replace("teh", "the")))?.[0].content[0]).toEqual(card);
  });

  it("does not keep a mention or card whose text became a longer one", async () => {
    const card: AdfNode = { type: "inlineCard", attrs: { url: "https://x.dev/v1" } };
    const original = [paragraph(text("cc "), kim), paragraph(text("at "), card)];
    expect(await jira(original).edit((markdown) => markdown.replace("@Kim", "@Kimberly").replace("/v1", "/v1.2"))).toEqual([
      paragraph(text("cc @Kimberly")),
      paragraph(text("at https://x.dev/v1.2")),
    ]);
    expect(await jira(original).edit(() => "cc @Kim님, @Kim.\n\nat https://x.dev/v1. Bye")).toEqual([
      paragraph(text("cc "), kim, text("님, @Kim.")),
      paragraph(text("at "), card, text(". Bye")),
    ]);
  });

  it("keeps a mention or status whose next letters would change how it reads", async () => {
    const done: AdfNode = { type: "status", attrs: { text: "DONE", color: "green" } };
    const content = await jira([paragraph(kim, text("s teh "), done, text("(x)"))]).edit((markdown) => markdown.replace("teh", "the"));
    expect(content?.[0].content.filter((node: AdfNode) => node.type !== "text")).toEqual([kim, done]);
  });

  it("keeps a link or a checkbox that is spelled like a status", async () => {
    const status = (label: string): AdfNode => ({ type: "status", attrs: { text: label, color: "green" } });
    const link = (label: string, href: string) => text(label, { type: "link", attrs: { href } });
    const linked = (word: string) => paragraph(status("DONE"), text(" see "), link("DONE", "https://x.dev"), text(` ${word}`));
    expect(await jira([linked("teh")]).edit((markdown) => `${markdown.replace("teh", "the")}\n\n[DONE](https://y.dev)`)).toEqual([
      linked("the"),
      paragraph(link("DONE", "https://y.dev")),
    ]);
    const tasks = (word: string): AdfNode => ({
      type: "taskList",
      attrs: { localId: "l" },
      content: [{ type: "taskItem", attrs: { localId: "1", state: "DONE" }, content: [text(word)] }],
    });
    expect(await jira([paragraph(status("x")), tasks("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([
      paragraph(status("x")),
      tasks("the"),
    ]);
  });

  it("keeps bold and italic on words around an edit, also where Markdown cannot show them", async () => {
    const strong = { type: "strong" };
    const em = { type: "em" };
    const methods = (word: string) => paragraph(text("GET", strong), text("/"), text("POST", strong), text(` ${word} call`));
    expect(await jira([methods("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([methods("the")]);
    const mixed = (word: string) =>
      paragraph(text("Expected:", em), text(`${word} value in `), text("docs/", strong), text("api", em), text(" is "), text("really", em), text(" big"));
    expect(await jira([mixed("teh")]).edit((markdown) => markdown.replace("teh", "the"))).toEqual([mixed("the")]);
  });

  it("moves a table cell that holds text and an image", async () => {
    const shot = [paragraph(text("cap")), image("1")];
    const listed = [paragraph(text("list")), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("a")), image("2")] }] }];
    const original: AdfNode = {
      type: "table",
      content: [
        row(cell(paragraph(text("Name"))), cell(paragraph(text("Shot")))),
        row(cell(paragraph(text("x"))), cell(...shot)),
        row(cell(paragraph(text("y"))), cell(...listed)),
      ],
    };
    const swap = (markdown: string) => markdown.replace(/^\| (.*) \| (.*) \|$/gm, "| $2 | $1 |");
    expect(await jira([original]).edit(swap)).toEqual([
      {
        type: "table",
        content: [
          row(cell(paragraph(text("Shot"))), cell(paragraph(text("Name")))),
          row(cell(...shot), cell(paragraph(text("x")))),
          row(cell(...listed), cell(paragraph(text("y")))),
        ],
      },
    ]);
  });

  it("lets an agent add a row to a table with merged cells and an image", async () => {
    const wide: AdfNode = { type: "tableHeader", attrs: { colspan: 2 }, content: [paragraph(text("wide"))] };
    const fake = jira([{ type: "table", content: [row(wide), row(cell(paragraph(text("a"))), cell(paragraph(text("cap")), image("1")))] }]);
    const content = await fake.replace(`${(await fake.client.getIssue("WEB-1")).description}\n| b | c |`);
    expect(content[0].content[1].content[1].content).toEqual([paragraph(text("cap")), image("1")]);
  });

  it("puts only decisions in a decision list", async () => {
    const decision = (id: unknown, value: string): AdfNode => ({ type: "decisionItem", attrs: { localId: id, state: "DECIDED" }, content: [text(value)] });
    const list = (id: unknown, ...content: AdfNode[]): AdfNode => ({ type: "decisionList", attrs: { localId: id }, content });
    const original = [list("l", decision("1", "one"), decision("2", "two")), image("1")];
    expect(await jira(original).edit((markdown) => markdown.replace("one", "one\n\nnew thing"))).toEqual([
      list("l", decision("1", "one"), decision(expect.any(String), "new thing"), decision("2", "two")),
      image("1"),
    ]);
    expect(await jira(original).edit(() => "one\n\n# Title\n\n(attachment)\n\ntwo")).toEqual([
      list("l", decision("1", "one")),
      { type: "heading", attrs: { level: 1 }, content: [text("Title")] },
      image("1"),
      list(expect.not.stringMatching(/^l$/), decision("2", "two")),
    ]);
  });

  it("keeps both columns of a layout", async () => {
    const column = (...content: AdfNode[]): AdfNode => ({ type: "layoutColumn", attrs: { width: 50 }, content });
    const layout = (...content: AdfNode[]): AdfNode => ({ type: "layoutSection", content });
    const original = [layout(column(paragraph(text("left"))), column(paragraph(text("right"))))];
    expect(await jira(original).edit((markdown) => markdown.replace("right", "rigth"))).toEqual([
      layout(column(paragraph(text("left"))), column(paragraph(text("rigth")))),
    ]);
    expect(await jira(original).edit(() => "right")).toEqual([
      layout(column({ type: "paragraph" }), column(paragraph(text("right")))),
    ]);
  });
});

describe("refusing a save that would lose content", () => {
  it("refuses an attachment in the middle of a sentence", async () => {
    const fake = jira([paragraph(text("a")), image("1")]);
    await expect(fake.edit(() => "a (attachment) b")).rejects.toThrow(/\(attachment\).*line/);
    expect(fake.writes).toEqual([]);
  });

  it("refuses when it cannot tell what became of a panel", async () => {
    const fake = jira([paragraph(text("intro")), panel(paragraph(text("first")), paragraph(text("second")))]);
    await expect(fake.edit(() => "intro\n\nxyz")).rejects.toThrow(/panel/);
    expect(fake.writes).toEqual([]);
  });

  it("refuses changes to the shape of a table with merged cells", async () => {
    const fake = jira([
      {
        type: "table",
        content: [
          row({ type: "tableHeader", attrs: { colspan: 2 }, content: [paragraph(text("wide"))] }),
          row(cell(paragraph(text("a"))), cell(paragraph(text("b")))),
        ],
      },
    ]);
    await expect(fake.edit((markdown) => markdown.replace("| wide |  |", "| wide | x |"))).rejects.toThrow(/merged cells/);
    expect((await fake.edit((markdown) => markdown.replace("| a |", "| c |")))?.[0].content[0].content).toHaveLength(1);
  });

  it("refuses when the description changed in Jira meanwhile", async () => {
    const fake = jira([paragraph(text("theirs"))]);
    await expect(
      fake.client.updateIssue("WEB-1", { description: "mine", descriptionBase: "before" } as never),
    ).rejects.toThrow(/changed in Jira/);
    expect(fake.writes).toEqual([]);
  });
});

describe("replacing a whole description", () => {
  const original = [paragraph(kim, text(" old")), image("1"), panel(paragraph(text("note")))];

  it("writes exactly the new text when it shares nothing with the old one", async () => {
    expect(await jira(original).replace("# Fresh start\n\nBrand-new words")).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Fresh start")] },
      paragraph(text("Brand-new words")),
    ]);
  });

  it("keeps the nodes whose stand-ins an agent sent back", async () => {
    expect(await jira(original).replace("# Fresh start\n\n(attachment)\n\nThanks @Kim")).toEqual([
      { type: "heading", attrs: { level: 1 }, content: [text("Fresh start")] },
      image("1"),
      paragraph(text("Thanks "), kim),
    ]);
  });

  it("clears it", async () => {
    const fake = jira(original);
    await fake.replace("");
    expect(fake.writes).toEqual([{ path: "/rest/api/3/issue/WEB-1", body: { fields: { description: null } } }]);
  });
});

describe("editing a comment", () => {
  it("keeps mentions and images, and skips an unchanged body", async () => {
    const fake = jira([paragraph(kim, text(" teh")), image("1")]);
    const { body } = await fake.client.getComment("WEB-1", "5");
    expect((await fake.client.updateComment("WEB-1", "5", body)).body).toBe(body);
    expect(fake.writes).toEqual([]);
    await fake.client.updateComment("WEB-1", "5", body.replace("teh", "the"));
    expect(fake.writes[0]?.body.body.content).toEqual([paragraph(kim, text(" the")), image("1")]);
  });
});
