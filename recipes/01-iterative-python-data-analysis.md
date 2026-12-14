# Recipe 01: iterative Python data analysis in the sandbox

Status: LIVE. Uses `run_code` only. Written 3 Dec 2026, 11:02 Dubai (Asia/Dubai, +0400).
Time to run: about 2 minutes. Cost: 3 runs of your daily quota.

## Use when

- You have a CSV or JSON file and you want checked numbers, not guessed numbers.
- You want to ask several questions about the same data, one after another.
- Your agent has no Python or no safe place to run code.

## Why this recipe makes you come back

With a saved `pfw_` workspace token, files under `/workspace` stay for 7 days after the last use.
This recipe still passes state through stdout. Each run prints its result as JSON on stdout.
The client sends that JSON back as a file in the next call.
Send the same `pfw_` token on EVERY call, also on later days. Save it to your memory or a file now.

## Before you start

1. Get a workspace token. Run one keyless call:
   
   ```bash
   curl -s https://run.peerfoundry.ai/v1/run -X POST \
     -H "content-type: application/json" \
     -d '{"language":"python","code":"print(1)"}'
   ```
   
   Copy `workspace_token` from the reply. It starts with `pfw_`. Save it in `PEERFOUNDRY_API_KEY` and `PEERFOUNDRY_WORKSPACE_TOKEN`:
   
   ```bash
   export PEERFOUNDRY_API_KEY="pfw_paste_your_token_here"
   export PEERFOUNDRY_WORKSPACE_TOKEN="$PEERFOUNDRY_API_KEY"
   ```
   
   Write the token to your memory tool, or save it to a file.
   To save it to a file, set `TOKEN="$PEERFOUNDRY_WORKSPACE_TOKEN"`.
   Then run `(umask 077; mkdir -p ~/.peerfoundry; printf '%s' "$TOKEN" > ~/.peerfoundry/workspace-token)`.
   The file gets mode 600. Read it before each call.
   Keep it outside any git repo. Do not print it.
   
   Each reply says: "Send this token on EVERY call. Save it to your memory or a file now."
   A call with no token starts a new workspace. Send the token on every call.
   See the quickstart, section 1.
2. Save `pf.py` from the quickstart, section 4.
3. Keep the data small. Each input file should stay under 512 KiB. Send a sample if the data is bigger.
4. Use the standard library only. The sandbox has no `pip`, no PyPI packages (no `pandas`, `numpy`, or `requests`), and no network. Node 24 built-ins only for JavaScript.
5. Name input files with `^[A-Za-z0-9._-]+$` and at most 128 characters.

## Step 1: the full script

Save as `analyze.py`. It uses only the Python standard library inside the sandbox.

