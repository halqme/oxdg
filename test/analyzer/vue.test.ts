import { describe, expect, test } from "bun:test";
import { analyze } from "../../src/analyzer/analyze.ts";
import { extractImports } from "../../src/analyzer/imports.ts";
import type { DependencyEdge } from "../../src/types/graph.ts";
import { analyzeFixture, createFixture, removeFixture } from "../fixtures.ts";

function expectEdge(
  result: Awaited<ReturnType<typeof analyzeFixture>>,
  expected: Pick<DependencyEdge, "from" | "specifier"> & Partial<DependencyEdge>,
): void {
  const edge = result.graph.edges.find(
    (candidate) =>
      candidate.from === expected.from &&
      candidate.specifier === expected.specifier &&
      (expected.kind === undefined || candidate.kind === expected.kind),
  );
  expect(edge).toMatchObject(expected);
}

describe("Vue project fixture", () => {
  test("discovers Vue single-file components alongside JavaScript and TypeScript", async () => {
    const result = await analyzeFixture("vue-project");
    const vueFiles = [...result.graph.nodes.keys()].filter((id) => id.endsWith(".vue")).sort();

    expect(vueFiles).toEqual([
      "src/components/App.vue",
      "src/components/Button.vue",
      "src/components/Child.vue",
      "src/components/JsxPanel.vue",
      "src/components/Orphan.vue",
      "src/components/TsxPanel.vue",
    ]);
    expect(result.graph.nodes.has("src/main.ts")).toBe(true);
    expect(result.graph.nodes.has("src/legacy.js")).toBe(true);
  });

  test("resolves JavaScript and TypeScript imports to Vue components", async () => {
    const result = await analyzeFixture("vue-project", ["src/main.ts", "src/legacy.js"]);

    expectEdge(result, {
      from: "src/main.ts",
      specifier: "./components/App.vue",
      kind: "import",
      to: "src/components/App.vue",
      status: "internal",
    });
    expectEdge(result, {
      from: "src/legacy.js",
      specifier: "./components/App.vue",
      kind: "import",
      to: "src/components/App.vue",
      status: "internal",
    });
  });

  test("resolves extensionless imports to Vue components", async () => {
    const result = await analyzeFixture("vue-project", "src/main.ts");

    expectEdge(result, {
      from: "src/main.ts",
      specifier: "./components/Button",
      kind: "import",
      to: "src/components/Button.vue",
      status: "internal",
    });
    expectEdge(result, {
      from: "src/components/TsxPanel.vue",
      specifier: "./Child",
      kind: "import",
      to: "src/components/Child.vue",
      status: "internal",
    });
  });

  test("extracts dependencies from both script and script setup blocks", async () => {
    const result = await analyzeFixture("vue-project", "src/components/App.vue");

    expectEdge(result, {
      from: "src/components/App.vue",
      specifier: "../plain.js",
      kind: "import",
      to: "src/plain.ts",
      status: "internal",
    });
    expectEdge(result, {
      from: "src/components/App.vue",
      specifier: "../format.ts",
      kind: "import",
      to: "src/format.ts",
      status: "internal",
    });
    expect(
      result.graph.edges.filter((edge) => edge.from === "src/components/App.vue"),
    ).toHaveLength(3);
    expect(result.warnings).toEqual([]);
  });

  test("resolves JSX and TSX script dependencies", async () => {
    const result = await analyzeFixture("vue-project", [
      "src/components/JsxPanel.vue",
      "src/components/TsxPanel.vue",
    ]);

    expectEdge(result, {
      from: "src/components/JsxPanel.vue",
      specifier: "../jsx-label.jsx",
      kind: "import",
      to: "src/jsx-label.jsx",
      status: "internal",
    });
    expectEdge(result, {
      from: "src/components/TsxPanel.vue",
      specifier: "./Child",
      kind: "import",
      to: "src/components/Child.vue",
      status: "internal",
    });
    expect(result.warnings).toEqual([]);
  });

  test("preserves type-only imports from Vue scripts", async () => {
    const result = await analyzeFixture("vue-project", [
      "src/components/App.vue",
      "src/components/TsxPanel.vue",
    ]);

    expectEdge(result, {
      from: "src/components/App.vue",
      specifier: "../types.ts",
      kind: "import",
      to: "src/types.ts",
      typeOnly: true,
      status: "internal",
    });
    expectEdge(result, {
      from: "src/components/TsxPanel.vue",
      specifier: "../types.ts",
      kind: "import",
      to: "src/types.ts",
      typeOnly: true,
      status: "internal",
    });
  });

  test("an explicit extension list replaces the default Vue extensions", async () => {
    const result = await analyzeFixture("vue-project", "src/main.ts", {
      extensions: ["ts"],
    });

    expect(result.graph.nodes.has("src/main.ts")).toBe(true);
    expect(result.graph.nodes.has("src/components/App.vue")).toBe(false);
    expect(result.graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ specifier: "./components/App.vue", status: "unresolved" }),
        expect.objectContaining({ specifier: "./components/Button", status: "unresolved" }),
      ]),
    );
  });
});

