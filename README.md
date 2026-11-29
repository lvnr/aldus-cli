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
aldus pages build                    # lay out the pages here, at no cost (whole page designs)
aldus look 12                        # see page 12 and any problems
aldus status                         # what isn't sent to Aldus yet
aldus push -m "Tightened chapter 3"  # send your changes, all at once
```

The book's id is in its address in Aldus: `https://askaldus.com/books/<book id>`.

A book whose design Aldus sets with its chapters (most prose books) is laid out
in Aldus instead: push, then lay the pages out in Aldus's Pages room. It is free
and uses no AI.

A push sends everything together or nothing. If the book points to a picture
that isn't in the folder, nothing is sent until it's there, so Aldus never shows
a broken book.

## Make the book's files

```sh
aldus files make                  # print file, ebook and cover
aldus files make --format ebook   # just one
```

It waits until Aldus has made them and prints their links.

Every command takes `--json` for scripts and assistants.

## License

MIT. The source is at [github.com/lvnr/aldus-cli](https://github.com/lvnr/aldus-cli).
