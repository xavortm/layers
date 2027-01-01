#!/usr/bin/env python3
"""
Generate minimalist benchmark charts for `layers`
using strictly black, white, grayscale, and Google Blue (#1A73E8).

  1. benchmarks/chart-token-savings.png  — Tabular diverging bar chart (wins + honest losses)
  2. benchmarks/chart-multimetric.png    — 3-column multi-metric breakdown on flagship large repos
  3. benchmarks/chart-languages.png      — All 16 languages: indexing speed, slice latency & token savings

Run:
    uv run --with matplotlib --with numpy benchmarks/generate_chart.py
"""

import json
from pathlib import Path
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle

OUT_DIR = Path(__file__).resolve().parent
CHART_1 = OUT_DIR / "chart-token-savings.png"
CHART_2 = OUT_DIR / "chart-multimetric.png"
CHART_3 = OUT_DIR / "chart-languages.png"
LANG_METRICS = OUT_DIR / "metrics-languages-mcp.json"

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["SF Pro Display", "Helvetica Neue", "Arial", "DejaVu Sans"],
})

WHITE = "#FFFFFF"
BLACK = "#111111"
GRAY_DARK = "#444444"
GRAY_MID = "#767676"
GRAY_RULE = "#E0E0E0"
GRAY_TRACK = "#F0F0F0"
GOOGLE_BLUE = "#1A73E8"


def draw_rect(ax, x, y, w, h, facecolor, zorder=4):
    if abs(w) < 1e-6:
        return
    x0 = x if w >= 0 else x + w
    ax.add_patch(Rectangle((x0, y - h / 2.0), abs(w), h, facecolor=facecolor, edgecolor="none", zorder=zorder))


