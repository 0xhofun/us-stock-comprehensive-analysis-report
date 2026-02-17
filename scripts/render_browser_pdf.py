#!/usr/bin/env python3
"""Render institutional report PDF via browser engine (Google Chrome headless)."""

from __future__ import annotations

import argparse
import html
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

SECTION_RE = re.compile(r"^[一二三四五六七八九十][^\s]*")


def read_lines(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8").splitlines()


def first_non_empty(lines: list[str], start: int = 0) -> tuple[str, int]:
    i = start
    while i < len(lines):
        if lines[i].strip():
            return lines[i].strip(), i + 1
        i += 1
    return "", len(lines)


def parse_report(lines: list[str]) -> dict[str, Any]:
    cursor = 0
    title, cursor = first_non_empty(lines, cursor)
    if title.startswith("#"):
        title = title.lstrip("#").strip()
    company, cursor = first_non_empty(lines, cursor)
    meta, cursor = first_non_empty(lines, cursor)
    date_line, cursor = first_non_empty(lines, cursor)

    sections: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    buf: list[str] = []
    for raw in lines[cursor:]:
        line = raw.rstrip("\n")
        if SECTION_RE.match(line.strip()):
            if cur is not None:
                cur["lines"] = buf
                sections.append(cur)
            cur = {"title": line.strip()}
            buf = []
            continue
        if cur is not None:
            buf.append(line)
    if cur is not None:
        cur["lines"] = buf
        sections.append(cur)

    return {
        "title": title or "INVESTMENT RESEARCH REPORT",
        "company": company,
        "meta": meta,
        "date": date_line,
        "sections": sections,
    }


def split_md_row(row: str) -> list[str]:
    return [c.strip() for c in row.strip().strip("|").split("|")]


def is_separator_row(cells: list[str]) -> bool:
    return all(re.match(r"^:?-{2,}:?$", c) for c in cells)


def parse_blocks(lines: list[str]) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    para_acc: list[str] = []
    i = 0

    def flush_para() -> None:
        nonlocal para_acc
        if para_acc:
            text = " ".join(s.strip() for s in para_acc if s.strip())
            if text:
                blocks.append({"type": "paragraph", "text": text})
        para_acc = []

    while i < len(lines):
        line = lines[i].rstrip()
        stripped = line.strip()

        if not stripped:
            flush_para()
            i += 1
            continue

        if stripped.startswith("|"):
            flush_para()
            rows: list[str] = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(lines[i].strip())
                i += 1
            parsed = [split_md_row(r) for r in rows]
            if parsed:
                header = parsed[0]
                body = [r for r in parsed[1:] if not is_separator_row(r)]
                normalized = []
                for r in body:
                    r2 = r + [""] * max(0, len(header) - len(r))
                    normalized.append(r2[: len(header)])
                blocks.append({"type": "table", "header": header, "rows": normalized})
            continue

        if stripped.startswith("- "):
            flush_para()
            items: list[str] = []
            while i < len(lines) and lines[i].strip().startswith("- "):
                items.append(lines[i].strip()[2:].strip())
                i += 1
            blocks.append({"type": "bullets", "items": items})
            continue

        if re.match(r"^\d+\.\s+", stripped):
            flush_para()
            items: list[str] = []
            while i < len(lines):
                v = lines[i].strip()
                if re.match(r"^\d+\.\s+", v):
                    items.append(v)
                    i += 1
                    continue
                if v.startswith("- ") and items:
                    items[-1] += "<br/>- " + v[2:].strip()
                    i += 1
                    continue
                break
            blocks.append({"type": "numbered", "items": items})
            continue

        para_acc.append(stripped)
        i += 1

    flush_para()
    return blocks


def escape_text(s: str) -> str:
    return html.escape(s, quote=False)


def mark_key_tokens(text: str) -> str:
    t = escape_text(text)

    # Key numeric / symbol tokens.
    t = re.sub(
        r"(\$\s?\d+(?:\.\d+)?\s?(?:B|M|K|亿|万|%)?)",
        r'<span class="num-token">\1</span>',
        t,
    )
    t = re.sub(r"(\d+(?:\.\d+)?%)", r'<span class="pct-token">\1</span>', t)
    t = re.sub(r"(\d+(?:\.\d+)?x)", r'<span class="multi-token">\1</span>', t)
    return t


def classify_callout(text: str) -> str | None:
    if "结论" in text or text.startswith("十底线判断"):
        return "callout conclusion"
    if "关键问题" in text:
        return "callout warning"
    if "判断：" in text or "判断:" in text:
        return "callout analysis"
    if "风险" in text or "回撤" in text:
        return "callout risk"
    if "建议" in text or "策略" in text:
        return "callout strategy"
    return None


def render_block(block: dict[str, Any]) -> str:
    kind = block["type"]
    if kind == "paragraph":
        css = classify_callout(block["text"])
        content = mark_key_tokens(block["text"])
        if css:
            return f'<div class="{css}">{content}</div>'
        return f'<p>{content}</p>'

    if kind == "bullets":
        items = []
        for it in block["items"]:
            css = classify_callout(it)
            c = mark_key_tokens(it)
            if css:
                items.append(f'<li><span class="{css} inline">{c}</span></li>')
            else:
                items.append(f"<li>{c}</li>")
        return "<ul>" + "".join(items) + "</ul>"

    if kind == "numbered":
        items = []
        for it in block["items"]:
            safe = mark_key_tokens(it).replace("&lt;br/&gt;", "<br/>")
            items.append(f"<li>{safe}</li>")
        return "<ol>" + "".join(items) + "</ol>"

    if kind == "table":
        thead = "<tr>" + "".join(f"<th>{mark_key_tokens(c)}</th>" for c in block["header"]) + "</tr>"
        body_rows = []
        for row in block["rows"]:
            body_rows.append("<tr>" + "".join(f"<td>{mark_key_tokens(c)}</td>" for c in row) + "</tr>")
        return '<div class="table-wrap"><table>' + "<thead>" + thead + "</thead><tbody>" + "".join(body_rows) + "</tbody></table></div>"

    return ""


def section_page_break(title: str) -> bool:
    if not title:
        return False
    return title[0] in {"二", "四", "七", "八", "九"}


def build_html(report: dict[str, Any]) -> str:
    section_html = []
    for idx, sec in enumerate(report["sections"]):
        blocks = parse_blocks(sec.get("lines", []))
        body = "".join(render_block(b) for b in blocks)
        if idx == 0:
            page_class = "section-page first"
        else:
            page_class = "section-page"
        break_class = " page-break" if section_page_break(sec["title"]) and idx != len(report["sections"]) - 1 else ""
        section_html.append(
            f'<section class="{page_class}{break_class}"><h2>{escape_text(sec["title"])}</h2>{body}</section>'
        )

    toc_items = "".join(f"<li>{escape_text(sec['title'])}</li>" for sec in report["sections"])

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{escape_text(report["company"])}</title>
  <style>
    @page {{
      size: A4;
      margin: 16mm 14mm 16mm 14mm;
    }}

    :root {{
      --ink: #182433;
      --muted: #526173;
      --line: #cdd7e3;
      --navy: #0b2545;
      --blue: #2d5f9a;
      --tbl-head: #e8f0fb;
      --tbl-zebra: #f8fbff;
      --callout-risk-bg: #fff0f0;
      --callout-risk-bd: #de7b7b;
      --callout-warn-bg: #fff7e8;
      --callout-warn-bd: #d8a453;
      --callout-analysis-bg: #edf6ff;
      --callout-analysis-bd: #5f93ce;
      --callout-conclusion-bg: #ebf9f1;
      --callout-conclusion-bd: #4da67a;
      --callout-strategy-bg: #f0f3ff;
      --callout-strategy-bd: #6f82d8;
      --num: #0d4f8b;
      --pct: #6b4f00;
      --multi: #2f6b3b;
    }}

    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      color: var(--ink);
      font-family: "PingFang SC","Hiragino Sans GB","Helvetica Neue",Helvetica,Arial,sans-serif;
      font-size: 10.8pt;
      line-height: 1.62;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      font-kerning: normal;
      letter-spacing: 0.01em;
      word-break: break-word;
    }}

    .cover {{
      min-height: 260mm;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      padding-top: 28mm;
      page-break-after: always;
    }}
    .cover .label {{
      text-align: center;
      font-size: 27pt;
      letter-spacing: 0.05em;
      color: var(--navy);
      font-weight: 700;
    }}
    .cover .title {{
      margin-top: 10mm;
      text-align: center;
      font-size: 22pt;
      line-height: 1.38;
      font-weight: 700;
      color: var(--navy);
    }}
    .cover .meta {{
      margin-top: 10mm;
      border-top: 1.2px solid var(--line);
      padding-top: 8mm;
      text-align: center;
      color: var(--muted);
      font-size: 11pt;
    }}
    .cover .desc {{
      margin: 34mm auto 0;
      max-width: 150mm;
      text-align: center;
      color: #42556b;
      font-size: 11pt;
      background: linear-gradient(90deg, #edf4ff, #eefaf7);
      border: 1px solid #cfe0f5;
      border-radius: 8px;
      padding: 8mm 9mm;
    }}
    .cover .disclaimer {{
      margin-top: auto;
      text-align: center;
      font-size: 9pt;
      color: #6a7889;
    }}

    .toc {{
      page-break-after: always;
      min-height: 250mm;
    }}
    .toc h2 {{
      margin: 0 0 8mm;
      color: var(--navy);
      font-size: 20pt;
      letter-spacing: 0.03em;
    }}
    .toc ol {{
      margin: 0;
      padding-left: 20px;
      color: #1f3348;
      font-size: 12pt;
      line-height: 1.8;
    }}

    .section-page {{
      page-break-inside: avoid;
    }}
    .section-page.page-break {{
      page-break-after: always;
    }}
    .section-page h2 {{
      margin: 0 0 4mm;
      font-size: 18pt;
      color: var(--navy);
      border-bottom: 1px solid var(--line);
      padding-bottom: 2mm;
      letter-spacing: 0.01em;
    }}
    p {{
      margin: 0 0 3.2mm;
    }}
    ul, ol {{
      margin: 0 0 3.2mm 0;
      padding-left: 20px;
    }}
    li {{
      margin-bottom: 1.7mm;
    }}

    .table-wrap {{
      margin: 2.5mm 0 4mm;
      overflow: hidden;
      border: 1px solid #c7d5e7;
      border-radius: 6px;
    }}
    table {{
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-size: 9.7pt;
      line-height: 1.45;
    }}
    th, td {{
      border-bottom: 1px solid #d6dfeb;
      border-right: 1px solid #d6dfeb;
      padding: 2.4mm 2.1mm;
      vertical-align: top;
    }}
    th:last-child, td:last-child {{ border-right: 0; }}
    tbody tr:nth-child(even) td {{ background: var(--tbl-zebra); }}
    th {{
      background: var(--tbl-head);
      color: var(--navy);
      text-align: left;
      font-weight: 700;
      white-space: normal;
    }}

    .callout {{
      border-left: 4px solid;
      border-radius: 6px;
      padding: 2.8mm 3.2mm;
      margin: 2.2mm 0 3.2mm;
    }}
    .inline {{
      display: inline-block;
      padding: 0.5mm 1.2mm;
      border-radius: 4px;
    }}
    .analysis {{ background: var(--callout-analysis-bg); border-color: var(--callout-analysis-bd); }}
    .risk {{ background: var(--callout-risk-bg); border-color: var(--callout-risk-bd); }}
    .warning {{ background: var(--callout-warn-bg); border-color: var(--callout-warn-bd); }}
    .conclusion {{ background: var(--callout-conclusion-bg); border-color: var(--callout-conclusion-bd); }}
    .strategy {{ background: var(--callout-strategy-bg); border-color: var(--callout-strategy-bd); }}

    .callout.analysis.inline,
    .callout.risk.inline,
    .callout.warning.inline,
    .callout.conclusion.inline,
    .callout.strategy.inline {{
      border-left-width: 0;
      padding: 0.7mm 1.4mm;
    }}

    .num-token {{ color: var(--num); font-weight: 700; }}
    .pct-token {{ color: var(--pct); font-weight: 700; }}
    .multi-token {{ color: var(--multi); font-weight: 700; }}

    .footer {{
      position: running(footer);
    }}
  </style>
</head>
<body>
  <section class="cover">
    <div class="label">{escape_text(report["title"])}</div>
    <div class="title">{escape_text(report["company"])}</div>
    <div class="meta">{escape_text(report["meta"])}<br/>{escape_text(report["date"])}</div>
    <div class="desc">
      参考机构研究报告结构，聚焦现金流压力、债务偿还能力、客户集中度、股权稀释、会计质量与重仓决策路径。
    </div>
    <div class="disclaimer">本报告仅用于研究框架展示，不构成投资建议。</div>
  </section>

  <section class="toc">
    <h2>目录</h2>
    <ol>{toc_items}</ol>
  </section>

  {''.join(section_html)}
</body>
</html>
"""


def render_pdf_via_chrome(html_path: Path, output_pdf: Path) -> None:
    chrome_bin = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    if not chrome_bin.exists():
        raise FileNotFoundError("未找到 Google Chrome，可安装后重试。")

    cmd = [
        str(chrome_bin),
        "--headless=new",
        "--disable-gpu",
        "--allow-file-access-from-files",
        "--print-to-pdf-no-header",
        f"--print-to-pdf={output_pdf}",
        html_path.as_uri(),
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def main() -> None:
    parser = argparse.ArgumentParser(description="Render PDF with browser engine and color callouts.")
    parser.add_argument("input", type=Path, help="Input markdown path")
    parser.add_argument("output", type=Path, help="Output PDF path")
    parser.add_argument("--keep-html", action="store_true", help="Keep temp HTML beside output")
    args = parser.parse_args()

    report = parse_report(read_lines(args.input))
    html_doc = build_html(report)
    args.output.parent.mkdir(parents=True, exist_ok=True)

    if args.keep_html:
        html_path = args.output.with_suffix(".html")
        html_path.write_text(html_doc, encoding="utf-8")
        render_pdf_via_chrome(html_path, args.output)
        print(f"HTML 已保留: {html_path}")
    else:
        with tempfile.TemporaryDirectory(prefix="evm-browser-pdf-") as tmp:
            html_path = Path(tmp) / "report.html"
            html_path.write_text(html_doc, encoding="utf-8")
            render_pdf_via_chrome(html_path, args.output)

    print(f"PDF 已生成: {args.output}")


if __name__ == "__main__":
    main()
