// Install bisque-voice, the speech engine that narrates on the runner.
//
// This runs inside somebody else's CI, so it downloads one pinned tarball
// and checks its SHA-256 against a value committed here. It does not pipe a
// remote script into a shell: a maintainer reading this action can see
// exactly which bytes it fetches, and a change to what the server serves
// fails the job rather than running.
//
// The version and the checksums are the present skill's bisque-voice-pin.mjs,
// which its own install-voice command reads too, so the skill and this action
// install the same bytes. It is loaded when the install runs, not when this
// file is imported: the publish step imports this file first and checks that
// the agent left the skill alone second.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fail, run } from "./action-step.ts";

interface VoicePin {
  version: string;
  /** SHA-256 of each release tarball, from that version's latest.json. */
  checksums: Record<string, string>;
}

export async function voicePin(): Promise<VoicePin> {
  const skill = "../../skills/present/scripts/bisque-voice-pin.mjs";
  return (await import(skill)).VOICE_PIN;
}

/** The Rust target triple for a Node platform and architecture. */
export function targetTriple(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  const key = `${platform}/${arch}`;
  const triples: Record<string, string> = {
    "darwin/arm64": "aarch64-apple-darwin",
    "darwin/x64": "x86_64-apple-darwin",
    "linux/x64": "x86_64-unknown-linux-gnu",
    "linux/arm64": "aarch64-unknown-linux-gnu",
    "win32/x64": "x86_64-pc-windows-msvc",
  };
  const triple = triples[key];
  if (!triple) {
    throw new Error(
      `bisque-voice has no build for ${key}. It ships ${Object.values(triples).join(", ")}.`,
    );
  }
  return triple;
}

/** Where the installed binary lands, matching what the upstream installer does. */
export function binaryPath(home: string = homedir()): string {
  const name =
    process.platform === "win32" ? "bisque-voice.exe" : "bisque-voice";
  return join(home, ".bisque", "bin", name);
}

export function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Download, verify and unpack the pinned release. A no-op if it is present. */
export async function installBisqueVoice(
  home: string = homedir(),
): Promise<string> {
  const bin = binaryPath(home);
  if (existsSync(bin)) return bin;

  let triple: string;
  try {
    triple = targetTriple();
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  const { version, checksums } = await voicePin();
  const expected = checksums[triple];
  if (!expected)
    return fail(
      `No checksum recorded for ${triple}. Update bisque-voice-pin.mjs.`,
    );

  const url = `https://github.com/bisque-cloud/bisque-voice/releases/download/v${version}/bisque-voice-${triple}.tar.gz`;
  const staging = join(tmpdir(), `bisque-voice-${version}-${triple}`);
  const tarball = `${staging}.tar.gz`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  console.log(`bisque-voice ${version} for ${triple}`);
  run("curl", ["-fsSL", "-o", tarball, url]);

  const got = sha256(tarball);
  if (got !== expected) {
    fail(
      `${url} does not match the checksum this action pins (expected ${expected}, got ${got}). Refusing to run it.`,
    );
  }

  run("tar", ["xzf", tarball, "-C", staging]);
  // Copy every member: on Windows the .exe loads its DLLs from its own
  // directory, so the binary alone is not enough.
  const dest = join(home, ".bisque", "bin");
  mkdirSync(dest, { recursive: true });
  run("sh", ["-c", `cp -R "${staging}/." "${dest}/"`]);
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  rmSync(tarball, { force: true });
  rmSync(staging, { recursive: true, force: true });

  if (!existsSync(bin))
    fail(`The bisque-voice tarball unpacked without ${bin} in it.`);
  return bin;
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const bin = await installBisqueVoice();
  writeFileSync(
    process.env.GITHUB_ENV ?? "/dev/null",
    `BISQUE_VOICE=${bin}\n`,
    { flag: "a" },
  );
  console.log(bin);
}
