#!/usr/bin/env node
/**
 * Self-contained zero-dependency GitHub Action runner for Repo Analyst.
 * Works both inside this monorepo and when published standalone as `repo-analyst-action`.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_HOST = "repo-analyst1.p.rapidapi.com";
const SEVERITY_ORDER = Object.freeze({
  NONE: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
});

function maskSecret(val) {
  if (typeof val === "string" && val.length > 0) {
    console.log(`::add-mask::${val}`);
  }
}

function redactDownloadUrl(url) {
  if (typeof url !== "string" || !url) return "";
  return url.replace(/\/downloads\/[0-9a-fA-F]{16,}/g, "/downloads/[REDACTED]");
}

function parseRetryAfter(headers, fallback = 15) {
  const raw = headers?.get?.("retry-after");
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 120) : fallback;
}

function setOutput(name, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const safe = String(value ?? "").replace(/[\r\n]+/g, " ");
  appendFileSync(outPath, `${name}=${safe}\n`, "utf8");
}

function writeFileEnsureDir(filePath, content) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

export async function runAction(env = process.env, { fetchImpl = globalThis.fetch, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const rapidApiKey = String(env.INPUT_RAPIDAPI_KEY || "").trim();
  const email = String(env.INPUT_EMAIL || "").trim();
  const repositoryUrl = String(env.INPUT_REPOSITORY_URL || "").trim();
  const commit = String(env.INPUT_COMMIT || "HEAD").trim() || "HEAD";
  const host = String(env.INPUT_RAPIDAPI_HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const outMd = String(env.INPUT_OUTPUT_MD || "repo-analyst-report.md").trim();
  const outJson = String(env.INPUT_OUTPUT_JSON || "repo-analyst-report.json").trim();
  const failOnSeverity = String(env.INPUT_FAIL_ON_SEVERITY || "NONE").trim().toUpperCase();
  const allScopes = /^(1|true|yes)$/i.test(String(env.INPUT_ALL_SCOPES || "false"));
  const writeStepSummary = !/^(0|false|no)$/i.test(String(env.INPUT_WRITE_STEP_SUMMARY ?? "true"));

  if (!rapidApiKey) throw new Error("Missing required input: rapidapi-key");
  if (!email) throw new Error("Missing required input: email");
  if (!repositoryUrl) throw new Error("Missing required input: repository-url");
  if (!(failOnSeverity in SEVERITY_ORDER)) {
    throw new Error(`Invalid fail-on-severity '${failOnSeverity}'. Use NONE, LOW, MEDIUM, HIGH, or CRITICAL.`);
  }

  maskSecret(rapidApiKey);
  const base = `https://${host}`;
  const headers = {
    "content-type": "application/json",
    "x-rapidapi-key": rapidApiKey,
    "x-rapidapi-host": host,
  };

  console.log(`Submitting ${repositoryUrl} (commit: ${commit}) to Repo Analyst...`);
  const createRes = await fetchImpl(`${base}/v1/reports`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      repository_url: repositoryUrl,
      email,
      commit,
      analysis_type: "1",
    }),
  });
  const createText = await createRes.text();
  let createBody = null;
  try { createBody = JSON.parse(createText); } catch { createBody = null; }
  if (!createRes.ok || !createBody?.job_id) {
    throw new Error(`POST /v1/reports failed (HTTP ${createRes.status}): ${createBody?.message || createText.slice(0, 200)}`);
  }

  const jobId = createBody.job_id;
  console.log(`Queued ${jobId} (ETA: ${createBody.estimated_window || "2-5 minutes"}, cached: ${Boolean(createBody.cached)})`);

  if (createBody.status !== "completed") {
    const deadline = Date.now() + 25 * 60 * 1000;
    while (true) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for job '${jobId}' to finish.`);
      }
      const waitRes = await fetchImpl(`${base}/v1/reports/${encodeURIComponent(jobId)}/wait?timeout=170`, { headers });
      if (waitRes.status === 429 || waitRes.status === 503) {
        const retrySec = parseRetryAfter(waitRes.headers, 30);
        console.log(`HTTP ${waitRes.status}; retrying after ${retrySec}s...`);
        await sleepImpl(retrySec * 1000);
        continue;
      }
      const waitText = await waitRes.text();
      let waitBody = null;
      try { waitBody = JSON.parse(waitText); } catch { waitBody = null; }
      if (!waitRes.ok || !waitBody?.status) {
        throw new Error(`GET /v1/reports/${jobId}/wait failed (HTTP ${waitRes.status}): ${waitBody?.message || waitText.slice(0, 200)}`);
      }
      console.log(`status=${waitBody.status} stage=${waitBody.stage || "working"} eta=${waitBody.estimated_remaining_seconds ?? "?"}s`);
      if (waitBody.status === "completed") break;
      if (waitBody.status === "failed") {
        throw new Error(`Analysis failed for '${jobId}': ${waitBody.error || "unknown error"}`);
      }
      if (waitBody.status === "quarantined") {
        throw new Error(`Report '${jobId}' was held by final safety validation (quarantined; not billed).`);
      }
      await sleepImpl(Math.min(parseRetryAfter(waitRes.headers, 5), 30) * 1000);
    }
  }

  const resultRes = await fetchImpl(`${base}/v1/reports/${encodeURIComponent(jobId)}/result`, { headers });
  const resultText = await resultRes.text();
  let result = null;
  try { result = JSON.parse(resultText); } catch { result = null; }
  if (!resultRes.ok || !result?.report) {
    throw new Error(`GET /v1/reports/${jobId}/result failed (HTTP ${resultRes.status}): ${result?.message || resultText.slice(0, 200)}`);
  }

  if (result.download?.url) {
    maskSecret(result.download.url);
  }

  const mdAbs = outMd ? writeFileEnsureDir(outMd, result.markdown_view || "") : "";
  const jsonAbs = outJson ? writeFileEnsureDir(outJson, JSON.stringify(result.report, null, 2)) : "";

  const report = result.report;
  const top = Array.isArray(report.topFindings) ? report.topFindings : [];
  const allFindings = Array.isArray(report.domainFindings) ? report.domainFindings : top;

  setOutput("job_id", jobId);
  setOutput("score", report.score ?? "");
  setOutput("verdict", report.verdict ?? "");
  setOutput("top_findings_count", top.length);
  setOutput("total_findings_count", allFindings.length);
  setOutput("email_status", result.email_status ?? "");
  setOutput("report_md_path", mdAbs);
  setOutput("report_json_path", jsonAbs);

  if (writeStepSummary && env.GITHUB_STEP_SUMMARY) {
    const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
    const lines = [
      `## Repo Analyst Audit — ${report.score ?? "?"}/100 (${report.verdict ?? "UNKNOWN"})`,
      "",
      `- **Job ID:** \`${jobId}\``,
      `- **Findings:** ${top.length} Top Priority (Production & CI) / ${allFindings.length} Total Verified`,
      `- **Email Delivery:** \`${result.email_status ?? "n/a"}\``,
    ];
    if (result.download?.url) {
      lines.push(`- **Download Link:** \`${redactDownloadUrl(result.download.url)}\``);
    }
    lines.push("");
    if (top.length > 0) {
      lines.push("| Severity | Category | Location | Finding |", "| :--- | :--- | :--- | :--- |");
      for (const f of top) {
        const range = f.startLine != null && f.endLine != null ? `:${f.startLine}-${f.endLine}` : "";
        lines.push(`| **${cell(f.severity)}** | ${cell(f.category)} | \`${cell(f.path)}${range}\` | ${cell(f.title)} |`);
      }
    } else {
      lines.push("No high-priority Production or CI findings reported.");
    }
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`, "utf8");
  }

  if (failOnSeverity !== "NONE") {
    const minRank = SEVERITY_ORDER[failOnSeverity];
    const offending = allFindings.filter((f) => {
      const scope = String(f?.scope || "production").toLowerCase();
      if (!allScopes && scope !== "production" && scope !== "ci_config") return false;
      return (SEVERITY_ORDER[String(f?.severity || "").toUpperCase()] || 0) >= minRank;
    });
    if (offending.length > 0) {
      throw new Error(`Severity gate failed: ${offending.length} verified finding(s) >= ${failOnSeverity}.`);
    }
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runAction().catch((err) => {
    console.error(`::error::${err?.message || err}`);
    process.exit(1);
  });
}
