import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getCheckoutDiff } from "./checkout-git.js";

// One outbound WebSocket frame above MAX_PHYSICAL_SOCKET_BUFFERED_BYTES closes
// the client socket, so the structured diff must stay well under it even for a
// working tree with many large dirty files.
const MAX_PHYSICAL_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
const STRUCTURED_BUDGET_BYTES = 2 * 1024 * 1024;

function initRepo(): { tempDir: string; repoDir: string } {
  const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "structured-diff-budget-")));
  const repoDir = join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], { cwd: repoDir });
  return { tempDir, repoDir };
}

function lines(prefix: string, count: number): string {
  return `${Array.from({ length: count }, (_, index) => `${prefix} line ${index}`).join("\n")}\n`;
}

function structuredBytes(diff: Awaited<ReturnType<typeof getCheckoutDiff>>): number {
  return Buffer.byteLength(JSON.stringify(diff.structured ?? []));
}

describe("structured checkout diff byte budget", () => {
  let tempDir: string;
  let repoDir: string;

  beforeEach(() => {
    const setup = initRepo();
    tempDir = setup.tempDir;
    repoDir = setup.repoDir;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps a small working tree fully structured", async () => {
    writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(repoDir, "b.ts"), "export const b = 2;\n");

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: true });

    const files = diff.structured ?? [];
    expect(files.map((file) => file.path)).toEqual(["a.ts", "b.ts"]);
    expect(files.every((file) => file.status === "ok")).toBe(true);
    expect(files.every((file) => file.hunks.length > 0)).toBe(true);
  });

  it("bounds a large dirty working tree below the outbound frame limit", async () => {
    for (let index = 0; index < 40; index += 1) {
      const path = `tracked-${String(index).padStart(2, "0")}.txt`;
      writeFileSync(join(repoDir, path), lines("original", 4_000));
      execFileSync("git", ["add", path], { cwd: repoDir });
    }
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "bulk"], { cwd: repoDir });
    for (let index = 0; index < 40; index += 1) {
      const path = `tracked-${String(index).padStart(2, "0")}.txt`;
      writeFileSync(join(repoDir, path), lines("rewritten", 4_000));
    }

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: true });
    const bytes = structuredBytes(diff);

    expect(bytes).toBeLessThan(MAX_PHYSICAL_SOCKET_BUFFERED_BYTES);
    // The budget is a cap on accepted content; one in-flight file may straddle it.
    expect(bytes).toBeLessThan(STRUCTURED_BUDGET_BYTES * 2);
  });

  it("reports every changed file even when the budget is exhausted", async () => {
    const paths: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const path = `tracked-${String(index).padStart(2, "0")}.txt`;
      paths.push(path);
      writeFileSync(join(repoDir, path), lines("original", 4_000));
      execFileSync("git", ["add", path], { cwd: repoDir });
    }
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "bulk"], { cwd: repoDir });
    for (const path of paths) {
      writeFileSync(join(repoDir, path), lines("rewritten", 4_000));
    }

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: true });
    const files = diff.structured ?? [];

    // No silent drops: every dirty path is still present, in sorted order.
    expect(files.map((file) => file.path)).toEqual(paths);
    // And the overflow is explicit rather than an empty diff.
    const tooLarge = files.filter((file) => file.status === "too_large");
    expect(tooLarge.length).toBeGreaterThan(0);
    expect(tooLarge.every((file) => file.hunks.length === 0)).toBe(true);
  });

  it("keeps the earliest files fully populated and downgrades only the overflow", async () => {
    const paths: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const path = `tracked-${String(index).padStart(2, "0")}.txt`;
      paths.push(path);
      writeFileSync(join(repoDir, path), lines("original", 4_000));
      execFileSync("git", ["add", path], { cwd: repoDir });
    }
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "bulk"], { cwd: repoDir });
    for (const path of paths) {
      writeFileSync(join(repoDir, path), lines("rewritten", 4_000));
    }

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: true });
    const files = diff.structured ?? [];

    expect(files[0]?.status).toBe("ok");
    expect(files[0]?.hunks.length).toBeGreaterThan(0);
    expect(files.at(-1)?.status).toBe("too_large");

    // Ordering is preserved: once downgraded, later files stay downgraded.
    const firstDowngrade = files.findIndex((file) => file.status === "too_large");
    expect(firstDowngrade).toBeGreaterThan(0);
    expect(files.slice(firstDowngrade).every((file) => file.status === "too_large")).toBe(true);
  });

  it("bounds untracked files too", async () => {
    for (let index = 0; index < 40; index += 1) {
      writeFileSync(
        join(repoDir, `untracked-${String(index).padStart(2, "0")}.txt`),
        lines("fresh", 4_000),
      );
    }

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: true });

    expect((diff.structured ?? []).length).toBe(40);
    expect(structuredBytes(diff)).toBeLessThan(MAX_PHYSICAL_SOCKET_BUFFERED_BYTES);
  });

  it("leaves the unstructured diff path unchanged", async () => {
    writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n");

    const diff = await getCheckoutDiff(repoDir, { mode: "uncommitted", includeStructured: false });

    expect(diff.structured).toBeUndefined();
    expect(diff.diff).toContain("export const a = 1;");
  });
});
