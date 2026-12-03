// Run with `node --test src/engine/watch.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectPaths,
  dropIgnored,
  isIgnoredPath,
  normalizeEventPath,
  parseCheckIgnore,
  signalPaths,
} from "./watch.ts";

test("normalizeEventPath makes absolute paths root-relative", () => {
  assert.equal(normalizeEventPath("/r/w", "/r/w/src/a.ts"), "src/a.ts");
  assert.equal(normalizeEventPath("/r/w/", "/r/w/a.ts"), "a.ts");
});

test("normalizeEventPath keeps relative paths and cleans dots", () => {
  assert.equal(normalizeEventPath("/r/w", "src//./a.ts"), "src/a.ts");
});

test("normalizeEventPath rejects the root, outside paths and traversal", () => {
  assert.equal(normalizeEventPath("/r/w", "/r/w"), null);
  assert.equal(normalizeEventPath("/r/w", "/r/other/a.ts"), null);
  assert.equal(normalizeEventPath("/r/w", "/r/wx/a.ts"), null);
  assert.equal(normalizeEventPath("/r/w", "../a.ts"), null);
});

test("normalizeEventPath handles Windows paths", () => {
  assert.equal(normalizeEventPath("C:\\w", "c:\\w\\src\\a.ts"), "src/a.ts");
});

test("isIgnoredPath matches ignored directory names at any depth", () => {
  assert.equal(isIgnoredPath(".git/index"), true);
  assert.equal(isIgnoredPath("pkg/node_modules/x/y.js"), true);
  assert.equal(isIgnoredPath("dist"), true);
  assert.equal(isIgnoredPath("src/build/out.js"), true);
  assert.equal(isIgnoredPath("src/builder.ts"), false);
  assert.equal(isIgnoredPath(".gitignore"), false);
});

test("collectPaths normalizes, filters, de-duplicates and sorts", () => {
  const out = collectPaths("/r/w", [
    { path: "/r/w/b.ts" },
    { path: "/r/w/a.ts" },
    { path: "/r/w/b.ts" },
    { path: "/r/w/.git/HEAD" },
    { path: "/r/w/node_modules/x/i.js" },
    { path: "/elsewhere/c.ts" },
  ]);
  assert.deepEqual(out, ["a.ts", "b.ts"]);
});

test("parseCheckIgnore and dropIgnored remove ignored paths", () => {
  const ignored = parseCheckIgnore("tmp/x.log\0out.txt\0");
  assert.deepEqual([...ignored].sort(), ["out.txt", "tmp/x.log"]);
  assert.deepEqual(dropIgnored(["a.ts", "out.txt", "tmp/x.log"], ignored), ["a.ts"]);
  assert.equal(parseCheckIgnore("").size, 0);
});

test("signalPaths returns an empty list above the cap", () => {
  const few = Array.from({ length: 50 }, (_, i) => `f${i}`);
  assert.deepEqual(signalPaths(few), few);
  assert.deepEqual(signalPaths([...few, "extra"]), []);
});
