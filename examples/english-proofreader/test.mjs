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
  test(`rank near spellings without losing missing spaces in ${typst ? "Typst" : "Markdown"}`, async () => {
    const text = "Recite: When you recite something, you say it aloud aftere practising or memorizing it.\nWe can say the word Aftere several times while we practise the sounds in the classroom.\nWe went to the river and drank some watere from the bottle.\nI really want to thankyou for taking the time to walk me through all the details of this project.\n[[aftere]]";
    await self.onmessage({ data: { id: 2, text, typst } });
    assert.ifError(response.error);
    function correction(token) {
      const matches = response.issues.filter(i => i.from === text.indexOf(token) && text.slice(i.from, i.to) === token);
      assert.equal(matches.length, 1, token);
      return matches[0];
    }
    assert.equal(correction("aftere").choices[0], "after");
    assert.match(correction("aftere").message, /\bafter\b/);
    assert.doesNotMatch(correction("aftere").message, /aft ere/);
    assert.equal(correction("Aftere").choices[0], "After");
    assert.equal(correction("watere").choices[0], "water");
    assert.equal(correction("thankyou").choices[0], "thank you");
    assert.ok(!response.issues.some(i => i.from === text.lastIndexOf("aftere")));
  });
  test(`UTF-16 ranges and wiki destinations in ${typst ? "Typst" : "Markdown"}`, async () => {
    const text = "😀\nShe ate a apple.\n[[She ate a apple]]\n![[She ate a apple#Heading|fruit]]\nShe ate a apple.";
    await self.onmessage({ data: { id: 1, text, typst } });
    assert.ifError(response.error);
    const articles = response.issues.filter(issue => issue.choices.includes("an"));
    assert.deepEqual(articles.map(issue => [issue.from, text.slice(issue.from, issue.to)]),
      [[text.indexOf("a apple"), "a"], [text.lastIndexOf("a apple"), "a"]]);
  });
}
