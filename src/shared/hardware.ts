import { z } from 'zod';

/** Hardware settings of ONE terminal (stored per terminal, never shared between tills). */
export const hardwareConfig = z.object({
  printer: z.object({
    /** OS printer queue name; '' = no receipt printer (the sale still completes, "Save as PDF" is offered instead). */
    name: z.string().max(100).regex(/^[^\u0000-\u001f"`$;|&<>]*$/, 'Invalid printer name').default(''),
    paperMm: z.union([z.literal(58), z.literal(80)]).default(80),
    copies: z.number().int().min(1).max(3).default(1),
    autoPrint: z.boolean().default(true),
    silent: z.boolean().default(true),
    lang: z.enum(['ar', 'en']).default('ar'),
    digits: z.enum(['latn', 'arab']).default('latn'),
    showQr: z.boolean().default(true),
    footer: z.string().max(200).default('')
  }).default({ name: '', paperMm: 80, copies: 1, autoPrint: true, silent: true, lang: 'ar', digits: 'latn', showQr: true, footer: '' }),
  drawer: z.object({
    mode: z.enum(['none', 'printer', 'serial']).default('none'),
    /** 'COM3' on Windows or '/dev/ttyUSB0' elsewhere; only used by mode 'serial'. */
    serialPort: z.string().regex(/^(|COM\d{1,3}|\/dev\/[A-Za-z0-9_.-]{1,40})$/, 'Use COM3 or /dev/ttyUSB0').default(''),
    pin: z.union([z.literal(0), z.literal(1)]).default(0),
    openOnCash: z.boolean().default(true)
  }).default({ mode: 'none', serialPort: '', pin: 0, openOnCash: true }),
  scanner: z.object({
    enabled: z.boolean().default(true),
    minLength: z.number().int().min(2).max(20).default(4),
    /** Longest pause between two characters of one scan. Scanners type in a few ms; people take 100+ ms. */
    maxGapMs: z.number().int().min(10).max(200).default(50)
  }).default({ enabled: true, minLength: 4, maxGapMs: 50 }),
  display: z.object({ autoOpen: z.boolean().default(false) }).default({ autoOpen: false })
});
export type HardwareConfig = z.infer<typeof hardwareConfig>;
export const DEFAULT_HARDWARE: HardwareConfig = hardwareConfig.parse({});

/** The part a till needs to know (no printer names, no ports). */
export interface PosHardware { autoPrint: boolean; hasPrinter: boolean; drawerOnCash: boolean; scanner: HardwareConfig['scanner']; displayAutoOpen: boolean }
