/** Behaviour with concurrent requests and on slow, split and dropped connections, against a scripted PLC. */

import assert from "node:assert/strict";
import { once } from "node:events";
import * as net from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { SocketReader } from "../src/connection.js";
import {
  Area,
  Client,
  type ClientOptions,
  Parameter,
  Partner,
  PartnerStatus,
  PPITransport,
  S7ProtocolError,
  Server,
  SrvArea,
} from "../src/index.js";
import { buildCotpDt, buildTpkt } from "../src/iso.js";

class Peer {
  readonly reader: SocketReader;
  constructor(readonly socket: net.Socket) {
    this.reader = new SocketReader(socket);
  }
  async read(): Promise<Buffer> {
    const head = await this.reader.readExact(4, 5);
    return this.reader.readExact(head.readUInt16BE(2) - 4, 5);
  }
  /** The next S7 PDU. */
  async request(): Promise<Buffer> {
    return (await this.read()).subarray(3);
  }
  send(pdu: Buffer, last = true): void {
    const dt = buildCotpDt(pdu);
    if (!last) dt[2] = 0;
    this.socket.write(buildTpkt(dt));
  }
  /** Answer the connection request and the setup, granting PARALLEL requests at once. */
  async handshake(parallel = 1): Promise<void> {
    await this.read();
    this.socket.write(buildTpkt(Buffer.from([6, 0xd0, 0, 1, 0, 1, 0])));
    const setup = await this.request();
    const head = [0x32, 3, 0, 0, setup[4], setup[5], 0, 8, 0, 0, 0, 0];
    this.send(Buffer.from([...head, 0xf0, 0, 0, parallel, 0, parallel, 0, 240]));
  }
}

const readReply = (request: Buffer, ...bytes: number[]): Buffer =>
  Buffer.from([
    ...[0x32, 3, 0, 0, request[4], request[5], 0, 2, 0, 4 + bytes.length, 0, 0, 4, 1],
    ...[0xff, 4, 0, bytes.length * 8, ...bytes],
  ]);

