import { spawn } from "node:child_process";

const FINGERPRINT_SECONDS = 120;
const FINGERPRINT_TIMEOUT_MS = 60_000;

// ffmpeg carries the same Chromaprint library as AcoustID's own fpcalc.
async function runChromaprint(filePath: string, format: "base64" | "raw") {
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
      format,
      "-",
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), FINGERPRINT_TIMEOUT_MS);
  const code = await new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  }).finally(() => clearTimeout(timer));
  return code === 0 ? Buffer.concat(chunks) : null;
}

export async function fingerprintAudio(filePath: string): Promise<string | null> {
  return (await runChromaprint(filePath, "base64"))?.toString("utf8").trim() || null;
}

const FRAME_BYTES = 4;
const FEWEST_FRAMES = 16;
const FRAMES_PER_SECOND = 8;
const MOST_SHIFT = 10 * FRAMES_PER_SECOND;
const SMALLEST_OVERLAP = 0.6;

export type SoundPrint = Uint32Array;

// The fingerprint as one number for each eighth of a second, to compare two
// files without asking AcoustID.
export async function readSoundPrint(filePath: string): Promise<SoundPrint | null> {
  const bytes = await runChromaprint(filePath, "raw");
  const frames = Math.floor((bytes?.length ?? 0) / FRAME_BYTES);
  if (!bytes || frames < FEWEST_FRAMES) return null;
  return Uint32Array.from({ length: frames }, (_, index) =>
    bytes.readUInt32LE(index * FRAME_BYTES),
  );
}

function countBits(value: number) {
  let bits = value - ((value >>> 1) & 0x55555555);
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
  return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function gapAt(left: SoundPrint, right: SoundPrint, shift: number) {
  const from = Math.max(0, shift);
  const to = Math.min(left.length, right.length + shift);
  let bits = 0;
  for (let index = from; index < to; index += 1)
    bits += countBits((left[index] ?? 0) ^ (right[index - shift] ?? 0));
  return bits / (32 * (to - from));
}

// The share of fingerprint bits that differ where the two line up best, since
// one copy can start with a longer silence. Different songs differ in almost
// half of them.
export function soundGap(left: SoundPrint, right: SoundPrint) {
  const shortest = Math.min(left.length, right.length);
  const reach = Math.min(MOST_SHIFT, Math.floor(shortest * (1 - SMALLEST_OVERLAP)));
  let smallest = 1;
  for (let shift = -reach; shift <= reach; shift += 1)
    smallest = Math.min(smallest, gapAt(left, right, shift));
  return smallest;
}
