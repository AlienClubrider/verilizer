import requests

SHIPPING_API = "https://api.shipping.example.com/v1"


def create_label(order):
    return requests.post(f"{SHIPPING_API}/labels", json=order, timeout=5).json()


def notify(url, payload):
    return requests.post(url, json=payload, timeout=5)
