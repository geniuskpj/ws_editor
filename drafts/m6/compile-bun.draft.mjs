// M6(2) draft — astra. Invoked BY BUN ITSELF: bun scripts/compile-bun.mjs <target> <outfile>.
// The input is ALREADY esbuild-bundled (dist/server/index.js) — packages are inline.
// The ssh2 optional-native externals stay bare requires at runtime (try/caught in
// ssh2, pure-JS fallback) — this script must NOT try to bundle them.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const hostOS = new Map([
  ["bun-windows-x64", "win32"],
  ["bun-linux-x64", "linux"],
]);

function startupPort(line) {
  const match = /(?:\bport=|https?:\/\/127\.0\.0\.1:)(\d{1,5})(?!\d)/.exec(line);
  const port = Number(match?.[1]);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

function waitForStartup(child) {
  return new Promise((resolveReady, rejectReady) => {
    let tail = "";
    let sawToken = false;
    let port;

    function finish(error) {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      if (error) rejectReady(error);
      else resolveReady(port);
    }

    function onData(chunk) {
      const lines = (tail + chunk).split(/\r?\n/);
      tail = lines.pop();
      if (tail.length > 65_536) {
        finish(new Error("startup stdout line exceeds 64 KiB"));
        return;
      }
      for (const line of lines) {
        sawToken ||= /token=/.test(line);
        port ??= startupPort(line);
      }
      if (sawToken && port !== undefined) finish();
    }

    function onExit(code, signal) {
      finish(new Error(`exited before readiness (${signal ?? code})`));
    }

    const timer = setTimeout(() => {
      finish(new Error(sawToken ? "no bound port on stdout within 10s" : "no token= on stdout within 10s"));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", finish);
  });
}

async function smoke(outfile) {
  const child = spawn(resolve(outfile), [], {
    env: { ...process.env, WSEDIT_PORT: "0", WSEDIT_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });

  try {
    const port = await waitForStartup(child);
    child.stdout.resume();
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const type = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !/^text\/html(?:\s*;|$)/i.test(type)) {
      await response.body?.cancel();
      throw new Error(`GET / expected 200 text/html, got ${response.status} ${type}`);
    }
    if (!(await response.text()).trim()) {
      throw new Error("GET / returned an empty HTML body");
    }
  } finally {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [target, outfile] = args;
  if (args.length !== 2 || !hostOS.has(target) || !outfile?.trim() || outfile.startsWith("-")) {
    throw new Error("usage: bun scripts/compile-bun.mjs <bun-windows-x64|bun-linux-x64> <outfile>");
  }

  const result = await Bun.build({
    entrypoints: ["dist/server/index.js"],
    target: "bun",
    // esbuild already inlined packages. Leave ssh2's optional native requires
    // external so ssh2 can catch load failures and use its pure-JS fallback.
    external: ["cpu-features", "*.node"],
    compile: {
      target,
      outfile,
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadPackageJson: false,
    },
    minify: { whitespace: true, identifiers: true, syntax: true },
    treeShaking: true,
  });

  for (const log of result.logs) console.error(log.toString());
  if (!result.success) throw new Error("Bun.build failed");
  console.log(`${outfile}: ${(await stat(outfile)).size} bytes`);

  if (process.platform !== hostOS.get(target) || process.arch !== "x64") {
    console.log("smoke skipped (cross-compile)");
    return;
  }

  try {
    await smoke(outfile);
    console.log("SMOKE OK");
  } catch (error) {
    console.error(`SMOKE FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof AggregateError) {
    for (const log of error.errors) console.error(log);
  }
  console.error(error.message ?? error);
  process.exitCode = 1;
}
