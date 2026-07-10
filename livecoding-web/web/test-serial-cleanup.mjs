// Focused resource-lifecycle checks for ReplClient.open()/close().

const { ReplClient } = await import("./src/serial.js");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// If getWriter() succeeds but getReader() fails, open() must release the
// writer and close the already-open port before rethrowing the original error.
{
  const writable = new WritableStream();
  let closes = 0;
  const port = {
    writable,
    readable: {
      getReader() {
        throw new Error("reader unavailable");
      },
    },
    async open() {},
    async setSignals() {},
    async close() {
      closes += 1;
      assert(!writable.locked, "port closed while its writer was still locked");
    },
  };

  const client = new ReplClient(port);
  await client.open().then(
    () => assert(false, "open unexpectedly succeeded without a reader"),
    (err) => assert(err.message === "reader unavailable", "open replaced its original error"),
  );
  assert(closes === 1, "a partially opened port was not closed exactly once");
  assert(!writable.locked, "a partially acquired writer lock leaked");
}

// close() can arrive while the browser is still opening the port. It must
// wait for that uncancellable acquisition and then release the resources it
// created, rather than taking an early empty snapshot and leaking them.
{
  const readable = new ReadableStream();
  const writable = new WritableStream();
  let finishOpen;
  let closes = 0;
  const port = {
    readable,
    writable,
    open() {
      return new Promise((resolve) => (finishOpen = resolve));
    },
    async setSignals() {},
    async close() {
      closes += 1;
      assert(!readable.locked && !writable.locked, "close-during-open leaked a stream lock");
    },
  };

  const client = new ReplClient(port);
  const opening = client.open();
  const closing = client.close();
  finishOpen();
  await Promise.all([opening, closing]);
  assert(closes === 1, "close-during-open did not close the port exactly once");
}

// Reader and writer lock release are independent. A broken reader lock must
// not prevent the writer lock from being released before port.close().
{
  const writable = new WritableStream();
  let finishRead;
  let closes = 0;
  const reader = {
    read() {
      return new Promise((resolve) => (finishRead = resolve));
    },
    async cancel() {
      finishRead({ done: true });
    },
    releaseLock() {
      throw new Error("broken reader release");
    },
  };
  const port = {
    writable,
    readable: { getReader: () => reader },
    async open() {},
    async setSignals() {},
    async close() {
      closes += 1;
      assert(!writable.locked, "reader release failure left the writer locked");
    },
  };

  const client = new ReplClient(port);
  await client.open();
  await client.close();
  await client.close(); // close is idempotent
  assert(closes === 1, "idempotent close closed the port more than once");
}

console.log("PASS: ReplClient releases partial and independent serial resources");
