'use strict';

// Testing aid: TOKEN_METER_SHOT=/path/file.png saves a picture of the window
// (without showing it) and quits. TOKEN_METER_SHOT_JS runs first, in the page.
const fs = require('fs');
const { nativeTheme } = require('electron');

if (process.env.TOKEN_METER_THEME) nativeTheme.themeSource = process.env.TOKEN_METER_THEME;

async function shoot(win, file) {
  await new Promise((r) => setTimeout(r, Number(process.env.TOKEN_METER_SHOT_WAIT || 6000)));
  if (process.env.TOKEN_METER_SHOT_JS) {
    const out = await win.webContents.executeJavaScript(process.env.TOKEN_METER_SHOT_JS).catch((e) => `error: ${e.message}`);
    if (out !== undefined) console.log(typeof out === 'string' ? out : JSON.stringify(out));
    await new Promise((r) => setTimeout(r, 400));
  }
  win.showInactive();
  await new Promise((r) => setTimeout(r, 500));
  const image = await win.webContents.capturePage();
  fs.writeFileSync(file, image.toPNG());
  require('electron').app.exit(0);
}

module.exports = { shoot };
