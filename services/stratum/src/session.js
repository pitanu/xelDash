import { randomBytes, randomUUID } from "node:crypto";
import { LoginRefused } from "./authorize-worker.js";
import { NodeBusy } from "./node-budget.js";
import {
  STRATUM_ERRORS,
  encodeMessage,
  errorResponse,
  negotiateAlgorithm,
  parseRequest,
  response,
  xeldashInfo,
} from "./protocol.js";
import { DaemonRpcError } from "./daemon-client.js";
import { reissueJob } from "./job-provider.js";
import { DEFAULT_VARDIFF, Vardiff } from "./vardiff.js";

/** Miners that get the xeldash.info notification: hooXpu (from 2.3.9, which names itself) and our test miner. Others may not expect it: Rigel 1.23.0 logs an error. */
const KNOWS_XELDASH_INFO = /^(hooXpu\/|xeldash-devnet-miner)/i;

const MAX_WORKER_NAME = 128;
// What a XELIS address can look like (bech32 after xel: or xet:); the node decides whether it is valid. The same as the API's.
export const ADDRESS_SHAPE = /^xe[lt]:[a-z0-9]{10,120}$/i;
// Each new worker costs a daemon lookup and a database row; one rig needs only a few.
const MAX_WORKERS_PER_CONNECTION = 32;
// Control characters (terminal escapes, bells, newlines) could spoof log lines and alerts.
// eslint-disable-next-line no-control-regex -- matching them is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_TRACKED_JOBS = 5;
// After a new block, work on the previous jobs is still in flight on the miner (a GPU finishes
// its current batch before it switches). Shares on them within this window are real work and
// are accepted; later ones are stale.
export const DEFAULT_STALE_GRACE_MS = 1_500;
// Job ids (and getwork header hashes) given to a connection, remembered so a late share on one of them is told apart from a made-up id.
const MAX_ISSUED_JOBS = 64;
// Stale shares are recorded (the dashboard counts them), but at most this many a minute per connection: a rig sends a few after each
// block, and old job ids replayed over and over would otherwise be free rows in the database.
const MAX_STALE_RECORDS_PER_MINUTE = 30;
// Work already credited is remembered per header, while a job on that header can still take shares; past this many on one header the
// oldest is forgotten, so memory stays bounded whatever a miner sends.
const MAX_SEEN_WORK_PER_HEADER = 100_000;

/**
 * A fixed share difficulty requested in the Stratum password, as many miners and pools use:
 * "d=50000", "diff=50000", or among other options ("x,d=50000"). Null when there is none.
 * @param {string} password
 */
