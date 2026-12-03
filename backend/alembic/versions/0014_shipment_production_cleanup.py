"""Deduct at shipment; prune finished/cancelled jobs while retaining stock ledger.

Cleanup is intentionally irreversible. Legacy shipped orders retain the old
on-delivery deduction; existing delivered orders were already processed.
"""
from collections.abc import Sequence

from alembic import op

revision: str = "0014_shipment_production_cleanup"
down_revision: str | None = "0013_order_cancel_restore"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TABLE orders ADD COLUMN stock_deducted INTEGER NOT NULL DEFAULT 0 "
               "CONSTRAINT ck_orders_stock_deducted CHECK (stock_deducted IN (0,1))")
    op.execute("UPDATE orders SET stock_deducted=1 WHERE status='DELIVERED'")
    # Capture the high water mark before pruning so numbers are never reused.
    op.execute("CREATE TABLE production_job_sequence (id INTEGER PRIMARY KEY CHECK (id=1), "
               "last_number INTEGER NOT NULL CHECK (last_number >= 0)) STRICT")
    op.execute("INSERT INTO production_job_sequence SELECT 1, COALESCE(MAX(job_number),0) FROM production_jobs")
    # The latest finished job supplies reusable production recipes and costs.
    # Snapshot one compact recipe per product before deleting historic jobs.
    op.execute("CREATE TABLE production_recipes (product_id TEXT PRIMARY KEY "
               "REFERENCES inventory_items(id) ON DELETE CASCADE, unit_cost INTEGER NOT NULL "
               "CHECK(unit_cost >= 0)) STRICT")
    op.execute("CREATE TABLE production_recipe_filaments (id TEXT PRIMARY KEY, product_id TEXT NOT NULL "
               "REFERENCES production_recipes(product_id) ON DELETE CASCADE, position INTEGER NOT NULL, "
               "filament_item_id TEXT REFERENCES inventory_items(id) ON DELETE SET NULL, "
               "grams_per_unit INTEGER NOT NULL CHECK(grams_per_unit >= 0), "
               "unit_cost INTEGER NOT NULL CHECK(unit_cost >= 0)) STRICT")
    latest = ("SELECT j.id FROM production_jobs j WHERE j.status='DONE' AND j.product_item_id IS NOT NULL "
              "AND j.id=(SELECT q.id FROM production_jobs q WHERE q.status='DONE' "
              "AND q.product_item_id=j.product_item_id ORDER BY q.finished_at DESC, q.created_at DESC, q.id DESC LIMIT 1)")
    op.execute("INSERT INTO production_recipes SELECT product_item_id, unit_cost FROM production_jobs WHERE id IN (" + latest + ")")
    op.execute("INSERT INTO production_recipe_filaments SELECT f.id, j.product_item_id, f.position, "
               "f.filament_item_id, f.grams_per_unit, f.unit_cost FROM production_job_filaments f "
               "JOIN production_jobs j ON j.id=f.job_id WHERE j.id IN (" + latest + ") "
               "AND f.filament_item_id IS NOT NULL AND f.grams_per_unit > 0")
    op.execute("INSERT INTO production_recipe_filaments SELECT j.id, j.product_item_id, 0, j.filament_item_id, "
               "j.filament_grams, COALESCE(i.unit_price,0) FROM production_jobs j "
               "LEFT JOIN inventory_items i ON i.id=j.filament_item_id WHERE j.id IN (" + latest + ") "
               "AND j.filament_item_id IS NOT NULL AND j.filament_grams > 0 AND NOT EXISTS "
               "(SELECT 1 FROM production_recipe_filaments f WHERE f.product_id=j.product_item_id)")
    # Alembic migrations temporarily disable foreign keys, so cascade explicitly.
    op.execute("DELETE FROM production_job_filaments WHERE job_id IN "
               "(SELECT id FROM production_jobs WHERE status='CANCELLED' OR "
               "(status='DONE' AND (order_id IS NULL OR order_id IN "
               "(SELECT id FROM orders WHERE status IN ('SHIPPED','DELIVERED')))))")
    op.execute("DELETE FROM production_jobs WHERE status='CANCELLED' OR "
               "(status='DONE' AND (order_id IS NULL OR order_id IN "
               "(SELECT id FROM orders WHERE status IN ('SHIPPED','DELIVERED'))))")


def downgrade() -> None:
    op.execute("DROP TABLE production_recipe_filaments")
    op.execute("DROP TABLE production_recipes")
    op.execute("DROP TABLE production_job_sequence")
    op.execute("ALTER TABLE orders DROP COLUMN stock_deducted")
