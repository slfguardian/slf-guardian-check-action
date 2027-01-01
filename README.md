Main project: https://github.com/slfguardian/package-guard

# SLF Guardian check (GitHub Action)

> For dependency checks on pull requests, see [SLF Guardian Package Guard](https://github.com/slfguardian/package-guard), which covers npm, PyPI, Go, Rust, Maven and RubyGems, including lockfiles.

Pre-action security checks for a pull request: vet the npm/PyPI packages the PR
adds and statically audit the source files it changes, before anything merges.

```yaml
name: security
on: pull_request
permissions:
  contents: read
jobs:
  slf-guardian:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # the action diffs the PR against its base
      - uses: slfguardian/slf-guardian-check-action@v1
        with:
          api-key: ${{ secrets.SLF_API_KEY }}
```

Get a free key (500 checks per month), no signup and no email:

```bash
curl -X POST https://slfguardian.com/v1/keys
```

Add the value as a repository secret named `SLF_API_KEY`
(Settings → Secrets and variables → Actions → New repository secret).

## What it checks

| Change in the PR | Check |
| --- | --- |
| `package.json`, `requirements*.txt`, `pyproject.toml` | Packages **added or changed** by the PR: existence, typosquatting, age, download count, install scripts, OSV advisories |
| `.py .js .ts .tsx .jsx .mjs .cjs .sh .bash .sql .rb .php .go .java .kt .ps1 .yml .yaml` | Static audit: `curl \| bash`, reverse shells, exfiltration of env vars or credential files, hard-coded secrets, `pickle.loads`, `shell=True`, TLS verification off |

Nothing is executed, and the submitted code is not stored. A `pass` verdict is
not proof that code or a package is safe; it means no known pattern matched.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `api-key` | — | `slf_live_...` key (required) |
| `fail-on` | `block` | Fail the job at this verdict or worse: `block`, `review`, `warn`, `never` |
| `check-packages` | `true` | Set to `false` to skip the package check |
| `audit-code` | `true` | Set to `false` to skip the code audit |
| `max-files` | `40` | Maximum changed files to audit |

## Outputs

`verdict` (worst verdict seen) and `findings` (count), readable in later steps
with `steps.<id>.outputs.verdict`.

The job summary shows findings with line numbers, for example:

```
**Verdict: BLOCK** · 5 finding(s)

### Packages — REVIEW
- `typosquat_risk` — lodassh: Name is one or two characters away from the popular package 'lodash'.
- `known_vulnerability` — lodassh: OSV lists 1 advisory for this package.

### Code audit — BLOCK
- `pipe_to_shell`:7 — Downloads a remote script and runs it immediately.
- `pickle_load`:4 — Deserializes untrusted data, which can execute code.
```

## Limits and cost

- 20 calls per minute per key, 40 files / 400 KB per audit, 20 packages per call.
- A free key includes 500 checks per month; after that the API answers 402 and
  the job tells you so instead of failing silently.
- Monthly card plans via [Polar](https://polar.sh): **Starter** ($9/month, 2,000 checks — [subscribe](https://buy.polar.sh/polar_cl_ebeojkhDpqjxXZOnF7uNKwlxKSQQcgJUONiQ848HWNt)) and **Team** ($19/month, 10,000 checks — [subscribe](https://buy.polar.sh/polar_cl_H8KA293QZ5wlX51nyX4T6R9oLtWv5b1W7jsj00MHm0x)). One API key can be used with this action, [Package Guard](https://slfguardian.com/package-guard), and the [Security API / MCP server](https://slfguardian.com/api). Each product has its own monthly quota of checks.
- With a key, prepaid extra checks cost 0.01 USD each;
  failed calls are not billed.

## Notes

- Requires `fetch-depth: 0` on `actions/checkout`, otherwise the base commit is
  not present and the action falls back to checking the whole manifest.
- Forked PRs run with a read-only token; the action needs no write permission,
  because it reports through the job summary instead of commenting on the PR.
- This action is a thin wrapper: it sends only the changed file contents and the
  package names to `https://slfguardian.com/v1/*`. No repository metadata is sent.

Other free SLF Guardian tools: [website security scan](https://slfguardian.com/scan) and [security tools](https://slfguardian.com/tools).

MIT licensed. API and docs: <https://slfguardian.com/api> · MCP server:
<https://mcp.slfguardian.com>
