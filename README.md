# browser-mcp

A browser for agents, as an MCP server. An agent that builds a UI should be able to look at it:
open the page, click through it, take a picture, read the CSS the browser computed. browser-mcp gives it
that over [MCP](https://modelcontextprotocol.io), on any browser that speaks the Chrome DevTools Protocol —
a Chromium in Docker, the Chrome on your machine, or a cloud browser.

The server holds no browser. It attaches to one by its address, so the same tools and the same agent work
in a laptop session, in a CI job and in an eval's container.

```
your agent ──MCP──▶ browser-mcp ──CDP──▶ a browser ──▶ the app you are building
```

## Start

With Docker, nothing else installed — a browser and the tools:

```sh
docker compose up -d
curl localhost:9333/health          # {"service":"browser-mcp", "browser":"http://127.0.0.1:9222", …}
```

Watch the browser at http://localhost:3023. Point your agent at `http://127.0.0.1:9333/mcp`
([docs/clients.md](docs/clients.md)); for Claude Code:

```sh
claude mcp add --transport http browser-mcp http://127.0.0.1:9333/mcp
```

On your own Chrome, without Docker: [docs/local-chrome.md](docs/local-chrome.md). In an eval or beside
another compose project: [docs/docker.md](docs/docker.md).

## Tools

Every page operation names its session (`run`) and its tab, so several agents share one browser without
touching each other's tabs, and a session outlives the client that started it.

| | |
|---|---|
| Sessions and tabs | `session_start`, `session_list`, `session_close`, `tab_open`, `tab_list`, `tab_close`, `page_info` |
| Going somewhere | `navigate`, `wait_for_navigation`, `wait_for_element`, `scroll` |
| Reading the page | `accessibility_tree` (what is there: roles, names and text as YAML, with a ref per element) |
| Acting on it | `click`, `double_click`, `fill`, `type`, `press_key`, `pick_files` — on a ref of the latest accessibility tree |
| Looking at it | `screenshot` (a picture), `computed_styles` (an element's CSS and its box) |

`accessibility_tree`, `screenshot` and `computed_styles` are one family, each named for what it returns: each reads something about a part of the
page, and they name that part the same way: with a `locator`, an object that says how to find the element
(`type`) and what to look for (`value`).

```json
{ "locator": { "type": "role", "value": "button", "name": "Save" } }
```

| `type` | `value` | |
|---|---|---|
| (no `locator`) | | the whole page: its body for `accessibility_tree` and `computed_styles`, the visible window for `screenshot` (`fullPage` for all of it) |
| `selector` | a CSS selector | `.card`, `#save`, `main form` |
| `text` | the element's text | `Show 2 more` |
| `role` | an ARIA role | `button`, `dialog`, `heading`; add `name` for its accessible name |
| `section` | the text of a heading | the block that heading is over; add `level` when two headings share the text |

A text, a name or a heading is matched whole, as written. Written between slashes it is a regular
expression, with flags after it if needed: `"Save"` is the element called exactly Save, `"/^Save/i"` anything
that starts with it in any case. It is the same string wherever it goes — a file, a prompt, another tool —
and the server turns it into the match.

It must be exactly one element: two matches is an error, not a guess.

`screenshot` and `computed_styles` also take an element of the latest accessibility tree, the way the acting
tools do: `ref` and `treeId`, in place of `locator`. `wait_for_element` takes a `locator` too.

A tool that does something to a tab — click, fill, navigate, wait — returns only where the tab is afterward
(`run`, `tab`, `url`); to see what it did, read the page again.

Every tool publishes an input schema and an output schema, each field described. Arguments are checked
strictly: one the tool does not have is an error, never ignored.

An action invalidates the tree it used: the agent reads the page again before acting again, so it never
clicks what is no longer there. `screenshot` and `computed_styles` leave the tree valid.

## Settings

Put them in a `.env` beside `compose.yaml` (`cp .env.example .env`): `docker compose up -d` and `npm start`
both read it, so pointing the tools at another browser is one line — `BROWSER_CDP=…` — and a restart. In
`.env` the browser's address and the viewport are `BROWSER_CDP` and `BROWSER_VIEWPORT`; the table below
gives the names the server itself reads, which is what you set when you run its image directly.

| variable | default | |
|---|---|---|
| `BROWSER_MCP_CDP` | required | the browser to attach to: Chrome's `http(s)` CDP address, a `ws(s)` endpoint a browser service gives, or a session API — an address ending in `/v1/sessions` (Steel's cloud, or a self-hosted Steel) |
| `BROWSER_MCP_VIEWPORT` | the browser's window | `1920x1080`: the size every tab is given, so pictures are the same size whatever runs the browser |
| `BROWSER_MCP_PORT` | `9333` | where the MCP listens |
| `BROWSER_MCP_HOST` | `127.0.0.1` | the address it listens on; `0.0.0.0` in a container whose port is published |
| `BROWSER_MCP_STATE_FILE` | `.runtime/<the CDP address>.json` | the sessions and tabs, kept across restarts |
| `BROWSER_MCP_MAP_HOSTS` | | `host=base`, comma-separated: every request to the host is answered from the same path under the base — a recorded copy of a site under the site's own address |
| `BROWSER_MCP_HOOKS_ON_CONNECT`, `…_BEFORE_NAVIGATION`, `…_AFTER_NAVIGATION`, `…_AFTER_ACTION` | | a module run at that point: how a setup puts itself around the tools without changing them |
| `STEEL_API_KEY`, `STEEL_SESSION_TIMEOUT`, `BROWSER_MCP_PROFILE` | | with a session API: the account's key, a session's life in ms, a profile to start from |

The server began inside [linkedin-agent](https://github.com/Lowgular/linkedin-agent), under this name and
with these variables. Its tools were renamed in 0.2: what 0.1 called `capture`, `capture_by_role` and
`capture_section` is `accessibility_tree`, and `captureId` is `treeId`. A setup written against 0.1 stays on
the 0.1.0 image until its instructions are updated.

## Safe by default

The server answers only `127.0.0.1` and `localhost` by Host and refuses any request that carries an Origin,
so a web page cannot reach it. It opens `http(s)` addresses and `about:blank`: no `file:`, `javascript:` or
`data:`. It closes only the tabs it opened.

## Browsers

| | how | |
|---|---|---|
| Chromium in Docker | `docker compose up -d` | [docs/docker.md](docs/docker.md) |
| Chrome on your machine | start it with a debugging port | [docs/local-chrome.md](docs/local-chrome.md) |
| Steel (cloud or self-hosted) | `BROWSER_MCP_CDP=https://api.steel.dev/v1/sessions` and `STEEL_API_KEY` | [docs/providers.md](docs/providers.md) |
| Anything that gives a CDP endpoint | `BROWSER_MCP_CDP=ws://…` | [docs/providers.md](docs/providers.md) |

Other ways to drive a browser — Playwright's own MCP, Browser Use — are on the list
([docs/providers.md](docs/providers.md)); so are more tools for looking: comparing a page with a reference
picture, and reading the styles of a whole component.

## Develop

```sh
cd server && npm install
BROWSER_MCP_CDP=http://127.0.0.1:9222 npm run dev        # restarts on every edit
BROWSER_MCP_TEST_CHROME="/path/to/chrome" npm test       # the integration tests, on a headless Chrome
```

MIT — [LICENSE](LICENSE).
