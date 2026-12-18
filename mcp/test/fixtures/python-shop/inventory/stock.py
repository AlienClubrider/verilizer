from flask import Blueprint, request

import db
import shipping

bp = Blueprint("stock", __name__)


@bp.route("/<sku>", methods=["GET"])
def stock_level(sku):
    return {"sku": sku, "level": db.level(sku)}


@bp.route("/reserve", methods=["POST"])
def reserve():
    body = request.get_json()
    db.reserve(body["sku"], body["qty"])
    shipping.create_label(body)
    return {"ok": True}
