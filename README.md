# RPG Maker MV/MZ Pre-Translator (`rpgm-pretranslator`)

Standalone YumeShelf capability-based (`runtime: 'node'`, `minAppVersion: '3.2.0'`) add-on for batch pre-translating RPG Maker MV/MZ games (`data`, `www/data`, `bin/data`, and `bin/www/data`) into non-destructive sidecar language packs.

## Features

- **Non-Destructive Sidecar Output & Directory Swap:** Writes translated files into `<layout>.yumeshelf-lang-<safeTargetLang>/` alongside a `.yumeshelf-item.json` descriptor without modifying the original game directory. YumeShelf handles activating, switching, and reverting language packs in `O(1)` time via `directorySwap`, and manages pack/cache deletion through the **Items** tab.
- **Nested Layout Support:** Detects `www/data`, `data`, `bin/www/data`, and `bin/data` (preserving probe precedence).
- **Strict-Whitelist Extraction & Token Shielding:** Translates human-visible database, map, and event text fields (including `MPP_ChoiceEX` choice help `code 408` lines, allowlisted display-text plugin commands `357`/`356`, and pure single-literal `$gameMessage.add(...)` calls in `355`/`655`) while shielding RPGM escape codes (`\C[*]`, `\N[*]`, `\V[*]`, `%1`), speaker wrappers (`\n<Name>`), and conditional choice plugin syntax (`if(...)`, `en(...)`, `<<...>>`, `<tag:...>`). Unlisted plugin commands, `code 122`, `402` branches, and `note` fields are never modified.
- **Optional `--source-lang` & Resume-Safe Cache:** Stores verified translations under `<addonDataDir>/cache/<gameHash>/` with atomic writes, collision-free per-source-language cache keys, and graceful flush on `SIGINT`/`SIGTERM`.
- **Multi-Provider Support:** OpenAI-compatible (cloud LLMs and local loopback Ollama/LM Studio), Google GTX (free, no key required), and DeepL (Free `:fx` and Pro).

## Actions

1. **`translate`**: Detects the RPG Maker layout, reads pristine source JSON files, translates deduplicated text batches (with optional `--source-lang`), patches JSON files while preserving UTF-8 BOM, CRLF/LF line endings, and indentation, stages output in `<layout>.tmp-yumeshelf-<rand>`, atomically promotes it to `<layout>.yumeshelf-lang-<safeTargetLang>/`, and emits `json-stream` progress updates.

Activation, switching between generated language packs, reverting to original game files, and deleting translation packs or cache files are handled directly by YumeShelf via `directorySwap`, `pinnedActions: ["actions_tab"]`, and the **Items** tab.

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

Version 2 bumps `OPENAI_PROMPT_VERSION` from `v1` to `v2`. Existing v1 OpenAI cache files remain orphaned under `<addonDataDir>/cache/<gameHash>/` and will not be reused by v2. Clear the translation cache from YumeShelf's **Items** tab to reclaim disk space.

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
