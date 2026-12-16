import { usePolled } from "../api.js";
import { formatAgo, shorten } from "../format.js";
import { Card } from "./ui.jsx";

/**
 * A rejected connection or login in words a beginner can act on. `network` is "mainnet",
 * "testnet" or "devnet"; the address prefix (xel: or xet:) tells the two kinds of network apart.
 * @param {{ kind: string, reason: string, address: string | null, detail: string | null, ip: string | null, masked: boolean }} p
 * @param {string} network
 */
export function explainProblem(p, network) {
  const wanted = network === "mainnet" ? "xel:" : "xet:";
  const other = network === "mainnet" ? "xet:" : "xel:";
  const from = p.masked || !p.ip ? "A computer on your network (or this one)" : `A computer at ${p.ip}`;
  const address = p.address ? shorten(p.address, 10) : "";
  switch (p.reason) {
    case "not on your local network":
      return { what: `${from} tried to connect and was turned away.`, fix: "xelDash only accepts miners on your own network. If this is one of your computers, check it is on the same network, or allow more networks with XELDASH_ALLOWED_NETWORKS in the .env file." };
    case "banned":
      return { what: `${from} was blocked for a while after sending a lot of invalid data.`, fix: "Health, under Active bans, says what kind of data it was. Check the mining program's settings (algorithm xelishashv3, the right pool address). It can connect again after the block ends; a computer of your own can be exempted with STRATUM_BAN_EXEMPT_IPS." };
    case "connecting too often":
      return { what: `${from} opened new connections faster than this server allows from one address.`, fix: "A miner reconnecting over and over usually has the wrong pool address, port or password: check its settings and its own log. A large farm behind one address reconnects at once without this." };
    case "too many connections":
      return { what: `${from} opened too many connections at once.`, fix: "Run one mining program per computer. Each one should use a different worker name." };
    case "invalid_address":
      if (p.address?.toLowerCase().startsWith(other)) {
        return { what: `${from} logged in with ${address}, which looks like a ${network === "mainnet" ? "test-network" : "mainnet"} address.`, fix: `This server is on ${network}, which needs an address starting with ${wanted} Use the address from your wallet (see step 2).` };
      }
      // No "xel:" or "xet:" at all: most often a worker name alone ("rig1") in the user field. The example fix repeats it only when it
      // looks like a worker name: it is whatever the connecting computer sent, and the fix should read as xelDash's own advice.
      if (p.address && !/^xe[lt]:/i.test(p.address)) {
        return { what: `${from} logged in as “${address}”, which is not an address (a worker name alone?).`, fix: `The user name starts with your wallet address, then a dot and the worker name: ${wanted}….${/^[A-Za-z0-9_-]{1,32}$/.test(p.address) ? p.address : "rig1"}. Copy the address in full from your wallet (see step 2).` };
      }
      return { what: `${from} logged in with the address ${address || "(none)"}, which was refused.`, fix: `Addresses on ${network} start with ${wanted} and are always exactly as your wallet shows them. Copy it again in full; one missing letter makes it invalid.` };
    case "no_address":
      return { what: `${from} logged in without a wallet address.`, fix: "Put your address in the mining program's user (or wallet) field, as address.worker, or add a default payout address in step 2 of the setup guide." };
    case "node_not_ready":
      return { what: `${from} tried to connect while the XELIS node was still catching up.`, fix: "This is normal on a new install. Wait until step 1 shows a green check; most mining programs retry by themselves." };
    case "bad_login":
    case "bad_request":
      return { what: `${from} connected but sent something xelDash could not understand.`, fix: "Check the mining program is set up for XELIS (algorithm xelishashv3) and the pool address is a stratum address, not the dashboard's." };
    case "unknown_job":
      return { what: `${from} sent shares${address ? ` for ${address}` : ""} for jobs this server never gave it.`, fix: "Usually a proxy or rig-rental service still sending work from another pool, or a mining program that kept old jobs after reconnecting. Point the rental or proxy at this server only, or restart the mining program." };
    case "unknown_worker":
      return { what: `${from} sent shares${address ? ` for ${address}` : ""} under a worker name it had not logged in with.`, fix: "Some proxies and rental services change the worker name after logging in. Use the same worker name to log in and to send shares, or set the proxy to pass it through unchanged." };
    case "login_key":
      return { what: `${from} mined with the public key from its login reply instead of the one for ${address || "its address"}, so its shares were for the wrong key and were not counted.`, fix: "xelDash closed the connection; when the mining program reconnects it gets the right key at login. If it keeps happening, mine to this server's default address, or ask the program's author to use the key from mining.set_extranonce." };
    case "bad_submit":
      return { what: `${from} sent shares in a form xelDash could not read.`, fix: "Check the mining program is set up for XELIS (algorithm xelishashv3). A proxy in between may be changing the shares." };
    case "second_address":
      return { what: `${from} tried to use two different wallet addresses on one connection.`, fix: "Use one address per mining program." };
    case "too_many_workers":
      return { what: `${from} tried to log in too many workers on one connection.`, fix: "Use a separate connection for each computer." };
    case "unproven_shares":
      return { what: `${from} sent many shares, none of them accepted, and some were not checked.`, fix: "Until one share from an address is accepted, this server checks only a few a minute. Check the mining program is set up for XELIS (algorithm xelishashv3) with the right pool address and your own wallet address; its first good share lifts the limit." };
    case "too_many_shares":
      return { what: `${from} sent more shares than this server checks for one IP address, and some were not checked.`, fix: "Remove d= from the mining programs' password so the server can choose their difficulty, or raise STRATUM_SHARES_PER_IP_PER_SECOND for a very large farm." };
    case "too_many_addresses":
      return { what: `${from} logged in with more different wallet addresses than one IP address may use.`, fix: "Mine to fewer addresses from one connection, or raise STRATUM_MAX_ADDRESSES_PER_IP." };
    case "too_many_new_workers":
      return { what: `${from} logged in more new worker names than one IP address may add in an hour.`, fix: "Reuse worker names (one per rig), or raise STRATUM_NEW_WORKERS_PER_IP_PER_HOUR for a very large farm." };
    default:
      return { what: `${from} could not connect (${p.reason}).`, fix: null };
  }
}

