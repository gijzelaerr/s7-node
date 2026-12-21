// The server emulator for integration/snap7_compat.py: prints "PORT n" and serves until standard input closes, with
// the areas the native Snap7 client checks. Run `npm run build` first.
import { Server } from "../../dist/src/server/server.js";
import { SrvArea } from "../../dist/src/types.js";

const server = new Server();
server.registerArea(SrvArea.DB, 1, Buffer.from(Array.from({ length: 2048 }, (_, i) => i & 0xff)));
server.registerArea(SrvArea.DB, 2, Buffer.alloc(64));
server.registerArea(SrvArea.DB, 3, Buffer.alloc(16));
server.registerArea(SrvArea.PE, 0, Buffer.alloc(64));
server.registerArea(SrvArea.PA, 0, Buffer.alloc(64));
server.registerArea(SrvArea.MK, 0, Buffer.alloc(256));
server.registerArea(SrvArea.TM, 0, Buffer.alloc(128));
server.registerArea(SrvArea.CT, 0, Buffer.alloc(128));
await server.start(0);
process.stdout.write(`PORT ${server.port}\n`);
process.stdin.resume();
await new Promise((resolve) => process.stdin.on("end", resolve));
await server.stop();
