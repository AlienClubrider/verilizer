import os

import asyncpg

DATABASE_URL = os.environ["DATABASE_URL"]


async def fetch_product(product_id: int) -> dict:
    conn = await asyncpg.connect(DATABASE_URL)
    row = await conn.fetchrow("SELECT * FROM products WHERE id = $1", product_id)
    await conn.close()
    return dict(row)


async def insert_product(body: dict) -> dict:
    conn = await asyncpg.connect(DATABASE_URL)
    row = await conn.fetchrow("INSERT INTO products (sku, name) VALUES ($1, $2) RETURNING *", body["sku"], body["name"])
    await conn.close()
    return dict(row)
