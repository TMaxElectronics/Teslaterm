#!/usr/bin/env node
/*
 * Builds Teslaterm's built-in PC preview engine (assets/ud3synth/ud3synth.wasm) from a UD3 firmware clone next to the
 * Teslaterm folder. The engine's source and its build script are part of the UD3 repository (UD3/preview/, see its
 * README.md); this only calls that script. Without a clone, or with one from before that folder, the .wasm that comes
 * with Teslaterm stays as it is.
 *
 *   node ud3synth/build.js               build now
 *   node ud3synth/build.js --if-needed   only if the .wasm is missing or older than a source (used by "npm start");
 *                                        never fails, just explains why it couldn't build
 *   node ud3synth/build.js --ud3 <path>  UD3 repository somewhere else (default: ../UD3, then ./UD3)
 *
 * Nothing is written into the UD3 clone: object files go to ud3synth/build-wasm/, the compiler to ud3synth/.zig/ (where
 * the simulator build looks for it too, js/main/connection/simulator/ZigCompiler.ts).
 */
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'assets', 'ud3synth', 'ud3synth.wasm');

const args = process.argv.slice(2);
const ifNeeded = args.includes('--if-needed');
const candidates = args.includes('--ud3') ? [path.resolve(args[args.indexOf('--ud3') + 1])] :
    [path.join(REPO, '..', 'UD3'), path.join(REPO, 'UD3')];
const script = candidates.map((ud3) => path.join(ud3, 'preview', 'build.js')).find((file) => fs.existsSync(file));

if (script) {
    const result = childProcess.spawnSync(process.execPath, [
        script, '--no-manifest', '--out', OUT, '--work', path.join(__dirname, 'build-wasm'),
        '--zig-dir', path.join(__dirname, '.zig'), ...(ifNeeded ? ['--if-needed'] : []),
    ], {stdio: 'inherit'});
    process.exitCode = ifNeeded ? 0 : result.status ?? 1;
} else if (!ifNeeded || !fs.existsSync(OUT)) {
    console.error(`PC preview engine not built: no preview/build.js in ${candidates.join(' or ')} (clone the UD3 ` +
        'firmware there, or pass --ud3 <path>)');
    process.exitCode = ifNeeded ? 0 : 1;
}
