"""Start `verilizer mcp`, do the MCP initialize handshake and list the tools. Exits 0 when it answers with tools.
Usage: python3 mcp-handshake.py <verilizer command>"""
import json
import subprocess
import sys

proc = subprocess.Popen([sys.argv[1], "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr, text=True)


def send(msg):
    proc.stdin.write(json.dumps(msg) + "\n")
    proc.stdin.flush()


def answer(want_id):
    for line in proc.stdout:
        msg = json.loads(line)
        if msg.get("id") == want_id:
            return msg
    raise SystemExit("verilizer mcp closed without answering")


send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "install-check", "version": "1"}}})
init = answer(1)
print("server:", init["result"]["serverInfo"])
send({"jsonrpc": "2.0", "method": "notifications/initialized"})
send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
tools = [t["name"] for t in answer(2)["result"]["tools"]]
print(f"{len(tools)} tools:", ", ".join(sorted(tools)))
proc.stdin.close()
proc.terminate()
proc.wait(timeout=10)
if "analyze_repo" not in tools:
    raise SystemExit("analyze_repo is missing from the tools")
