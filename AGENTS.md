# UNIFIND deployment policy

## Official environments

- Production: branch `main`, Cloudflare Pages project `unifind-dntu`, URL `https://unifind-dntu.pages.dev/`.
- Preview: branch `firebase-preview`, URL `https://firebase-preview.unifind-dntu.pages.dev/`.
- Preview files, credentials, environment settings, and deployment behavior are independent. Production-policy work must not modify them.

## Default development authority

- For normal code changes, fixes, optimizations, and features, AI may read, edit, build, test, commit, push a development branch, and create or update a pull request.
- Never push directly to `main`, merge `main`, deploy Production, or change the official website without a valid release command for the current release.
- A valid Production release command is exactly an unambiguous instruction such as `Deploy lên nhánh chính`, `Deploy website chính thức`, or `Deploy Production`.
- If the user only says `deploy` without naming an environment, ask which environment. Release authority applies once and cannot be reused for later changes.
- Never bypass CI. Do not merge or deploy a candidate whose required checks have not passed for the exact candidate SHA.

## Production

- Production changes are permitted only through `.github/workflows/deploy-production.yml` on `main`.
- Never add a production trigger other than `workflow_dispatch`.
- Production candidates must be full commit SHAs and must exactly match the selected `main` workflow ref.
- Both `github.actor` and `github.triggering_actor` must be explicitly authorized. `CodeWithBao` is the sole default. A second automation identity is allowed only through the repository variable `UNIFIND_PRODUCTION_AI_ACTOR`.
- Do not weaken or bypass the confirmation, provenance, Quality checks, secret-scan, environment, concurrency, or credential gates.
- Keep production mutation disabled until a separately reviewed change implements and documents the deployment operation.
- Production credentials belong only in the `production` GitHub environment. Never expose them to preflight jobs, logs, pull requests, or Preview workflows.
- Do not enable automatic Production deployment from `push`, `pull_request`, merge, `schedule`, `workflow_run`, Cloudflare Git integration, Deploy Hooks, or Render Auto Deploy.

## Safety boundaries

- Firebase migration must not enter Production before explicit acceptance.
- Do not delete production data, rename domains, enable Billing or Blaze, publish secrets, or disable Render/Supabase before a safe migration is approved.
- A rollback is allowed only within the current release authority, after compatibility and data safety have been verified. Otherwise fail closed.

## Ownership and review

- Changes to production policy, GitHub workflows, release guards, repository instructions, or ownership rules require review from `@CodeWithBao`.
- Do not commit secrets, generated credentials, database exports, or production data.
