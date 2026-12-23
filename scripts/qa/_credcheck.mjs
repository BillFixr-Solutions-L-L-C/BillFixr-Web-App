// Does every credential this system runs on still work?
//
// Written for the rotation that has been deferred since 2026-11-10. The
// risk in rotating is not the rotating -- it is that a credential lives
// in more than one place, you change it in one of them, and the half you
// forgot fails somewhere nobody is looking: the inbox poller stops
// reading replies, or a letter silently falls back to untracked SMTP.
//
// So: run it before you rotate, to see the shape of what is live. Rotate
// one credential. Run it again. Anything that was OK and is now FAIL is
// the place you forgot.
//
// Prints no secret, ever -- only a name, where it is set, and whether it
// worked. Values are read into memory to be tested and never logged.
//
//   node scripts/qa/_credcheck.mjs
//   node scripts/qa/_credcheck.mjs --local-only   (skip the Render reads)
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import tls from "node:tls";
import { createHash } from "node:crypto";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);

const LOCAL_ONLY = process.argv.includes("--local-only");

// The two live services. Both are the free-tier web services, not the
// private services services/render.yaml declares -- see the project
// memory on why those names have "-test-" in them.
const SERVICES = {
  engine: "srv-dblpeeegekts73c1b3vg",
  "ai-service": "srv-dblok7ec6qcc73bsi03g",
};

const results = [];
function record(name, where, ok, detail, value) {
  results.push({ name, where, ok, detail, fingerprint: fingerprint(value) });
}

// 12 hex characters of SHA-256. Reveals nothing about the value and is
// the only way to answer the two questions a rotation actually raises:
// "is this the same credential as that one?" and "did it really change?"
// Run before and after; a fingerprint that did not move is a place the
// new value never reached.
function fingerprint(value) {
  if (!value) return "-";
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

async function renderEnv(serviceId) {
  const res = await fetch(`https://api.render.com/v1/services/${serviceId}/env-vars?limit=100`, {
    headers: { Authorization: `Bearer ${env.RENDER_API_KEY}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Render answered ${res.status}`);
  const rows = await res.json();
  return Object.fromEntries(rows.map((r) => [r.envVar.key, r.envVar.value]));
}

async function checkOpenRouter(key, where) {
  if (!key) return record("OPENROUTER_API_KEY", where, false, "not set");
  const res = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return record("OPENROUTER_API_KEY", where, false, `OpenRouter answered ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const limit = body?.data?.limit;
  const used = body?.data?.usage;
  // Credit left is as interesting as validity: a key that authenticates
  // with nothing behind it fails at the first extraction instead.
  const credit =
    limit == null ? "no limit set" : `used ${fmt(used)} of ${fmt(limit)}`;
  // A key with no credit left authenticates perfectly and then fails at
  // the first extraction, which is not a shape this script should call
  // OK without saying so.
  const spent = limit ? Number(used ?? 0) / Number(limit) : 0;
  const warning = limit && spent >= 0.8 ? `  <-- ${Math.round(spent * 100)}% SPENT` : "";
  record("OPENROUTER_API_KEY", where, true, credit + warning, key);
}

async function checkResend(key, where) {
  if (!key) return record("RESEND_API_KEY", where, false, "not set");
  const res = await fetch("https://api.resend.com/domains", {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return record("RESEND_API_KEY", where, false, `Resend answered ${res.status}`);
  const body = await res.json().catch(() => ({}));
  const verified = (body?.data ?? []).filter((d) => d.status === "verified").map((d) => d.name);
  record(
    "RESEND_API_KEY",
    where,
    true,
    `verified domains: ${verified.join(", ") || "none"}`,
    key,
  );
}

async function checkRenderKey() {
  if (!env.RENDER_API_KEY) return record("RENDER_API_KEY", ".env.local", false, "not set");
  const res = await fetch("https://api.render.com/v1/services?limit=1", {
    headers: { Authorization: `Bearer ${env.RENDER_API_KEY}`, Accept: "application/json" },
  });
  // This key is workspace-wide: it can read and change every service in
  // the account, which is why it is on the rotation list at all.
  record(
    "RENDER_API_KEY",
    ".env.local",
    res.ok,
    res.ok ? "valid, workspace-wide" : `Render answered ${res.status}`,
    env.RENDER_API_KEY,
  );
}

// A raw IMAP LOGIN over implicit TLS. There is no IMAP client in the
// standard library and this needs exactly one command, so a socket is
// less machinery than a dependency.
function imapLogin({ host, port, user, password }) {
  return new Promise((resolve) => {
    const quoted = (s) => `"${String(s).replace(/([\\"])/g, "\\$1")}"`;
    const socket = tls.connect({ host, port: Number(port), servername: host });
    let buffer = "";
    let stage = "greeting";
    const done = (ok, detail) => {
      try {
        socket.end();
      } catch {
        /* already gone */
      }
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => done(false, "timed out after 20s"), 20_000);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (stage === "greeting" && /^\* (OK|PREAUTH)/m.test(buffer)) {
        stage = "login";
        buffer = "";
        socket.write(`a1 LOGIN ${quoted(user)} ${quoted(password)}\r\n`);
        return;
      }
      if (stage === "login") {
        if (/^a1 OK/m.test(buffer)) {
          clearTimeout(timer);
          socket.write("a2 LOGOUT\r\n");
          return done(true, `signed in as ${user}`);
        }
        if (/^a1 (NO|BAD)/m.test(buffer)) {
          clearTimeout(timer);
          // The server's own reason, which names no credential.
          const line = (buffer.match(/^a1 (?:NO|BAD) (.*)$/m) || [])[1] || "rejected";
          return done(false, line.trim());
        }
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      done(false, err.message);
    });
  });
}

