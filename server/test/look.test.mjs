import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serve } from '../server.mjs';

// The tools for looking at a page: a picture of it, and the CSS the browser computed for an element.
const executablePath = process.env.BROWSER_MCP_TEST_CHROME;
test('screenshot and computed_styles: the window, one element, and what names it', { skip: !executablePath, timeout: 90000 }, async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'dev-browser-test-'));
  const fixture = createServer((req, res) => res.end('<!doctype html><title>Look</title><style>body{margin:0}h1{font-size:32px;color:rgb(255,0,0);margin:10px 20px}button{width:120px;height:40px}</style><main><h1>Heading</h1><button>Save</button><button>Cancel</button></main>'));
  let context, service, client;
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${fixture.address().port}/`;
    context = await chromium.launchPersistentContext(path.join(temp, 'chrome'), { executablePath, headless: true, args: ['--remote-debugging-port=0'], viewport: { width: 800, height: 600 } });
    const [cdpPort] = (await fs.readFile(path.join(temp, 'chrome/DevToolsActivePort'), 'utf8')).split('\n');
    service = await serve({ port: 0, cdp: `http://127.0.0.1:${cdpPort}`, stateFile: path.join(temp, 'state.json'), viewport: { width: 1280, height: 720 } });
    client = new Client({ name: 'look-client', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${service.server.address().port}/mcp`)));
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    const ok = async (name, args) => { const r = await call(name, args); assert(!r.isError, JSON.stringify(r)); return r; };

    const { run, tab } = (await ok('session_start', { url, tagUrls: false })).structuredContent;
    const at = { run, tab };
    const png = r => Buffer.from(r.content.find(c => c.type === 'image').data, 'base64');
    const size = buffer => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) });   // a PNG's IHDR

    // the window: a PNG, with the window's size beside it
    const whole = await ok('screenshot', at);
    assert.equal(whole.content[0].mimeType, 'image/png');
    assert.equal(png(whole).subarray(1, 4).toString(), 'PNG');
    assert.equal(whole.structuredContent.of, 'window');
    assert.deepEqual(whole.structuredContent.window, size(png(whole)));
    assert.deepEqual(whole.structuredContent.window, { width: 1280, height: 720 });   // the viewport the service was given

    // one element, by selector: the picture is the element's box
    const heading = await ok('screenshot', { ...at, selector: 'h1' });
    assert(size(png(heading)).height < size(png(whole)).height);
    assert.equal(heading.structuredContent.of, 'h1');

    // one element, by a ref of the latest capture, which the picture leaves valid
    const capture = (await ok('capture', at)).structuredContent;
    const ref = capture.yaml.match(/button "Save" \[ref=([^\]]+)\]/)[1];
    const save = await ok('screenshot', { ...at, captureId: capture.captureId, ref });
    assert.deepEqual(size(png(save)), { width: 120, height: 40 });
    await ok('click', { ...at, captureId: capture.captureId, ref });

    // the computed CSS and the box, by default and narrowed
    const styles = (await ok('computed_styles', { ...at, selector: 'h1' })).structuredContent;
    assert.equal(styles.styles['font-size'], '32px');
    assert.equal(styles.styles.color, 'rgb(255, 0, 0)');
    assert.deepEqual({ x: styles.box.x, y: styles.box.y }, { x: 20, y: 10 });
    const narrowed = (await ok('computed_styles', { ...at, selector: 'h1', properties: ['margin-left'] })).structuredContent;
    assert.deepEqual(narrowed.styles, { 'margin-left': '20px' });

    // an element has to be one element, and has to be named one way
    assert((await call('screenshot', { ...at, selector: 'button' })).isError);
    assert((await call('computed_styles', at)).isError);
    assert((await call('screenshot', { ...at, ref })).isError);
  } finally {
    await client?.close().catch(() => {});
    await service?.close().catch(() => {});
    await context?.close().catch(() => {});
    await new Promise(resolve => fixture.close(resolve));
    await fs.rm(temp, { recursive: true, force: true });
  }
});
