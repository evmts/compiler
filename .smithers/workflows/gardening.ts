import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md",
      timeoutSeconds: 60,
    },
    {
      name: "verify-manifest",
      run: "node -e 'const fs = require(\"node:fs\"); const m = JSON.parse(fs.readFileSync(\".smithers/factory.json\", \"utf8\")); if (m.apiVersion !== 1 || !Array.isArray(m.contributes?.triggers)) process.exit(1); console.log(\"triggers:\", m.contributes.triggers.length)'",
      timeoutSeconds: 60,
    },
  ],
})

const jsLintAndTypes = CiJob.make("js-lint-and-types", {
  steps: [
    {
      name: "install-deps",
      run: "pnpm install --frozen-lockfile && (cd libs/compiler && pnpm install --frozen-lockfile --ignore-scripts)",
      timeoutSeconds: 300,
    },
    {
      name: "biome-and-typecheck",
      run: "(cd libs/compiler && ../../node_modules/.bin/biome lint . && ../../node_modules/.bin/biome format . && pnpm run build:typecheck && pnpm run test:typecheck)",
      timeoutSeconds: 180,
    },
  ],
})

const rustAndFullSuite = CiJob.make("rust-and-full-suite", {
  needs: ["js-lint-and-types"],
  steps: [
    {
      name: "rust-checks-if-cargo-present",
      run: "if command -v cargo >/dev/null 2>&1; then cargo fmt --all -- --check && cargo clippy --locked --all-targets && cargo test --locked; else echo 'SKIP: cargo not installed in sandbox container'; fi",
      timeoutSeconds: 480,
    },
  ],
})

export default Flow.make("gardening", {
  description:
    "Daily repository gardening for evmts/compiler: prompt hygiene, Biome lint/format, TypeScript typechecks, and Rust clippy/fmt/proptest checks.",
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
    promptCheck: CiJob.Result,
    jsLintAndTypes: CiJob.Result,
    rustAndFullSuite: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      promptCheck: promptCheck.call(target),
      jsLintAndTypes: jsLintAndTypes.call(target),
      rustAndFullSuite: rustAndFullSuite.call(target),
    }),
})
