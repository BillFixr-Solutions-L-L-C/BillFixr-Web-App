import { pathToFileURL } from "node:url"; import { createRequire } from "node:module"; import { readFileSync, mkdirSync } from "node:fs";
export const [, , root, dir, SURL, SKEY] = process.argv; export const W = JSON.parse(readFileSync(dir + "/world.json")); export const B = "http://localhost:3100";
export const db = createRequire(root + "/package.json")("@supabase/supabase-js").createClient(SURL, SKEY, { auth: { persistSession: false } });
const m = await import(pathToFileURL(root + "/scripts/qa/.out/pw/node_modules/playwright/index.js").href); export const { chromium } = m.default ?? m;
export let bad = 0, good = 0; export const ck = (n, ok, d = "") => { ok ? good++ : bad++; if (!ok || process.env.V) console.log(ok ? "PASS" : "FAIL", n, d); };
export const row = async (t, id, c = "*") => (await db.from(t).select(c).eq("id", id).maybeSingle()).data;
export const until = async (f, ms = 25000) => { const e = Date.now() + ms; let v; do { v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 400)); } while (Date.now() < e); return v; };
export async function login(b, email) { const c = await b.newContext({ viewport: { width: 1440, height: 1000 } }); const p = await c.newPage(); p.setDefaultTimeout(30000); await p.goto(B + "/login", { waitUntil: "networkidle", timeout: 90000 }); await p.waitForTimeout(800); await p.fill('input[type="email"]', email); await p.fill('input[type="password"]', W.PASS); await p.click('button[type="submit"]'); await p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60000 }); return { c, p }; }
export const shot = (p, n) => { mkdirSync(dir + "/shots", { recursive: true }); return p.screenshot({ path: `${dir}/shots/${n}.png`, fullPage: true }); };
export const done = (t) => console.log(`== ${t}: ${good} passed, ${bad} failed`);
