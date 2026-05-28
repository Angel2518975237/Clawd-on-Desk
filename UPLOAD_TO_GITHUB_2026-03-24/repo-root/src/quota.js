// Quota monitoring for Claude Code, Codex, and Antigravity
// Ported from cat's Swift implementation to Node.js

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execSync, execFileSync } = require("child_process");
const https = require("https");
const http = require("http");

const isMac = process.platform === "darwin";

// ── Claude Code Quota ──

function getClaudeCredentials() {
  if (!isMac) return null;
  try {
    // Read from macOS Keychain
    const raw = execSync(
      `security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null`,
      { encoding: "utf8", timeout: 3000 }
    ).trim();
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getClaudeToken() {
  const creds = getClaudeCredentials();
  if (!creds) return null;
  const oauth = creds.claudeAiOauth;
  if (!oauth || !oauth.accessToken) return null;

  // Check expiry — refresh if needed
  if (oauth.expiresAt) {
    const expiresAt = new Date(oauth.expiresAt);
    if (Date.now() + 300000 >= expiresAt.getTime()) {
      triggerClaudeTokenRefresh();
      // Re-read after refresh
      const refreshed = getClaudeCredentials();
      if (refreshed?.claudeAiOauth?.accessToken) {
        return refreshed.claudeAiOauth.accessToken;
      }
    }
  }
  return oauth.accessToken;
}

function getClaudePlanName() {
  const creds = getClaudeCredentials();
  const sub = creds?.claudeAiOauth?.subscriptionType;
  if (!sub) return null;
  const map = { pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise", free: "Free" };
  return map[sub.toLowerCase()] || sub.split("_").map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
}

function triggerClaudeTokenRefresh() {
  const candidates = ["/opt/homebrew/bin/claude", "/usr/local/bin/claude", "claude"];
  for (const p of candidates) {
    try {
      if (p.includes("/") && !fs.existsSync(p)) continue;
      execSync(`echo "ping" | ${p} -p`, { timeout: 10000, stdio: "pipe" });
      return;
    } catch {}
  }
}

async function fetchClaudeQuota() {
  const token = getClaudeToken();
  if (!token) return { status: "not_logged_in" };

  // Try API endpoint first
  try {
    const result = await httpGet("https://api.anthropic.com/api/oauth/usage", {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    });

    if (result.statusCode === 401 || result.statusCode === 403) return { status: "not_logged_in" };
    if (result.statusCode === 429) return { status: "rate_limited" };
    if (result.statusCode < 200 || result.statusCode >= 300) return { status: "error", message: `HTTP ${result.statusCode}` };

    const data = JSON.parse(result.body);
    const tiers = [];
    for (const [key, value] of Object.entries(data)) {
      if (key === "extra_usage" || typeof value !== "object" || !value) continue;
      if (value.utilization != null) {
        const resetsAt = value.resets_at ? new Date(value.resets_at) : null;
        tiers.push({ label: tierLabel(key), utilization: value.utilization, resetsAt });
      }
    }
    tiers.sort((a, b) => tierRank(a.label) - tierRank(b.label));
    if (tiers.length === 0) return { status: "error", message: "No tiers" };
    return { status: "ok", tiers, plan: getClaudePlanName() };
  } catch (e) {
    // Fallback: try statusline cache
    const cached = readStatuslineCache();
    if (cached) return cached;
    return { status: "error", message: e.message };
  }
}

function readStatuslineCache(maxAgeMs = 600000) {
  const cachePath = path.join(os.homedir(), ".cache/cat/claude-statusline.json");
  try {
    const stat = fs.statSync(cachePath);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
    const data = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!data.rate_limits) return null;
    const tiers = parseStatuslineRateLimits(data.rate_limits);
    if (tiers.length === 0) return null;
    return { status: "ok", tiers, plan: getClaudePlanName() };
  } catch {
    return null;
  }
}

function parseStatuslineRateLimits(rl) {
  const tiers = [];
  if (typeof rl === "object" && !Array.isArray(rl)) {
    // Could be { five_hour: { utilization: ... } } or { utilization: ... }
    if (rl.utilization != null || rl.used_percentage != null || rl.usedPercent != null) {
      const util = rl.utilization ?? rl.used_percentage ?? rl.usedPercent;
      const resets = parseResets(rl);
      tiers.push({ label: tierLabel("Claude"), utilization: util, resetsAt: resets });
    } else {
      for (const [key, value] of Object.entries(rl)) {
        if (typeof value === "object" && value) {
          const util = value.utilization ?? value.used_percentage ?? value.usedPercent;
          if (util != null) {
            tiers.push({ label: tierLabel(key), utilization: util, resetsAt: parseResets(value) });
          }
        }
      }
    }
  } else if (Array.isArray(rl)) {
    for (const item of rl) {
      const util = item.utilization ?? item.used_percentage ?? item.usedPercent;
      if (util != null) {
        tiers.push({ label: tierLabel(item.label || item.name || "Claude"), utilization: util, resetsAt: parseResets(item) });
      }
    }
  }
  return tiers.sort((a, b) => tierRank(a.label) - tierRank(b.label));
}

function parseResets(obj) {
  const raw = obj.resets_at ?? obj.resetsAt ?? obj.reset_at ?? obj.resetAt;
  if (!raw) return null;
  if (typeof raw === "number") return new Date(raw > 1e12 ? raw : raw * 1000);
  if (typeof raw === "string") return new Date(raw);
  return null;
}

function tierLabel(key) {
  const n = key.toLowerCase().replace(/-/g, "_").replace(/ /g, "_");
  if (n === "five_hour" || (n.includes("5") && (n.includes("hour") || n.includes("小时")))) return "5h";
  if (n === "seven_day" || (n.includes("7") && (n.includes("day") || n.includes("天")))) return "7d";
  if (n.startsWith("seven_day_")) return "7d " + n.replace("seven_day_", "");
  return key.replace(/_/g, " ");
}

function tierRank(label) {
  if (label === "5h") return 0;
  if (label === "7d") return 1;
  return 2;
}

// ── Codex Quota ──

async function fetchCodexQuota() {
  const sessionsDir = path.join(os.homedir(), ".codex/sessions");
  try {
    const rollout = latestRollout(sessionsDir);
    if (!rollout) return { status: "error", message: "No Codex sessions" };
    const rl = lastRateLimits(rollout);
    if (!rl) return { status: "error", message: "No rate limits" };

    const tiers = [];
    if (rl.primary) {
      const t = parseCodexWindow(rl.primary);
      if (t) tiers.push(t);
    }
    if (rl.secondary) {
      const t = parseCodexWindow(rl.secondary);
      if (t) tiers.push(t);
    }
    if (tiers.length === 0) return { status: "error", message: "No windows" };

    const plan = rl.plan_type ? rl.plan_type[0].toUpperCase() + rl.plan_type.slice(1) : null;
    const note = rl.rate_limit_reached_type ? "Rate limited" : "";
    return { status: "ok", tiers, plan, note };
  } catch {
    return { status: "error", message: "Read failed" };
  }
}

function latestRollout(sessionsDir) {
  try {
    let best = null;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) {
          const stat = fs.statSync(full);
          if (!best || stat.mtimeMs > best.mtime) {
            best = { path: full, mtime: stat.mtimeMs };
          }
        }
      }
    };
    walk(sessionsDir);
    return best?.path || null;
  } catch {
    return null;
  }
}

