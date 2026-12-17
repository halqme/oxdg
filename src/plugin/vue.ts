import { extname } from "node:path";
import type {
  ImportExtractionResult,
  ImportReference,
  ScriptExtractor,
  ScriptLanguage,
  SourceExtractorPlugin,
} from "./types.ts";

type VueScriptLanguage = ScriptLanguage;

const VUE_EXTENSIONS = [".vue"] as const;

interface VueTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  start: number;
  end: number;
  attributes: string;
}

interface VueScriptBlock {
  source: string;
  language: VueScriptLanguage;
  start: number;
  /** Offset of the opening tag, where a `src` reference is located. */
  tagStart: number;
  src?: string;
  /** Type parameters from `generic`, which may contain import types. */
  generic?: { source: string; start: number };
}

interface VueScriptScan {
  blocks: VueScriptBlock[];
  /** Name of the first block without a closing tag. */
  unclosed?: string;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function findTagEnd(source: string, start: number): number {
  let quote: string | undefined;
  let afterEquals = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote) {
      if (character === quote) {
        quote = undefined;
      }
    } else if (character === ">") {
      return index;
    } else if (afterEquals && (character === '"' || character === "'")) {
      // Quotes delimit a value only directly after `=`; elsewhere they are ordinary characters.
      quote = character;
      afterEquals = false;
    } else if (character === "=") {
      afterEquals = true;
    } else if (!/\s/.test(character)) {
      afterEquals = false;
    }
  }
  return -1;
}