def draw_chart_1_token_savings() -> None:
    fig = plt.figure(figsize=(14.0, 7.2), dpi=240, facecolor=WHITE)
    ax = fig.add_axes([0.0, 0.0, 1.0, 1.0], facecolor=WHITE)
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 100)
    ax.axis("off")

    # Header
    ax.text(3.5, 93.5, "Input Token Savings vs. Standard Tools (No MCP)", fontsize=21, fontweight="bold", color=BLACK, va="top")
    ax.text(
        3.5, 88.0,
        "Isolated side-by-side runs (Gemini Hydrogen Medium, 100% pass rate). Negative = tokens saved vs. no MCP.",
        fontsize=10.2, color=GRAY_MID, va="top",
    )

    # Column headers
    hdr_y = 80.5
    ax.text(3.5, hdr_y, "BENCHMARK", fontsize=8.0, fontweight="bold", color=GRAY_MID, va="center")
    ax.text(28.0, hdr_y, "FILE SIZE", fontsize=8.0, fontweight="bold", color=GRAY_MID, va="center")
    ax.text(40.5, hdr_y, "REPO SIZE", fontsize=8.0, fontweight="bold", color=GRAY_MID, va="center")
    ax.text(76.5, hdr_y, "INPUT TOKEN DELTA VS. NO MCP", fontsize=8.0, fontweight="bold", color=GRAY_MID, ha="center", va="center")
    ax.plot([3.5, 96.5], [77.8, 77.8], color=BLACK, linewidth=1.0, zorder=3)

    # Bar coordinate mapping: [-52%, +66%] -> x in [58.5, 95.0]
    bar_x_min, bar_x_max = 58.5, 95.0
    pct_min, pct_max = -52.0, 66.0

    def pct_to_x(p: float) -> float:
        return bar_x_min + (p - pct_min) / (pct_max - pct_min) * (bar_x_max - bar_x_min)

    x0 = pct_to_x(0.0)

    # Minimal vertical gridlines
    for tick in [-40, -20, 0, 20, 40, 60]:
        tx = pct_to_x(tick)
        lw = 1.0 if tick == 0 else 0.6
        col = BLACK if tick == 0 else GRAY_RULE
        ax.plot([tx, tx], [12.5, 76.0], color=col, linewidth=lw, zorder=2)
        lbl = f"{tick:+d}%" if tick != 0 else "0%"
        ax.text(tx, 10.0, lbl, fontsize=8.0, color=GRAY_MID, ha="center", va="center")

    # Section 1
    ax.text(3.5, 74.6, "LARGE FILES & MULTI-FILE  (layers wins)", fontsize=7.8, fontweight="bold", color=GOOGLE_BLUE, va="center")

    rows_win = [
        ("enterprise-erp", "TS · 3 multi-file tasks", "~1,000 lines/file", "12.1k LOC · 26 files", -37.0, "420k -> 264k"),
        ("go-erp", "Go · 3 multi-file tasks", "1k-1.9k lines/file", "8.1k LOC · multi-pkg", -28.2, "439k -> 315k"),
        ("valyala/fasthttp", "Go · OSS · Peek + HasHeader", "5,507-line file", "126.8k LOC · 217 files", -22.7, "201k -> 156k"),
        ("colinhacks/zod", "TS · OSS · ZodString edit", "5,477-line file", "15.9k LOC · 84 files", -12.6, "164k -> 144k"),
        ("tidwall/gjson", "Go · OSS · @count modifier", "3,846-line file", "6.9k LOC · 2 files", -0.1, "172k -> 172k"),
    ]

    rows_loss = [
        ("erp-purchaseOrderRef", "TS · exact files named (CLI)", "~1,000 lines/file", "12.1k LOC · 5 files", +35.2, "168k -> 228k"),
        ("Small TS repos", "TS · 4 tasks (CLI)", "~80-150 lines/file", "1.2k LOC · 15 files", +49.2, "100k -> 149k*"),
    ]

    def draw_row(y, name, sub, file_sz, repo_sz, delta, tok_str):
        ax.text(3.5, y + 1.0, name, fontsize=10.2, fontweight="bold", color=BLACK, va="center")
        ax.text(3.5, y - 1.5, sub, fontsize=8.0, color=GRAY_MID, va="center")
        ax.text(28.0, y, file_sz, fontsize=9.0, fontweight="bold", color=BLACK, va="center")
        ax.text(40.5, y, repo_sz, fontsize=8.6, color=GRAY_DARK, va="center")

        bx = pct_to_x(delta)
        bw = bx - x0
        bcol = GOOGLE_BLUE if delta <= 0 else BLACK
        draw_rect(ax, x0, y, bw, 3.2, bcol, zorder=4)

        if delta <= -4:
            ax.text(bx - 0.8, y, f"{delta:+.1f}%", fontsize=9.2, fontweight="bold", color=GOOGLE_BLUE, ha="right", va="center", zorder=5)
            ax.text(x0 + 0.9, y, tok_str, fontsize=8.0, color=GRAY_MID, ha="left", va="center", zorder=5)
        elif delta <= 0:
            ax.text(x0 - 0.9, y, f"{delta:+.1f}%", fontsize=8.8, fontweight="bold", color=GRAY_DARK, ha="right", va="center", zorder=5)
            ax.text(x0 + 0.9, y, tok_str, fontsize=8.0, color=GRAY_MID, ha="left", va="center", zorder=5)
        else:
            ax.text(bx + 0.8, y, f"{delta:+.1f}%", fontsize=9.2, fontweight="bold", color=BLACK, ha="left", va="center", zorder=5)
            ax.text(x0 - 0.9, y, tok_str, fontsize=8.0, color=GRAY_MID, ha="right", va="center", zorder=5)

    win_ys = [68.8, 60.2, 51.6, 43.0, 34.4]
    for i, (y, r) in enumerate(zip(win_ys, rows_win)):
        draw_row(y, *r)
        if i < len(win_ys) - 1:
            ax.plot([3.5, 56.5], [y - 4.3, y - 4.3], color=GRAY_RULE, linewidth=0.6, zorder=1)

    # Section divider
    ax.plot([3.5, 96.5], [29.8, 29.8], color=BLACK, linestyle="--", linewidth=0.8, zorder=2.5)
    ax.text(3.5, 27.0, "SMALL FILES & KNOWN PATHS VIA CLI  (No MCP wins — skip layers)", fontsize=7.8, fontweight="bold", color=BLACK, va="center")

    loss_ys = [21.8, 14.8]
    for i, (y, r) in enumerate(zip(loss_ys, rows_loss)):
        draw_row(y, *r)
        if i < len(loss_ys) - 1:
            ax.plot([3.5, 56.5], [y - 3.5, y - 3.5], color=GRAY_RULE, linewidth=0.6, zorder=1)

    ax.text(
        3.5, 4.2,
        "*Small TS repos (ledger-api + task-engine) shows uncached input delta.  Blue = layers saves tokens, Black = No MCP wins.  Data: benchmarks/*.json",
        fontsize=8.2, color=GRAY_MID, va="center",
    )

    fig.savefig(CHART_1, dpi=240, facecolor=WHITE)
    plt.close(fig)
    print(f"Wrote {CHART_1}")