function lastRateLimits(filePath) {
  try {
    const buf = Buffer.alloc(256 * 1024);
    const fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const offset = Math.max(0, stat.size - buf.length);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);

    const text = buf.slice(0, bytesRead).toString("utf8");
    const lines = text.split("\n").filter(Boolean);

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj?.payload?.type === "token_count" && obj.payload.rate_limits) {
          return obj.payload.rate_limits;
        }
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

function parseCodexWindow(w) {
  const used = w.used_percent;
  if (used == null) return null;
  const mins = w.window_minutes;
  const resetsAt = w.resets_at ? new Date(w.resets_at * 1000) : null;
  let label = "Window";
  if (mins === 300) label = "5h";
  else if (mins === 10080) label = "7d";
  else if (mins >= 1440) label = `${Math.floor(mins / 1440)}d`;
  else if (mins >= 60) label = `${Math.floor(mins / 60)}h`;
  else if (mins) label = `${mins}m`;
  // Normalize: used_percent is 0-100, convert to 0-1 to match Claude API format
  return { label, utilization: used / 100, resetsAt };
}

// ── Antigravity Quota ──

async function fetchAntigravityQuota() {
  if (!isMac) return { status: "not_running" };

  const pid = pgrepAntigravity();
  if (!pid) return { status: "not_running" };

  const csrf = getCSRFToken(pid);
  if (!csrf) return { status: "error", message: "No CSRF" };

  const ports = getListeningPorts(pid);
  if (ports.length === 0) return { status: "error", message: "No ports" };

  for (const port of ports) {
    const result = await callGetUserStatus(port, csrf);
    if (result) return { status: "ok", quota: result };
  }
  return { status: "error", message: "Call failed" };
}

