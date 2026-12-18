from flask import Flask

from stock import bp

app = Flask(__name__)
app.register_blueprint(bp, url_prefix="/stock")


@app.route("/health")
def health():
    return {"ok": True}
