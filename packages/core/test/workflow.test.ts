import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitService } from "../src/git/gitService.ts";
import { renderBranchName } from "../src/pipeline/team.ts";
import { createSampleRepo, removeDir } from "../src/testing/sampleRepo.ts";
import { SAMPLE_TICKET } from "../src/testing/scenario.ts";
import { createTestTeam, type TestTeam } from "../src/testing/testTeam.ts";
import type { Ticket } from "../src/types.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const stagesRun = (env: TestTeam) => env.provider.calls.map((c) => c.stageId);
const logs = (env: TestTeam, id: string) => env.store.listLogs({ ticketId: id, limit: 1000 }).map((l) => l.text);

describe("the developer's workflow", () => {
  let env: TestTeam | undefined;
  const temp: string[] = [];
  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
    for (const d of temp.splice(0)) removeDir(d);
  });

  describe("bug tickets", () => {
    it("skip the CEO and Designer, and still go through planning, Dev, QA, Security and Docs", async () => {
      env = await createTestTeam();
      const t = env.team.submit({ ...SAMPLE_TICKET, type: "bug" }, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status, done.error).toBe("pr_ready");
      expect(stagesRun(env)).not.toContain("ceo");
      expect(stagesRun(env)).not.toContain("designer");
      expect(stagesRun(env)).toEqual(expect.arrayContaining(["pm", "cto", "security-plan", "dev", "qa", "security-diff", "docs"]));
    });

    it("features still get the whole team", async () => {
      env = await createTestTeam();
      const t = env.team.submit({ ...SAMPLE_TICKET, type: "feature" }, env.repo.path);
      await env.team.waitForFinal(t.id);
      expect(stagesRun(env)).toEqual(expect.arrayContaining(["ceo", "designer"]));
    });
  });

  describe("waiting for the developer's go", () => {
    it("stops after planning with the brief, changes nothing, and Dev starts only after go (with the notes)", async () => {
      env = await createTestTeam({ settings: { requireApproval: true } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const waiting = await env.team.waitForStatus(t.id, ["awaiting_approval"]);
      expect(waiting.brief).toContain("CTO (Theo)");
      expect(waiting.brief).toContain("Add src/greet.js with tests.");
      expect(stagesRun(env)).not.toContain("dev");
      expect(git(waiting.worktree!, "status", "--porcelain")).toBe("");
      expect(git(waiting.worktree!, "rev-parse", "HEAD")).toBe(waiting.baseSha);

      env.team.approve(t.id, "Keep it to one file plus its test.");
      const done = await env.team.waitForFinal(t.id);
      expect(done.status, done.error).toBe("pr_ready");
      const dev = env.provider.calls.find((c) => c.stageId === "dev")!;
      expect(dev.prompt).toContain("Keep it to one file plus its test.");
      // planning ran once: approving doesn't redo it
      expect(stagesRun(env).filter((s) => s === "cto")).toHaveLength(1);
    });

    it("sends plan changes back to the CTO and waits again", async () => {
      env = await createTestTeam({ settings: { requireApproval: true } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      await env.team.waitForStatus(t.id, ["awaiting_approval"]);
      expect(() => env!.team.requestPlanChanges(t.id, "  ")).toThrow(/what should change/);
      env.team.requestPlanChanges(t.id, "Put the helper in src/text/greet.js instead.");
      await env.team.waitForStatus(t.id, ["running"]);
      const again = await env.team.waitForStatus(t.id, ["awaiting_approval"]);
      const ctoCalls = env.provider.calls.filter((c) => c.stageId === "cto");
      expect(ctoCalls).toHaveLength(2);
      expect(ctoCalls[1]!.prompt).toContain("Put the helper in src/text/greet.js instead.");
      expect(stagesRun(env)).not.toContain("dev");
      expect(again.status).toBe("awaiting_approval");
    });

    it("doesn't hold a ticket slot while waiting, and cancel / retry work on a waiting ticket", async () => {
      env = await createTestTeam({ settings: { requireApproval: true, ticketConcurrency: 1 } });
      const a = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const b = env.team.submit({ ...SAMPLE_TICKET, title: "Add a farewell function" }, env.repo.path);
      await env.team.waitForStatus(a.id, ["awaiting_approval"]);
      await env.team.waitForStatus(b.id, ["awaiting_approval"]);

      env.team.cancel(a.id);
      expect(env.store.getTicket(a.id)!.status).toBe("cancelled");
      env.team.retry(a.id);
      const back = await env.team.waitForStatus(a.id, ["awaiting_approval"]);
      expect(back.brief).toContain("CTO");
      expect(() => env!.team.approve(b.id + "x")).toThrow(/not found/);
      await expect(env.team.followUp(b.id, { kind: "change", text: "x" })).rejects.toThrow(/PR/);
    });

    it("isn't used when the setting is off", async () => {
      env = await createTestTeam();
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status).toBe("pr_ready");
      expect(done.brief).toBeUndefined();
    });
  });

  describe("playbook", () => {
    it("gives every role the developer's workflow file, without its front matter, and never changes it", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-playbook-"));
      temp.push(dir);
      const file = path.join(dir, "ticket.md");
      const content = "---\ndescription: my ticket flow\n---\n\nTicket: $ARGUMENTS\n\n## Evidence\n- Red/green first, codeword PLAYBOOK-OTTER.\n";
      fs.writeFileSync(file, content);
      env = await createTestTeam({ settings: { playbookPath: file } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status).toBe("pr_ready");
      for (const c of env.provider.calls) {
        expect(c.systemPrompt, c.stageId).toContain("# The developer's playbook");
        expect(c.systemPrompt).toContain("PLAYBOOK-OTTER");
        expect(c.systemPrompt).not.toContain("description: my ticket flow");
        expect(c.systemPrompt).not.toContain("$ARGUMENTS");
      }
      expect(fs.readFileSync(file, "utf8")).toBe(content);
      expect(logs(env, t.id).some((l) => /Playbook for the team \(read only\): ticket\.md/.test(l))).toBe(true);
    });

    it("carries on without it when the file is missing", async () => {
      env = await createTestTeam({ settings: { playbookPath: path.join(os.tmpdir(), "rb-no-such-playbook.md") } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status).toBe("pr_ready");
      expect(env.provider.calls[0]!.systemPrompt).not.toContain("# The developer's playbook");
      expect(logs(env, t.id).some((l) => /Playbook not used/.test(l))).toBe(true);
    });
  });

  describe("branch names", () => {
    const jira = { ...SAMPLE_TICKET, source: "jira", sourceRef: "PROJ-8145", sourceUrl: "https://acme.atlassian.net/browse/PROJ-8145", type: "bug" as const };

    it("renders the pattern and cleans it into a valid git branch name", () => {
      const t = { ...jira, id: "abc123" } as Ticket;
      expect(renderBranchName("bugfix/XY-{key}", t)).toBe("bugfix/XY-PROJ-8145");
      expect(renderBranchName("{type}/{key}-{slug}", t)).toBe("bugfix/PROJ-8145-add-a-greet-function");
      expect(renderBranchName("feature/{id}", { ...t, source: "manual", sourceRef: undefined } as Ticket)).toBe("feature/abc123");
      expect(renderBranchName("x/{key}", { ...t, source: "manual", sourceRef: undefined } as Ticket)).toBe("x/abc123");
      expect(renderBranchName("x/{key}", { ...t, source: "github", sourceRef: "acme/web#42" } as Ticket)).toBe("x/42");
      expect(renderBranchName("we ird//..name {key}.lock", t)).toBe("we-ird/.name-PROJ-8145-lock");
    });

    it("uses the pattern for the ticket branch, and adds the ticket id when that branch already exists", async () => {
      env = await createTestTeam({ settings: { branchTemplate: "bugfix/XY-{key}" } });
      const first = env.team.submit(jira, env.repo.path);
      const a = await env.team.waitForFinal(first.id);
      expect(a.status, a.error).toBe("pr_ready");
      expect(a.branch).toBe("bugfix/XY-PROJ-8145");
      expect(git(a.worktree!, "rev-parse", "--abbrev-ref", "HEAD")).toBe("bugfix/XY-PROJ-8145");

      const second = env.team.submit(jira, env.repo.path);
      const b = await env.team.waitForFinal(second.id);
      expect(b.branch).toBe(`bugfix/XY-PROJ-8145-${b.id}`);
      expect(logs(env, b.id).some((l) => /already exists/.test(l))).toBe(true);
    });

    it("never uses a shared branch name, even if the pattern produces one", async () => {
      env = await createTestTeam({ settings: { branchTemplate: "develop" } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.branch).toBe(`develop-${done.id}`);
    });

    it("git refuses to push or create shared branches, and pushes a custom ticket branch", async () => {
      const repo = createSampleRepo();
      temp.push(repo.root);
      const svc = new GitService();
      const wtDir = path.join(repo.root, "wt");
      await expect(svc.createWorktree({ repoPath: repo.path, worktreesDir: wtDir, ticketId: "t1", slug: "s", defaultBranch: "main", branch: "develop" })).rejects.toThrow(/shared branch/);
      const wt = await svc.createWorktree({ repoPath: repo.path, worktreesDir: wtDir, ticketId: "t2", slug: "s", defaultBranch: "main", branch: "bugfix/XY-PROJ-1" });
      fs.writeFileSync(path.join(wt.path, "a.txt"), "a");
      await svc.commitAll(wt.path, "a");
      for (const b of ["main", "master", "develop", "x-develop", "release"]) {
        await expect(svc.pushBranch({ worktree: wt.path, branch: b, defaultBranch: "main" }), b).rejects.toThrow(/refus/i);
      }
      await svc.pushBranch({ worktree: wt.path, branch: "bugfix/XY-PROJ-1", defaultBranch: "main" });
      expect(git(repo.remote, "rev-parse", "bugfix/XY-PROJ-1")).toBe(git(wt.path, "rev-parse", "HEAD"));
      expect(await svc.branchExists(repo.path, "bugfix/XY-PROJ-1")).toBe(true);
      expect(await svc.branchExists(repo.path, "bugfix/XY-PROJ-2")).toBe(false);
    });
  });

  describe("several checks before the PR", () => {
    it("runs every line of the test command, all must pass, and Dev and QA may run them", async () => {
      env = await createTestTeam({ settings: { testCommand: "npm test\nnode --version" } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status, done.error).toBe("pr_ready");
      const text = logs(env, t.id);
      expect(text).toContain("Automated test gate: running `npm test`");
      expect(text).toContain("Automated test gate: running `node --version`");
      for (const id of ["dev", "qa"]) {
        expect(env.provider.calls.find((c) => c.stageId === id)!.policy.commands).toEqual(expect.arrayContaining(["npm test", "node --version"]));
      }
      expect(done.prBody).toContain("npm test · node --version");
    });

    it("fails the gate when a later check fails, and stops at the first failure", async () => {
      env = await createTestTeam({ settings: { testCommand: "npm test\nnode -e process.exit(3)\nnode --version" } });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const done = await env.team.waitForFinal(t.id);
      expect(done.status).toBe("failed");
      const text = logs(env, t.id);
      expect(text).toContain("Automated test gate: running `node -e process.exit(3)`");
      expect(text).not.toContain("Automated test gate: running `node --version`");
      const sentBack = env.provider.calls.filter((c) => c.stageId === "dev" && c.prompt.includes("automated test gate"));
      expect(sentBack.length).toBeGreaterThan(0);
      expect(sentBack[0]!.prompt).toContain("FAILED");
    });
  });

  describe("verifying the deployed build", () => {
    const deployed = /now deployed/;

    it("has QA check the deployed environment and report, without changing code or the PR", async () => {
      env = await createTestTeam();
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      const first = await env.team.waitForFinal(t.id);
      const head = git(first.worktree!, "rev-parse", "HEAD");
      const before = env.provider.calls.length;
      await expect(env.team.followUp(t.id, { kind: "verify", text: " " })).rejects.toThrow(/where it is deployed/);

      await env.team.followUp(t.id, { kind: "verify", text: "Deployed to https://test.example.com, build 42." });
      const done = await env.team.waitForFinal(t.id);
      const calls = env.provider.calls.slice(before);
      expect(calls.map((c) => c.stageId)).toEqual(["qa"]);
      expect(calls[0]!.prompt).toMatch(deployed);
      expect(calls[0]!.prompt).toContain("https://test.example.com");
      expect(done.status).toBe("pr_ready");
      expect(done.revisions!.at(-1)).toMatchObject({ kind: "verify", status: "done" });
      expect(done.revisions!.at(-1)!.summary).toMatch(/^Verified on the deployed build/);
      expect(done.report).toContain("Verification of the deployed build");
      expect(git(done.worktree!, "rev-parse", "HEAD")).toBe(head);
      expect(done.prBody).toBe(first.prBody);
      expect(logs(env, t.id)).not.toContain(expect.stringMatching(/Automated test gate: running/) as unknown as string);
    });

    it("reports failures on the deployed build without sending work back to Dev", async () => {
      env = await createTestTeam({
        wrap: (base) => (req) =>
          req.stageId === "qa" && deployed.test(req.prompt)
            ? {
                output: {
                  summary: "Password checklist missing on test.",
                  testCommand: "npx playwright test deployed.spec.ts",
                  testsPassed: false,
                  testOutput: "1 failed",
                  criteria: [{ id: "AC-1", status: "fail", evidence: "screenshot output/ac1.png" }],
                  failures: ["Checklist not shown on the signup page"],
                },
              }
            : base(req),
      });
      const t = env.team.submit(SAMPLE_TICKET, env.repo.path);
      await env.team.waitForFinal(t.id);
      const before = env.provider.calls.length;
      await env.team.followUp(t.id, { kind: "verify", text: "Deployed to https://test.example.com" });
      const done = await env.team.waitForFinal(t.id);
      expect(env.provider.calls.slice(before).map((c) => c.stageId)).toEqual(["qa"]);
      expect(done.status).toBe("pr_ready");
      expect(done.revisions!.at(-1)).toMatchObject({ kind: "verify", status: "failed" });
      expect(done.revisions!.at(-1)!.summary).toContain("Password checklist missing on test.");
      expect(done.report).toContain("Checklist not shown on the signup page");
    });
  });
});
