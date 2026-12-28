#!/usr/bin/env python3
"""Behavioural smoke test for migration 008 (restaurant)."""
import sys, os, sqlite3
sys.path.insert(0, os.path.dirname(__file__))
from verify_migrations import connect, run_migrations, bind_first_scope, Scope

db = connect(); run_migrations(db, plugins=['restaurant']); bind_first_scope(db)
ok = fail = 0
def expect(name, fn, err=None):
    global ok, fail
    try: fn(); res = err is None
    except (sqlite3.Error, AssertionError) as e:
        res = err is not None and err in str(e)
        if not res: print("   got:", repr(e))
    print(("PASS " if res else "FAIL ") + name); ok += res; fail += (not res)
def eq(q, args, want):
    got = db.execute(q, args).fetchone()[0]
    assert got == want, f"{q} -> {got!r}, want {want!r}"

co, br = Scope.company, Scope.branch
expect("kitchen_tickets kept (legacy KDS until step 0.19 repoints it at rest_check_lines)", lambda: eq("SELECT count(*) FROM sqlite_master WHERE name='kitchen_tickets'", (), 1))
expect("locations table never created", lambda: eq("SELECT count(*) FROM sqlite_master WHERE name='locations'", (), 0))
expect("HQ branch linked to MAIN warehouse + cost center", lambda: eq("SELECT (warehouse_id IS NOT NULL) + (cost_center_id IS NOT NULL) FROM branches WHERE id=?", (br,), 2))
expect("12 restaurant accounts seeded", lambda: eq("SELECT count(*) FROM accounts WHERE code IN ('1108','1109','2106','2107','4111','4112','4114','4301','4302','4303','5215','5216')", (), 12))
expect("restaurant settings seeded (18 keys)", lambda: eq("SELECT count(*) FROM company_settings WHERE key LIKE 'rest_%' OR key IN ('acc_card_clearing','acc_delivery_recv','acc_prepaid','acc_tips_payable','acc_food_sales','acc_beverage_sales','acc_service_revenue','acc_discounts','acc_comps','acc_staff_meals','acc_waste','acc_cash_over_short')", (), 18))
expect("4 channels + 2 menu categories seeded", lambda: eq("SELECT (SELECT count(*) FROM rest_channels)*10 + (SELECT count(*) FROM menu_categories)", (), 42))
expect("menu category revenue account resolved", lambda: eq("SELECT count(*) FROM menu_categories WHERE revenue_account_id IS NULL", (), 0))
expect("seeding left nothing in the sync outbox", lambda: eq("SELECT count(*) FROM sync_outbox WHERE state='capture' AND entity IN ('account','cost_center','branch','employee')", (), 0))

# employees rebuilt: payroll FKs still resolve
db.execute("INSERT INTO employees(code,name_ar,hire_date,basic_minor) VALUES ('E1','نادل','2026-01-01',300000)")
emp = db.execute("SELECT id FROM employees").fetchone()[0]
expect("employees has company scope", lambda: eq("SELECT company_id FROM employees WHERE id=?", (emp,), co))
expect("payroll tables still reference employees", lambda: eq("SELECT count(*) FROM pragma_foreign_key_list('payslips') WHERE \"table\"='employees'", (), 1))
expect("employee scope immutable", lambda: db.execute("UPDATE employees SET company_id='X' WHERE id=?", (emp,)), "SCOPE_VIOLATION")

# floor
db.execute("INSERT INTO dining_sections(branch_id,code,name_ar) VALUES (?,'S1','صالة')", (br,))
sec = db.execute("SELECT id FROM dining_sections").fetchone()[0]
db.execute("INSERT INTO dining_tables(branch_id,section_id,number) VALUES (?,?,'1')", (br, sec))
tbl = db.execute("SELECT id FROM dining_tables").fetchone()[0]
expect("duplicate table number in branch rejected", lambda: db.execute("INSERT INTO dining_tables(branch_id,section_id,number) VALUES (?,?,'1')", (br, sec)), "UNIQUE")

# shift + check lifecycle
db.execute("INSERT INTO rest_shifts(business_date,opened_by) VALUES ('2026-12-07','cashier1')")
sh = db.execute("SELECT id FROM rest_shifts").fetchone()[0]
expect("second open shift for same cashier rejected", lambda: db.execute("INSERT INTO rest_shifts(business_date,opened_by) VALUES ('2026-12-07','cashier1')"), "UNIQUE")
db.execute("INSERT INTO items(sku,name_ar,is_menu_item) VALUES ('D1','شاورما',1)"); item = db.execute("SELECT id FROM items WHERE sku='D1'").fetchone()[0]
rev = db.execute("SELECT id FROM accounts WHERE code='4111'").fetchone()[0]
db.execute("INSERT INTO rest_checks(check_no,table_id,channel,waiter,business_date,shift_id) VALUES (1,?, 'dine_in','w1','2026-12-07',?)", (tbl, sh))
chk = db.execute("SELECT id FROM rest_checks").fetchone()[0]
expect("check id is a ULID", lambda: eq("SELECT length(id) FROM rest_checks", (), 26))
expect("duplicate check_no in branch rejected", lambda: db.execute("INSERT INTO rest_checks(check_no,channel,waiter,business_date) VALUES (1,'takeaway','w1','2026-12-07')"), "UNIQUE")
expect("unknown channel rejected (FK)", lambda: (db.execute("INSERT INTO rest_checks(check_no,channel,waiter,business_date) VALUES (2,'nope','w1','2026-12-07')"), db.execute("PRAGMA foreign_key_check").fetchall() and (_ for _ in ()).throw(sqlite3.IntegrityError("FOREIGN KEY"))), "FOREIGN KEY")
db.execute("DELETE FROM rest_checks WHERE check_no=2") if db.execute("SELECT 1 FROM rest_checks WHERE check_no=2").fetchone() else None
expect("add check line", lambda: db.execute("INSERT INTO rest_check_lines(check_id,line_no,item_id,description,qty_milli,unit_price_minor,revenue_account_id) VALUES (?,1,?,'شاورما',1000,2500,?)", (chk, item, rev)))
db.execute("INSERT INTO rest_payments(check_id,shift_id,method,amount_minor,created_by) VALUES (?,?,'cash',2500,'cashier1')", (chk, sh))
db.execute("UPDATE rest_checks SET status='closed', gross_minor=2500, total_minor=2875, vat_minor=375, bill_no='B-T01-2026-0001' WHERE id=?", (chk,))
expect("closed check: change total rejected", lambda: db.execute("UPDATE rest_checks SET total_minor=1 WHERE id=?", (chk,)), "closed checks cannot be changed")
expect("closed check: add line rejected", lambda: db.execute("INSERT INTO rest_check_lines(check_id,line_no,item_id,description,qty_milli,unit_price_minor,revenue_account_id) VALUES (?,2,?,'x',1000,1,?)", (chk, item, rev)), "closed check")
expect("payment amount change rejected", lambda: db.execute("UPDATE rest_payments SET amount_minor=1"), "cannot be changed")
expect("payment delete rejected", lambda: db.execute("DELETE FROM rest_payments"), "cannot be deleted")
expect("closed check cannot be deleted", lambda: db.execute("DELETE FROM rest_checks WHERE id=?", (chk,)), "cannot be deleted")

