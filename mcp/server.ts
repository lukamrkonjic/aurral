#!/usr/bin/env node
import { createInterface } from "node:readline";
import { isRecord } from "../lib/isRecord.ts";
import { AurralError } from "./client.ts";
import { INSTRUCTIONS, TOOLS } from "./tools.ts";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const send = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const answerText = (text: string, isError = false) => ({
  content: [{ type: "text", text }],
  ...(isError && { isError }),
});

// Changes run one after another, so two edits of one playlist can't overtake each other.
let lastChange: Promise<unknown> = Promise.resolve();

async function callTool(params: Record<string, unknown>) {
  const tool = TOOLS.find(({ name }) => name === params.name);
  if (!tool) return answerText(`There is no tool called "${String(params.name)}".`, true);
  const run = async () => {
    try {
      return answerText(await tool.run(isRecord(params.arguments) ? params.arguments : {}));
    } catch (error) {
      if (!(error instanceof AurralError)) console.error(error);
      return answerText(error instanceof Error ? error.message : "The tool failed.", true);
    }
  };
  if (tool.annotations.readOnlyHint) return run();
  const change = lastChange.then(run);
  lastChange = change;
  return change;
}

function initialize(params: Record<string, unknown>) {
  const requested = PROTOCOL_VERSIONS.find((version) => version === params.protocolVersion);
  return {
    protocolVersion: requested ?? PROTOCOL_VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: "aurral", title: "Aurral", version: "1.0.0" },
    instructions: INSTRUCTIONS,
  };
}

const methods: Record<string, (params: Record<string, unknown>) => unknown> = {
  initialize,
  ping: () => ({}),
  "tools/list": () => ({ tools: TOOLS.map(({ run: _run, ...tool }) => tool) }),
  "tools/call": callTool,
};

async function handle(line: string) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: "Send one JSON-RPC message per line" } });
    return;
  }
  if (!isRecord(message) || typeof message.method !== "string") return;
  const { id, method } = message;
  if (id === undefined || id === null) return;
  const run = Object.hasOwn(methods, method) ? methods[method] : undefined;
  if (!run) {
    send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
    return;
  }
  send({ id, result: await run(isRecord(message.params) ? message.params : {}) });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim()) void handle(line);
}
