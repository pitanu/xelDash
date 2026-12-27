import test from "node:test";
import assert from "node:assert/strict";
import { DaemonRpcError } from "../src/daemon-client.js";
import { STRATUM_ERRORS } from "../src/protocol.js";
import { StratumSession } from "../src/session.js";
import { xeldashVersion } from "../src/version.js";

const ADDRESS = `xet:${"a".repeat(40)}`;
const PUBLIC_KEY = "ab".repeat(32);
const quiet = { warn() {} };

/** A session with a fake socket and fake collaborators; `lines()` is what the miner was sent. */
function harness(over = {}) {
  const written = [];
  const events = { submissions: [], problems: [], stale: [], authorized: 0, hashrates: [], jobRequests: [], shares: [] };
  const socket = { remoteAddress: "10.0.0.5", destroyed: false, write: (data) => { written.push(JSON.parse(data)); } };
  let jobCounter = 0;
  const state = { height: 100, networkDifficulty: "1000000", nodeId: 0, header: "11".repeat(32), canMine: null, shareResult: { accepted: true } };
  const makeJob = ({ shareDifficulty, extraNonce, publicKey }) => ({
    jobId: `job${++jobCounter}`, template: "t", timestampHex: "0000000000000064", headerWorkHash: state.header, algorithm: "xel/v3",
    networkDifficulty: state.networkDifficulty, height: state.height, topoheight: state.height, nodeId: state.nodeId, shareDifficulty,
    extraNonce: Buffer.from(extraNonce, "hex"), publicKey: Buffer.from(publicKey, "hex"), buildMinerWork: () => Buffer.alloc(112),
  });
  const session = new StratumSession({
    socket,
    authorizeAddress: async ({ address, workerName }) => ({ minerId: 1n, workerId: BigInt(workerName.length), address, publicKey: PUBLIC_KEY }),
    createJob: async (input) => { events.jobRequests.push(input); return makeJob(input); },
    submitShare: async (input) => { events.shares.push(input); return state.shareResult; },
    onHashrate: (h) => events.hashrates.push(h),
    onAuthorized: () => { events.authorized += 1; },
    onSubmission: (valid) => events.submissions.push(valid),
    onProblem: (p) => events.problems.push(p),
    onStale: (s) => events.stale.push(s),
    canMine: () => state.canMine,
    vardiff: { startDifficulty: 1000, minDifficulty: 100, targetShareSeconds: 10, retargetSeconds: 60, retargetShares: 20 },
    defaultAddress: "",
    staleGraceMs: 1500,
    logger: quiet,
    ...over,
  });
  const send = (message) => session.handleLine(typeof message === "string" ? message : JSON.stringify(message));
  const reply = (id) => written.findLast((m) => m.id === id);
  const methods = () => written.filter((m) => m.method).map((m) => m.method);
  return { session, send, written, events, state, reply, methods, makeJob };
}

const subscribe = (h, params = ["rig/1.0", ["xel/v3"]]) => h.send({ id: 1, method: "mining.subscribe", params });
const authorize = (h, params = [ADDRESS, "rig1", ""], id = 2) => h.send({ id, method: "mining.authorize", params });
async function login(h, params) { await subscribe(h); await authorize(h, params); }
const NONCE = "0123456789abcdef";

test("subscribe: gives the extranonce, and only xel/v3 is accepted", async () => {
  const h = harness();
  await subscribe(h);
  const [id, extranonce, size] = h.reply(1).result;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(extranonce, h.session.extranonce);
  assert.equal(size, 32);
  const old = harness();
  await subscribe(old, ["x", ["xel/v1"]]);
  assert.match(old.reply(1).error.message, /xel\/v3/);
  const bad = harness();
  await subscribe(bad, [5, "nope"]);
  assert.equal(bad.reply(1).error.code, -32602);
});