describe("Vue script extraction boundaries", () => {
  test.each([
    ["spaced less-than in text", "<template><p>a < b, it's</p></template>"],
    ["less-than in an interpolation", `<template><p>{{ a <b && c }} it's "</p></template>`],
    ["tag string in an interpolation", `<template>{{ "<template>" }}</template>`],
    ["apostrophe inside a tag", "<template><p title=it's>a</p></template>"],
    ["self-closing nested template", "<template><template #x /></template>"],
    ["non-HTML template", `<template lang="pug">\np(v-if="a <b") don't <template>\n</template>`],
    ["unterminated comment", "<template><p><!-- a</p></template>"],
  ])("extracts a script that follows a template with: %s", (_name, prefix) => {
    const source = `${prefix}\n<script setup lang="ts">\nimport x from "./x";\n</script>`;
    const line = source.slice(0, source.indexOf("import x")).split("\n").length;

    expect(extractImports(source, "Component.vue", true)).toEqual({
      imports: [{ specifier: "./x", kind: "import", typeOnly: false, location: { line } }],
      warnings: [],
    });
  });

  test("extracts import types from the generic attribute", () => {
    const source = [
      "<script",
      '  setup lang="ts"',
      `  generic="const T extends import('./a').A<string>,`,
      `    U extends import('./b').B"`,
      ">",
      'import "./x";',
      "</script>",
    ].join("\n");

    expect(extractImports(source, "Component.vue", true)).toEqual({
      imports: [
        { specifier: "./a", kind: "import", typeOnly: true, location: { line: 3 } },
        { specifier: "./b", kind: "import", typeOnly: true, location: { line: 4 } },
        { specifier: "./x", kind: "import", typeOnly: false, location: { line: 6 } },
      ],
      warnings: [],
    });
  });

  test("warns about an unclosed block and still extracts later scripts", () => {
    const result = extractImports('<template><p>\n<script>import "./x";</script>', "Component.vue");

    expect(result.imports).toEqual([{ specifier: "./x", kind: "import", typeOnly: false }]);
    expect(result.warnings).toEqual([
      {
        code: "parse-error",
        file: "Component.vue",
        message: "<template> block has no closing tag",
      },
    ]);
  });

  test.each([
    '<script lang="ts" src="./logic.ts"></script>',
    '<script src="./logic.ts" />\n<template><p /></template>',
  ])("extracts external scripts: %s", (block) => {
    expect(extractImports(`\n${block}`, "Component.vue", true)).toEqual({
      imports: [
        { specifier: "./logic.ts", kind: "import", typeOnly: false, location: { line: 2 } },
      ],
      warnings: [],
    });
  });

  test("extracts imports after custom blocks containing less-than characters", async () => {
    const root = await createFixture({
      "src/Component.vue": `<i18n>{"message": "a < b"}</i18n>
<custom-block>{"message": "a <b"}</custom-block>
<script>import "./dependency.js";</script>`,
      "src/dependency.js": "export {};\n",
    });
    try {
      const result = await analyze("src/Component.vue", { cwd: root });
      expectEdge(result, {
        from: "src/Component.vue",
        specifier: "./dependency.js",
        to: "src/dependency.js",
        status: "internal",
      });
      expect(result.warnings).toEqual([]);
    } finally {
      await removeFixture(root);
    }
  });

  test("extracts imports around less-than comparisons and style content", async () => {
    const root = await createFixture({
      "src/Component.vue": `<style>/* a < b */</style>
<script lang="ts">
import { value } from "./first.ts";
const first = value < other;
</script>
<script setup lang="ts">
import { second } from "./second.ts";
const comparison = second <other;
</SCRIPT>
`,
      "src/first.ts": "export const value = 1;\n",
      "src/second.ts": "export const second = 2;\n",
    });

    try {
      const result = await analyze("src/Component.vue", { cwd: root });
      expectEdge(result, {
        from: "src/Component.vue",
        specifier: "./first.ts",
        to: "src/first.ts",
        status: "internal",
      });
      expectEdge(result, {
        from: "src/Component.vue",
        specifier: "./second.ts",
        to: "src/second.ts",
        status: "internal",
      });
      expect(result.warnings).toEqual([]);
    } finally {
      await removeFixture(root);
    }
  });

  test("ignores tag-like markup inside templates and script strings", async () => {
    const root = await createFixture({
      "src/main.ts": 'import "./Component.vue";\n',
      "src/Component.vue": `<template>
  <div data-example="<script>">hello</div>
</template>

<script setup lang="ts">
const html = "<div>not a tag for SFC parser</div>"
import Foo from "./Foo.vue"
</script>
`,
      "src/Foo.vue": "<template><div>Foo</div></template>\n",
    });

    try {
      const result = await analyze("src/main.ts", { cwd: root });

      expect(new Set(result.graph.nodes.keys())).toEqual(
        new Set(["src/main.ts", "src/Component.vue", "src/Foo.vue"]),
      );
      expectEdge(result, {
        from: "src/Component.vue",
        specifier: "./Foo.vue",
        kind: "import",
        to: "src/Foo.vue",
        status: "internal",
      });
      expect(result.warnings).toEqual([]);
    } finally {
      await removeFixture(root);
    }
  });

  test("ignores comments and template markup while parsing script language aliases", async () => {
    const root = await createFixture({
      "src/Component.vue": `<!-- <script>import CommentLeak from "./CommentLeak.vue";</script> -->
<template>
  <template v-if="ready">
    <div title='greater > than' />
  </template>
  <script>import TemplateLeak from "./TemplateLeak.vue";</script>
</template>
<script lang='typescript'>
import type { Message } from "./types.ts";
const message: Message = { text: "setup" };
require(runtimeModule);
</script>
<script setup lang=tsx>
import Child from "./Child.vue";
const view = <Child />;
import(componentName);
</script>
`,
      "src/types.ts": "export interface Message { text: string; }\n",
      "src/Child.vue": "<template><span>Child</span></template>\n",
    });

    try {
      const result = await analyze("src/Component.vue", { cwd: root });
      const componentEdges = result.graph.edges.filter((edge) => edge.from === "src/Component.vue");

      expect(componentEdges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            specifier: "./types.ts",
            kind: "import",
            typeOnly: true,
            status: "internal",
          }),
          expect.objectContaining({
            specifier: "./Child.vue",
            kind: "import",
            status: "internal",
          }),
        ]),
      );
      expect(componentEdges).toHaveLength(2);
      expect(result.warnings.map((warning) => warning.message)).toEqual([
        "dynamic import uses a non-static module specifier",
        "require uses a non-static module specifier",
      ]);
    } finally {
      await removeFixture(root);
    }
  });
});
