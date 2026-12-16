import * as OxcParser from "oxc-parser";
import { walk } from "oxc-walker";
import { SOURCE_EXTRACTOR_PLUGINS } from "../plugin/registry.ts";
import type {
  ImportExtractionResult,
  ImportReference,
  ScriptLanguage,
  SourceExtractor,
} from "../plugin/types.ts";
import type { AnalysisWarning } from "../types/analysis.ts";
import type { DependencyKind } from "../types/graph.ts";

interface LocatedReference {
  reference: ImportReference;
  start: number;
}

type ParserOptions = NonNullable<Parameters<typeof OxcParser.parseSync>[2]>;
type StandardParseResult = ReturnType<typeof OxcParser.parseSync>;

interface LazyParseResult {
  module: StandardParseResult["module"];
  errors: StandardParseResult["errors"];
  visit(visitor: unknown): void;
  dispose(): void;
}

type LazyVisitorConstructor = new (visitor: Record<string, (node: unknown) => void>) => unknown;

const experimentalParser = OxcParser as typeof OxcParser & {
  experimentalGetLazyVisitor?: () => LazyVisitorConstructor;
};

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function addReference(
  references: LocatedReference[],
  start: number,
  specifier: string,
  kind: DependencyKind,
  typeOnly: boolean,
): void {
  references.push({
    start,
    reference: { specifier, kind, typeOnly },
  });
}

function addDynamicWarning(warnings: AnalysisWarning[], filePath: string, kind: string): void {
  warnings.push({
    code: "dynamic-specifier",
    file: filePath,
    message: `${kind} uses a non-static module specifier`,
  });
}

function nodeType(value: unknown): string | undefined {
  return value && typeof value === "object" && "type" in value && typeof value.type === "string"
    ? value.type
    : undefined;
}

function stringLiteralValue(value: unknown): string | undefined {
  const type = nodeType(value);
  if (
    (type === "Literal" || type === "StringLiteral") &&
    value &&
    typeof value === "object" &&
    "value" in value &&
    typeof value.value === "string"
  ) {
    return value.value;
  }
  if (type === "TemplateLiteral") {
    const quasis = propertyValue(value, "quasis");
    if (Array.isArray(quasis) && quasis.length === 1) {
      const cooked = propertyValue(propertyValue(quasis[0], "value"), "cooked");
      return typeof cooked === "string" ? cooked : undefined;
    }
  }
  return undefined;
}

function identifierName(value: unknown): string | undefined {
  const type = nodeType(value);
  if (
    (type === "Identifier" || type === "IdentifierReference" || type === "IdentifierName") &&
    value &&
    typeof value === "object" &&
    "name" in value &&
    typeof value.name === "string"
  ) {
    return value.name;
  }
  return undefined;
}

