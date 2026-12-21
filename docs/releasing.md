# Releasing

Releases go to npm as `@gijzelaerr/s7`, published by `.github/workflows/release.yml` when a GitHub release is
published.

## One-time setup

1. In the repository settings, create the environment `npm` (optionally with required reviewers).
2. The first release needs a token, because npm only lets you add a trusted publisher to a package
   that exists: create a granular access token on npmjs.com that can publish to the `@gijzelaerr`
   scope, and add it to the `npm` environment as the secret `NPM_TOKEN`.
3. After the first release, open the package's settings on npmjs.com and add a trusted publisher:
   GitHub Actions, organization or user `gijzelaerr`, repository `s7-node`, workflow `release.yml`,
   environment `npm`. Then delete the `NPM_TOKEN` secret and the token: later releases
   authenticate with the workflow's OIDC token.

## Each release

1. Set `version` in `package.json` (and `package-lock.json`, with `npm version X.Y.Z --no-git-tag-version`)
   and rename the `Unreleased` section of `CHANGELOG.md` to it, in a pull request, and merge it.
2. Publish a GitHub release whose tag is `v` plus that version, for example `v0.1.0`, with that
   changelog section as notes.
3. The workflow checks the tag, builds, runs the tests and publishes with a provenance statement.
