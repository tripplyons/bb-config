import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLesson, threadComposer } from "./lesson.ts";

const skill = readFileSync("skills/socratic-tutor/SKILL.md", "utf8");
const example = skill.split("```tutor\n")[1].split("```")[0];
const data = JSON.parse(example);

test("the worked example renders and distinguishes untested from zero", () => {
  assert.equal(parseLesson(example)?.skills[0].level, null);
  assert.equal(parseLesson(example.replace("null", "0"))?.skills[0].level, 0);
});
test("invalid input falls back to source", () => {
  for (const code of ["{", example.replace("null", "6"), example.replace("Capacity", "Removal order"),
    JSON.stringify({...data, focus:"unknown"}), JSON.stringify({...data, choices:["A"]}),
    JSON.stringify({...data, phase:"Summary"})]) assert.equal(parseLesson(code), undefined);
});
test("summary needs no question", () => {
  assert.ok(parseLesson(JSON.stringify({topic:data.topic, skills:data.skills, phase:"Summary"})));
});
test("never use a different thread or queued message editor", () => {
  const composers = [{scope:{kind:"thread",threadId:"a"}},{scope:{kind:"queued-message",threadId:"b"}}];
  assert.equal(threadComposer(composers,"b"), undefined);
  assert.equal(threadComposer(composers,"a"), composers[0]);
});