/** Connect a client to a PLC that runs one of SCRIPTS per connection, then run BODY. */
async function withPlc(
  scripts: ((peer: Peer) => Promise<void>)[],
  body: (client: Client, port: number) => Promise<void>,
  options: ClientOptions = {},
): Promise<void> {
  const listener = net.createServer();
  const failures: unknown[] = [];
  let next = 0;
  listener.on("connection", (socket) => {
    const script = scripts[next++];
    if (script === undefined) return socket.destroy();
    script(new Peer(socket)).catch((e) => failures.push(e));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as net.AddressInfo).port;
  const client = new Client({ retryDelay: 0.01, ...options });
  client.setParam(Parameter.RecvTimeout, 1000);
  try {
    await client.connect("127.0.0.1", 0, 1, port);
    await body(client, port);
    assert.deepEqual(failures, []);
  } finally {
    await client.disconnect();
    listener.close();
  }
}

async function withServer(body: (server: Server) => Promise<void>): Promise<void> {
  const server = new Server();
  server.host = "127.0.0.1";
  server.registerArea(SrvArea.DB, 1, Buffer.from(Array.from({ length: 200 }, (_, i) => i)));
  await server.start(0);
  try {
    await body(server);
  } finally {
    await server.stop();
  }
}

test("requests made at the same time each get their own reply", async () => {
  await withServer(async (server) => {
    const operations: string[] = [];
    const client = new Client({ heartbeatInterval: 0.001, onOperation: (name) => operations.push(name) });
    client.setParam(Parameter.RecvTimeout, 1000);
    await client.connect("127.0.0.1", 0, 1, server.port);
    const values = await Promise.all(Array.from({ length: 200 }, (_, i) => client.dbRead(1, i, 1)));
    assert.deepEqual(
      values.map((v) => v[0]),
      Array.from({ length: 200 }, (_, i) => i),
    );
    assert.equal(operations.length, 200);
    await client.disconnect();
  });
});

test("a split reply is put together", async () => {
  await withPlc(
    [
      async (peer) => {
        await peer.handshake();
        const reply = readReply(await peer.request(), 1, 2, 3, 4);
        peer.send(reply.subarray(0, 15), false);
        peer.send(reply.subarray(15));
      },
    ],
    async (client) => assert.deepEqual([...(await client.dbRead(1, 0, 4))], [1, 2, 3, 4]),
  );
});

test("requests that lose the connection together reconnect once", async () => {
  let reconnects = 0;
  await withPlc(
    [
      async (peer) => {
        await peer.handshake();
        await peer.request();
        peer.socket.destroy();
      },
      async (peer) => {
        await peer.handshake();
        for (let i = 0; i < 3; i++) {
          const request = await peer.request();
          peer.send(readReply(request, request[request.length - 1] >> 3));
        }
      },
    ],
    async (client) => {
      const values = await Promise.all([client.dbRead(1, 5, 1), client.dbRead(1, 6, 1), client.dbRead(1, 7, 1)]);
      assert.deepEqual(
        values.map((v) => v[0]),
        [5, 6, 7],
      );
      assert.equal(reconnects, 1);
    },
    { autoReconnect: true, onReconnect: () => reconnects++ },
  );
});

test("disconnect ends a request without reconnecting", async () => {
  let reconnects = 0;
  await withPlc(
    [
      async (peer) => {
        await peer.handshake();
        await peer.request();
      },
      (peer) => peer.handshake(),
    ],
    async (client) => {
      const read = assert.rejects(client.dbRead(1, 0, 1));
      await new Promise((r) => setTimeout(r, 50));
      await client.disconnect();
      await read;
      assert.equal(client.getConnected(), false);
      assert.equal(reconnects, 0);
    },
    { autoReconnect: true, onReconnect: () => reconnects++ },
  );
});

test("connecting again closes the open connection", async () => {
  const closed: Promise<unknown>[] = [];
  const script = async (peer: Peer): Promise<void> => {
    closed.push(once(peer.socket, "close"));
    await peer.handshake();
  };
  await withPlc([script, script], async (client, port) => {
    await client.connect("127.0.0.1", 0, 1, port);
    await closed[0];
    assert.equal(client.getConnected(), true);
  });
});

test("a long read has as many requests in flight as the PLC granted", async () => {
  const chunk = 240 - 18;
  await withPlc(
    [
      async (peer) => {
        await peer.handshake(4);
        for (let batch = 0; batch < 2; batch++) {
          const requests: Buffer[] = [];
          for (let i = 0; i < 4; i++) requests.push(await peer.request());
          assert.equal(await peer.reader.waitData(0.02), false, "more than four requests at once");
          for (const r of requests.reverse()) {
            const count = r.readUInt16BE(16);
            const start = r.readUIntBE(21, 3) / 8;
            const reply = Buffer.concat([readReply(r), Buffer.alloc(count, start / chunk + 1)]);
            reply.writeUInt16BE(count + 4, 8);
            reply.writeUInt16BE(count * 8, 16);
            peer.send(reply);
          }
        }
      },
    ],
    async (client) => {
      const data = await client.dbRead(1, 0, 8 * chunk);
      assert.deepEqual(data, Buffer.concat(Array.from({ length: 8 }, (_, i) => Buffer.alloc(chunk, i + 1))));
    },
  );
});

test("an error reply in a parallel read leaves no replies behind", async () => {
  await withPlc(
    [
      async (peer) => {
        await peer.handshake(2);
        const requests = [await peer.request(), await peer.request()];
        for (const r of requests) peer.send(Buffer.from([0x32, 3, 0, 0, r[4], r[5], 0, 0, 0, 0, 0x81, 4]));
        peer.send(readReply(await peer.request(), 9));
      },
    ],
    async (client) => {
      const items = [1, 2, 3, 4].map((dbNumber) => ({ area: Area.DB, dbNumber, start: 0, size: 100 }));
      await assert.rejects(client.readMultiVars(items), (e) => e instanceof S7ProtocolError && e.errorCode === 0x8104);
      assert.equal(await client.connection?.dataAvailable(0.1), false);
      assert.deepEqual([...(await client.dbRead(1, 0, 1))], [9]);
    },
  );
});

test("a rack or slot out of range is refused", async () => {
  const client = new Client();
  await assert.rejects(client.connect("127.0.0.1", 8, 0, 1), RangeError);
  await assert.rejects(client.connect("127.0.0.1", 0, 32, 1), RangeError);
});

test("a connection error names its cause", async () => {
  await assert.rejects(new Client().connect("127.0.0.1", 0, 1, 1), (e: Error) => {
    assert.equal((e.cause as NodeJS.ErrnoException).code, "ECONNREFUSED");
    return true;
  });
});

async function withPartners(body: (passive: Partner, active: Partner) => Promise<void>): Promise<void> {
  const passive = new Partner(false);
  passive.port = 0;
  await passive.startTo("127.0.0.1", "", 0x0100, 0x0102);
  const active = new Partner(true);
  active.port = passive.port;
  try {
    await active.startTo("", "127.0.0.1", 0x0100, 0x0102);
    assert.equal(await passive.waitConnected(2), true);
    await body(passive, active);
  } finally {
    await active.stop();
    await passive.stop();
  }
}

test("a partner can receive after an earlier receive found nothing", async () => {
  await withPartners(async (passive, active) => {
    assert.equal(await passive.bRecv(0.05), 1);
    assert.equal(passive.getStatus(), PartnerStatus.CONNECTED);
    active.setSendData(Buffer.from("hello"));
    const [received] = await Promise.all([passive.bRecv(2), active.bSend()]);
    assert.equal(received, 0);
    assert.equal(passive.getRecvData()?.toString(), "hello");
  });
});

test("a background receive ends when the peer closes the connection", async () => {
  await withPartners(async (passive, active) => {
    assert.equal(passive.asBRecv(), 0);
    await active.stop();
    assert.equal(await passive.waitAsBRecvCompletion(5000), -1);
    assert.equal(passive.getStatus(), PartnerStatus.RUNNING);
  });
});

test("a closed PPI transport stops listening to its stream", () => {
  const stream = new PassThrough();
  const before = stream.listenerCount("data");
  const transport = new PPITransport(stream);
  transport.open();
  transport.close();
  assert.equal(stream.listenerCount("data"), before);
});

test("a reply that trickles in times out and closes the socket", async () => {
  let closed: Promise<unknown> | undefined;
  await withPlc(
    [
      async (peer) => {
        await peer.handshake();
        await peer.request();
        closed = once(peer.socket, "close");
        peer.socket.on("error", () => {});
        // Empty data units that never end the reply, each within the timeout.
        const timer = setInterval(() => peer.send(Buffer.alloc(0), false), 100);
        await closed;
        clearInterval(timer);
      },
    ],
    async (client) => {
      const start = Date.now();
      await assert.rejects(client.dbRead(1, 0, 4), /timeout|timed out/i);
      assert.ok(Date.now() - start < 3000);
      await closed;
    },
  );
});
