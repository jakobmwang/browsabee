# agent-limited

An AI agent that runs in the browser.

## Quick start

Requires Node 22 or later. No `npm install` is needed.

```bash
node scripts/fetch-vendor.mjs   # download browser libraries listed in vendor.json
node server/serve.mjs           # starts on http://127.0.0.1:8080
```

Optional configuration: `.env` (see `.env.example`) and `models.json` (see `models.example.json`).

## Shared folder search (optional)

Semantic and keyword search across shared folders (text, HTML, PDF, Word, Excel, and PowerPoint via digpdf). The browser embeds queries locally using the cached embedding model; the server indexes shared folders with the same model via `llama-server` and ranks results.

Copy `search.example.json` to `search.json` and configure your folders before running the indexer:

```bash
docker build -t llama-embed -f server/search/Dockerfile server/search
docker run -d -p 127.0.0.1:8090:8090 -v "$PWD/web/vendor/embeddinggemma-2:/models:ro" llama-embed \
  -m /models/embeddinggemma-2-Q8_0.gguf --embeddings -c 2048 -b 2048 -ub 2048 --host 0.0.0.0 --port 8090
node server/search/indexer.mjs  # re-run after folder updates (e.g. nightly)
```

## License

MIT (see `LICENSE`). Third-party libraries in `vendor.json` keep their respective licenses; digpdf is proprietary (see its `LICENSE`).
