import os

import httpx

INVENTORY_URL = os.getenv("INVENTORY_URL", "http://inventory:5000")


async def level(sku: str) -> int:
    async with httpx.AsyncClient() as client:
        r = await client.get(f"{INVENTORY_URL}/stock/{sku}")
    return r.json()["level"]


def level_sync(sku: str) -> int:
    return httpx.get(f"{INVENTORY_URL}/stock/{sku}").json()["level"]
