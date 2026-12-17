# RPG Maker MV/MZ Pre-Translator (`rpgm-pretranslator`)

Standalone YumeShelf `strategy: 'task'` (`runtime: 'node'`) add-on for batch pre-translating RPG Maker MV (`www/data/*.json`) and MZ/MV (`data/*.json`) games.

## Features

- **Strict-Whitelist Extraction & Token Shielding:** Translates only human-visible database, map, and event text fields while shielding RPGM escape codes (`\C[*]`, `\N[*]`, `\V[*]`, `%1`), speaker wrappers (`\n<Name>`), and conditional choice plugin syntax (`if(...)`, `en(...)`, `<<...>>`, `<tag:...>`). Scripts (`355`/`655`), plugin commands (`356`/`357`), labels, comments, `402` branches, and `note` fields are never modified.
- **Immutable First-Run Backups:** Captures SHA-256 verified snapshots under `<addonDataDir>/backups/<gameHash>/` before the first mutation. Repeated `translate` runs always read from the pristine backup snapshot.
- **Resume-Safe Translation Cache:** Stores verified translations under `<addonDataDir>/cache/<gameHash>/` with atomic writes and graceful flush on `SIGINT`/`SIGTERM`.
- **Multi-Provider Support:** OpenAI-compatible (cloud LLMs and local loopback Ollama/LM Studio), Google GTX (free, no key required), and DeepL (Free `:fx` and Pro).

## Actions

1. **`translate`**: Detects MV/MZ layout, creates or verifies the immutable backup, translates deduplicated text batches, patches JSON files while preserving UTF-8 BOM, CRLF/LF line endings, and indentation, and emits `json-stream` progress updates.
2. **`restore`**: Verifies the backup manifest and SHA-256 checksums of all backed-up files before atomically restoring byte-identical original JSON files.
3. **`clear-cache`**: Deletes cached translations for either `this-game` or `all` games.

## Provider Configuration

- **`google-gtx`**: No API key required.
- **`openai`**: Requires `OPENAI_API_KEY` for remote HTTPS endpoints. Local loopback endpoints (`http://localhost`, `http://127.0.0.1`, `http://[::1]`) do not require an API key. Defaults to `https://api.openai.com/v1` and `gpt-4o-mini` when `--base-url` / `--model` are omitted.
- **`deepl`**: Requires `DEEPL_API_KEY` and enforces HTTPS-only endpoints (auto-selects `https://api-free.deepl.com` for `:fx` keys and `https://api.deepl.com` for Pro keys).

## Corrupt Game JSON Recovery Note

If a game directory already contains a corrupt JSON file before the first `translate` run, Phase 1 JSON parsing will fail immediately after the immutable backup snapshot is committed (before any translation requests are sent). Because the backup snapshot is immutable, repairing the corrupt JSON file in the game directory requires clearing `<addonDataDir>/backups/<gameHash>/` before re-running `translate`.

## Development

```bash
pnpm install
pnpm run build
pnpm test
pnpm run typecheck
```
