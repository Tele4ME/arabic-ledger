// Fails the build if the bundled renderer references any external URL (fonts, CDNs, analytics…).
import fs from 'node:fs'; import path from 'node:path';
const root = 'dist/renderer'; const bad = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
for (const f of walk(root).filter((f) => /\.(html|css|js)$/.test(f))) {
  const txt = fs.readFileSync(f, 'utf8').replace(/https?:\/\/(www\.w3\.org|reactjs\.org|react\.dev|github\.com\/facebook)[^\s"'`)]*/g, '');   // namespaces / React error-doc strings
  for (const m of txt.matchAll(/(?:src|href)=["']https?:\/\/[^"']+|url\(\s*["']?https?:\/\/[^)]+|@import\s+["']?https?:\/\/[^;]+/g)) bad.push(`${f}: ${m[0]}`);
}
if (bad.length) { console.error('External network references found:\n' + bad.join('\n')); process.exit(1); }
const fonts = walk(root).filter((f) => /\.woff2$/.test(f));
console.log(`offline check ok — ${fonts.length} woff2 font files bundled locally`);
if (!fonts.some((f) => /cairo/i.test(f)) || !fonts.some((f) => /tajawal/i.test(f))) { console.error('Cairo/Tajawal woff2 missing from bundle'); process.exit(1); }
