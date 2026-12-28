import type { WindowKind } from '../shared/types';
export const isWindowKind = (s: string): s is WindowKind => ['main', 'cashier', 'restaurant', 'kitchen', 'pole'].includes(s);