function propertyValue(value: unknown, name: string): unknown {
  return value && typeof value === "object" && name in value
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

function addCallReference(
  references: LocatedReference[],
  warnings: AnalysisWarning[],
  filePath: string,
  start: number,
  kind: "require" | "require-resolve",
  args: readonly unknown[],
): void {
  const specifier = args.length === 1 ? stringLiteralValue(args[0]) : undefined;
  if (specifier !== undefined) {
    addReference(references, start, specifier, kind, false);
    return;
  }

  addDynamicWarning(warnings, filePath, kind);
}

/**
 * Records `import`/`export … from` statements that Oxc leaves out of its module record.
 * The lazy AST names some nodes differently from the standard one: `ExportFromDeclaration` is an
 * `ExportNamedDeclaration` with a source, and `TSExternalModuleDeclaration` is a
 * `TSModuleDeclaration` with a string name.
 */
function addStatementReference(references: LocatedReference[], statement: unknown): void {
  const type = nodeType(statement);
  const isImport = type === "ImportDeclaration";
  if (
    !isImport &&
    type !== "ExportNamedDeclaration" &&
    type !== "ExportFromDeclaration" &&
    type !== "ExportAllDeclaration"
  ) {
    return;
  }
  const specifier = stringLiteralValue(propertyValue(statement, "source"));
  const start = propertyValue(statement, "start");
  if (specifier === undefined || typeof start !== "number") {
    return;
  }
  const kindProperty = isImport ? "importKind" : "exportKind";
  const entries = propertyValue(statement, "specifiers");
  const typeOnly =
    propertyValue(statement, kindProperty) === "type" ||
    (Array.isArray(entries) &&
      entries.length > 0 &&
      entries.every((entry) => propertyValue(entry, kindProperty) === "type"));
  addReference(references, start, specifier, isImport ? "import" : "re-export", typeOnly);
}

function scanDependencyNode(
  node: unknown,
  references: LocatedReference[],
  warnings: AnalysisWarning[],
  filePath: string,
): void {
  const type = nodeType(node);
  if (type === "ImportExpression") {
    const source = stringLiteralValue(propertyValue(node, "source"));
    const start = propertyValue(node, "start");
    if (typeof start !== "number") {
      return;
    }
    if (source !== undefined) {
      addReference(references, start, source, "dynamic-import", false);
    } else {
      addDynamicWarning(warnings, filePath, "dynamic import");
    }
    return;
  }

  if (type === "TSImportType") {
    const source = stringLiteralValue(propertyValue(node, "source"));
    const start = propertyValue(node, "start");
    // A non-literal argument is a syntax error that Oxc reports and recovers as an empty string.
    if (source && typeof start === "number") {
      addReference(references, start, source, "import", true);
    }
    return;
  }

  if (type === "ExportNamedDeclaration" || type === "ExportFromDeclaration") {
    // The module record covers every re-export except those without specifiers. Statements inside
    // `declare module` are handled by their enclosing declaration.
    const specifiers = propertyValue(node, "specifiers");
    const start = propertyValue(node, "start");
    if (
      Array.isArray(specifiers) &&
      specifiers.length === 0 &&
      !references.some((item) => item.start === start && item.reference.kind === "re-export")
    ) {
      addStatementReference(references, node);
    }
    return;
  }

  if (type === "TSModuleDeclaration" || type === "TSExternalModuleDeclaration") {
    const statements = propertyValue(propertyValue(node, "body"), "body");
    if (stringLiteralValue(propertyValue(node, "id")) !== undefined && Array.isArray(statements)) {
      for (const statement of statements) {
        addStatementReference(references, statement);
      }
    }
    return;
  }

  if (type === "TSImportEqualsDeclaration") {
    const moduleReference = propertyValue(node, "moduleReference");
    if (nodeType(moduleReference) !== "TSExternalModuleReference") {
      return;
    }
    const expression = propertyValue(moduleReference, "expression");
    const specifier = stringLiteralValue(expression);
    const start = propertyValue(node, "start");
    if (typeof start !== "number") {
      return;
    }
    if (specifier !== undefined) {
      addReference(
        references,
        start,
        specifier,
        "require",
        propertyValue(node, "importKind") === "type",
      );
    } else {
      addDynamicWarning(warnings, filePath, "import-equals require");
    }
    return;
  }

  if (type !== "CallExpression") {
    return;
  }

  const start = propertyValue(node, "start");
  const callee = propertyValue(node, "callee");
  const args = propertyValue(node, "arguments");
  if (typeof start !== "number" || !Array.isArray(args)) {
    return;
  }

  if (identifierName(callee) === "require") {
    addCallReference(references, warnings, filePath, start, "require", args);
    return;
  }

  const calleeType = nodeType(callee);
  const isStaticMember =
    calleeType === "StaticMemberExpression" ||
    (calleeType === "MemberExpression" && propertyValue(callee, "computed") === false);
  if (
    isStaticMember &&
    identifierName(propertyValue(callee, "object")) === "require" &&
    identifierName(propertyValue(callee, "property")) === "resolve"
  ) {
    addCallReference(references, warnings, filePath, start, "require-resolve", args);
  }
}

const LAZY_PARSER_SUPPORTED =
  OxcParser.rawTransferSupported() &&
  typeof experimentalParser.experimentalGetLazyVisitor === "function";

/**
 * Syntax whose dependencies are missing from Oxc's module record: import types, `export {} from`,
 * and `declare module "name"` bodies. False positives only cost an AST scan.
 */
const AST_ONLY_DEPENDENCY_TEST =
  /\bimport\s*(?:\(|\/[*/])|\bexport\s*(?:type\s*)?\{\s*\}\s*from\b|\bmodule\s*["']/;

/**
 * Records `/// <reference path="…" />` directives, which are valid only before the first
 * statement. TypeScript resolves the path against the file even without a leading `./`.
 */
function addReferenceDirectives(references: LocatedReference[], source: string): void {
  if (!source.includes("<reference")) {
    return;
  }
  const leadingTrivia = /\s+|#!.*|\/\/.*|\/\*[\s\S]*?\*\//y;
  for (let match = leadingTrivia.exec(source); match; match = leadingTrivia.exec(source)) {
    const directive = /^\/\/\/\s*<reference\s[^>]*?\bpath\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(
      match[0],
    );
    const path = directive?.[1] ?? directive?.[2];
    if (path !== undefined) {
      const specifier = /^(?:\.{0,2}[\\/]|[a-z]:)/i.test(path) ? path : `./${path}`;
      addReference(references, match.index, specifier, "import", true);
    }
  }
}

const EXPORT_DEFAULT_FROM_TEST = /\bexport\s+(?:default|[A-Za-z_$][\w$]*)\s+from\s*['"]/;
const EXPORT_DEFAULT_FROM_REPLACE = /\bexport\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]*)\2/g;

/**
 * Oxc rejects the export-default-from proposal (`export v from "mod"` /
 * `export default from "mod"`). Rewrite those forms to standard re-exports so
 * the module specifier and sibling imports are still extracted.
 */
function recoverExportDefaultFrom(source: string): string {
  if (!source.includes("export") || !EXPORT_DEFAULT_FROM_TEST.test(source)) {
    return source;
  }

  return source.replace(
    EXPORT_DEFAULT_FROM_REPLACE,
    (_match, name: string, quote: string, specifier: string) =>
      `export { default as ${name} } from ${quote}${specifier}${quote}`,
  );
}

function parseSource(
  source: string,
  filePath: string,
  language?: ScriptLanguage,
): { result: StandardParseResult | LazyParseResult; lazy: boolean } {
  const options: ParserOptions = {
    astType: "ts",
    sourceType: "unambiguous",
    ...(language ? { lang: language } : {}),
  };

  if (!LAZY_PARSER_SUPPORTED) {
    return { result: OxcParser.parseSync(filePath, source, options), lazy: false };
  }

  const lazyOptions = { ...options, experimentalLazy: true } as ParserOptions;
  return {
    result: OxcParser.parseSync(filePath, source, lazyOptions) as unknown as LazyParseResult,
    lazy: true,
  };
}

function scanLazyAst(
  result: LazyParseResult,
  references: LocatedReference[],
  warnings: AnalysisWarning[],
  filePath: string,
): void {
  const Visitor = experimentalParser.experimentalGetLazyVisitor?.();
  if (!Visitor) {
    throw new Error("Oxc lazy visitor is unavailable");
  }

  result.visit(
    new Visitor({
      ImportExpression(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
      CallExpression(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
      TSImportEqualsDeclaration(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
      TSImportType(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
      TSExternalModuleDeclaration(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
      ExportFromDeclaration(node) {
        scanDependencyNode(node, references, warnings, filePath);
      },
    }),
  );
}

function extractSourceImports(
  source: string,
  filePath: string,
  language?: ScriptLanguage,
  includeLocations = false,
): ImportExtractionResult {
  const parseableSource = recoverExportDefaultFrom(source);
  const { result, lazy } = parseSource(parseableSource, filePath, language);

  try {
    const module = result.module;
    const errors = result.errors;
    const references: LocatedReference[] = [];
    const warnings: AnalysisWarning[] = errors.map((error) => ({
      code: "parse-error",
      file: filePath,
      message: error.message,
    }));

    addReferenceDirectives(references, parseableSource);

    for (const statement of module.staticImports) {
      const typeOnly =
        statement.entries.length > 0 && statement.entries.every((entry) => entry.isType);
      addReference(references, statement.start, statement.moduleRequest.value, "import", typeOnly);
    }

    for (const statement of module.staticExports) {
      const bySpecifier = new Map<string, { start: number; typeOnly: boolean }>();
      for (const entry of statement.entries) {
        if (!entry.moduleRequest) {
          continue;
        }

        const current = bySpecifier.get(entry.moduleRequest.value);
        if (current) {
          current.typeOnly = current.typeOnly && entry.isType;
        } else {
          bySpecifier.set(entry.moduleRequest.value, {
            start: entry.start,
            typeOnly: entry.isType,
          });
        }
      }

      for (const [specifier, entry] of bySpecifier) {
        addReference(references, entry.start, specifier, "re-export", entry.typeOnly);
      }
    }

    const needsAstScan =
      errors.length > 0 ||
      module.dynamicImports.length > 0 ||
      parseableSource.includes("require") ||
      parseableSource.includes("\\u") ||
      AST_ONLY_DEPENDENCY_TEST.test(parseableSource);

    if (needsAstScan) {
      if (lazy) {
        scanLazyAst(result as LazyParseResult, references, warnings, filePath);
      } else {
        const program = (result as StandardParseResult).program;
        walk(program, {
          enter(node) {
            scanDependencyNode(node, references, warnings, filePath);
          },
        });
      }
    }

    references.sort((left, right) => {
      const startOrder = left.start - right.start;
      if (startOrder !== 0) {
        return startOrder;
      }
      const kindOrder = compareStrings(left.reference.kind, right.reference.kind);
      return kindOrder !== 0
        ? kindOrder
        : compareStrings(left.reference.specifier, right.reference.specifier);
    });
    warnings.sort((left, right) => {
      const codeOrder = compareStrings(left.code, right.code);
      return codeOrder !== 0 ? codeOrder : compareStrings(left.message, right.message);
    });

    if (!includeLocations) {
      return { imports: references.map(({ reference }) => reference), warnings };
    }

    // Oxc's JavaScript API provides offsets in UTF-16 code units.
    // Build line starts only for explain requests, keeping the normal path unchanged.
    // Use the parseable source so offsets align when export-default-from was rewritten.
    const starts = [0];
    for (let offset = 0; offset < parseableSource.length; offset += 1) {
      if (parseableSource.charCodeAt(offset) === 10) starts.push(offset + 1);
    }
    const imports = references.map(({ reference, start }) => {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if ((starts[mid] ?? 0) <= start) low = mid;
        else high = mid - 1;
      }
      return {
        ...reference,
        location: { line: low + 1 },
      };
    });
    return { imports, warnings };
  } finally {
    if (lazy) {
      (result as LazyParseResult).dispose();
    }
  }
}

export const sourceExtractors: readonly SourceExtractor[] = SOURCE_EXTRACTOR_PLUGINS.map((plugin) =>
  plugin.create(extractSourceImports),
);

export function extractImports(
  source: string,
  filePath: string,
  includeLocations = false,
): ImportExtractionResult {
  const extractor = sourceExtractors.find((candidate) => candidate.supports(filePath));
  return extractor
    ? extractor.extract(source, filePath, includeLocations)
    : extractSourceImports(source, filePath, undefined, includeLocations);
}
