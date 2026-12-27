import { parseArgs, splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";
import { makeTempDir, run, withEnvPath } from "./helpers.mjs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

test("parseArgs preserves embedded equals signs in --flag=value options", () => {
  const parsed = parseArgs(["--prompt=a=b=c", "--model=gpt-6.2-sol=preview", "positional-arg"], {
    valueOptions: ["prompt", "model"]
  });
  assert.equal(parsed.options.prompt, "a=b=c");
  assert.equal(parsed.options.model, "gpt-6.2-sol=preview");
  assert.deepEqual(parsed.positionals, ["positional-arg"]);
});

test("splitRawArgumentString preserves Windows backslashes and normalizeArgv keeps dashed prose intact", () => {
  assert.deepEqual(splitRawArgumentString('--cwd "C:\\Work Folder\\repo" C:\\Users\\me'), [
    "--cwd",
    "C:\\Work Folder\\repo",
    "C:\\Users\\me"
  ]);
  assert.deepEqual(splitRawArgumentString("--prompt 'a\\b\\c'"), ["--prompt", "a\\b\\c"]);

  const companionScript = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
  const dryRun = run(process.execPath, [companionScript, "unknown-subcmd"], { cwd: ROOT });
  assert.notEqual(dryRun.status, 0);

  // A single-argument prompt starting with "- " must not be split into --write flags.
  const reviewSubcmd = run(
    process.execPath,
    [companionScript, "task", "- explain why --write failed and inspect readme"],
    { cwd: makeTempDir(), env: withEnvPath("") }
  );
  assert.notEqual(reviewSubcmd.status, 0);
  assert.doesNotMatch(reviewSubcmd.stderr, /Provide a prompt/i);
});
