# Browsers and providers

browser-mcp's tools are written once, against Playwright attached over CDP. A provider is whatever gives
that CDP endpoint.

## Today

| Provider | `BROWSER_MCP_CDP` | Notes |
|---|---|---|
| A Chromium container | `http://127.0.0.1:9222` | `compose.yaml`; a headed browser you can watch |
| Chrome on your machine | `http://127.0.0.1:9222` | [local-chrome.md](local-chrome.md) |
| Any CDP endpoint | `ws://…` or `wss://…` | what browser services hand out; a token in the query is kept out of the log |
| [Steel](https://steel.dev), cloud or self-hosted | `https://api.steel.dev/v1/sessions` | a session is opened on the first browser step and released on close; `STEEL_API_KEY`, optionally `BROWSER_MCP_PROFILE` |

## Planned

Not built; listed so that the place for them is known.

- **Playwright's MCP and Browser Use as back ends**: the same tool names in front of another driver, for
  comparing drivers on the same task.
- **Looking, further**: comparing a page or an element with a reference picture; the styles of a whole
  component, not one element; what changed between two captures.
- **Recording**: a trace or a film of a session, for whoever reviews what the agent did.

A new provider belongs in `server/browser.mjs`, where the browser is connected; a new tool in
`server/tools.mjs`. Both come with a test in `server/test/`.
