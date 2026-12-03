"""Upgrade a real 0013 database without changing historical stock or orders."""
import sqlite3
from contextlib import closing

from alembic import command
from tests.test_catalog_migration import cfg


def test_migration_prunes_only_requested_rows_and_preserves_movements(db_path):
    command.upgrade(cfg(), "0013_order_cancel_restore")
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        now = "2026-10-14T00:00:00Z"
        for n, status in enumerate(("READY", "SHIPPED", "DELIVERED", "CANCELLED"), 1):
            db.execute("INSERT INTO orders(id,order_number,order_date,customer_name,status,created_at,updated_at) "
                       "VALUES (?,?,?,?,?,?,?)", (f"o{n}", n, "2026-10-14", "مشتری", status, now, now))
        for n, (status, order_id) in enumerate((("DONE", "o1"), ("DONE", "o2"), ("DONE", "o3"),
                                                 ("DONE", "o4"), ("DONE", None), ("CANCELLED", "o1"),
                                                 ("PLANNED", "o1")), 1):
            db.execute("INSERT INTO production_jobs(id,job_number,order_id,product_name,status,created_at,updated_at) "
                       "VALUES (?,?,?,?,?,?,?)", (f"j{n}", n, order_id, "محصول", status, now, now))
        db.execute("INSERT INTO inventory_items(id,name,kind,unit,quantity,min_quantity,unit_price,created_at,updated_at) "
                   "VALUES ('p','محصول','PRODUCT','PCS',123456,0,0,?,?)", (now, now))
        db.execute("INSERT INTO inventory_items(id,name,kind,unit,quantity,min_quantity,unit_price,created_at,updated_at) "
                   "VALUES ('spool','فیلامنت','FILAMENT','G',100000,0,10000,?,?)", (now, now))
        db.execute("UPDATE production_jobs SET product_item_id='p', unit_cost=345600 WHERE id='j2'")
        db.execute("INSERT INTO stock_movements(id,item_id,kind,quantity,reason,reference_id,occurred_at,created_at) "
                   "VALUES ('m','p','IN',10000,'production','j2','2026-10-14',?)", (now,))
        db.execute("INSERT INTO production_job_filaments(id,job_id,position,filament_item_id,grams_per_unit,unit_cost,created_at) "
                   "VALUES ('f','j2',0,'spool',10000,70000,?)", (now,))
    command.upgrade(cfg(), "head")
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute("SELECT id FROM production_jobs ORDER BY id").fetchall() == [("j1",), ("j4",), ("j7",)]
        assert db.execute("SELECT id,stock_deducted FROM orders ORDER BY id").fetchall() == [("o1", 0), ("o2", 0), ("o3", 1), ("o4", 0)]
        assert db.execute("SELECT quantity FROM inventory_items WHERE id='p'").fetchone() == (123456,)
        assert db.execute("SELECT reference_id FROM stock_movements WHERE id='m'").fetchone() == ("j2",)
        assert db.execute("SELECT COUNT(*) FROM production_job_filaments").fetchone() == (0,)
        assert db.execute("SELECT last_number FROM production_job_sequence").fetchone() == (7,)
        assert db.execute("SELECT product_id,unit_cost FROM production_recipes").fetchall() == [("p", 345600)]
        assert db.execute("SELECT filament_item_id,grams_per_unit,unit_cost FROM production_recipe_filaments").fetchall() == [("spool", 10000, 70000)]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
