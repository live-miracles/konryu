## Dashboard UI

Before changing the dashboard or the Translator page (`server/public/`), read `docs/agents/ui.md`: the design they follow and how to check them in a browser.

## Media path

After changing `mixer/`, `docker/mediamtx.yml` or how the server drives them, run `npm run media-check`. It runs the real MediaMTX and mixer on free ports, so a running `npm run dev` can stay up.

## Agent skills

### Issue tracker

Issues are tracked in this repo's GitHub Issues through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five default triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
