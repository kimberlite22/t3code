import { describe, expect, it } from "@effect/vitest";

import { preserveUnchangedJsonKeys } from "./i18n-generate.ts";

describe("preserveUnchangedJsonKeys", () => {
  it("keeps compact formatting of unchanged keys while applying changed, added, and removed keys", () => {
    const before = [
      "{",
      '  "keep-compact": ["Thread on ", ["machine"]],',
      '  "keep-escaped": "Say \\"hello\\" [now]",',
      '  "change-me": "Old text",',
      '  "remove-me": "Gone"',
      "}",
      "",
    ].join("\n");

    const after = [
      "{",
      '  "keep-compact": [',
      '    "Thread on ",',
      "    [",
      '      "machine"',
      "    ]",
      "  ],",
      '  "keep-escaped": "Say \\"hello\\" [now]",',
      '  "change-me": "New text",',
      '  "added-key": "Added"',
      "}",
      "",
    ].join("\n");

    expect(preserveUnchangedJsonKeys(before, after)).toBe(
      [
        "{",
        '  "keep-compact": ["Thread on ", ["machine"]],',
        '  "keep-escaped": "Say \\"hello\\" [now]",',
        '  "change-me": "New text",',
        '  "added-key": "Added"',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("falls back to generated output when input is not a JSON object", () => {
    expect(preserveUnchangedJsonKeys("not json", '{\n  "a": "b"\n}\n')).toBe('{\n  "a": "b"\n}\n');
  });
});
