/** One-shot M4 wiring review fixes (astra 8 findings). Run once, then delete. */
const fs = require("node:fs");
let t = fs.readFileSync("src/server/ssh/routes.ts", "utf8");
let applied = [];

function apply(name, anchor, replacement) {
  if (!t.includes(anchor)) {
    console.error("ANCHOR MISSING:", name);
    process.exit(1);
  }
  t = t.replace(anchor, replacement);
  applied.push(name);
}

// F4: reserve the local wid
apply(
  "F4 local-wid reject",
  `    if (!wid || !host || !user) throw AppError.badRequest("wid, host, user are required");`,
  `    if (!wid || !host || !user) throw AppError.badRequest("wid, host, user are required");
    // (astra wiring#4) the local wid is RESERVED - an ssh session must never
    // shadow the local workspace's routing namespace
    if (wid === LOCAL_WID) throw AppError.badRequest("wid 'local' is reserved for the local workspace");`,
);

// import LOCAL_WID
if (!t.includes('LOCAL_WID } from "../../shared/protocol"')) {
  apply(
    "LOCAL_WID import",
    `import { AppError } from "../../shared/errors";`,
    `import { AppError } from "../../shared/errors";
import { LOCAL_WID } from "../../shared/protocol";`,
  );
}

// F5: auth validation BEFORE the pin write
const authBlock = `    // auth validation (never logged)
    const a = body.auth ?? {};
    // discriminated per-branch construction (EOPT-safe)
    const auth =
      a.kind === "password" && typeof a.password === "string" && a.password !== ""
        ? { kind: "password" as const, password: a.password }
        : a.kind === "key" && typeof a.keyPath === "string" && a.keyPath !== ""
          ? {
              kind: "key" as const,
              keyPath: a.keyPath,
              ...(typeof a.passphrase === "string" ? { passphrase: a.passphrase } : {}),
            }
          : a.kind === "agent"
            ? { kind: "agent" as const }
            : null;
    if (auth === null) throw AppError.badRequest("auth must be {kind: password|key|agent, ...}");
`;
const pinAnchor = `    // (M4(3)) the two-step host-key flow: the client may pass the fingerprint it`;
const reordered = authBlock + "\n" + pinAnchor;
apply("F5 auth-before-pin (move block)", pinAnchor, reordered);
// now delete the OLD auth block (it sits after the pin section)
const oldAuthIdx = t.indexOf("// auth validation (never logged)");
if (oldAuthIdx !== -1) {
  const endIdx = t.indexOf('throw AppError.badRequest("auth must be {kind: password|key|agent, ...}");', oldAuthIdx);
  if (endIdx !== -1) {
    const lineEnd = t.indexOf("\n", endIdx) + 1;
    t = t.slice(0, oldAuthIdx) + t.slice(lineEnd);
    applied.push("F5 old auth block removed");
  }
}

// F1/F3/F6: register block rewrite
apply(
  "F1/F3/F6 register rewrite",
  `    try {
      await manager.connect(wid, { host, port, user, auth });
      // (M4(7)) wid\u2192adapter registration - the fs routes route through it
      if (manager.sftp(wid) === null) {
        throw new ConnectError("closed", "sftp channel unavailable after connect");
      }
      workspaceRouter.register(wid, {
        hostId: \`\${user}@\${host}:\${port}\`,
        adapter: new SftpWorkspaceAdapter({
          getSftp: async () => {
            const s = manager.sftp(wid);
            if (s === null) throw new ConnectError("closed", "connection lost");
            return s;
          },
          hostId: \`\${user}@\${host}:\${port}\`,
        }),
      });
      return c.json({ connected: true, wid });`,
  `    try {
      // (astra wiring#1) a LIVE wid is refused (409) - close it first via
      // DELETE; silent overwrite let a second connect hijack the routing
      if (manager.info(wid) !== null && manager.info(wid)?.state === "ready") {
        throw new ConnectError("limit", "wid already connected - close it first");
      }
      await manager.connect(wid, { host, port, user, auth });
      // (M4(7)) wid\u2192adapter registration - the fs routes route through it
      if (manager.sftp(wid) === null) {
        // (astra wiring#6) the connection is useless without sftp - clean up
        await manager.close(wid);
        throw new ConnectError("unreachable", "sftp channel unavailable after connect");
      }
      // (astra wiring#3) the adapter captures THIS registration's generation:
      // after unregister/close, its getSftp throws instead of silently using
      // a reconnect's channel
      const generation = Symbol("ssh-conn");
      generationRegistry.set(wid, generation);
      workspaceRouter.register(wid, {
        hostId: \`\${user}@\${host}:\${port}\`,
        adapter: new SftpWorkspaceAdapter({
          getSftp: async () => {
            if (generationRegistry.get(wid) !== generation) {
              throw new ConnectError("closed", "connection replaced or closed");
            }
            const s = manager.sftp(wid);
            if (s === null) throw new ConnectError("closed", "connection lost");
            return s;
          },
          hostId: \`\${user}@\${host}:\${port}\`,
        }),
      });
      return c.json({ connected: true, wid });`,
);

// the generation registry
apply(
  "F3 generation registry",
  `export function attachSshRoutes(`,
  `/** (astra wiring#3) per-wid connection generations - an adapter whose
 *  generation was replaced refuses to serve (no silent channel reuse) */
const generationRegistry = new Map<string, symbol>();

export function attachSshRoutes(`,
);

// delete unregisters the generation
apply(
  "F3 delete clears generation",
  `    await manager.close(wid);
    workspaceRouter.unregister(wid);`,
  `    await manager.close(wid);
    workspaceRouter.unregister(wid);
    generationRegistry.delete(wid);`,
);

// F7: fixed messages
apply(
  "F7 fixed messages",
  `        const status = httpMap[err.code] ?? 502;
        const message = err.code === "unreachable" ? CONNECT_TIMEOUT_LABEL : err.message;
        return c.json({ error: err.code, message }, status);`,
  `        const status = httpMap[err.code] ?? 502;
        // (astra wiring#7) FIXED messages per code - err.message may carry
        // ssh2 internals (key paths, banners); never echoed
        const fixedMessages = {
          timeout: "connection timed out",
          auth: "authentication failed",
          "hostkey-changed": "host key changed since last visit",
          "hostkey-first-use": "host key not yet trusted",
          unreachable: CONNECT_TIMEOUT_LABEL,
          limit: "connection limit reached",
          closed: "connection closed",
        };
        return c.json({ error: err.code, message: fixedMessages[err.code] ?? "connection failed" }, status);`,
);

fs.writeFileSync("src/server/ssh/routes.ts", t);
console.log("applied:", applied.join(", "));
