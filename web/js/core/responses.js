// @ts-check
/**
 * OpenAI's Responses API (POST <base URL>/responses), for a model the user configured to use it (Advanced › API in the
 * model's form); newer OpenAI models on Chat Completions reject function tools combined with thinking.
 * Every request is built as Chat Completions (core/openai.js); for such a model this module converts the request into
 * a Responses request and parses the streamed response into the same events and step (core/openai.js AnswerReader).
 * It uses no DOM and no network.
 *
 * The model's thinking is sent back to it. Nothing is stored at the API (store: false), so the API sends its thinking
 * encrypted with each response (include: reasoning.encrypted_content). It is stored on the step
 * (AssistantItem.api_items), and later requests send it back before that step's calls, to the same model only.
 * The user sees only the API's summary of the thinking (reasoning.summary: auto).
 *
 * @typedef {import("./openai.js").ModelEvent} ModelEvent
 * @typedef {import("./openai.js").StepResult} StepResult
 * @typedef {import("./openai.js").RawToolCall} RawToolCall
 */
import { ModelError, apiError } from "./openai.js";

/**
 * Converts a Chat Completions request (core/openai.js buildRequest, with the effort set) into a Responses request.
 * Fields it does not handle (the effort fields, as the user named them) are passed through unchanged; summary: auto is
 * added to reasoning. max_tokens is left out because in the Responses API the limit includes the model's thinking, and
 * a limit sized for a short reply (a title) would truncate the thinking before the reply.
 * @param {any} request
 */
export function toResponses(request) {
  const { model, messages = [], tools = [], stream: _stream, stream_options: _options, max_tokens: _max,
    reasoning, ...rest } = request;
  /** @type {string[]} */
  const instructions = [];
  /** @type {any[]} */
  const input = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") instructions.push(textOf(message.content));
    else if (message.role === "user") input.push({ role: "user", content: userContent(message.content) });
    else if (message.role === "assistant") {
      /** @type {any[]} */
      const kept = Array.isArray(message.api_items) ? message.api_items : [];
      const text = textOf(message.content);
      // its reasoning items, before the output that followed them (never alone, because the API rejects reasoning
      // items without the output that followed them)
      if (text || message.tool_calls?.length) input.push(...kept.filter((item) => item?.type === "reasoning"));
      if (text) input.push({ role: "assistant", content: text });
      for (const call of message.tool_calls ?? []) {
        const id = kept.find((item) => item?.type === "function_call" && item.call_id === call.id)?.id;
        input.push({ type: "function_call", ...(id ? { id } : {}), call_id: call.id, name: call.function.name,
          arguments: call.function.arguments });
      }
    } else if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: textOf(message.content) });
    }
  }
  return {
    model,
    ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}),
    input,
    // strict: false, as on Chat Completions (the Responses API makes functions strict by default)
    ...(tools.length ? { tools: tools.map((/** @type {any} */ tool) => ({ type: "function", name: tool.function.name,
      description: tool.function.description, parameters: tool.function.parameters, strict: false })) } : {}),
    reasoning: { ...(reasoning ?? {}), summary: "auto" },
    store: false,
    include: ["reasoning.encrypted_content"],
    stream: true,
    ...rest,
  };
}

/** A message's content as text. @param {unknown} content */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text").map((part) => part.text).join("\n\n");
}

/** A user message's content: text, or text and images. @param {unknown} content */
function userContent(content) {
  if (!Array.isArray(content)) return textOf(content);
  return content.map((part) => part?.type === "image_url"
    ? { type: "input_image", image_url: part.image_url?.url ?? part.image_url, detail: part.image_url?.detail ?? "auto" }
    : { type: "input_text", text: String(part?.text ?? "") });
}

/** Parses one streamed response from the Responses API into the same events and step as core/openai.js AnswerReader. */
export class ResponsesReader {
  /** @type {StepResult} */
  result = { text: "", thinking: "", tool_calls: [], finish: null, usage: null, done: false, api_items: [] };
  /** the calls by the API's item id, which the argument deltas reference @type {Map<string, RawToolCall>} */
  #calls = new Map();
  #callPrefix;
  #refused = false;

  /** @param {string} callPrefix prefix for generated ids of calls the API sends without an id */
  constructor(callPrefix) {
    this.#callPrefix = callPrefix;
  }