/**
 * Connections and logins turned away in the last day, with what they mean and what to try. Shows
 * nothing when all is well.
 * @param {{ network: string }} props
 */
export default function ProblemsCard({ network }) {
  const problems = usePolled("/api/v1/problems", { intervalMs: 10_000 });
  // Problems that read the same (for example two kinds of unreadable login) are shown once.
  /** @type {Map<string, { what: string, fix: string | null, count: number, lastSeen: string }>} */
  const merged = new Map();
  for (const p of problems.data?.problems ?? []) {
    const { what, fix } = explainProblem(p, network);
    const seen = merged.get(what);
    if (seen) {
      seen.count += p.count;
      if (p.lastSeen > seen.lastSeen) seen.lastSeen = p.lastSeen;
    } else {
      merged.set(what, { what, fix, count: p.count, lastSeen: p.lastSeen });
    }
  }
  const list = [...merged.values()];
  if (list.length === 0) return null;
  return (
    <Card title="Connection problems" subtitle="Miners that tried to connect in the last day and were turned away. If you are trying to connect a miner, the reason is here.">
      <ul className="divide-y divide-line text-sm">
        {list.map(({ what, fix, ...p }) => {
          return (
            <li key={what} className="py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-ink">{what}</span>
                <span className="text-xs text-muted">{p.count > 1 ? `${p.count} times, ` : ""}last {formatAgo(p.lastSeen)}</span>
              </div>
              {fix && <p className="mt-1 text-xs text-ink-2">{fix}</p>}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
