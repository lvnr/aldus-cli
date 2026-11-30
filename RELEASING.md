# Releasing @askaldus/cli

1. Bump `version` in `package.json` and `CLI_VERSION` in `src/version.ts` (a
   test checks they match).
2. Merge to `main`.

`.github/workflows/publish.yml` runs on every push to `main`. It typechecks,
tests and builds the package, and publishes it with provenance
(`npm publish --provenance --access public`) only when that version isn't on
npm yet. A push that doesn't bump the version publishes nothing.

Publishing uses npm trusted publishing (OIDC), not a token: on npmjs.com the
`@askaldus/cli` package trusts GitHub Actions in repository `lvnr/aldus-cli`,
workflow file `publish.yml`. There is no `NPM_TOKEN` secret.

`src/type-library.ts` lists Aldus's type library (each face's SHA-256 and its
public source), so `aldus pages build` draws the same files. When the platform's
library changes (`machine/fonts.json`), write it again from a platform checkout
and release: `node scripts/type-library.mjs ../platform`.

To publish by hand: Actions → "Publish @askaldus/cli" → Run workflow.

This repository is public, so its Actions minutes are free. Until 28 Nov 2026
the CLI lived in the private Aldus platform repository (`packages/aldus-cli`);
versions up to 0.2.1 came from there.
