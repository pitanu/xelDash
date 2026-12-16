/**
 * The public key to send in a login (mining.subscribe) reply. A XELIS job hashes in the miner's public key, but the address it comes
 * from only arrives with mining.authorize, after the subscribe reply. Most miners take the key from the mining.set_extranonce that
 * follows authorization; some (hooXpu 2.0.3) keep the one from the subscribe reply, which was all zeros, so every share they sent
 * was hashed for no one and failed. On a pool every miner mines to the pool's address, known in advance, so such miners work there.
 *
 * So the reply carries the best guess: the key this miner (IP address and the name it subscribed with) last authorized with, or else
 * the server's default address's. Remembered in memory only, for a day, at most `maxEntries` miners.
 */
export class LoginKeys {
  /** @param {{ maxEntries?: number, ttlMs?: number, now?: () => number }} [options] */
  constructor({ maxEntries = 1_000, ttlMs = 24 * 60 * 60_000, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
    /** @type {Map<string, { key: string, at: number }>} */
    this.keys = new Map();
  }

  /** @param {string} ip @param {string} agent */
  static id(ip, agent) {
    return `${ip}\n${agent}`;
  }

  /** The key this miner authorized with. @param {string} ip @param {string} agent @param {string} publicKey */
  remember(ip, agent, publicKey) {
    const id = LoginKeys.id(ip, agent);
    this.keys.delete(id);
    this.keys.set(id, { key: publicKey.toLowerCase(), at: this.now() });
    while (this.keys.size > this.maxEntries) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
  }

  /** The key to send this miner at login, or null. @param {string} ip @param {string} agent @param {string | null} defaultKey */
  keyFor(ip, agent, defaultKey) {
    const id = LoginKeys.id(ip, agent);
    const hit = this.keys.get(id);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.key;
    if (hit) this.keys.delete(id);
    return defaultKey;
  }
}
