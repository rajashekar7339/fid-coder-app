import fs from "fs";
import path from "path";

/** Absolute path with the Windows `\\?\` prefix and a trailing slash removed. */
export function displayPath(value: string): string {
  return value.replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
}

export function samePath(left: string, right: string): boolean {
  const a = displayPath(path.resolve(left));
  const b = displayPath(path.resolve(right));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `dir` is `root` or a directory inside it. */
export function pathCovers(root: string, dir: string): boolean {
  const relative = path.relative(displayPath(root), displayPath(dir));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** True when `child` is strictly inside `parent`. */
export function pathInside(parent: string, child: string): boolean {
  return pathCovers(parent, child) && !samePath(parent, child);
}

/**
 * A repository root must be a real directory. A symlink or a Windows junction is rejected
 * so the stored root cannot point somewhere the user did not choose.
 */
export function canonicalRepoRoot(input: string): string {
  const resolved = path.resolve(input);
  if (!fs.existsSync(resolved)) throw new Error("That folder does not exist.");
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) throw new Error("That folder is a shortcut. Add the real folder.");
  if (!stat.isDirectory()) throw new Error("Pick a folder.");
  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    throw new Error("That folder could not be opened.");
  }
  if (!samePath(resolved, real)) throw new Error("That folder is a shortcut. Add the real folder.");
  return displayPath(real);
}
