# RPG Maker MV/MZ Pre-Translator (`rpgm-pretranslator`)

YumeShelf add-on (requires v3.5.0+) for batch pre-translating RPG Maker MV/MZ games into separate language packs without modifying original game files. Escape codes are preserved and interrupted runs resume from cache.

## Choosing a Translation Provider

Pick the option that fits your hardware and whether you want to stay offline.

| Provider | Where it runs | Cost / API key | Best for |
| :--- | :--- | :--- | :--- |
| **Google Translate (Free)** | Online (Google GTX) | Free, no key | Quick first try with zero setup |
| **Google Translate V2 (Free, batchexecute)** | Online (Google Translate V2 `batchexecute`) | Free, no key | Alternative free Google Translate endpoint (`google-v2`) |
| **Bergamot (Offline NMT)** | Your PC (CPU / WASM) | Free, no key | Offline translation on CPU-only or low-VRAM PCs (`<= 2 GB`) |
| **Ollama (Local LLM)** | Your PC (GPU recommended) | Free, no key | Best offline/private quality and dialogue tone |
| **OpenAI-Compatible API** | Cloud or local server (e.g. LM Studio) | Key required for remote APIs | Cloud LLMs or non-Ollama local servers |
| **DeepL API** | Cloud (DeepL Free `:fx` or Pro) | Key required | High-accuracy machine translation |

## Setup Guides

### Ollama (Local LLM)

Runs translation models directly on your machine with no API fees and no text sent to cloud servers.

1. Download and install Ollama from https://ollama.com/download.
2. Start Ollama (on Windows and macOS it runs in the background tray after install; on Linux run `ollama serve`).
3. Open a terminal (Command Prompt, PowerShell, or Terminal) and download a model matching your GPU VRAM:
   ```text
   ollama pull gemma4:12b
   ```
4. In YumeShelf, open your game's **Actions** tab, select **Translate Game**, and set **Translation Provider** to **Ollama (Local LLM)**.
5. Enter the exact model name you pulled in **Ollama Model**. Leave **Ollama Server URL** at `http://127.0.0.1:11434/v1` unless you changed Ollama's host or port.
6. Set **Source Language** (for example `ja` or `zh-CN`) and **Target Language** (for example `en`), then click **Run**.

#### Curated Ollama Models by VRAM

Pick the largest model that fits comfortably in your GPU's VRAM.

| VRAM | R18 Tolerant | Model Identifier (`ollama pull <model>`) | Notes |
| :--- | :--- | :--- | :--- |
| 4 GB | ✅ | `hf.co/lmg-anon/vntl-gemma2-2b-gguf:Q8_0` | JP→EN only; VN-finetuned (test JSON compliance first) |
| 4-6 GB | ✅ | `hf.co/HauhauCS/Gemma-4-E2B-Uncensored-HauhauCS-Aggressive:Q4_K_P` | General multilingual; good entry point |
| 6-8 GB | ✅ | `hf.co/HauhauCS/Gemma-4-E2B-Uncensored-HauhauCS-Aggressive:Q8_K_P` | Higher-precision quant of E2B |
| 8 GB | ✅ | `hf.co/lmg-anon/vntl-llama3-8b-v2-gguf:Q5_K_M` | JP→EN only; VN-finetuned (test JSON compliance first) |
| 8 GB | ✅ | `eriktonon/qwen3.8-uncensored:9b` | Strong multilingual & JSON adherence |
| 8 GB | ✅ | `maternion/hy-mt2:7b` | Dedicated translation model (strong for CJK) |
| 10-12 GB | ✅ | `eriktonon/gemma4-uncensored:12b` | Balanced quality/speed for R18 games |
| 10-12 GB | ✅ | `hf.co/sugoitoolkit/Sugoi-14B-Ultra-GGUF:Q4_K_M` | JP→EN VN/eroge specialist |
| 10-12 GB | ❌ | `gemma4:12b` | Stock Gemma 4; for SFW games |
| 16-20 GB | ✅ | `eriktonon/gemma4-uncensored:26b` | High-quality dialogue & nuance |
| 16-20 GB | ❌ | `gemma4:26b` | Stock Gemma 4; for SFW games |
| 24 GB | ✅ | `eriktonon/gemma4-uncensored:31b` | Largest Gemma 4 variant for R18 |
| 24 GB | ✅ | `eriktonon/qwen3.8-uncensored:27b` | Strong alternative for JP/ZH nuances |
| 24 GB | ❌ | `gemma4:31b` | Stock Gemma 4; for SFW games |
| 40-48 GB | ✅ | `huihui_ai/gemma-4-abliterated:48b` | Largest curated local model |

> Note: For GPUs with `<= 2 GB` VRAM, use **Bergamot (Built-in)** or **Sugoi V4** below instead of tiny local LLMs. Dedicated translation or VN-finetuned models (`maternion/hy-mt2:7b`, `lmg-anon/vntl-*`) may follow this add-on's JSON batch schema (`{"items":[{"id":0,"text":"..."}]}`) less reliably than general chat models, so test on a small game first. `HauhauCS/Gemma-4-E2B-Uncensored-HauhauCS-Aggressive` ships `K_P` quants rather than `Q4_K_M`/`Q8_0`; prefer `Q8_K_P` over `Q4_K_P` when you have spare VRAM. Stock `gemma4:*` checkpoints carry default safety alignment and may refuse mature dialogue; use the uncensored/abliterated variants for R18 games.

