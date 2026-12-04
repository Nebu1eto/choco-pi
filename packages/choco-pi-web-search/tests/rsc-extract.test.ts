import assert from "node:assert/strict";
import { test } from "node:test";

import { extractRSCContent } from "../rsc-extract.ts";

type FixtureNode =
  | null
  | boolean
  | number
  | string
  | FixtureNode[]
  | { [key: string]: FixtureNode };

function el(tag: string, props: { [key: string]: FixtureNode } = {}): FixtureNode[] {
  return ["$", tag, null, props];
}

function push(lines: string[]): string {
  return "<script>self.__next_f.push([1," + JSON.stringify(lines.join("\n")) + "])</script>";
}

function chunk(id: string, node: FixtureNode): string {
  return id + ":" + JSON.stringify(node);
}

function longText(label: string): string {
  return label + " " + "lorem ipsum dolor sit amet ".repeat(3);
}

function formattingNodes(): FixtureNode[] {
  return [
    el("h1", { children: " Title " }),
    el("h2", { children: "Second" }),
    el("h3", { children: "Third" }),
    el("h4", { children: "Fourth" }),
    el("h5", { children: "Fifth" }),
    el("h6", { children: "Sixth" }),
    el("p", {
      children: [
        "Some ",
        el("strong", { children: "bold" }),
        " and ",
        el("em", { children: "em" }),
        " ",
        el("b", { children: "b" }),
        el("i", { children: "i" }),
      ],
    }),
    el("code", { children: "$Abc" }),
    el("pre", { children: el("code", { children: "x = 1" }) }),
    el("ul", { children: [el("li", { children: " one " }), el("li", { children: "two" })] }),
    el("ol", { children: el("li", { children: "three" }) }),
    el("blockquote", { children: " quoted " }),
    el("div", { role: "alert", children: "alert!" }),
    el("div", { "data-slot": "alert", children: "slot alert" }),
    el("div", { children: "plain div" }),
    el("a", { href: "https://x.test/page", children: "link" }),
    el("a", { href: "#anchor", children: "anchor" }),
    el("a", { children: "no href" }),
  ];
}

function ignoredAndReferenceNodes(): FixtureNode[] {
  return [
    el("script", { children: "bad" }),
    el("nav", { children: "nav" }),
    el("footer", { children: "footer" }),
    el("button", { children: "btn" }),
    "$undefined",
    "$Sfoo",
    "$",
    "   ",
    42,
    true,
    false,
    null,
    { k: "v" },
    ["$", 7, "x"],
    "$L1a",
    "$L1a",
    el("$L1a"),
    el("$L99", { children: "missing ref kids" }),
    el("$L98", { baseId: "b", children: "Ref heading" }),
    el("$L8"),
    el("span", { children: "span text" }),
  ];
}

function tableNodes(): FixtureNode[] {
  const headerRow = el("tr", {
    children: [el("th", { children: "A" }), el("th", { children: "B|C" })],
  });
  const bodyRow = el("tr", {
    children: [
      el("td", { children: "1" }),
      el("td", { children: el("p", { children: "two\\back" }) }),
    ],
  });
  return [
    el("table", {
      children: [
        el("thead", { children: headerRow }),
        el("tbody", { children: [bodyRow, "$L4", el("$L5"), ["$", 3]] }),
      ],
    }),
    el("table", {
      children: [
        el("tr", {
          children: [el("td", { children: "h1" }), el("td", { children: "multi\nline" })],
        }),
        el("tr", { children: el("td", { children: "r2" }) }),
        el("section", { children: el("tr", { children: el("td", { children: "s1" }) }) }),
        el("tr", { children: [] }),
      ],
    }),
    el("table", { children: [] }),
  ];
}

function referencedChunkLines(): string[] {
  return [
    "",
    "   ",
    "zz:[1]",
    "12345:[1]",
    "7:",
    chunk("1a", el("p", { children: "Referenced paragraph text from chunk 1a" })),
    chunk("4", el("tr", { children: [el("td", { children: "r4" })] })),
    chunk("5", el("tr", { children: ["$L6", el("$L7")] })),
    chunk("6", el("td", { children: "c6" })),
    chunk("7", el("td", { children: "c7" })),
    chunk("8", el("div", { children: ["cycle start ", "$L8", el("$L8")] })),
    '9:I{"id":1}',
  ];
}

function mainChunkPage(): string {
  const mainTree = [...formattingNodes(), ...ignoredAndReferenceNodes(), ...tableNodes()];
  return (
    '<html><head><title data-x="1">Doc Title | Site</title></head><body>' +
    push(referencedChunkLines()) +
    push([chunk("23", ["short"])]) +
    push([chunk("23", mainTree)]) +
    '<script>self.__next_f.push([1,"bad\\x"])</script></body></html>'
  );
}

function fallbackChunkPage(): string {
  return push([
    chunk("23", el("p", { children: "tiny" })),
    chunk("a", el("p", { children: longText("Alpha") })),
    chunk("2", el("div", { children: [el("h2", { children: "Two" }), longText("Beta")] })),
    chunk("b", el("p", { children: longText("Alpha") })),
    chunk("c", el("p", { children: longText("Error 404") })),
    chunk("d", el("p", { children: "short" })),
    chunk("e", el("p", { children: longText("This page was not found") })),
    chunk("f", el("div", { children: ["$Lf", longText("Gamma")] })),
    '1:"plain"',
    "3:[bad json",
  ]);
}

const EXPECTED_MAIN_CONTENT = [
  "# Title\n\n## Second\n\n### Third\n\n#### Fourth\n\n##### Fifth\n\n###### Sixth\n\n",
  "Some **bold** and *em***b***i*\n\n`$Abc````\nx = 1\n```\n\n- one\n- two\n\n- three\n\n",
  "> quoted\n\n> alert!\n\n> slot alert\n\nplain div[link](https://x.test/page)anchorno href427x",
  "Referenced paragraph text from chunk 1a\n\nReferenced paragraph text from chunk 1a\n\n",
  "Referenced paragraph text from chunk 1a\n\nmissing ref kids## Ref heading\n\ncycle start span text",
  "| A | B\\|C |\n| --- | --- |\n| 1 | two\\\\back |\n| r4 |  |\n| c6 | c7 |\n\n",
  "| h1 | multi line |\n| --- | --- |\n| r2 |  |\n| s1 |  |",
].join("");

const GAMMA =
  "Gamma lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet";

const EXPECTED_FALLBACK_CONTENT = [
  "## Two\n\nBeta lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet",
  "Alpha lorem ipsum dolor sit amet lorem ipsum dolor sit amet lorem ipsum dolor sit amet",
  GAMMA + " " + GAMMA,
].join("\n\n");

test("extractRSCContent returns null without flight data or usable chunks", () => {
  assert.equal(extractRSCContent("<html></html>"), null);
  assert.equal(extractRSCContent(push(["", "nocolon", "ggg:[1]"])), null);
  assert.equal(extractRSCContent(push([chunk("a", el("p", { children: "short" }))])), null);
  assert.equal(
    extractRSCContent(push([chunk("a", el("p", { children: longText("Only") }))])),
    null,
  );
});

test("extractRSCContent renders the main chunk as markdown with references and tables", () => {
  assert.deepEqual(extractRSCContent(mainChunkPage()), {
    title: "Doc Title",
    content: EXPECTED_MAIN_CONTENT,
  });
});

test("extractRSCContent falls back to ordered, deduplicated, filtered chunks", () => {
  assert.deepEqual(extractRSCContent(fallbackChunkPage()), {
    title: "",
    content: EXPECTED_FALLBACK_CONTENT,
  });
});
