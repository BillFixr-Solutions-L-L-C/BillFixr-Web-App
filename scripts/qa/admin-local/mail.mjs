// Fake Resend: records what the web app would have emailed, sends nothing.
import http from "node:http"; import { appendFileSync, writeFileSync } from "node:fs"; const f = process.argv[2]; writeFileSync(f, "");
http.createServer(async (q, s) => { const c = []; for await (const x of q) c.push(x); try { const b = JSON.parse(Buffer.concat(c)); for (const m of [b].flat()) appendFileSync(f, JSON.stringify({ to: m.to, subject: m.subject }) + "\n"); } catch {} s.writeHead(200, { "content-type": "application/json" }); s.end('{"id":"local"}'); }).listen(8802, "127.0.0.1");
