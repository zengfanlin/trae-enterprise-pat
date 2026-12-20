import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "./index.mjs";

const authFile = path.join(os.homedir(), ".config", "magpie", "plugin-auth.json");
const pat = String(JSON.parse(fs.readFileSync(authFile, "utf8"))["trae-enterprise-pat"].key || "").trim();
if (!pat) throw new Error("no PAT in plugin-auth.json");

const mod = await plugin({}, {});
const usage = mod.auth && mod.auth.usage;
console.log("typeof auth.usage =", typeof usage);

const out = await usage(() => ({ key: pat }));

// 打印摘要，不含 PAT/JWT 全文
const safe = { ...out };
if (typeof safe.user === "string") safe.user = safe.user;
const summary = {
  keys: Object.keys(out),
  plan: out.plan,
  user: out.user,
  until: out.until,
  signIn: out.signIn,
  error: out.error,
  windows: Array.isArray(out.windows) ? out.windows.slice(0, 4) : out.windows,
};
const text = JSON.stringify(summary);
console.log(text.length > 300 ? text.slice(0, 300) : text);
