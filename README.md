# agent-limited

An AI agent that runs in the browser.

## Quick start

Requires Node 22 or later. No `npm install` is needed.

```bash
node scripts/fetch-vendor.mjs   # download browser libraries listed in vendor.json
node server/serve.mjs           # starts on http://127.0.0.1:8080
```

Optional configuration: copy example files in `config/` (`models.json`, `site.json`, `search.json`) and optionally `.env` (see `.env.example`). Set `CONFIG_DIR` to read config files from another directory.

### Docker

```bash
docker build -t agent-limited .
docker run -p 8080:8080 -v "$PWD/config:/app/config:ro" agent-limited
```

Place your `models.json`, `site.json`, or `search.json` in `./config/` (make sure the files are readable by the container's `node` user, uid 1000). Omit `:ro` if using shared folder search with `search.sqlite` in `config/`. Pass environment variables with `-e` (keep `HOST=0.0.0.0` so the container port stays reachable).

## Shared folder search (optional)

Semantic and keyword search across shared folders (text, HTML, PDF, Word, Excel, and PowerPoint via digpdf). The browser embeds queries locally using the cached embedding model; the server indexes shared folders with the same model via `llama-server` and ranks results.

Copy `config/search.example.json` to `config/search.json` and configure your folders before running the indexer:

```bash
docker build -t llama-embed -f server/search/Dockerfile server/search
docker run -d -p 127.0.0.1:8090:8090 -v "$PWD/web/vendor/embeddinggemma-2:/models:ro" llama-embed \
  -m /models/embeddinggemma-2-Q8_0.gguf --embeddings -c 2048 -b 2048 -ub 2048 --host 0.0.0.0 --port 8090
node server/search/indexer.mjs  # re-run after folder updates (e.g. nightly)
```

## License

MIT (see `LICENSE`). Third-party libraries in `vendor.json` keep their respective licenses; digpdf is proprietary (see its `LICENSE`).
