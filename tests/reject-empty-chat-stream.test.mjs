import assert from "node:assert/strict";
import test from "node:test";
import { rejectEmptyChatStream } from "../open-sse/utils/rejectEmptyChatStream.js";
import { sseChunk } from "../open-sse/utils/sse.js";

const done = "data: [DONE]\n\n";
const choice = (delta, finish_reason = null) => sseChunk({
  choices: [{ index: 0, delta, finish_reason }],
});

async function stream(input) {
  const bytes = new TextEncoder().encode(input);
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  return new Response(rejectEmptyChatStream(body)).text();
}

test("surfaces a reasoning-only stop as an error with a terminal marker", async () => {
  const reasoning = choice({ reasoning_content: "Thinking" });
  const output = await stream(reasoning + choice({ content: " " }, "stop") + done);
  const error = JSON.parse(output.split("\n").find(line => line.startsWith('data: {"error"')).slice(6));
  assert.equal(error.error.code, "empty_completion");
  assert.ok(output.startsWith(reasoning));
  assert.ok(output.endsWith(done));
  assert.doesNotMatch(output, /"finish_reason":"stop"/);
});

test("preserves text, tool calls, refusals, errors, and other finish reasons", async () => {
  const stop = choice({}, "stop");
  const scenarios = [
    choice({ content: "こんにちは" }) + stop,
    choice({ tool_calls: [{ index: 0, id: "call_1" }] }) + stop,
    choice({ refusal: "I can't help with that." }) + stop,
    sseChunk({ error: { message: "Upstream error" } }) + stop,
    choice({ reasoning_content: "Thinking" }) + choice({}, "length"),
  ];
  for (const input of scenarios) {
    assert.equal(await stream(input + done), input + done);
  }
});
