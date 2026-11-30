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

1. Start \`aldus runner\` in the background once (\`npx -y @askaldus/cli@latest runner\`).
   While it runs, Aldus gives this computer the heavy work it finishes sooner:
   looks at pages, cover pictures and small layouts take seconds here. Work with
   large results (a picture book's print file is hundreds of megabytes) stays on
   Aldus's own machine when sending them from here would take longer. Aldus
   chooses by itself, so nothing changes in how you work. The runner needs no
   attention and stops itself after an hour idle; \`aldus runner --status\` and
   \`aldus runner --stop\` are there if you need them. If it says you are not
   signed in, carry on without it: sign-in needs the author's click.
2. \`aldus pull\` so you edit the latest version.
3. Edit the files here.
4. Check the pages: \`aldus pages build\`, then \`aldus look\` (or \`aldus look <page>\`)
   and look at the pictures it names. Fix what looks wrong and build again.
   - A book whose pages you build one by one keeps every page in
     \`design/interior.json\`, either as a complete Matenadar document or as a design
     whose first kept edit sets the whole \`/content\`. Its pictures sit at the paths
     the pages name. It builds here as it is.
   - A book written in chapters is laid out by Aldus from its chapters:
     \`aldus pages build\` says so. Push, then have Aldus lay the pages out (the
     connector's lay_out_pages) and look at them with look_at_pages.
   - The build fetches the typefaces of Aldus's type library by itself and,
     signed in, the author's own fonts from Aldus. When it says the pages use a
     stand-in for a typeface, do what its note says, or judge the type on the
     pages Aldus lays out, not on this preview.
5. Send the work to Aldus with \`aldus push -m "<what changed>"\`. Push after each
   finished piece of work, not only at the end. Pushed pictures are the book's for
   its pages: they need no other registration.
6. Lay the pages out in Aldus (lay_out_pages) when a version is worth recording,
   not after every small change. Never add a stand-in chapter to get pages, and
   never upload a finished print file in place of the pages.
7. To make the print, ebook and cover files, run \`aldus files make\` after pushing.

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
