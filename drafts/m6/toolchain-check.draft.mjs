// M6(1) draft — astra. Pin verification: bun MAJOR.MINOR match (patch drift warns),
// node >= minNodeMajor, git warn-only. Exit 0 only if bun+node pass.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]+)?$/;
let pins;
let pinError;

try {
  pins = JSON.parse(
    readFileSync(new URL("./toolchain-versions.json", import.meta.url), "utf8"),
  );
  if (
    !pins ||
    typeof pins.bun !== "string" ||
    typeof pins.node !== "string" ||
    !versionPattern.test(pins.bun) ||
    !versionPattern.test(pins.node) ||
    !Number.isSafeInteger(pins.minNodeMajor) ||
    pins.minNodeMajor < 1
  ) {
    throw new Error("expected valid bun, node, and minNodeMajor pins");
  }
} catch (error) {
  pinError = error.message.replace(/\s+/g, " ");
}

function probe(bin) {
  return spawnSync(bin, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
}

function probeError(result) {
  return result.error?.code ?? result.signal ?? `exit ${result.status}`;
}

const bunBin = process.env.BUN_BIN || "bun";
const bun = probe(bunBin);
const bunVersion = bun.stdout?.trim() ?? "";
const actual = versionPattern.exec(bunVersion);
const expected = pinError ? null : versionPattern.exec(pins.bun);
let bunOK = false;

if (bun.error?.code === "ENOENT") {
  console.log("FAIL bun: install Bun (https://bun.sh/docs/installation), add it to PATH, or set BUN_BIN");
} else if (bun.error || bun.status !== 0) {
  console.log(`FAIL bun: --version failed (${probeError(bun)})`);
} else if (pinError) {
  console.log(`FAIL bun: ${pinError}`);
} else if (!actual || actual[1] !== expected[1] || actual[2] !== expected[2]) {
  console.log(`FAIL bun: ${actual ? bunVersion : "invalid version output"}; expected ${expected[1]}.${expected[2]}.x`);
} else {
  bunOK = true;
  const warning = actual[3] === expected[3] ? "" : ` (WARN patch drift; pinned ${pins.bun})`;
  console.log(`OK bun: ${bunVersion}${warning}`);
}

const nodeVersion = process.versions.node;
const nodeOK = !pinError && Number(nodeVersion.split(".")[0]) >= pins.minNodeMajor;
console.log(
  pinError
    ? `FAIL node: ${pinError}`
    : `${nodeOK ? "OK" : "FAIL"} node: ${nodeVersion}; minimum major ${pins.minNodeMajor} (pinned ${pins.node})`,
);

const git = probe("git");
console.log(
  !git.error && git.status === 0
    ? "OK git"
    : `FAIL git (WARN only): --version failed (${probeError(git)})`,
);

process.exitCode = bunOK && nodeOK ? 0 : 1;
