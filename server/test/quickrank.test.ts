import { test } from "node:test";
import assert from "node:assert/strict";
import { answer, placeBefore, probe, questionsLeft, startSearch, tierChoices, undo } from "../../web/src/quickRank.js";

const TIERS = ["s", "a", "b", "c", "f"];

/** Runs a search where the new game's true rank is `trueIndex`, counting questions. */
function place(n: number, trueIndex: number): { at: number; asked: number } {
  let s = startSearch(n);
  let asked = 0;
  for (let mid = probe(s); mid !== null; mid = probe(s)) {
    asked++;
    s = answer(s, trueIndex <= mid);
  }
  return { at: s.lo, asked };
}

test("this-or-that finds every spot in at most ceil(log2(n + 1)) questions", () => {
  for (const n of [0, 1, 2, 7, 118]) {
    const limit = Math.ceil(Math.log2(n + 1));
    for (let t = 0; t <= n; t++) {
      const r = place(n, t);
      assert.equal(r.at, t, `n=${n} t=${t}`);
      assert.ok(r.asked <= limit, `n=${n} t=${t} asked ${r.asked}`);
    }
  }
  assert.equal(questionsLeft(startSearch(118)), 7);
  assert.equal(questionsLeft(startSearch(0)), 0);
});

test("this-or-that: Back undoes one answer at a time", () => {
  const s0 = startSearch(10);
  const s2 = answer(answer(s0, true), false);
  assert.deepEqual(undo(undo(s2)), s0);
  assert.deepEqual(undo(s0), s0);
});

test("tier choices: inside a tier none, between tiers both (and any empty ones), past the ends up to S or down to F", () => {
  const ranked = [10, 11, 12, 13, 14];
  const tiers = ["s", "s", "a", "c", "c"];
  assert.deepEqual(tierChoices(tiers, 1, TIERS), ["s"]);
  assert.deepEqual(tierChoices(tiers, 2, TIERS), ["s", "a"]);
  assert.deepEqual(tierChoices(tiers, 3, TIERS), ["a", "b", "c"], "B is empty but sits between");
  assert.deepEqual(tierChoices(tiers, 0, TIERS), ["s"]);
  assert.deepEqual(tierChoices(tiers, 5, TIERS), ["c", "f"]);
  assert.deepEqual(tierChoices(["b"], 0, TIERS), ["s", "a", "b"]);
  assert.deepEqual(tierChoices([], 0, TIERS), TIERS);

  assert.equal(placeBefore(ranked, tiers, 1, "s"), 11, "inside S, before the next S game");
  assert.equal(placeBefore(ranked, tiers, 2, "s"), null, "end of S");
  assert.equal(placeBefore(ranked, tiers, 2, "a"), 12, "front of A");
  assert.equal(placeBefore(ranked, tiers, 3, "b"), null);
  assert.equal(placeBefore(ranked, tiers, 5, "f"), null);
});
