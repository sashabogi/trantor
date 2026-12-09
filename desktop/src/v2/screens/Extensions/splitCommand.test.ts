import { describe, expect, it } from "vitest";
import { splitCommand } from "./splitCommand";

describe("splitCommand", () => {
  it.each([
    [" /bin/echo hello\tworld ", ["/bin/echo", "hello", "world"]],
    ['node "my file.js"', ["node", "my file.js"]],
    ["node 'my file.js'", ["node", "my file.js"]],
    [String.raw`node my\ file.js`, ["node", "my file.js"]],
    [`echo a"b c"d '' ""`, ["echo", "ab cd", "", ""]],
    [String.raw`echo "a\"b" 'a\b' "a\b"`, ["echo", 'a"b', "a\\b", "a\\b"]],
    ['echo "$HOME" $(pwd)', ["echo", "$HOME", "$(pwd)"]],
  ])("preserves argument boundaries for %s", (input, expected) => {
    expect(splitCommand(input)).toEqual(expected);
  });
  it.each(["", "  ", '"" arg', "node 'open", 'node "open', "node trailing\\"])("rejects incomplete command %s", input => {
    expect(() => splitCommand(input)).toThrow();
  });
});