### Offline NMT (Low VRAM / CPU-Only)

Two offline neural machine translation options for laptops, CPU-only PCs, or GPUs with 2 GB VRAM or less.

#### Bergamot (Built-in)

No extra software to install.

1. In YumeShelf, open your game's **Actions** tab and choose **Translate Game**.
2. Set **Translation Provider** to **Bergamot (Offline NMT)**.
3. Set **Source Language** to a specific language code (such as `ja` or `zh`). Bergamot cannot auto-detect the source language.
4. Set **Target Language** (such as `en` or `vi`) and click **Run**.

What happens on the first run:
- If you already downloaded the matching language pair for YumeShelf's Save Editor, this add-on reads and reuses it directly without modifying Save Editor files.
- Otherwise, it downloads the required language pair (or English pivot pair, such as `ja-en` + `en-vi`) automatically with live progress shown in the **Actions** tab.
- Self-downloaded models live under `<addonDataDir>/bergamot-models/` and are shared across all RPG Maker games. You can inspect or delete them in YumeShelf's **Items** tab under **Bergamot Models** (deleting them removes downloaded offline models for all games; future runs re-download as needed).

#### Sugoi V4 (`entai2965/sugoi-v4-ja-en-ctranslate2`)

Community JP-to-EN option (`2 GB VRAM or CPU`, R18 Tolerant: ✅). Requires an external CTranslate2 runtime and does not run inside YumeShelf via Ollama or Bergamot.

### Cloud & Other Local Servers

- **Google Translate (Free) (`google-gtx`)**: No API key required. Leave **Source Language** blank for auto-detection or specify a language code (for example `ja`).
- **Google Translate V2 (Free, batchexecute) (`google-v2`)**: No API key required. Uses Google Translate's `batchexecute` RPC endpoint (`MkEWBc`) as an alternative to `google-gtx`. Leave **Source Language** blank for auto-detection or specify a language code.
- **OpenAI-Compatible API (`openai`)**: Set `OPENAI_API_KEY` in YumeShelf credentials for remote HTTPS endpoints. Local loopback endpoints (`http://localhost`, `http://127.0.0.1`, `http://[::1]`, such as LM Studio) do not require an API key. **OpenAI Base URL** defaults to `https://api.openai.com/v1` and **OpenAI Model** defaults to `gpt-4o-mini`.
- **DeepL API (`deepl`)**: Set `DEEPL_API_KEY` in YumeShelf credentials. Endpoints must use HTTPS; `:fx` keys auto-select `https://api-free.deepl.com` and Pro keys auto-select `https://api.deepl.com`.

### Translation Options

- **Base Instructions (LLM) (`baseInstructions`)**: Optional add-on setting injected before per-run **Instructions** (`instructions`) when using **Ollama** or **OpenAI-Compatible API** (for example glossary entries, tone, or honorifics).
- **Max Line Width (`maxLineWidth`)**: Maximum visual column width for wrapped `401` dialogue lines (`20`-`200`, default `52`).

## Troubleshooting

- **Ollama connection refused / cannot reach server**: Make sure Ollama is running (`ollama serve` or the tray icon) and that **Ollama Server URL** matches its listening address (default `http://127.0.0.1:11434/v1`).
- **Ollama model not found (HTTP 404)**: Pull the model first with `ollama pull <model>` and check that **Ollama Model** matches the exact name shown by `ollama list`.
- **Bergamot asks for a source language**: Bergamot requires a concrete **Source Language** (for example `ja`). Leaving it blank (`auto`) is not supported for offline NMT.

## Features

- **Separate Language Packs:** Writes translated files into a sibling language directory without modifying original game data. Multiple languages can coexist, switching or reverting is instant, and packs or caches can be deleted from the **Items** tab.
- **Layout Support:** Detects standard and nested MV/MZ data folders (`www/data`, `data`, `bin/www/data`, `bin/data`).
- **Safe Text Extraction:** Translates dialogue, choices, UI, and common display-text plugin commands while shielding RPG Maker escape codes (`\C[*]`, `\N[*]`, `\V[*]`, `%1`) and speaker wrappers (`\n<Name>`). Game logic, unlisted plugin commands, and `note` tags are left untouched.
- **Resumable Cache:** Saves verified translations under `<addonDataDir>/cache/<gameHash>/` with atomic writes and graceful flush on `SIGINT`/`SIGTERM`.

## Actions

1. **`translate`**: Reads original RPG Maker JSON files, translates deduplicated text batches (with optional `--source-lang`), patches JSON while preserving UTF-8 BOM, line endings, and indentation, and promotes the finished language pack atomically.

Activating, switching, reverting, and deleting language packs, cache files, or downloaded Bergamot models are handled in YumeShelf's **Add-ons** and **Items** tabs.

## Upgrading from v1 to v2

### Legacy v1 Backup Restore (`<addonDataDir>/backups/<gameHash>/`)

Version 2 automatically verifies SHA-256 digests and restores legacy v1 backups into `<gameDir>/<layout>/` before translating, then removes the backup directory. If any backup file fails verification, the run stops without overwriting your game files.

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
