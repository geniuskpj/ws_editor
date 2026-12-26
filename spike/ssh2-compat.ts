/** ssh2 × Bun compatibility spike (plan.md §10.5).
 *  Target: Windows OpenSSH optional feature (Settings > Apps > Optional
 *  Features) or any sshd reachable from the dev box — no Docker needed.
 *  Usage:
 *    npm run spike -- --host 127.0.0.1 --user <you> --password <pw> [--port 22]
 *    npm run spike -- --host ... --key C:\\Users\\you\\.ssh\\id_ed25519
 *    (env: WSEDIT_SPIKE_HOST/PORT/USER/PASSWORD/KEY; --compiled marks the
 *     compiled-exe column; run the same file inside the Bun exe for it.)
 *  No target configured -> all BLOCKED, exit 2. FAIL -> exit 3. */
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import process from "node:process";
import {
  SPIKE_CAPABILITIES,
  emptyReport,
  summarize,
  type CompatibilityReport,
  type SpikeResult,
  type SpikeStatus,
} from "./result";

interface Args {
  host: string | null;
  port: number;
  user: string | null;
  password: string | null;
  keyPath: string | null;
  compiled: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const has = (name: string): boolean => argv.includes(`--${name}`);
  const portRaw = get("port") ?? process.env.WSEDIT_SPIKE_PORT ?? "22";
  return {
    host: get("host") ?? process.env.WSEDIT_SPIKE_HOST ?? null,
    port: Number(portRaw) === 0 ? 22 : Number(portRaw),
    user: get("user") ?? process.env.WSEDIT_SPIKE_USER ?? null,
    password: get("password") ?? process.env.WSEDIT_SPIKE_PASSWORD ?? null,
    keyPath: get("key") ?? process.env.WSEDIT_SPIKE_KEY ?? null,
    compiled: has("compiled"),
  };
}

const args = parseArgs(process.argv.slice(2));
// computed specifier: ssh2 is NOT a production dependency — tsc must not try to
// resolve its types, and the server bundle never imports it (plan.md §10.4).
const spec: string = "ssh2";
const mod: any = await import(spec).catch(() => null);

const runtime = process.versions.bun !== undefined ? "bun" : "node";
const runtimeVersion = process.versions.bun ?? process.versions.node;
const report: CompatibilityReport = emptyReport({
  runtime,
  runtimeVersion,
  libraryVersion:
    mod === null ? "ssh2 not installed" : String(mod.default?.packageInfo?.version ?? "unknown"),
  compiled: args.compiled,
});

const setR = (capability: string, status: SpikeStatus, note?: string, durationMs?: number): void => {
  const r: SpikeResult | undefined = report.results.find((x) => x.capability === capability);
  if (r === undefined) return;
  r.status = status;
  if (note !== undefined) r.note = note.slice(0, 160);
  if (durationMs !== undefined) r.durationMs = durationMs;
};

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: timeout ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

interface AnyConn {
  end(): void;
  sftp(): Promise<any>;
  shell(opts: Record<string, unknown>, cb: (err: Error | undefined, stream: any) => void): void;
}

