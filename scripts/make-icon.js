/*
 * Draws an SVG as a 1024 x 1024 PNG with a transparent background, for the "icon" in package.json (electron-builder
 * makes the formats and sizes of every platform from it). See assets/icon/README.md.
 *
 * Usage: node scripts/make-icon.js <file.svg> <file.png>
 */
const {spawn} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SIZE = 1024;

if (!process.versions.electron) {
    const [svg, png] = process.argv.slice(2).map((file) => path.resolve(file));
    if (!svg || !png) {
        console.error('Usage: node scripts/make-icon.js <file.svg> <file.png>');
        process.exit(1);
    }
    // Drawn by Electron, with a profile of its own (not the one of a running Teslaterm)
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teslaterm-icon-'));
    const env = {...process.env};
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require('electron'), [`--user-data-dir=${profile}`, __filename, svg, png], {env, stdio: 'inherit'});
    child.on('exit', (code) => {
        fs.rmSync(profile, {force: true, maxRetries: 5, recursive: true});
        process.exit(code ?? 1);
    });
} else {
    const {app, BrowserWindow} = require('electron');
    const [svg, png] = process.argv.slice(-2);
    app.whenReady().then(async () => {
        const window = new BrowserWindow({show: false});
        await window.loadURL('about:blank');
        const source = 'data:image/svg+xml;base64,' + fs.readFileSync(svg).toString('base64');
        const data = await window.webContents.executeJavaScript(`(async () => {
            const image = new Image();
            image.src = ${JSON.stringify(source)};
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = ${SIZE};
            canvas.getContext('2d').drawImage(image, 0, 0, ${SIZE}, ${SIZE});
            return canvas.toDataURL('image/png');
        })()`);
        fs.writeFileSync(png, Buffer.from(data.split(',')[1], 'base64'));
        console.log(`${png} written`);
        app.exit(0);
    }).catch((e) => {
        console.error(e);
        app.exit(1);
    });
}
