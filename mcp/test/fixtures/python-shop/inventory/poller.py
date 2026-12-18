import json
import os

import boto3

import db

sqs = boto3.client("sqs")
RESTOCK_QUEUE_URL = os.environ["RESTOCK_QUEUE_URL"]


def poll_restock():
    while True:
        resp = sqs.receive_message(QueueUrl=RESTOCK_QUEUE_URL, WaitTimeSeconds=10)
        for msg in resp.get("Messages", []):
            body = json.loads(msg["Body"])
            db.reserve(body["sku"], -body["qty"])
            sqs.delete_message(QueueUrl=RESTOCK_QUEUE_URL, ReceiptHandle=msg["ReceiptHandle"])


if __name__ == "__main__":
    poll_restock()
