from fastapi import FastAPI

from app.routers import products

app = FastAPI(title="catalog")
app.include_router(products.router, prefix="/api")


@app.get("/health")
def health():
    return {"ok": True}
