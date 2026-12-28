import fs from 'node:fs';
const miss = [];
for (const f of ['cairo', 'tajawal']) for (const w of [400, 500, 700]) for (const s of ['arabic', 'latin']) { const p = `node_modules/@fontsource/${f}/${s}-${w}.css`; if (!fs.existsSync(p)) miss.push(p); }
if (miss.length) { console.error('Missing @fontsource files (adjust the @import list in app.css):\n' + miss.join('\n')); process.exit(1); }
console.log('fonts ok');
