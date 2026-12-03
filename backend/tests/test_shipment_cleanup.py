"""Shipping posts stock once; obsolete jobs are physically removed safely."""
from decimal import Decimal

import pytest
from sqlalchemy import text

from app.services.errors import DomainError
from app.services.operations import OperationsService
from tests.order_helpers import create_order


async def create_item(client, name, kind, unit, quantity):
    response = await client.post("/api/v1/warehouse/items", json={
        "name": name, "kind": kind, "unit": unit, "quantity": quantity, "unit_price": "10",
    })
    assert response.status_code == 201, response.text
    return response.json()


async def create_job(client, filament, *, order=None, product=None, quantity="2"):
    data = {"product_name": "تولید آزمون", "quantity": quantity,
            "filament_item_id": filament["id"], "filament_grams": "1"}
    if order:
        data.update(order_id=order["id"], order_item_id=order["items"][0]["id"])
    if product:
        data["product_item_id"] = product["id"]
    response = await client.post("/api/v1/production/jobs", json=data)
    assert response.status_code == 201, response.text
    return response.json()


async def status(client, order, next_status):
    return await client.patch(f"/api/v1/orders/{order['id']}",
                              json={"version_id": order["version_id"], "status": next_status})


async def item_quantity(client, item_id):
    response = await client.get("/api/v1/warehouse/items")
    return Decimal(next(item["quantity"] for item in response.json() if item["id"] == item_id))


@pytest.mark.asyncio
async def test_shipping_deducts_actual_production_destination_once_and_prunes_jobs(client, database):
    order = await create_order(client, quantities=("2",))
    original_item = order["items"][0]["inventory_item_id"]
    filament = await create_item(client, "فیلامنت", "FILAMENT", "G", "100")
    other = await create_item(client, "محصول واقعی تولید", "PRODUCT", "PCS", "4")
    job = await create_job(client, filament, order=order, product=other)
    finish = await client.post(f"/api/v1/production/jobs/{job['id']}/finish")
    assert finish.status_code == 200, finish.text
    assert await item_quantity(client, other["id"]) == 6
    assert any(j["id"] == job["id"] for j in (await client.get("/api/v1/production/jobs")).json())
    ready = (await client.get(f"/api/v1/orders/{order['id']}")).json()
    assert ready["status"] == "READY"
    shipped = await status(client, ready, "SHIPPED")
    assert shipped.status_code == 200, shipped.text
    assert await item_quantity(client, other["id"]) == 4
    assert await item_quantity(client, original_item) == 12
    assert (await client.get(f"/api/v1/production/jobs/{job['id']}")).status_code == 404
    delivered = await status(client, shipped.json(), "DELIVERED")
    assert delivered.status_code == 200, delivered.text
    assert await item_quantity(client, other["id"]) == 4
    movements = (await client.get("/api/v1/warehouse/movements")).json()
    assert len([m for m in movements if m["reference_id"] == order["id"] and m["reason"] == "sale"]) == 1
    assert any(m["reference_id"] == job["id"] and m["reason"] == "production" for m in movements)
    with database.session() as session:
        assert session.execute(text("SELECT COUNT(*) FROM production_jobs WHERE id=:id"), {"id": job["id"]}).scalar() == 0
        assert session.execute(text("SELECT COUNT(*) FROM production_job_filaments WHERE job_id=:id"), {"id": job["id"]}).scalar() == 0


