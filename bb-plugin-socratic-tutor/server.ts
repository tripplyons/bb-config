import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(bb: BbPluginApi) {
  bb.agents.configure(() => ({
    tools: [],
    skills: ["socratic-tutor"],
    instructions: "For explicit requests to teach, quiz, or drill a topic, read the socratic-tutor skill. Use its native tutor cards and inline-vis experiments. Answer one-off questions normally.",
  }));
}