  /**
   * @param {string} data one Server-Sent Event's data
   * @returns {ModelEvent[]}
   */
  push(data) {
    if (this.result.done || data === "[DONE]") return [];
    let piece;
    try {
      piece = JSON.parse(data);
    } catch {
      throw new ModelError("bad_response", "The model sent something that is not JSON.", true, data);
    }
    if (!piece || typeof piece !== "object") throw new ModelError("bad_response", "The model sent an empty chunk.", true, data);
    /** @type {ModelEvent[]} */
    const events = [];
    const thinking = (/** @type {string} */ text) => {
      if (!text) return;
      this.result.thinking += text;
      events.push({ type: "thinking_delta", text });
    };
    switch (piece.type) {
      case "error":
        throw apiError({ status: 200, body: data, inStream: true });
      case "response.failed":
        throw apiError({ status: 200, body: data, inStream: true, within: "response" });
      case "response.reasoning_summary_part.added": // a new paragraph of the summary
        if (this.result.thinking && !this.result.thinking.endsWith("\n\n")) thinking("\n\n");
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": // the thinking itself, from APIs that send it (vLLM)
        thinking(typeof piece.delta === "string" ? piece.delta : "");
        break;
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof piece.delta === "string" && piece.delta) {
          if (piece.type === "response.refusal.delta") this.#refused = true;
          this.result.text += piece.delta;
          events.push({ type: "text_delta", text: piece.delta });
        }
        break;
      case "response.output_item.added":
        if (piece.item?.type === "function_call") this.#call(piece.item, events);
        break;
      case "response.function_call_arguments.delta": {
        const call = this.#calls.get(String(piece.item_id));
        if (!call) throw new ModelError("bad_response", "The model sent arguments for an unknown tool call.", true);
        if (typeof piece.delta === "string" && piece.delta) {
          call.arguments += piece.delta;
          events.push({ type: "tool_call_delta", call_id: call.id, text: piece.delta });
        }
        break;
      }
      case "response.output_item.done": {
        const item = piece.item;
        if (item?.type === "function_call") {
          const call = this.#calls.get(String(item.id)) ?? this.#call(item, events);
          // the complete arguments, if the deltas did not include all of them
          if (typeof item.arguments === "string" && item.arguments.length > call.arguments.length && item.arguments.startsWith(call.arguments)) {
            const more = item.arguments.slice(call.arguments.length);
            call.arguments = item.arguments;
            events.push({ type: "tool_call_delta", call_id: call.id, text: more });
          }
          this.result.api_items?.push({ type: "function_call", id: item.id, call_id: call.id });
        } else if (item?.type === "reasoning" && typeof item.encrypted_content === "string") {
          // stored to be sent back to the model (only with its encrypted content, since nothing is stored at the API)
          this.result.api_items?.push({ type: "reasoning", id: item.id, summary: item.summary ?? [],
            encrypted_content: item.encrypted_content });
        }
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const response = piece.response ?? {};
        const usage = response.usage;
        if (usage && typeof usage === "object") {
          this.result.usage = { input_tokens: Number(usage.input_tokens) || 0, output_tokens: Number(usage.output_tokens) || 0 };
          events.push({ type: "usage", ...this.result.usage });
        }
        const reason = response.incomplete_details?.reason;
        this.result.finish = piece.type === "response.incomplete"
          ? (reason === "content_filter" ? "refusal" : "max_tokens")
          : this.#refused ? "refusal" : this.result.tool_calls.length ? "tool_calls" : "end";
        events.push({ type: "finish", reason: this.result.finish });
        this.result.done = true;
        break;
      }
      default: // other events (created, in progress, parts added and done) carry no new information
    }
    return events;
  }

  /** Registers a call the API started. @param {any} item @param {ModelEvent[]} events */
  #call(item, events) {
    const name = item.name;
    if (typeof name !== "string" || !name) throw new ModelError("bad_response", "The model began a tool call without a name.", true);
    /** @type {RawToolCall} */
    const call = { id: typeof item.call_id === "string" && item.call_id ? item.call_id : `${this.#callPrefix}_${this.#calls.size + 1}`,
      name, arguments: typeof item.arguments === "string" ? item.arguments : "" };
    this.#calls.set(String(item.id ?? call.id), call);
    this.result.tool_calls.push(call);
    events.push({ type: "tool_call_start", call_id: call.id, name });
    if (call.arguments) events.push({ type: "tool_call_delta", call_id: call.id, text: call.arguments });
    return call;
  }
}
