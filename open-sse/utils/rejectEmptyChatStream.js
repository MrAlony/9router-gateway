import { sseChunk } from "./sse.js";

// The chat transformer emits JSON data on individual lines. Inspect the
// client-facing stream so reasoning and usage cannot count as a reply.
export function rejectEmptyChatStream(body) {
  let pending = "";
  let hasReply = false;
  let hasTerminal = false;

  function checkLine(line) {
    if (hasTerminal || !line.startsWith("data:")) return line;

    let chunk;
    try {
      chunk = JSON.parse(line.slice(5));
    } catch {
      return line;
    }

    if (chunk?.error || chunk?.choices?.length > 1) hasTerminal = true;
    const choice = chunk?.choices?.[0];
    if (hasTerminal || !choice) return line;

    const { content, refusal, tool_calls, function_call, audio } = choice.delta || {};
    hasReply ||= Boolean(
      (typeof content === "string" ? content.trim() : content?.length)
      || refusal || tool_calls?.length || function_call || audio
    );
    if (!choice.finish_reason) return line;

    hasTerminal = true;
    if (choice.finish_reason !== "stop" || hasReply) return line;

    return sseChunk({
      error: {
        message: "The upstream model stopped without returning an answer or a tool call.",
        type: "empty_completion",
        code: "empty_completion",
      },
    });
  }

  return body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TransformStream({
      transform(chunk, controller) {
        pending += chunk;
        let end;
        while ((end = pending.indexOf("\n")) !== -1) {
          controller.enqueue(checkLine(pending.slice(0, end + 1)));
          pending = pending.slice(end + 1);
        }
      },
      flush(controller) {
        if (pending) controller.enqueue(checkLine(pending));
      },
    }))
    .pipeThrough(new TextEncoderStream());
}
