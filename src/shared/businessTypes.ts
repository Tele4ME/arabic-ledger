/**
 * Business types the setup wizard offers (roadmap step 0.5) and the countries whose defaults it pre-fills.
 * Shared by the main process (what to set up) and the renderer (what to show). A business type may select a MODULE (`plugin`) — the
 * ones without a module yet still get their chart of accounts and home screen; their dedicated screens arrive in steps 0.16–0.23.
 */
export type BusinessTypeId = 'store' | 'services' | 'warehouse' | 'restaurant' | 'factory' | 'clinic' | 'farm' | 'exchange';

export interface BusinessType {
  id: BusinessTypeId;
  ar: string; en: string;
  descAr: string; descEn: string;
  /** id of the module (src/main/plugins) this business type switches on, or null while its module is not built yet */
  plugin: string | null;
  /** menu key of the page the app opens on after setup (a page every administrator sees) */
  home: 'dashboard' | 'pos' | 'sales' | 'items';
}

export const BUSINESS_TYPES: readonly BusinessType[] = [
  { id: 'store', ar: 'متجر', en: 'Store', descAr: 'بيع بالتجزئة، نقطة بيع، باركود', descEn: 'Retail sales, point of sale, barcode', plugin: null, home: 'pos' },
  { id: 'services', ar: 'مزوّد خدمات', en: 'Service provider', descAr: 'عروض أسعار، أعمال، فواتير خدمات', descEn: 'Quotes, jobs, service invoices', plugin: null, home: 'sales' },
  { id: 'warehouse', ar: 'مستودع', en: 'Warehouse', descAr: 'مخازن، استلام وصرف، جرد', descEn: 'Stores, receiving and issuing, stocktake', plugin: null, home: 'items' },
  { id: 'restaurant', ar: 'مطعم ومقهى', en: 'Restaurant & café', descAr: 'طاولات، مطبخ، وصفات، ورديات', descEn: 'Tables, kitchen, recipes, shifts', plugin: 'restaurant', home: 'dashboard' },
  { id: 'factory', ar: 'مصنع', en: 'Factory', descAr: 'قوائم مواد، أوامر إنتاج، تكلفة', descEn: 'Bills of materials, production orders, costing', plugin: 'factory', home: 'items' },
  { id: 'clinic', ar: 'عيادة', en: 'Clinic', descAr: 'مرضى، مواعيد، زيارات وفواتير', descEn: 'Patients, appointments, visits and billing', plugin: 'clinic', home: 'dashboard' },
  { id: 'farm', ar: 'مزرعة', en: 'Farm', descAr: 'حقول ومواسم، مدخلات، حصاد', descEn: 'Fields and seasons, inputs, harvest', plugin: 'farm', home: 'dashboard' },
  { id: 'exchange', ar: 'صرافة', en: 'Money exchange', descAr: 'أسعار شراء وبيع، صندوق لكل عملة', descEn: 'Buy/sell rates, a till per currency', plugin: 'exchange', home: 'dashboard' }
];
export const BUSINESS_TYPE_IDS = BUSINESS_TYPES.map((b) => b.id) as [BusinessTypeId, ...BusinessTypeId[]];

export type CountryCode = 'SA' | 'AE' | 'EG' | 'KW' | 'OTHER';
export interface Country { code: CountryCode; ar: string; en: string; currency: string; vatBp: number }
/**
 * Defaults only — every value stays editable in the wizard and in Settings. VAT rates and the list of countries MUST be confirmed by the
 * accountant before release (see docs/BUSINESS_TYPES.md). Currencies are limited to those seeded by migration 004.
 */
export const COUNTRIES: readonly Country[] = [
  { code: 'SA', ar: 'المملكة العربية السعودية', en: 'Saudi Arabia', currency: 'SAR', vatBp: 1500 },
  { code: 'AE', ar: 'الإمارات العربية المتحدة', en: 'United Arab Emirates', currency: 'AED', vatBp: 500 },
  { code: 'EG', ar: 'مصر', en: 'Egypt', currency: 'EGP', vatBp: 1400 },
  { code: 'KW', ar: 'الكويت', en: 'Kuwait', currency: 'KWD', vatBp: 0 },
  { code: 'OTHER', ar: 'دولة أخرى', en: 'Other', currency: 'USD', vatBp: 0 }
];
export const COUNTRY_CODES = COUNTRIES.map((c) => c.code) as [CountryCode, ...CountryCode[]];

/** Menu keys an administrator can land on after setup — the wizard's `home` values must be among them (tested). */
export const HOME_KEYS = ['dashboard', 'pos', 'sales', 'items'] as const;

/** First selected business type decides the home screen; nothing selected → dashboard. */
export const homeFor = (types: readonly BusinessTypeId[]): BusinessType['home'] => BUSINESS_TYPES.find((b) => b.id === types[0])?.home ?? 'dashboard';
