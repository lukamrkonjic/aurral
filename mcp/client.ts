import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../lib/isRecord.ts";

export const KEY_PLACEHOLDER = "PASTE_YOUR_KEY_HERE";
const REQUEST_TIMEOUT_MS = 60_000;

/** A failure the agent can read and act on. */
export class AurralError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "AurralError";
    this.status = status;
  }
}

export const asText = (value: unknown) => (typeof value === "string" ? value.trim() : "");
export const asNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
export const asRecords = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);

export const settingsPath = () =>
  process.env.AURRAL_MCP_SETTINGS || join(homedir(), ".aurral-mcp", "settings.json");

async function readSettingsFile(path: string) {
  const content = await readFile(path, "utf8").catch(() => null);
  if (content === null) return {};
  try {
    // Notepad can save a byte order mark, which JSON.parse rejects.
    const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
    if (isRecord(parsed)) return parsed;
  } catch {}
  throw new AurralError(`${path} is not valid JSON. It needs "url" and "apiKey".`);
}

// Settings are read for every request, so a new key works without restarting the agent.
async function readSettings() {
  const path = settingsPath();
  const file = await readSettingsFile(path);
  const address = process.env.AURRAL_URL || asText(file.url);
  const apiKey = process.env.AURRAL_API_KEY || asText(file.apiKey);
  if (!apiKey || apiKey === KEY_PLACEHOLDER) {
    throw new AurralError(
      `Aurral has no API key yet. Ask the user to copy their key from Aurral (Settings > Profile > Security & access) into "apiKey" in ${path}. Do not ask them to paste it in the chat.`,
    );
  }
  if (!URL.canParse(address) || !/^https?:$/.test(new URL(address).protocol)) {
    throw new AurralError(`Set "url" in ${path} to Aurral's address, such as http://nas:3001.`);
  }
  return { url: address.replace(/\/+$/, ""), apiKey };
}

function failureMessage(status: number, data: unknown) {
  if (status === 401) {
    return `Aurral rejected the API key. Ask the user to copy it again from Settings > Profile > Security & access into ${settingsPath()}.`;
  }
  const details = isRecord(data)
    ? [...new Set([asText(data.error), asText(data.message)])].filter(Boolean).join(": ")
    : "";
  return `Aurral answered ${status}${details && `: ${details}`}`;
}

type RequestOptions = {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
};

export async function request(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  { query = {}, body }: RequestOptions = {},
): Promise<unknown> {
  const { url, apiKey } = await readSettings();
  const target = new URL(`${url}/api${path}`);
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") target.searchParams.set(name, String(value));
  }
  const headers = new Headers({ Accept: "application/json", "X-Api-Key": apiKey });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  let response: Response;
  try {
    response = await fetch(target, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect would hand the key to another address.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new AurralError(
      timedOut
        ? `Aurral at ${target.origin} took too long to answer.`
        : `Could not reach Aurral at ${target.origin}. Check that it is running and that this computer is on the same network.`,
    );
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new AurralError(failureMessage(response.status, data), response.status);
  return data;
}