# shift close / z numbering
db.execute("UPDATE rest_shifts SET status='closed', z_no='Z-HQ-2026-0001' WHERE id=?", (sh,))
expect("closed shift frozen", lambda: db.execute("UPDATE rest_shifts SET notes='x' WHERE id=?", (sh,)), "cannot be changed")
db.execute("INSERT INTO rest_shifts(business_date,opened_by) VALUES ('2026-12-08','cashier2')"); sh2 = db.execute("SELECT id FROM rest_shifts WHERE opened_by='cashier2'").fetchone()[0]
expect("duplicate Z number in branch rejected", lambda: db.execute("UPDATE rest_shifts SET z_no='Z-HQ-2026-0001' WHERE id=?", (sh2,)), "UNIQUE")

# gift cards
db.execute("INSERT INTO rest_prepaid(kind,code,initial_minor,balance_minor,sold_date,method) VALUES ('gift_card','GC1',5000,5000,'2026-12-07','cash')")
expect("gift card balance can't go negative", lambda: db.execute("UPDATE rest_prepaid SET balance_minor=-1"), "CHECK")
expect("duplicate gift card code rejected", lambda: db.execute("INSERT INTO rest_prepaid(kind,code,initial_minor,balance_minor,sold_date,method) VALUES ('gift_card','GC1',1,1,'2026-12-07','cash')"), "UNIQUE")

# recipes
db.execute("INSERT INTO items(sku,name_ar) VALUES ('ING','مكوّن')"); ing = db.execute("SELECT id FROM items WHERE sku='ING'").fetchone()[0]
db.execute("INSERT INTO recipes(item_id) VALUES (?)", (item,)); rc = db.execute("SELECT id FROM recipes").fetchone()[0]
expect("dish as own ingredient rejected", lambda: db.execute("INSERT INTO recipe_lines(recipe_id,line_no,ingredient_item_id,qty_milli) VALUES (?,1,?,100)", (rc, item)), "own ingredient")
expect("recipe line ok", lambda: db.execute("INSERT INTO recipe_lines(recipe_id,line_no,ingredient_item_id,qty_milli) VALUES (?,1,?,100)", (rc, ing)))

# cross-company / cross-branch guards
db.execute("INSERT INTO companies(code,legal_name_ar,base_currency) VALUES ('C2','شركة ٢','SAR')"); c2 = db.execute("SELECT id FROM companies WHERE code='C2'").fetchone()[0]
db.execute("INSERT INTO branches(company_id,code,name_ar) VALUES (?,'HQ','x')", (c2,)); b2 = db.execute("SELECT id FROM branches WHERE company_id=?", (c2,)).fetchone()[0]
db.execute("INSERT INTO rest_channels(company_id,code,name_ar,name_en) VALUES (?,'dine_in','x','x')", (c2,))
expect("company 2 check on company 1's table rejected", lambda: db.execute("INSERT INTO rest_checks(company_id,branch_id,check_no,table_id,channel,waiter,business_date) VALUES (?,?,1,?,'dine_in','w','2026-12-07')", (c2, b2, tbl)), "SCOPE_VIOLATION")
expect("company 2 may reuse check_no 1 (scoped uniqueness)", lambda: db.execute("INSERT INTO rest_checks(company_id,branch_id,check_no,channel,waiter,business_date) VALUES (?,?,1,'dine_in','w','2026-12-07')", (c2, b2)))
expect("company 2 payment against company 1's check rejected", lambda: db.execute("INSERT INTO rest_payments(company_id,branch_id,check_id,shift_id,method,amount_minor,created_by) VALUES (?,?,?,?,'cash',1,'x')", (c2, b2, chk, sh)), "SCOPE_VIOLATION")
expect("company 2 line using company 1's item rejected", lambda: db.execute("INSERT INTO rest_check_lines(check_id,line_no,item_id,description,qty_milli,unit_price_minor,revenue_account_id) SELECT id,1,?, 'x',1000,1,? FROM rest_checks WHERE company_id=?", (item, rev, c2)), "SCOPE_VIOLATION")
print(f"\n{ok} passed, {fail} failed"); sys.exit(1 if fail else 0)
