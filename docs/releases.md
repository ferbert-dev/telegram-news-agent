# Releasing

Production is deployed by a tag, never by a merge.

## Why the split

Merging to `main` used to ship straight to production. There was no file filter,
so a corrected comment and a rewrite of the publication path were treated
identically: both rebuilt the image and restarted the live bot. That made every
safe change expensive and made "what is production running?" unanswerable — the
honest answer was a commit SHA nobody remembers.

Now `main` is safe to merge into, and a release is a deliberate act with a name.

## The flow

```bash
# 1. Cut the snapshot from main. This branch IS the release record.
git switch -c release/v1.0.0 main

# 2. Make the snapshot describe itself.
npm version 1.0.0 --no-git-tag-version
# Write release-notes/v1.0.0.txt: plain Russian, what changes for the owner.
git add release-notes/v1.0.0.txt
git commit -am "Release v1.0.0"
git push -u origin release/v1.0.0        # runs the full gate, builds :<sha>

# 3. Release it. This is the only thing that touches production.
git tag v1.0.0
git push origin v1.0.0

# 4. Bring the version home, so main is not left behind its own release.
git switch main
npm version 1.0.0 --no-git-tag-version
# open a pull request with that bump
```

Step 4 is easy to skip and worth not skipping. The release job refuses a tag
whose `package.json` disagrees with it, so a `main` still claiming an older
version means the *next* release has to bump from a number that was already
released -- and, more quietly, anything reading the version out of the running
image on a `main` build reports something that was never released.

| Event | Gate | Image | Production |
|---|---|---|---|
| pull request | runs | — | untouched |
| merge to `main` | runs | `:<sha>` | **untouched** |
| push to `release/**` | runs | `:<sha>` | untouched |
| push tag `v*.*.*` | skipped — see below | `:v1.0.0` + `:latest` | **deployed** |

## What the tag actually deploys

The image that was **already built and tested for that exact commit**, retagged
rather than rebuilt. A rebuild at release time ships an artifact that has never
been through the gate, however identical the source looks — different base image
digests, different transitive dependencies, a different day.

That is also why the tag does not re-run the test gate. The per-commit image
exists *only* because the push that produced it passed; requiring the same proof
twice adds six minutes between the tag and production and no certainty.

## Five refusals

A tag reaches production, so each is asserted rather than assumed.

| Refuses when | Because |
|---|---|
| the tag is not `vMAJOR.MINOR.PATCH` | two-part tags sort unpredictably and break "latest release" |
| the commit is on no `release/*` branch | production would be running code no snapshot ever recorded |
| no `:<sha>` image exists | that commit never finished CI, so it has never been tested |
| `release-notes/<version>.txt` is missing or empty | the owner would receive a bare version number |
| `package.json` disagrees with the tag | the tag, the image and `/status` must not disagree about what is running |

## `latest` changed meaning

It used to be moved by every merge to `main` — so it pointed at code that had
never been in production, and nothing consumed it. It is now moved only by
the deploy job, after the health gate, for a release and a rollback alike, and
means *what production is running*. A refused deploy leaves it alone.

## Releasing without a local machine

Cloud sessions cannot push tags. Add `release-notes/vX.Y.Z.txt` (plain Russian,
what changes for the owner) to the release branch, wait for its CI, then:

```bash
gh workflow run deploy.yml -f operation=release --ref release/vX.Y.Z
```

The run applies the same refusals, creates the tag, and deploys. It also refuses
a version that was already released from another commit. After the health gate the owner gets the version and the notes in the
bot's private chat.

## Rolling back

A deploy that fails its health gate is rolled back by `ops/deploy.sh` itself. To
leave a version that deployed cleanly but works badly, name an earlier one:

```bash
gh workflow run deploy.yml -f operation=rollback-production -f version=vX.Y.Z --ref main
```

It deploys the released image with that version's own compose file, scripts and
encrypted environment, through the same gate, and then moves `latest` to it.
Four limits:

- Versions before v2.0.0 are refused: they lack files this deployment installs.
- The database is not rolled back. The old code runs on the newer schema, so a
  migration that removes or renames something needs a plan of its own.
- A secret rotated since that version is old in it. The credential check then
  refuses the rollback and the current version stays.
- A version from before the Russian notifier announces itself with its own
  "Bot deployment complete" message, which does not say that it is a rollback.