@pytest.mark.asyncio
async def test_cancel_and_standalone_finish_are_pruned_and_numbers_never_reused(client):
    filament = await create_item(client, "فیلامنت مستقل", "FILAMENT", "G", "100")
    cancelled = await create_job(client, filament)
    result = await client.post(f"/api/v1/production/jobs/{cancelled['id']}/cancel")
    assert result.status_code == 200 and result.json()["status"] == "CANCELLED"
    assert (await client.get(f"/api/v1/production/jobs/{cancelled['id']}")).status_code == 404
    job = await create_job(client, filament)
    assert job["job_number"] > cancelled["job_number"]
    done = await client.post(f"/api/v1/production/jobs/{job['id']}/finish")
    assert done.status_code == 200 and done.json()["status"] == "DONE"
    assert (await client.get(f"/api/v1/production/jobs/{job['id']}")).status_code == 404
    assert not (await client.get("/api/v1/production/jobs")).json()
    assert await item_quantity(client, done.json()["product_item_id"]) == 2
    next_job = await create_job(client, filament)
    assert next_job["job_number"] > job["job_number"]


@pytest.mark.asyncio
async def test_failed_dispatch_rolls_back_status_stock_and_cleanup(client, monkeypatch):
    order = await create_order(client)
    filament = await create_item(client, "فیلامنت خطا", "FILAMENT", "G", "100")
    job = await create_job(client, filament, order=order)
    assert (await client.post(f"/api/v1/production/jobs/{job['id']}/finish")).status_code == 200
    ready = (await client.get(f"/api/v1/orders/{order['id']}")).json()
    before = (await client.get("/api/v1/warehouse/movements")).json()
    original = OperationsService.move_stock

    def failing(self, item_id, data):
        if data.reason == "sale":
            raise DomainError("injected dispatch failure")
        return original(self, item_id, data)
    monkeypatch.setattr(OperationsService, "move_stock", failing)
    response = await status(client, ready, "SHIPPED")
    assert response.status_code == 400
    assert (await client.get(f"/api/v1/orders/{order['id']}")).json()["status"] == "READY"
    assert (await client.get(f"/api/v1/production/jobs/{job['id']}")).json()["status"] == "DONE"
    assert (await client.get("/api/v1/warehouse/movements")).json() == before


@pytest.mark.asyncio
async def test_shipment_twice_concurrently_deducts_only_once(client):
    import asyncio

    order = await create_order(client)
    item_id = order["items"][0]["inventory_item_id"]
    first, second = await asyncio.gather(status(client, order, "SHIPPED"), status(client, order, "SHIPPED"))
    assert sorted([first.status_code, second.status_code]) == [200, 409]
    assert await item_quantity(client, item_id) == 10
    sales = [m for m in (await client.get("/api/v1/warehouse/movements")).json()
             if m["reference_id"] == order["id"] and m["reason"] == "sale"]
    assert len(sales) == 1


@pytest.mark.asyncio
async def test_legacy_shipped_deducts_only_on_delivery(client, database):
    order = await create_order(client)
    item_id = order["items"][0]["inventory_item_id"]
    with database.session() as session:
        session.execute(text("UPDATE orders SET status='SHIPPED', stock_deducted=0 WHERE id=:id"), {"id": order["id"]})
    delivered = await status(client, order, "DELIVERED")
    assert delivered.status_code == 200, delivered.text
    assert await item_quantity(client, item_id) == 10


@pytest.mark.asyncio
async def test_cancelled_order_retains_done_jobs_for_restoration(client):
    order = await create_order(client)
    filament = await create_item(client, "فیلامنت بازگشت", "FILAMENT", "G", "100")
    job = await create_job(client, filament, order=order)
    assert (await client.post(f"/api/v1/production/jobs/{job['id']}/finish")).status_code == 200
    ready = (await client.get(f"/api/v1/orders/{order['id']}")).json()
    cancelled = await status(client, ready, "CANCELLED")
    assert cancelled.status_code == 200
    assert (await client.get(f"/api/v1/production/jobs/{job['id']}")).status_code == 200
    restored = await client.post(f"/api/v1/orders/{order['id']}/restore",
                                 json={"version_id": cancelled.json()["version_id"]})
    assert restored.status_code == 200 and restored.json()["status"] == "READY"
    shipped = await status(client, restored.json(), "SHIPPED")
    assert shipped.status_code == 200
    assert (await client.get(f"/api/v1/production/jobs/{job['id']}")).status_code == 404
