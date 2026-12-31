# Application icon (placeholder)

`PLACEHOLDER-icon.svg` and `PLACEHOLDER-icon.png` are a stand-in drawn for the first test builds. The real icon is still
to come.

To replace it:

1. Put a square PNG of at least 1024 x 1024 pixels into this folder, for example `icon.png`. From an SVG:
   `node scripts/make-icon.js assets/icon/icon.svg assets/icon/icon.png`
2. Set `"icon"` in the `"build"` section of `package.json` to that PNG, and the path in `js/main/AppName.ts` (window icon
   on Linux).
3. Make the Linux sizes (16, 24, 32, 48, 64, 128, 256 and 512) in the folder `linux` from the same SVG, each with
   `node scripts/make-icon.js assets/icon/icon.svg assets/icon/linux/16x16.png 16`.
4. Delete the two `PLACEHOLDER-` files.

electron-builder makes the `.ico` (Windows) and the `.icns` (macOS) from the one large PNG. Linux takes the files in `linux`:
desktops only look for the common sizes, so a single 1024 x 1024 icon does not show up in the menu.
