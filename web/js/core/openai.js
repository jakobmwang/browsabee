// @ts-check
/**
 * OpenAI-compatible Chat Completions, the wire format of OpenAI, vLLM, Ollama and many others. This module builds the
 * request from a session's items and parses the streamed response into events (ModelEvent). It uses no DOM and no
 * network; the runtime (runtime/model.js) sends the request through the model relay and passes the response's event
 * data to this module.
 *
 * Parsing the response, chunk by chunk (each chunk is the data of one Server-Sent Event):
 * - "content" is the reply text; "reasoning" (or "reasoning_content", the older name) is the model's thinking;
 * - "tool_calls" arrive in chunks by index; the first chunk of a call names it, later chunks append to its arguments;
 * - a finish reason ends the step, a chunk without choices may carry the usage, and "[DONE]" ends the stream;
 * - an "error" chunk is a failure the API reports after its response began.
 * A stream that ends without "[DONE]" was truncated; the caller decides how to handle that.
 *
 * @typedef {import("./protocol.js").Item} Item
 * @typedef {"end" | "tool_calls" | "max_tokens" | "refusal"} FinishReason
 * @typedef {{type: "text_delta" | "thinking_delta", text: string}
 *   | {type: "tool_call_start", call_id: string, name: string}
 *   | {type: "tool_call_delta", call_id: string, text: string}
 *   | {type: "usage", input_tokens: number, output_tokens: number}
 *   | {type: "finish", reason: FinishReason}} ModelEvent
 * @typedef {{id: string, name: string, arguments: string}} RawToolCall   arguments as raw text from the model
 * @typedef {{text: string, thinking: string, tool_calls: RawToolCall[], finish: FinishReason | null,
 *            usage: {input_tokens: number, output_tokens: number} | null, done: boolean, api_items?: object[]}} StepResult
 *   api_items: items the Responses API (core/responses.js) requires to be sent back, such as its encrypted reasoning
 *   and its calls' ids
 */

/**
 * A failure in a request to the model or in its response. code is one of: api (the model's API, or the relay in front
 * of it, returned an error response; see apiError), bad_response (a response that cannot be parsed), interrupted (the
 * response stopped arriving), auth (no model, or no key configured). answer is the received body unchanged, for the
 * user to read (an API's whole error response).
 */
export class ModelError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {boolean} retryable
   * @param {string} [answer]
   */
  constructor(code, message, retryable, answer = "") {
    super(message);
    this.name = "ModelError";
    this.code = code;
    this.retryable = retryable;
    this.answer = answer;
  }
}

const FINISH = /** @type {Record<string, FinishReason>} */ ({
  stop: "end", tool_calls: "tool_calls", function_call: "tool_calls", length: "max_tokens", content_filter: "refusal",
});

/** The number of model steps in which an image is sent after it arrived; later steps get its src instead (altText). */
export const IMAGE_STEPS = 1;
/** The number of model steps after which a long tool result, or a whole file the model wrote, is truncated in the
 *  request. The files still exist (read_file returns their current content), and the model can repeat the call. */
export const OLD_STEPS = 6;
const LONG = 3000; // characters

/**
 * The request for one step of a session.
 * @param {{model: string, system: string, items: Item[], tools: object[], maxTokens?: number,
 *          reasoningField?: string | null, modelId?: string, vision?: boolean, apiItems?: boolean}} input
 *   model: the model name the API uses; tools: OpenAI function definitions (none for a title request);
 *   reasoningField: for a model that requires its earlier thinking to be sent back, the message field for it;
 *   modelId: the model's id in this app (an assistant item's model_id), since only a model's own thinking is sent
 *   back to it (never another model's); vision: the model accepts images (without it, every image is replaced by its
 *   src); apiItems: the request goes to the Responses API (core/responses.js), and a step's api_items are sent back
 *   with it, to the same model only
 */
