/** One-shot YAML repair: merge the broken multi-line printfs into single lines. */
const fs = require("node:fs");
let t = fs.readFileSync(".github/workflows/release.yml", "utf8");
const NLQ = "printf '%s" + "\n" + "'"; // the broken pattern: printf '%s<newline>'
while (t.includes(NLQ)) {
  t = t.replace(NLQ, "printf '%s'");
}
fs.writeFileSync(".github/workflows/release.yml", t);
console.log("printf patterns merged");
