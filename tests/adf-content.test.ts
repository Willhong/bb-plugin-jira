// Writing Markdown must terminate and keep every word, and what Jira sends must
// come back unchanged through Markdown.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { adfToMarkdown, markdownToAdf, type AdfNode } from "../adf";

const compiled = ts.transpileModule(readFileSync(new URL("../adf.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

/** Converts in a VM with a deadline, so an endless loop fails the test instead of hanging the run. */
function convertWithDeadline(markdown: string): AdfNode[] {
  const json = runInNewContext(`${compiled}\nJSON.stringify(exports.markdownToAdf(input).content)`, { exports: {}, input: markdown }, { timeout: 500 });
  return JSON.parse(json as string);
}

const text = (value: string, ...marks: string[]) => ({
  type: "text",
  text: value,
  ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}),
});
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const item = (...content: unknown[]) => ({ type: "listItem", content });
const bullets = (...content: unknown[]) => ({ type: "bulletList", content });
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });
const plain = (node: AdfNode): string => (node.text ?? "") + (node.content ?? []).map(plain).join("");

describe("lines that start with three backticks", () => {
  it.each([
    ["```c#\nint x;\n```", "c#", "int x;"],
    ['```js title="x"\na\n```', "js", "a"],
    ["```` md\n```js\na\n```\n````", "md", "```js\na\n```"],
    ["```{.py}\na", "{.py}", "a"],
  ])("reads %j as a code block", (markdown, language, body) => {
    expect(convertWithDeadline(markdown)).toEqual([
      { type: "codeBlock", attrs: { language }, content: [text(body)] },
    ]);
  });

  it.each(["```foo```", "a\n```foo```\nb", "```foo``` bar", "```a`b", "- ```c#\n  x\n  ```", "> ```x`"])(
    "finishes on %j",
    (markdown) => {
      expect(convertWithDeadline(markdown).length).toBeGreaterThan(0);
    },
  );

  it("keeps the words after a fence's language, and text between tildes", () => {
    expect(convertWithDeadline("```const a = 1\nb\n```")).toEqual([
      { type: "codeBlock", attrs: { language: "const" }, content: [text("a = 1\nb")] },
    ]);
    expect(convertWithDeadline("~~~ 여기부터 ~~~\nb")).toEqual([
      paragraph(text("~~~ 여기부터 ~~~"), { type: "hardBreak" }, text("b")),
    ]);
  });

  it("reads a one-line fence as a code span", () => {
    expect(convertWithDeadline("```foo```")).toEqual([paragraph(text("foo", "code"))]);
  });
});

describe("words that only look like formatting", () => {
  it.each([
    "use my_var_name here",
    "a_b and c_d",
    "https://x.dev/a_b_c",
    "see https://x.dev/_a_/b*c*d.",
    "Set MAX_RETRY_COUNT=3",
    "def __init__(self) and __name__",
    "변수_이름_값",
    "2*3*4 and 2 ** 3 ** 4",
    "src/*/test/*.ts and **/*.ts and **/*.js",
    "*/5 * * * *",
    "**/* and src/**",
    "src/*_test.go and lib/*_test.go",
    "\\\\server\\share and \\d+\\.\\d+",
  ])("keeps %j as typed", (markdown) => {
    expect(markdownToAdf(markdown).content).toEqual([paragraph(text(markdown))]);
  });

  it("still reads emphasis at word boundaries, also next to Korean particles", () => {
    expect(markdownToAdf("_em_ __strong words__ **굵게(강조)**입니다 ***both*** **a *b* c**").content).toEqual([
      paragraph(
        text("em", "em"),
        text(" "),
        text("strong words", "strong"),
        text(" "),
        text("굵게(강조)", "strong"),
        text("입니다 "),
        text("both", "strong", "em"),
        text(" "),
        text("a ", "strong"),
        text("b", "em", "strong"),
        text(" c", "strong"),
      ),
    ]);
  });

  it("reads emphasis next to a slash or a colon", () => {
    expect(markdownToAdf("**GET**/**POST** and/**or** `a`/**b** **docs/**.").content).toEqual([
      paragraph(
        text("GET", "strong"),
        text("/"),
        text("POST", "strong"),
        text(" and/"),
        text("or", "strong"),
        text(" "),
        text("a", "code"),
        text("/"),
        text("b", "strong"),
        text(" "),
        text("docs/", "strong"),
        text("."),
      ),
    ]);
    expect(markdownToAdf("**Note:**text").content).toEqual([paragraph(text("Note:", "strong"), text("text"))]);
  });

  it("never puts the same mark on a word twice", () => {
    expect(markdownToAdf("**a __b c__**").content).toEqual([paragraph(text("a b c", "strong"))]);
    expect(markdownToAdf("*a *b ~ c* d*").content).toEqual([paragraph(text("a b ~ c d", "em"))]);
  });

  it("treats a backslash before a marker as an escape", () => {
    expect(markdownToAdf("my\\_var\\_name \\*x\\*").content).toEqual([paragraph(text("my_var_name *x*"))]);
  });

  it("keeps parentheses in a link address and brackets in its label", () => {
    expect(markdownToAdf("[[WEB-1] a](https://x.dev/A_(b))").content).toEqual([
      paragraph({
        type: "text",
        text: "[WEB-1] a",
        marks: [{ type: "link", attrs: { href: "https://x.dev/A_(b)" } }],
      }),
    ]);
  });

  it("keeps table cells beyond the header's width", () => {
    const [table] = markdownToAdf("| a |\n| --- |\n| b | c |").content;
    expect(plain(table!)).toBe("abc");
  });

  it("keeps the number an ordered list starts with", () => {
    expect(markdownToAdf("2024. 3. 5").content).toEqual([
      { type: "orderedList", attrs: { order: 2024 }, content: [item(paragraph(text("3. 5")))] },
    ]);
  });
});

