// The optional CPU miner: off unless asked for, kept away from the database and the nodes, and its profile kept in .env by both launchers.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (/** @type {string} */ file) => readFileSync(join(root, file), "utf8").replace(/\r\n/g, "\n");
const hasCompose = spawnSync("docker", ["compose", "version"]).status === 0;
const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;
const hasPowerShell = process.platform === "win32";

const config = (/** @type {Record<string, string>} */ env) => {
  const r = spawnSync("docker", ["compose", "config", "--format", "json"], {
    cwd: root, encoding: "utf8", env: { ...process.env, POSTGRES_PASSWORD: "ci-only", COMPOSE_FILE: "docker-compose.yml", COMPOSE_PROFILES: "", XELIS_DEFAULT_ADDRESS: "xel:main", XELDASH_MINER_ADDRESS: "", ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).services;
};

test("the miner is off by default, and isolated when on", { skip: hasCompose ? false : "docker compose is not available" }, () => {
  assert.equal(config({}).miner, undefined);
  const { miner } = config({ COMPOSE_PROFILES: "miner" });
  assert.deepEqual(Object.keys(miner.networks), ["metrics"], "not on the database's or the nodes' network");
  assert.deepEqual(miner.cap_drop, ["ALL"]);
  assert.equal(miner.read_only, true);
  assert.equal(miner.ports, undefined);
  assert.equal(miner.build, undefined, "a build that fails would stop all of xelDash from starting");
  assert.equal(miner.environment.MINER_ADDRESS, "xel:main");
  assert.equal(config({ COMPOSE_PROFILES: "miner", XELDASH_MINER_ADDRESS: "xel:own" }).miner.environment.MINER_ADDRESS, "xel:own");
});

/** Each case: .env before, on or off, .env after. */
const CASES = [
  ["A=1\n", "on", "A=1\nCOMPOSE_PROFILES=miner\n"],
  ["A=1\n", "off", "A=1\n"],
  ["COMPOSE_PROFILES=redundant\n", "on", "COMPOSE_PROFILES=redundant,miner\n"],
  ["COMPOSE_PROFILES=redundant,miner\n", "on", "COMPOSE_PROFILES=redundant,miner\n"],
  ["COMPOSE_PROFILES=\"miner, metrics\"\n", "off", "COMPOSE_PROFILES=metrics\n"],
  ["COMPOSE_PROFILES=miner\n", "off", "COMPOSE_PROFILES=\n"],
  ["# COMPOSE_PROFILES=redundant\nCOMPOSE_PROFILES=metrics\n", "on", "# COMPOSE_PROFILES=redundant\nCOMPOSE_PROFILES=metrics,miner\n"],
];

// One scratch folder per launcher, written over for each case.
const withEnv = (/** @type {string} */ name, /** @type {string} */ before, /** @type {(dir: string) => import("node:child_process").SpawnSyncReturns<string>} */ run) => {
  const dir = join(tmpdir(), `xeldash-miner-test-${name}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".env"), before);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(join(dir, ".env"), "utf8");
};

test("miner on and off change only their own profile (bash)", { skip: hasBash ? false : "bash is not available" }, () => {
  const source = read("xeldash.sh");
  const fns = ["set_env", "set_profile"].map((n) => new RegExp(`^${n}\\(\\) \\{[\\s\\S]*?^\\}`, "m").exec(source)?.[0]).join("\n");
  const getEnv = /^get_env\(\).*$/m.exec(source)?.[0];
  for (const [before, state, after] of CASES) {
    assert.equal(withEnv("bash", before, (cwd) => spawnSync("bash", ["-c", `set -euo pipefail\n${getEnv}\n${fns}\nset_profile miner ${state}`], { cwd, encoding: "utf8" })), after, `${state}: ${before}`);
  }
});

test("miner on and off change only their own profile (Windows)", { skip: hasPowerShell ? false : "needs Windows PowerShell" }, () => {
  const source = read("xeldash.ps1");
  const fns = ["Get-EnvValue", "Set-EnvValue", "Set-Profile"].map((n) => new RegExp(`^function ${n}[\\s\\S]*?^\\}`, "m").exec(source)?.[0]).join("\n");
  for (const [before, state, after] of CASES) {
    assert.equal(withEnv("ps1", before, (dir) => spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `$ErrorActionPreference='Stop'\n$envPath='${join(dir, ".env")}'\n${fns}\nSet-Profile 'miner' $${state === "on"}`], { encoding: "utf8" })), after, `${state}: ${before}`);
  }
});

test("the start script refuses settings the miner cannot use", { skip: hasBash ? false : "bash is not available" }, () => {
  // Only the checks: everything before the download, on any processor, without the wait.
  const checks = read("docker/miner/start.sh").split('\ndir="/miner/')[0].replace(/^case "\$\(uname.*$/m, "").replace(/^grep -qw avx2.*$/m, "").replace(/^ {2}sleep 30.*$/m, "");
  const run = (/** @type {Record<string, string>} */ env) => spawnSync("bash", ["-c", checks], { encoding: "utf8", env: { ...process.env, MINER_ADDRESS: "xel:abc123", MINER_WORKER: "", MINER_THREADS: "", ...env } }).status;
  assert.equal(run({}), 0);
  assert.equal(run({ MINER_WORKER: "rig-1", MINER_THREADS: "12" }), 0);
  for (const bad of [{ MINER_ADDRESS: "" }, { MINER_ADDRESS: "xet:abc" }, { MINER_ADDRESS: "xel:" }, { MINER_ADDRESS: "xel:a b" }, { MINER_WORKER: "a.b" }, { MINER_THREADS: "0" }, { MINER_THREADS: "all" }]) {
    assert.equal(run(bad), 1, JSON.stringify(bad));
  }
});
