import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAction } from "../run.mjs";

function jsonResponse(status, body, headers = {}) {
  const hdr = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdr.get(String(k).toLowerCase()) ?? null },
    text: async () => JSON.stringify(body),
  };
}

test("runAction writes report files, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and enforces severity gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ri-gh-action-"));
  const outFile = join(dir, "gh-output.txt");
  const summaryFile = join(dir, "gh-summary.md");
  const mdFile = join(dir, "out", "report.md");
  const jsonFile = join(dir, "out", "report.json");
  const rawToken = "f".repeat(64);

  const mockFetch = async (url) => {
    if (url.endsWith("/v1/reports")) {
      return jsonResponse(202, { job_id: "job_gha000000000001", status: "completed", cached: true });
    }
    return jsonResponse(200, {
      job_id: "job_gha000000000001",
      status: "completed",
      email_status: "sent",
      download: { url: `https://api.repoanalyst.com/downloads/${rawToken}` },
      report: {
        score: 76,
        verdict: "HEALTHY",
        topFindings: [
          { severity: "HIGH", category: "ci_cd", scope: "ci_config", path: ".github/workflows/ci.yml", startLine: 18, endLine: 24, title: "Untrusted PR head execution" },
        ],
        domainFindings: [
          { severity: "HIGH", category: "ci_cd", scope: "ci_config", path: ".github/workflows/ci.yml", startLine: 18, endLine: 24, title: "Untrusted PR head execution" },
        ],
      },
      markdown_view: "# Full Audit\n",
    });
  };

  try {
    await assert.rejects(
      () => runAction({
        INPUT_RAPIDAPI_KEY: "secret-key-123",
        INPUT_EMAIL: "ci@example.com",
        INPUT_REPOSITORY_URL: "https://github.com/octocat/hello-world",
        INPUT_COMMIT: "HEAD",
        INPUT_OUTPUT_MD: mdFile,
        INPUT_OUTPUT_JSON: jsonFile,
        INPUT_FAIL_ON_SEVERITY: "HIGH",
        INPUT_WRITE_STEP_SUMMARY: "true",
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      }, { fetchImpl: mockFetch, sleepImpl: async () => {} }),
      /Severity gate failed/
    );

    assert.equal(await readFile(mdFile, "utf8"), "# Full Audit\n");
    const parsedJson = JSON.parse(await readFile(jsonFile, "utf8"));
    assert.equal(parsedJson.score, 76);

    const summary = await readFile(summaryFile, "utf8");
    assert.match(summary, /76\/100 \(HEALTHY\)/);
    assert.match(summary, /\/downloads\/\[REDACTED\]/);
    assert.equal(summary.includes(rawToken), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
