# In Docker

The browser and the tools as two containers, for a machine with nothing installed, for CI, and for evals,
where every trial should get the same browser.

```sh
docker compose up -d
```

| | |
|---|---|
| `http://127.0.0.1:9333/mcp` | the tools |
| `http://127.0.0.1:9333/health` | which browser they are on, and how many sessions |
| `http://localhost:3023` | the browser's screen: watch what the agent does |

`BROWSER_VIEWPORT=1920x1080 docker compose up -d` gives every tab that size. `BROWSER_PROFILE=name` is
another browser profile (another volume). `BROWSER_MCP_PORT` and `BROWSER_SCREEN_PORT` move the two ports,
for a second copy on the same machine.

## Reaching the app under test

The browser opens what its container can reach.

- **An app on your machine**: `http://host.docker.internal:<port>`.
- **An app in another compose project**: put the browser on that project's network and use the service's
  name, or give the browser the app's own network (`network_mode: "service:app"`), in which case the app is
  at `http://localhost:<its port>` for the browser, exactly as for a person at that machine.

## The image alone

`ghcr.io/lowgular/browser-mcp` is the server, without a browser. In a compose file of your own:

```yaml
services:
  browser:
    image: lscr.io/linuxserver/chromium
    shm_size: 1gb
    environment:
      # SwiftShader: WebGL without a GPU (Figma, maps and canvas editors need it)
      CHROME_CLI: --remote-debugging-port=9222 --remote-allow-origins=* --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist
  browser-mcp:
    image: ghcr.io/lowgular/browser-mcp:0.2.0
    network_mode: "service:browser"          # the browser's CDP on loopback
    environment:
      BROWSER_MCP_CDP: http://127.0.0.1:9222
      BROWSER_MCP_HOST: 0.0.0.0
      BROWSER_MCP_VIEWPORT: 1920x1080
```

Publish the tools' port on the service whose network they share (`browser` here), with the same number
inside and out: the server checks the Host it is asked by against its own port.

## In an eval

A trial's container gets the server one of two ways:

- as a service beside it, as above — the agent's MCP configuration points at it;
- inside it: copy `server/` in and run `server/start.sh`, which installs the dependencies on first use,
  starts the server in the background and waits until it answers. `BROWSER_MCP_CDP` names the browser, which
  is still another container or a cloud one.

Pin the browser's image by digest, as `compose.yaml` does, and set `BROWSER_MCP_VIEWPORT`: two things that
otherwise make one trial's pictures differ from another's.