export function requestedDifficulty(password) {
  const match = /(?:^|[,;\s])d(?:iff)?=(\d{1,15})(?=$|[,;\s])/i.exec(password);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
// Timestamp slack for getwork submissions: miners bump the work timestamp while hashing.
const MAX_FUTURE_TIMESTAMP_MS = 30_000;
/** A TCP socket, or the getwork WebSocket adapter. @typedef {{ remoteAddress?: string, destroyed: boolean, write: (data: string) => unknown, destroy?: () => unknown }} StratumSocket */
/** Rejected shares per connection checked against the key sent at login (each check is one more hash). */
const LOGIN_KEY_CHECKS = 3;
/** @typedef {import("./protocol.js").StratumRequest} StratumRequest */
/** @typedef {{ minerId: string | bigint | null, workerId: string | bigint | null, address: string, publicKey: string, provisional?: boolean }} MiningIdentity */
/** @typedef {{ error?: { code: number, message: string, data?: unknown }, accepted?: boolean, block?: { hash: string, accepted: boolean, error: string | null } | null, stale?: boolean }} ShareResult */
/** @typedef {import("./job-provider.js").MiningJob} MiningJob */

export class StratumSession {
  /**
   * @param {{ socket: StratumSocket,
   *   authorizeAddress: (input: { address: string, workerName: string, password: string, ip?: string }) => Promise<MiningIdentity | null>,
   *   createJob?: ((input: { address: string, publicKey: string, extraNonce: string, algorithm: string, shareDifficulty: number }) => Promise<MiningJob>) | null,
   *   submitShare?: ((input: { worker: MiningIdentity, workerName: string, job: MiningJob, nonce: string, minerWork?: Buffer | null, algorithm: string | null, duplicate?: boolean }) => Promise<ShareResult>) | null,
   *   onHashrate?: (input: { worker: MiningIdentity, workerName: string, hashrate: number }) => void,
   *   onAuthorized?: () => void,
   *   onSubmission?: (valid: boolean, kind?: string) => void,
   *   onProblem?: (problem: { reason: string, address?: string, worker?: string, detail?: string }) => void,
   *   onStale?: (input: { worker: MiningIdentity, workerName: string, jobId: string, nonce: string, difficulty: number }) => void,
   *   staleGraceMs?: number,
   *   canMine?: () => string | null,
   *   jobRefreshIntervalMs?: number,
   *   vardiff?: import("./vardiff.js").VardiffConfig,
   *   defaultAddress?: string,
   *   requireAddress?: boolean,
   *   difficultyAsFloor?: boolean,
   *   allowShare?: () => boolean,
   *   loginKey?: (agent: string) => string | null,
   *   onLoginKey?: (agent: string, publicKey: string) => void,
   *   passesWithKey?: ((job: MiningJob, nonce: string, publicKey: string) => Promise<boolean>) | null,
   *   version?: string | null,
   *   logger?: Pick<Console, "warn"> }} options
   */
  constructor({ socket, authorizeAddress, createJob = null, submitShare = null, onHashrate = () => {}, onAuthorized = () => {}, onSubmission = () => {}, onProblem = () => {}, onStale = () => {}, staleGraceMs = DEFAULT_STALE_GRACE_MS, canMine = () => null, jobRefreshIntervalMs = 5000, vardiff = DEFAULT_VARDIFF, defaultAddress = "", requireAddress = false, difficultyAsFloor = false, allowShare = () => true, loginKey = () => null, onLoginKey = () => {}, passesWithKey = null, version = null, logger = console }) {
    this.socket = socket;
    this.authorizeAddress = authorizeAddress;
    this.createJob = createJob;
    this.submitShare = submitShare;
    this.onHashrate = onHashrate;
    this.onAuthorized = onAuthorized;
    // Reports each submission as valid or invalid for abuse limits, and an invalid one's kind (ip-guard.js INVALID_KINDS). Stale
    // shares and requests that fail on our side are not reported.
    this.onSubmission = onSubmission;
    // Reports why a connection or login was turned away, for the dashboard's connection help.
    this.onProblem = onProblem;
    // Records a share that came too late, so the dashboard's reject count matches the miner's.
    this.onStale = onStale;
    this.staleGraceMs = staleGraceMs;
    /** Jobs replaced by a new block, still accepted until `until`. @type {Map<string, { job: MiningJob, until: number }>} */
    this.graceJobs = new Map();
    // Returns why work cannot be issued right now (node syncing or down), or null.
    this.canMine = canMine;
    this.jobRefreshIntervalMs = jobRefreshIntervalMs;
    this.defaultAddress = defaultAddress;
    // Public mode: every miner must send its own address; the server's default is never used.
    this.requireAddress = requireAddress;
    // Public mode: d=... in the password is where the difficulty starts and the lowest it goes; vardiff can still raise it.
    this.difficultyAsFloor = difficultyAsFloor;
    // Public mode: false when this IP address has sent more shares than the server checks for one address (answered, not checked).
    this.allowShare = allowShare;
    // The public key to send at login, before the address is known (login-keys.js), and where to remember the one authorized.
    this.loginKey = loginKey;
    this.onLoginKey = onLoginKey;
    // Whether a share passes with another public key: for a miner that kept the key from the login reply (see checkLoginKey).
    this.passesWithKey = passesWithKey;
    // The xelDash version for the xeldash.info notification; null once it is sent.
    this.infoVersion = version;
    /** The key the login reply carried. @type {string | null} */
    this.loginReplyKey = null;
    this.loginKeyChecks = 0;
    /** @type {Set<string>} */
    this.issuedJobs = new Set();
    /**
     * The work each share proved, by header, for duplicate detection. The work is the header, the timestamp, this connection's extra
     * nonce and the nonce, so the same nonce sent under a reissued job id (same work, new difficulty) is caught too.
     * @type {Map<string, Set<string>>}
     */
    this.seenWork = new Map();
    this.staleWindowStart = 0;
    this.staleRecorded = 0;
    this.logger = logger;
    this.algorithm = null;
    this.subscribed = false;
    this.agent = "";
    /** @type {Map<string, MiningIdentity>} */
    this.authorizedWorkers = new Map();
    /** Full user names (address.worker) to the worker name they were logged in as. @type {Map<string, string>} */
    this.workerAliases = new Map();
    /** @type {Map<string, MiningJob>} */
    this.jobs = new Map();
    /** @type {string | null} */
    this.miningAddress = null;
    this.extranonce = randomBytes(32).toString("hex");
    this.publicKey = "00".repeat(32);
    this.miningIdentity = null;
    this.jobRefreshTimer = null;
    this.refreshingJob = false;
    this.refreshQueued = false;
    this.forceClean = false;
    this.vardiff = new Vardiff(vardiff);
    // How busy this connection is, for closing idle ones and choosing which to drop when the server is full (idle-connections.js):
    // when it opened, when a logged-in worker last sent a share (good, bad or late), and whether any share was ever accepted.
    this.openedAt = Date.now();
    /** @type {number | null} */
    this.lastShareAt = null;
    /** The connection's address, set by the server (a front door's PROXY line, getwork's own). @type {string | null} */
    this.ip = null;
    this.hadAcceptedShare = false;
  }

  /** @param {string} line */
  async handleLine(line) {
    let request;
    /** @type {unknown} */
    let parsed = null;
    try {
      parsed = JSON.parse(line);
      request = parseRequest(parsed);
    } catch (error) {
      this.onSubmission(false, "bad_request");
      this.onProblem({ reason: "bad_request" });
      // Answer under the request's own id when it has a usable one, so the miner can match it.
      const rawId = parsed && typeof parsed === "object" ? /** @type {Record<string, unknown>} */ (parsed).id : null;
      const id = typeof rawId === "string" || Number.isSafeInteger(rawId) ? /** @type {string | number} */ (rawId) : null;
      this.send(errorResponse(id, -32600, error instanceof Error ? error.message : String(error)));
      return;
    }

    try {
      switch (request.method) {
        case "mining.subscribe": return this.subscribe(request);
        case "mining.authorize": return await this.authorize(request);
        case "mining.submit": return await this.submit(request);
        case "mining.hashrate": return this.hashrate(request);
        case "mining.pong": return;
        default:
          if (request.id !== null) this.send(errorResponse(request.id, -32601, "Method not found"));
      }
    } catch (error) {
      this.logger.warn?.("Stratum request failed", {
        method: request.method,
        error: error instanceof Error ? error.message : String(error),
      });
      if (request.id !== null) this.send(errorResponse(request.id, STRATUM_ERRORS.UNKNOWN, "Request failed"));
    }
  }

  /** @param {StratumRequest} request */
  subscribe(request) {
    const [agent = "", second] = request.params;
    // The XELIS spec puts the list of algorithms second. Other miners send a previous session id there when they reconnect (SRBMiner
    // does), or a single algorithm name, or nothing; none of that is a reason to refuse the login.
    /** @type {unknown[]} */
    let supported = [];
    if (Array.isArray(second)) supported = second;
    else if (typeof second === "string" && negotiateAlgorithm([second]) !== null) supported = [second];
    if (typeof agent !== "string" || supported.some((algorithm) => typeof algorithm !== "string")) {
      this.send(errorResponse(request.id, -32602, "Invalid subscribe parameters"));
      return;
    }
    const algorithm = negotiateAlgorithm(/** @type {string[]} */ (supported));
    if (algorithm !== "xel/v3") {
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNKNOWN, "Only xel/v3 is currently supported"));
      return;
    }
    this.algorithm = algorithm;
    this.subscribed = true;
    this.agent = agent.slice(0, 128);
    // Before authorization the key is not known: send the best guess rather than zeros (login-keys.js).
    this.loginReplyKey = this.miningAddress === null ? (this.loginKey(this.agent) ?? this.publicKey) : this.publicKey;
    this.send(response(request.id, [randomUUID(), this.extranonce, 32, this.loginReplyKey]));
  }

  /** @param {StratumRequest} request */
  async authorize(request) {
    if (!this.subscribed) {
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, "Subscribe before authorizing"));
      return;
    }
    const paused = this.canMine();
    if (paused) {
      this.onProblem({ reason: "node_not_ready", detail: paused });
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNKNOWN, paused));
      return;
    }
    // Two login styles. XELIS-aware miners (Rigel) send [address, worker, password]. Classic
    // Stratum miners send [user, password], and often "address.worker" as the user; XELIS
    // addresses never contain a dot, so the dot separates the worker. The full user name is
    // remembered, because those miners submit shares under it.
    const [rawFirst, second, third] = request.params;
    // Some miners (and many pool guides) write "solo:" before the address; it only means "mine for this address".
    const first = typeof rawFirst === "string" ? rawFirst.replace(/^solo:/i, "") : rawFirst;
    let requestedAddress = first;
    /** @type {unknown} */
    let workerName = second ?? "default";
    /** @type {unknown} */
    let password = third ?? "";
    /** @type {string | null} */
    let username = null;
    if (typeof first === "string" && first.includes(".")) {
      username = first;
      const dot = first.indexOf(".");
      requestedAddress = first.slice(0, dot);
      if (request.params.length >= 3 && second !== undefined && second !== "") {
        workerName = second;
      } else {
        workerName = first.slice(dot + 1) || "default";
        password = request.params.length >= 3 ? third : (second ?? "");
      }
    } else if (request.params.length === 2 && typeof second === "string" && second.includes("=")) {
      // [address, "d=50000"]: options in the password slot, no worker name.
      workerName = "default";
      password = second;
    }
    // A classic miner submits shares under the name it logged in with, as it wrote it (with the "solo:" too, if it had one).
    const loginNames = username ? [username, ...(typeof rawFirst === "string" && rawFirst !== username ? [rawFirst] : [])] : [];
    if ((requestedAddress !== undefined && requestedAddress !== null
          && typeof requestedAddress !== "string") || typeof workerName !== "string"
        || workerName.length === 0 || workerName.length > MAX_WORKER_NAME
        || CONTROL_CHARACTERS.test(workerName) || typeof password !== "string") {
      this.onSubmission(false, "login");
      this.onProblem({ reason: "bad_login" });
      this.send(errorResponse(request.id, -32602, "Invalid authorize parameters"));
      return;
    }
    const address = typeof requestedAddress === "string" && requestedAddress.length > 0
      ? requestedAddress
      : this.requireAddress ? "" : this.defaultAddress;
    if (!address) {
      this.onProblem({ reason: "no_address" });
      this.send(errorResponse(
        request.id,
        STRATUM_ERRORS.UNAUTHORIZED,
        this.requireAddress
          ? "This is a public server: log in with your own XELIS address as the user name (address.worker)"
          : "No address: log in with your XELIS address as the user name (address.worker), or set a default payout address in xelDash's Settings",
      ));
      return;
    }
    // Failed logins count toward the abuse limits like invalid shares: each one costs the node
    // an address lookup.
    // Anything not shaped like an address is refused here, before it costs the node a lookup or a place in the caches.
    if (!ADDRESS_SHAPE.test(address)) {
      this.onSubmission(false, "login");
      this.onProblem({ reason: "invalid_address", address });
      // No "xel:" or "xet:" at all: most often a worker name alone ("rig1") in the user field.
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, /^xe[lt]:/i.test(address)
        ? "Address is invalid or unauthorized"
        : "The user name must start with your XELIS address, then a dot and the worker name (address.worker)"));
      return;
    }
    if (this.miningAddress !== null && this.miningAddress !== address) {
      this.onSubmission(false, "login");
      this.onProblem({ reason: "second_address", address });
      this.send(errorResponse(
        request.id,
        STRATUM_ERRORS.UNAUTHORIZED,
        "A connection may authorize workers for only one mining address",
      ));
      return;
    }

    // Logging in again as a known worker changes nothing.
    if (this.authorizedWorkers.has(workerName) && this.miningAddress === address) {
      for (const name of loginNames) this.workerAliases.set(name, workerName);
      this.send(response(request.id, true));
      return;
    }
    if (this.authorizedWorkers.size >= MAX_WORKERS_PER_CONNECTION) {
      this.onSubmission(false, "login");
      this.onProblem({ reason: "too_many_workers", address });
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, `At most ${MAX_WORKERS_PER_CONNECTION} workers per connection`));
      return;
    }

    /** @type {MiningIdentity | null} */
    let identity;
    try {
      identity = await this.authorizeAddress({ address, workerName, password, ip: this.socket.remoteAddress });
    } catch (error) {
      // Refused by this server's own rules (too many addresses from one connection, or busy): say why. Only abuse counts
      // against the connection.
      if (error instanceof LoginRefused) {
        if (error.abusive) this.onSubmission(false, "login");
        this.onProblem({ reason: error.reason, address, worker: workerName });
        this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, error.message));
        return;
      }
      // The node rejecting a malformed address counts like any failed login; the node being
      // unreachable is not the miner's fault and does not.
      if (!(error instanceof DaemonRpcError)) throw error;
      identity = null;
    }
    // A worker first seen while the database is unreachable has no id yet (provisional); that is fine.
    if (!identity?.publicKey || (identity.workerId == null && !identity.provisional)) {
      this.onSubmission(false, "login");
      this.onProblem({ reason: "invalid_address", address, worker: workerName });
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, "Address is invalid or unauthorized"));
      return;
    }
    // Further workers on a connection share its job; only the first login fetches a template.
    if (this.miningIdentity && this.jobs.size > 0) {
      this.authorizedWorkers.set(workerName, identity);
      for (const name of loginNames) this.workerAliases.set(name, workerName);
      this.send(response(request.id, true));
      return;
    }
    const miningAddress = identity.address ?? address;
    if (!/^[0-9a-f]{64}$/i.test(identity.publicKey)) {
      throw new Error("Address validator returned a malformed public key");
    }
    if (!this.createJob || !this.submitShare || this.algorithm !== "xel/v3") {
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNKNOWN, "No validated xel/v3 mining job provider is available"));
      return;
    }
    // A difficulty asked for in the password applies to the connection from its first login.
    const fixedDifficulty = this.miningAddress === null ? requestedDifficulty(password) : null;
    if (fixedDifficulty !== null) this.vardiff.fix(fixedDifficulty, { asFloor: this.difficultyAsFloor });
    let job;
    try {
      job = await this.createJob({
        address: miningAddress,
        publicKey: identity.publicKey,
        extraNonce: this.extranonce,
        algorithm: this.algorithm,
        shareDifficulty: this.vardiff.difficulty,
      });
    } catch (error) {
      // The node-call budget is used up for now (public mode): not the miner's fault; it logs in again shortly.
      if (!(error instanceof NodeBusy)) throw error;
      this.onProblem({ reason: "busy", address, worker: workerName });
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNKNOWN, error.message));
      return;
    }
    if (this.miningAddress === null) this.vardiff.reset(Date.now());
    this.miningAddress = miningAddress;
    this.miningIdentity = identity;
    this.publicKey = identity.publicKey.toLowerCase();
    this.onLoginKey(this.agent, this.publicKey);
    this.authorizedWorkers.set(workerName, identity);
    for (const name of loginNames) this.workerAliases.set(name, workerName);
    this.trackJob(job, true);
    this.onAuthorized();
    this.send(response(request.id, true));
    if (this.infoVersion !== null && KNOWS_XELDASH_INFO.test(this.agent)) {
      this.send(xeldashInfo(this.infoVersion));
      this.infoVersion = null;
    }
    this.send({
      jsonrpc: "2.0",
      id: null,
      method: "mining.set_extranonce",
      params: [this.extranonce, 32, this.publicKey],
    });
    this.send({ jsonrpc: "2.0", id: null, method: "mining.set_difficulty", params: [job.shareDifficulty] });
    this.send({
      jsonrpc: "2.0",
      id: null,
      method: "mining.notify",
      params: [job.jobId, job.timestampHex, job.headerWorkHash, job.algorithm, true],
    });
    this.startJobRefresh();
  }

  startJobRefresh() {
    if (this.jobRefreshTimer || !this.createJob) return;
    this.jobRefreshTimer = setInterval(() => {
      this.applyDifficulty(this.vardiff.retargetIfDue(this.maxShareDifficulty()));
      void this.refreshJob();
    }, this.jobRefreshIntervalMs);
    this.jobRefreshTimer.unref();
  }

  /**
   * Fetch fresh work and notify the miner if it changed. Calls that arrive while a refresh is
   * in flight (for example a new_block event during a poll) are coalesced into one more pass,
   * so a tip change is never dropped.
   */
  /** @param {boolean} [clean] Drop earlier jobs even at the same height (the node changed). */
  async refreshJob(clean = false) {
    if (clean) this.forceClean = true;
    if (!this.miningIdentity || !this.miningAddress || !this.algorithm
        || this.socket.destroyed || !this.createJob) return;
    if (this.refreshingJob) {
      this.refreshQueued = true;
      return;
    }
    this.refreshingJob = true;
    try {
      do {
        this.refreshQueued = false;
        await this.refreshJobOnce();
      } while (this.refreshQueued && !this.socket.destroyed);
    } finally {
      this.refreshingJob = false;
    }
  }

  async refreshJobOnce() {
    if (!this.miningIdentity || !this.miningAddress || !this.algorithm || !this.createJob) return;
    if (this.canMine()) return;
    try {
      let job = await this.createJob({
        address: this.miningAddress,
        publicKey: this.miningIdentity.publicKey,
        extraNonce: this.extranonce,
        algorithm: this.algorithm,
        shareDifficulty: this.vardiff.difficulty,
      });
      // Vardiff may have retargeted while the template was being fetched.
      if (job.shareDifficulty !== this.vardiff.difficulty) job = reissueJob(job, this.vardiff.difficulty);
      const latestJob = [...this.jobs.values()].at(-1);
      if (latestJob && !this.forceClean && latestJob.nodeId === job.nodeId
          && latestJob.headerWorkHash === job.headerWorkHash
          && latestJob.timestampHex === job.timestampHex
          && latestJob.shareDifficulty === job.shareDifficulty
          && latestJob.networkDifficulty === job.networkDifficulty) return;
      // Only a new chain tip (height) or difficulty change invalidates earlier work. A new
      // header hash at the same height usually means new mempool transactions; work on the
      // previous template is still a valid block, so miners need not restart.
      // After a node switch, earlier jobs are dropped too: their templates belong to a node
      // that may no longer be able to take a block.
      const cleanJobs = !latestJob || this.forceClean || latestJob.height !== job.height
        || latestJob.networkDifficulty !== job.networkDifficulty;
      this.forceClean = false;
      this.trackJob(job, cleanJobs);
      if (!latestJob || latestJob.shareDifficulty !== job.shareDifficulty) {
        this.send({ jsonrpc: "2.0", id: null, method: "mining.set_difficulty", params: [job.shareDifficulty] });
      }
      this.send({
        jsonrpc: "2.0",
        id: null,
        method: "mining.notify",
        params: [job.jobId, job.timestampHex, job.headerWorkHash, job.algorithm, cleanJobs],
      });
    } catch (error) {
      // A busy node-call budget just means the current work stays a little longer: expected under load, not worth a log line.
      if (error instanceof NodeBusy) return;
      this.logger.warn?.("Unable to refresh Stratum job", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  maxShareDifficulty() {
    const latestJob = [...this.jobs.values()].at(-1);
    return latestJob ? Number(latestJob.networkDifficulty) : Number.MAX_SAFE_INTEGER;
  }

  /**
   * Send the latest work again at a new share difficulty. Earlier jobs stay valid at the
   * difficulty they were issued with, so in-flight shares are not lost.
   * @param {number | null} difficulty
   */
  applyDifficulty(difficulty) {
    const latestJob = [...this.jobs.values()].at(-1);
    if (difficulty === null || !latestJob || latestJob.shareDifficulty === difficulty) return;
    const job = reissueJob(latestJob, difficulty);
    if (job.shareDifficulty === latestJob.shareDifficulty) return;
    this.trackJob(job, false);
    this.send({ jsonrpc: "2.0", id: null, method: "mining.set_difficulty", params: [job.shareDifficulty] });
    this.send({
      jsonrpc: "2.0",
      id: null,
      method: "mining.notify",
      params: [job.jobId, job.timestampHex, job.headerWorkHash, job.algorithm, false],
    });
  }

  /**
   * Keep recent jobs for late submissions. On a clean job, earlier jobs build on a superseded
   * tip, so they are dropped and their shares are rejected as stale.
   * @param {MiningJob} job @param {boolean} clean
   */
  trackJob(job, clean) {
    if (clean) {
      const until = Date.now() + this.staleGraceMs;
      for (const [jobId, previous] of this.jobs) this.graceJobs.set(jobId, { job: previous, until });
      this.jobs.clear();
      this.liveGraceJobs();
    }
    this.jobs.set(job.jobId, job);
    for (const id of [job.jobId, job.headerWorkHash]) {
      this.issuedJobs.delete(id);
      this.issuedJobs.add(id);
    }
    while (this.issuedJobs.size > MAX_ISSUED_JOBS) this.issuedJobs.delete(/** @type {string} */ (this.issuedJobs.values().next().value));
    while (this.jobs.size > MAX_TRACKED_JOBS) {
      const oldestJobId = this.jobs.keys().next().value;
      if (!oldestJobId) break;
      this.jobs.delete(oldestJobId);
    }
    // Work on a header no job can take shares for any more cannot come back as a duplicate.
    const live = new Set([...this.jobs.values(), ...this.liveGraceJobs()].map((j) => j.headerWorkHash));
    for (const header of this.seenWork.keys()) if (!live.has(header)) this.seenWork.delete(header);
  }

  /**
   * Remember the work a share proves, unless it was already credited on this connection.
   * @param {MiningJob} job @param {string} nonce @param {boolean} fullWork getwork: `nonce` already holds the timestamp and thread id
   * @returns {string | null} the key to forget if the share is not accepted, or null for a duplicate
   */
  claimWork(job, nonce, fullWork) {
    const work = fullWork ? nonce : `${job.timestampHex}:${nonce}`;
    let seen = this.seenWork.get(job.headerWorkHash);
    if (!seen) this.seenWork.set(job.headerWorkHash, (seen = new Set()));
    if (seen.has(work)) return null;
    seen.add(work);
    if (seen.size > MAX_SEEN_WORK_PER_HEADER) seen.delete(/** @type {string} */ (seen.values().next().value));
    return work;
  }

  /** A current job, or one replaced by a new block within the grace window. @param {string} jobId */
  findJob(jobId) {
    const job = this.jobs.get(jobId);
    if (job) return job;
    const grace = this.graceJobs.get(jobId);
    return grace && grace.until > Date.now() ? grace.job : undefined;
  }

  /** Jobs still in their grace window; drops expired ones. */
  liveGraceJobs() {
    const now = Date.now();
    for (const [jobId, grace] of this.graceJobs) if (grace.until <= now) this.graceJobs.delete(jobId);
    return [...this.graceJobs.values()].map((grace) => grace.job);
  }

  /**
   * Count a late share as rejected (stale), at the difficulty the miner was working to. It is
   * not held against the miner: late work is normal after a new block. A job id this connection was
   * never given is not late work: it counts as an invalid submission and is not recorded.
   * @param {MiningIdentity} worker @param {string} workerName @param {string} jobId @param {string} nonce
   * @returns {boolean} whether it was a job this connection was given
   */
  recordStale(worker, workerName, jobId, nonce) {
    if (!this.issuedJobs.has(jobId)) {
      this.onSubmission(false, "unknown_job");
      this.onProblem({ reason: "unknown_job", address: worker.address, worker: workerName });
      return false;
    }
    const now = Date.now();
    if (now - this.staleWindowStart >= 60_000) {
      this.staleWindowStart = now;
      this.staleRecorded = 0;
    }
    if (++this.staleRecorded > MAX_STALE_RECORDS_PER_MINUTE) return true;
    const latestJob = [...this.jobs.values()].at(-1);
    this.onStale({ worker, workerName, jobId, nonce, difficulty: latestJob?.shareDifficulty ?? this.vardiff.difficulty });
    return true;
  }

  /** The answer to a share over this IP address's share limit (public mode): not checked, not counted. */
  static get TOO_MANY_SHARES() {
    return { code: STRATUM_ERRORS.UNKNOWN, message: "Too many shares from your IP address for now; check the miner's settings, and let the server choose the difficulty (no d= in the password)" };
  }

  close() {
    if (this.jobRefreshTimer) clearInterval(this.jobRefreshTimer);
    this.jobRefreshTimer = null;
  }

  /** @param {StratumRequest} request */
  async submit(request) {
    const [submittedName, jobId, nonce] = request.params;
    if (typeof submittedName !== "string" || typeof jobId !== "string"
        || typeof nonce !== "string" || !/^[0-9a-f]{16}$/i.test(nonce)) {
      this.onSubmission(false, "bad_submit");
      this.onProblem({ reason: "bad_submit", ...(this.miningAddress ? { address: this.miningAddress } : {}) });
      this.send(errorResponse(request.id, -32602, "Invalid submit parameters"));
      return;
    }
    const workerName = this.workerAliases.get(submittedName) ?? submittedName;
    const worker = this.authorizedWorkers.get(workerName);
    if (!worker) {
      this.onSubmission(false, "unknown_worker");
      this.onProblem({ reason: "unknown_worker", ...(this.miningAddress ? { address: this.miningAddress } : {}), worker: submittedName });
      this.send(errorResponse(request.id, STRATUM_ERRORS.UNAUTHORIZED, "Worker is not authorized"));
      return;
    }
    this.lastShareAt = Date.now();
    if (!this.submitShare) {
      this.send(errorResponse(request.id, STRATUM_ERRORS.STALE_JOB, "No active mining job"));
      return;
    }
    if (!this.allowShare()) {
      this.send(errorResponse(request.id, StratumSession.TOO_MANY_SHARES.code, StratumSession.TOO_MANY_SHARES.message));
      return;
    }
    const job = this.findJob(jobId);
    if (!job) {
      this.recordStale(worker, workerName, jobId, nonce.toLowerCase());
      this.send(errorResponse(request.id, STRATUM_ERRORS.STALE_JOB, "Stale or unknown job"));
      return;
    }
    const result = await this.processShare({ worker, workerName, job, nonce: nonce.toLowerCase(), minerWork: null });
    if (result.error) {
      this.send(errorResponse(request.id, result.error.code, result.error.message, result.error.data ?? null));
    } else {
      this.send(response(request.id, result.accepted === true));
    }
    this.afterShare(result, job);
    if (result.error?.code === STRATUM_ERRORS.LOW_DIFFICULTY) await this.checkLoginKey(workerName, job, nonce.toLowerCase());
  }

  /**
   * A share below the difficulty may be good work for the key the login reply carried: the miner kept that key and ignored the one
   * mining.set_extranonce gave it after authorization. Such work is for the wrong key, so it is never credited. The miner is told so
   * on the dashboard, and the connection is closed: its next login reply carries the key it authorized with (login-keys.js). Only
   * the first few rejected shares of a connection are checked, so bad shares cannot make the server hash twice as much.
   * @param {string} workerName @param {MiningJob} job @param {string} nonce
   */
  async checkLoginKey(workerName, job, nonce) {
    const key = this.loginReplyKey;
    if (!this.passesWithKey || key === null || key === job.publicKey.toString("hex") || this.loginKeyChecks >= LOGIN_KEY_CHECKS) return;
    this.loginKeyChecks += 1;
    if (!(await this.passesWithKey(job, nonce, key))) return;
    this.loginKeyChecks = LOGIN_KEY_CHECKS;
    this.onProblem({ reason: "login_key", ...(this.miningAddress ? { address: this.miningAddress } : {}), worker: workerName });
    this.logger.warn?.("Closing a connection whose miner keeps the public key from the login reply; it gets the right one when it reconnects", { worker: workerName });
    this.socket.destroy?.();
  }

  /**
   * Validate and record one share, reporting it for abuse limits. The caller replies to the
   * miner, then calls afterShare so a retarget reaches the miner after the reply.
   * @param {{ worker: MiningIdentity, workerName: string, job: MiningJob, nonce: string, minerWork: Buffer | null }} input
   * @returns {Promise<ShareResult>}
   */
  async processShare({ worker, workerName, job, nonce, minerWork }) {
    if (!this.submitShare) return { error: { code: STRATUM_ERRORS.STALE_JOB, message: "No active mining job" } };
    // Claimed before the hash, so the same share sent twice at once is caught as well.
    const work = this.claimWork(job, nonce, minerWork !== null);
    const duplicate = work === null;
    let result;
    try {
      result = await this.submitShare({ worker, workerName, job, nonce, minerWork, algorithm: this.algorithm, duplicate });
    } finally {
      // Only accepted work is held against a repeat, as the database's check did before.
      if (work !== null && result?.accepted !== true) this.seenWork.get(job.headerWorkHash)?.delete(work);
    }
    if (result?.error) {
      if (result.error.code === STRATUM_ERRORS.LOW_DIFFICULTY) this.onSubmission(false, "low_difficulty");
      if (result.error.code === STRATUM_ERRORS.DUPLICATE_SHARE) this.onSubmission(false, "duplicate");
      return result;
    }
    if (result?.accepted === true) {
      this.hadAcceptedShare = true;
      this.onSubmission(true);
    }
    return result ?? {};
  }

  /** @param {ShareResult} result @param {MiningJob} job */
  afterShare(result, job) {
    if (result.accepted === true) {
      this.applyDifficulty(this.vardiff.recordShare(job.shareDifficulty, this.maxShareDifficulty()));
    }
  }

  /**
   * Getwork submission: the miner sends its full 112-byte MinerWork. It may change the nonce,
   * the timestamp and the last two extranonce bytes (thread id); everything else must match a
   * job issued to this session. Stale work is reported, not counted against the miner.
   * @param {string} workerName @param {string} minerWorkHex @returns {Promise<ShareResult>}
   */
  async submitWork(workerName, minerWorkHex) {
    const worker = this.authorizedWorkers.get(workerName);
    if (!worker) {
      this.onSubmission(false, "unknown_worker");
      this.onProblem({ reason: "unknown_worker", ...(this.miningAddress ? { address: this.miningAddress } : {}), worker: workerName });
      return { error: { code: STRATUM_ERRORS.UNAUTHORIZED, message: "Worker is not authorized" } };
    }
    this.lastShareAt = Date.now();
    if (typeof minerWorkHex !== "string" || !/^[0-9a-f]{224}$/i.test(minerWorkHex)) {
      this.onSubmission(false, "bad_submit");
      this.onProblem({ reason: "bad_submit", address: worker.address });
      return { error: { code: -32602, message: "MinerWork must be 112 bytes of hexadecimal" } };
    }
    if (!this.allowShare()) return { error: StratumSession.TOO_MANY_SHARES };
    const work = Buffer.from(minerWorkHex, "hex");
    const headerWorkHash = work.subarray(0, 32).toString("hex");
    // A header can be reissued at a new difficulty; the latest issue is what the miner has.
    const job = [...this.liveGraceJobs(), ...this.jobs.values()].reverse().find((candidate) => candidate.headerWorkHash === headerWorkHash);
    if (!job) {
      this.recordStale(worker, workerName, headerWorkHash, minerWorkHex.slice(64, 96).toLowerCase());
      return { stale: true, error: { code: STRATUM_ERRORS.STALE_JOB, message: "Stale or unknown job" } };
    }

    const timestamp = work.readBigUInt64BE(32);
    const issued = BigInt(`0x${job.timestampHex}`);
    const validWork = work.subarray(80, 112).equals(job.publicKey)
      && work.subarray(48, 78).equals(job.extraNonce.subarray(0, 30))
      && timestamp >= issued
      && timestamp <= BigInt(Date.now() + MAX_FUTURE_TIMESTAMP_MS);
    if (!validWork) {
      this.onSubmission(false, "bad_submit");
      this.onProblem({ reason: "bad_submit", address: worker.address });
      return { error: { code: -32602, message: "MinerWork does not match the issued job" } };
    }
    // Timestamp, nonce and thread id identify the work, for duplicate detection.
    const nonce = `${work.subarray(32, 48).toString("hex")}${work.subarray(78, 80).toString("hex")}`;
    const result = await this.processShare({ worker, workerName, job, nonce, minerWork: work });
    this.afterShare(result, job);
    return result;
  }

  /** @param {StratumRequest} request */
  hashrate(request) {
    // Most miners send a number; some send it as a decimal string.
    const [raw] = request.params;
    const reported = typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    if (typeof reported !== "number" || !Number.isFinite(reported) || reported < 0) {
      if (request.id !== null) this.send(errorResponse(request.id, -32602, "Hashrate must be a nonnegative number"));
      return;
    }
    for (const [workerName, worker] of this.authorizedWorkers) {
      this.onHashrate({ worker, workerName, hashrate: reported });
    }
    if (request.id !== null) this.send(response(request.id, true));
  }

  /** @param {unknown} message */
  send(message) {
    if (!this.socket.destroyed) this.socket.write(encodeMessage(message));
  }
}
