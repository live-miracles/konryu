# Dashboard and Translator pages

## Follow Bunryu

The sibling repo `../bunryu` is the design to follow. Before building or restyling a control, find its counterpart there and match its layout, labels and behaviour. Leave out the parts for features Konryu lacks. Read Bunryu's `public/ts/`; its `public/js/` is build output.

| Control | In Bunryu |
|---|---|
| Confirm popup | `confirmDialog` in `public/ts/core/utils.ts` |
| Edit popup | `#edit-pipe-modal` in `public/index.html`, `public/ts/features/editor.ts` |
| Save or **Save & restart** | `public/ts/core/output-form.ts` |
| Source card, masked secrets, eye button | `renderPublishCard` in `public/ts/features/render.ts` |
| Edit and delete icons | `public/ts/features/output-badges.ts` |

Konryu's shared versions of these are in `server/public/js/util.js`: reuse them.

## Check in a browser

After a change, run `npm run ui-check`, then look at the screenshots in `.dev/ui-check/` for the screens you changed: the check finds page errors and sideways overflow, not poor layout.

- A new screen or popup: add it to `tour()` in `scripts/ui-check.mjs`.
- A one-off flow, such as clicking through a change: `npm run ui-check -- --flow <file>.mjs`. The script's header shows the shape.