test("authorize needs a subscription first, and a node that can mine", async () => {
  const h = harness();
  await authorize(h);
  assert.equal(h.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  const paused = harness();
  paused.state.canMine = "the node is syncing";
  await subscribe(paused);
  await authorize(paused);
  assert.equal(paused.reply(2).error.message, "the node is syncing");
  assert.deepEqual(paused.events.problems, [{ reason: "node_not_ready", detail: "the node is syncing" }]);
  assert.equal(paused.events.authorized, 0);
});

test("a login gets true, then the extranonce, difficulty and the first job", async () => {
  const h = harness();
  await login(h);
  assert.equal(h.reply(2).result, true);
  assert.deepEqual(h.methods(), ["mining.set_extranonce", "mining.set_difficulty", "mining.notify"]);
  const notify = h.written.find((m) => m.method === "mining.notify");
  assert.equal(notify.params[4], true, "the first job is clean");
  assert.equal(h.written.find((m) => m.method === "mining.set_difficulty").params[0], 1000, "the starting difficulty");
  assert.equal(h.events.authorized, 1);
  assert.equal(h.events.jobRequests[0].address, ADDRESS);
  h.session.close();
});

test("xeldash.info: once per connection, after the login's reply and before the first work", async () => {
  const h = harness({ version: "1.2.3" });
  await subscribe(h, ["hooXpu/2.3.9", ["xel/v3"]]);
  assert.deepEqual(h.methods(), [], "not before the login");
  await authorize(h);
  assert.deepEqual(h.methods(), ["xeldash.info", "mining.set_extranonce", "mining.set_difficulty", "mining.notify"]);
  const at = h.written.findIndex((m) => m.method === "xeldash.info");
  assert.equal(h.written[at - 1].id, 2, "right after the reply");
  assert.deepEqual(h.written[at], { jsonrpc: "2.0", method: "xeldash.info", params: { protocol: 1, name: "xelDash", version: "1.2.3", solo: true, pool_fee: 0 } });
  await authorize(h, [ADDRESS, "rig2", ""], 3);
  h.session.jobs.clear();
  await authorize(h, [ADDRESS, "rig3", ""], 4);
  assert.equal(h.methods().filter((m) => m === "xeldash.info").length, 1, "not again for more workers");
  h.session.close();
  const refused = harness({ version: "1.2.3" });
  refused.state.canMine = "the node is syncing";
  await subscribe(refused, ["hooXpu/2.3.9", ["xel/v3"]]);
  await authorize(refused);
  assert.deepEqual(refused.methods(), [], "not after a refused login");
});

test("xeldash.info is not sent to miners that do not know it", async () => {
  for (const agent of ["rigel/1.23.0", "sniff", "", "my-hooXpu/1"]) {
    const h = harness({ version: "1.2.3" });
    await subscribe(h, [agent, ["xel/v3"]]);
    await authorize(h);
    assert.deepEqual(h.methods(), ["mining.set_extranonce", "mining.set_difficulty", "mining.notify"], agent);
    h.session.close();
  }
});

test("the version told to miners: the released images' version, else this package's", () => {
  assert.equal(xeldashVersion({ XELDASH_VERSION: "0.9.3" }), "0.9.3");
  assert.equal(xeldashVersion({ XELDASH_VERSION: "v1.0.0-rc.1" }), "1.0.0-rc.1");
  for (const local of ["local", "mainnet-local", "", undefined]) assert.match(xeldashVersion({ XELDASH_VERSION: local }), /^\d+\.\d+\.\d+/);
});

test("login styles: [address, worker, password], address.worker, options in the password slot, and the default address", async () => {
  const a = harness(); await login(a, [ADDRESS, "rig1", "x"]);
  assert.deepEqual([...a.session.authorizedWorkers.keys()], ["rig1"]);
  const b = harness(); await login(b, [`${ADDRESS}.farm1`, "x"]);
  assert.deepEqual([...b.session.authorizedWorkers.keys()], ["farm1"]);
  const c = harness(); await login(c, [`${ADDRESS}.farm1`]);
  assert.deepEqual([...c.session.authorizedWorkers.keys()], ["farm1"]);
  const d = harness(); await login(d, [ADDRESS, "d=5000"]);
  assert.deepEqual([...d.session.authorizedWorkers.keys()], ["default"]);
  assert.equal(d.session.vardiff.difficulty, 5000, "d= in the password fixes the difficulty");
  const e = harness({ defaultAddress: ADDRESS }); await login(e, []);
  assert.equal(e.reply(2).result, true, "a miner that sends no address mines to the default one");
  assert.equal(e.session.miningAddress, ADDRESS);
  const f = harness(); await login(f, []);
  assert.equal(f.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.match(f.reply(2).error.message, /address.worker.*default payout address/, "says how to fix it");
  assert.deepEqual(f.events.problems, [{ reason: "no_address" }]);
  const g = harness(); await login(g, ["rig1", "x"]);
  assert.equal(g.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.match(g.reply(2).error.message, /must start with your XELIS address.*address.worker/, "a worker name alone is told what goes first");
  assert.deepEqual(g.events.problems, [{ reason: "invalid_address", address: "rig1" }]);
  const typo = harness(); await login(typo, ["xel:short", "x"]);
  assert.equal(typo.reply(2).error.message, "Address is invalid or unauthorized");
  for (const s of [a, b, c, d, e, f, g, typo]) s.session.close();
});

test("on a public server a login without an address is refused, even with a default address set", async () => {
  const pub = harness({ defaultAddress: ADDRESS, requireAddress: true }); await login(pub, []);
  assert.equal(pub.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.match(pub.reply(2).error.message, /public server.*your own XELIS address/);
  assert.equal(pub.session.miningAddress, null, "nothing mines to the operator's address");
  assert.deepEqual(pub.events.problems, [{ reason: "no_address" }]);
  const own = harness({ defaultAddress: ADDRESS, requireAddress: true }); await login(own, [`${ADDRESS}.rig1`]);
  assert.equal(own.reply(2).result, true, "a miner with its own address mines as usual");
  assert.equal(own.session.miningAddress, ADDRESS);
  for (const s of [pub, own]) s.session.close();
});

test("bad login parameters are refused and counted against the miner", async () => {
  for (const params of [[ADDRESS, ""], [ADDRESS, "w".repeat(129)], [ADDRESS, "bad\nname"], [ADDRESS, "bad\u001b[31m"], [ADDRESS, "w", 5], [42, "w"]]) {
    const h = harness();
    await login(h, params);
    assert.equal(h.reply(2).error.code, -32602, JSON.stringify(params));
    assert.deepEqual(h.events.submissions, [false]);
    assert.equal(h.events.problems[0].reason, "bad_login");
  }
});

test("one connection mines for one address, and has at most 32 workers", async () => {
  const h = harness();
  await login(h);
  await authorize(h, ["xet:" + "b".repeat(40), "rig2"], 3);
  assert.match(h.reply(3).error.message, /only one mining address/);
  assert.equal(h.events.problems.at(-1).reason, "second_address");
  for (let i = 0; i < 31; i++) await authorize(h, [ADDRESS, `w${i}`], 10 + i);
  assert.equal(h.session.authorizedWorkers.size, 32);
  await authorize(h, [ADDRESS, "one-too-many"], 99);
  assert.match(h.reply(99).error.message, /At most 32/);
  await authorize(h, [ADDRESS, "w0"], 100);
  assert.equal(h.reply(100).result, true, "logging in again as a known worker is harmless");
  assert.equal(h.events.jobRequests.length, 1, "only the first login fetches a template");
  h.session.close();
});

test("an address the node refuses is an invalid login; a node failure is not the miner's fault", async () => {
  const refused = harness({ authorizeAddress: async () => { throw new DaemonRpcError("bad address"); } });
  await login(refused);
  assert.equal(refused.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.deepEqual(refused.events.submissions, [false]);
  assert.equal(refused.events.problems[0].reason, "invalid_address");
  const broken = harness({ authorizeAddress: async () => { throw new Error("socket hang up"); } });
  await login(broken);
  assert.equal(broken.reply(2).error.message, "Request failed");
  assert.deepEqual(broken.events.submissions, [], "not counted toward a ban");
  const none = harness({ authorizeAddress: async () => null });
  await login(none);
  assert.equal(none.reply(2).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  const provisional = harness({ authorizeAddress: async ({ address }) => ({ minerId: null, workerId: null, provisional: true, address, publicKey: PUBLIC_KEY }) });
  await login(provisional);
  assert.equal(provisional.reply(2).result, true, "a worker not yet in the database may mine (it is recorded when the database is back)");
  provisional.session.close();
  const badKey = harness({ authorizeAddress: async ({ address }) => ({ minerId: 1n, workerId: 1n, address, publicKey: "zz" }) });
  await login(badKey);
  assert.equal(badKey.reply(2).error.message, "Request failed", "a malformed key from the validator is a server fault");
});

test("unparseable and unknown requests get an answer under their own id", async () => {
  const h = harness();
  await h.send("{not json");
  assert.equal(h.written[0].error.code, -32600);
  await h.send({ id: 7, method: 5 });
  assert.equal(h.reply(7).error.code, -32600);
  assert.deepEqual(h.events.problems.map((p) => p.reason), ["bad_request", "bad_request"]);
  assert.deepEqual(h.events.submissions, [false, false]);
  await h.send({ id: 8, method: "mining.nonsense" });
  assert.equal(h.reply(8).error.code, -32601);
  const before = h.written.length;
  await h.send({ method: "mining.nonsense" });
  await h.send({ method: "mining.pong" });
  assert.equal(h.written.length, before, "a notification gets no reply");
});

const submit = (h, params, id = 50) => h.send({ id, method: "mining.submit", params });

test("shares: accepted, low difficulty, duplicate, stale and unknown are told apart", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  await submit(h, ["rig1", job.jobId, NONCE]);
  assert.equal(h.reply(50).result, true);
  assert.deepEqual(h.events.submissions, [true]);
  assert.equal(h.events.shares[0].nonce, NONCE);
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low difficulty share" } };
  await submit(h, ["rig1", job.jobId, "fedcba9876543210"], 51);
  assert.equal(h.reply(51).error.code, STRATUM_ERRORS.LOW_DIFFICULTY);
  h.state.shareResult = { error: { code: STRATUM_ERRORS.DUPLICATE_SHARE, message: "Duplicate share" } };
  await submit(h, ["rig1", job.jobId, "fedcba9876543211"], 52);
  assert.deepEqual(h.events.submissions, [true, false, false]);
  // A new block replaces the job, and its grace period is over: the share on it is late.
  h.session.trackJob({ ...job, jobId: "next-job", headerWorkHash: "11".repeat(32) }, true);
  h.session.graceJobs.clear();
  await submit(h, ["rig1", job.jobId, NONCE], 53);
  assert.equal(h.reply(53).error.code, STRATUM_ERRORS.STALE_JOB);
  assert.equal(h.events.stale.length, 1, "a late share is recorded as stale");
  assert.deepEqual(h.events.submissions, [true, false, false], "and not held against the miner");
  // A job id this connection was never given is not late work.
  await submit(h, ["rig1", "no-such-job", NONCE], 54);
  assert.equal(h.reply(54).error.code, STRATUM_ERRORS.STALE_JOB);
  assert.equal(h.events.stale.length, 1, "a made-up job id is not recorded");
  assert.deepEqual(h.events.submissions, [true, false, false, false], "and counts as an invalid submission");
  h.session.close();
});

test("duplicates are caught by the work a share proves, before the database", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  await submit(h, ["rig1", job.jobId, NONCE], 70);
  await submit(h, ["rig1", job.jobId, NONCE], 71);
  assert.deepEqual(h.events.shares.map((s) => s.duplicate), [false, true], "the repeat is flagged for the share checker");
  // A new difficulty reissues the same work under a new job id: the same nonce on it is the same work.
  h.session.applyDifficulty(5000);
  const reissued = [...h.session.jobs.values()].at(-1);
  assert.notEqual(reissued.jobId, job.jobId);
  await submit(h, ["rig1", reissued.jobId, NONCE], 72);
  assert.equal(h.events.shares.at(-1).duplicate, true, "not credited twice under two job ids");
  // Work that was not accepted is not held against a later try.
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low difficulty share" } };
  await submit(h, ["rig1", job.jobId, "fedcba9876543210"], 73);
  h.state.shareResult = { accepted: true };
  await submit(h, ["rig1", job.jobId, "fedcba9876543210"], 74);
  assert.equal(h.events.shares.at(-1).duplicate, false);
  h.session.close();
});

test("the same share sent twice at once is credited once", async () => {
  /** @type {(() => void)[]} */
  const waiting = [];
  const shares = [];
  const h = harness({ submitShare: async (input) => { shares.push(input); await new Promise((r) => waiting.push(r)); return { accepted: true }; } });
  await login(h);
  const job = [...h.session.jobs.values()][0];
  const both = Promise.all([submit(h, ["rig1", job.jobId, NONCE], 80), submit(h, ["rig1", job.jobId, NONCE], 81)]);
  while (shares.length < 2) await new Promise((r) => setImmediate(r));
  for (const done of waiting) done();
  await both;
  assert.deepEqual(shares.map((s) => s.duplicate), [false, true]);
  h.session.close();
});

test("work on a header no job can take any more is forgotten", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  await submit(h, ["rig1", job.jobId, NONCE], 90);
  assert.equal(h.session.seenWork.get(job.headerWorkHash)?.size, 1);
  h.session.trackJob({ ...job, jobId: "next-block", headerWorkHash: "22".repeat(32) }, true);
  assert.ok(h.session.seenWork.has(job.headerWorkHash), "kept while the old job is in its grace window");
  h.session.graceJobs.clear();
  h.session.trackJob({ ...job, jobId: "next-template", headerWorkHash: "33".repeat(32) }, false);
  assert.ok(!h.session.seenWork.has(job.headerWorkHash), "then dropped");
  h.session.close();
});

test("stale shares are recorded at most 30 a minute per connection", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  h.session.trackJob({ ...job, jobId: "next-job", headerWorkHash: "11".repeat(32) }, true);
  h.session.graceJobs.clear();
  for (let i = 0; i < 40; i++) {
    await submit(h, ["rig1", job.jobId, i.toString(16).padStart(16, "0")], 100 + i);
    assert.equal(h.reply(100 + i).error.code, STRATUM_ERRORS.STALE_JOB, "every one is still answered");
  }
  assert.equal(h.events.stale.length, 30);
  assert.ok(h.events.submissions.every((valid) => valid !== false), "none is held against the miner");
  h.session.close();
});

test("over the IP address's share limit, a share is answered but not checked or counted", async () => {
  let allow = true;
  const h = harness({ allowShare: () => allow });
  await login(h);
  const job = [...h.session.jobs.values()][0];
  allow = false;
  await submit(h, ["rig1", job.jobId, NONCE], 60);
  assert.match(h.reply(60).error.message, /Too many shares/);
  assert.equal(h.events.shares.length, 0, "nothing reached the share checker");
  assert.deepEqual(h.events.submissions, [], "not held against the miner");
  allow = true;
  await submit(h, ["rig1", job.jobId, NONCE], 61);
  assert.equal(h.reply(61).result, true);
  h.session.close();
});

test("a submit is checked for shape and for the worker that sends it", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  for (const params of [["rig1", job.jobId], ["rig1", job.jobId, "short"], ["rig1", job.jobId, "zzzzzzzzzzzzzzzz"], [5, job.jobId, NONCE], ["rig1", 5, NONCE]]) {
    await submit(h, params);
    assert.equal(h.reply(50).error.code, -32602, JSON.stringify(params));
  }
  await submit(h, ["someone-else", job.jobId, NONCE]);
  assert.equal(h.reply(50).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.equal(h.events.shares.length, 0, "nothing reached the share checker");
  h.session.close();
});

test("classic miners submit under address.worker", async () => {
  const h = harness();
  await login(h, [`${ADDRESS}.farm1`, "x"]);
  const job = [...h.session.jobs.values()][0];
  await submit(h, [`${ADDRESS}.farm1`, job.jobId, NONCE]);
  assert.equal(h.reply(50).result, true);
  assert.equal(h.events.shares[0].workerName, "farm1");
  h.session.close();
});

test("a new block: the old job is still accepted for the grace period, then it is stale", async () => {
  const h = harness();
  await login(h);
  const oldJob = [...h.session.jobs.values()][0];
  h.state.height = 101;
  h.state.header = "22".repeat(32);
  await h.session.refreshJob();
  assert.equal(h.written.filter((m) => m.method === "mining.notify").at(-1).params[4], true, "a new height is a clean job");
  assert.equal(h.session.jobs.has(oldJob.jobId), false);
  await submit(h, ["rig1", oldJob.jobId, NONCE]);
  assert.equal(h.reply(50).result, true, "within the grace window");
  h.session.graceJobs.get(oldJob.jobId).until = Date.now() - 1;
  await submit(h, ["rig1", oldJob.jobId, "fedcba9876543210"], 51);
  assert.equal(h.reply(51).error.code, STRATUM_ERRORS.STALE_JOB, "after it");
  h.session.close();
});

test("new transactions at the same height do not restart the miner; an unchanged template sends nothing", async () => {
  const h = harness();
  await login(h);
  h.state.header = "33".repeat(32);
  await h.session.refreshJob();
  assert.equal(h.written.filter((m) => m.method === "mining.notify").at(-1).params[4], false);
  const count = h.written.length;
  await h.session.refreshJob();
  assert.equal(h.written.length, count, "nothing changed, nothing sent");
  await h.session.refreshJob(true);
  assert.equal(h.written.filter((m) => m.method === "mining.notify").at(-1).params[4], true, "forced after a node switch");
  h.session.close();
});

test("work is not refreshed while the node cannot mine", async () => {
  const h = harness();
  await login(h);
  h.state.canMine = "syncing";
  h.state.height = 200;
  const count = h.written.length;
  await h.session.refreshJob();
  assert.equal(h.written.length, count);
  h.session.close();
});

test("vardiff: a fast miner is moved to a higher difficulty after a window of shares, announced after the reply", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  const start = Date.now();
  h.session.vardiff.windowStart = start - 20_000; // 20 shares in 20 s at difficulty 1000
  for (let i = 0; i < 20; i++) await submit(h, ["rig1", job.jobId, i.toString(16).padStart(16, "0")], 100 + i);
  assert.equal(h.session.vardiff.difficulty, 2000);
  const last = h.written.filter((m) => m.method === "mining.set_difficulty").at(-1);
  assert.equal(last.params[0], 2000);
  assert.ok(h.written.indexOf(last) > h.written.indexOf(h.reply(119)), "the new difficulty comes after the reply to the share");
  h.session.close();
});

test("hashrate reports: numbers and numeric strings, for every worker; nonsense is refused", async () => {
  const h = harness();
  await login(h);
  await h.send({ id: 60, method: "mining.hashrate", params: [1234] });
  await h.send({ id: 61, method: "mining.hashrate", params: ["5678.5"] });
  assert.deepEqual(h.events.hashrates.map((x) => x.hashrate), [1234, 5678.5]);
  for (const [i, bad] of [-1, "abc", null, Number.POSITIVE_INFINITY].entries()) {
    await h.send({ id: 70 + i, method: "mining.hashrate", params: [bad] });
    assert.equal(h.reply(70 + i).error.code, -32602, String(bad));
  }
  h.session.close();
});

/** 112 bytes of work as a getwork miner would send it back. */
function minerWork(job, over = {}) {
  const work = Buffer.alloc(112);
  Buffer.from(job.headerWorkHash, "hex").copy(work, 0);
  work.writeBigUInt64BE(over.timestamp ?? BigInt(`0x${job.timestampHex}`), 32);
  job.extraNonce.subarray(0, 30).copy(work, 48);
  (over.publicKey ?? job.publicKey).copy(work, 80);
  return work;
}

test("getwork: work must match a job this session was given; stale work is not held against the miner", async () => {
  const h = harness();
  await login(h);
  const job = [...h.session.jobs.values()][0];
  const ok = await h.session.submitWork("rig1", minerWork(job).toString("hex"));
  assert.equal(ok.accepted, true);
  assert.equal(h.events.shares.at(-1).minerWork.length, 112);
  const strangerKey = await h.session.submitWork("rig1", minerWork(job, { publicKey: Buffer.alloc(32, 9) }).toString("hex"));
  assert.equal(strangerKey.error.code, -32602, "another wallet's key");
  const early = await h.session.submitWork("rig1", minerWork(job, { timestamp: 1n }).toString("hex"));
  assert.equal(early.error.code, -32602, "a timestamp before the job was issued");
  const future = await h.session.submitWork("rig1", minerWork(job, { timestamp: BigInt(Date.now() + 3_600_000) }).toString("hex"));
  assert.equal(future.error.code, -32602, "a timestamp far in the future");
  const unknown = Buffer.alloc(112, 7).toString("hex");
  const madeUp = await h.session.submitWork("rig1", unknown);
  assert.equal(madeUp.stale, true);
  assert.equal(h.events.stale.length, 0, "work on a header this session was never given is not recorded");
  // A new block replaces the job, and its grace period is over: work on it is late, and recorded as stale.
  h.session.trackJob({ ...job, jobId: "next-job", headerWorkHash: "22".repeat(32) }, true);
  h.session.graceJobs.clear();
  const stale = await h.session.submitWork("rig1", minerWork(job).toString("hex"));
  assert.equal(stale.stale, true);
  assert.equal(h.events.stale.length, 1);
  assert.equal((await h.session.submitWork("rig1", "xyz")).error.code, -32602);
  assert.equal((await h.session.submitWork("nobody", minerWork(job).toString("hex"))).error.code, STRATUM_ERRORS.UNAUTHORIZED);
  assert.deepEqual(h.events.submissions, [true, false, false, false, false, false, false], "the made-up header counts as invalid; late work does not");
  h.session.close();
});

test("subscribe accepts what real miners send: no algorithm list, a previous session id (SRBMiner), or one algorithm name", async () => {
  for (const params of [["SRBMiner-MULTI/3.0.6"], ["SRBMiner-MULTI/3.0.6", "bbd8f7e9-b1a3-4ca8-aca2-0b70d3e595eb"], ["x", "xel/v3"], ["x", null], ["x", ["xel/v3"]], []]) {
    const h = harness();
    await subscribe(h, params);
    assert.ok(Array.isArray(h.reply(1).result), `accepted: ${JSON.stringify(params)}`);
  }
  for (const params of [[5], ["x", ["xel/v3", 7]], ["x", "xel/v1"]]) {
    const h = harness();
    await subscribe(h, params);
    assert.ok(h.reply(1).error, `still refused: ${JSON.stringify(params)}`);
  }
});

test("a login with a solo: prefix mines for the address after it, and shares submitted under the name as written are accepted", async () => {
  const h = harness();
  await subscribe(h);
  await h.send({ id: 2, method: "mining.authorize", params: [`solo:${ADDRESS}`, "SRBMiner", "x"] });
  assert.equal(h.reply(2).result, true);
  assert.equal(h.session.miningAddress, ADDRESS);
  assert.deepEqual([...h.session.authorizedWorkers.keys()], ["SRBMiner"]);
  const dotted = harness();
  await subscribe(dotted);
  await dotted.send({ id: 2, method: "mining.authorize", params: [`solo:${ADDRESS}.farm1`, "x"] });
  assert.equal(dotted.reply(2).result, true);
  const job = [...dotted.session.jobs.values()][0];
  await submit(dotted, [`solo:${ADDRESS}.farm1`, job.jobId, NONCE]);
  assert.equal(dotted.reply(50).result, true, "submitted under the full name as it was written");
  await submit(dotted, [`${ADDRESS}.farm1`, job.jobId, "fedcba9876543210"], 51);
  assert.equal(dotted.reply(51).result, true, "and without the prefix");
  h.session.close(); dotted.session.close();
});

test("on a public server d= in the password is where the difficulty starts, and vardiff can still raise it", async () => {
  const fixed = harness();
  await login(fixed, [ADDRESS, "rig1", "d=5000"]);
  assert.equal(fixed.session.vardiff.difficulty, 5000);
  assert.equal(fixed.session.vardiff.fixed, true, "a private server holds it");
  fixed.session.close();
  const pub = harness({ difficultyAsFloor: true });
  await login(pub, [ADDRESS, "rig1", "d=5000"]);
  assert.equal(pub.session.vardiff.difficulty, 5000);
  assert.equal(pub.session.vardiff.fixed, false);
  assert.equal(pub.session.vardiff.floor, 5000);
  pub.session.close();
});

test("a login with something not shaped like an address is refused before the address is looked up", async () => {
  const looked = [];
  const h = harness({ authorizeAddress: async (input) => { looked.push(input.address); return null; } });
  await subscribe(h);
  for (const [i, bad] of [`xel:${"q".repeat(60_000)}`, "not-an-address", "xel:short", "xel:has space in it"].entries()) {
    await authorize(h, [bad, "rig1", ""], 10 + i);
    assert.equal(h.reply(10 + i).error.code, STRATUM_ERRORS.UNAUTHORIZED, bad.slice(0, 20));
  }
  assert.deepEqual(looked, [], "nothing reached the node or the caches");
  assert.deepEqual(h.events.submissions, [false, false, false, false], "each counts as a failed login");
  assert.ok(h.events.problems.every((p) => p.reason === "invalid_address"));
});

test("a connection's activity, for closing idle ones: shares from a logged-in worker, good or bad, and whether one was accepted", async () => {
  const h = harness();
  assert.equal(h.session.lastShareAt, null);
  assert.equal(h.session.hadAcceptedShare, false);
  await login(h);
  assert.equal(h.session.lastShareAt, null, "logging in is not mining");
  const job = [...h.session.jobs.values()][0];
  await submit(h, ["nobody", job.jobId, NONCE], 60);
  assert.equal(h.session.lastShareAt, null, "a share from a worker that is not logged in does not count");
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low difficulty share" } };
  await submit(h, ["rig1", job.jobId, NONCE], 61);
  assert.ok(h.session.lastShareAt !== null, "a refused share is still activity");
  assert.equal(h.session.hadAcceptedShare, false);
  h.state.shareResult = { accepted: true };
  await submit(h, ["rig1", job.jobId, "fedcba9876543210"], 62);
  assert.equal(h.session.hadAcceptedShare, true);
  h.session.close();
});

test("each invalid submission says its kind, and the kinds the dashboard does not count as rejected are reported as problems", async () => {
  /** @type {[boolean, string | undefined][]} */
  const kinds = [];
  const h = harness({ onSubmission: (/** @type {boolean} */ valid, /** @type {string | undefined} */ kind) => kinds.push([valid, kind]) });
  await login(h);
  const job = [...h.session.jobs.values()][0];
  await submit(h, ["rig1", "another-pools-job", NONCE]);
  await submit(h, ["rig9", job.jobId, NONCE]);
  await submit(h, ["rig1", job.jobId, "short"]);
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low difficulty share" } };
  await submit(h, ["rig1", job.jobId, NONCE]);
  assert.deepEqual(kinds, [[false, "unknown_job"], [false, "unknown_worker"], [false, "bad_submit"], [false, "low_difficulty"]]);
  assert.deepEqual(h.events.problems.slice(-3), [
    { reason: "unknown_job", address: ADDRESS, worker: "rig1" },
    { reason: "unknown_worker", address: ADDRESS, worker: "rig9" },
    { reason: "bad_submit", address: ADDRESS },
  ], "a share below the difficulty is a rejected share, shown with the worker, not a problem");
  h.session.close();
});

test("the login reply carries the best-known public key, not zeros, and the key authorized with is remembered", async () => {
  /** @type {[string, string][]} */
  const remembered = [];
  const h = harness({ loginKey: (/** @type {string} */ agent) => (agent === "rig/1.0" ? "cd".repeat(32) : null),
    onLoginKey: (/** @type {string} */ agent, /** @type {string} */ key) => remembered.push([agent, key]) });
  await subscribe(h);
  assert.equal(h.reply(1).result[3], "cd".repeat(32));
  await authorize(h);
  assert.deepEqual(remembered, [["rig/1.0", PUBLIC_KEY]]);
  const plain = harness();
  await subscribe(plain);
  assert.equal(plain.reply(1).result[3], "00".repeat(32), "nothing known: zeros, as before");
  h.session.close();
  plain.session.close();
});

test("a miner that kept the login reply's key: its shares are never credited, it is told why, and it is made to reconnect", async () => {
  /** @type {string[]} */
  const checked = [];
  let destroyed = 0;
  const h = harness({ passesWithKey: async (/** @type {any} */ job, /** @type {string} */ nonce, /** @type {string} */ key) => { checked.push(key); return true; } });
  h.session.socket.destroy = () => { destroyed += 1; };
  await login(h);
  const job = [...h.session.jobs.values()][0];
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Share difficulty is below the assigned target" } };
  await submit(h, ["rig1", job.jobId, NONCE]);
  assert.equal(h.reply(50).error.code, STRATUM_ERRORS.LOW_DIFFICULTY, "still rejected: the work was for the wrong key");
  assert.deepEqual(checked, ["00".repeat(32)], "checked against the key the login reply carried");
  assert.deepEqual(h.events.problems.at(-1), { reason: "login_key", address: ADDRESS, worker: "rig1" });
  assert.equal(destroyed, 1);
  h.session.close();
});

test("an ordinary low share is checked against the login key at most three times per connection, and a matching key not at all", async () => {
  let checks = 0;
  const h = harness({ passesWithKey: async () => { checks += 1; return false; } });
  await login(h);
  const job = [...h.session.jobs.values()][0];
  h.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low" } };
  for (let i = 0; i < 6; i++) await submit(h, ["rig1", job.jobId, `${i}123456789abcdef`]);
  assert.equal(checks, 3);
  assert.equal(h.events.problems.filter((p) => p.reason === "login_key").length, 0);
  const same = harness({ loginKey: () => PUBLIC_KEY, passesWithKey: async () => { checks += 1; return true; } });
  await login(same);
  const sameJob = [...same.session.jobs.values()][0];
  same.state.shareResult = { error: { code: STRATUM_ERRORS.LOW_DIFFICULTY, message: "Low" } };
  await submit(same, ["rig1", sameJob.jobId, NONCE]);
  assert.equal(checks, 3, "the login reply had the right key: nothing to check");
  h.session.close();
  same.session.close();
});
