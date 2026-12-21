import assert from "node:assert/strict";
import test from "node:test";
import { releaseAssetName, sha256Hex, verifyAgainstSums, acquireSource, acquireRelease } from "./acquire.js";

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

test("acquireRelease refuses a tag or repo that could move the download path", async () => {
  const never = async (): Promise<Buffer> => { throw new Error("must not download"); };
  for (const tag of ["../../evil", "v1.2.3/../x", "v1.2", "latest", "v1.2.3?x=1", "v1.2.3#frag", ""]) {
    await assert.rejects(acquireRelease({ tag, fetchBytes: never }), /release tag must look like/, tag);
  }
  for (const repo of ["a", "a/b/c", "../x", "a b/c", "a/b?x"]) {
    await assert.rejects(acquireRelease({ tag: "v1.2.3", repo, fetchBytes: never }), /repository must look like/, repo);
  }
});
