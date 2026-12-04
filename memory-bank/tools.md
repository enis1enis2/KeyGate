# Tools

Commands below are written for **PowerShell on Windows**. They are the ones
this repository is actually operated with; on Linux/macOS the same tools work
with `export` instead of `$env:`.

## GitHub CLI (`gh`)

Authenticated as the repository owner; the source of truth for alerts, runs,
releases and Pages settings.

```powershell
gh auth status

# Alert triage
gh api "repos/KeyGateOrg/KeyGate/dependabot/alerts?per_page=100" `
  --jq '[.[] | {n: .number, state, sev: .security_advisory.severity, pkg: .dependency.package.name}]'
gh api "repos/KeyGateOrg/KeyGate/code-scanning/alerts?state=open"
gh api "repos/KeyGateOrg/KeyGate/secret-scanning/alerts?state=open"

# Runs and releases
gh run list --limit 10
gh run watch <run-id>
gh release list --limit 5
gh release view --json tagName,targetCommitish,url

# Pages
gh api repos/KeyGateOrg/KeyGate/pages
gh api -X POST repos/KeyGateOrg/KeyGate/pages -f build_type=workflow
gh api -X POST repos/KeyGateOrg/KeyGate/pages/builds
```

Note: PowerShell splits `--jq` expressions that contain spaces. Keep them
single-token or read the plain JSON output.

## Git

```powershell
git config user.email "128625009+enis1enis2@users.noreply.github.com"
git status --short
git add frontend/src/demo .github/workflows/pages.yml
git commit -m "feat(demo): publish the real console with an in-browser mock API"
git push origin main
```

`git push` writes progress to stderr; PowerShell may report a non-zero exit
even when the push succeeded. Confirm with `git log origin/main -1`.

## Node.js / npm

```powershell
npm ci                            # reproducible install
npm run typecheck                 # backend
npm run lint                      # oxlint
npm run test:coverage             # Vitest + coverage
npm run build                     # tsc (backend) / tsc -b + vite build (frontend)
npm run build:demo                # frontend only: demo bundle in frontend/dist
```

## Docker

```powershell
docker build -t keygate:local .
docker run --rm -p 3000:3000 `
  -e KEYGATE_MASTER_KEY="$(openssl rand -hex 32)" `
  -e KEYGATE_ADMIN_TOKEN="$(openssl rand -hex 24)" `
  keygate:local
docker compose up -d --build
docker compose logs -f keygate
```

## Playwright and k6

```powershell
cd frontend
npm run test:e2e:install     # one-time Chromium download
npm run test:e2e             # login, tab navigation, gateway-key lifecycle

cd ..\load-tests
$env:SCENARIO = "smoke"      # smoke | load | ratelimit | soak
k6 run .\keygate.js
```

## Local demo preview

Build the Pages variant and serve the output; the app is the real console with
a mock API, so there is no backend to start.

```powershell
cd frontend
$env:VITE_DEMO = "1"; $env:VITE_BASE = "/"
npm run build:demo
npx --yes serve dist -l 4173
# http://127.0.0.1:4173/
```

For a production-base check, rebuild with `VITE_BASE=/KeyGate/` and confirm
`dist/index.html` references `/KeyGate/assets/...`. In the browser's network
panel the only requests should be the document and its hashed assets — any
`/api/*` or `/v1/*` entry means the interceptor did not install. Reloading must
reset created keys and pricing rows.

## Reference repositories

Shallow clones under `%USERPROFILE%\keygate-refs\` — read them for proven
approaches before inventing new routing, retry or key-storage logic.

| Repository | What to copy from it |
| :--- | :--- |
| `BerriAI/litellm` | Router strategies, fallbacks, provider adapters |
| `songquanpeng/one-api` | Channel/ability model, retries, quota accounting |
| `Portkey-AI/gateway` | Declarative config, target modes, retry/strategy schema |
