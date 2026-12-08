// @ts-check
/**
 * The data types of a session as this page stores it (runtime/store.js) and renders it (core/session.js).
 *
 * @typedef {{id: string, title: string, created_at: number, updated_at: number}} Session
 *   a session in the list; times are in seconds
 * @typedef {{path: string}} FileEntry   a file of a session, as the sandbox lists it
 * @typedef {{wid: string, workspace: string, path: string, size: number, sha256?: string}} AttachedFile
 *   a file attached to a message: its path in the session and its size (wid and workspace are empty here)
 * @typedef {{id: string, name: string, input: Record<string, unknown>}} ToolCall
 * @typedef {{id: string, label: string, src: string, mime: string, data: string, width: number, height: number}} ImageRef
 *   an image sent to the model (base64 data) in the step after it arrived and replaced by its src in later steps
 *   (core/openai.js); src: its source in the session's files ("plan.pdf#page=2&box=…", "photo.jpg")
 * @typedef {{id: string, type: "user", text: string, files?: AttachedFile[], images?: ImageRef[]}} UserItem
 * @typedef {{id: string, type: "assistant", model_id: string, text: string, thinking: string,
 *            tool_calls: ToolCall[], status: "complete" | "cancelled", api_items?: object[], stats?: Stats}} AssistantItem
 *   api_items: items a model on the Responses API requires to be sent back (its encrypted reasoning; core/responses.js)
 * @typedef {{at: number, ms: number, first_ms?: number, input_tokens?: number, output_tokens?: number}} Stats
 *   statistics of a step or a tool call: when it began (ms since the Unix epoch), its duration, the time until the
 *   model's first output, and the token counts the API reported; stored for the session's export, never sent
 * @typedef {{id: string, type: "tool_result", call_id: string, content: string, is_error: boolean,
 *            display?: unknown, images?: ImageRef[], stats?: Stats}} ToolResultItem
 *   content: the text sent to the model; display: what the call's card shows, if it differs from content; images:
 *   the images the call sent to the model (view_image)
 * @typedef {{id: string, type: "compaction", summary: string, tokens_before?: number, auto?: boolean,
 *            keep?: string}} CompactionItem
 *   a summary of the session before it; the model receives the summary instead of everything before it. keep: the id
 *   of the user message that had no reply yet, which the model receives unchanged after the summary
 * @typedef {{id: string, type: "clear"}} ClearItem   a context clear (/clear); nothing before it is sent to the model
 * @typedef {{id: string, type: "note", text: string, label?: string}} NoteItem   an [Environment] note sent to the
 *   model (runtime/state.js): the session's settings and the user's changes to them, as a user message that starts
 *   with "[Environment]"; label: a short form of the same, shown to the user ("Allowed example.org")
 * @typedef {UserItem | AssistantItem | ToolResultItem | CompactionItem | ClearItem | NoteItem} Item
 * @typedef {{type: "turn", id: string, by?: string, at?: number, model: string, status: "done" | "stopped" | "failed",
 *            items: Item[], usage?: {input_tokens: number, output_tokens: number} | null,
 *            error?: {code: string, message: string, retryable: boolean, answer?: string} | null}} Turn
 *   One turn of a session: from a message (or Continue) until the model's final reply, Stop, or a failure. The server
 *   sets by and at.
 */

export {};
