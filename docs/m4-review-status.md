# M4 draft review status (2026-12-29, critique-first round)

Reviews: neon 3-4T sessions (critique → minimal fixes → verdict). Transcripts:
`ws/hanchat_ui_test/logs/neon-m4-{manager,knownhosts,adapter}-critique.md`.

| Draft | Lines | Critique verdict | Findings | Wiring blockers |
|---|---|---|---|---|
| `manager.ts` | 434 | **FIX-THEN-SHIP** | 5 (3 High) | ① teardown-before-cap order ② zombie "connecting" entry on emit throw ③ hostVerifier sync-contract mismatch + `as unknown` cast + cache bypass risk |
| `knownHosts.ts` | 136 | **FIX-THEN-SHIP** | 6 (2 High, 2 Med, 2 Low) | ① verify/approve TOCTOU → CAS contract ② canonical host:port key format (verify/approve/pins/remove) ⑤ HostKeyChangedError.oldAlg |
| `adapter.ts` | 418 | **FIX-THEN-SHIP** | 5 (3 High, 2 Med) | ① symlink/root containment bypass (read follows links; list/write skip ancestor checks → realpath-verify) ② unbounded read OOM → handle-read with MAX+1 abort + fstat-anchored recordSeen ③ write conflict/symlink TOCTOU + evictable lastSeen ⑤ temp: 64-bit random + O_EXCL + pre-try error mapping |

## Notes
- All three drafts: NO credential/absolute-path leaks found in the critique passes ✓
- Neon repeatedly flagged "part 2 not supplied" — the 10k ask.php cap forced 2-part
  splits; the part-2 critique rode the T2 consolidation (manager/adapter covered
  from part-1 context; part-2-specific code paths get a wiring-time audit).
- adapter verdict lists Part 2 as unaudited — the save-ladder tail (delete/rename/
  mkdir/watch helpers) needs a focused pass at M4(5).
- knownHosts SHIP-blockers are contract changes (CAS verify signature, canonical
  keys) — cheaper to fix at draft stage than at wiring.

## Next
1. Apply the blockers to the drafts (draft-revision round, same neon sessions).
2. Re-critique the revised files (quick: T-verdict only).
3. M4(1)-(10) wiring starts only when all three are SHIP.
