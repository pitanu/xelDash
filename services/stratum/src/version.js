import { readFileSync } from "node:fs";

/** The running xelDash version: the released images' version, else this package's (as the API's currentVersion does). @param {Record<string, string | undefined>} env */
export function xeldashVersion(env = process.env) {
  const fromEnv = (env.XELDASH_VERSION ?? "").trim().replace(/^v/, "");
  if (/^\d+\.\d+\.\d+/.test(fromEnv)) return fromEnv;
  return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
}
