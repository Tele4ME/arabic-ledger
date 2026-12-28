#!/usr/bin/env python3
"""Behavioural smoke test for migration 007 (manufacturing): scope guards, state machine, append-only logs, merged CHECKs."""
import sys, os, sqlite3
sys.path.insert(0, os.path.dirname(__file__))
from verify_migrations import connect, run_migrations, bind_first_scope, Scope

db = connect(); run_migrations(db, plugins=['factory']); bind_first_scope(db)
ok = fail = 0
def expect(name, fn, err=None):
    global ok, fail
    try:
        fn()
        res = err is None
    except sqlite3.Error as e:
        res = err is not None and err in str(e)
        if not res: print("   got:", e)
    print(("PASS " if res else "FAIL ") + name); ok += res; fail += (not res)

co, br = Scope.company, Scope.branch
db.execute("INSERT INTO warehouses(code,name_ar,branch_id) VALUES ('W1','مستودع',?)", (br,))
db.execute("INSERT INTO items(sku,name_ar) VALUES ('RM','خام')"); db.execute("INSERT INTO items(sku,name_ar) VALUES ('FG','منتج')")
rm = db.execute("SELECT id FROM items WHERE sku='RM'").fetchone()[0]; fg = db.execute("SELECT id FROM items WHERE sku='FG'").fetchone()[0]
wh = db.execute("SELECT id FROM warehouses WHERE code='W1'").fetchone()[0]
db.execute("INSERT INTO work_centers(code,name_ar) VALUES ('WC1','تجميع')")
db.execute("INSERT INTO boms(code,item_id,name_ar,output_qty_milli) VALUES ('B1',?,'وصفة',1000)", (fg,))
bom = db.execute("SELECT id FROM boms").fetchone()[0]

expect("new accounts seeded for MAIN", lambda: (_ for _ in ()).throw(AssertionError()) if db.execute("SELECT count(*) FROM accounts WHERE code IN ('1107','5212','5213','5214')").fetchone()[0] != 4 else None)
expect("mfg settings seeded per company", lambda: (_ for _ in ()).throw(AssertionError()) if db.execute("SELECT count(*) FROM company_settings WHERE key IN ('acc_wip','mfg_costing')").fetchone()[0] != 2 else None)
expect("seeded accounts leave no sync capture rows", lambda: (_ for _ in ()).throw(AssertionError()) if db.execute("SELECT count(*) FROM sync_outbox WHERE entity='account' AND entity_id IN (SELECT uid FROM accounts WHERE code='1107')").fetchone()[0] else None)
expect("BOM self-component rejected", lambda: db.execute("INSERT INTO bom_components(bom_id,line_no,item_id,qty_milli) VALUES (?,1,?,1000)", (bom, fg)), "own BOM")
expect("BOM component ok", lambda: db.execute("INSERT INTO bom_components(bom_id,line_no,item_id,qty_milli) VALUES (?,1,?,2000)", (bom, rm)))
expect("second active BOM for same item rejected", lambda: db.execute("INSERT INTO boms(code,item_id,name_ar,output_qty_milli) VALUES ('B2',?,'x',1000)", (fg,)), "UNIQUE")

