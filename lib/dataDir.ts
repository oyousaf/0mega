import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Runtime data directory (git-ignored). Override with OMEGA_DATA_DIR.
 */
export function dataPath(...segments: string[]) {
  const root = resolve(process.env.OMEGA_DATA_DIR?.trim() || join(process.cwd(), "data"));
  return join(root, ...segments);
}

export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[DATA_READ_FAILED]", { path, error });
    }
    return null;
  }
}

/** Write via a temp file so a crash never leaves half a JSON document */
export async function writeJsonFile(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value), "utf8");
  await rename(tmp, path);
}