function connect(creds: Record<string, unknown>, what: string): Promise<AnyConn> {
  return new Promise<AnyConn>((resolve, reject) => {
    const ClientCtor = (mod.default ?? mod).Client;
    const conn = new ClientCtor();
    let settled = false;
    conn.on("ready", () => {
      if (!settled) {
        settled = true;
        resolve(conn as AnyConn);
      }
    });
    conn.on("error", (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    try {
      conn.connect(creds);
    } catch (e) {
      if (!settled) {
        settled = true;
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
    void what;
  });
}

if (mod === null) {
  for (const c of SPIKE_CAPABILITIES) setR(c, "BLOCKED", "ssh2 not installed — npm i -D ssh2 and rerun");
} else if (args.host === null || args.user === null) {
  for (const c of SPIKE_CAPABILITIES) {
    setR(
      c,
      "BLOCKED",
      "no target — enable Windows OpenSSH optional feature, then --host/--user plus --password or --key",
    );
  }
} else {
  const base: Record<string, unknown> = {
    host: args.host,
    port: args.port,
    username: args.user,
    readyTimeout: 8000,
  };
  const primaryCreds: Record<string, unknown> =
    args.password !== null
      ? { ...base, password: args.password }
      : args.keyPath !== null
        ? { ...base, privateKey: readFileSync(args.keyPath) }
        : { ...base };

  const primaryMode = args.password !== null ? "auth-password" : args.keyPath !== null ? "auth-key" : null;
  const otherMode = primaryMode === "auth-password" ? "auth-key" : "auth-password";
  if (primaryMode !== null) setR(otherMode, "SKIP", "not the credential mode used in this run");

  try {
    const t0 = Date.now();
    const conn = await withTimeout(connect(primaryCreds, "handshake"), 10_000, "handshake");
    setR("handshake", "PASS", undefined, Date.now() - t0);
    if (primaryMode !== null) setR(primaryMode, "PASS", "primary credential");

    // agent probe (skippable): only meaningful when SSH_AUTH_SOCK exists
    if (process.env.SSH_AUTH_SOCK === undefined) {
      setR("auth-agent", "SKIP", "no ssh-agent in environment");
    } else {
      try {
        const c2 = await withTimeout(
          connect({ ...base, agent: process.env.SSH_AUTH_SOCK }, "agent"),
          10_000,
          "auth-agent",
        );
        c2.end();
        setR("auth-agent", "PASS");
      } catch (e) {
        setR("auth-agent", "FAIL", (e as Error).message);
      }
    }

    // SFTP probes against a unique temp file in the home dir
    const tmpName = `.wstmp-spike-${process.pid}-${Date.now().toString(36)}`;
    try {
      const t1 = Date.now();
      const sftp = await withTimeout(conn.sftp(), 8000, "sftp");
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          sftp.readdir(".", (err: Error | undefined, list: unknown[]) =>
            err !== undefined ? reject(err) : resolve(void assertOk(list)),
          ),
        ),
        8000,
        "sftp-readdir",
      );
      setR("sftp-readdir", "PASS", undefined, Date.now() - t1);
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          sftp.writeFile(tmpName, "wsedit-spike-payload", (err: Error | undefined) =>
            err !== undefined ? reject(err) : resolve(),
          ),
        ),
        8000,
        "sftp-write",
      );
      setR("sftp-write", "PASS");
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          sftp.readFile(tmpName, (err: Error | undefined, data: Buffer) =>
            err !== undefined ? reject(err) : resolve(assertOk(data.toString().includes("wsedit-spike"))),
          ),
        ),
        8000,
        "sftp-read",
      );
      setR("sftp-read", "PASS");
      await withTimeout(
        new Promise<void>((resolve, reject) =>
          sftp.stat(tmpName, (err: Error | undefined, st: { size: number }) =>
            err !== undefined ? reject(err) : resolve(assertOk(st.size === "wsedit-spike-payload".length)),
          ),
        ),
        8000,
        "sftp-stat",
      );
      setR("sftp-stat", "PASS");
    } catch (e) {
      for (const c of ["sftp-readdir", "sftp-read", "sftp-write", "sftp-stat"] as const) {
        if (report.results.find((r) => r.capability === c)?.status === "NOT_RUN") {
          setR(c, "FAIL", (e as Error).message);
        }
      }
    }

    // PTY shell + resize
    try {
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          conn.shell({ term: "xterm-256color", cols: 100, rows: 30 }, (err, stream) => {
            if (err !== undefined) {
              reject(err);
              return;
            }
            let sawData = false;
            stream.on("data", (d: Buffer) => {
              if (d.length > 0) sawData = true;
            });
            stream.on("error", (e: Error) => reject(e));
            stream.write("echo wsedit_spike_ok\r");
            setTimeout(() => {
              if (!sawData) {
                reject(new Error("no PTY output"));
                return;
              }
              try {
                stream.setWindow(40, 120, 0, 0); // ssh2 Channel resize
                resolve();
              } catch (e) {
                reject(e instanceof Error ? e : new Error(String(e)));
              }
            }, 600);
          });
        }),
        8000,
        "pty",
      );
      setR("pty-shell", "PASS");
      setR("pty-resize", "PASS", "setWindow(40,120)");
    } catch (e) {
      setR("pty-shell", "FAIL", (e as Error).message);
      setR("pty-resize", "FAIL", "shell unavailable");
    }

    // reconnect + cleanup
    try {
      conn.end();
      const c3 = await withTimeout(connect(primaryCreds, "reconnect"), 10_000, "reconnect");
      c3.end();
      setR("reconnect", "PASS");
      setR("cleanup", "PASS", "both connections ended cleanly");
    } catch (e) {
      setR("reconnect", "FAIL", (e as Error).message);
      setR("cleanup", "FAIL", (e as Error).message);
    }
  } catch (e) {
    const msg = (e as Error).message;
    setR("handshake", "FAIL", msg);
    if (primaryMode !== null) setR(primaryMode, "FAIL", msg);
    setR("auth-agent", "SKIP", "no connection");
    for (const c of SPIKE_CAPABILITIES) {
      const r = report.results.find((x) => x.capability === c);
      if (r !== undefined && r.status === "NOT_RUN") setR(c, "FAIL", "no connection");
    }
  }
}

function assertOk(v: unknown): void {
  if (!v) throw new Error("unexpected payload");
}

const summary = summarize(report);
const outName = `dist/reports/compatibility-${runtime}${args.compiled ? "-compiled" : ""}.json`;
await mkdir("dist/reports", { recursive: true });
await writeFile(outName, JSON.stringify({ ...report, summary }, null, 2));
console.log(`[spike] ${outName}`);
console.table(report.results.map((r) => ({ capability: r.capability, status: r.status, note: r.note ?? "" })));
console.log(`[spike] overall=${summary.overall} (pass=${summary.pass} fail=${summary.fail} skip=${summary.skip} blocked=${summary.blocked} notRun=${summary.notRun})`);
process.exit(summary.overall === "PASS" ? 0 : summary.overall === "FAIL" ? 3 : 2);
