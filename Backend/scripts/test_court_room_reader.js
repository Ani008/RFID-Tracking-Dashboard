/**
 * Court-room "room mode" test. Needs NO hardware and NO MongoDB:
 *   - two fake readers (real TCP sockets speaking the real reader protocol)
 *   - a fake in-memory File collection
 * The real adapter (reader-agent/real-adapter.js) runs against them.
 *
 * Time is shortened: the "60 minutes" is 0.03 minutes (1.8 s) here.
 *
 * Run:   node scripts/test_court_room_reader.js
 * Noisy adapter logs:   VERBOSE=1 node scripts/test_court_room_reader.js
 */
import net from 'net';
import assert from 'assert';
import path from 'path';
import { pathToFileURL } from 'url';

import File from '../models/File.js';
import { resolveLocation } from '../services/movementService.js';
import { normalizeRfidTag } from '../utils/rfidHelper.js';
import { checksum, SOI_RESP, CID1, RTN } from '../reader-agent/protocol.js';

const EXIT_MIN = 0.03; // 1.8 s stands in for 60 min
const EXIT_MS = EXIT_MIN * 60000;

const say = console.log.bind(console);
if (!process.env.VERBOSE) console.log = () => {}; // hide the adapter's banners

// ---- fake database ---------------------------------------------------------
const files = new Map(); // normalized tag -> { rfidTag, currentLocation }
const setFile = (tag, currentLocation) => files.set(tag, { rfidTag: tag, currentLocation });
File.findOne = ({ rfidTag }) => ({ select: async () => files.get(rfidTag) ?? null });
File.find = ({ currentLocation }) => ({
  select: async () => [...files.values()].filter((f) => f.currentLocation === currentLocation),
});

// ---- what the dashboard would record --------------------------------------
const events = [];
const t0 = Date.now();
async function onTagBatch(batch) {
  const location = resolveLocation(batch.gateId, batch.direction);
  let matchedCount = 0;
  for (const epc of batch.epcs) {
    const f = files.get(normalizeRfidTag(epc));
    if (f) {
      f.currentLocation = location;
      matchedCount++;
    }
    events.push({ at: Date.now() - t0, gate: batch.gateId, dir: batch.direction, tag: normalizeRfidTag(epc) });
  }
  return { matchedCount, unknownCount: batch.epcs.length - matchedCount };
}

// ---- fake reader -----------------------------------------------------------
function tagFrame(epcHex) {
  const info = Buffer.concat([Buffer.from([1, 0x30, 0x00]), Buffer.from(epcHex, 'hex'), Buffer.from([0x40])]);
  const body = Buffer.concat([Buffer.from([SOI_RESP, 0xff, 0xff, CID1.READ_UII, RTN.AUTO_SEND, info.length]), info]);
  return Buffer.concat([body, Buffer.from([checksum(body)])]);
}

