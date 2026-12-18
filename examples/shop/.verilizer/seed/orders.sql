-- Seed for db.orders: schema the services expect, plus two orders. Reset empties every table and runs this again.
CREATE TABLE IF NOT EXISTS orders (
  id serial PRIMARY KEY,
  sku text NOT NULL,
  qty int NOT NULL,
  status text NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS shipments (
  id serial PRIMARY KEY,
  order_id int NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO orders (sku, qty, status) VALUES ('MUG-1', 1, 'shipped'), ('TEE-2', 3, 'paid');
INSERT INTO shipments (order_id, status) VALUES (1, 'packed');
