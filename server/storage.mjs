// SPDX-License-Identifier: Apache-2.0
import { mkdir, open, link, rename, unlink, readFile, readdir, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

const xdgShare = (env = process.env) =>
  env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");

export const dataDirectory = (env = process.env) =>
  env.PASEO_ECOLOGITS_DIR?.trim() || join(xdgShare(env), "paseo-ecologits", "emissions");

const hash = (key) => createHash("sha256").update(key).digest("hex");

export function createStore(directory, { env = process.env } = {}) {
  const primary = directory ?? dataDirectory(env);
  const path = (kind, key) => join(primary, kind, `${hash(key)}.json`);
  return {
    directory: primary,
    async put(kind, key, record, { replace = false } = {}) {
      const dir = join(primary, kind);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = join(dir, `.${randomUUID()}.tmp`);
      // Publish a complete, fsynced file; only an explicit replacement can overwrite.
      try {
        const file = await open(temporary, "wx", 0o600);
        try {
          await file.writeFile(JSON.stringify(record));
          await file.sync();
        } finally {
          await file.close();
        }
        if (replace) await rename(temporary, path(kind, key));
        else {
          try {
            await link(temporary, path(kind, key));
          } catch (error) {
            if (error.code === "EEXIST") return false;
            throw error;
          }
        }
        const folder = await open(dir, "r");
        try {
          await folder.sync();
        } finally {
          await folder.close();
        }
        return true;
      } finally {
        await unlink(temporary).catch(() => {});
      }
    },
    async get(kind, key) {
      try {
        return JSON.parse(await readFile(path(kind, key), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    async list(kind) {
      let names;
      try {
        names = await readdir(join(primary, kind));
      } catch (error) {
        if (error.code === "ENOENT") return { records: [], unreadable: 0 };
        throw error;
      }
      const records = [];
      let unreadable = 0;
      for (const name of names.filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
        try {
          const file = join(primary, kind, name);
          const record = JSON.parse(await readFile(file, "utf8"));
          if (record && typeof record === "object") {
            Object.defineProperty(record, "mtimeMs", { value: (await stat(file)).mtimeMs, enumerable: false });
          }
          records.push(record);
        } catch {
          unreadable++;
        }
      }
      return { records, unreadable };
    },
  };
}
