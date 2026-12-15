import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { SCHEMA_NAMES, validateSchemaOutput } from "./schema.ts";

async function fixture(name: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(`./fixtures/valid/${name}.json`, import.meta.url), "utf8"));
}

describe("pinned schemas", () => {
  it("contains exactly the five used Draft 2020-12 schemas", async () => {
    assert.deepEqual([...SCHEMA_NAMES].sort(), [
      "inspect",
      "notes-list",
      "render",
      "review-wait",
      "verify",
    ]);
    for (const name of SCHEMA_NAMES) {
      const schema = JSON.parse(
        await readFile(new URL(`../../skills/excaly/references/${name}.schema.json`, import.meta.url), "utf8"),
      ) as { $schema?: string };
      assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema", name);
    }
  });

  it("accepts valid fixtures for every schema", async () => {
    const cases = [
      ["verify", await fixture("verify")],
      ["inspect", await fixture("inspect")],
      ["render", await fixture("render")],
      ["notes-list", await fixture("notes-list")],
      ["review-wait", await fixture("review-wait")],
    ] as const;
    for (const [name, value] of cases) {
      const result = await validateSchemaOutput(name, value);
      assert.equal(result.ok, true, name);
    }
  });

  it("accepts verify findings and inspect notesError fixtures", async () => {
    const findings = await validateSchemaOutput("verify", await fixture("verify-findings"));
    assert.equal(findings.ok, true);
    const notesError = await validateSchemaOutput("inspect", await fixture("inspect-notes-error"));
    assert.equal(notesError.ok, true);
  });

  it("rejects extra fields and wrong types", async () => {
    const value = (await fixture("verify")) as Record<string, unknown>;
    const extra = await validateSchemaOutput("verify", { ...value, extra: true });
    assert.equal(extra.ok, false);
    if (extra.ok) return;
    assert.equal(extra.kind, "schema");
    assert.match(extra.error, /failed schema validation/);

    const render = (await fixture("render")) as Record<string, unknown>;
    const badFormat = await validateSchemaOutput("render", { ...render, format: "gif", width: 0 });
    assert.equal(badFormat.ok, false);
    if (badFormat.ok) return;
    assert.equal(badFormat.kind, "schema");
  });

  it("requires exactly one of notes or notesError for inspect", async () => {
    const base = (await fixture("inspect")) as Record<string, unknown>;
    const both = await validateSchemaOutput("inspect", { ...base, notesError: "broken" });
    assert.equal(both.ok, false);
    const neither = await validateSchemaOutput("inspect", { ...base, notes: undefined });
    assert.equal(neither.ok, false);
  });
});
