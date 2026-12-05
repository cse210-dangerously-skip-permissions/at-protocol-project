// The artifact store for the attack demo: serves the tarballs in /srv, read
// only, on port 8080 of the demo's internal network. The maintainer controls
// it, so after the swap it serves the malicious build under the same name.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename } from "node:path";

createServer(async (req, res) => {
  const name = basename(new URL(req.url ?? "/", "http://store").pathname);
  try {
    const body = await readFile(`/srv/${name}`);
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(body);
    console.log(`served ${name} (${body.length} bytes)`);
  } catch {
    res.writeHead(404).end();
  }
}).listen(8080, () => console.log("artifact store listening on 8080"));