def draw_chart_2_multimetric() -> None:
    fig = plt.figure(figsize=(14.0, 6.4), dpi=240, facecolor=WHITE)
    ax = fig.add_axes([0.0, 0.0, 1.0, 1.0], facecolor=WHITE)
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 100)
    ax.axis("off")

    # Header
    ax.text(3.5, 93.5, "Multi-Metric Breakdown on Flagship Large Codebases", fontsize=21, fontweight="bold", color=BLACK, va="top")
    ax.text(
        3.5, 87.2,
        "Percent change vs. standard tools (no MCP) across tokens, tool calls, turns, and wall-clock time. Negative (blue) = improvement.",
        fontsize=10.2, color=GRAY_MID, va="top",
    )

    cols = [
        {
            "title": "enterprise-erp (TS)",
            "file_size": "~1,000 lines/file",
            "repo_size": "12.1k LOC · 26 files · 3 tasks",
            "metrics": [
                ("Tool Calls", -57.9, "38 -> 16"),
                ("Total Input", -37.0, "420k -> 264k"),
                ("Uncached Input", -28.2, "99.6k -> 71.5k"),
                ("Turns", -14.3, "21 -> 18"),
                ("Wall-Clock Time", +9.4, "64s -> 70s"),
            ],
        },
        {
            "title": "valyala/fasthttp (Go)",
            "file_size": "5,507-line file",
            "repo_size": "126.8k LOC · 217 files · OSS",
            "metrics": [
                ("Tool Calls", -46.2, "13 -> 7"),
                ("Turns", -41.7, "12 -> 7"),
                ("Total Input", -22.7, "201k -> 156k"),
                ("Uncached Input", -17.9, "42.8k -> 35.2k"),
                ("Wall-Clock Time", -13.2, "38s -> 33s"),
            ],
        },
        {
            "title": "colinhacks/zod (TS)",
            "file_size": "5,477-line file",
            "repo_size": "15.9k LOC · 84 files · OSS",
            "metrics": [
                ("Uncached Input", -15.5, "35.7k -> 30.2k"),
                ("Wall-Clock Time", -14.7, "34s -> 29s"),
                ("Total Input", -12.6, "164k -> 144k"),
                ("Turns", 0.0, "7 -> 7"),
                ("Tool Calls", +10.0, "10 -> 11"),
            ],
        },
    ]

    col_w = 29.0
    col_gap = 3.0
    start_x = 3.5

    # Diverging bar mapping inside each column: [-70%, +25%]
    pct_min, pct_max = -72.0, 26.0
    row_ys = [58.0, 47.0, 36.0, 25.0, 14.0]

    for idx, c in enumerate(cols):
        cx = start_x + idx * (col_w + col_gap)
        bar_left = cx + 9.5
        bar_right = cx + col_w

        def pct_to_x(p: float, bl=bar_left, br=bar_right) -> float:
            return bl + (p - pct_min) / (pct_max - pct_min) * (br - bl)

        x0 = pct_to_x(0.0)

        # Top rule + Title + explicit file/repo size
        ax.plot([cx, cx + col_w], [79.0, 79.0], color=BLACK, linewidth=1.2)
        ax.text(cx, 75.4, c["title"], fontsize=12.0, fontweight="bold", color=BLACK, va="center")
        ax.text(cx, 71.2, f"{c['file_size']}  |  {c['repo_size']}", fontsize=7.9, color=GRAY_MID, va="center")
        ax.plot([cx, cx + col_w], [68.0, 68.0], color=GRAY_RULE, linewidth=0.8)

        # Vertical gridlines & 0% axis (same visual grammar as Chart 1)
        for tick in [-60, -30, 0, 20]:
            tx = pct_to_x(tick)
            lw = 1.0 if tick == 0 else 0.55
            col = BLACK if tick == 0 else GRAY_RULE
            ax.plot([tx, tx], [10.0, 65.5], color=col, linewidth=lw, zorder=2)
            lbl = f"{tick:+d}%" if tick != 0 else "0%"
            ax.text(tx, 7.6, lbl, fontsize=7.5, color=GRAY_MID, ha="center", va="center")

        for i, (ry, (m_name, delta, raw_to_new)) in enumerate(zip(row_ys, c["metrics"])):
            ax.text(cx, ry + 1.2, m_name, fontsize=8.5, fontweight="bold", color=BLACK, va="center")
            ax.text(cx, ry - 1.5, raw_to_new, fontsize=7.5, color=GRAY_MID, va="center")

            bx = pct_to_x(delta)
            bw = bx - x0
            bcol = GOOGLE_BLUE if delta <= 0 else BLACK
            draw_rect(ax, x0, ry, bw, 3.6, bcol, zorder=4)

            if delta < 0:
                ax.text(bx - 0.5, ry, f"{delta:+.0f}%", fontsize=8.1, fontweight="bold", color=GOOGLE_BLUE, ha="right", va="center", zorder=5)
            elif delta == 0:
                ax.text(x0 - 0.5, ry, "0%", fontsize=8.0, fontweight="bold", color=GRAY_MID, ha="right", va="center", zorder=5)
            else:
                ax.text(bx + 0.5, ry, f"{delta:+.0f}%", fontsize=8.1, fontweight="bold", color=BLACK, ha="left", va="center", zorder=5)

            if i < len(row_ys) - 1:
                ax.plot([cx, bar_left - 0.8], [ry - 5.5, ry - 5.5], color=GRAY_RULE, linewidth=0.5, zorder=1)

    ax.text(
        3.5, 2.8,
        "Model: Gemini Hydrogen (Medium)  ·  100% pass rate (typecheck + tests)  ·  Blue = layers improves, Black = No MCP wins",
        fontsize=8.1, color=GRAY_MID, va="center",
    )

    fig.savefig(CHART_2, dpi=240, facecolor=WHITE)
    plt.close(fig)
    print(f"Wrote {CHART_2}")


