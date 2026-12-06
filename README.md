# Repo Analyst GitHub Action

Run commit-pinned, line-verified architecture, security, and CI/CD audits for any public GitHub repository in 10 lines of YAML.

## Usage

Add repository secrets `REPO_ANALYST_RAPIDAPI_KEY` (from [Repo Analyst on RapidAPI Hub](https://rapidapi.com/dihandff/api/repo-analyst1)) and `REPO_ANALYST_EMAIL`, then add `.github/workflows/repo-analyst.yml`:

```yaml
name: Repo Analyst Audit

on:
  workflow_dispatch:
  schedule:
    - cron: "0 6 * * 1"

jobs:
  audit:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Run Repo Analyst Audit
        id: audit
        uses: otpl8855-hash/repo-analyst-action@v1
        with:
          rapidapi-key: ${{ secrets.REPO_ANALYST_RAPIDAPI_KEY }}
          email: ${{ secrets.REPO_ANALYST_EMAIL }}
          fail-on-severity: CRITICAL

      - name: Upload JSON & Markdown Reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: repo-analyst-report
          path: |
            repo-analyst-report.md
            repo-analyst-report.json
          if-no-files-found: ignore
```

## Outputs
- `job-id`, `score` (`0-100`), `verdict` (`EXCELLENT` | `HEALTHY` | `NEEDS_ATTENTION` | `HIGH_RISK`)
- `top-findings-count`, `total-findings-count`, `email-status`
- `report-md-path`, `report-json-path`
- Automatically appends a **Top Priority Findings (Production & CI)** table to the GitHub Actions Job Summary (`GITHUB_STEP_SUMMARY`).

## Pricing & API Access
Start with **1 free full audit/month** on the `BASIC` plan (`$0/mo`) or pay-as-you-go on `PRO` (`$0/mo + $3.50/report`):
https://rapidapi.com/dihandff/api/repo-analyst1
