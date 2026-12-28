import { mulDivRound } from '../../shared/money';
import { daysBetween } from '../util/dates';
import { bad } from './errors';

/** Bump whenever a rule changes: the golden vectors (docs/eosb-vectors.json) carry the same number and a sign-off by an adviser only counts for the version it was given for. */
export const EOSB_RULES_VERSION = '2026-12-a';
export const EOSB_COUNTRIES = ['SA', 'AE'] as const;
export type EosbReason = 'termination' | 'resignation';
export interface EosbInput { country: string; hireDate: string; endDate: string; basicMinor: number; allowancesMinor: number; reason: EosbReason }
export interface EosbResult { amountMinor: number; daysOfService: number; yearsOfService: number; rule: string }

/**
 * End-of-service gratuity, implemented from commonly documented statutory formulas.
 * These are rule tables encoded in code: HAVE A LOCAL LABOUR-LAW ADVISER CONFIRM THEM before paying real settlements,
 * and add countries by extending the switch. Day-count basis: calendar days / 365.
 *   SA (Labour Law arts. 84–85): ½ month wage per year for the first 5 years, 1 month per year after;
 *       on resignation: nothing under 2 yrs, ⅓ for 2–<5, ⅔ for 5–<10, full from 10. Wage = basic + allowances.
 *   AE (federal labour law): 21 days' basic wage per year for the first 5 years, 30 days after; min. 1 year; capped at 2 years' wage.
 */
export function calcEndOfService(i: EosbInput): EosbResult {
  const d = daysBetween(i.hireDate, i.endDate);
  const years = Math.round((d / 365) * 100) / 100;
  if (d <= 0) return { amountMinor: 0, daysOfService: Math.max(d, 0), yearsOfService: 0, rule: 'no service' };
  const first = Math.min(d, 1825), rest = Math.max(d - 1825, 0);
  switch (i.country.toUpperCase()) {
    case 'SA': {
      const wage = i.basicMinor + i.allowancesMinor;
      let total = mulDivRound(wage, first, 730) + mulDivRound(wage, rest, 365);
      let rule = 'SA full';
      if (i.reason === 'resignation') {
        const [n, m, label] = d < 730 ? [0, 1, 'SA resignation <2y: none'] : d < 1825 ? [1, 3, 'SA resignation 2–5y: 1/3'] : d < 3650 ? [2, 3, 'SA resignation 5–10y: 2/3'] : [1, 1, 'SA resignation ≥10y: full'];
        total = mulDivRound(total, n as number, m as number); rule = label as string;
      }
      return { amountMinor: total, daysOfService: d, yearsOfService: years, rule };
    }
    case 'AE': {
      if (d < 365) return { amountMinor: 0, daysOfService: d, yearsOfService: years, rule: 'AE <1y: none' };
      const total = mulDivRound(i.basicMinor, 21 * first, 30 * 365) + mulDivRound(i.basicMinor, rest, 365);
      return { amountMinor: Math.min(total, 24 * i.basicMinor), daysOfService: d, yearsOfService: years, rule: 'AE 21/30 days per year, cap 24 months' };
    }
    default:
      throw bad(`End-of-service rules for country "${i.country}" are not configured`);
  }
}
