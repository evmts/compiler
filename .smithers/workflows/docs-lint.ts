import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const postBuildIdempotency = CiJob.make("post-build-idempotency", {
  steps: [
    {
      name: "install-deps",
      run: "pnpm install --frozen-lockfile --ignore-scripts",
      timeoutSeconds: 300,
    },
    {
      name: "double-run-post-build-and-drift-check",
      run: "node scripts/check-generated.mjs",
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
      name: "provision-compilers-and-test-if-cargo-present",
      run: "bash scripts/test-native.sh",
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