const fmt = (n) => (n == null ? "?" : `$${Number(n).toFixed(2)}`);

async function main() {
  await checkRenderKey();
  await checkOpenRouter(env.OPENROUTER_API_KEY, ".env.local");
  await checkResend(env.RESEND_API_KEY, ".env.local");

  if (!LOCAL_ONLY && env.RENDER_API_KEY) {
    for (const [name, id] of Object.entries(SERVICES)) {
      let vars;
      try {
        vars = await renderEnv(id);
      } catch (err) {
        record("(service env)", `render:${name}`, false, err.message);
        continue;
      }
      await checkOpenRouter(vars.OPENROUTER_API_KEY, `render:${name}`);
      if (vars.RESEND_API_KEY) await checkResend(vars.RESEND_API_KEY, `render:${name}`);
      if (vars.SMTP_USER && vars.SMTP_PASSWORD) {
        // The mailbox password. The poller authenticates to IMAP with
        // SMTP_USER and SMTP_PASSWORD -- there is no IMAP_USER, and
        // setting one does nothing.
        const r = await imapLogin({
          host: vars.IMAP_HOST || "imap.purelymail.com",
          port: vars.IMAP_PORT || 993,
          user: vars.SMTP_USER,
          password: vars.SMTP_PASSWORD,
        });
        record("SMTP_PASSWORD (mailbox)", `render:${name}`, r.ok, r.detail, vars.SMTP_PASSWORD);
      }
    }
  }

  const width = Math.max(...results.map((r) => r.name.length));
  console.log();
  for (const r of results) {
    console.log(
      `${r.ok ? "OK  " : "FAIL"}  ${r.name.padEnd(width)}  ${r.where.padEnd(18)}  ` +
        `${r.fingerprint}  ${r.detail}`,
    );
  }

  // The same credential in two places is one rotation, not two -- and
  // forgetting that is how half a rotation ships.
  const shared = new Map();
  for (const r of results) {
    if (r.fingerprint === "-") continue;
    shared.set(r.fingerprint, [...(shared.get(r.fingerprint) ?? []), `${r.name} @ ${r.where}`]);
  }
  for (const [, places] of shared) {
    if (places.length > 1) console.log(`\nSHARED: one value, ${places.length} places -> ${places.join(" | ")}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} working.`);
  if (failed.length) process.exitCode = 1;
}

main();