function fakeReader() {
  const reader = { socket: null, readers: new Map() };
  reader.server = net.createServer((s) => {
    reader.socket = s;
    s.on('data', () => {}); // ignore the adapter's commands
    s.on('error', () => {});
  });
  reader.listen = () => new Promise((res) => reader.server.listen(0, '127.0.0.1', () => res(reader.server.address().port)));
  reader.read = (epc) => reader.socket?.write(tagFrame(epc));
  /** Keep reading a tag every 100 ms (like an antenna covering a whole room). */
  reader.startReading = (epc) => reader.readers.set(epc, setInterval(() => reader.read(epc), 100));
  reader.stopReading = (epc) => {
    clearInterval(reader.readers.get(epc));
    reader.readers.delete(epc);
  };
  reader.stopAll = () => [...reader.readers.keys()].forEach(reader.stopReading);
  return reader;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${what}`);
}
// Events recorded since `mark`, as "GATE:DIR:last-2-chars-of-tag". `only` keeps just one file's events.
const since = (mark, only) =>
  events
    .slice(mark)
    .filter((e) => !only || e.tag === only)
    .map((e) => `${e.gate.replace('_DOOR', '')}:${e.dir}:${e.tag.slice(-2)}`);

// ---- start the real adapter --------------------------------------------------
process.env.READER_MODE = 'real';
const adapterFile = process.argv[2]
  ? pathToFileURL(path.resolve(process.cwd(), process.argv[2])).href
  : new URL('../reader-agent/real-adapter.js', import.meta.url).href;
const { initRealAdapter } = await import(adapterFile);

const shelf = fakeReader();
const court = fakeReader();
const shelfPort = await shelf.listen();
const courtPort = await court.listen();
// Same shape as the real RFID_READERS from the field (151 = shelf, 152 = court), plus the new setting.
process.env.RFID_READERS = JSON.stringify([
  { id: 'shelf-door-reader', gateId: 'SHELF_ROOM_DOOR', transport: 'tcp', host: '127.0.0.1', port: shelfPort, antennaMap: { 1: 'IN' } },
  { id: 'court-door-reader', gateId: 'COURT_ROOM_DOOR', transport: 'tcp', host: '127.0.0.1', port: courtPort, antennaMap: { 1: 'IN' }, roomExitAfterMinutes: EXIT_MIN },
]);

const A = '0000000000000000000000A1';
const B = '0000000000000000000000B2';
const C = '0000000000000000000000C3';
const D = '0000000000000000000000D4';
const E = '0000000000000000000000E5';
const S = '0000000000000000000000F6';

let adapter = initRealAdapter(null, onTagBatch);
await waitFor(() => shelf.socket && court.socket, 3000, 'both fake readers to connect');
await sleep(300); // let the startup job finish
let failures = 0;
async function scenario(name, fn) {
  const mark = events.length;
  try {
    await fn(mark);
    say(`  PASS  ${name}`);
  } catch (err) {
    failures++;
    say(`  FAIL  ${name}\n        ${err.message}\n        events: ${JSON.stringify(since(mark))}`);
  }
}

say('\nCourt room "room mode" (1.8 s here = 60 min in real life)\n');

await scenario('1. file flickers (read, gap, read, gap...) -> only ONE IN, never OUT', async (mark) => {
  setFile(A, 'IN_TRANSIT');
  for (let i = 0; i < 3; i++) {
    court.startReading(A);
    await sleep(600);
    court.stopReading(A);
    await sleep(700); // silent gap, shorter than the 60 min rule
  }
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:IN:A1']);
  assert.strictEqual(files.get(A).currentLocation, 'COURT_ROOM');
});

await scenario('2. file stays unseen past the limit -> ONE OUT, and only one', async (mark) => {
  await waitFor(() => files.get(A).currentLocation === 'IN_TRANSIT', EXIT_MS + 2500, 'OUT after the limit');
  await sleep(1500); // keep watching: must not repeat
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:OUT:A1']);
});

await scenario('3. same file comes back later -> IN again (once)', async (mark) => {
  court.startReading(A);
  await sleep(1200);
  court.stopReading(A);
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:IN:A1']);
});

await scenario('4. file reached the shelf room first -> court door must NOT overwrite it with OUT', async (mark) => {
  setFile(B, 'IN_TRANSIT');
  court.startReading(B);
  await sleep(500);
  court.stopReading(B);
  files.get(B).currentLocation = 'SHELF_ROOM'; // what the shelf door does when it sees B
  await sleep(EXIT_MS + 1500);
  assert.deepStrictEqual(since(mark, B), ['COURT_ROOM:IN:B2']); // (file A timing out meanwhile is expected, ignored here)
  assert.strictEqual(files.get(B).currentLocation, 'SHELF_ROOM');
});

await scenario('5. reader offline longer than the limit -> NOT treated as "file left"', async (mark) => {
  setFile(E, 'IN_TRANSIT');
  court.read(E);
  await sleep(300);
  court.socket.destroy(); // cable pulled; adapter retries after 3 s (longer than the limit)
  await sleep(2600);
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:IN:E5'], 'no OUT while the reader was offline');
  assert.strictEqual(files.get(E).currentLocation, 'COURT_ROOM');
  await waitFor(() => since(mark).length === 2, 6000, 'OUT after reconnect + a full unseen period');
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:IN:E5', 'COURT_ROOM:OUT:E5']);
});

await scenario('6. shelf door still works as before (one OUT for a file leaving, no repeats)', async (mark) => {
  setFile(S, 'SHELF_ROOM');
  shelf.startReading(S);
  await sleep(1200);
  shelf.stopReading(S);
  assert.deepStrictEqual(since(mark), ['SHELF_ROOM:OUT:F6']);
});

// ---- server restart -----------------------------------------------------------
adapter.close();
court.stopAll();
await sleep(500);
await scenario('7. server restarts: file already in court + still read -> no event; file that left meanwhile -> OUT', async (mark) => {
  setFile(C, 'COURT_ROOM'); // still in the room
  setFile(D, 'COURT_ROOM'); // left while the server was down
  adapter = initRealAdapter(null, onTagBatch);
  await waitFor(() => court.socket && !court.socket.destroyed, 4000, 'court reader to reconnect');
  await sleep(300);
  court.startReading(C);
  await sleep(EXIT_MS + 2500);
  court.stopAll();
  assert.deepStrictEqual(since(mark), ['COURT_ROOM:OUT:D4']);
  assert.strictEqual(files.get(C).currentLocation, 'COURT_ROOM');
});

adapter.close();
say(failures ? `\n${failures} scenario(s) FAILED\n` : '\nAll scenarios passed\n');
process.exit(failures ? 1 : 0);
