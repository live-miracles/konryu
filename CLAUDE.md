# Agent Guide

- `GLOSSARY.md`: the project's terms, used in code, UI and issues.
- `docs/adr/`: decisions and why. Read the ones that touch the area, and say so when you contradict one.
- `docs/agents/ui.md`: read before changing the dashboard or the Translator page (`server/public/`).
- `docs/agents/issue-tracker.md`: GitHub Issues and triage labels.

After changing `mixer/`, `docker/mediamtx.yml` or how the server drives them, run `npm run media-check`. It runs the real MediaMTX and mixer on free ports, so a running `npm run dev` can stay up.
