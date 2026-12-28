import fs from 'node:fs';
import path from 'node:path';
import { parseCsv } from '../util/csv';
import { clean } from './values';
import { bad } from '../services/errors';

export interface Table { fileName: string; headers: string[]; rows: string[][]; sheet?: string }
const MAX_BYTES = 25 * 1024 * 1024, MAX_ROWS = 50_000;

function decode(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('windows-1256').decode(buf); }       // Excel's "CSV" on Arabic Windows
}
function detectDelimiter(head: string): string {
  const line = head.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const n = (c: string) => { let q = false, k = 0; for (const ch of line) { if (ch === '"') q = !q; else if (!q && ch === c) k++; } return k; };
  return [',', ';', '\t'].map((c) => [c, n(c)] as const).sort((a, b) => b[1] - a[1])[0]![0];
}
function tidy(fileName: string, grid: string[][], sheet?: string): Table {
  const rows = grid.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ''));
  if (rows.length < 2) throw bad('The file has no data rows (a header row and at least one row are required)');
  if (rows.length - 1 > MAX_ROWS) throw bad(`The file has more than ${MAX_ROWS} rows — split it into smaller files`);
  const width = Math.max(...rows.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => clean(rows[0]![i]) || `Column ${i + 1}`);
  return { fileName, headers, rows: rows.slice(1).map((r) => Array.from({ length: width }, (_, i) => r[i] ?? '')), sheet };
}

export function readCsvText(text: string, fileName = 'import.csv'): Table {
  const src = text.replace(/^\uFEFF/, '');
  const d = detectDelimiter(src.slice(0, 4000));
  const grid = parseCsv(d === ',' ? src : swapDelimiter(src, d));
  return tidy(fileName, grid);
}
/** Re-quotes a ; or tab separated text as comma separated so one parser handles all dialects. */
function swapDelimiter(src: string, d: string): string {
  const out: string[] = []; let q = false; let cell = '';
  const flush = (sep: string) => { out.push(/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell, sep); cell = ''; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (q) { if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === d) flush(',');
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; flush('\n'); }
    else cell += c;
  }
  flush('');
  return out.join('');
}

export async function readTable(file: string): Promise<Table> {
  const st = fs.statSync(file);
  if (!st.isFile()) throw bad('Not a file');
  if (st.size > MAX_BYTES) throw bad('The file is larger than 25 MB — split it into smaller files');
  const ext = path.extname(file).toLowerCase(), name = path.basename(file);
  if (ext === '.csv' || ext === '.txt' || ext === '.tsv') return readCsvText(decode(fs.readFileSync(file)), name);
  if (ext !== '.xlsx') throw bad('Unsupported file type — use .csv or .xlsx (save old .xls files as .xlsx first)');
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.readFile(file); } catch { throw bad('The Excel file could not be read (damaged or password protected)'); }
  for (const ws of wb.worksheets) {
    const grid: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      for (let c = 1; c <= ws.columnCount; c++) cells.push(cellText(row.getCell(c).value));
      grid.push(cells);
    });
    if (grid.filter((r) => r.some((x) => x.trim())).length >= 2) return tidy(name, grid, ws.name);
  }
  throw bad('No sheet in the workbook has a header row and data');
}
function cellText(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('result' in o) return cellText(o.result);
    if (Array.isArray(o.richText)) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return String(o.text);
    if ('error' in o) return '';
  }
  return String(v);
}
