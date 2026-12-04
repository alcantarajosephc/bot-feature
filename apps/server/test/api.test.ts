import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Ticket } from "@agents/core";
import { buildApp } from "../src/app.ts";
import { createRuntime, type Runtime } from "../src/runtime.ts";

let rt: Runtime;
let app: FastifyInstance;
let dataDir: string;
const H = { host: "localhost:4317" };
const fetchCalls: { url: string; auth: string }[] = [];

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-api-"));
  rt = createRuntime({
    dataDir,
    provider: "demo",
    sampleRepo: true,
    demoDelayMs: 1,
    memory: true,
    ghRunner: async (args) => {
      const n = args[2];
      if (n === "404") return { code: 1, stdout: "", stderr: "Could not resolve to an issue" };
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ number: Number(n), title: "Add a greet function", body: "greet(name) from an issue", state: "OPEN", url: `https://github.com/a/b/issues/${n}`, labels: [], comments: [] }),
      };
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, auth: String((init?.headers as Record<string, string>)?.authorization ?? "") });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (url.endsWith("/rest/api/3/myself")) return json({ displayName: "Test User" });
      if (url.includes("/rest/api/3/issue/PROJ-123"))
        return json({
          key: "PROJ-123",
          fields: { summary: "Greet users by name", description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Add greet(name)." }] }] }, status: { name: "To Do", statusCategory: { key: "new" } } },
        });
      if (url.endsWith("/2.0/user")) return json({ display_name: "Bit User", account_id: "me" });
      return json({ errorMessages: ["Issue does not exist"] }, 404);
    },
  });
  app = await buildApp(rt);
});
afterAll(async () => {
  await app.close();
  await rt.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

describe("API", () => {
  it("serves the team state", async () => {
    const r = await app.inject({ method: "GET", url: "/api/state", headers: H });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.roles.map((x: { id: string }) => x.id)).toEqual(["ceo", "pm", "designer", "cto", "security", "dev", "qa", "docs"]);
    expect(body.workers).toHaveLength(8);
    expect(body.settings.provider).toBe("demo");
  });

  it("rejects requests from other hosts or origins", async () => {
    expect((await app.inject({ method: "GET", url: "/api/state", headers: { host: "evil.example" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/tickets", headers: { ...H, origin: "https://evil.example" }, payload: { title: "x" } })).statusCode).toBe(403);
  });

  it("validates new tickets", async () => {
    const r = await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { title: "" } });
    expect(r.statusCode).toBe(400);
  });

  it("runs a ticket end to end and exposes every role's output", async () => {
    const r = await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { title: "Add a greet function", description: "greet(name)" } });
    expect(r.statusCode).toBe(201);
    const t = r.json() as Ticket;
    const done = await rt.team.waitForFinal(t.id);
    expect(done.status).toBe("pr_ready");
    const d = (await app.inject({ method: "GET", url: `/api/tickets/${t.id}`, headers: H })).json();
    expect(d.runs.map((x: { stageId: string }) => x.stageId)).toContain("docs");
    expect(d.ticket.prBody).toContain("Product Manager");
    expect(d.logs.length).toBeGreaterThan(5);
    const run = d.runs[0];
    const tr = await app.inject({ method: "GET", url: `/api/tickets/${t.id}/runs/${run.id}/transcript`, headers: H });
    expect(tr.statusCode).toBe(200);
  });

  it("previews a GitHub issue before sending it", async () => {
    const ok = await app.inject({ method: "GET", url: "/api/issues/preview?ref=" + encodeURIComponent("https://github.com/a/b/issues/7"), headers: H });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ title: "Add a greet function", sourceRef: "a/b#7", sourceUrl: "https://github.com/a/b/issues/7" });
    const missing = await app.inject({ method: "GET", url: "/api/issues/preview?ref=a/b%23404", headers: H });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/a\/b#404/);
    // the sample target has no GitHub remote, so "#7" can't be resolved
    const short = await app.inject({ method: "GET", url: "/api/issues/preview?ref=%237", headers: H });
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toMatch(/GitHub remote|full issue link/);
  });

  it("creates a ticket from a GitHub issue and refuses duplicates while it runs", async () => {
    const r = await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { issue: "a/b#8" } });
    expect(r.statusCode).toBe(201);
    const t = r.json() as Ticket;
    expect(t).toMatchObject({ source: "github", sourceRef: "a/b#8", title: "Add a greet function" });
    const dup = await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { issue: "https://github.com/a/b/issues/8" } });
    expect(dup.statusCode).toBe(409);
    const done = await rt.team.waitForFinal(t.id);
    expect(done.prBody).toContain("Closes a/b#8");
  });

  it("runs a follow-up on a finished ticket", async () => {
    const t = (await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { title: "Add a greet function" } })).json() as Ticket;
    await rt.team.waitForFinal(t.id);
    const url = `/api/tickets/${t.id}/follow-up`;
    expect((await app.inject({ method: "POST", url, headers: H, payload: { kind: "nope" } })).statusCode).toBe(400);
    const review = await app.inject({ method: "POST", url, headers: H, payload: { kind: "review" } });
    expect(review.statusCode).toBe(400);
    expect(review.json().error).toMatch(/no PR/i);
    const ok = await app.inject({ method: "POST", url, headers: H, payload: { kind: "change", text: "Also trim names." } });
    expect(ok.statusCode).toBe(200);
    const done = await rt.team.waitForFinal(t.id);
    expect(done.revisions?.[0]).toMatchObject({ n: 1, kind: "change", status: "done" });
    const d = (await app.inject({ method: "GET", url: `/api/tickets/${t.id}`, headers: H })).json();
    expect(d.runs.filter((r: { revision?: number }) => r.revision === 1).length).toBe(4);
  });

  it("waits for the go on a bug ticket's plan, then runs it; Verify on test reports on the deployed build", async () => {
    await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { requireApproval: true } });
    try {
      const t = (await app.inject({ method: "POST", url: "/api/tickets", headers: H, payload: { title: "Fix the greet fallback", type: "bug" } })).json() as Ticket;
      expect(t.type).toBe("bug");
      const waiting = await rt.team.waitForStatus(t.id, ["awaiting_approval"]);
      expect(waiting.brief).toContain("CTO");
      const runs = (await app.inject({ method: "GET", url: `/api/tickets/${t.id}`, headers: H })).json().runs.map((r: { stageId: string }) => r.stageId);
      expect(runs).not.toContain("ceo");
      expect(runs).not.toContain("dev");

      expect((await app.inject({ method: "POST", url: `/api/tickets/${t.id}/plan-changes`, headers: H, payload: {} })).statusCode).toBe(400);
      const go = await app.inject({ method: "POST", url: `/api/tickets/${t.id}/approve`, headers: H, payload: { notes: "Minimal fix." } });
      expect(go.statusCode).toBe(200);
      const done = await rt.team.waitForFinal(t.id);
      expect(done.status).toBe("pr_ready");
      expect((await app.inject({ method: "POST", url: `/api/tickets/${t.id}/approve`, headers: H, payload: {} })).json().error).toMatch(/not waiting/);

      const verify = await app.inject({ method: "POST", url: `/api/tickets/${t.id}/follow-up`, headers: H, payload: { kind: "verify", text: "Deployed to https://test.example.com" } });
      expect(verify.statusCode).toBe(200);
      const checked = await rt.team.waitForFinal(t.id);
      expect(checked.revisions?.at(-1)).toMatchObject({ kind: "verify", status: "done" });
    } finally {
      await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { requireApproval: false } });
    }
  });

  it("validates the branch name pattern and the workflow settings", async () => {
    const put = (payload: object) => app.inject({ method: "PUT", url: "/api/settings", headers: H, payload });
    const ok = await put({ branchTemplate: " bugfix/XY-{key} ", playbookPath: "~/.claude/commands/ticket.md", testCommand: "npm test\nnpm run lint" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings).toMatchObject({ branchTemplate: "bugfix/XY-{key}", playbookPath: "~/.claude/commands/ticket.md", testCommand: "npm test\nnpm run lint" });
    for (const bad of ["develop", "-{key}", "a..{key}", "bug fix/{key}"]) expect((await put({ branchTemplate: bad })).statusCode, bad).toBe(400);
    await put({ branchTemplate: "", playbookPath: "", testCommand: "" });
  });

  it("runs the research loop and turns an approved idea into a ticket", async () => {
    await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { productBrief: "Math helpers for schools.", maxIdeas: 4, ideasPerRound: 2 } });
    const start = await app.inject({ method: "POST", url: "/api/lab/start", headers: H });
    expect(start.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/lab/start", headers: H })).statusCode).toBe(400);
    const st = await rt.lab.waitUntilIdle();
    expect(st.stopReason).toBe("limit");
    const ideas = (await app.inject({ method: "GET", url: "/api/ideas", headers: H })).json();
    expect(ideas).toHaveLength(4);
    const lab = (await app.inject({ method: "GET", url: "/api/lab", headers: H })).json();
    expect(lab).toMatchObject({ state: "idle", ideasThisRun: 4 });

    const sent = await app.inject({ method: "POST", url: `/api/ideas/${ideas[0].id}/send`, headers: H });
    expect(sent.statusCode).toBe(201);
    expect(sent.json()).toMatchObject({ source: "idea", title: ideas[0].title });
    expect((await app.inject({ method: "POST", url: `/api/ideas/${ideas[0].id}/send`, headers: H })).statusCode).toBe(400);
    const dis = await app.inject({ method: "POST", url: `/api/ideas/${ideas[1].id}/dismiss`, headers: H });
    expect(dis.json().status).toBe("dismissed");
    await rt.team.waitForFinal(sent.json().id);
    expect((await app.inject({ method: "POST", url: "/api/lab/stop", headers: H })).statusCode).toBe(200);
  });

  it("validates and saves settings", async () => {
    const bad = await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { ticketConcurrency: 99 } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { roleModels: { ceo: "claude-sonnet-5-5" }, dryRun: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings.roleModels.ceo).toBe("claude-sonnet-5-5");
    const state = (await app.inject({ method: "GET", url: "/api/state", headers: H })).json();
    expect(state.roles.find((x: { id: string }) => x.id === "ceo").model).toBe("claude-sonnet-5-5");
  });

  it("stores API keys locally and never returns them", async () => {
    const put = await app.inject({ method: "PUT", url: "/api/secrets", headers: H, payload: { anthropicApiKey: "sk-ant-secret-value" } });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain("sk-ant-secret-value");
    for (const url of ["/api/settings", "/api/state"]) {
      const r = await app.inject({ method: "GET", url, headers: H });
      expect(r.body).not.toContain("sk-ant-secret-value");
    }
    expect((await app.inject({ method: "GET", url: "/api/settings", headers: H })).json().secrets.anthropicApiKey.set).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8")).toContain("sk-ant-secret-value");
  });

  it("loads Jira tickets once Jira is set up, sending the token only to the configured site", async () => {
    const before = await app.inject({ method: "GET", url: "/api/issues/preview?ref=PROJ-123", headers: H });
    expect(before.statusCode).toBe(400);
    expect(before.json().error).toMatch(/Jira is not set up/);
    expect(fetchCalls).toHaveLength(0);

    const bad = await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { jiraSite: "evil.example.com" } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { jiraSite: "https://acme.atlassian.net/", atlassianEmail: "dev@acme.test", jiraProjectKey: "proj" } });
    expect(ok.json().settings).toMatchObject({ jiraSite: "acme.atlassian.net", jiraProjectKey: "PROJ" });
    const put = await app.inject({ method: "PUT", url: "/api/secrets", headers: H, payload: { jiraToken: "jira-secret-token", bitbucketToken: "bb-secret-token" } });
    expect(put.body).not.toMatch(/secret-token/);
    expect(put.json().secrets).toMatchObject({ jiraToken: { set: true }, bitbucketToken: { set: true } });

    for (const ref of ["PROJ-123", "https://acme.atlassian.net/browse/PROJ-123"]) {
      const r = await app.inject({ method: "GET", url: "/api/issues/preview?ref=" + encodeURIComponent(ref), headers: H });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ title: "Greet users by name", source: "jira", sourceRef: "PROJ-123", sourceUrl: "https://acme.atlassian.net/browse/PROJ-123" });
      expect(r.json().description).toContain("Add greet(name).");
    }
    const other = await app.inject({ method: "GET", url: "/api/issues/preview?ref=" + encodeURIComponent("https://evil.atlassian.net/browse/PROJ-1"), headers: H });
    expect(other.statusCode).toBe(400);
    expect(fetchCalls.every((c) => c.url.startsWith("https://acme.atlassian.net/"))).toBe(true);
    expect(fetchCalls[0]!.auth).toBe("Basic " + Buffer.from("dev@acme.test:jira-secret-token").toString("base64"));

    const checks = (await app.inject({ method: "GET", url: "/api/checks", headers: H })).json();
    expect(checks.jira).toMatchObject({ configured: true, ok: true, user: "Test User" });
    expect(checks.bitbucket).toMatchObject({ configured: true, ok: true, user: "Bit User" });
    expect(JSON.stringify(checks)).not.toMatch(/secret-token/);
  });

  it("rejects unknown secret names", async () => {
    const r = await app.inject({ method: "PUT", url: "/api/secrets", headers: H, payload: { somethingElse: "x" } });
    expect(r.statusCode).toBe(400);
  });
});

