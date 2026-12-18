import os

import pymysql


def connect():
    return pymysql.connect(
        host=os.environ["MYSQL_HOST"],
        user=os.environ.get("MYSQL_USER", "inventory"),
        password=os.environ["MYSQL_PASSWORD"],
        database="inventory",
    )


def level(sku):
    with connect() as conn, conn.cursor() as cur:
        cur.execute("SELECT level FROM stock WHERE sku = %s", (sku,))
        row = cur.fetchone()
        return row[0] if row else 0


def reserve(sku, qty):
    with connect() as conn, conn.cursor() as cur:
        cur.execute("UPDATE stock SET level = level - %s WHERE sku = %s", (qty, sku))
        conn.commit()
