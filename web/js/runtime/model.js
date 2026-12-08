// @ts-check
/**
 * One model step, called from the browser. The request goes through the model relay; the response streams back and is
 * emitted as events (ModelEvent) while it arrives, then the complete step is returned. Stop is the caller's
 * AbortSignal. Aborting it ends the stream here, and the relay then ends the call to the model API.
 *
 * Errors and how they are reported (nothing is interpreted from a response, and nothing is changed because of one):
 * - the model API, or the relay on the way to it, returns an error: core/openai.js apiError, with the whole response;
 * - the API sends an error after its response began: the same, after the events that did arrive;
 * - the stream ends without "[DONE]" (the connection was lost or the API closed it): ModelError "interrupted".
 *
 * @typedef {import("../core/openai.js").ModelEvent} ModelEvent
 * @typedef {import("../core/openai.js").StepResult} StepResult
 */
import { AnswerReader, ModelError, apiError } from "../core/openai.js";
import { ResponsesReader, toResponses } from "../core/responses.js";
import { SseParser } from "../core/sse.js";
import { modelKey } from "./connection.js";

/**
 * @param {{connection: import("./connection.js").Connection | null, request: object, callPrefix: string,
 *          signal?: AbortSignal, onEvent?: (event: ModelEvent) => void}} input
 *   connection: the model the session uses (runtime/connection.js); request: from core/openai.js buildRequest;
 *   callPrefix: the prefix for ids of tool calls that an API sends without an id
 * @returns {Promise<StepResult>}
 */
export async function runModelStep({ connection, request, callPrefix, signal, onEvent = () => {} }) {
  if (!connection || (!connection.url && !connection.preset)) {
    throw new ModelError("auth", "No model connected. Choose one in the model menu.", false);
  }
  const key = await modelKey(connection); // the user is asked for it if this page does not have it
  signal?.throwIfAborted();
  if (connection.keyed && !connection.preset && !key) {
    throw new ModelError("auth", `API key required for ${connection.name}. Send again to enter it.`, true);
  }
  // for a model whose API accepts tools only on its Responses API (connection.api), the request is sent in that format
  const responses = connection.api === "responses";
  const response = await fetch(new URL(responses ? "../../api/model/responses" : "../../api/model", import.meta.url), {
    method: "POST", signal, body: JSON.stringify(responses ? toResponses(request) : request),
    headers: { "content-type": "application/json", ...(connection.preset ? { "x-model-preset": connection.preset }
      : { "x-model-url": connection.url, ...(key ? { authorization: `Bearer ${key}` } : {}) }) },
  });
  /** The response body as text; an abort (Stop) during the read is rethrown. */
  const text = () => response.text().catch((error) => {
    if (signal?.aborted) throw error;
    return "";
  });
  if (!response.ok) {
    throw apiError({ status: response.status, statusText: response.statusText, body: await text(),
      fromApi: !response.headers.get("x-relay-error") });
  }
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "text/event-stream") {
    // not a stream; shown unchanged (some servers return a failure with status 200 and a JSON error)
    const body = await text();
    throw apiError({ status: response.status, statusText: response.statusText, body });
  }
  if (!response.body) throw new ModelError("bad_response", "The model sent no answer.", true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const answer = responses ? new ResponsesReader(callPrefix) : new AnswerReader(callPrefix);
  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ModelError("interrupted", "The connection was lost before the model finished.", true);
      }
      if (chunk.done) break;
      for (const data of parser.push(decoder.decode(chunk.value, { stream: true }))) {
        for (const event of answer.push(data)) {
          onEvent(event);
          signal?.throwIfAborted(); // Stop in the middle of a chunk; no later event is emitted
        }
      }
      if (answer.result.done) break;
    }
    for (const data of parser.push(decoder.decode())) {
      for (const event of answer.push(data)) {
        onEvent(event);
        signal?.throwIfAborted();
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  signal?.throwIfAborted();
  if (!answer.result.done) {
    throw new ModelError("interrupted", "The model's answer was cut off before it finished.", true);
  }
  return answer.result;
}
