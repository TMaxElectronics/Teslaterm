# Application icon (placeholder)

`PLACEHOLDER-icon.svg` and `PLACEHOLDER-icon.png` are a stand-in drawn for the first test builds. The real icon is still
to come.

To replace it:

1. Put a square PNG of at least 1024 x 1024 pixels into this folder, for example `icon.png`. From an SVG:
   `node scripts/make-icon.js assets/icon/icon.svg assets/icon/icon.png`
2. Set `"icon"` in the `"build"` section of `package.json` to that PNG, and the path in `js/main/AppName.ts` (window icon
   on Linux).
3. Delete the two `PLACEHOLDER-` files.

electron-builder makes the `.ico` (Windows), the `.icns` (macOS) and the sizes for Linux from this one PNG.
