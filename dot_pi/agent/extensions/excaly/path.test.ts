import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveScenePath } from "./path.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync("/tmp/excaly-path-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveScenePath", () => {
  it("resolves relative paths against cwd", () => {
    const cwd = tempDir();
    const file = join(cwd, "demo.excalidraw");
    writeFileSync(file, "{}\n");
    const result = resolveScenePath("demo.excalidraw", { cwd });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.path.absolute, file);
    assert.equal(result.path.canonical, realpathSync(file));
    assert.equal(result.path.exists, true);
  });

  it("normalizes leading @ and wrapping quotes like the permission system", () => {
    const cwd = tempDir();
    for (const spelling of ["@demo.excalidraw", "'demo.excalidraw'", '"demo.excalidraw"']) {
      const result = resolveScenePath(spelling, { cwd });
      assert.equal(result.ok, true, spelling);
      if (!result.ok) continue;
      assert.equal(result.path.absolute, join(cwd, "demo.excalidraw"));
    }
  });

  it("expands ~, $HOME and ${HOME} prefixes", () => {
    const cwd = tempDir();
    const home = tempDir();
    for (const spelling of ["~/diagram.excalidraw", "$HOME/diagram.excalidraw", "${HOME}/diagram.excalidraw"]) {
      const result = resolveScenePath(spelling, { cwd, homeDir: home });
      assert.equal(result.ok, true, spelling);
      if (!result.ok) continue;
      assert.equal(result.path.absolute, join(home, "diagram.excalidraw"));
    }
  });

  it("leaves longer home names literal", () => {
    const cwd = tempDir();
    const result = resolveScenePath("~other/diagram.excalidraw", { cwd, homeDir: "/home/test" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.path.absolute, join(cwd, "~other/diagram.excalidraw"));
  });

  it("canonicalizes existing symlinks", () => {
    const cwd = tempDir();
    const targetDir = join(cwd, "target");
    mkdirSync(targetDir);
    const target = join(targetDir, "scene.excalidraw");
    writeFileSync(target, "{}\n");
    const link = join(cwd, "link.excalidraw");
    symlinkSync(target, link);
    const result = resolveScenePath("link.excalidraw", { cwd });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.path.absolute, link);
    assert.equal(result.path.canonical, realpathSync(target));
    assert.equal(result.path.exists, true);
  });

  it("canonicalizes a new file through its existing parent", () => {
    const cwd = tempDir();
    const realCwd = realpathSync(cwd);
    const result = resolveScenePath("new.excalidraw", { cwd });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.path.absolute, join(cwd, "new.excalidraw"));
    assert.equal(result.path.canonical, join(realCwd, "new.excalidraw"));
    assert.equal(result.path.exists, false);
  });

  it("rejects blank, at-only and NUL paths", () => {
    const cwd = tempDir();
    for (const bad of ["", "   ", "@", "a\0b"]) {
      const result = resolveScenePath(bad, { cwd });
      assert.equal(result.ok, false, JSON.stringify(bad));
      if (result.ok) continue;
      assert.match(result.error, /path/);
    }
  });
});
