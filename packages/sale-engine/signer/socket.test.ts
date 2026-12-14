// SPDX-License-Identifier: Apache-2.0

// The signer socket against malformed requests: every line that is not a request object with a usable id gets a
// "params" answer (or "json" when it does not parse), and the signer keeps serving on that and on new connections.
// Every server, client socket and child process is closed when its test ends, failed or not, and every test has a
// timeout, so a failing assertion or a stuck socket ends the test process instead of keeping it open.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Engine } from "./engine.ts";
import type { FeedStore } from "./feed-store.ts";
import { answerLine, MAX_IN_FLIGHT, parseRequest, serve } from "./socket.ts";

/** The caps as the documentation states them, written out so that a changed constant fails a test. */
const MAX_LINE = 16_384;
const MAX_ID_LENGTH = 256;

/** Each test ends within this time if it hangs; the limit only turns a hang into a failure and asserts no speed. */
const TEST_TIMEOUT_MS = 60_000;
/** The whole suite ends within this time. */
const SUITE_TIMEOUT_MS = 600_000;
/** A client that gets no answer fails after this time; a hang guard, not a speed check. */
const ANSWER_TIMEOUT_MS = 20_000;

const dir = mkdtempSync(join(tmpdir(), "sock-hostile-"));
let n = 0;

const NOT_OBJECT = "A request is a JSON object, not an array, a string, a number, true, false or null.";
const BAD_ID = "The id must be a string, a finite number or null.";

type Answer = { id: unknown; ok: boolean; code?: string; error?: string; result?: unknown };

/** What one test opened, closed when the test ends. */
type Opened = { servers: Server[]; sockets: Socket[]; children: ChildProcess[] };

async function closeAll(opened: Opened): Promise<void> {
  for (const socket of opened.sockets) socket.destroy();
  for (const child of opened.children)
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    }
  await Promise.all(
    opened.servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const socket of accepted.get(server) ?? []) socket.destroy();
          server.close(() => resolve());
        }),
    ),
  );
}

