# Chrome Web Store screenshots

Run `yarn build` and `yarn exec playwright install chromium` from the repository root, then run:

```sh
node scripts/store-demo/capture.mjs /path/to/screenshots-1280
```

The capture runs in headed Chromium with a fresh profile and starts the review through the production extension's native toolbar action (CDP `Extensions.triggerAction`). It serves the Fieldwork component library from a loopback address, creates two issues through the UI, freezes the open Components dropdown, opens the issues panel, and exports the HTML report. The output is five 1280×800 PNGs captured directly from Chromium. The script checks that the report contains both saved crops and both page captures. On a headless Linux machine, run the command under `xvfb-run -a`.
