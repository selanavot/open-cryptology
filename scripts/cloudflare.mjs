// Reading Cloudflare's API from our scripts (traffic.mjs, health.mjs). Signs in with, in order:
//   CLOUDFLARE_PROXY_AUTH=1   nothing: something in between adds the token (a Claude Code cloud
//                             environment's network secret, which the session itself never sees)
//   CLOUDFLARE_API_TOKEN      that token
//   otherwise                 your Wrangler login (`npx --prefix worker wrangler login`)
// Requests go through curl, which follows HTTPS_PROXY and the machine's certificates.
import { execFile, execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = join(dirname(fileURLToPath(import.meta.url)), "..", "worker");
let auth;
function authHeader() {
  if (auth !== undefined) return auth;
  if (process.env.CLOUDFLARE_PROXY_AUTH === "1") return (auth = "");
  const token =
    process.env.CLOUDFLARE_API_TOKEN ||
    execFileSync("npx", ["wrangler", "auth", "token"], { cwd: worker, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop().trim();
  return (auth = `header = "Authorization: Bearer ${token}"\n`);
}

/** The body of an API answer, as text; throws on an HTTP error. Asked to slow down (429), it waits and asks again. */
export async function cf(path, options) {
  for (const seconds of [5, 15, 30, 0]) {
    try {
      return await once(path, options);
    } catch (e) {
      if (e.status !== 429 || !seconds) throw e;
      await new Promise((done) => setTimeout(done, seconds * 1000));
    }
  }
}

function once(path, { method = "GET", body } = {}) {
  const args = ["-sS", "--max-time", "60", "-K", "-", "-X", method, "-w", "\n%{http_code}", ...(body === undefined ? [] : ["--data-binary", body])];
  return new Promise((resolve, reject) => {
    const p = execFile("curl", [...args, `https://api.cloudflare.com/client/v4${path}`], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }, (e, out, stderr) => {
      if (e) return reject(new Error(`${path}: ${stderr.trim() || e.message}`));
      const at = out.lastIndexOf("\n");
      const status = Number(out.slice(at + 1));
      const text = out.slice(0, at);
      if (status < 200 || status > 299) return reject(Object.assign(new Error(`${path}: HTTP ${status} ${text.slice(0, 300)}`), { status }));
      resolve(text);
    });
    p.stdin.end(authHeader()); // on stdin, so the token isn't in the process list
  });
}

let account = process.env.CLOUDFLARE_ACCOUNT_ID;
export async function accountId() {
  if (account) return account;
  const list = JSON.parse(await cf("/accounts")).result;
  if (list.length !== 1) throw new Error("several Cloudflare accounts: set CLOUDFLARE_ACCOUNT_ID");
  return (account = list[0].id);
}

/** Rows of an Analytics Engine query (read-only: the API has nothing but SELECT). */
export async function sql(query) {
  return JSON.parse(await cf(`/accounts/${await accountId()}/analytics_engine/sql`, { method: "POST", body: `${query} FORMAT JSON` })).data;
}
