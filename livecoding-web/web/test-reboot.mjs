// Headless smoke-test for the post-flash HARD reset (machine.reset()).
// Drives ReplClient over the mock port through a flash-like sequence, then
// rebootFirmware(), and asserts the mock actually received "machine.reset()"
// and dropped the connection (as a real hard reset drops the USB CDC).
//
//   node test-reboot.mjs      -> prints PASS / FAIL, exits non-zero on failure

globalThis.location = { search: "?mockserial=1" };

const { ReplClient } = await import("./src/serial.js");
const { createMockPort } = await import("./src/mockserial.js");

// Wrap the mock's writable stream to record every byte the client sends, so we
// can assert on the exact reboot command without reaching into mock internals.
function spyPort() {
  const port = createMockPort();
  const sent = [];
  const realWritable = port.writable;
  const writer = realWritable.getWriter();
  port.writable = new WritableStream({
    async write(chunk) {
      sent.push(...chunk);
      await writer.write(chunk);
    },
  });
  port._sentText = () => new TextDecoder().decode(Uint8Array.from(sent));
  return port;
}

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
};

const port = spyPort();
const client = new ReplClient(port);
await client.open();

// A realistic prelude: stop the scheduler and enter raw REPL, exactly as the
// flash flow does before it hands off to the reboot. (The mock only fakes the
// scan/flash scripts, not arbitrary Python, so we don't exec here.)
await client.interrupt();
await client.enterRaw();

// The change under test.
await client.rebootFirmware();

const text = port._sentText();
assert(
  text.includes("machine.reset()"),
  `rebootFirmware did not send a hard reset; sent: ${JSON.stringify(text)}`,
);
assert(
  !text.includes("\x04") || text.lastIndexOf("machine.reset()") > text.lastIndexOf("\x04"),
  "rebootFirmware still used a ctrl-D soft reset after the reset command",
);
assert(
  client.dead !== null,
  "hard reset did not drop the connection (client.dead still null)",
);

await client.close();
console.log("PASS: rebootFirmware issues machine.reset() and the port disconnects");
