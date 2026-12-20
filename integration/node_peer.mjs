// The Node side of integration/interop.py. Run `npm run build` first.
//
//   node integration/node_peer.mjs server             serve the areas of integration/emulator.py
//   node integration/node_peer.mjs partner-passive    listen for a partner on a free port
//   node integration/node_peer.mjs partner-active N   connect to a partner listening on port N
//
// Each prints "PORT <n>" (the partners print their port and, once connected, "CONNECTED"), then
// follows commands on standard input, one per line, and answers each with one line:
//   bsend HEX / usend HEX[,HEX...]   send, answer "ok"
//   brecv                            receive, answer "count rid HEX[,HEX...]"
//   quit

import { createInterface } from "node:readline";
import { Partner } from "../dist/src/partner/partner.js";
import { Server } from "../dist/src/server/server.js";
import { SrvArea } from "../dist/src/types.js";

const [mode, arg] = process.argv.slice(2);
const say = (line) => process.stdout.write(`${line}\n`);

async function serve() {
  const server = new Server();
  server.registerArea(SrvArea.DB, 1, Buffer.from(Array.from({ length: 1024 }, (_, i) => i & 0xff)));
  server.registerArea(SrvArea.DB, 2, Buffer.alloc(65536));
  server.registerArea(SrvArea.DB, 3, Buffer.alloc(100));
  for (const area of [SrvArea.PE, SrvArea.PA, SrvArea.MK, SrvArea.TM, SrvArea.CT])
    server.registerArea(area, 0, Buffer.alloc(100));
  await server.start(0);
  say(`PORT ${server.port}`);
  for await (const line of createInterface({ input: process.stdin })) if (line === "quit") break;
  await server.stop();
}

async function partner(active) {
  const p = new Partner(active);
  if (active) {
    p.port = Number(arg);
    await p.startTo("127.0.0.1", "127.0.0.1", 0x1001, 0x1002);
    say(`PORT ${p.port}`);
  } else {
    p.port = 0;
    await p.startTo("127.0.0.1", "", 0x1002, 0x1001);
    say(`PORT ${p.port}`);
    if (!(await p.waitConnected(30))) throw new Error("no partner connected");
  }
  say("CONNECTED");
  for await (const line of createInterface({ input: process.stdin })) {
    const [cmd, data] = line.split(" ");
    if (cmd === "quit") break;
    if (cmd === "bsend") {
      p.rId = 0x1234;
      p.setSendData(Buffer.from(data, "hex"));
      await p.bSend();
      say("ok");
    } else if (cmd === "usend") {
      const items = data.split(",").map((x) => Buffer.from(x, "hex"));
      p.setUSendData(...items);
      await p.uSend(items.length);
      say("ok");
    } else if (cmd === "brecv") {
      const rc = await p.bRecv(10);
      if (rc !== 0) say(`error ${rc}`);
      else {
        const [d1, d2, d3, d4, count] = p.getURecvData();
        say(
          `${count} ${p.getRecvRId()} ${[d1, d2, d3, d4]
            .filter((x) => x !== undefined)
            .map((x) => x.toString("hex"))
            .join(",")}`,
        );
      }
    }
  }
  await p.stop();
}

if (mode === "server") await serve();
else if (mode === "partner-passive") await partner(false);
else if (mode === "partner-active") await partner(true);
else throw new Error(`unknown mode ${mode}`);
// Standard input stays open after "quit".
process.exit(0);
