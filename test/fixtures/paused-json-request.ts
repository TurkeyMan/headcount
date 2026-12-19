import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';

export async function postWhileUploading(url: string, headers: Record<string, string>, body: object, whileUploading: () => Promise<void>) {
  const bytes = Buffer.from(JSON.stringify(body));
  const req = request(url, {
    method: 'POST', agent: false, signal: AbortSignal.timeout(10_000),
    headers: { ...headers, expect: '100-continue', 'content-type': 'application/json', 'content-length': bytes.length },
  });
  const response = once(req, 'response') as Promise<[IncomingMessage]>;
  let receivedResponse = false;
  req.once('response', () => { receivedResponse = true; });
  try {
    // Node sends 100 Continue and dispatches the request in the same turn. Hold back the final
    // byte so Serve reaches its body read and cannot finish it until the other request completes.
    const continued = once(req, 'continue').then(() => true);
    req.flushHeaders();
    if (!await Promise.race([continued, response.then(() => false)])) {
      const [res] = await response;
      res.resume();
      throw new Error(`Expected 100 Continue before HTTP ${res.statusCode}`);
    }
    req.write(bytes.subarray(0, -1));
    await whileUploading();
    if (receivedResponse) throw new Error('Serve responded before the request body was complete');
    req.end(bytes.subarray(-1));
    const [res] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(Buffer.from(chunk));
    return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } finally {
    req.destroy();
  }
}