function pgrepAntigravity() {
  try {
    const out = execSync(
      `ps -axww -o pid,command | grep 'Antigravity.app/Contents/Resources/bin/language_server' | grep -v grep`,
      { encoding: "utf8", timeout: 2000 }
    );
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s/);
      if (m) return parseInt(m[1], 10);
    }
    return null;
  } catch {
    return null;
  }
}

function getCSRFToken(pid) {
  try {
    const out = execSync(`ps -ww -o command= -p ${pid}`, { encoding: "utf8", timeout: 2000 });
    const tokens = out.split(/\s+/);
    const idx = tokens.indexOf("--csrf_token");
    return idx >= 0 && idx + 1 < tokens.length ? tokens[idx + 1] : null;
  } catch {
    return null;
  }
}

function getListeningPorts(pid) {
  try {
    const out = execSync(`/usr/sbin/lsof -nP -iTCP -sTCP:LISTEN -a -p ${pid}`, { encoding: "utf8", timeout: 3000 });
    const ports = new Set();
    for (const line of out.split("\n")) {
      const m = line.match(/127\.0\.0\.1:(\d+)/);
      if (m) ports.add(parseInt(m[1], 10));
    }
    return [...ports];
  } catch {
    return [];
  }
}

function callGetUserStatus(port, csrf) {
  return new Promise((resolve) => {
    const tryProtocol = (protocol, mod) => {
      const postData = "{}";
      const options = {
        hostname: "127.0.0.1",
        port,
        path: "/exa.language_server_pb.LanguageServerService/GetUserStatus",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "connect-protocol-version": "1",
          "x-codeium-csrf-token": csrf,
          "Content-Length": Buffer.byteLength(postData),
        },
        timeout: 3000,
        rejectUnauthorized: false,
      };

      const req = mod.request(options, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => {
          if (res.statusCode !== 200) { resolve(null); return; }
          try {
            const data = JSON.parse(body);
            const user = data.userStatus || {};
            const planStatus = user.planStatus || {};
            const planInfo = planStatus.planInfo || {};
            const configs = (user.cascadeModelConfigData?.clientModelConfigs) || [];

            const models = [];
            let resetsAt = null;
            for (const cfg of configs) {
              if (!cfg.label || !cfg.quotaInfo) continue;
              models.push({ label: cfg.label, remaining: cfg.quotaInfo.remainingFraction ?? null });
              if (!resetsAt && cfg.quotaInfo.resetTime) resetsAt = new Date(cfg.quotaInfo.resetTime);
            }
            resolve({
              plan: planInfo.planName || "Antigravity",
              resetsAt,
              models,
            });
          } catch { resolve(null); }
        });
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => { req.destroy(); resolve(null); });
      req.end(postData);
    };

    // Try HTTPS first, then HTTP
    tryProtocol("https", https);
  });
}

// ── Utility ──

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("https") ? https : http;
    const req = mod.get(url, { headers, timeout: 12000 }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
  });
}

function countdown(date) {
  const secs = Math.floor((date.getTime() - Date.now()) / 1000);
  if (secs <= 0) return "Reset";
  const d = Math.floor(secs / 86400), h = Math.floor((secs % 86400) / 3600), m = Math.floor((secs % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}d${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
  return `${Math.max(1, m)}m`;
}

function barColor(util) {
  if (util >= 90) return "#ff4444";
  if (util >= 70) return "#ff8800";
  return "#44cc44";
}

module.exports = {
  fetchClaudeQuota,
  fetchCodexQuota,
  fetchAntigravityQuota,
  getClaudePlanName,
  countdown,
  barColor,
  tierLabel,
};
