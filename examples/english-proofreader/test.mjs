import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Run after build.py. Exercise the actual worker with the pinned Harper engine.
const built = new URL("./dist/english-proofreader/", import.meta.url);
let response;
globalThis.self = { postMessage: message => { response = message; } };
await import("./src/check-worker.js");
await self.onmessage({ data: {
  moduleUrl: new URL("harper.js", built).href,
  binary: await readFile(new URL("engine.txt", built), "utf8")
} });

for (const typst of [false, true]) {
  test(`UTF-16 ranges and wiki destinations in ${typst ? "Typst" : "Markdown"}`, async () => {
    const text = "😀\nShe ate a apple.\n[[She ate a apple]]\n![[She ate a apple#Heading|fruit]]\nShe ate a apple.";
    await self.onmessage({ data: { id: 1, text, typst } });
    assert.ifError(response.error);
    const articles = response.issues.filter(issue => issue.choices.includes("an"));
    assert.deepEqual(articles.map(issue => [issue.from, text.slice(issue.from, issue.to)]),
      [[text.indexOf("a apple"), "a"], [text.lastIndexOf("a apple"), "a"]]);
  });
}
