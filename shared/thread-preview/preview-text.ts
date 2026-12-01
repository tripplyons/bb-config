// Turns markdown from an assistant reply or a reasoning summary into the plain
// text a thread card or sidebar row shows. Shared by bb-plugin-thread-graph and
// bb-plugin-auto-sidebar.

/** Marks a line break that survives whitespace collapsing. */
const LINE_BREAK = "\u0000";

/**
 * Plain text for a card preview. The server cuts previews at a character limit, so markers can
 * be unclosed. Emphasis markers inside words, such as snake_case, stay.
 *
 * Reasoning summaries are a series of bold headings. Each one that starts a line, or that
 * directly follows another bold phrase (opencode joins GPT summary parts with no separator, as
 * in `**A****B**`), starts a new preview line. All other whitespace collapses to one space.
 */
export function plainPreviewText(markdown: string): string {
  return markdown
    // bb message directives, such as ::browser-preview{...}, are not prose.
    .replace(/^\s*::[a-z][\w-]*(?:\{[^}\n]*\})?\s*$/gim, "")
    .replace(/^\s*```.*$/gm, "")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    // Line-based rules are done, so the breaks before bold phrases can now be marked.
    .replace(/(?<=\S)\*\*\*\*(?=\S)/g, `**${LINE_BREAK}**`)
    .replace(/\s*\n[ \t]*(?=\*\*\S)/g, LINE_BREAK)
    .replace(/!?\[([^\]]*)\]\([^)]*\)?/g, "$1")
    .replace(/`+/g, "")
    .replace(/~~/g, "")
    .replace(/(?<![\p{L}\p{N}])[*_]+(?=\S)|(?<=\S)[*_]+(?![\p{L}\p{N}])/gu, "")
    .replace(/\s+/g, " ")
    .replace(/ ?\u0000[ \u0000]*/g, "\n")
    .trim();
}