def mo(num): db.execute("INSERT INTO production_orders(number,bom_id,item_id,planned_qty_milli,order_date,warehouse_id,materials_warehouse_id) VALUES (?,?,?,5000,'2026-12-07',?,?)", (num, bom, fg, wh, wh))
expect("production order insert (ULID id, scope defaults)", lambda: mo("MO-T01-2026-0001"))
oid = db.execute("SELECT id FROM production_orders").fetchone()[0]
print("   order id length:", len(oid))
expect("duplicate number per company rejected", lambda: mo("MO-T01-2026-0001"), "UNIQUE")
expect("draft → completed rejected", lambda: db.execute("UPDATE production_orders SET status='completed' WHERE id=?", (oid,)), "invalid production order status transition")
expect("draft → released ok", lambda: db.execute("UPDATE production_orders SET status='released' WHERE id=?", (oid,)))
expect("released → draft rejected", lambda: db.execute("UPDATE production_orders SET status='draft' WHERE id=?", (oid,)), "invalid production order status transition")
expect("log insert ok", lambda: db.execute("INSERT INTO production_material_log(order_id,item_id,log_date,qty_milli,value_minor) VALUES (?,?,'2026-12-07',2000,500)", (oid, rm)))
expect("log update rejected (append-only)", lambda: db.execute("UPDATE production_material_log SET qty_milli=1"), "append-only")
expect("released order cannot be deleted", lambda: db.execute("DELETE FROM production_orders WHERE id=?", (oid,)), "only draft")
expect("released → completed ok", lambda: db.execute("UPDATE production_orders SET status='completed' WHERE id=?", (oid,)))
expect("completed order frozen", lambda: db.execute("UPDATE production_orders SET notes='x' WHERE id=?", (oid,)), "cannot be changed")
mo("MO-T01-2026-0002"); did = db.execute("SELECT id FROM production_orders WHERE number='MO-T01-2026-0002'").fetchone()[0]
expect("scope immutable on a draft order (company_id)", lambda: db.execute("UPDATE production_orders SET company_id='X' WHERE id=?", (did,)), "SCOPE_VIOLATION")

# second company: cross-company references must be refused
db.execute("INSERT INTO companies(code,legal_name_ar,base_currency) VALUES ('C2','شركة ٢','SAR')")
c2 = db.execute("SELECT id FROM companies WHERE code='C2'").fetchone()[0]
db.execute("INSERT INTO branches(company_id,code,name_ar) VALUES (?,'HQ','x')", (c2,)); b2 = db.execute("SELECT id FROM branches WHERE company_id=?", (c2,)).fetchone()[0]
expect("cross-company order (company 2 uses company 1's BOM) rejected",
       lambda: db.execute("INSERT INTO production_orders(company_id,branch_id,number,bom_id,item_id,planned_qty_milli,order_date,warehouse_id,materials_warehouse_id) VALUES (?,?,'MO-X',?,?,1000,'2026-12-07',?,?)", (c2, b2, bom, fg, wh, wh)), "SCOPE_VIOLATION")
expect("stock move with production_issue kind accepted", lambda: db.execute("INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor) VALUES (?,?,'2026-12-07','production_issue',-1000,-250)", (rm, wh)))
expect("stock move with restaurant_usage kind accepted", lambda: db.execute("INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor) VALUES (?,?,'2026-12-07','restaurant_usage',-1000,-250)", (rm, wh)))
expect("stock move with a malformed kind rejected (valid kinds are declared by core/plugins in the app layer)", lambda: db.execute("INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor) VALUES (?,?,'2026-12-07','Bogus Kind!',1,1)", (rm, wh)), "CHECK")
expect("stock move text source_id", lambda: db.execute("INSERT INTO stock_moves(item_id,warehouse_id,move_date,kind,qty_milli,value_minor,source_type,source_id) VALUES (?,?,'2026-12-07','adjustment',1,1,'production_order',?)", (rm, wh, oid)))
expect("outbox capture still fires for stock moves", lambda: (_ for _ in ()).throw(AssertionError()) if db.execute("SELECT count(*) FROM sync_outbox WHERE entity='stock_move'").fetchone()[0] < 3 else None)
for role in ("production","restaurant_manager","branch_manager","kitchen"):
    expect(f"user role {role} accepted", lambda r=role: db.execute("INSERT INTO users(username,display_name,role,password_hash) VALUES (?,?,?,'h')", (r, r, r)))
expect("malformed role rejected (which roles exist is decided by core + enabled plugins in the app layer)", lambda: db.execute("INSERT INTO users(username,display_name,role,password_hash) VALUES ('z','z','Root User!','h')"), "CHECK")
print(f"\n{ok} passed, {fail} failed"); sys.exit(1 if fail else 0)
