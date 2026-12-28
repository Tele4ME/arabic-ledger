import { stripMarks } from './values';

export const IMPORT_KINDS = ['accounts', 'contacts', 'items', 'openingBalances'] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];
export interface FieldDef { key: string; ar: string; en: string; required?: boolean; aliases: string[]; example: string }

export const FIELDS: Record<ImportKind, FieldDef[]> = {
  accounts: [
    { key: 'code', ar: 'رقم الحساب', en: 'Account code', required: true, aliases: ['code', 'account code', 'account no', 'account number', 'رقم الحساب', 'رمز الحساب', 'كود الحساب', 'الرقم', 'الرمز', 'كود'], example: '1101' },
    { key: 'nameAr', ar: 'الاسم بالعربية', en: 'Arabic name', required: true, aliases: ['name ar', 'name_ar', 'arabic name', 'اسم الحساب', 'الاسم', 'الاسم بالعربية', 'الاسم عربي', 'اسم'], example: 'الصندوق' },
    { key: 'nameEn', ar: 'الاسم بالإنجليزية', en: 'English name', aliases: ['name en', 'name_en', 'english name', 'name', 'الاسم بالانجليزية', 'الاسم انجليزي', 'الاسم الاجنبي'], example: 'Cash' },
    { key: 'type', ar: 'النوع', en: 'Type', aliases: ['type', 'account type', 'النوع', 'نوع الحساب', 'التصنيف'], example: 'asset' },
    { key: 'parentCode', ar: 'رقم الحساب الأب', en: 'Parent code', aliases: ['parent', 'parent code', 'parent_code', 'الحساب الاب', 'رقم الحساب الاب', 'الاب', 'الحساب الرئيسي'], example: '11' },
    { key: 'postable', ar: 'يقبل قيودًا', en: 'Postable', aliases: ['postable', 'is postable', 'detail', 'يقبل قيود', 'يقبل قيودا', 'حساب فرعي', 'تحليلي'], example: 'yes' }
  ],
  contacts: [
    { key: 'kind', ar: 'النوع', en: 'Kind', aliases: ['kind', 'type', 'customer supplier', 'النوع', 'التصنيف', 'عميل مورد'], example: 'customer' },
    { key: 'code', ar: 'الرمز', en: 'Code', aliases: ['code', 'customer code', 'supplier code', 'id', 'الرمز', 'الكود', 'رقم العميل', 'رقم المورد', 'رقم'], example: 'C-001' },
    { key: 'nameAr', ar: 'الاسم بالعربية', en: 'Arabic name', required: true, aliases: ['name ar', 'name_ar', 'name', 'arabic name', 'customer name', 'supplier name', 'الاسم', 'اسم العميل', 'اسم المورد', 'الاسم بالعربية'], example: 'شركة النور' },
    { key: 'nameEn', ar: 'الاسم بالإنجليزية', en: 'English name', aliases: ['name en', 'name_en', 'english name', 'الاسم بالانجليزية', 'الاسم الاجنبي'], example: 'Al Nour Co.' },
    { key: 'vatNumber', ar: 'الرقم الضريبي', en: 'VAT number', aliases: ['vat', 'vat number', 'vat no', 'tax number', 'tax id', 'trn', 'الرقم الضريبي', 'رقم ضريبي', 'رقم التسجيل الضريبي'], example: '300000000000003' },
    { key: 'phone', ar: 'الهاتف', en: 'Phone', aliases: ['phone', 'mobile', 'tel', 'telephone', 'الهاتف', 'رقم الهاتف', 'الجوال', 'رقم الجوال', 'موبايل', 'تلفون'], example: '0911111111' },
    { key: 'email', ar: 'البريد الإلكتروني', en: 'Email', aliases: ['email', 'e-mail', 'mail', 'البريد', 'البريد الالكتروني', 'ايميل'], example: 'info@example.com' },
    { key: 'address', ar: 'العنوان', en: 'Address', aliases: ['address', 'العنوان', 'عنوان'], example: 'دمشق' },
    { key: 'creditLimit', ar: 'حد الائتمان', en: 'Credit limit', aliases: ['credit limit', 'credit_limit', 'limit', 'حد الائتمان', 'سقف الائتمان', 'الحد الائتماني'], example: '5000' },
    { key: 'paymentTermsDays', ar: 'مدة السداد (أيام)', en: 'Payment terms (days)', aliases: ['payment terms', 'terms', 'payment terms days', 'days', 'مدة السداد', 'ايام السداد', 'شروط الدفع'], example: '30' }
  ],
  items: [
    { key: 'sku', ar: 'رمز الصنف', en: 'SKU', required: true, aliases: ['sku', 'item code', 'code', 'item no', 'product code', 'رمز الصنف', 'كود الصنف', 'رقم الصنف', 'الرمز', 'الكود'], example: 'P-001' },
    { key: 'nameAr', ar: 'الاسم بالعربية', en: 'Arabic name', required: true, aliases: ['name ar', 'name_ar', 'name', 'item name', 'product name', 'arabic name', 'اسم الصنف', 'الاسم', 'الاسم بالعربية', 'البيان'], example: 'قلم أزرق' },
    { key: 'nameEn', ar: 'الاسم بالإنجليزية', en: 'English name', aliases: ['name en', 'name_en', 'english name', 'الاسم بالانجليزية', 'الاسم الاجنبي'], example: 'Blue pen' },
    { key: 'barcode', ar: 'الباركود', en: 'Barcode', aliases: ['barcode', 'ean', 'upc', 'gtin', 'الباركود', 'باركود'], example: '6281000000011' },
    { key: 'unit', ar: 'الوحدة', en: 'Unit', aliases: ['unit', 'uom', 'الوحدة', 'وحدة'], example: 'pcs' },
    { key: 'isStock', ar: 'مخزني', en: 'Stock item', aliases: ['is stock', 'stock item', 'track stock', 'مخزني', 'صنف مخزني', 'يتبع المخزون'], example: 'yes' },
    { key: 'salePrice', ar: 'سعر البيع', en: 'Sale price', aliases: ['price', 'sale price', 'selling price', 'unit price', 'سعر البيع', 'السعر', 'سعر المفرق'], example: '2.50' },
    { key: 'vatPct', ar: 'نسبة الضريبة %', en: 'VAT %', aliases: ['vat %', 'vat pct', 'vat rate', 'tax rate', 'tax %', 'نسبة الضريبة', 'الضريبة', 'ضريبة'], example: '15' },
    { key: 'reorderPoint', ar: 'حد إعادة الطلب', en: 'Reorder point', aliases: ['reorder point', 'reorder level', 'min qty', 'حد اعادة الطلب', 'الحد الادنى', 'نقطة الطلب'], example: '10' },
    { key: 'openingQty', ar: 'الكمية الافتتاحية', en: 'Opening quantity', aliases: ['opening qty', 'opening quantity', 'qty', 'quantity', 'on hand', 'stock', 'الكمية', 'الكمية الافتتاحية', 'رصيد اول المدة', 'الرصيد الافتتاحي', 'المخزون'], example: '100' },
    { key: 'openingCost', ar: 'تكلفة الوحدة الافتتاحية', en: 'Opening unit cost', aliases: ['opening cost', 'unit cost', 'cost', 'cost price', 'التكلفة', 'تكلفة الوحدة', 'سعر التكلفة', 'سعر الشراء'], example: '1.20' },
    { key: 'warehouse', ar: 'رمز المستودع', en: 'Warehouse code', aliases: ['warehouse', 'warehouse code', 'store', 'المستودع', 'رمز المستودع', 'المخزن'], example: 'MAIN' }
  ],
  openingBalances: [
    { key: 'accountCode', ar: 'رقم الحساب', en: 'Account code', required: true, aliases: ['account code', 'account', 'code', 'account no', 'رقم الحساب', 'رمز الحساب', 'كود الحساب', 'الحساب', 'الرقم'], example: '1101' },
    { key: 'accountName', ar: 'اسم الحساب (للمراجعة)', en: 'Account name (for reference)', aliases: ['account name', 'name', 'description', 'اسم الحساب', 'الاسم', 'البيان'], example: 'الصندوق' },
    { key: 'debit', ar: 'مدين', en: 'Debit', aliases: ['debit', 'dr', 'مدين', 'المدين', 'رصيد مدين'], example: '5000' },
    { key: 'credit', ar: 'دائن', en: 'Credit', aliases: ['credit', 'cr', 'دائن', 'الدائن', 'رصيد دائن'], example: '' },
    { key: 'balance', ar: 'الرصيد (موجب=مدين، سالب=دائن)', en: 'Balance (+debit / −credit)', aliases: ['balance', 'opening balance', 'amount', 'الرصيد', 'رصيد', 'المبلغ', 'الرصيد الافتتاحي'], example: '' }
  ]
};

/** Best column for each field: exact alias match first, then a header that contains the alias; each column used once. */
export function autoMap(kind: ImportKind, headers: string[]): Record<string, number | null> {
  const norm = headers.map(stripMarks);
  const used = new Set<number>();
  const out: Record<string, number | null> = {};
  const defs = FIELDS[kind];
  for (const pass of [0, 1]) {
    for (const f of defs) {
      if (out[f.key] != null) continue;
      const al = f.aliases.map(stripMarks);
      const i = norm.findIndex((h, ix) => !used.has(ix) && h !== '' && (pass === 0 ? al.includes(h) : al.some((a) => a.length > 3 && h.includes(a))));
      if (i >= 0) { out[f.key] = i; used.add(i); }
    }
  }
  for (const f of defs) out[f.key] ??= null;
  return out;
}
