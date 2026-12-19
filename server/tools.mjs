import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { taggedUrl } from './browser.mjs';
import { settled } from './hosts.mjs';

const identifier = z.string().regex(/^[a-f0-9]{16}$/);
const refId = z.string().regex(/^[a-z]?\d*e\d+$/);
// What tools take.
const RUN = { run: identifier.describe('The session: the run ID that session_start returned, or one from session_list.') };
const TAB = { ...RUN, tab: identifier.describe('The tab, of that session: a tab ID from session_start, tab_open or tab_list.') };
const REF = {
  ...TAB,
  ref: refId.describe('The element: its ref in the latest accessibility tree of this tab, as written there, e.g. e12 from [ref=e12].'),
  treeId: identifier.describe('The treeId that accessibility_tree returned with that ref. Only the latest tree of the tab is valid.'),
};
const seconds = z.number().int().min(1).max(60).default(15).describe('How long to wait, in seconds, before failing. 1 to 60.');
// What tools return.
const run = identifier.describe('The session.'), tab = identifier.describe('The tab.');
const url = z.string().describe('The tab\u2019s address now.');
const title = z.string().describe('The page\u2019s title now.');
const AT = { run, tab }, ACTED = { run, tab, url };

export function createServer(state) {
  const server = new McpServer({ name: 'browser-mcp', version: '0.2.0' }, {
    instructions: 'Tools that drive one real browser. Start with session_start (or session_list, to resume): it returns a run and a tab, which every other tool takes. To act on a page: read it with accessibility_tree, which gives each element a ref and returns a treeId; pass that ref and treeId to click, fill, type, press_key or pick_files. Any action, navigation, scroll or wait makes the tree stale, so read it again before the next action. To look at a page: screenshot (a picture) and computed_styles (CSS and box); these leave the tree valid. The three reading tools read the whole page unless locator names one element. Sessions outlive the client that started them: close only sessions and tabs you started or were asked to close. All sessions share one browser profile, so they share logins and cookies.',
  });
  // tool(name, { description, input, output, readOnly }, handler): a tool whose arguments are checked strictly — an
  // argument it does not have is an error, never ignored — and whose result is the object its output describes.
  const failed = error => ({ isError: true, content: [{ type: 'text', text: error.message ?? String(error) }] });
  const tool = (name, { description, input = {}, output, readOnly = false, content = () => [] }, handler) => {
    server.registerTool(name, { description, inputSchema: z.strictObject(input), outputSchema: output, annotations: { readOnlyHint: readOnly } }, async args => {
      try {
        const returned = await handler(args);
        const { result, extra } = returned && returned.extra !== undefined ? returned : { result: returned };
        return { content: [...content(extra), { type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) { return failed(error); }
    });
  };
  tool('session_start', {
    description: 'Start a browser session: a named group of tabs, with one new tab to begin with. Call this first; the run and tab it returns are what every other tool takes. The session stays until session_close, also after this client disconnects.',
    input: {
      name: z.string().max(200).optional().describe('A name for the session, to recognise it in session_list, e.g. the task it is for.'),
      url: z.string().default('about:blank').describe('The address to open in the first tab: http(s). Default: an empty tab.'),
      tagUrls: z.boolean().default(true).describe('Add a run=<run ID> query parameter to http(s) addresses this session opens, so its requests can be told apart. Set false for a site that rejects unknown parameters.'),
    },
    output: { run: identifier.describe('The new session\u2019s ID. Pass it as run.'), tab: identifier.describe('Its first tab\u2019s ID. Pass it as tab.'), url },
  }, input => state.start(input));
  tool('session_list', {
    description: 'List every session of this browser service, with its tabs, to find one to resume. Sessions of other clients are listed too.',
    readOnly: true,
    output: { sessions: z.array(z.object({ run, name: z.string().describe('The name it was started with; empty if none.'), createdAt: z.string().describe('When it was started, ISO 8601.'), tagUrls: z.boolean().describe('Whether its addresses get the run parameter.'), tabs: z.array(identifier).describe('Its tab IDs.') })) },
  }, async () => ({ sessions: Object.entries(state.sessions).map(([run, s]) => ({ run, name: s.name, createdAt: s.createdAt, tagUrls: s.tagUrls, tabs: Object.keys(s.tabs) })) }));
  tool('session_close', {
    description: 'Close a session: all of its tabs, and its record. Other sessions and the browser itself are left alone. Not reversible.',
    input: RUN, output: { run, closed: z.number().int().describe('How many tabs were closed.') },
  }, ({ run }) => state.lock(run, () => state.close(run)));
  tool('tab_open', {
    description: 'Open one more tab in a session, to work on a second page without leaving the first.',
    input: { ...RUN, url: z.string().default('about:blank').describe('The address to open: http(s). Default: an empty tab.') },
    output: { run, tab: identifier.describe('The new tab\u2019s ID.'), url },
  }, ({ run, url }) => state.lock(run, () => state.addTab(run, url)));
  tool('tab_list', {
    description: 'List the tabs of one session with their addresses and titles, and whether each is still open in the browser.',
    input: RUN, readOnly: true,
    output: { run, tabs: z.array(z.object({ tab, open: z.boolean().describe('False when the browser no longer has it.'), url: url.optional(), title: title.optional(), error: z.string().optional().describe('Why it is not open.') })) },
  }, ({ run }) => state.lock(run, () => state.listTabs(run)));
  tool('tab_close', {
    description: 'Close one tab of a session. Only a tab of that session can be closed.',
    input: TAB, output: { ...AT, closed: z.literal(true) },
  }, ({ run, tab }) => state.lock(run, () => state.closeTab(run, tab)));
  tool('page_info', {
    description: 'Read a tab\u2019s current address and title, without reading the page. Use it to check where an action led.',
    input: TAB, readOnly: true, output: { ...ACTED, title },
  }, ({ run, tab }) => state.withTab(run, tab, async page => ({ run, tab, url: page.url(), title: await page.title() })));
  tool('navigate', {
    description: 'Open an address in a tab and wait for the page to load. Makes the tab\u2019s accessibility tree stale.',
    input: { ...TAB, url: z.string().describe('The address: http(s), or about:blank. A relative address works only where the service was set up to resolve one.') },
    output: { ...ACTED, title },
  }, ({ run, tab, url }) => state.withTab(run, tab, async page => {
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
    // A text, a name or a heading is matched whole as written; written /between slashes/ it is a regular expression.
  // An element of the latest tree is named apart from these, by ref and treeId, as the acting tools name it.
  const TYPES = ['selector', 'text', 'role', 'section'];
  const TARGET = {
    locator: z.strictObject({
      type: z.enum(TYPES).describe('How value names the element.\n- selector: value is a CSS selector, e.g. ".card", "#save", "main form".\n- text: value is the element\u2019s own text, e.g. "Show 2 more".\n- role: value is an ARIA role, e.g. "button", "dialog", "heading"; add name (its label or text) when several elements have the role.\n- section: value is the text of a heading, e.g. "Details"; the element is the block that heading is the title of, the heading included (its section, article or region, or the heading with what sits under it up to the next heading).'),
      value: z.string().min(1).describe('What type says it is. For type text and section it is matched against the whole text, case-sensitive: "Save" does not match "Save draft". To match otherwise write a regular expression between slashes, with flags after if needed: "/^Save/", "/save/i". Must match exactly one element; more or none is an error.'),
      name: z.string().min(1).optional().describe('Only with type role: the element\u2019s accessible name (a button\u2019s label, a dialog\u2019s title), e.g. type "role", value "button", name "Save". Matched whole, or as a regular expression between slashes, like value.'),
      level: z.number().int().min(1).max(6).optional().describe('Only with type section: the heading\u2019s level, 1 to 6, when two headings have the same text.'),
    }).optional().describe('The one element to read, in place of the whole page: how to find it (type) and what to look for (value). E.g. {"type": "role", "value": "button", "name": "Save"}, {"type": "section", "value": "Details"}, {"type": "selector", "value": ".card"}. Leave it out to read the whole page.'),
  };
  const TARGET_OR_REF = {
    ...TARGET,
    ref: refId.optional().describe('In place of locator: an element\u2019s ref in the latest accessibility tree of this tab, e.g. e12. Give treeId with it.'),
    treeId: identifier.optional().describe('Only with ref: the treeId that accessibility_tree returned with it.'),
  };
  const of = z.string().describe('What was read: the locator as "type: value", "ref: <ref>", or the default it fell back to.');
  const named = input => input.ref ? `ref: ${input.ref}` : input.locator ? `${input.locator.type}: ${input.locator.value}` : null;
  // matcher(text): a string written /pattern/flags as that regular expression; any other string as itself, matched whole.
  const matcher = text => {
    const written = /^\/(.+)\/([dgimsuvy]*)$/s.exec(text);
    if (!written) return text;
    try { return new RegExp(written[1], written[2]); } catch (error) { throw new Error(`${text} is not a valid regular expression: ${error.message}`); }
  };
  // withTarget(input, page, work): work(locator) on the element the input names, or work(null) when it names none.
  const withTarget = async (input, page, work) => {
    const { treeId, ref } = input, { type, value, name, level } = input.locator ?? {};
    if (name !== undefined && type !== 'role') throw new Error('name narrows a role: it needs a locator of type role.');
    if (level !== undefined && type !== 'section') throw new Error('level narrows a section: it needs a locator of type section.');
    if (!ref !== !treeId) throw new Error('ref and treeId go together: give both to name an element of the latest accessibility tree.');
    if (ref && type) throw new Error('Name the element one way: by locator, or by ref and treeId.');
    if (ref) return work(await state.ref(input.run, input.tab, treeId, ref));
    if (!type) return work(null);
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
  tool('accessibility_tree', {
    description: 'Read what is on the page: its accessibility tree as YAML — each element\u2019s role, name and text, nested as on the page, with a [ref=…] on each. This is how to find out what a page contains and to get the refs the acting tools need. Reads the whole page, or with locator only one element and what is inside it, which is shorter. Replaces the tab\u2019s previous tree: refs from before are no longer valid.',
    input: { ...TAB, ...TARGET }, readOnly: true,
    output: { ...AT, treeId: identifier.describe('This tree\u2019s ID. Pass it, with a ref from yaml, to the acting tools.'), yaml: z.string().describe('The tree. A line reads: role "name" [ref=e12]: text.') },
  }, input => state.withTab(input.run, input.tab, page => withTarget(input, page, target => state.snapshot(input.run, input.tab, target ?? page.locator('body')))));
  const act = (action, input, work) => state.withTab(input.run, input.tab, async page => {
    const target = await state.ref(input.run, input.tab, input.treeId, input.ref);
    // An uncertain action must not be repeated using the same snapshot.
    state.captures.delete(input.tab);
    const result = await work(target, page);
    await state.hook('afterAction', { page, action, target });
    await state.tag(input.run, page);
    return { run: input.run, tab: input.tab, url: page.url(), ...result };
  });
  const STALE = ' Makes the tree stale, also when it fails: read the accessibility tree again before the next action, and before retrying; take the ref from the new tree, as an element\'s ref can change.';
  tool('click', {
    description: 'Click an element.' + STALE,
    input: REF, output: { ...ACTED, clicked: refId.describe('The ref that was clicked.') },
  }, input => act('click', input, async target => { await target.click({ timeout: 15000 }); return { clicked: input.ref }; }));
  tool('double_click', {
    description: 'Double-click an element, e.g. a row or a file, to open it.' + STALE,
    input: REF, output: { ...ACTED, doubleClicked: refId.describe('The ref that was double-clicked.') },
  }, input => act('double_click', input, async target => { await target.dblclick({ timeout: 15000 }); return { doubleClicked: input.ref }; }));
  tool('fill', {
    description: 'Set the contents of a text field, replacing what was there. To add to what is there, or when the page must see each key press (autocomplete, a slash command), use type.' + STALE,
    input: { ...REF, text: z.string().max(100000).describe('The new contents. Empty clears the field.') },
    output: { ...ACTED, filled: refId.describe('The ref that was filled.') },
  }, input => act('fill', input, async target => { await target.fill(input.text, { timeout: 15000 }); return { filled: input.ref }; }));
  tool('type', {
    description: 'Type text into a text field key by key, at its cursor, keeping what is there. To replace the contents, use fill. Does not press Enter: use press_key.' + STALE,
    input: { ...REF, text: z.string().max(10000).describe('The text to type.') },
    output: { ...ACTED, typed: refId.describe('The ref that was typed into.') },
  }, input => act('type', input, async target => { await target.pressSequentially(input.text, { timeout: 15000 }); return { typed: input.ref }; }));
  tool('pick_files', {
    description: 'Choose files for an upload. The element is the file input itself, or the button that opens the file chooser. Replaces files chosen there before.' + STALE,
    input: { ...REF, files: z.array(z.string().min(1)).min(1).max(20).describe('Absolute paths of the files, on the machine this service runs on (in Docker: inside its container).') },
    output: { ...ACTED, picked: z.array(z.string()).describe('The names of the files chosen.') },
  }, async input => {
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
  tool('press_key', {
    description: 'Press a key or a chord with the focus on an element, e.g. Enter to submit, Escape to close.' + STALE,
    input: { ...REF, key: z.string().min(1).max(100).describe('A key name, or names joined with +: Enter, Escape, Tab, ArrowDown, a, Shift+Tab, ControlOrMeta+A.') },
    output: { ...ACTED, pressed: z.string().describe('The key that was pressed.') },
  }, input => act('press_key', input, async target => { await target.press(input.key, { timeout: 15000 }); return { pressed: input.key }; }));
  tool('scroll', {
    description: 'Scroll down or up, to bring more of a long page or list into view or to make it load more. Scrolls the page, or with ref and treeId the scrollable area at or inside that element. Makes the tree stale: read the accessibility tree again afterward.',
    input: {
      ...TAB, amount: z.number().int().min(-5000).max(5000).default(800).describe('Pixels to scroll: positive is down, negative is up.'),
      ref: refId.optional().describe('To scroll one area and not the page: its ref in the latest accessibility tree. Give treeId with it.'),
      treeId: identifier.optional().describe('Only with ref: the treeId that accessibility_tree returned with it.'),
    },
    output: { ...AT, top: z.number().describe('How far down it is scrolled now, in pixels.'), atBottom: z.boolean().describe('True when there is nothing further down.') },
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
  tool('wait_for_text', {
    description: 'Wait until a text is visible on the page, or with gone until it no longer is. Use it after an action whose result takes time. Fails when the time runs out. Makes the tree stale: read the accessibility tree again afterward.',
    input: {
      ...TAB, text: z.string().min(1).describe('The text, whole and case-sensitive: the full text of an element, not part of it.'),
      selector: z.string().optional().describe('A CSS selector of the part of the page to look in. Default: all of it.'),
      gone: z.boolean().default(false).describe('True to wait for the text to disappear.'), seconds,
    },
    output: { ...AT, matched: z.literal(true) },
  }, input => state.withTab(input.run, input.tab, async page => {
    state.captures.delete(input.tab);
    const scope = input.selector ? page.locator(input.selector) : page;
    await scope.getByText(input.text, { exact: true }).first().waitFor({ state: input.gone ? 'hidden' : 'visible', timeout: input.seconds * 1000 });
    return { run: input.run, tab: input.tab, matched: true };
  }));
  tool('wait_for_navigation', {
    description: 'Wait until the tab\u2019s address contains a text, or with gone until it no longer does. Use it after an action that leads to another page. Fails when the time runs out. Makes the tree stale: read the accessibility tree again afterward.',
    input: { ...TAB, urlIncludes: z.string().min(1).describe('Part of the address, e.g. "/channels/".'), gone: z.boolean().default(false).describe('True to wait for the address to stop containing it.'), seconds },
    output: ACTED,
  }, input => state.withTab(input.run, input.tab, async page => {
    state.captures.delete(input.tab);
    await page.waitForURL(url => url.href.includes(input.urlIncludes) !== input.gone, { timeout: input.seconds * 1000 });
    return { run: input.run, tab: input.tab, url: page.url() };
  }));
  const STYLES = ['display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding', 'border', 'border-radius', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration-line', 'text-transform', 'opacity', 'gap', 'flex-direction', 'justify-content', 'align-items', 'overflow', 'z-index'];
  // Looking at a page, as a developer does: a picture of it, and the CSS the browser computed for an element.
  // Both name what they look at as accessibility_tree does, or by a ref of the latest tree, and leave that tree valid.
  const size = z.object({ width: z.number().int(), height: z.number().int() });
  tool('screenshot', {
    description: 'Take a picture (PNG) of how the page looks: the visible window by default, the whole scrollable page with fullPage, or one element — named by locator, or by ref and treeId. Use it to check appearance: layout, spacing, colour, what is cut off. To find out what a page contains or to get refs, accessibility_tree is cheaper. Leaves the tree valid.',
    input: { ...TAB, ...TARGET_OR_REF, fullPage: z.boolean().default(false).describe('True for the whole page, also what is scrolled out of view. Can be very tall. Not with an element.') },
    readOnly: true, content: png => [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }],
    output: { ...ACTED, of: of, picture: size.describe('The picture\u2019s size in pixels.'), window: size.describe('The browser window\u2019s size in CSS pixels.'), bytes: z.number().int().describe('The PNG\u2019s size in bytes.') },
  }, input => state.withTab(input.run, input.tab, page => withTarget(input, page, async target => {
    if (target && input.fullPage) throw new Error('fullPage is for the page: leave it out when naming an element.');
    const png = target ? await (await one(target)).screenshot({ timeout: 15000 }) : await page.screenshot({ fullPage: input.fullPage, timeout: 15000 });
    const window = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    return { extra: png, result: { run: input.run, tab: input.tab, url: page.url(), of: named(input) ?? (input.fullPage ? 'page' : 'window'), picture: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, window, bytes: png.length } };
  })));
  tool('computed_styles', {
    description: 'Read the CSS the browser computed for one element, and where its box is: the values actually in effect, after every stylesheet. Use it to check exact sizes, spacing, fonts and colours, or to compare two elements. Reads the page body, or the element named by locator, or by ref and treeId. Leaves the tree valid.',
    input: { ...TAB, ...TARGET_OR_REF, properties: z.array(z.string().min(1).max(60)).min(1).max(60).optional().describe('The CSS properties to read, e.g. ["font-size", "padding-left"]. Default: ' + STYLES.join(', ') + '.') },
    readOnly: true,
    output: { ...AT, of, box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).describe('The element\u2019s border box in the window, in CSS pixels, rounded.'), styles: z.record(z.string(), z.string()).describe('Each property and its computed value, e.g. "font-size": "14px". Empty for a property that does not exist.') },
  }, input => state.withTab(input.run, input.tab, page => withTarget(input, page, async target => {
    const read = await (await one(target ?? page.locator('body'))).evaluate((el, properties) => {
      const computed = getComputedStyle(el), box = el.getBoundingClientRect();
      return { box: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }, styles: Object.fromEntries(properties.map(p => [p, computed.getPropertyValue(p)])) };
    }, input.properties ?? STYLES);
    return { run: input.run, tab: input.tab, of: named(input) ?? 'body', ...read };
  })));
  return server;
}
