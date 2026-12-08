// @ts-check
/**
 * Estimates how full a model's context is: the size in tokens of the next step's request, split by content
 * (instructions and tools, the session's notes, messages, tool results, images). The estimate is computed from
 * characters (and for an image, from its pixels); the model's own token count of the last step (usage) calibrates it,
 * so after each step the total matches the model's count. It uses no DOM and no network.
 */

export const CHARS_PER_TOKEN = 3.3; // an initial estimate before the model has reported a token count
const PIXELS_PER_TOKEN = 784; // 28 x 28 pixels per token, as Qwen-VL counts; other models use similar values

/**
 * @typedef {{instructions: number, notes: number, messages: number, results: number, images: number}} Parts
 *   notes: the session's notes (NOTES.md), as included in the [Environment] notes sent to the model (runtime/state.js)
 * @param {any} request a Chat Completions request (core/openai.js buildRequest)
 * @param {number} [ratio] the model's tokens per estimated token, from the last step
 * @returns {{total: number, parts: Parts, imageCount: number}}
 */
export function estimate(request, ratio = 1) {
  /** @type {Parts} */
  const chars = { instructions: 0, notes: 0, messages: 0, results: 0, images: 0 };
  let imageTokens = 0;
  let imageCount = 0;
  if (request.tools) chars.instructions += JSON.stringify(request.tools).length;
  for (const message of request.messages ?? []) {
    if (message.role === "system") { // the instructions, the same text in every session
      chars.instructions += String(message.content ?? "").length;
      continue;
    }
    const where = message.role === "tool" ? "results" : "messages";
    /** Counts a text; the session notes part of an [Environment] note counts under notes. @param {string} text */
    const count = (text) => {
      if (where === "messages" && text.startsWith("[Environment] ")) {
        const notesAt = text.indexOf("\nSession notes (NOTES.md):\n");
        const notes = notesAt < 0 ? 0 : text.length - notesAt;
        chars.notes += notes;
        chars.messages += text.length - notes;
      } else chars[where] += text.length;
    };
    if (typeof message.content === "string") count(message.content);
    else if (Array.isArray(message.content)) {
      let size = null;
      for (const part of message.content) {
        if (part.type === "text") {
          count(part.text);
          const px = /(\d+)×(\d+) px\]$/.exec(part.text);
          size = px ? Number(px[1]) * Number(px[2]) : null;
        } else if (part.type === "image_url") {
          imageCount++;
          imageTokens += size ? size / PIXELS_PER_TOKEN : 1500;
        }
      }
    }
    for (const call of message.tool_calls ?? []) chars.messages += call.function.arguments.length + call.function.name.length + 20;
    chars[where] += 8; // overhead of the message structure
  }
  /** @type {Parts} */
  const parts = {
    instructions: (chars.instructions / CHARS_PER_TOKEN) * ratio,
    notes: (chars.notes / CHARS_PER_TOKEN) * ratio,
    messages: (chars.messages / CHARS_PER_TOKEN) * ratio,
    results: (chars.results / CHARS_PER_TOKEN) * ratio,
    images: imageTokens * ratio,
  };
  const total = Object.values(parts).reduce((sum, n) => sum + n, 0);
  return { total, parts, imageCount };
}

/** "45.2k", "980" @param {number} tokens */
export function tokensText(tokens) {
  if (tokens >= 100_000) return `${Math.round(tokens / 1000)}k`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(tokens));
}