describe("nested lists", () => {
  it("nests by indentation", () => {
    expect(markdownToAdf("- a\n  - b\n    - deep\n- c").content).toEqual([
      bullets(
        item(
          paragraph(text("a")),
          bullets(item(paragraph(text("b")), bullets(item(paragraph(text("deep")))))),
        ),
        item(paragraph(text("c"))),
      ),
    ]);
  });

  it("nests a numbered list under a bullet, and bullets under a number", () => {
    expect(markdownToAdf("- a\n  1. x\n  2. y").content).toEqual([
      bullets(
        item(paragraph(text("a")), {
          type: "orderedList",
          content: [item(paragraph(text("x"))), item(paragraph(text("y")))],
        }),
      ),
    ]);
    expect(markdownToAdf("1. a\n  - x\n2. b").content).toEqual([
      {
        type: "orderedList",
        content: [item(paragraph(text("a")), bullets(item(paragraph(text("x"))))), item(paragraph(text("b")))],
      },
    ]);
    expect(markdownToAdf("- a\n\t- b").content).toEqual([
      bullets(item(paragraph(text("a")), bullets(item(paragraph(text("b")))))),
    ]);
  });

  it("keeps code blocks and further paragraphs inside their item", () => {
    expect(markdownToAdf("- a\n  ```sh\n  x\n\n    y\n  ```\n\n  more\n- b").content).toEqual([
      bullets(
        item(
          paragraph(text("a")),
          { type: "codeBlock", attrs: { language: "sh" }, content: [text("x\n\n  y")] },
          paragraph(text("more")),
        ),
        item(paragraph(text("b"))),
      ),
    ]);
  });

  it("keeps a wrapped line in its item", () => {
    expect(markdownToAdf("- a\n  b").content).toEqual([
      bullets(item(paragraph(text("a"), { type: "hardBreak" }, text("b")))),
    ]);
  });
});

describe("ADF through Markdown and back", () => {
  it.each([
    ["nested lists", doc(bullets(item(paragraph(text("a")), bullets(item(paragraph(text("b"))))), item(paragraph(text("c")))))],
    ["two paragraphs in an item", doc(bullets(item(paragraph(text("a")), paragraph(text("b")))))],
    ["a list numbered from 3", doc({ type: "orderedList", attrs: { order: 3 }, content: [item(paragraph(text("a")))] })],
    ["literal markers", doc(paragraph(text("a *b* `c` [d](e) ~~f~~ _g_ \\*h")))],
    ["literal block markers", doc(paragraph(text("- a")), paragraph(text("1. b")), paragraph(text("# c")), paragraph(text("> d")), paragraph(text("---")), paragraph(text("```js")))],
    ["a literal table", doc(paragraph(text("a | b"), { type: "hardBreak" }, text("--- | ---")))],
    ["overlapping marks", doc(paragraph(text("a ", "strong"), text("b", "em", "strong"), text(" "), text("c", "em")))],
    ["escaped text next to a dunder name", doc(paragraph(text("*a* __init__ b")))],
    ["a hard break at the end of an item", doc(bullets(item(paragraph(text("a"), { type: "hardBreak" }, text("b"))), item(paragraph(text("c")))))],
    ["code that holds a fence", doc({ type: "codeBlock", content: [text("```\nx\n```")] })],
  ])("keeps %s", (_name, original) => {
    expect(markdownToAdf(adfToMarkdown(original))).toEqual(original);
  });

  it("drops only the emphasis Markdown cannot place", () => {
    expect(
      adfToMarkdown(doc(paragraph(text("see "), text("docs/", "strong"), text("api", "em"), text(" and "), text("key", "strong")))),
    ).toBe("see docs/*api* and **key**");
  });

  it("does not escape words that need no escape", () => {
    expect(adfToMarkdown(doc(paragraph(text("MAX_RETRY_COUNT=3, 2*3*4, C:\\temp [x]"))))).toBe(
      "MAX_RETRY_COUNT=3, 2*3*4, C:\\temp [x]",
    );
  });

  it("shows a stand-in for every node Markdown cannot show, each one distinct", () => {
    const image = (id: string) => ({ type: "mediaSingle", content: [{ type: "media", attrs: { id, type: "file" } }] });
    expect(
      adfToMarkdown(
        doc(image("1"), image("2"), { type: "blockCard", attrs: { url: "https://x.dev/a" } }, { type: "extension", attrs: { extensionKey: "toc" } }),
      ),
    ).toBe("(attachment)\n\n(attachment 2)\n\nhttps://x.dev/a\n\n(macro)");
  });
});
