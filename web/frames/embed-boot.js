// The embedding frame, which runs an embedding model (llama.cpp in WebAssembly, wllama) that converts texts into
// vectors for search. It runs in <iframe sandbox="allow-scripts">, so it has an opaque origin, no cookies and no
// storage, and its CSP allows it to load wllama's own files from its server and nothing else. The page sends it one
// MessageChannel port, once, together with the model file as a Blob (the page stores the file; this frame cannot).
//
//   {type: "embed", texts}       -> {vectors}: one Float32Array per text (normalized; the texts include their prefixes)
//   {type: "count", text}        -> {tokens}: the number of tokens the model reads the text as

const vendor = (path) => new URL(`../vendor/${path}`, location.href).href;

let port = null;
let model = null;
let ready = false;

/** wllama reports a failure of its worker (an error event) only to its logger, and the pending call never returns.
 *  The frame cannot be used after that (the page replaces it, and the requests waiting on it fail). While the model
 *  is starting, every error is fatal. Later errors (a text it cannot read) are returned by the call itself. */
function failed(...args) {
  const fatal = !ready || args.some((arg) => arg instanceof Event);
  if (!fatal) return;
  const error = args.map((arg) => (arg instanceof ErrorEvent ? arg.message : arg instanceof Event ? `${arg.type} in its worker` : arg instanceof Error ? arg.message : String(arg))).join(" ");
  port?.postMessage({ type: "failed", error: `The embedding model ${ready ? "stopped working" : "could not start"}: ${error}` });
}

// WebRTC opens its own connections, which no CSP of the frame can forbid (Chromium has no CSP directive for it), so it
// is removed before wllama loads. (Workers have no WebRTC.)
for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "RTCDtlsTransport",
  "RTCSctpTransport", "RTCIceCandidate", "RTCSessionDescription"]) {
  Object.defineProperty(globalThis, name, { configurable: false, enumerable: false, get() { throw new Error("WebRTC is not available here."); }, set() {} });
}

// wllama starts its worker as a module worker from a blob: URL, which a frame with an opaque origin cannot start (the
// blob's origin is opaque). The worker's code is a plain script (no import or export), so it is started as a classic
// worker.
const PageWorker = globalThis.Worker;
globalThis.Worker = class extends PageWorker {
  constructor(url, options = {}) {
    super(url, String(url).startsWith("blob:") && options?.type === "module" ? { ...options, type: "classic" } : options);
  }
};

async function open(file, contextTokens) {
  const { Wllama } = await import(vendor("wllama/index.js"));
  const quiet = () => {};
  // wllama stores the model files it downloads in its own cache (OPFS) unless it is given a cache, and does not start
  // where the page has no OPFS (http on a network address). The model comes from the page as a Blob, so that cache is
  // never used, and wllama is given an empty one.
  const unused = {};
  model = new Wllama({ default: vendor("wllama/wllama.wasm") },
    { cacheManager: unused, logger: { debug: quiet, log: quiet, warn: quiet, error: failed } });
  model.setCompat({ wasm: vendor("wllama-compat/wllama.wasm") }); // for browsers without JSPI or relaxed SIMD (Safari)
  // non-causal: a text is read in one batch, so the batch is as large as the longest text
  await model.loadModel([file], { embeddings: true, n_ctx: contextTokens, n_batch: contextTokens, n_ubatch: contextTokens });
}

async function embed(texts) {
  const vectors = [];
  for (const text of texts) {
    const out = await model.createEmbedding({ input: String(text) });
    vectors.push(Float32Array.from(out.data[0].embedding));
  }
  return vectors;
}

/** The number of model tokens in a text (without its start and end tokens). @param {string} text */
async function count(text) {
  return (await model.tokenize(String(text))).length;
}

async function handle(data) {
  try {
    if (data.type === "embed") {
      const vectors = await embed(data.texts);
      port.postMessage({ type: "reply", n: data.n, vectors }, vectors.map((v) => v.buffer));
    } else if (data.type === "count") {
      port.postMessage({ type: "reply", n: data.n, tokens: await count(data.text) });
    }
  } catch (error) {
    port.postMessage({ type: "reply", n: data.n, error: error instanceof Error ? error.message : String(error) });
  }
}

addEventListener("message", (event) => {
  // Accepts the hello message only from the page that created this frame, and only once.
  if (port || event.source !== parent || event.data?.type !== "hello" || !event.ports[0]) return;
  port = event.ports[0];
  let queue = open(event.data.file, event.data.contextTokens).then(
    () => {
      ready = true;
      port.postMessage({ type: "ready" });
    },
    (error) => port.postMessage({ type: "failed", error: error instanceof Error ? error.message : String(error) }));
  port.onmessage = ({ data }) => {
    if (data?.type === "ping") port.postMessage({ type: "pong" });
    else queue = queue.then(() => handle(data)).catch(() => {});
  };
});
