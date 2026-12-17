// Disposable real HTTP fixture. No agent host, live DB, schema or endpoint mocks.
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';

export const home = mkdtempSync(join(tmpdir(), 'harness-t117-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('./web-authenticated.ts');
export const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'tester', kind: 'human', position: 'principal' });
h.hire({ handle: 'sam', kind: 'human' });
export const me = h.staff('tester').id;
function png(color: number[]) {
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, checksum]);
  };
  const width = 900, height = 560, header = Buffer.alloc(13), pixels = Buffer.alloc((width * 3 + 1) * height);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++)
    pixels[y * (width * 3 + 1) + 1 + x * 3 + c] = Math.min(255, color[c] + (Math.floor(x / 150) % 2) * 28 + (Math.floor(y / 140) % 2) * 18);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
export const blue = { name: 'Blue study.png', bytes: png([35, 88, 164]) },
  green = { name: 'Green study.png', bytes: png([35, 125, 95]) };
export const multi = h.openConversation({ by: me, members: ['sam'], title: 'Image ordering and older history' });
for (let i = 1; i <= 405; i++) h.post(multi, me, `Message ${i}`, false,
  i === 1 ? [{ ...blue, name: 'Oldest blue.png' }] : i === 206 ? [blue, green] : i === 405 ? [{ ...green, name: 'Newest green.png' }] : []);
// Duplicate reference is a separate occurrence; escaped-looking name must remain plain text.
h.post(multi, me, '[image A-2: Duplicate <script>.png]\n[image A-999999: Missing image.png]');
export const single = h.openConversation({ by: me, members: ['sam'], title: 'One image', message: 'Single image', images: [blue] });
export const empty = h.openConversation({ by: me, members: ['sam'], title: 'No images', message: 'Text only' });
export const sparse = h.openConversation({ by: me, members: ['sam'], title: 'Text-only history pages' });
for (let i = 1; i <= 605; i++) h.post(sparse, me, `Sparse ${i}`, false, i === 1 || i === 605 ? [blue] : []);
const decision = h.askDecision({ by: h.staff('sam').id, to: 'tester', working_on: 'Checking image viewer in decision side-chat', why_yours: 'Fixture reviewer', situation: 'Disposable fixture only', question: 'Which image?', options: ['Blue', 'Green'] });
export const sideConversation = Number(decision.side_chat.slice(2));
h.post(sideConversation, me, 'Side-chat images', false, [blue, green]);
const { createServer } = await import('node:net');
const reservation = createServer();
await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
const availablePort = (reservation.address() as import('node:net').AddressInfo).port;
await new Promise<void>(resolve => reservation.close(() => resolve()));
export const port = Number(process.env.T117_PORT || availablePort);
export const web = startWeb(h, { me: 'tester', port });
export const base = web.url;
mkdirSync(join(home, 'evidence'), { recursive: true });
