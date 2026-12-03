import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { aiSentenceOptions, sentenceOptions } from "./src/sentence.js";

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

test("sentence previews are distinct, explain their edits and respect protected targets", () => {
  const text = "I am writing in order to explain the change.";
  assert.deepEqual(sentenceOptions(text, 19, [], true).map(o => o.text), [
    "I am writing to explain the change.", "I'm writing in order to explain the change."
  ]);
  assert.deepEqual(sentenceOptions(text, 19, [], false), []);
  assert.deepEqual(sentenceOptions("Yes, I am.", 0, [], true), []);
  const issue = { from: 16, to: 17, choices: ["an"], message: "Use an before a vowel sound." };
  assert.deepEqual(sentenceOptions("She ate a apple.", 8, [issue], true), [
    { label: "Grammar & spelling", text: "She ate an apple.", reason: issue.message }
  ]);
});

test("a cloud alias is rejected before the selection is sent", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ remote_model: "gemma4", remote_host: "https://ollama.com" }));
  await assert.rejects(aiSentenceOptions("A private sentence.", new AbortController().signal), /local Gemma/);
  assert.deepEqual(fetch.mock.calls.map(c => JSON.parse(c.arguments[1].body)), [{ model: "gemma4:latest" }]);
});
