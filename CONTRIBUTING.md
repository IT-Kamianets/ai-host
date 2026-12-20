# Contributing

## Local setup

Node.js 24 or newer:

```shell
npm install
npm test     # builds and runs the tests
```

## From pull request to release

Every change reaches npm the same way, as in the framework packages (`WebArtWork/ngx-packages`). People who use
ai-host find each change in `CHANGELOG.md` and in its GitHub release, with a link to the pull request.

1. **Branch** from `master` (`fix/<topic>`, `feat/<topic>`, `docs/<topic>`, `chore/<topic>`).
2. **Change and test:** `npm test`. Add tests next to the code.
3. **Add a changeset:** `npm run changeset`, pick `patch` (fix) or `minor` (feature), write one or two sentences
   for the apps and servers that use the host, and commit the file in `.changeset/` with the change. Without a terminal, write
   it by hand as `.changeset/<topic>.md`:

   ```md
   ---
   '@wawjs/ai-host': patch
   ---

   A short, plain sentence for apps and servers that use the host.
   ```

   `src/`, `electron/dist/`, `server/`, `package.json`, `README.md`, `AI.md`, `BREAKING.md` and `LICENSE` ship in the package, so a
   change to them needs a changeset. A change that ships nothing for users (a dev dependency, a script) gets an
   empty one: `npx changeset --empty`. CI, tests and repository docs need none.
4. **Open the pull request** and fill in the template. The title is a conventional commit (`fix: ...`).
5. **CI** builds, runs the tests, checks that a changeset is there and shows it in the run summary, and lists the
   files the release would publish. pkg.pr.new publishes a preview build you can try with
   `npm install https://pkg.pr.new/IT-Kamianets/ai-host/@wawjs/ai-host@<commit>`.
6. **Review and merge** (squash). The changesets wait on `master`.
7. **Release pull request.** The Release workflow opens or updates "chore(release): publish": it bumps the version
   and writes `CHANGELOG.md`, every entry with its pull request link and author.
8. **Release.** Merging the release pull request publishes to npm (`scripts/release.mjs`: trusted publishing over
   OIDC with provenance, no npm token in the repository), tags `@wawjs/ai-host@<version>` and creates the GitHub
   release.

Nobody publishes, tags or creates a GitHub release by hand. `npm run release:dry-run` shows what would ship.

## Dependencies

Our own `@wawjs/*` packages are `dependencies` at exact versions, so installing this package installs exactly them
(owner decision 2026-12-20: never `^`, `~` or `||`; `.npmrc` has `save-exact=true`).
Framework and host libraries (`@capacitor/core`) are `peerDependencies` with a caret range of the supported
major; never `>=` without an upper bound. Raise an exact version with `npm install @wawjs/<package>@<version>` in a
pull request with a changeset, after npm serves it.
