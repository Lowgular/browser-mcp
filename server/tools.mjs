import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { taggedUrl } from './browser.mjs';
import { settled } from './hosts.mjs';

const identifier = z.string().regex(/^[a-f0-9]{16}$/);
const RUN = { run: identifier.describe('Browser session ID from session_start; share this to resume a task.') };
const TAB = { ...RUN, tab: identifier.describe('Tab ID belonging to this run, from session_start, tab_open or tab_list.') };
const REF = { ...TAB, treeId: identifier.describe('ID of the latest accessibility tree read of this tab.'), ref: z.string().regex(/^[a-z]?\d*e\d+$/).describe('Element ref from that tree.') };
const timeout = z.number().int().min(1).max(60).default(15);

export function createServer(state) {
  const server = new McpServer({ name: 'browser-mcp', version: '0.2.0' }, {
    instructions: 'Generic browser tools. Start a session or resume a listed run; every page operation names its run and tab. Read the accessibility tree of the page or of a part of it, then use its refs with its treeId. Reading it again, or any action, invalidates old refs. Sessions outlive clients. Close only sessions/tabs you own or were asked to close. All sessions share the browser login profile; run IDs separate tabs, not cookies or permissions.',
  });
  const tool = (name, description, inputSchema, handler, readOnly = false) => {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly } }, async input => {
      try {
        const result = await handler(input);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message ?? String(error) }] };
      }
    });
  };
  tool('session_start', 'Start a named browser session with one new tab. Persists until explicitly closed, independent of the calling agent. HTTP URLs get a run query parameter by default; disable tagUrls for sites that cannot accept it.', {
    name: z.string().max(200).optional(), url: z.string().default('about:blank'), tagUrls: z.boolean().default(true),
  }, input => state.start(input));
  tool('session_list', 'List shared sessions, their names and tab IDs so another task or harness can resume a run.', {}, async () => ({ sessions: Object.entries(state.sessions).map(([run, s]) => ({ run, name: s.name, createdAt: s.createdAt, tagUrls: s.tagUrls, tabs: Object.keys(s.tabs) })) }), true);
  tool('session_close', 'Close all tabs owned by this session and remove its record. Does not close other sessions or the browser.', RUN, ({ run }) => state.lock(run, () => state.close(run)));
  tool('tab_open', 'Add a tab to an existing session, optionally navigating to an HTTP(S) URL.', { ...RUN, url: z.string().default('about:blank') }, ({ run, url }) => state.lock(run, () => state.addTab(run, url)));
  tool('tab_list', 'List the tabs of one session and their current URLs, titles and availability.', RUN, ({ run }) => state.lock(run, () => state.listTabs(run)), true);
  tool('tab_close', 'Close one tab owned by this session. Never closes an unrelated tab.', TAB, ({ run, tab }) => state.lock(run, () => state.closeTab(run, tab)));
  tool('page_info', 'Read the current URL and title of a session tab.', TAB, ({ run, tab }) => state.withTab(run, tab, async page => ({ run, tab, url: page.url(), title: await page.title() })), true);
  tool('navigate', 'Navigate this tab to an HTTP(S) URL or about:blank; a relative address is resolved by the service\u2019s before-navigation hook, when one is set. Invalidates refs. Session URL tagging is applied.', { ...TAB, url: z.string() }, ({ run, tab, url }) => state.withTab(run, tab, async page => {
    const address = taggedUrl(await state.resolve(url, run), run, state.session(run).tagUrls);
    state.captures.delete(tab);
    await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await settled(page);
    await state.hook('afterNavigation', { page, url: page.url() });
    await state.tag(run, page);
    return { run, tab, url: page.url(), title: await page.title() };
  }));
  // What a reading tool reads: one element of the page, named by a type and a value — or, named no way, the
  // tool's own default. accessibility_tree, screenshot and computed_styles all take it.
  //   selector   a CSS (or Playwright) selector
  //   text       the element with this text
  //   role       the element with this ARIA role, and optionally this accessible name (name)
  //   section    the section under the heading with this text, optionally of this level (level)
  //   ref        an element of the latest accessibility tree, with its treeId (screenshot, computed_styles)
  // A text, a name or a heading is matched whole as written; written /between slashes/ it is a regular expression.
  const TYPES = ['selector', 'text', 'role', 'section'];
  const target = types => ({
    type: z.enum(types).optional().describe(`How value names the element: ${types.join(', ')}. Omit both for the tool's default.`),
    value: z.string().min(1).optional().describe('What type says: a CSS selector; the element’s text; an ARIA role such as button or dialog; the text of the heading over a section' + (types.includes('ref') ? '; a ref of the latest accessibility tree' : '') + '. A text or a heading is matched whole as written; written /between slashes/, with flags after if needed, it is a regular expression: /^Save/i.'),
    name: z.string().min(1).optional().describe('With type role: the accessible name, matched whole as written or as a /regular expression/.'),
    level: z.number().int().min(1).max(6).optional().describe('With type section: the heading’s level.'),
    ...(types.includes('ref') ? { treeId: identifier.optional().describe('With type ref: the ID of the accessibility tree the ref is from.') } : {}),
  });
  const TARGET = target(TYPES), TARGET_OR_REF = target([...TYPES, 'ref']);
  // matcher(text): a string written /pattern/flags as that regular expression; any other string as itself, matched whole.
  const matcher = text => {
    const written = /^\/(.+)\/([dgimsuvy]*)$/s.exec(text);
    if (!written) return text;
    try { return new RegExp(written[1], written[2]); } catch (error) { throw new Error(`${text} is not a valid regular expression: ${error.message}`); }
  };
  // withTarget(input, page, work): work(locator) on the element the input names, or work(null) when it names none.
  const withTarget = async (input, page, work) => {
    const { type, value, name, level, treeId } = input;
    if (!type !== !value) throw new Error('type and value go together: give both to name an element, or neither.');
    if (name !== undefined && type !== 'role') throw new Error('name narrows a role: it needs type role.');
    if (level !== undefined && type !== 'section') throw new Error('level narrows a section: it needs type section.');
    if (!!treeId !== (type === 'ref')) throw new Error('treeId goes with type ref, and type ref needs it.');
    if (!type) return work(null);
    if (type === 'ref') return work(await state.ref(input.run, input.tab, treeId, value));
    if (type === 'selector') return work(page.locator(value));
    if (type === 'text') return work(page.getByText(matcher(value), { exact: true }));
    if (type === 'role') return work(page.getByRole(value, name === undefined ? {} : { name: matcher(name), exact: true }));
    // section: the heading, then the block it heads
    const target = page.getByRole('heading', { name: matcher(value), exact: true, ...(level ? { level } : {}) });
    if (await target.count() !== 1) throw new Error(`Expected exactly one heading; ${await target.count()} matched. Give its level, or read the page first.`);
    const marker = 'data-browser-mcp-' + randomBytes(8).toString('hex');
    await target.evaluate((h, marker) => {
        let element = h.closest('section, article, [role=region]');
        if (!element) {
          element = h;
          const level = Number(h.getAttribute('aria-level') ?? h.tagName.slice(1)) || 6;
          while (element.parentElement && !['BODY', 'MAIN'].includes(element.parentElement.tagName)) {
            const parent = element.parentElement;
            const peers = [...parent.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')].filter(other => other !== h && other.getClientRects().length && Number(other.getAttribute('aria-level') ?? other.tagName.slice(1)) <= level);
            if (peers.length) break;
            element = parent;
          }
        }
        element.setAttribute(marker, '');
      }, marker);
    try { return await work(page.locator(`[${marker}]`)); }
    finally { await page.locator(`[${marker}]`).evaluateAll((els, marker) => els.forEach(el => el.removeAttribute(marker)), marker).catch(() => {}); }
  };
  // one(locator): the locator, when it is exactly one element.
  const one = async locator => {
    const count = await locator.count();
    if (count !== 1) throw new Error(`Expected exactly one element; ${count} matched. Name it more specifically.`);
    return locator;
  };
  const snapshot = input => state.withTab(input.run, input.tab, page => withTarget(input, page, target => state.snapshot(input.run, input.tab, target ?? page.locator('body'))));
  tool('accessibility_tree', 'Read the accessibility tree as YAML, with a ref for each element: of the whole page body, or of one element named by type and value: a selector, a text, a role (with name), or a section by its heading. Returns the treeId that ref actions require. Replaces the tree this tab was read as before.', { ...TAB, ...TARGET }, snapshot, true);
  const act = (action, input, work) => state.withTab(input.run, input.tab, async page => {
    const target = await state.ref(input.run, input.tab, input.treeId, input.ref);
    // An uncertain action must not be repeated using the same snapshot.
    state.captures.delete(input.tab);
    const result = await work(target, page);
    await state.hook('afterAction', { page, action, target });
    await state.tag(input.run, page);
    return { run: input.run, tab: input.tab, url: page.url(), ...result };
  });
  tool('click', 'Click an element from the latest accessibility tree. Invalidates the tree even if the click fails; inspect before retrying uncertain actions.', REF, input => act('click', input, async target => { await target.click({ timeout: 15000 }); return { clicked: input.ref }; }));
  tool('double_click', 'Double-click an element from the latest accessibility tree — e.g. a row, to open it. Invalidates the tree even if it fails; inspect before retrying.', REF, input => act('double_click', input, async target => { await target.dblclick({ timeout: 15000 }); return { doubleClicked: input.ref }; }));
  tool('fill', 'Replace an editable element’s contents with text. Empty text clears it. Requires a freshly read accessibility tree and invalidates refs.', { ...REF, text: z.string().max(100000) }, input => act('fill', input, async target => { await target.fill(input.text, { timeout: 15000 }); return { filled: input.ref }; }));
  tool('type', 'Type text as keyboard events into the referenced editable element, appending at its cursor. Use fill to replace the contents.', { ...REF, text: z.string().max(10000) }, input => act('type', input, async target => { await target.pressSequentially(input.text, { timeout: 15000 }); return { typed: input.ref }; }));
  tool('pick_files', 'Choose files in a file input from the latest accessibility tree: the input itself, or the element that opens its file chooser when clicked, such as an upload button. Replaces any files chosen before. Paths are absolute, on the machine this service runs on. Invalidates the tree even if it fails. Returns the names chosen.', {
    ...REF, files: z.array(z.string().min(1)).min(1).max(20).describe('Absolute paths of the files, on this service\u2019s machine.'),
  }, input => {
    const missing = input.files.filter(file => !path.isAbsolute(file) || !existsSync(file));
    if (missing.length) throw new Error(`No file at ${missing.join(', ')}: give absolute paths on the machine the browser service runs on.`);
    return act('pick_files', input, async (target, page) => {
      if (await target.evaluate(el => el instanceof HTMLInputElement && el.type === 'file')) await target.setInputFiles(input.files, { timeout: 15000 });
      else {
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 15000 }), target.click({ timeout: 15000 })]);
        await chooser.setFiles(input.files);
      }
      return { picked: input.files.map(file => path.basename(file)) };
    });
  });
  tool('press_key', 'Press a key or key chord on the referenced element, e.g. Enter, Escape, ControlOrMeta+A. May submit forms.', { ...REF, key: z.string().min(1).max(100) }, input => act('press_key', input, async target => { await target.press(input.key, { timeout: 15000 }); return { pressed: input.key }; }));
  tool('scroll', 'Scroll the document or a scroll container of the latest accessibility tree by pixels (negative means up). For a container, supply ref and treeId together. Returns the observed scroll position and atBottom; invalidates refs.', {
    ...TAB, amount: z.number().int().min(-5000).max(5000).default(800), ref: REF.ref.optional(), treeId: identifier.optional(),
  }, input => state.withTab(input.run, input.tab, async page => {
    if (!!input.ref !== !!input.treeId) throw new Error('Provide both ref and treeId for container scrolling.');
    const target = input.ref ? await state.ref(input.run, input.tab, input.treeId, input.ref) : page.locator('body');
    state.captures.delete(input.tab);
    const result = await target.evaluate((root, { amount, scoped }) => {
      const candidates = [root, ...root.querySelectorAll('*')];
      const el = candidates.find(e => e.clientHeight > 0 && e.scrollHeight > e.clientHeight + 3 && /auto|scroll/.test(getComputedStyle(e).overflowY)) ?? (scoped ? root : document.scrollingElement);
      el.scrollTop += amount;
      return { top: el.scrollTop, atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 3 };
    }, { amount: input.amount, scoped: !!input.ref });
    return { run: input.run, tab: input.tab, ...result };
  }));
  tool('wait_for_text', 'Wait for exact visible text to appear or disappear, optionally within a selector. Read the accessibility tree again afterward before acting.', { ...TAB, text: z.string().min(1), selector: z.string().optional(), gone: z.boolean().default(false), seconds: timeout }, input => state.withTab(input.run, input.tab, async page => {
    state.captures.delete(input.tab);
    const scope = input.selector ? page.locator(input.selector) : page;
    await scope.getByText(input.text, { exact: true }).first().waitFor({ state: input.gone ? 'hidden' : 'visible', timeout: input.seconds * 1000 });
    return { run: input.run, tab: input.tab, matched: true };
  }), true);
  tool('wait_for_navigation', 'Wait until the tab URL contains the supplied text, or no longer contains it when gone=true. Read the accessibility tree again afterward.', { ...TAB, urlIncludes: z.string().min(1), gone: z.boolean().default(false), seconds: timeout }, input => state.withTab(input.run, input.tab, async page => {
    state.captures.delete(input.tab);
    await page.waitForURL(url => url.href.includes(input.urlIncludes) !== input.gone, { timeout: input.seconds * 1000 });
    return { run: input.run, tab: input.tab, url: page.url() };
  }), true);
  // Looking at a page, as a developer does: a picture of it, and the CSS the browser computed for an element.
  // Both name what they look at as accessibility_tree does, or by a ref of the latest tree, and leave that tree valid.
  server.registerTool('screenshot', {
    description: 'Take a PNG picture of this tab: the visible window, the whole page (fullPage), or one element named by type and value: a selector, a text, a role (with name), a section by its heading, or a ref of the latest accessibility tree (with treeId). Returns the picture and its size. Does not invalidate refs.',
    inputSchema: { ...TAB, ...TARGET_OR_REF, fullPage: z.boolean().default(false) }, annotations: { readOnlyHint: true },
  }, async input => {
    try {
      const { png, ...info } = await state.withTab(input.run, input.tab, page => withTarget(input, page, async target => {
        const png = target ? await (await one(target)).screenshot({ timeout: 15000 }) : await page.screenshot({ fullPage: input.fullPage, timeout: 15000 });
        const window = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        return { png, run: input.run, tab: input.tab, url: page.url(), of: target ? `${input.type}: ${input.value}` : input.fullPage ? 'page' : 'window', window, bytes: png.length };
      }));
      return { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(info) }], structuredContent: info };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message ?? String(error) }] };
    }
  });
  const STYLES = ['display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding', 'border', 'border-radius', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration-line', 'text-transform', 'opacity', 'gap', 'flex-direction', 'justify-content', 'align-items', 'overflow', 'z-index'];
  tool('computed_styles', 'Read the CSS the browser computed for one element and its box in the window: the page body, or an element named by type and value: a selector, a text, a role (with name), a section by its heading, or a ref of the latest accessibility tree (with treeId). properties narrows it to the CSS properties named; by default the ones that describe layout, spacing, type and colour. Does not invalidate refs.', {
    ...TAB, ...TARGET_OR_REF, properties: z.array(z.string().min(1).max(60)).min(1).max(60).optional(),
  }, input => state.withTab(input.run, input.tab, page => withTarget(input, page, async target => {
    const read = await (await one(target ?? page.locator('body'))).evaluate((el, properties) => {
      const computed = getComputedStyle(el), box = el.getBoundingClientRect();
      return { box: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }, styles: Object.fromEntries(properties.map(p => [p, computed.getPropertyValue(p)])) };
    }, input.properties ?? STYLES);
    return { run: input.run, tab: input.tab, of: input.type ? `${input.type}: ${input.value}` : 'body', ...read };
  })), true);
  return server;
}