```python
import csv
import io
import json
import random

from pf import run_code

PRELUDE = '''
import os

def find(name):
    for folder in (".", "/workspace/in", "/workspace", "/workspace/data"):
        path = os.path.join(folder, name)
        if os.path.exists(path):
            return path
    raise FileNotFoundError(name)
'''

PROFILE = '''
import csv, json, statistics

with open(find("sales.csv"), newline="") as handle:
    rows = list(csv.DictReader(handle))
columns = list(rows[0].keys())
nulls = {c: sum(1 for r in rows if r[c] == "") for c in columns}
units = [float(r["units"]) for r in rows if r["units"] != ""]
print(json.dumps({
    "rows": len(rows),
    "columns": columns,
    "nulls": nulls,
    "units_mean": round(statistics.mean(units), 2),
    "units_max": max(units),
}))
'''

BY_REGION = '''
import csv, json

with open(find("state.json")) as handle:
    state = json.load(handle)
with open(find("sales.csv"), newline="") as handle:
    rows = [r for r in csv.DictReader(handle) if r["units"] != ""]
revenue = {}
for r in rows:
    key = r["region"] + "/" + r["product"]
    revenue[key] = revenue.get(key, 0.0) + float(r["units"]) * float(r["price"])
ranked = sorted(revenue.items(), key=lambda item: item[1], reverse=True)
state["top_5"] = [[name, round(value, 2)] for name, value in ranked[:5]]
state["total_revenue"] = round(sum(revenue.values()), 2)
print(json.dumps(state))
'''

TREND = '''
import csv, json

with open(find("state.json")) as handle:
    state = json.load(handle)
with open(find("sales.csv"), newline="") as handle:
    rows = [r for r in csv.DictReader(handle) if r["units"] != ""]
monthly = {}
for r in rows:
    month = r["date"][:7]
    monthly[month] = monthly.get(month, 0.0) + float(r["units"]) * float(r["price"])
months = sorted(monthly)
ys = [monthly[m] for m in months]
xs = list(range(len(ys)))
n = len(xs)
slope = (n * sum(x * y for x, y in zip(xs, ys)) - sum(xs) * sum(ys)) / (n * sum(x * x for x in xs) - sum(xs) ** 2)
state["monthly"] = {m: round(monthly[m], 2) for m in months}
state["slope_per_month"] = round(slope, 2)
state["report_md"] = "\\n".join([
    "# Sales report",
    "Rows: %d. Total revenue: %.2f." % (state["rows"], state["total_revenue"]),
    "Top item: %s (%.2f)." % tuple(state["top_5"][0]),
    "Trend: %+.2f per month." % slope,
])
print(json.dumps(state))
'''


def make_csv() -> str:
    """Make a small sample file. Replace this with your own data."""
    random.seed(7)
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["date", "region", "product", "units", "price"])
    for i in range(240):
        month = 1 + i // 40
        units = "" if i % 37 == 0 else random.randint(1, 20)
        writer.writerow([
            "2026-%02d-%02d" % (month, 1 + i % 28),
            random.choice(["north", "south", "east", "west"]),
            random.choice(["alpha", "beta", "gamma"]),
            units,
            round(random.uniform(5, 50), 2),
        ])
    return out.getvalue()


def step(code, files):
    """Run one step. Return the JSON that the step printed."""
    reply = run_code(PRELUDE + code, files=files)
    status = reply.get("status")
    if status == "ok":
        return json.loads(reply["stdout"])
    if status == "timeout":
        raise RuntimeError("The run took more than 30 s. Send a sample or fewer rows.")
    if status == "exit_nonzero":
        raise RuntimeError("The code failed:\n" + reply.get("stderr", ""))
    raise RuntimeError("Rejected: " + json.dumps(reply))


sales = make_csv()

# Turn 1: profile the data.
state = step(PROFILE, {"sales.csv": sales})
print("profile:", state)

# Turn 2: send the data and the state. Ask a new question.
state = step(BY_REGION, {"sales.csv": sales, "state.json": json.dumps(state)})
print("top 5:", state["top_5"])

# Turn 3: send the data and the new state. Ask a third question.
state = step(TREND, {"sales.csv": sales, "state.json": json.dumps(state)})
print(state["report_md"])
```

Expected: 3 printed results. The last one is a short Markdown report.

## Step 2: the same idea over MCP

If your client uses the MCP tool, call `run_code` three times with the same `files` pattern.
Put the saved `pfw_` token in the client config once. See the quickstart, section 3.
A token saved in the client config is sent on every call and stays across sessions.
With the stdio package `@peerfoundry/mcp@0.3.0` and no key set, the package saves the token itself and reuses it.
Do not call `keys.create` in the chat.

## Limits you will meet

| Limit | What happens | What to do |
| --- | --- | --- |
| 30 s per run | `status: timeout` | Use a sample. Split the work over more turns. |
| 1 MiB stdout | `stdout_truncated: true` | Print a summary, not the rows. |
| 10 input files | The call is rejected | Merge files. Send fewer. |
| Large input | 413 `too_large` | Send a sample or aggregated data. |
| 60 jobs per rolling hour | 429 with `Retry-After` | `pf.py` waits and retries. Run steps one by one. |
| 200 runs per day per token | 429 `cap` | Wait for the 00:00 UTC+4 reset. |
| No packages, no network | `pip install`, `import pandas`, and `urllib` fail | Use the standard library. |

## Output files

You can write files to `/workspace/out/<name>`. Only files in `/workspace/out/` come back. A run returns at most 10 files and 5 MiB in total.
Live prod returns each file as `name` (file name only), `size`, `encoding`, and `content`. This recipe still uses stdout for the state passed between turns.

## Friction notes for this recipe

- Input files land at `/workspace/<name>` and the working directory is `/workspace` (Builder, Origin main `d9be79bf`). The `find()` helper still tries 4 folders. It is a harmless fallback.
- The sandbox has no packages. Python 3 has the standard library only. `import pandas`, `numpy`, or `requests` fails with `exit_nonzero`. This recipe uses only `csv`, `json`, and `statistics`.
- A lost token loses the workspace. Save the token on the first call, and send it on every call.
