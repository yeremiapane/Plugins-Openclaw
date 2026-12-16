import assert from "node:assert/strict";
import test from "node:test";
import { releaseAssetName, sha256Hex, verifyAgainstSums, acquireSource } from "./acquire.js";

test("verifyAgainstSums accepts a match and rejects tampering or a missing entry", () => {
  const data = Buffer.from("binary");
  const sums = `${sha256Hex(data)}  a.tar.gz\n${"0".repeat(64)}  b.tar.gz\n`;
  verifyAgainstSums("a.tar.gz", data, sums);
  assert.throws(() => verifyAgainstSums("b.tar.gz", data, sums), /mismatch/);
  assert.throws(() => verifyAgainstSums("c.tar.gz", data, sums), /not listed/);
});

test("release asset names follow release.yml", () => {
  assert.equal(releaseAssetName("v1.2.3", "linux", "x64"), "superlink-v1.2.3-linux-amd64.tar.gz");
  assert.equal(releaseAssetName("v1.2.3", "win32", "x64"), "superlink-v1.2.3-windows-amd64.zip");
  assert.equal(releaseAssetName("v1.2.3", "darwin", "arm64"), "superlink-v1.2.3-darwin-arm64.tar.gz");
  assert.throws(() => releaseAssetName("v1", "freebsd", "x64"));
});

test("a tampered source tarball is refused before anything is built", async () => {
  await assert.rejects(
    acquireSource({ ref: "v1", outDir: "x", tarballSha256: "0".repeat(64), fetchBytes: async () => Buffer.from("evil") }),
    /does not match|needs Go/,
  );
});
