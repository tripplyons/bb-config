import { z } from "zod";

const label = z.string().trim().min(1).max(120);
const paragraph = z.string().trim().min(1).max(1200);
const skill = z.object({
  name: label,
  level: z.number().int().min(0).max(5).nullable(),
  evidence: paragraph.optional(),
  due: z.boolean().optional(),
});
const lesson = z.strictObject({
  topic: label,
  phase: z.enum(["Diagnostic", "Practice", "Review", "Assessment", "Summary"]),
  skills: z.array(skill).min(1).max(10),
  focus: label.optional(),
  question: paragraph.optional(),
  choices: z.array(label).min(2).max(6).optional(),
  hints: z.array(paragraph).min(1).max(3).optional(),
}).refine(({ phase, question, choices, hints }) =>
  phase === "Summary" ? !question && !choices && !hints : !!question
).refine(({ skills, focus }) =>
  new Set(skills.map(s => s.name)).size === skills.length &&
  (!focus || skills.some(s => s.name === focus))
);

export function parseLesson(code: string) {
  if (code.length > 24000) return;
  try {
    return lesson.safeParse(JSON.parse(code)).data;
  } catch {
    return;
  }
}

export function threadComposer<T extends { scope: { kind: string; threadId?: string } }>(
  composers: readonly T[], threadId: string,
) {
  return composers.find(c => c.scope.kind === "thread" && c.scope.threadId === threadId);
}
