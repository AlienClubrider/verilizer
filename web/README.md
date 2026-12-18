# web/ (the Verilizer screen)

Static files in `public/` that the server serves at `/`. There's no build step: plain ES modules, Geist fonts bundled.
It talks only to the HTTP API and SSE events in `docs/CONTRACT.md`.

## Layout
- `public/js/core/`: pure logic, no DOM. `board.js` turns contract events into what the grid shows. Applying the same event twice does nothing. `stream.js` reads SSE with fetch, reconnects with `Last-Event-ID` and drops repeated ids. `format.js` has JSON checks and highlighting.
- `public/js/api.js`: HTTP client. Errors come back as the server's `{error}` sentence.
- `public/js/ui/`: views (branch menu, sender, run path, grid, scenarios, theme). `main.js` wires them up.
- `dev/fake-server.mjs` + `dev/story.mjs`: a stand-in server that implements the contract and plays the mock-up's shop-orders story.

## Run it
```
npm install
npm run dev            # fake server + screen on http://127.0.0.1:8897 (PORT, FAKE_SPEED)
```

## Checks
```
npm run typecheck      # tsc over the JS (checkJs)
npm test               # unit tests for core/ (node:test)
npm run test:ui        # Playwright against the fake server on :8898
```
`node dev/shots.mjs <dir>` saves screenshots at 1440, 390 and 412 px in both themes.

Fake-only test hook: `POST /__fake/drop` closes every live stream. `body[data-loaded]` is set once an env's snapshots are on screen.

## Choices worth knowing
- `PUT .../entrypoints/:id/presets` is sent as `{presets: [...]}`, the entry point's full list with the edited one replaced.
- Run history rebuilds the grid from `GET runs/:runId` events only, so tables show just the rows that run touched.
- Theme follows the system until toggled (saved in localStorage); `?theme=dark` forces it.
