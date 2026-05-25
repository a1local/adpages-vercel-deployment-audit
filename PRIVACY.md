# Privacy Notes

AdPages Deployment Audit for Vercel is designed as a local build-time checker.

## What It Reads

- Static HTML files under the configured `--scan-path`.
- Local static asset references needed to detect missing generated files.
- A small allowlist of public Vercel build metadata environment variables when present, such as deployment URL, environment name, repository slug, and commit SHA.

## What It Writes

- Console output in the build log.
- An optional local JSON report at `--report-path`.

The report may include page titles, meta descriptions, canonical URLs, local file paths, detected CTA text, and issue summaries. Treat reports as build artifacts that may contain client or campaign context.

## What It Does Not Do

- It does not fetch URLs.
- It does not call third-party APIs.
- It does not execute browser JavaScript.
- It does not set cookies.
- It does not inject scripts, pixels, backlinks, or redirects.
- It does not require secrets, tokens, API keys, or Vercel account credentials.

If a fork adds remote URL crawling, analytics delivery checks, hosted dashboards, or native Vercel Marketplace provider APIs, update this privacy note before publishing.
