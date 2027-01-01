/** M4(4)/(5) SftpWorkspaceAdapter unit tests — fake SftpLike, no real server. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SftpWorkspaceAdapter, RemoteError } from "../src/server/ssh/adapter";
import type { SftpLike } from "../src/server/ssh/manager";

/** Fake SFTP: in-memory tree, records every op for assertions. */
class FakeSftp implements Partial<SftpLike> {
  files = new Map<string, Buffer>();
  dirs = new Set<string>();
  symlinks = new Map<string, string>();
  ops: Array<{ op: string; path: string }> = [];
  failOn = new Set<string>(); // ops to fail with OP_UNSUPPORTED (code 8)
  renameBehavior: "posix" | "plain" | "fail" = "plain";
  constructor() {
    this.files.set("/remote/a.txt", Buffer.from("alpha"));
    this.files.set("/remote/big.bin", Buffer.alloc(35 * 1024 * 1024, 7)); // >30MB
    this.dirs.add("/remote");
    this.symlinks.set("/remote/link.txt", "/etc/passwd");
  }
  private assertAllowed(op: string): void {
    if (this.failOn.has(op)) {
      const e = new Error(`Operation not supported: ${op}`) as Error & { code?: number };
      e.code = 8; // SSH_FX_OP_UNSUPPORTED
      throw e;
    }
  }
  async readdir(p: string): Promise<Array<{ filename: string }>> {
    this.ops.push({ op: "readdir", path: p });
    this.assertAllowed("readdir");
    const names = new Set<string>();
    for (const f of this.files.keys()) if (f.startsWith(p + "/")) names.add(f.slice(p.length + 1).split("/")[0] ?? "");
    for (const s of this.symlinks.keys()) if (s.startsWith(p + "/")) names.add(s.slice(p.length + 1).split("/")[0] ?? "");
    return [...names].map((filename) => ({ filename }));
  }
  async stat(p: string) {
    this.assertAllowed("stat");
    if (this.symlinks.has(p)) { const t = this.files.get(this.symlinks.get(p)!); return this.mkStat(t?.length ?? 0, false); }
    if (this.dirs.has(p)) return this.mkStat(0, true);
    const f = this.files.get(p);
    if (!f) { const e = new Error("no such file") as Error & { code?: number }; e.code = 2; throw e; }
    return this.mkStat(f.length, false);
  }
  async lstat(p: string) {
    this.ops.push({ op: "lstat", path: p });
    this.assertAllowed("lstat");
    if (this.symlinks.has(p)) return { size: 0, mtime: 1700000000000, isDirectory: () => false, isSymbolicLink: () => true };
    if (this.dirs.has(p)) return { size: 0, mtime: 1700000000000, isDirectory: () => true, isSymbolicLink: () => false };
    const f = this.files.get(p);
    if (!f) { const e = new Error("no such file") as Error & { code?: number }; e.code = 2; throw e; }
    return { size: f.length, mtime: 1700000000000, isDirectory: () => false, isSymbolicLink: () => false };
  }
  private mkStat(size: number, isDir: boolean) {
    return { size, mtime: 1700000000000, isDirectory: () => isDir, isSymbolicLink: () => false };
  }
  async open(p: string, flags: string) {
    this.ops.push({ op: `open:${flags}`, path: p });
    this.assertAllowed("open");
    const buf = this.files.get(p);
    let pos = 0;
    return {
      read: async (b: Buffer, off: number, len: number, position: number) => {
        const src = buf ?? Buffer.alloc(0);
        const n = Math.min(len, src.length - position);
        src.copy(b, off, position, position + n);
        return { bytesRead: Math.max(0, n) };
      },
      fstat: async () => this.mkStat(buf?.length ?? 0, false),
      close: async () => {},
    };
  }
  async writeFile(p: string, data: Buffer): Promise<void> {
    this.ops.push({ op: "writeFile", path: p });
    this.assertAllowed("writeFile");
    this.files.set(p, Buffer.from(data));
  }
  async rename(from: string, to: string): Promise<void> {
    this.ops.push({ op: "rename", path: `${from}->${to}` });
    this.assertAllowed("rename");
    if (this.renameBehavior === "fail") throw Object.assign(new Error("rename failed"), { code: 2 });
    const f = this.files.get(from);
    if (!f) throw Object.assign(new Error("no such file"), { code: 2 });
    this.files.set(to, f);
    this.files.delete(from);
  }
  async unlink(p: string): Promise<void> {
    this.ops.push({ op: "unlink", path: p });
    this.assertAllowed("unlink");
    this.files.delete(p);
    this.symlinks.delete(p);
  }
  async rmdir(p: string): Promise<void> { this.ops.push({ op: "rmdir", path: p }); }
  async mkdir(p: string): Promise<void> { this.ops.push({ op: "mkdir", path: p }); this.dirs.add(p); }
  async realpath(p: string): Promise<string> { return p; }
  async exists(p: string): Promise<boolean> { return this.files.has(p) || this.dirs.has(p) || this.symlinks.has(p); }
}