def draw_chart_3_languages() -> None:
    if not LANG_METRICS.exists():
        print(f"Skipping {CHART_3} ({LANG_METRICS} not found)")
        return

    data = json.loads(LANG_METRICS.read_text(encoding="utf-8"))
    results = data.get("results", [])
    if not results:
        return

    # Sort best MCP savings (most negative) to largest No-MCP win (most positive)
    ordered = sorted(results, key=lambda r: r["delta"]["totalInputPct"])
    wins = [r for r in ordered if r["delta"]["totalInputPct"] < 0]
    losses = [r for r in ordered if r["delta"]["totalInputPct"] >= 0]

    fig = plt.figure(figsize=(14.5, 9.6), dpi=240, facecolor=WHITE)
    ax = fig.add_axes([0.0, 0.0, 1.0, 1.0], facecolor=WHITE)
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 100)
    ax.axis("off")

    # Header
    ax.text(3.0, 96.2, "16-Language End-to-End Benchmark: layers MCP vs. No MCP", fontsize=20.5, fontweight="bold", color=BLACK, va="top")
    ax.text(
        3.0, 91.6,
        "Isolated side-by-side single-file OSS tasks on Gemini Hydrogen (Medium). Negative (blue) = layers MCP saves total input tokens; Positive (black) = No MCP wins.",
        fontsize=9.6, color=GRAY_MID, va="top",
    )

    # Column headers
    hdr_y = 86.2
    ax.text(3.0, hdr_y, "LANGUAGE & OSS REPO", fontsize=7.8, fontweight="bold", color=GRAY_MID, va="center")
    ax.text(24.5, hdr_y, "TARGET FILE", fontsize=7.8, fontweight="bold", color=GRAY_MID, va="center")
    ax.text(39.0, hdr_y, "TURNS", fontsize=7.8, fontweight="bold", color=GRAY_MID, ha="center", va="center")
    ax.text(47.2, hdr_y, "UNCACHED Δ", fontsize=7.8, fontweight="bold", color=GRAY_MID, ha="right", va="center")
    ax.text(74.5, hdr_y, "TOTAL INPUT TOKEN DELTA VS. NO MCP", fontsize=7.8, fontweight="bold", color=GRAY_MID, ha="center", va="center")
    ax.plot([3.0, 97.0], [84.3, 84.3], color=BLACK, linewidth=1.0, zorder=3)

    # Bar coordinate mapping: [-42%, +218%] -> x in [50.0, 96.0]
    bar_x_min, bar_x_max = 50.0, 96.0
    pct_min, pct_max = -42.0, 218.0

    def pct_to_x(p: float) -> float:
        return bar_x_min + (p - pct_min) / (pct_max - pct_min) * (bar_x_max - bar_x_min)

    x0 = pct_to_x(0.0)

    # Vertical gridlines
    for tick in [-20, 0, 50, 100, 150]:
        tx = pct_to_x(tick)
        lw = 1.0 if tick == 0 else 0.6
        col = BLACK if tick == 0 else GRAY_RULE
        ax.plot([tx, tx], [7.2, 83.2], color=col, linewidth=lw, zorder=2)
        lbl = f"{tick:+d}%" if tick != 0 else "0%"
        ax.text(tx, 5.2, lbl, fontsize=7.8, color=GRAY_MID, ha="center", va="center")

    def fmt_k(n: int) -> str:
        return f"{n / 1000:.0f}k"

    def draw_row(y: float, r: dict) -> None:
        no_m = r["noMcp"]
        mcp = r["mcp"]
        d_tot = r["delta"]["totalInputPct"]
        d_unc = r["delta"]["uncachedInputPct"]

        # Col 1: Language + Repo
        ax.text(3.0, y + 0.85, r["label"], fontsize=9.8, fontweight="bold", color=BLACK, va="center")
        ax.text(3.0, y - 0.95, r["repo"], fontsize=7.6, color=GRAY_MID, va="center")

        # Col 2: File & LOC
        ax.text(24.5, y + 0.85, r["file"].split("/")[-1], fontsize=8.4, fontweight="bold", color=BLACK, va="center")
        ax.text(24.5, y - 0.95, f"{r['fileLoc']:,} lines", fontsize=7.4, color=GRAY_MID, va="center")

        # Col 3: Turns (NoMCP -> MCP)
        ax.text(39.0, y, f"{no_m['turns']} -> {mcp['turns']}", fontsize=8.2, color=GRAY_DARK, ha="center", va="center")

        # Col 4: Uncached Input Delta
        unc_col = GOOGLE_BLUE if d_unc < 0 else GRAY_DARK
        ax.text(47.2, y, f"{d_unc:+.1f}%", fontsize=8.3, fontweight="bold" if d_unc < 0 else "normal", color=unc_col, ha="right", va="center")

        # Col 5: Diverging Total Input Bar
        bx = pct_to_x(d_tot)
        bw = bx - x0
        bcol = GOOGLE_BLUE if d_tot < 0 else BLACK
        draw_rect(ax, x0, y, bw, 2.0, bcol, zorder=4)

        tok_str = f"{fmt_k(no_m['totalInputTokens'])}->{fmt_k(mcp['totalInputTokens'])}"
        if d_tot < 0:
            ax.text(bx - 0.6, y, f"{d_tot:+.1f}%", fontsize=8.4, fontweight="bold", color=GOOGLE_BLUE, ha="right", va="center", zorder=5)
            ax.text(x0 + 0.8, y, tok_str, fontsize=7.5, color=GRAY_MID, ha="left", va="center", zorder=5)
        else:
            ax.text(bx + 0.6, y, f"{d_tot:+.1f}%  ({tok_str})", fontsize=8.1, fontweight="bold", color=BLACK, ha="left", va="center", zorder=5)

    # Section 1: Wins
    ax.text(
        3.0, 81.8,
        f"layers MCP WINS ON TOTAL INPUT  ({len(wins)}/16 languages · {sum(1 for r in results if r['delta']['uncachedInputPct'] < 0)}/16 win on uncached input)",
        fontsize=7.6, fontweight="bold", color=GOOGLE_BLUE, va="center",
    )

    win_start_y = 77.6
    step = 4.18
    for i, r in enumerate(wins):
        y = win_start_y - i * step
        draw_row(y, r)
        if i < len(wins) - 1:
            ax.plot([3.0, 48.5], [y - step / 2.0, y - step / 2.0], color=GRAY_RULE, linewidth=0.5, zorder=1)

    # Section divider
    div_y = win_start_y - (len(wins) - 1) * step - 2.9
    ax.plot([3.0, 97.0], [div_y, div_y], color=BLACK, linestyle="--", linewidth=0.8, zorder=2.5)

    # Section 2: Losses (No MCP wins)
    ax.text(
        3.0, div_y - 2.2,
        f"NO MCP WINS ON SINGLE-FILE NAMED-PATH EDITS  ({len(losses)}/16 languages — grep + ranged read_file is cheaper than MCP round-trips)",
        fontsize=7.6, fontweight="bold", color=BLACK, va="center",
    )

    loss_start_y = div_y - 6.0
    for i, r in enumerate(losses):
        y = loss_start_y - i * step
        draw_row(y, r)
        if i < len(losses) - 1:
            ax.plot([3.0, 48.5], [y - step / 2.0, y - step / 2.0], color=GRAY_RULE, linewidth=0.5, zorder=1)

    # Footer
    ax.text(
        3.0, 2.0,
        "Model: Gemini Hydrogen (Medium)  ·  Blue = layers MCP saves tokens, Black = No MCP wins  ·  Data: benchmarks/metrics-languages-mcp.json",
        fontsize=7.8, color=GRAY_MID, va="center",
    )

    fig.savefig(CHART_3, dpi=240, facecolor=WHITE)
    plt.close(fig)
    print(f"Wrote {CHART_3}")


if __name__ == "__main__":
    draw_chart_1_token_savings()
    draw_chart_2_multimetric()
    draw_chart_3_languages()
