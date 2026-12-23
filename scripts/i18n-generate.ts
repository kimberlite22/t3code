#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect, t3code/no-global-process-runtime -- Standalone CLI wrapper around gt generate.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

interface JsonEntry {
  readonly key: string;
  readonly rawEntry: string;
  readonly value: unknown;
}

function skipWhitespace(text: string, index: number): number {
  let pos = index;
  while (pos < text.length && /\s/.test(text[pos]!)) pos++;
  return pos;
}

function scanJsonString(text: string, start: number): number {
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === '"') return pos + 1;
    pos++;
  }
  throw new Error("Unterminated JSON string");
}

function scanJsonValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return scanJsonString(text, start);
  if (first === "[" || first === "{") {
    let depth = 0;
    let pos = start;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === '"') {
        pos = scanJsonString(text, pos);
        continue;
      }
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) return pos + 1;
      }
      pos++;
    }
    throw new Error("Unterminated JSON container");
  }
  let pos = start;
  while (pos < text.length && !/[\s,}\]]/.test(text[pos]!)) pos++;
  return pos;
}

function parseTopLevelObject(text: string): ReadonlyArray<JsonEntry> | null {
  try {
    let pos = skipWhitespace(text, 0);
    if (text[pos] !== "{") return null;
    pos = skipWhitespace(text, pos + 1);
    const entries: Array<JsonEntry> = [];
    while (pos < text.length && text[pos] !== "}") {
      const entryStart = pos;
      if (text[pos] !== '"') return null;
      const keyEnd = scanJsonString(text, pos);
      const key = JSON.parse(text.slice(pos, keyEnd)) as string;
      pos = skipWhitespace(text, keyEnd);
      if (text[pos] !== ":") return null;
      pos = skipWhitespace(text, pos + 1);
      const valueStart = pos;
      const valueEnd = scanJsonValue(text, valueStart);
      const rawEntry = text.slice(entryStart, valueEnd);
      const value = JSON.parse(text.slice(valueStart, valueEnd)) as unknown;
      entries.push({ key, rawEntry, value });
      pos = skipWhitespace(text, valueEnd);
      if (text[pos] === ",") {
        pos = skipWhitespace(text, pos + 1);
      } else if (text[pos] !== "}") {
        return null;
      }
    }
    if (text[pos] !== "}") return null;
    return entries;
  } catch {
    return null;
  }
}

/**
 * Keeps the exact committed JSON representation of every unchanged key after `gt generate`,
 * limiting diffs to added, removed, or actually modified message entries.
 */
export function preserveUnchangedJsonKeys(beforeText: string, afterText: string): string {
  const beforeEntries = parseTopLevelObject(beforeText);
  const afterEntries = parseTopLevelObject(afterText);
  if (beforeEntries === null || afterEntries === null) return afterText;

  const beforeByKey = new Map(beforeEntries.map((entry) => [entry.key, entry]));
  const eol = beforeText.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = beforeText.endsWith("\n") ? eol : "";

  if (afterEntries.length === 0) return `{}${trailingNewline}`;

  const rendered = afterEntries.map((entry) => {
    const previous = beforeByKey.get(entry.key);
    const raw =
      previous !== undefined && NodeUtil.isDeepStrictEqual(previous.value, entry.value)
        ? previous.rawEntry
        : entry.rawEntry;
    return `  ${raw}`;
  });
  return `{${eol}${rendered.join(`,${eol}`)}${eol}}${trailingNewline}`;
}

if (import.meta.main) {
  const cwd = process.cwd();
  const translationsDir = NodePath.join(cwd, "src", "i18n", "translations");
  const beforeFiles = new Map<string, string>();
  if (NodeFS.existsSync(translationsDir)) {
    for (const name of NodeFS.readdirSync(translationsDir)) {
      if (!name.endsWith(".json")) continue;
      const fullPath = NodePath.join(translationsDir, name);
      beforeFiles.set(fullPath, NodeFS.readFileSync(fullPath, "utf8"));
    }
  }

  const gtCli = NodePath.join(cwd, "node_modules", "gt", "bin", "main.js");
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [gtCli, "generate", ...process.argv.slice(2)],
    { cwd, stdio: "inherit" },
  );
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }

  for (const [fullPath, beforeText] of beforeFiles) {
    if (!NodeFS.existsSync(fullPath)) continue;
    const afterText = NodeFS.readFileSync(fullPath, "utf8");
    const preserved = preserveUnchangedJsonKeys(beforeText, afterText);
    if (preserved !== afterText) {
      NodeFS.writeFileSync(fullPath, preserved, "utf8");
    }
  }
}