export function buildRequest({ model, system, items, tools, maxTokens, reasoningField = null, modelId = "", vision = false,
  apiItems = false }) {
  /** @type {any[]} */
  const messages = system ? [{ role: "system", content: system }] : [];
  /** Merges consecutive user messages, since some models require the roles to alternate. @param {any} message */
  const push = (message) => {
    const last = messages.at(-1);
    if (message.role === "user" && last?.role === "user") {
      last.content = [...parts(last.content), ...parts(message.content)];
    } else messages.push(message);
  };
  // The number of model steps after each item; an image is sent in the first IMAGE_STEPS of them.
  const after = new Array(items.length).fill(0);
  for (let i = items.length - 1, n = 0; i >= 0; i--) {
    after[i] = n;
    if (items[i].type === "assistant") n++;
  }
  const shown = (/** @type {number} */ i) => vision && after[i] < IMAGE_STEPS;
  let userAt = 0; // the part index where the last user message begins in the merged message (consecutive ones merge)
  /** The user's message at items[i], with its images while shown(i) is true. @param {number} i */
  const pushUser = (i) => {
    const item = /** @type {import("./protocol.js").UserItem} */ (items[i]);
    const before = messages.at(-1);
    userAt = before?.role === "user" ? parts(before.content).length : 0;
    const text = userText(item);
    const pictures = item.images ?? [];
    if (pictures.length && shown(i)) push({ role: "user", content: [{ type: "text", text }, ...shownParts(pictures)] });
    else push({ role: "user", content: pictures.length ? `${text}\n\n${pictures.map(altText).join("\n")}` : text });
  };
  // Nothing from before the last clear (/clear) is sent. If the last compaction comes after it, everything before the
  // compaction is replaced by its summary, followed by the user message it kept unchanged.
  const cleared = items.findLastIndex((item) => item.type === "clear");
  const compacted = items.findLastIndex((item) => item.type === "compaction");
  const from = Math.max(cleared, compacted) + 1;
  const summary = compacted > cleared ? /** @type {import("./protocol.js").CompactionItem} */ (items[compacted]) : null;
  if (summary) {
    push({ role: "user", content: compactionText(summary.summary) });
    const kept = summary.keep ? items.findIndex((item) => item.id === summary.keep) : -1;
    if (kept >= 0 && kept < compacted && items[kept].type === "user") pushUser(kept);
  }
  /** Images from the tool results just pushed, sent after them as a user message (tool messages hold text only). */
  /** @type {import("./protocol.js").ImageRef[]} */
  let images = [];
  const flush = () => {
    if (!images.length) return;
    push({ role: "user", content: [{ type: "text", text: "The images from the tool results above:" }, ...shownParts(images)] });
    images = [];
  };
  // A call without a result (the turn was stopped before the call ran) is never sent, because the API would reject the
  // request.
  const answered = new Set(items.filter((item) => item.type === "tool_result").map((item) => item.call_id));
  for (let i = from; i < items.length; i++) {
    const item = items[i];
    if (item.type === "note") {
      flush();
      // inserted just before the user message it belongs to (the note was created when that message was sent),
      // otherwise sent as a separate message
      const note = { role: "user", content: `[Environment] ${item.text}` };
      const last = messages.at(-1);
      if (last?.role === "user" && items[i - 1]?.type === "user") {
        const all = parts(last.content);
        last.content = [...all.slice(0, userAt), ...parts(note.content), ...all.slice(userAt)];
      } else push(note);
    } else if (item.type === "user") {
      flush();
      pushUser(i);
    } else if (item.type === "assistant") {
      flush();
      // Without tool calls, the content is a string, even an empty one, because strict servers reject null there.
      /** @type {Record<string, unknown>} */
      const calls = item.tool_calls.filter((call) => answered.has(call.id));
      const message = { role: "assistant", content: item.text || (calls.length ? null : "") };
      if (reasoningField && item.thinking && item.model_id === modelId) message[reasoningField] = item.thinking;
      if (apiItems && item.api_items?.length && item.model_id === modelId) message.api_items = item.api_items;
      if (calls.length) {
        message.tool_calls = calls.map((call) => ({
          id: call.id, type: "function",
          function: { name: call.name, arguments: JSON.stringify(after[i] >= OLD_STEPS ? shortInput(call.input) : call.input) },
        }));
      }
      messages.push(message);
    } else if (item.type === "tool_result") {
      const pictures = item.images ?? [];
      if (pictures.length && shown(i)) {
        messages.push({ role: "tool", tool_call_id: item.call_id, content: after[i] >= OLD_STEPS ? shortResult(item.content) : item.content });
        images.push(...pictures);
      } else {
        const alts = pictures.map(altText).join("\n");
        const content = after[i] >= OLD_STEPS ? shortResult(item.content) : item.content;
        messages.push({ role: "tool", tool_call_id: item.call_id, content: alts ? `${content}\n\n${alts}` : content });
      }
    }
  }
  flush();
  return {
    model,
    messages,
    ...(tools.length ? { tools } : {}),
    stream: true,
    stream_options: { include_usage: true },
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  };
}

/** An old call's input, with long text arguments (a whole file, a long replacement) truncated. @param {Record<string, unknown>} input */
function shortInput(input) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] = typeof value === "string" && value.length > LONG
      ? `${value.slice(0, 600)}\n[… ${value.length - 600} more characters, left out of this old call …]`
      : value;
  }
  return out;
}

