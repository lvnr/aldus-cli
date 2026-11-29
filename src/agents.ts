import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { BookLinks } from "./api.js";

/** The no-leak rule, word for word as the founder set it. */
export const NO_LEAK_RULE =
  "Keep Aldus's workings out of the conversation. In anything the author reads, never name Aldus's tools or tool calls, procedures, internal steps, commands, file names or paths (in Aldus or in the local book folder), or how the platform works. Say what changed for the book in plain words and point to where they can see it: a link to the book's room in Aldus (for example https://askaldus.com/books/<book id>/pages) or one of Aldus's views shown in the conversation. Give technical detail only when the author asks for it.";

/** `AGENTS.md` for a local book folder: the working rules for Claude Code, Codex or any assistant. */
export function agentsMarkdown(input: { bookId: string; title?: string | null; links: BookLinks }): string {
  const { links } = input;
  const name = input.title?.trim() ? `"${input.title.trim()}"` : `book ${input.bookId}`;
  return `# Working on ${name} with Aldus

This folder is a local copy of an Aldus book (id \`${input.bookId}\`). Aldus keeps the
book; this copy is where you edit it. The \`aldus\` command (\`npx @askaldus/cli\`)
moves changes between the two.

## Talking with the author

${NO_LEAK_RULE}

The book's rooms in Aldus:

- Overview: ${links.book}
- Write: ${links.write}
- Pages: ${links.pages}
- Pictures: ${links.pictures}
- Cover: ${links.cover}
- Listing: ${links.listing}
- Package: ${links.publish}

## How to work

1. Start with \`aldus pull\` so you edit the latest version.
2. Edit the files here.
3. Check the pages: \`aldus pages build\`, then \`aldus look\` (or \`aldus look <page>\`)
   and look at the pictures it names. Fix what looks wrong and build again. When the
   book's design is one Aldus sets with the chapters, \`aldus pages build\` says so:
   push, have Aldus lay the pages out (the connector's lay_out_pages), and look at
   them with look_at_pages.
4. Send the work to Aldus with \`aldus push -m "<what changed>"\`. Push after each
   finished piece of work, not only at the end.
5. To make the print, ebook and cover files, run \`aldus files make\` after pushing.

## Before you finish

- Run \`aldus push\`, then \`aldus status --check-clean\`. It must pass.
- Never leave the book half-sent: every file the book's pages or chapters point
  to must reach Aldus with them, so the author never sees a broken book. If a push
  is refused, fix what it names and push again.
- If a push says Aldus has a newer version, run \`aldus pull\`, keep both sets of
  changes, and push again.

Add \`--json\` to any command for answers you can read reliably.

\`AGENTS.md\`, \`CLAUDE.md\` and \`.aldus/\` stay in this folder and are never sent to Aldus.
`;
}

export const CLAUDE_MARKDOWN = "@AGENTS.md\n";

/** Writes `AGENTS.md` and `CLAUDE.md` into the book folder. */
export async function writeAgentFiles(
  dir: string,
  input: { bookId: string; title?: string | null; links: BookLinks },
): Promise<string[]> {
  await writeFile(path.join(dir, "AGENTS.md"), agentsMarkdown(input), "utf8");
  await writeFile(path.join(dir, "CLAUDE.md"), CLAUDE_MARKDOWN, "utf8");
  return ["AGENTS.md", "CLAUDE.md"];
}
