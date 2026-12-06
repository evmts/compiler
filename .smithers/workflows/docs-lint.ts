import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const postBuildIdempotency = CiJob.make("post-build-idempotency", {
  steps: [
    {
      name: "install-deps",
      run: "pnpm install --frozen-lockfile && (cd libs/compiler && pnpm install --frozen-lockfile --ignore-scripts)",
      timeoutSeconds: 300,
    },
    {
      name: "double-run-post-build-and-drift-check",
      run: "node -e 'const crypto = require(\"node:crypto\"); const fs = require(\"node:fs\"); const cp = require(\"node:child_process\"); const targets = [\"libs/compiler/build/index.d.ts\", \"libs/compiler/build/llms.txt\"]; const snap = () => Object.fromEntries(targets.map((f) => [f, crypto.createHash(\"sha256\").update(fs.readFileSync(f)).digest(\"hex\")])); const before = snap(); const runPost = () => cp.execSync(\"pnpm run build:copy-types && pnpm run build:dts && pnpm run build:typecheck && pnpm run build:docs\", { cwd: \"libs/compiler\", stdio: \"inherit\" }); runPost(); const after1 = snap(); runPost(); const after2 = snap(); for (const f of targets) { if (after1[f] !== after2[f]) { console.error(\"NON-IDEMPOTENT post-build on\", f); process.exit(1); } if (before[f] !== after1[f]) { console.error(\"DRIFT detected in committed\", f); process.exit(1); } } console.log(\"post-build double-run idempotency and zero index.d.ts/llms.txt drift verified\");'",
      timeoutSeconds: 240,
    },
  ],
})

const compilerTests = CiJob.make("compiler-tests", {
  needs: ["post-build-idempotency"],
  steps: [
    {
      name: "typecheck-and-docs-links",
      run: "(cd libs/compiler && pnpm run test:typecheck) && test -s libs/compiler/test/GUIDE.md && ! grep -q 'github.com/tevm/compiler' CLAUDE.md README.md",
      timeoutSeconds: 180,
    },
    {
      name: "native-tests-if-cargo-present",
      run: "if command -v cargo >/dev/null 2>&1; then cargo test --locked; else echo 'SKIP: cargo not installed in sandbox container'; fi",
      timeoutSeconds: 480,
    },
  ],
})

export default Flow.make("docs-lint", {
  description:
    "Daily docs and generated artifact verification for evmts/compiler: double-run post-build idempotency, zero index.d.ts/llms.txt drift, typecheck, and tests.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: Schema.Struct({
    postBuildIdempotency: CiJob.Result,
    compilerTests: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      postBuildIdempotency: postBuildIdempotency.call(target),
      compilerTests: compilerTests.call(target),
    }),
})