/** An old long tool result, truncated. @param {string} content */
function shortResult(content) {
  if (content.length <= LONG) return content;
  return `${content.slice(0, 1500)}\n[… ${content.length - 2000} characters of this old result left out: run the call again if you need them …]\n${content.slice(-500)}`;
}

/** A message's content as parts. @param {any} content @returns {any[]} */
function parts(content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** Images sent with a message, each after its src and size as text. @param {import("./protocol.js").ImageRef[]} images */
function shownParts(images) {
  return images.flatMap((image) => [{ type: "text", text: `[${image.src}, ${image.width}×${image.height} px]` },
    { type: "image_url", image_url: { url: `data:${image.mime};base64,${image.data}` } }]);
}

/** The text that replaces an image in later steps: its src. @param {import("./protocol.js").ImageRef} image */
export function altText(image) {
  return `[${image.src}]`;
}

/** The summary of a compacted session, in the form sent to the model. @param {string} summary */
export function compactionText(summary) {
  return "[Earlier conversation summary]\n\n" + summary;
}

/**
 * A user message in the form sent to the model: the text the user wrote, then one line naming the attached files, each
 * by its path and size (the tool descriptions say which tool reads which file).
 * @param {import("./protocol.js").UserItem} item
 */
export function userText(item) {
  const files = item.files || [];
  if (!files.length) return item.text;
  const named = files.map((f) => `${f.path} (${size(f.size)})`);
  return `${item.text}\n\n[Attached files: ${named.join("; ")}]`;
}

/** @param {number} n bytes */
function size(n) {
  for (const [unit, step] of /** @type {const} */ ([["MiB", 1024 * 1024], ["KiB", 1024]])) {
    if (n >= step) return `${(n / step).toFixed(1).replace(/\.0$/, "")} ${unit}`;
  }
  return `${n} bytes`;
}

/** Parses one streamed response. push() takes each event's data and returns its events (ModelEvent); result holds the
 *  whole step at the end. */
export class AnswerReader {
  /** @type {StepResult} */
  result = { text: "", thinking: "", tool_calls: [], finish: null, usage: null, done: false };
  /** @type {Map<number, RawToolCall>} */
  #calls = new Map();
  #callPrefix;

  /** @param {string} callPrefix prefix for generated ids of calls an API sends without an id; unique in the session */
  constructor(callPrefix) {
    this.#callPrefix = callPrefix;
  }

  /**
   * @param {string} data one Server-Sent Event's data
   * @returns {ModelEvent[]}
   */
  push(data) {
    if (this.result.done) return [];
    if (data === "[DONE]") {
      if (!this.result.finish) throw new ModelError("bad_response", "The model ended its answer without saying why.", true);
      this.result.done = true;
      return [];
    }
    let piece;
    try {
      piece = JSON.parse(data);
    } catch {
      throw new ModelError("bad_response", "The model sent something that is not JSON.", true, data);
    }
    if (!piece || typeof piece !== "object") throw new ModelError("bad_response", "The model sent an empty piece.", true, data);
    if (piece.error) throw apiError({ status: 200, body: data, inStream: true });
    /** @type {ModelEvent[]} */
    const events = [];
    const usage = piece.usage;
    if (usage && typeof usage === "object") {
      this.result.usage = { input_tokens: Number(usage.prompt_tokens) || 0, output_tokens: Number(usage.completion_tokens) || 0 };
      events.push({ type: "usage", ...this.result.usage });
    }
    const choice = Array.isArray(piece.choices) ? piece.choices.find((c) => (c?.index ?? 0) === 0) : null;
    if (!choice) return events;
    const delta = choice.delta || {};
    const thinking = (typeof delta.reasoning === "string" && delta.reasoning)
      || (typeof delta.reasoning_content === "string" && delta.reasoning_content) || "";
    if (thinking) {
      this.result.thinking += thinking;
      events.push({ type: "thinking_delta", text: thinking });
    }
    if (typeof delta.content === "string" && delta.content) {
      this.result.text += delta.content;
      events.push({ type: "text_delta", text: delta.content });
    }
    // The older single-call form (function_call) is one call at index 0.
    const parts = Array.isArray(delta.tool_calls) ? delta.tool_calls
      : delta.function_call && typeof delta.function_call === "object" ? [{ index: 0, function: delta.function_call }] : [];
    for (const part of parts) {
      const index = Number.isInteger(part?.index) ? part.index : this.#calls.size;
      let call = this.#calls.get(index);
      if (!call) {
        const name = part?.function?.name;
        if (typeof name !== "string" || !name) throw new ModelError("bad_response", "The model began a tool call without a name.", true);
        call = { id: typeof part.id === "string" && part.id ? part.id : `${this.#callPrefix}_${index + 1}`, name, arguments: "" };
        this.#calls.set(index, call);
        this.result.tool_calls.push(call);
        events.push({ type: "tool_call_start", call_id: call.id, name });
      }
      const more = part?.function?.arguments;
      if (typeof more === "string" && more) {
        call.arguments += more;
        events.push({ type: "tool_call_delta", call_id: call.id, text: more });
      }
    }
    if (choice.finish_reason) {
      const finish = Object.hasOwn(FINISH, choice.finish_reason) ? FINISH[choice.finish_reason] : null;
      if (!finish) throw new ModelError("bad_response", `The model ended its answer for a reason not known here (${choice.finish_reason}).`, true);
      if (finish === "tool_calls" && !this.result.tool_calls.length) {
        throw new ModelError("bad_response", "The model said it called tools, but sent no call.", true);
      }
      this.result.finish = finish;
      events.push({ type: "finish", reason: this.result.finish });
    }
    return events;
  }
}

/**
 * An error response from the model's API, or from the relay in front of it, unchanged. Nothing is interpreted from it
 * and no behavior changes because of it. The message is the HTTP status and the response's own error text (for the
 * relay, its error text only), taken from wherever the response has it, in any of these shapes: OpenAI's
 * {"error": {"message"}}, {"error": "…"}, FastAPI's {"detail": "…"} or [{"loc", "msg"}], {"message"}, {"errors": […]},
 * RFC 9457's {"title", "detail"}, plain text or an HTML page. answer is the whole response body, unchanged, for the
 * user to expand. Every such error is retryable (the user may have changed the model's settings in the meantime).
 * @param {{status: number, statusText?: string, body: string, fromApi?: boolean, inStream?: boolean, within?: string}} input
 *   body: the response text (in a stream, the event's data); fromApi false: the error response came from the relay
 *   (server/relays/model.mjs), not from the model's API; inStream: an error the API sent inside its streamed response;
 *   within: the key under which the error text is found when it is not at the top level of the JSON (for a Responses
 *   event, "response")
 */
export function apiError({ status, statusText = "", body, fromApi = true, inStream = false, within = "" }) {
  /** @type {any} */
  let json;
  if (body.trim()) {
    try {
      json = JSON.parse(body);
    } catch { /* plain text or an HTML page */ }
  }
  let words = clip(json === undefined ? plainWords(body) : wordsIn(within ? json?.[within] : json), 600);
  const phrase = `${status}${statusText ? ` ${statusText}` : ""}`;
  if (words === statusText || words === phrase) words = ""; // a page that only repeats the status (nginx's "502 Bad Gateway")
  // the relay's own error responses give its error text only ("Could not reach host (ECONNREFUSED)."); the API's give
  // status and error text
  const message = inStream ? `Error: ${words || "(no words)"}` : !fromApi && words ? words : `${phrase}${words ? `: ${words}` : ""}`;
  return new ModelError("api", message, true, body);
}

/** @param {string} text @param {number} most */
const clip = (text, most) => (text.length > most ? `${text.slice(0, most)}…` : text);

/** A response's own error text, from JSON in any of the shapes above ("" if it has none). @param {unknown} value */
function wordsIn(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return depth ? String(value) : "";
  if (Array.isArray(value)) return [...new Set(value.map((one) => wordsIn(one, depth + 1)).filter(Boolean))].join("; ");
  if (typeof value !== "object") return "";
  const o = /** @type {Record<string, unknown>} */ (value);
  if (typeof o.msg === "string") return Array.isArray(o.loc) ? `${o.loc.join(".")}: ${o.msg.trim()}` : o.msg.trim();
  if (typeof o.title === "string" && typeof o.detail === "string") return `${o.title.trim()}: ${o.detail.trim()}`;
  for (const key of ["error", "detail", "message", "errors", "error_description", "error_message"]) {
    const found = wordsIn(o[key], depth + 1);
    if (found) return found;
  }
  return "";
}

/** The text of a plain-text response; for an HTML page, its title, otherwise its text. @param {string} text */
function plainWords(text) {
  if (/<(!doctype|html|head|body)\b/i.test(text)) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]?.trim();
    if (title) return title;
    text = text.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ");
  }
  return text.replace(/\s+/g, " ").trim();
}
