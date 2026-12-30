import { spawn } from "node:child_process";
import * as v from "valibot";
import { asAppError } from "../../../lib/errors.ts";
import { http } from "../../../lib/http.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { APP_NAME, APP_VERSION } from "../../config/constants.ts";
import { lenient, readOne } from "../integrationData.ts";
import createRateLimiter from "./rateLimiter.ts";

const ACOUSTID_LOOKUP_URL = "https://api.acoustid.org/v2/lookup";
const FINGERPRINT_SECONDS = 120;
const FINGERPRINT_TIMEOUT_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 15_000;
const BUSY_WAITS_MS = [2_000, 5_000, 15_000];

// AcoustID asks for at most three requests a second.
const acoustidLimiter = createRateLimiter(350);

const WRONG_APP_KEY = 4;
const WRONG_USER_KEY = 6;
const USER_KEY_REQUIRED = 21;

const releaseGroupSchema = v.looseObject({
  id: v.string(),
  title: lenient(v.string()),
  type: lenient(v.string()),
  secondarytypes: lenient(v.array(v.string())),
});

const recordingSchema = v.looseObject({
  id: v.string(),
  title: lenient(v.string()),
  duration: lenient(v.number()),
  artists: lenient(v.array(v.looseObject({ id: lenient(v.string()), name: lenient(v.string()) }))),
  releasegroups: lenient(v.array(releaseGroupSchema)),
});

const lookupSchema = v.looseObject({
  status: v.optional(v.string()),
  error: lenient(v.looseObject({ code: lenient(v.number()), message: lenient(v.string()) })),
  results: lenient(
    v.array(
      v.looseObject({
        score: v.number(),
        recordings: lenient(v.array(recordingSchema)),
      }),
    ),
  ),
});

export type SoundMatch = {
  recordingMbid: string;
  title: string;
  artists: { mbid: string | null; name: string }[];
  durationMs: number | null;
  score: number;
  albums: { mbid: string; title: string; type: string; secondaryTypes: string[] }[];
};

// Stops a whole check, because every later song would fail the same way.
export class SoundLookupError extends Error {}

export function acoustidKeys() {
  return {
    app: process.env.ACOUSTID_API_KEY?.trim() || null,
    user: process.env.ACOUSTID_USER_KEY?.trim() || null,
  };
}

// ffmpeg carries the same Chromaprint library as AcoustID's own fpcalc.
export async function fingerprintAudio(filePath: string): Promise<string | null> {
  const child = spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      filePath,
      "-map",
      "0:a:0",
      "-t",
      String(FINGERPRINT_SECONDS),
      "-f",
      "chromaprint",
      "-fp_format",
      "base64",
      "-",
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), FINGERPRINT_TIMEOUT_MS);
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  }).finally(() => clearTimeout(timer));
  return code === 0 ? output.trim() || null : null;
}

async function requestLookup(fingerprint: string, durationMs: number) {
  const keys = acoustidKeys();
  if (!keys.app) throw new SoundLookupError("Add an AcoustID application key first.");
  const headers: Record<string, string> = {
    "User-Agent": `${APP_NAME}/${APP_VERSION}`,
    "Acoustid-App-Key": keys.app,
    ...(keys.user && { "Acoustid-User-Key": keys.user }),
  };
  return acoustidLimiter.schedule(() =>
    http.post(
      ACOUSTID_LOOKUP_URL,
      new URLSearchParams({
        format: "json",
        meta: "recordings releasegroups compress",
        duration: String(Math.round(durationMs / 1000)),
        fingerprint,
      }),
      {
        headers,
        timeoutMs: LOOKUP_TIMEOUT_MS,
        okStatus: (status) => status < 500 && status !== 429,
      },
    ),
  );
}

async function requestPatiently(fingerprint: string, durationMs: number) {
  for (const waitMs of BUSY_WAITS_MS) {
    try {
      return await requestLookup(fingerprint, durationMs);
    } catch (error) {
      if (error instanceof SoundLookupError) throw error;
      acoustidLimiter.pauseFor(waitMs);
    }
  }
  try {
    return await requestLookup(fingerprint, durationMs);
  } catch (error) {
    if (error instanceof SoundLookupError) throw error;
    const status = asAppError(error)?.response?.status;
    throw new SoundLookupError(
      status === 429
        ? "AcoustID is busy and asked Aurral to slow down. Try again later."
        : "AcoustID is not answering. Try again later.",
      { cause: error },
    );
  }
}

function refusal(error: { code?: number; message?: string } | undefined) {
  if (error?.code === WRONG_APP_KEY) return "AcoustID did not accept the application key.";
  if (error?.code === WRONG_USER_KEY) return "AcoustID did not accept the user key.";
  if (error?.code === USER_KEY_REQUIRED) return "AcoustID now needs a user key as well.";
  return `AcoustID refused the lookup: ${error?.message || "no reason given"}`;
}

export async function lookupSound(fingerprint: string, durationMs: number): Promise<SoundMatch[]> {
  const response = await requestPatiently(fingerprint, durationMs);
  const body = readOne(lookupSchema, response.data, { service: "AcoustID", endpoint: "/lookup" });
  if (body.status !== "ok") throw new SoundLookupError(refusal(body.error));
  return (body.results ?? [])
    .toSorted((left, right) => right.score - left.score)
    .flatMap((result) =>
      (result.recordings ?? []).flatMap((recording) => {
        if (!UUID_REGEX.test(recording.id) || !recording.title) return [];
        return [
          {
            recordingMbid: recording.id.toLowerCase(),
            title: recording.title,
            artists: (recording.artists ?? []).flatMap((artist) =>
              artist.name ? [{ mbid: artist.id?.toLowerCase() ?? null, name: artist.name }] : [],
            ),
            durationMs: recording.duration ? recording.duration * 1000 : null,
            score: result.score,
            albums: (recording.releasegroups ?? []).map((group) => ({
              mbid: group.id.toLowerCase(),
              title: group.title ?? "",
              type: group.type ?? "",
              secondaryTypes: group.secondarytypes ?? [],
            })),
          },
        ];
      }),
    );
}
