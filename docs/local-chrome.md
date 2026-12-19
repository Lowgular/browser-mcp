# On the Chrome of your machine

For trying things locally and for watching the agent in a browser you already use. The server attaches to a
Chrome started with a debugging port; nothing runs in Docker.

## 1. Start a Chrome that can be attached to

Use a profile of its own, not your everyday one: whoever reaches the debugging port controls the browser
and everything it is signed in to.

macOS:

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.dev-browser-chrome"
```

Linux:

```sh
google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.dev-browser-chrome"
```

Windows (PowerShell):

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="$env:USERPROFILE\.dev-browser-chrome"
```

Check that it answers: `curl http://127.0.0.1:9222/json/version`.

Chrome ignores `--remote-debugging-port` on its default profile, which is why `--user-data-dir` is there.

## 2. Start the server on it

```sh
cd server && npm install
BROWSER_MCP_CDP=http://127.0.0.1:9222 npm start
```

or, with Docker for the server only (the browser stays on your machine):

```sh
docker run --rm -p 127.0.0.1:9333:9333 \
  -e BROWSER_MCP_HOST=0.0.0.0 -e BROWSER_MCP_CDP=http://host.docker.internal:9222 \
  ghcr.io/lowgular/dev-browser:0.1.0
```

Chrome accepts CDP only when it is asked by IP or as `localhost`; if the container's request is refused,
start Chrome with `--remote-allow-origins=*` as well, or run the server with `npm start`.

## 3. Connect your agent

`http://127.0.0.1:9333/mcp` — see [clients.md](clients.md).

The app you are building is opened by the address your own browser would use: `http://localhost:3000`.
