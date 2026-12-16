# Puddle

![A Puddle sheet with overlapping watercolour washes in blue, yellow, pink, red, teal and green that have run into each other, another painter's cursor labelled Sparrow, and the toolbar with brushes, colours and sizes](docs/screenshot.jpg)

A watercolour sheet that everyone with the link paints on together, made for video calls and meetups. Colours run, mix and dry like real paint. There's no eraser, and the sheet dries up after a while.

Live at https://apps.primbs.ca/puddle/

A few small things make each sheet its own. The sheet's name picks its paper and the five colours on the tray; anyone can swap those for their own pick of the eight pigments, which changes only their own tray. Ultramarine, cerulean and burnt umber granulate, settling into the paper's grain as real ones do. Salt dropped into damp paint leaves pale, frayed spots as it dries; on dry paper it does nothing. Right-click, or tap with two fingers, to wave at the others.

Whoever opened the sheet first is its host and gets a small Host menu: switch the paper or the colours, give everyone a prompt, dry the sheet with a hair dryer, pause painting for everyone else for a moment, or clear it. The host can also take a painter off the sheet from the list of names; that browser can't come back to it. For a meetup, the projector view (linked from the (i) panel) shows the sheet on a big screen with a QR code to join; it watches and doesn't paint.

When a sheet dries up, it plays back as a short time-lapse. You can save the painting, a postcard of it (with the sheet's name, the date and who painted), or the time-lapse as a video. The start page lists the sheets you painted on, with a small picture of each, for a quick way back; that list stays in your browser.

## On purpose, kept small

Puddle is deliberately simple and covers one scenario only: a low-effort way to have some low-key fun together. It does not save or manage files, and it isn't meant to be an editor of any kind. Sheets live in the server's memory and are thrown away after 2 hours of quiet (24 hours at most). There are no accounts, no history and no undo. Feature requests that move it toward a drawing app will probably be declined.

## How it's built

- `web/`: the page (Vite, TypeScript, WebGL2). The paint simulation is in `src/engine/` and mixes pigments with Kubelka-Munk. It only simulates the parts of the sheet that are wet. Slower devices step down to fewer steps and a coarser simulation by themselves. Browsers without WebGL2 get a plain 2D canvas fallback without running paint.
- `server/`: a small Node server using `ws` that relays strokes between the painters on a sheet. Boards are kept in memory. One painter's browser sends a snapshot of the sheet every half minute, so latecomers load a picture plus the last few strokes instead of replaying everything.
- `shared/`: the wire format, the word lists for sheet names, the prompts, and which paper and colours a name gets, used by both.

## Run it locally

```sh
(cd server && npm install && npm start)   # board server on :8790
(cd web && npm install && npm run dev)    # page at http://localhost:5199/puddle/
```

`npm test` runs the tests in either folder. `server/deploy.sh` and `deploy.sh` are the scripts for my own setup (Cloud Run and apps.primbs.ca). Change them to suit yours.

## License

MIT
