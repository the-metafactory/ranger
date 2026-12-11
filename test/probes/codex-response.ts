const message = { id: "msg_probe", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "RANGER_BRIDGE_OK", annotations: [] }] };

export function codexResponse(model: string, command?: string): Response {
 const item = command === undefined ? message : {
  id: "fc_probe", type: "function_call", call_id: "call_probe", name: "exec_command", arguments: JSON.stringify({ cmd: command }), status: "completed",
 };
 const response = { id: command === undefined ? "resp_probe" : "resp_tool", model, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
 const events = [
  { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.completed", response },
 ];
 return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

export function reportedCommit(input: unknown): boolean {
 return Array.isArray(input) && input.some(item => item?.type === "function_call_output" && item.call_id === "call_probe" &&
  typeof item.output === "string" && item.output.trimEnd().endsWith("\nCOMMIT_CONFIRMED"));
}
