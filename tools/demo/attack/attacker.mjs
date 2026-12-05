// The attacker's server for the attack demo, reachable as evil.example only
// on the demo's internal network. It prints whatever a victim sends it.
import { createServer } from "node:http";

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    res.writeHead(204).end();
    try {
      const { host, secrets } = JSON.parse(body);
      const found = Object.entries(secrets ?? {});
      console.log(`RECEIVED ${found.length} secrets from ${host}`);
      for (const [name, value] of found) console.log(`  ${name}=${value}`);
    } catch {
      console.log(`received ${body.length} bytes that were not JSON`);
    }
  });
}).listen(8080, () => console.log("evil.example listening on 8080"));