describe("folder with several repos", () => {
  it("reports each repo of a workspace folder and stores the repo choice and per-repo test commands", async () => {
    const { createSampleWorkspace } = await import("../../../packages/core/src/testing/sampleRepo.ts");
    const ws = createSampleWorkspace(["web", "api"]);
    const before = rt.getSettings().targetRepo;
    try {
      const put = await app.inject({
        method: "PUT",
        url: "/api/settings",
        headers: H,
        payload: { targetRepo: ws.path, workspaceRepos: ["web"], repoTestCommands: { web: " npm test ", api: "" } },
      });
      expect(put.statusCode).toBe(200);
      expect(put.json().settings.workspaceRepos).toEqual(["web"]);
      expect(put.json().settings.repoTestCommands).toEqual({ web: "npm test" });

      const checks = (await app.inject({ method: "GET", url: "/api/checks", headers: H })).json();
      expect(checks.repo).toMatchObject({ ok: true, kind: "workspace", host: "other" });
      expect(checks.repo.repos.map((r: { name: string; ok: boolean }) => [r.name, r.ok])).toEqual([
        ["api", true],
        ["web", true],
      ]);
    } finally {
      await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { targetRepo: before, workspaceRepos: [], repoTestCommands: {} } });
      ws.cleanup();
    }
  });
  it("stores PR target branches and refuses names git would misread", async () => {
    const before = rt.getSettings();
    try {
      const ok = await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { baseBranch: " release ", repoBaseBranches: { server: "release/2.0", web: "" } } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().settings.baseBranch).toBe("release");
      expect(ok.json().settings.repoBaseBranches).toEqual({ server: "release/2.0" });
      for (const bad of ["--upload-pack=x", "a..b", "feature branch", "x.lock", "a//b", "/abs"]) {
        expect((await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { baseBranch: bad } })).statusCode, bad).toBe(400);
        expect((await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { repoBaseBranches: { api: bad } } })).statusCode, bad).toBe(400);
      }
    } finally {
      await app.inject({ method: "PUT", url: "/api/settings", headers: H, payload: { baseBranch: before.baseBranch ?? "", repoBaseBranches: before.repoBaseBranches ?? {} } });
    }
  });
});