/** Sends the lines on one connection and resolves with the first count answers (rejects after ANSWER_TIMEOUT_MS). */
function exchange(opened: Opened, path: string, lines: (string | Buffer)[], count: number): Promise<Answer[]> {
  return new Promise((resolve, reject) => {
    const answers: Answer[] = [];
    let buffer = "";
    const socket = connect(path, () => {
      for (const line of lines) socket.write(line);
    });
    opened.sockets.push(socket);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer within ${ANSWER_TIMEOUT_MS} ms, got ${JSON.stringify(answers)}`));
    }, ANSWER_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf("\n")) >= 0) {
        answers.push(JSON.parse(buffer.slice(0, i)) as Answer);
        buffer = buffer.slice(i + 1);
      }
      if (answers.length >= count) {
        clearTimeout(timer);
        socket.destroy();
        resolve(answers.slice(0, count));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      if (answers.length < count) reject(new Error("the connection closed, got " + JSON.stringify(answers)));
    });
  });
}

let commitmentDelay = 0;
const engine = {
  status: () => ({ halted: null }),
  operatorStatus: () => ({ tip: null }),
  commitment: async (txid: string) => {
    await new Promise((resolve) => setTimeout(resolve, commitmentDelay));
    if (txid === "b".repeat(64)) return { big: 1n }; // an answer JSON cannot write
    if (txid === "c".repeat(64))
      // a thrown value that throws on every inspection
      throw new Proxy({}, { getPrototypeOf() { throw new Error("trap"); }, get() { throw new Error("trap"); } });
    return { state: "unknown" };
  },
} as unknown as Engine;

/** The connections each test server accepted, destroyed when the server is closed. */
const accepted = new Map<Server, Socket[]>();

async function start(opened: Opened, withEngine: Engine = engine): Promise<string> {
  const path = join(dir, `s${(n += 1)}.sock`);
  const server = serve(path, withEngine, {} as FeedStore, () => undefined, { unsoldAddress: "" });
  const list: Socket[] = [];
  accepted.set(server, list);
  server.on("connection", (socket: Socket) => list.push(socket));
  opened.servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  return path;
}
const STATUS = (id: unknown) => `${JSON.stringify({ id, method: "status" })}\n`;

/** The answer to a valid status request after a hostile line, on the same connection, then on a new one. */
async function stillServes(opened: Opened, path: string, hostile: string | Buffer, expected: Partial<Answer>): Promise<void> {
  const answers = await exchange(opened, path, [hostile, STATUS(7)], 2);
  // The refusal is written at once; a status answer comes one tick later.
  const first = answers.find((a) => a.id === null && !a.ok);
  const second = answers.find((a) => a.id === 7);
  assert.ok(first, "no refusal for " + String(hostile) + ": " + JSON.stringify(answers));
  assert.deepEqual({ id: first.id, ok: first.ok, code: first.code, error: first.error }, { id: null, ok: false, ...expected }, String(hostile));
  assert.deepEqual({ id: second?.id, ok: second?.ok }, { id: 7, ok: true }, "same connection after " + String(hostile));
  const [fresh] = await exchange(opened, path, [STATUS("next")], 1);
  assert.deepEqual({ id: fresh.id, ok: fresh.ok }, { id: "next", ok: true }, "new connection after " + String(hostile));
}

/** A test with its own timeout, so one stuck socket fails that test and ends the process. */
const it = (name: string, fn: () => void | Promise<void>) => test(name, { timeout: TEST_TIMEOUT_MS }, fn);

describe("the signer socket against malformed requests", { timeout: SUITE_TIMEOUT_MS }, () => {
  it("the exact line null no longer stops the signer process", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = join(dir, "child.sock");
      const socketTs = join(import.meta.dirname, "socket.ts");
      const script = `import { serve } from ${JSON.stringify(socketTs)};
    const engine = { status: () => ({ halted: null }), operatorStatus: () => ({ tip: null }) };
    const server = serve(${JSON.stringify(path)}, engine, {}, () => undefined, { unsoldAddress: "" });
    server.once("listening", () => process.stdout.write("listening"));`;
      const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      opened.children.push(child);
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (d) => String(d).includes("listening") && resolve());
        child.once("exit", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
      });
      // The refusal is written at once, the status answer one tick later.
      const answers = await exchange(opened, path, [STATUS(1), "null\n"], 2);
      assert.deepEqual(answers.find((a) => a.id === 1)?.ok, true);
      assert.deepEqual(answers.find((a) => a.id === null), { id: null, ok: false, code: "params", error: NOT_OBJECT });
      const again = (await exchange(opened, path, ["null\n", STATUS(2)], 2))[1];
      assert.deepEqual({ id: again.id, ok: again.ok }, { id: 2, ok: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(child.exitCode, null, "the signer process is still running");
      assert.equal(stderr, "", "nothing was thrown");
    } finally {
      await closeAll(opened);
    }
  });

  it("values that are not request objects get params with id null, and the signer keeps serving", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      for (const line of ["null", "true", "false", "[]", "[{}]", '[{"id":1,"method":"status"}]', "0", "1", "-1.5", "1e400", '"x"', '""', '"null"'])
        await stillServes(opened, path, line + "\n", { code: "params", error: NOT_OBJECT });
    } finally {
      await closeAll(opened);
    }
  });

  it("an id that is not a string, a finite number or null gets params with id null", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const ids = ['{}', '[]', '[1]', '{"id":1}', '{"a":{"b":[[[{"c":1}]]]}}', "true", "false", "1e400", "-1e400"];
      for (const id of ids) await stillServes(opened, path, `{"id":${id},"method":"status"}\n`, { code: "params", error: BAD_ID });
      const deep = "[".repeat(2_000) + "]".repeat(2_000);
      await stillServes(opened, path, `{"id":${deep},"method":"status"}\n`, { code: "params", error: BAD_ID });
      await stillServes(opened, path, '{"method":"status"}\n', { code: "params", error: BAD_ID }); // no id
      await stillServes(opened, path, '{"__proto__":{"id":5},"method":"status"}\n', { code: "params", error: BAD_ID }); // a key, not a prototype
    } finally {
      await closeAll(opened);
    }
  });

  it("usable ids are echoed, the longest allowed one included, and prototype keys are ordinary keys", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const huge = "i".repeat(MAX_ID_LENGTH);
      const lines = [
        STATUS(null),
        STATUS(1e308),
        '{"id":123456789012345678901234567890,"method":"status"}\n',
        STATUS(-0.5),
        STATUS(huge),
        '{"__proto__":null,"id":3,"method":"status"}\n',
        '{"id":4,"method":"status","params":{"__proto__":{"from":3},"constructor":1}}\n',
        '{"id":"constructor","method":"constructor"}\n',
        '{"id":"p","method":"__proto__"}\n',
      ];
      const answers: Answer[] = [];
      for (const line of lines) answers.push(...(await exchange(opened, path, [line], 1)));
      assert.deepEqual(answers.map((a) => [a.id, a.ok, a.code ?? null]), [
        [null, true, null],
        [1e308, true, null],
        [JSON.parse("123456789012345678901234567890") as number, true, null],
        [-0.5, true, null],
        [huge, true, null],
        [3, true, null],
        [4, true, null],
        ["constructor", false, "method"],
        ["p", false, "method"],
      ]);
    } finally {
      await closeAll(opened);
    }
  });

  it("a line that does not parse, invalid UTF-8 included, gets json", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      await stillServes(opened, path, "{nope\n", { code: "json", error: "Send one JSON object per line." });
      await stillServes(opened, path, Buffer.from([0xff, 0xfe, 0x7b, 0xc3, 0x0a]), { code: "json", error: "Send one JSON object per line." });
    } finally {
      await closeAll(opened);
    }
  });

  // The line cap counts bytes of the UTF-8 text, newline not included. The same line is built from one-, two- and
  // three-byte characters: for the last two the character count stays under the cap while the byte count does not.
  const UNITS = [["x", 1], ["é", 2], ["€", 3]] as const;
  const BASE = '{"id":1,"method":"status","pad":""}';
  /** A valid request of exactly `bytes` bytes, padded with `unit` (and one "x" when the rest is not a multiple). */
  function lineOfBytes(bytes: number, unit: string, width: number): string {
    const rest = bytes - Buffer.byteLength(BASE);
    const pad = unit.repeat(Math.floor(rest / width)) + "x".repeat(rest % width);
    const line = BASE.replace('"pad":""', `"pad":"${pad}"`);
    assert.equal(Buffer.byteLength(line), bytes);
    return line;
  }

  /** Writes the chunks 30 ms apart and reports whether the server closed the connection, and what it sent first. */
  function watch(opened: Opened, path: string, chunks: (string | Buffer)[]): Promise<{ closed: boolean; received: string }> {
    return new Promise((resolve) => {
      let received = "";
      const socket = connect(path, async () => {
        for (const chunk of chunks) {
          socket.write(chunk);
          await new Promise((r) => setTimeout(r, 30));
        }
      });
      opened.sockets.push(socket);
      socket.setEncoding("utf8");
      socket.on("data", (d: string) => (received += d));
      socket.on("error", () => undefined);
      socket.once("close", () => resolve({ closed: true, received }));
      // an answer ends the wait too: the connection is open and the line was served
      socket.on("data", () => received.includes("\n") && resolve({ closed: false, received }));
      setTimeout(() => resolve({ closed: false, received }), ANSWER_TIMEOUT_MS).unref();
    });
  }

  /** The connection is closed without an answer, and another connection is still served. */
  async function closesOnly(opened: Opened, path: string, chunks: (string | Buffer)[], what: string): Promise<void> {
    const seen = await watch(opened, path, chunks);
    assert.equal(seen.closed, true, `${what}: the connection stays open`);
    assert.equal(seen.received, "", `${what}: the line was answered`);
    const [fresh] = await exchange(opened, path, [STATUS("other")], 1);
    assert.deepEqual({ id: fresh.id, ok: fresh.ok }, { id: "other", ok: true }, `${what}: another connection is not served`);
  }

  it("a complete line of exactly MAX_LINE bytes is answered, in one write or in pieces", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      for (const [unit, width] of UNITS) {
        const line = lineOfBytes(MAX_LINE, unit, width);
        const [whole] = await exchange(opened, path, [line + "\n"], 1);
        assert.deepEqual({ id: whole.id, ok: whole.ok }, { id: 1, ok: true }, `${unit}: one write`);
        const half = Math.floor(line.length / 2);
        const seen = await watch(opened, path, [line.slice(0, half), line.slice(half), "\n"]);
        assert.equal(seen.closed, false, `${unit}: in pieces`);
        assert.match(seen.received, /"id":1,"ok":true/, `${unit}: in pieces`);
      }
    } finally {
      await closeAll(opened);
    }
  });

  it("a complete line of MAX_LINE + 1 bytes closes only its own connection, whole or in pieces", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      for (const [unit, width] of UNITS) {
        const line = lineOfBytes(MAX_LINE + 1, unit, width);
        if (width > 1) assert.ok(line.length < MAX_LINE, "fewer characters than the cap, more bytes");
        await closesOnly(opened, path, [line + "\n"], `${unit} in one write`);
        const half = Math.floor(line.length / 2);
        await closesOnly(opened, path, [line.slice(0, half), line.slice(half), "\n"], `${unit} in pieces`);
      }
      // far over the cap, in one read
      await closesOnly(opened, path, [lineOfBytes(MAX_LINE * 3, "x", 1) + "\n"], "three times the cap");
    } finally {
      await closeAll(opened);
    }
  });

  it("an unfinished line is closed once it is over MAX_LINE bytes, and not before", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      for (const [unit, width] of UNITS) {
        await closesOnly(opened, path, [lineOfBytes(MAX_LINE + 1, unit, width)], `${unit} tail`);
        // an unfinished line of exactly MAX_LINE bytes is kept, and answered once its newline arrives
        const exact = await watch(opened, path, [lineOfBytes(MAX_LINE, unit, width), "\n"]);
        assert.equal(exact.closed, false, `${unit}: a tail of exactly MAX_LINE bytes is kept`);
        assert.match(exact.received, /"id":1,"ok":true/, `${unit}: a tail of exactly MAX_LINE bytes is answered`);
      }
    } finally {
      await closeAll(opened);
    }
  });

  it("a line that is a lot over the cap in a chunk with valid lines closes only its connection", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const over = lineOfBytes(MAX_LINE + 1, "é", 2);
      const seen = await watch(opened, path, [over + "\n" + STATUS(5)]);
      assert.equal(seen.closed, true);
      assert.doesNotMatch(seen.received, /"id":5/, "nothing after the overlong line is handled");
      const [fresh] = await exchange(opened, path, [STATUS("other")], 1);
      assert.equal(fresh.ok, true);
    } finally {
      await closeAll(opened);
    }
  });

  it("an overlong line destroys its connection: nothing after it is handled, in the same chunk or later", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      // An engine that counts its calls, so a request that ran but whose answer was lost is still seen.
      let calls = 0;
      const counting = {
        status: () => {
          calls += 1;
          return { halted: null };
        },
        operatorStatus: () => ({ tip: null }),
      } as unknown as Engine;
      const path = await start(opened, counting);
      const over = lineOfBytes(MAX_LINE + 1, "x", 1) + "\n";
      const scenarios: [string, string[]][] = [
        ["same chunk", [over + STATUS(2)]],
        ["later write", [over, STATUS(2)]],
      ];
      for (const [what, chunks] of scenarios) {
        calls = 0;
        const server = opened.servers[opened.servers.length - 1];
        const before = (accepted.get(server) ?? []).length;
        let received = "";
        // allowHalfOpen: the client keeps its write side open after the server ends its own, so a later write still
        // reaches a server that only half-closed the connection.
        const socket = connect({ path, allowHalfOpen: true });
        opened.sockets.push(socket);
        socket.setEncoding("utf8");
        socket.on("data", (d: string) => (received += d));
        socket.on("error", () => undefined);
        await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
        // destroy() drops the connection: the client sees it closed. end() only ends the server's write side: the
        // client sees the end of its read side and can still write. Either event ends this wait.
        const clientSawEnd = new Promise<void>((resolve) => {
          socket.once("end", () => resolve());
          socket.once("close", () => resolve());
        });
        for (const chunk of chunks) socket.write(chunk);
        await clientSawEnd;
        const mine = (accepted.get(server) ?? []).slice(before);
        assert.equal(mine.length, 1, what + ": one server-side connection");
        const serverSide = mine[0];
        // One more valid request on the same connection. If the server only half-closed, it reads and runs it, and
        // the read shows on the server side. If the connection was destroyed, the server side is closed and reads
        // nothing more. The wait ends on one of those two events, never on a timer.
        const outcome = new Promise<"read" | "closed">((resolve) => {
          if (serverSide.destroyed) resolve("closed");
          serverSide.once("data", () => resolve("read"));
          serverSide.once("close", () => resolve("closed"));
        });
        if (!socket.destroyed) socket.write(STATUS(3));
        const seen = await outcome;
        // A request on a new connection is answered only after everything the server already read was handled.
        const [fresh] = await exchange(opened, path, [STATUS("other")], 1);
        assert.equal(fresh.ok, true, what + ": another connection is served");
        assert.equal(seen, "closed", what + ": the server side read the later request instead of being closed");
        assert.equal(calls, 1, what + ": the engine was called " + calls + " time(s); only the other connection's request may run");
        assert.equal(serverSide.destroyed, true, what + ": the server side of the connection is destroyed");
        assert.equal(serverSide.readable, false, what + ": the server side no longer reads");
        assert.equal(socket.destroyed, true, what + ": the client sees the connection closed");
        assert.equal(received, "", what + ": nothing was answered on that connection");
      }
    } finally {
      await closeAll(opened);
    }
  });

  it("an unfinished line over MAX_LINE bytes destroys its connection: nothing sent after it is read", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const server = opened.servers[opened.servers.length - 1];
      const before = (accepted.get(server) ?? []).length;
      let received = "";
      // allowHalfOpen: the client keeps its write side open after the server ends its own, so later writes still
      // reach a server that only half-closed the connection.
      const socket = connect({ path, allowHalfOpen: true });
      opened.sockets.push(socket);
      socket.setEncoding("utf8");
      socket.on("data", (d: string) => (received += d));
      socket.on("error", () => undefined);
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      const clientSawEnd = new Promise<void>((resolve) => {
        socket.once("end", () => resolve());
        socket.once("close", () => resolve());
      });
      // An unfinished line, with no newline, one byte over the limit: the unfinished-line check closes it.
      socket.write(lineOfBytes(MAX_LINE + 1, "x", 1));
      await clientSawEnd;
      const mine = (accepted.get(server) ?? []).slice(before);
      assert.equal(mine.length, 1, "one server-side connection");
      const serverSide = mine[0];
      // Counting hook on the server side, installed once the client was told the connection ended: it counts every
      // byte the server reads from then on. destroy() closes both sides and stops reading; end() only ends the
      // server's write side, and the server keeps reading what the client still writes.
      let reads = 0;
      let bytes = 0;
      serverSide.on("data", (d: string | Buffer) => {
        reads += 1;
        bytes += typeof d === "string" ? Buffer.byteLength(d) : d.length;
      });
      const bytesBefore = serverSide.bytesRead;
      // A newline-free client keeps sending. If the server only half-closed, it reads these bytes, and the read shows
      // on the server side. If the connection was destroyed, the server side is closed and reads nothing more. The
      // wait ends on one of those two events, never on a timer.
      const outcome = new Promise<"read" | "closed">((resolve) => {
        if (serverSide.destroyed) resolve("closed");
        serverSide.once("data", () => resolve("read"));
        serverSide.once("close", () => resolve("closed"));
      });
      if (!socket.destroyed) socket.write("y".repeat(MAX_LINE));
      const seen = await outcome;
      // A request on a new connection is answered only after everything the server already read was handled.
      const [fresh] = await exchange(opened, path, [STATUS("other")], 1);
      assert.equal(fresh.ok, true, "another connection is served");
      assert.equal(seen, "closed", "the server side read data sent after the unfinished line instead of being closed");
      assert.equal(reads, 0, "the server side read " + reads + " time(s) after the unfinished line");
      assert.equal(bytes, 0, "the server side accepted " + bytes + " byte(s) after the unfinished line");
      assert.equal(serverSide.bytesRead, bytesBefore, "the server side's byte count grew after the unfinished line");
      assert.equal(serverSide.destroyed, true, "the server side of the connection is destroyed");
      assert.equal(serverSide.readable, false, "the server side no longer reads");
      assert.equal(socket.destroyed, true, "the client sees the connection closed");
      assert.equal(received, "", "nothing was answered on that connection");
    } finally {
      await closeAll(opened);
    }
  });

  it("a string id of up to MAX_ID_LENGTH characters is echoed, a longer one is refused with params and id null", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const LONG = `The id must be at most ${MAX_ID_LENGTH} characters.`;
      for (const unit of ["i", "é", "€"]) {
        const ok = unit.repeat(MAX_ID_LENGTH);
        const [echoed] = await exchange(opened, path, [STATUS(ok)], 1);
        assert.deepEqual({ id: echoed.id, ok: echoed.ok }, { id: ok, ok: true }, `${unit} x ${MAX_ID_LENGTH}`);
        await stillServes(opened, path, STATUS(unit.repeat(MAX_ID_LENGTH + 1)), { code: "params", error: LONG });
      }
      await stillServes(opened, path, STATUS("i".repeat(10_000)), { code: "params", error: LONG });
      assert.equal(parseRequest(STATUS("i".repeat(MAX_ID_LENGTH))).ok, true);
      assert.deepEqual(parseRequest(STATUS("i".repeat(MAX_ID_LENGTH + 1))), { ok: false, id: null, code: "params", error: LONG });
    } finally {
      await closeAll(opened);
    }
  });

  it("a hostile line while the connection is busy gets params; a valid one gets busy with its id", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      commitmentDelay = 300;
      const slow = (id: number) => `${JSON.stringify({ id, method: "commitment", params: { txid: "a".repeat(64) } })}\n`;
      const lines = [...Array.from({ length: MAX_IN_FLIGHT }, (_, i) => slow(i)), "null\n", '{"id":[],"method":"status"}\n', STATUS("late")];
      const answers = await exchange(opened, path, lines, lines.length);
      commitmentDelay = 0;
      const byOrder = answers.slice(0, 3).map((a) => [a.id, a.code]);
      assert.deepEqual(byOrder, [[null, "params"], [null, "params"], ["late", "busy"]]);
      assert.deepEqual(answers.slice(3).map((a) => a.ok), Array(MAX_IN_FLIGHT).fill(true));
      await stillServes(opened, path, "null\n", { code: "params", error: NOT_OBJECT });
    } finally {
      commitmentDelay = 0;
      await closeAll(opened);
    }
  });

  it("an answer that cannot be written and a hostile thrown value both get internal with the id", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      const ask = (id: string, txid: string) => `${JSON.stringify({ id, method: "commitment", params: { txid } })}\n`;
      const answers = await exchange(opened, path, [ask("big", "b".repeat(64)), ask("proxy", "c".repeat(64))], 2);
      assert.deepEqual(answers.map((a) => [a.id, a.ok, a.code]).sort(), [["big", false, "internal"], ["proxy", false, "internal"]]);
      assert.deepEqual(JSON.parse(answerLine("x", { ok: true, result: { n: 1n } })), {
        id: "x", ok: false, code: "internal", error: "The signer could not handle this request.",
      });
      const [fresh] = await exchange(opened, path, [STATUS(1)], 1);
      assert.equal(fresh.ok, true);
    } finally {
      await closeAll(opened);
    }
  });

  it("a client that leaves before its answer does not stop the signer", async () => {
    const opened: Opened = { servers: [], sockets: [], children: [] };
    try {
      const path = await start(opened);
      commitmentDelay = 100;
      for (let i = 0; i < 5; i += 1)
        await new Promise<void>((resolve, reject) => {
          const socket = connect(path, () => {
            socket.end(`${JSON.stringify({ id: i, method: "commitment", params: { txid: "a".repeat(64) } })}\nnull\n`);
            resolve();
          });
          opened.sockets.push(socket);
          socket.on("error", reject);
        });
      await new Promise((resolve) => setTimeout(resolve, 400));
      commitmentDelay = 0;
      const [fresh] = await exchange(opened, path, [STATUS(1)], 1);
      assert.equal(fresh.ok, true);
    } finally {
      commitmentDelay = 0;
      await closeAll(opened);
    }
  });

  it("parseRequest refuses every shape before any property is read", () => {
    assert.deepEqual(parseRequest("null"), { ok: false, id: null, code: "params", error: NOT_OBJECT });
    assert.deepEqual(parseRequest("[1]"), { ok: false, id: null, code: "params", error: NOT_OBJECT });
    assert.deepEqual(parseRequest('{"id":{}}'), { ok: false, id: null, code: "params", error: BAD_ID });
    assert.deepEqual(parseRequest("{"), { ok: false, id: null, code: "json", error: "Send one JSON object per line." });
    const ok = parseRequest('{"id":"a","method":"status"}');
    assert.equal(ok.ok, true);
    assert.equal(ok.id, "a");
  });
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
