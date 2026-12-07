# @askaldus/cli

`aldus` lets you work on your [Aldus](https://askaldus.com) books in a folder on
your computer. Edit the files, see the laid-out pages right away, send your changes
back to Aldus, and have Aldus make the print file, ebook and cover.

It works well with Claude Code and Codex: `aldus init` leaves working rules for
them in the book's folder.

## Install

Node 20 or later. Run it without installing:

```sh
npx @askaldus/cli --help
```

Or install the `aldus` command:

```sh
npm install -g @askaldus/cli
```

## Sign in

```sh
aldus login
```

Your browser opens to sign in to Aldus. On a computer without a browser, use
`aldus login --device`: it shows a link and a code to type on any device.
`aldus whoami` shows who is signed in, and `aldus logout` signs you out.

In CI, set `ALDUS_TOKEN` instead of signing in.

## Work on a book

```sh
aldus init <book id> --dir my-book   # make a local copy of the book
cd my-book
aldus pull                           # bring in the latest version
aldus pages build                    # lay out the pages here, at no cost and with no sign-in
aldus look 12                        # see page 12 and any problems
aldus status                         # what isn't sent to Aldus yet
aldus push -m "Tightened chapter 3"  # send your changes, all at once
```

The book's id is in its address in Aldus: `https://askaldus.com/books/<book id>`.

### Which designs build here

`aldus pages build` lays out a design that holds its own pages. A book built
page by page (a picture book, a colouring or activity book) keeps them in
`design/interior.json` in one of two shapes, and you can write either yourself
and push it; Aldus does not need to lay anything out first:

- a whole Matenadar document:
  `{ "matenadar": "1", "meta": { … }, "design": { … }, "content": [ …pages… ] }`
- a design whose first kept edit sets every page:
  `{ "design": { … }, "edits": [ { "op": "set", "at": "", "path": "/content", "value": [ …pages… ] }, …later edits… ] }`

The second shape leaves the title, author, language and page size to the book.
`aldus pull` brings those settings, and every master that names no size takes
the book's trim (and Aldus's usual margins when it names none). In a folder
without the settings, give the trim yourself: `aldus pages build --trim 8.5x11`
(width x height, in inches). Edits kept after the first are replayed over the
pages; one that no longer fits is left out and counted (`skippedEdits`).

The pages of a book written in chapters (most prose books) are laid out by
Aldus from its chapters: push, then lay the pages out in Aldus's Pages room. It
is free and uses no AI.

### Typefaces

Aldus draws a book's pages with the open typefaces of its type library, and
`aldus pages build` draws them with the same files: it fetches the ones a
design names from their makers' public repositories (no sign-in), checks each
file against the hash Aldus pins, and keeps it in `~/.aldus/cache`.

Two kinds of typefaces have no public source: the few families Aldus keeps for
older books (Lato, Vollkorn and others), and the fonts you added yourself in
Aldus (Settings → Fonts). When you are signed in (`aldus login`), the build
asks Aldus for those first, checks each file's hash and keeps it on this
computer for that book (`.aldus/fonts.json` names them), so its later builds
need no sign-in. `aldus pull` also puts your fonts in Aldus in the folder's
`fonts/`. Without a sign-in, a font of your own goes in the book folder's
`fonts/` (or name its folder with `--font-dir`).

A build sets the pages with the faces Aldus's own layout is given, in the same
order, so the same design is set the same way here and in Aldus:

1. Aldus's type library first. A family it has is always drawn with its own
   faces: a font file of the same family in the folder is left out, and the
   build says so.
2. The book folder's own font files, for that book only. They are never kept
   where another book's build would read them.
3. Your fonts in Aldus.

The build names where each typeface came from (`Typefaces:` in its answer,
`fontSources` in `--json`), and says when one is set from a file only this
folder has, which Aldus's own layout doesn't have until you add it in Aldus.

When a typeface can't be drawn here (the computer is offline, the name matches
nothing, or Aldus has it and nobody is signed in), the pages are still laid out
and the build says so once, in plain words and in `--json` (`fontNote`,
`standIns`): those pages show a stand-in, and the note says what would draw the
real typeface. `fontsFetched` names the families fetched for the build, and
`fontsFromAldus` those of them that came from Aldus.

A push sends everything together or nothing. If the book points to a picture
that isn't in the folder, nothing is sent until it's there, so Aldus never shows
a broken book. What Aldus changed meanwhile (the book's settings, pages its
layout made) comes in right after the push, so the copy is Aldus's latest;
only when that can't be done does the push say to pull.

## Make the book's files

```sh
aldus files make                  # print file, ebook and cover
aldus files make --format ebook   # just one
```

It waits until Aldus has made them and prints their links.

## Let Aldus use this computer for heavy work

```sh
aldus runner            # start; leave it running, stop it with Ctrl-C
aldus runner --status   # is one running on this computer, since when, how many calls
aldus runner --stop     # stop it from another terminal
```

Aldus's heavy work (laying out a book's pages, drawing its page and cover
pictures, making the print file, checking a PDF) normally runs on a small
machine in Aldus's cloud. While `aldus runner` is running, Aldus gives each
piece of that work to whichever finishes it sooner. Your computer works
faster, so looks at pages, cover pictures and small layouts take seconds on
it. It sends slower, so a layout or a print file with large results (a picture
book's print file is hundreds of megabytes) stays on Aldus's own machine when
sending them from your computer would take longer. Aldus chooses by itself.

The runner needs you to be signed in (`aldus login`). An assistant working
without you can't sign in, and doesn't need to: without the runner, Aldus's
own machine does all of the work.

It runs the same program Aldus's own machine runs, downloaded from Aldus and
checked against its hash, as a separate process that listens only on your
computer. Nothing is uploaded except the results of the work Aldus asked for
(page pictures, the print file); your sign-in is never given to that program.
The book's files it needs are read from this computer when `aldus pull` or
`aldus push` has already put them here, and downloaded once otherwise, into
`~/.aldus/cache/files` (kept under 8 GB).

When the runner is stopped, away, or can't do a piece of work, Aldus's own
machine does it, so nothing depends on it. It stops by itself after an hour
with no work. `--quiet` prints only problems, `--json` prints one JSON object
per line, and `--once` leaves at the first moment there is no work.

The runner needs two packages that npm installs with the tool where your
computer supports them (`sharp` and `@resvg/resvg-js`). If they are missing,
the runner says so and leaves the work to Aldus's own machine; installing with
`npm i -g @askaldus/cli`, or running `npx -y @askaldus/cli@latest runner`,
brings them.

Every command takes `--json` for scripts and assistants.

## License

MIT. The source is at [github.com/lvnr/aldus-cli](https://github.com/lvnr/aldus-cli).
