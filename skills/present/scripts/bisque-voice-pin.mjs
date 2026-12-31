/**
 * The one bisque-voice release `install-voice` installs, and the SHA-256 of
 * each platform's archive. The bisque-cloud/presenter Action reads this file
 * too, so a new release reaches both through one reviewed change to it, never
 * through whatever a server hands out today.
 */
export const VOICE_PIN = {
  version: "0.1.46",
  checksums: {
    "aarch64-apple-darwin":
      "fa7e95b7740651b9eca0219ca545beaedc23e5aea177f3e194ba47c7a45ce207",
    "x86_64-apple-darwin":
      "5520f7efa393d0034891a2e730a507e94eb3bd2780b708635403891c1f0007b8",
    "x86_64-unknown-linux-gnu":
      "9fcef796de72568807f24dda8c058017db639642ed10b3ec15f874b6c8b6262f",
    "aarch64-unknown-linux-gnu":
      "7626558ad6063acec79a55888d52e251d3a85dc5073fedb9f3424eddb0c7faaf",
    "x86_64-pc-windows-msvc":
      "4336c798db8e04d789feaf5fc396dc15f2cec4e539454c844bf85913bd7b0ea2",
  },
};
