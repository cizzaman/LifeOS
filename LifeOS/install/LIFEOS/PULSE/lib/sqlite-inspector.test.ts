import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  inspectAllLifeosDatabases,
  inspectSqliteFile,
  parseProcMounts,
} from "./sqlite-inspector";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-sqlite-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createDb(path: string, journalMode: "WAL" | "DELETE"): void {
  const db = new Database(path);
  db.exec(`PRAGMA journal_mode = ${journalMode};`);
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);");
  db.exec("INSERT INTO items (label) VALUES ('ok');");
  db.close();
}

describe("sqlite-inspector", () => {
  test("passes healthy WAL SQLite database on local filesystem mount", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "ops.sqlite");
    createDb(dbPath, "WAL");

    const mounts = `/dev/nvme0n1p2 / ext4 rw,relatime 0 0\n`;
    const res = inspectSqliteFile(dbPath, mounts);

    expect(res.exists).toBe(true);
    expect(res.sizeBytes).toBeGreaterThan(0);
    expect(res.journalMode).toBe("wal");
    expect(res.walOk).toBe(true);
    expect(res.integrityOk).toBe(true);
    expect(res.fsType).toBe("ext4");
    expect(res.localFsOk).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.issues).toEqual([]);
  });

  test("flags non-WAL journal_mode", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "legacy.sqlite");
    createDb(dbPath, "DELETE");

    const mounts = `/dev/nvme0n1p2 / ext4 rw,relatime 0 0\n`;
    const res = inspectSqliteFile(dbPath, mounts);

    expect(res.exists).toBe(true);
    expect(res.journalMode).toBe("delete");
    expect(res.walOk).toBe(false);
    expect(res.integrityOk).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.includes("journal_mode=wal"))).toBe(true);
  });

  test("rejects network and FUSE mounts via injected /proc/mounts content", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "wishes.sqlite");
    createDb(dbPath, "WAL");

    for (const fsType of ["nfs", "nfs4", "cifs", "smb3", "fuse", "fuse.sshfs", "9p", "sshfs"]) {
      const mounts = [
        "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
        `remote:/share ${dir} ${fsType} rw 0 0`,
      ].join("\n");

      const res = inspectSqliteFile(dbPath, mounts);
      expect(res.fsType).toBe(fsType);
      expect(res.mountPoint).toBe(dir);
      expect(res.localFsOk).toBe(false);
      expect(res.ok).toBe(false);
      expect(res.issues.some((i) => i.includes(fsType))).toBe(true);
    }
  });

  test("handles corrupted non-SQLite file gracefully without throwing", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "corrupt.sqlite");
    writeFileSync(dbPath, "not-a-valid-sqlite-header-at-all", "utf-8");

    const mounts = `/dev/nvme0n1p2 / ext4 rw 0 0\n`;
    const res = inspectSqliteFile(dbPath, mounts);

    expect(res.exists).toBe(true);
    expect(res.integrityOk).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.issues.length).toBeGreaterThan(0);
  });

  test("parseProcMounts unescapes space characters in mount paths", () => {
    const parsed = parseProcMounts(`/dev/sda1 /mnt/my\\040disk btrfs rw 0 0\n`);
    expect(parsed).toEqual([
      { device: "/dev/sda1", mountPoint: "/mnt/my disk", fsType: "btrfs" },
    ]);
  });

  test("inspectAllLifeosDatabases checks core DBs plus discovered .sqlite/.db files", () => {
    const dir = makeTempDir();
    createDb(join(dir, "ops.sqlite"), "WAL");
    createDb(join(dir, "custom.db"), "WAL");

    const localMounts = `/dev/nvme0n1p2 / ext4 rw 0 0\n`;
    const all = inspectAllLifeosDatabases(dir, localMounts);

    expect(all.ok).toBe(true);
    expect(all.existingCount).toBe(2);
    expect(all.missingCount).toBe(2); // wishes.sqlite and ai-studio.sqlite not yet created
    expect(all.unhealthyCount).toBe(0);
    expect(all.databases.map((d) => d.name)).toEqual([
      "ai-studio.sqlite",
      "custom.db",
      "ops.sqlite",
      "wishes.sqlite",
    ]);

    // If stateDir is on NFS, whole check fails
    const nfsMounts = [
      "/dev/nvme0n1p2 / ext4 rw 0 0",
      `nas:/pool ${dir} nfs4 rw 0 0`,
    ].join("\n");
    const nfsRes = inspectAllLifeosDatabases(dir, nfsMounts);
    expect(nfsRes.ok).toBe(false);
    expect(nfsRes.unhealthyCount).toBe(4);
  });
});
