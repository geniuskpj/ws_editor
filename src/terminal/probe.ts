/** Find a PTY bridge that can actually run bash on Windows; every candidate is proven by observable output, never assumed. */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

export type BridgeKind = "script" | "conhost" | "pipes";

export interface Bridge {
  kind: BridgeKind;
  exe: string;
  label: string;
}

export interface ProbeResult {
  bridge: Bridge | null;
  notes: string[];}

function usable(exe: string): boolean {
  try {
    if (!existsSync(exe)) return false;
    const stat = statSync(exe);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function prove(
  exe: string,
  args: string[],
  expect: (out: string) => boolean,
  timeoutMs = 8000,
): Promise<string | null> {
  return new Promise((resolve) => {    let settled = false;
    const finish = (reason: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(reason);
    };
    const clip = (s: string): string => s.replace(/[\r\n]+/g, " ").trim().slice(0, 60);

    try {
      const child = execFile(
        exe,
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
          if (err === null && expect(out)) {            finish(null);
            return;
          }
          if (err !== null && typeof err.code === "string") {
            finish(`spawn failed: ${clip(err.message || err.code)}`);            return;
          }
          const code = err === null ? 0 : (err.code ?? err.signal ?? "unknown");
          finish(`exit=${code} out="${clip(out)}"`);
        },
      );
      child.once("error", (err: Error) => {
        finish(`spawn failed: ${clip(err.message || String(err))}`);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finish(`spawn failed: ${clip(msg)}`);
    }
  });
}

function probeScript(exe: string, bashPath: string): Promise<string | null> {
  // (neon #3) POSIX-style path — backslashes would need escaping inside the -c string
  const posix = bashPath.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d) => "/" + d.toLowerCase());
  return prove(
    exe,
    ["-q", "-f", "-c", `"${posix}" -c "echo WSEDITOR_PTY_OK"`, "/dev/null"],
    (out) => out.includes("WSEDITOR_PTY_OK"),
  );
}

function probeConhost(exe: string, bashPath: string): Promise<string | null> {
  return prove(
    exe,
    // (pi-web-ui prior art) the doubled --headless is intentional, not a typo
    ["--headless", "--headless", "--width", "80", "--height", "25", bashPath, "-c", "echo WSEDITOR_PTY_OK"],
    (out) => out.includes("WSEDITOR_PTY_OK"),
  );
}

export function conhostPath(): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
}

export function bashCandidates(): string[] {
  const raw: string[] = [];
  const envBash = process.env.WSEDIT_BASH;  if (envBash) raw.push(envBash);
  raw.push(
    "C:\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",    "C:\\msys64\\usr\\bin\\bash.exe",
  );
  return [...new Set(raw.filter(usable))];
}

export function scriptExeCandidates(bashPath: string | null): string[] {
  const raw: string[] = [];
  const envScript = process.env.WSEDIT_SCRIPT_EXE;
  if (envScript) raw.push(envScript);
  if (bashPath) raw.push(path.join(path.dirname(bashPath), "script.exe"));
  raw.push(
    "C:\\msys64\\usr\\bin\\script.exe",
    "C:\\msys32\\usr\\bin\\script.exe",
    "C:\\Git\\usr\\bin\\script.exe",
    "C:\\pi-windows-x64\\ws\\pi-web-ui\\data\\bin\\script\\script.exe",
  );
  return [...new Set(raw.filter(usable))];
}

export async function pickBridge(bashPath: string | null): Promise<ProbeResult> {
  const notes: string[] = [];
  // (neon #2) no bash known — the script tier cannot spawn a shell child
  if (bashPath === null) notes.push("script.exe: no bash.exe found");
  for (const exe of bashPath === null ? [] : scriptExeCandidates(bashPath)) {
    const reason = await probeScript(exe, bashPath as string); // guarded above
    if (reason === null) {
      return {
        bridge: { kind: "script", exe, label: "script.exe (msys pty)" },
        notes,
      };
    }
    notes.push(`script.exe (${path.dirname(exe)}): ${reason}`);
  }

  const conhost = conhostPath();
  if (bashPath !== null && usable(conhost)) {
    const reason = await probeConhost(conhost, bashPath);
    if (reason === null) {
      return {
        bridge: { kind: "conhost", exe: conhost, label: "conhost --headless (ConPTY)" },
        notes,
      };
    }
    notes.push(`conhost --headless: ${reason}`);
  }

  return { bridge: null, notes };
}
