/**
 * The one bisque-voice release `install-voice` installs, and the SHA-256 of
 * each platform's archive. The bisque-cloud/presenter Action reads this file
 * too, so a new release reaches both through one reviewed change to it, never
 * through whatever a server hands out today.
 */
export const VOICE_PIN = {
  version: "0.1.45",
  checksums: {
    "aarch64-apple-darwin":
      "70396e2b50e9d7e8250bec29a309fa8361b05ab7281bf3ac2d4df856849d1e98",
    "x86_64-apple-darwin":
      "c08327bcc7999907149f3c34cfd1fd19261e29af1f260ae354f9e7c3d6ace99d",
    "x86_64-unknown-linux-gnu":
      "3121989c1f55bff619290c731be377f1c37902e4d9bb19c13abadc50260a58d7",
    "aarch64-unknown-linux-gnu":
      "dd0baaddad73d1bf4a648813bad8f815dc6a84be6165f4cdb3957444ec3d2744",
    "x86_64-pc-windows-msvc":
      "97718dcc4ff29fe592f9c85a634e6536b8afaeb445e3942ac6e7994c24ec1902",
  },
};
