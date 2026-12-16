import { spawnSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { extractImports } from "../../src/analyzer/imports.ts";
import type { ImportExtractionResult } from "../../src/plugin/types.ts";

// Bun uses Oxc's standard AST and Node its lazy AST, so AST-based extraction needs both.
function extractUnder(runtime: string, source: string, filePath: string): ImportExtractionResult {
  if (runtime === "Bun") {
    return extractImports(source, filePath, true);
  }
  const child = spawnSync(
    "node",
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import { extractImports } from ${JSON.stringify(import.meta.resolve("../../src/analyzer/imports.ts"))};
console.log(JSON.stringify(extractImports(${JSON.stringify(source)}, ${JSON.stringify(filePath)}, true)));`,
    ],
    { encoding: "utf8" },
  );
  expect(child.error).toBeUndefined();
  expect(child.stderr).not.toContain("Error");
  expect(child.status).toBe(0);
  return JSON.parse(child.stdout);
}

describe("dependency extraction", () => {
  test("captures only line numbers when requested, including Unicode prefixes", () => {
    const source = [
      'const message = "日本語 😀";',
      'import { a } from "./a.js";',
      'require("./b.js");',
    ].join("\n");
    const result = extractImports(source, "sample.ts", true);
    expect(result.imports.map((item) => item.location)).toEqual([{ line: 2 }, { line: 3 }]);
    expect(extractImports(source, "sample.ts").imports.every((item) => !item.location)).toBe(true);
  });

  test("reports original Vue SFC line numbers", () => {
    const source = [
      "<template><div /></template>",
      '<script setup lang="ts">',
      'import { a } from "./a";',
      "</script>",
    ].join("\n");
    const result = extractImports(source, "component.vue", true);
    expect(result.imports[0]?.location).toEqual({ line: 3 });
  });

  test("extracts static ESM imports", () => {
    const result = extractImports('import { value } from "./value.js";', "sample.ts");

    expect(result.imports).toEqual([{ specifier: "./value.js", kind: "import", typeOnly: false }]);
    expect(result.warnings).toEqual([]);
  });

  test("preserves type-only import metadata", () => {
    const result = extractImports('import type { Value } from "./types.js";', "sample.ts");

    expect(result.imports).toEqual([{ specifier: "./types.js", kind: "import", typeOnly: true }]);
  });

  test("extracts re-export dependencies", () => {
    const result = extractImports('export * from "./exports.js";', "sample.ts");

    expect(result.imports).toEqual([
      { specifier: "./exports.js", kind: "re-export", typeOnly: false },
    ]);
  });

  test("extracts export-default-from proposal re-exports without parse errors", () => {
    const source = [
      'export someDefault from "./a";',
      'export default from "./b";',
      'import { x } from "./c";',
      'export { y } from "./d";',
    ].join("\n");
    const result = extractImports(source, "sample.js", true);

    expect(result.imports).toEqual([
      { specifier: "./a", kind: "re-export", typeOnly: false, location: { line: 1 } },
      { specifier: "./b", kind: "re-export", typeOnly: false, location: { line: 2 } },
      { specifier: "./c", kind: "import", typeOnly: false, location: { line: 3 } },
      { specifier: "./d", kind: "re-export", typeOnly: false, location: { line: 4 } },
    ]);
    expect(result.warnings).toEqual([]);
  });

  test("keeps real parse errors after recovering export-default-from", () => {
    const result = extractImports(
      ['export someDefault from "./a";', "const value = ;"].join("\n"),
      "sample.js",
    );

    expect(result.imports).toEqual([{ specifier: "./a", kind: "re-export", typeOnly: false }]);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "parse-error", file: "sample.js" }),
    ]);
  });

  test("extracts dynamic import dependencies", () => {
    const result = extractImports('import("./dynamic.js");', "sample.ts");

    expect(result.imports).toEqual([
      { specifier: "./dynamic.js", kind: "dynamic-import", typeOnly: false },
    ]);
    expect(result.warnings).toEqual([]);
  });

  test("extracts TypeScript import-equals require dependencies", () => {
    const result = extractImports('import value = require("./value");', "sample.ts");

    expect(result.imports).toEqual([{ specifier: "./value", kind: "require", typeOnly: false }]);
    expect(result.warnings).toEqual([]);
  });

  test.each(["Bun", "Node"])("preserves import-equals metadata and order under %s", (runtime) => {
    const source = [
      'import "./first";',
      'import type Value = require("./types");',
      'export import value = require("./value");',
      "import alias = Namespace.value;",
      'require("./last");',
    ].join("\n");
    const result = extractUnder(runtime, source, "sample.ts");
    expect(result).toEqual({
      imports: [
        { specifier: "./first", kind: "import", typeOnly: false, location: { line: 1 } },
        { specifier: "./types", kind: "require", typeOnly: true, location: { line: 2 } },
        { specifier: "./value", kind: "require", typeOnly: false, location: { line: 3 } },
        { specifier: "./last", kind: "require", typeOnly: false, location: { line: 5 } },
      ],
      warnings: [],
    });
  });

  test.each(["Bun", "Node"])("extracts import types as type-only under %s", (runtime) => {
    const source = [
      'type A = import("./a").X;',
      'type B = typeof import("./b");',
      'declare const c: import("./c", { with: { "resolution-mode": "import" } }).X<import("./d").Y>;',
      'namespace N { export type E = import("./e").X; }',
    ].join("\n");

    expect(extractUnder(runtime, source, "sample.ts")).toEqual({
      imports: [
        { specifier: "./a", kind: "import", typeOnly: true, location: { line: 1 } },
        { specifier: "./b", kind: "import", typeOnly: true, location: { line: 2 } },
        { specifier: "./c", kind: "import", typeOnly: true, location: { line: 3 } },
        { specifier: "./d", kind: "import", typeOnly: true, location: { line: 3 } },
        { specifier: "./e", kind: "import", typeOnly: true, location: { line: 4 } },
      ],
      warnings: [],
    });
  });

  test.each(["Bun", "Node"])("extracts re-exports without specifiers once under %s", (runtime) => {
    const source = [
      'export {} from "./a";',
      'export type {} from "./b";',
      'export { c } from "./c";',
      "export {};",
    ].join("\n");

    expect(extractUnder(runtime, source, "sample.ts")).toEqual({
      imports: [
        { specifier: "./a", kind: "re-export", typeOnly: false, location: { line: 1 } },
        { specifier: "./b", kind: "re-export", typeOnly: true, location: { line: 2 } },
        { specifier: "./c", kind: "re-export", typeOnly: false, location: { line: 3 } },
      ],
      warnings: [],
    });
  });

  test.each(["Bun", "Node"])("extracts imports inside declare module under %s", (runtime) => {
    const source = [
      'declare module "*.vue" {',
      '  import type { A } from "a";',
      '  import b, { type B } from "b";',
      '  export * from "c";',
      '  export { type D } from "d";',
      '  export {} from "e";',
      '  import f = require("f");',
      "}",
    ].join("\n");

    expect(extractUnder(runtime, source, "shims.d.ts")).toEqual({
      imports: [
        { specifier: "a", kind: "import", typeOnly: true, location: { line: 2 } },
        { specifier: "b", kind: "import", typeOnly: false, location: { line: 3 } },
        { specifier: "c", kind: "re-export", typeOnly: false, location: { line: 4 } },
        { specifier: "d", kind: "re-export", typeOnly: true, location: { line: 5 } },
        { specifier: "e", kind: "re-export", typeOnly: false, location: { line: 6 } },
        { specifier: "f", kind: "require", typeOnly: false, location: { line: 7 } },
      ],
      warnings: [],
    });
  });

  test.each(["Bun", "Node"])("treats constant template literals as static under %s", (runtime) => {
    const source = ["import(`./a`);", "require(`./b`);", "import(`./${name}`);"].join("\n");
    const result = extractUnder(runtime, source, "sample.ts");

    expect(result.imports).toEqual([
      { specifier: "./a", kind: "dynamic-import", typeOnly: false, location: { line: 1 } },
      { specifier: "./b", kind: "require", typeOnly: false, location: { line: 2 } },
    ]);
    expect(result.warnings).toEqual([expect.objectContaining({ code: "dynamic-specifier" })]);
  });

  test("extracts leading reference path directives relative to the file", () => {
    const source = [
      "// header",
      '/// <reference path="globals.d.ts" />',
      "/* license */",
      "/// <reference path='../shared.d.ts' />",
      '/// <reference types="node" />',
      '// <reference path="./plain-comment.d.ts" />',
      'import "./x";',
      '/// <reference path="./too-late.d.ts" />',
    ].join("\n");

    expect(extractImports(source, "sample.ts", true)).toEqual({
      imports: [
        { specifier: "./globals.d.ts", kind: "import", typeOnly: true, location: { line: 2 } },
        { specifier: "../shared.d.ts", kind: "import", typeOnly: true, location: { line: 4 } },
        { specifier: "./x", kind: "import", typeOnly: false, location: { line: 7 } },
      ],
      warnings: [],
    });
  });

  test("does not treat qualified import-equals as an external require", () => {
    const result = extractImports("import value = Namespace.value;", "sample.ts");

    expect(result.imports).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  test("extracts require and require.resolve dependencies", () => {
    const result = extractImports(
      ['require("./common.js");', 'require.resolve("./resolved.js");'].join("\n"),
      "sample.ts",
    );

    expect(result.imports).toEqual([
      { specifier: "./common.js", kind: "require", typeOnly: false },
      { specifier: "./resolved.js", kind: "require-resolve", typeOnly: false },
    ]);
  });

  test("preserves escaped require identifiers", () => {
    const result = extractImports('requ\\u0069re("./escaped.js");', "sample.js");

    expect(result.imports).toEqual([
      { specifier: "./escaped.js", kind: "require", typeOnly: false },
    ]);
  });

  test("warns when dynamic imports and require calls use non-static specifiers", () => {
    const result = extractImports("import(path);\nrequire(name);", "sample.ts");

    expect(result.imports).toEqual([]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.every((warning) => warning.code === "dynamic-specifier")).toBe(true);
  });
});