function findNextVueTag(
  source: string,
  start: number,
  skipInterpolations = false,
): VueTag | undefined {
  const marker = skipInterpolations ? /<|\{\{/g : /</g;
  // HTML requires the name directly after `<` or `</`, so `a < b` is text.
  const tagStart = /<(\/?)([a-z][\w:.-]*)/iy;
  marker.lastIndex = start;
  for (let found = marker.exec(source); found; found = marker.exec(source)) {
    const position = found.index;
    if (found[0] === "{{") {
      const close = source.indexOf("}}", position + 2);
      if (close >= 0) marker.lastIndex = close + 2;
      continue;
    }
    if (source.startsWith("<!--", position)) {
      const commentEnd = source.indexOf("-->", position + 4);
      if (commentEnd >= 0) marker.lastIndex = commentEnd + 3;
      continue;
    }

    tagStart.lastIndex = position;
    const match = tagStart.exec(source);
    if (!match) {
      continue;
    }

    const tagEnd = findTagEnd(source, tagStart.lastIndex);
    if (tagEnd < 0) {
      continue;
    }
    return {
      name: match[2]?.toLowerCase() ?? "",
      closing: Boolean(match[1]),
      selfClosing: /\/\s*$/.test(source.slice(position, tagEnd)),
      start: position,
      end: tagEnd + 1,
      attributes: source.slice(tagStart.lastIndex, tagEnd),
    };
  }
  return undefined;
}

function findVueBlockClose(source: string, block: VueTag): VueTag | undefined {
  const templateLanguage =
    block.name === "template" ? (attributeValue(block.attributes, "lang") ?? "html") : undefined;
  // Like Vue, parse only HTML templates as markup; every other block is raw text.
  if (templateLanguage?.toLowerCase() !== "html") {
    const closingTag = new RegExp(`</${block.name}(?=[\\s/>])`, "gi");
    closingTag.lastIndex = block.end;
    const match = closingTag.exec(source);
    return match ? findNextVueTag(source, match.index) : undefined;
  }

  let depth = 1;
  let tag = findNextVueTag(source, block.end, true);
  while (tag) {
    if (tag.name === block.name) {
      if (tag.closing) {
        depth -= 1;
        if (depth === 0) {
          return tag;
        }
      } else if (!tag.selfClosing) {
        depth += 1;
      }
    }
    tag = findNextVueTag(source, tag.end, true);
  }
  return undefined;
}

function attributeValue(attributes: string, name: string): string | undefined {
  const pattern = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const match of attributes.matchAll(pattern)) {
    if (match[1]?.toLowerCase() === name) {
      return match[2] ?? match[3] ?? match[4];
    }
  }
  return undefined;
}

function vueScriptLanguage(attributes: string): VueScriptLanguage {
  const value = (attributeValue(attributes, "lang") ?? "js").toLowerCase();
  if (value === "jsx" || value === "ts" || value === "tsx") {
    return value;
  }
  return value === "typescript" ? "ts" : "js";
}

function scanVueScripts(source: string): VueScriptScan {
  const blocks: VueScriptBlock[] = [];
  let unclosed: string | undefined;
  let tag = findNextVueTag(source, 0);
  while (tag) {
    let position = tag.end;
    if (!tag.closing) {
      const close = tag.selfClosing ? undefined : findVueBlockClose(source, tag);
      const isUnclosed = !tag.selfClosing && !close;
      if (isUnclosed) {
        unclosed ??= tag.name;
      }
      if (tag.name === "script") {
        const contentEnd = tag.selfClosing ? tag.end : (close?.start ?? source.length);
        const src = attributeValue(tag.attributes, "src");
        const generic = attributeValue(tag.attributes, "generic");
        blocks.push({
          source: source.slice(tag.end, contentEnd),
          language: vueScriptLanguage(tag.attributes),
          start: tag.end,
          tagStart: tag.start,
          ...(src ? { src } : {}),
          ...(generic?.includes("import")
            ? { generic: { source: generic, start: source.indexOf(generic, tag.start) } }
            : {}),
        });
        if (isUnclosed) {
          break;
        }
      }
      // After an unclosed block, keep looking for scripts instead of dropping the rest of the file.
      position = close?.end ?? tag.end;
    }
    tag = findNextVueTag(source, position);
  }
  return { blocks, ...(unclosed === undefined ? {} : { unclosed }) };
}

function lineAt(source: string, offset: number): number {
  return source.slice(0, offset).split("\n").length;
}

function createVueSourceExtractor(extractScript: ScriptExtractor) {
  return {
    supports(filePath: string) {
      const extension = extname(filePath).toLowerCase();
      return VUE_EXTENSIONS.some((supported) => supported === extension);
    },
    extract(source: string, filePath: string, includeLocations = false) {
      const { blocks, unclosed } = scanVueScripts(source);
      const extractAt = (
        script: string,
        language: VueScriptLanguage,
        start: number,
      ): ImportExtractionResult => {
        const extraction = extractScript(script, filePath, language, includeLocations);
        if (!includeLocations) return extraction;
        const offset = lineAt(source, start) - 1;
        return {
          ...extraction,
          imports: extraction.imports.map((reference) => {
            if (!reference.location) return reference;
            return {
              ...reference,
              location: { line: offset + reference.location.line },
            };
          }),
        };
      };
      const extractions = blocks.flatMap((block): ImportExtractionResult[] => {
        if (block.src !== undefined) {
          // Vue takes the script from `src` and ignores inline content.
          const reference: ImportReference = {
            specifier: block.src,
            kind: "import",
            typeOnly: false,
            ...(includeLocations ? { location: { line: lineAt(source, block.tagStart) } } : {}),
          };
          return [{ imports: [reference], warnings: [] }];
        }
        const script = extractAt(block.source, block.language, block.start);
        if (!block.generic) return [script];
        const { source: parameters, start } = block.generic;
        return [extractAt(`function generic<${parameters}>() {}`, "ts", start), script];
      });
      const imports = extractions.flatMap((extraction) => extraction.imports);
      const warnings = extractions.flatMap((extraction) => extraction.warnings);
      if (unclosed !== undefined) {
        warnings.push({
          code: "parse-error",
          file: filePath,
          message: `<${unclosed}> block has no closing tag`,
        });
      }
      warnings.sort((left, right) => {
        const codeOrder = compareStrings(left.code, right.code);
        return codeOrder !== 0 ? codeOrder : compareStrings(left.message, right.message);
      });
      return { imports, warnings };
    },
  };
}

export const vueSourceExtractorPlugin: SourceExtractorPlugin = {
  extensions: VUE_EXTENSIONS,
  create: createVueSourceExtractor,
};
