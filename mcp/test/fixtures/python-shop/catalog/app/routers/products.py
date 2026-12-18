from fastapi import APIRouter

from app import db, stock
from app.cache import cache

router = APIRouter(prefix="/products")


@router.get("/{product_id}")
async def get_product(product_id: int):
    cached = cache.get(f"product:{product_id}")
    if cached:
        return cached
    row = await db.fetch_product(product_id)
    row["in_stock"] = await stock.level(row["sku"])
    return row


@router.post("")
async def create_product(body: dict):
    return await db.insert_product(body)