function makeAdapter(sftp: FakeSftp): SftpWorkspaceAdapter {
  return new SftpWorkspaceAdapter({ getSftp: () => Promise.resolve(sftp as unknown as SftpLike), hostId: "h:22" });
}

test("read: whole file + 30MB cap + symlink refusal", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  const data = await a.read("/remote/a.txt");
  assert.equal(new TextDecoder().decode(data), "alpha");
  await assert.rejects(() => a.read("/remote/big.bin"), (e: RemoteError) => e.code === "too-large" && e.http === 413);
  await assert.rejects(() => a.read("/remote/link.txt"), (e: RemoteError) => e.code === "symlink-target");
});

test("list: readdir + lstat classification, dangling symlink = file", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  const entries = await a.list("/remote");
  const names = entries.map((e) => e.name).sort();
  assert.deepEqual(names, ["a.txt", "big.bin", "link.txt"]);
  const link = entries.find((e) => e.name === "link.txt");
  assert.equal(link?.kind, "file"); // dangling → file fallback
});

test("write ladder (a): plain rename when target absent", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  const st = await a.write("/remote/new.txt", new TextEncoder().encode("fresh"));
  assert.equal(st.kind, "file");
  assert.equal(new TextDecoder().decode(sftp.files.get("/remote/new.txt")!), "fresh");
  // temp cleaned
  assert.ok(![...sftp.files.keys()].some((k) => k.includes(".wstmp-")));
});

test("write ladder: conflict on expectedMtimeMs drift", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  await assert.rejects(
    () => a.write("/remote/a.txt", new TextEncoder().encode("x"), 9999),
    (e: RemoteError) => e.code === "conflict" && e.http === 409,
  );
});

test("write ladder: symlink target refused", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  await assert.rejects(
    () => a.write("/remote/link.txt", new TextEncoder().encode("x")),
    (e: RemoteError) => e.code === "symlink-target",
  );
});

test("write ladder (d): OP_UNSUPPORTED rename → unlink+rename nonAtomic", async () => {
  const sftp = new FakeSftp();
  sftp.renameBehavior = "fail";
  sftp.failOn.add("rename");
  const a = makeAdapter(sftp);
  const st = await a.write("/remote/a.txt", new TextEncoder().encode("replaced"));
  assert.equal(new TextDecoder().decode(sftp.files.get("/remote/a.txt")!), "replaced");
  assert.equal(a.lastWriteNonAtomic, true, "in-place fallback flagged");
  assert.ok(![...sftp.files.keys()].some((k) => k.includes(".wstmp-")), "temp cleaned");
});

test("containment: '..' and backslash rejected", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  await assert.rejects(() => a.read("/remote/../../etc/passwd"), RemoteError);
  await assert.rejects(() => a.read("/remote/..\evil"), RemoteError);
});

test("stat: throws not_found on missing (contract alignment)", async () => {
  const sftp = new FakeSftp();
  const a = makeAdapter(sftp);
  await assert.rejects(() => a.stat("/remote/missing.txt"), (e: { status?: number; http?: number }) => (e.status ?? e.http) === 404);
  const st = await a.stat("/remote/a.txt");
  assert.equal(st.kind, "file");
});
