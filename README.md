# RPG Maker MV/MZ Pre-Translator (`rpgm-pretranslator`)

YumeShelf add-on (requires v3.2.0+) for batch pre-translating RPG Maker MV/MZ games into separate language packs without modifying original game files.

## Features

- **Separate Language Packs:** Writes translated files into a sibling language directory without modifying the original game data. Multiple languages can coexist, switching or reverting is instant, and packs/caches can be deleted from the **Items** tab.
- **Layout Support:** Detects standard and nested MV/MZ data folders (`www/data`, `data`, `bin/www/data`, `bin/data`).
- **Safe Text Extraction:** Translates dialogue, choices, UI, and common display-text plugin commands while shielding RPG Maker escape codes (`\C[*]`, `\N[*]`, `\V[*]`, `%1`) and speaker wrappers (`\n<Name>`). Game logic, unlisted plugin commands, and `note` tags are left untouched.
- **Optional Source Language & Resumable Cache:** Supports an optional `--source-lang` flag (auto-detect when omitted) and saves verified translations under `<addonDataDir>/cache/<gameHash>/` with atomic writes and graceful flush on `SIGINT`/`SIGTERM`.
- **Multi-Provider Support:** OpenAI-compatible (cloud LLMs and local loopback Ollama/LM Studio), Google GTX (free, no key required), and DeepL (Free `:fx` and Pro).

## Actions

1. **`translate`**: Reads the original RPG Maker JSON files, translates deduplicated text batches (with optional `--source-lang`), patches JSON while preserving UTF-8 BOM, line endings, and indentation, and promotes the finished language pack atomically.

Activating, switching, reverting, and deleting language packs or cache files are handled in YumeShelf's **Add-ons** and **Items** tabs.

## Provider Configuration

- **`google-gtx`**: No API key required.
- **`openai`**: Requires `OPENAI_API_KEY` for remote HTTPS endpoints. Local loopback endpoints (`http://localhost`, `http://127.0.0.1`, `http://[::1]`) do not require an API key. Defaults to `https://api.openai.com/v1` and `gpt-4o-mini` when `--base-url` / `--model` are omitted.
- **`deepl`**: Requires `DEEPL_API_KEY` and enforces HTTPS-only endpoints (auto-selects `https://api-free.deepl.com` for `:fx` keys and `https://api.deepl.com` for Pro keys).

## Upgrading from v1 to v2

### Legacy v1 Backup Restore (`<addonDataDir>/backups/<gameHash>/`)

Version 2 refuses to run `translate` if a legacy v1 backup directory exists at `<addonDataDir>/backups/<gameHash>/`. Restore the original game files manually before running v2 `translate`:

1. Open `<addonDataDir>/backups/<gameHash>/manifest.json` and confirm `layout` (`"data"` or `"www/data"`) matches the target game directory.
2. Copy only regular JSON files from `<addonDataDir>/backups/<gameHash>/files/` (skip any symlinks) back over `<gameDir>/<layout>/`. Optionally verify each file's SHA-256 digest against the entries in `manifest.json`.
3. Remove `<addonDataDir>/backups/<gameHash>/`.
4. Run v2 `translate`.

### Orphaned v1 OpenAI Cache Files

v2 changes the OpenAI prompt format, so v1 OpenAI cache files are not reused. Clear the translation cache in YumeShelf's **Items** tab to reclaim disk space.

### Manual Crash-Recovery Cleanup (`SIGKILL` / Power Loss)

If a `translate` run is killed abruptly (`SIGKILL` or power loss) during sidecar staging or promotion, sibling temporary directories may remain beside `<layout>`:

- `<layout>.tmp-yumeshelf-<rand>`: Incomplete staging directory. Safe to delete.
- `<layout>.tmp-yumeshelf-old-<rand>`: Previous valid translation pack displaced during atomic promotion. If `<layout>.yumeshelf-lang-<safeTargetLang>` is missing, rename `<layout>.tmp-yumeshelf-old-<rand>` back to `<layout>.yumeshelf-lang-<safeTargetLang>` to recover it; otherwise it is safe to delete.

## Development

```bash
pnpm install
pnpm run build
pnpm test
pnpm run typecheck
```
