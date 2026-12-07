"""Compare BLUE_BUSES in server.py with SL's current blue bus lines. Exits 1 and prints the new set when they differ.

Run: python backend/tools/check_blue_buses.py  (the monthly GitHub Action runs it too)
"""
import ast
import json
import pathlib
import sys
import urllib.request

URL = "https://transport.integration.sl.se/v1/lines?transport_authority_id=1"
SERVER = pathlib.Path(__file__).resolve().parents[1] / "server.py"


def saved():
    for node in ast.parse(SERVER.read_text()).body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == "BLUE_BUSES" for t in node.targets):
            return ast.literal_eval(node.value)
    sys.exit("BLUE_BUSES not found in server.py")


def current():
    with urllib.request.urlopen(URL, timeout=60) as r:
        lines = json.load(r).get("bus", [])
    found = {str(l["designation"]) for l in lines if l.get("group_of_lines") == "Blåbuss"}
    if not found:
        sys.exit("SL returned no blue bus lines; the API may have changed")  # never suggest emptying the list
    return found


def order(s):
    return sorted(s, key=lambda x: (len(x), x))


if __name__ == "__main__":
    old, new = saved(), current()
    if old == new:
        print(f"BLUE_BUSES is up to date ({len(new)} lines)")
        sys.exit(0)
    print("Added by SL:", order(new - old) or "none")
    print("Removed by SL:", order(old - new) or "none")
    print("Replace BLUE_BUSES in backend/server.py with:")
    print("BLUE_BUSES = {" + ", ".join(f'"{x}"' for x in order(new)) + "}")
    sys.exit(1)
