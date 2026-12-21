import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const noFollow = constants.O_NOFOLLOW ?? 0;
const directory = constants.O_DIRECTORY ?? 0;

/** Restrict a regular file to mode 0600 through its descriptor. A symlink is refused. */
export async function tightenFile(file: string): Promise<boolean> {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) return false;
  const fh = await open(file, constants.O_RDONLY | noFollow);
  try {
    await fh.chmod(0o600);
  } finally {
    await fh.close();
  }
  return true;
}

/** Make dir a real directory mode 0700. A symlink or a non-directory is refused, and chmod uses the file descriptor. */
export async function tightenDirectory(dir: string, owner?: { uid: number; gid: number }): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    await mkdir(dir, { mode: 0o700 });
    info = await lstat(dir);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("archive path is not a directory");
  const fh = await open(dir, constants.O_RDONLY | directory | noFollow);
  try {
    await fh.chmod(0o700);
    if (owner) await fh.chown(owner.uid, owner.gid);
  } finally {
    await fh.close();
  }
}

export interface RegularFile {
  uid: number;
  gid: number;
  mode: number;
}

/** lstat of a regular file. A symlink or any other kind is refused. */
export async function assertRegularFile(file: string): Promise<RegularFile> {
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("settings path is a link");
  return { uid: info.uid, gid: info.gid, mode: info.mode };
}

/** Creates a new 0600 file under dir. The name is random and the create is exclusive. */
export async function writeExclusive(dir: string, text: string): Promise<string> {
  const path = join(dir, `.sl-${randomBytes(8).toString("hex")}.tmp`);
  const fh = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
  try {
    await fh.writeFile(text);
    await fh.chmod(0o600);
  } catch (e) {
    await fh.close();
    await rm(path, { force: true }).catch(() => undefined);
    throw e;
  }
  await fh.close();
  return path;
}

/**
 * Replaces file with text. The bytes are written to a new exclusive file, then renamed
 * over file. A symlink at file is removed, not followed. Mode and owner are applied
 * through the new file's descriptor before the rename.
 */
export async function replaceRegularFile(file: string, text: string, previous?: RegularFile): Promise<void> {
  const tmp = await writeExclusive(dirname(file), text);
  try {
    if (previous) {
      const fh = await open(tmp, constants.O_RDONLY | noFollow);
      try {
        await fh.chmod(previous.mode & 0o777);
        if (process.getuid?.() === 0) await fh.chown(previous.uid, previous.gid);
      } finally {
        await fh.close();
      }
    }
    let info;
    try {
      info = await lstat(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (info?.isSymbolicLink()) await rm(file);
    else if (info && !info.isFile()) throw new Error("settings path is not a file");
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** Copies a regular file to a new backup name in the same directory. The copy does not follow links. */
export async function backupRegularFile(file: string): Promise<string> {
  const info = await assertRegularFile(file);
  const src = await open(file, constants.O_RDONLY | noFollow);
  let text: string;
  try {
    text = await src.readFile("utf8");
  } finally {
    await src.close();
  }
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const name = `${basename(file)}.superlink-bak-${stamp}-${randomBytes(3).toString("hex")}`;
  const dest = join(dirname(file), name);
  const tmp = await writeExclusive(dirname(file), text);
  try {
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  if (process.getuid?.() === 0) {
    const out = await open(dest, constants.O_RDONLY | noFollow);
    try {
      await out.chown(info.uid, info.gid);
    } finally {
      await out.close();
    }
  }
  return name;
}
