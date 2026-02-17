#!/usr/bin/env python3
"""Render a polished institutional-style PDF from report markdown."""

from __future__ import annotations

import argparse
import re
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import (
    HRFlowable,
    PageBreak,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

SECTION_RE = re.compile(r"^[一二三四五六七八九十][^\s]*")
ASCII_TOKEN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9$%&@#*+=/\\:;.,()!?\-_~]*")
CJK_FONT_NAME = "STSong-Light"
LATIN_FONT_NAME = "Helvetica"


def register_fonts() -> None:
    global LATIN_FONT_NAME
    pdfmetrics.registerFont(UnicodeCIDFont(CJK_FONT_NAME))

    latin_candidates = [
        ("HelveticaReadable", "/System/Library/Fonts/Helvetica.ttc"),
        ("SFSansReadable", "/System/Library/Fonts/SFNS.ttf"),
    ]
    for name, path in latin_candidates:
        try:
            pdfmetrics.registerFont(TTFont(name, path))
            LATIN_FONT_NAME = name
            return
        except Exception:
            continue


def microtypography_spacing(text: str) -> str:
    # Add breathing room for mixed-script boundaries and letter-number boundaries.
    thin = "\u2009"
    text = re.sub(r"(?<=[A-Za-z])(?=\d)", thin, text)
    text = re.sub(r"(?<=\d)(?=[A-Za-z])", thin, text)
    text = re.sub(r"(?<=[\u4e00-\u9fff])(?=[A-Za-z0-9$%])", thin, text)
    text = re.sub(r"(?<=[A-Za-z0-9$%])(?=[\u4e00-\u9fff])", thin, text)
    return re.sub(r" {2,}", " ", text)


def rich_text(text: str, allow_br: bool = False) -> str:
    marker = "\u241E"  # visible control picture, unlikely to appear in source text
    normalized = microtypography_spacing(text)
    if allow_br:
        normalized = normalized.replace("<br/>", marker)

    chunks: list[str] = []
    cursor = 0
    for match in ASCII_TOKEN_RE.finditer(normalized):
        if match.start() > cursor:
            chunks.append(escape(normalized[cursor:match.start()]))
        token = escape(match.group(0))
        chunks.append(f'<font name="{LATIN_FONT_NAME}">{token}</font>')
        cursor = match.end()
    if cursor < len(normalized):
        chunks.append(escape(normalized[cursor:]))

    out = "".join(chunks)
    if allow_br:
        out = out.replace(marker, "<br/>")
    return out


def load_markdown(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8").splitlines()


def first_non_empty(lines: list[str], start: int = 0) -> tuple[str, int]:
    idx = start
    while idx < len(lines):
        if lines[idx].strip():
            return lines[idx].strip(), idx + 1
        idx += 1
    return "", len(lines)


def parse_report(lines: list[str]) -> dict[str, Any]:
    cursor = 0
    title, cursor = first_non_empty(lines, cursor)
    if title.startswith("#"):
        title = title.lstrip("#").strip()
    company_line, cursor = first_non_empty(lines, cursor)
    meta_line, cursor = first_non_empty(lines, cursor)
    date_line, cursor = first_non_empty(lines, cursor)

    sections: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    current_lines: list[str] = []

    for raw in lines[cursor:]:
        line = raw.rstrip("\n")
        if SECTION_RE.match(line.strip()):
            if current is not None:
                current["lines"] = current_lines
                sections.append(current)
            current = {"title": line.strip()}
            current_lines = []
            continue
        if current is not None:
            current_lines.append(line)

    if current is not None:
        current["lines"] = current_lines
        sections.append(current)

    return {
        "title": title or "INVESTMENT RESEARCH REPORT",
        "company": company_line,
        "meta": meta_line,
        "date": date_line,
        "sections": sections,
    }


def split_md_row(row: str) -> list[str]:
    body = row.strip().strip("|")
    return [cell.strip() for cell in body.split("|")]


def is_separator_row(cells: list[str]) -> bool:
    return all(re.match(r"^:?-{2,}:?$", c) for c in cells)


def parse_blocks(section_lines: list[str]) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    paragraph_acc: list[str] = []
    i = 0

    def flush_paragraph() -> None:
        nonlocal paragraph_acc
        if paragraph_acc:
            text = " ".join(x.strip() for x in paragraph_acc if x.strip())
            if text:
                blocks.append({"type": "paragraph", "text": text})
        paragraph_acc = []

    while i < len(section_lines):
        line = section_lines[i].rstrip()
        stripped = line.strip()

        if not stripped:
            flush_paragraph()
            i += 1
            continue

        if stripped.startswith("|"):
            flush_paragraph()
            table_rows = []
            while i < len(section_lines) and section_lines[i].strip().startswith("|"):
                table_rows.append(section_lines[i].strip())
                i += 1

            parsed_rows = [split_md_row(r) for r in table_rows]
            if not parsed_rows:
                continue
            header = parsed_rows[0]
            data_rows = [
                row for row in parsed_rows[1:] if not is_separator_row(row)
            ]
            normalized_rows = []
            for row in data_rows:
                padded = row + [""] * max(0, len(header) - len(row))
                normalized_rows.append(padded[: len(header)])
            blocks.append({"type": "table", "header": header, "rows": normalized_rows})
            continue

        if stripped.startswith("- "):
            flush_paragraph()
            bullets = []
            while i < len(section_lines):
                v = section_lines[i].strip()
                if not v.startswith("- "):
                    break
                bullets.append(v[2:].strip())
                i += 1
            blocks.append({"type": "bullets", "items": bullets})
            continue

        if re.match(r"^\d+\.\s+", stripped):
            flush_paragraph()
            numbered_items = []
            while i < len(section_lines):
                item_line = section_lines[i].strip()
                if re.match(r"^\d+\.\s+", item_line):
                    numbered_items.append(item_line)
                    i += 1
                    continue
                if item_line.startswith("- "):
                    if numbered_items:
                        numbered_items[-1] = f"{numbered_items[-1]}<br/>- {item_line[2:].strip()}"
                    i += 1
                    continue
                break
            blocks.append({"type": "numbered", "items": numbered_items})
            continue

        paragraph_acc.append(stripped)
        i += 1

    flush_paragraph()
    return blocks


def build_styles() -> dict[str, ParagraphStyle]:
    register_fonts()
    base = getSampleStyleSheet()

    styles = {
        "cover_title": ParagraphStyle(
            "cover_title",
            parent=base["Heading1"],
            fontName=CJK_FONT_NAME,
            fontSize=25,
            leading=30,
            textColor=colors.HexColor("#0B2545"),
            alignment=1,
        ),
        "cover_subtitle": ParagraphStyle(
            "cover_subtitle",
            parent=base["Heading2"],
            fontName=CJK_FONT_NAME,
            fontSize=18,
            leading=24,
            textColor=colors.HexColor("#12355B"),
            alignment=1,
        ),
        "cover_meta": ParagraphStyle(
            "cover_meta",
            parent=base["Normal"],
            fontName=CJK_FONT_NAME,
            fontSize=11.5,
            leading=17,
            textColor=colors.HexColor("#2D4059"),
            alignment=1,
        ),
        "toc_title": ParagraphStyle(
            "toc_title",
            parent=base["Heading2"],
            fontName=CJK_FONT_NAME,
            fontSize=18,
            leading=24,
            textColor=colors.HexColor("#0B2545"),
            alignment=0,
        ),
        "toc_item": ParagraphStyle(
            "toc_item",
            parent=base["Normal"],
            fontName=CJK_FONT_NAME,
            fontSize=11,
            leading=18,
            textColor=colors.HexColor("#1E2A38"),
            leftIndent=8,
        ),
        "section_title": ParagraphStyle(
            "section_title",
            parent=base["Heading2"],
            fontName=CJK_FONT_NAME,
            fontSize=16,
            leading=22,
            textColor=colors.HexColor("#0B2545"),
            spaceBefore=8,
            spaceAfter=8,
        ),
        "body": ParagraphStyle(
            "body",
            parent=base["Normal"],
            fontName=CJK_FONT_NAME,
            fontSize=10.6,
            leading=16,
            textColor=colors.HexColor("#1F2D3D"),
            spaceAfter=6,
        ),
        "bullet": ParagraphStyle(
            "bullet",
            parent=base["Normal"],
            fontName=CJK_FONT_NAME,
            fontSize=10.6,
            leading=16,
            leftIndent=8,
            textColor=colors.HexColor("#1F2D3D"),
            spaceAfter=4,
        ),
        "small_note": ParagraphStyle(
            "small_note",
            parent=base["Normal"],
            fontName=CJK_FONT_NAME,
            fontSize=9,
            leading=13,
            textColor=colors.HexColor("#4A5968"),
            alignment=1,
        ),
    }
    return styles


def table_col_widths(table_data: list[list[str]], usable_width: float) -> list[float]:
    col_count = len(table_data[0]) if table_data else 1
    if col_count == 2:
        return [usable_width * 0.34, usable_width * 0.66]
    if col_count == 3:
        return [usable_width * 0.22, usable_width * 0.23, usable_width * 0.55]
    if col_count == 4:
        return [usable_width * 0.26, usable_width * 0.24, usable_width * 0.25, usable_width * 0.25]
    if col_count == 6:
        return [
            usable_width * 0.10,
            usable_width * 0.11,
            usable_width * 0.12,
            usable_width * 0.12,
            usable_width * 0.13,
            usable_width * 0.42,
        ]
    return [usable_width / col_count] * col_count


def make_numbered_canvas(header_text: str):
    class NumberedCanvas(canvas.Canvas):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._saved_page_states = []

        def showPage(self):
            self._saved_page_states.append(dict(self.__dict__))
            self._startPage()

        def save(self):
            page_count = len(self._saved_page_states)
            for state in self._saved_page_states:
                self.__dict__.update(state)
                self.draw_footer(page_count)
                self.showPage_real()
            super().save()

        def showPage_real(self):
            super().showPage()

        def draw_footer(self, page_count: int):
            width, _ = self._pagesize
            if self._pageNumber > 1:
                self.setStrokeColor(colors.HexColor("#CBD5E1"))
                self.setLineWidth(0.5)
                self.line(16 * mm, 281 * mm, width - 16 * mm, 281 * mm)

                self.setFont(CJK_FONT_NAME, 8.8)
                self.setFillColor(colors.HexColor("#4A5968"))
                self.drawString(18 * mm, 284 * mm, header_text)

            self.setFont(CJK_FONT_NAME, 9)
            self.setFillColor(colors.HexColor("#4A5968"))
            self.drawRightString(width - 18 * mm, 10 * mm, f"{self._pageNumber} / {page_count}")

    return NumberedCanvas


def build_story(report: dict[str, Any], styles: dict[str, ParagraphStyle], doc: SimpleDocTemplate):
    story = []

    story.append(Spacer(1, 26 * mm))
    story.append(Paragraph(rich_text(report["title"]), styles["cover_title"]))
    story.append(Spacer(1, 8 * mm))
    story.append(Paragraph(rich_text(report["company"]), styles["cover_subtitle"]))
    story.append(Spacer(1, 9 * mm))
    story.append(HRFlowable(width="84%", color=colors.HexColor("#12355B"), thickness=1.2))
    story.append(Spacer(1, 9 * mm))
    story.append(Paragraph(rich_text(report["meta"]), styles["cover_meta"]))
    story.append(Paragraph(rich_text(report["date"]), styles["cover_meta"]))
    story.append(Spacer(1, 12 * mm))
    story.append(
        Paragraph(
            "基于公开信息的机构级分析框架，聚焦现金流、偿债能力、客户集中度、稀释与会计质量。",
            styles["cover_meta"],
        )
    )
    story.append(Spacer(1, 40 * mm))
    story.append(
        Paragraph(
            "本报告仅用于研究与框架演示，不构成任何投资建议。",
            styles["small_note"],
        )
    )
    story.append(PageBreak())

    story.append(Paragraph("目录", styles["toc_title"]))
    story.append(Spacer(1, 4 * mm))
    for sec in report["sections"]:
        story.append(Paragraph(rich_text(sec["title"]), styles["toc_item"]))
    story.append(PageBreak())

    forced_break_after = {"二", "四", "七", "八", "九"}
    section_count = len(report["sections"])
    for idx, sec in enumerate(report["sections"]):
        title = sec["title"]
        story.append(Paragraph(rich_text(title), styles["section_title"]))
        blocks = parse_blocks(sec.get("lines", []))

        for block in blocks:
            if block["type"] == "paragraph":
                story.append(Paragraph(rich_text(block["text"]), styles["body"]))
                continue

            if block["type"] == "bullets":
                for item in block["items"]:
                    story.append(Paragraph(f"• {rich_text(item)}", styles["bullet"]))
                story.append(Spacer(1, 1 * mm))
                continue

            if block["type"] == "numbered":
                for item in block["items"]:
                    story.append(Paragraph(rich_text(item, allow_br=True), styles["body"]))
                story.append(Spacer(1, 1 * mm))
                continue

            if block["type"] == "table":
                rows = [block["header"]] + block["rows"]
                cell_style = ParagraphStyle(
                    "table_cell",
                    parent=styles["body"],
                    fontName=CJK_FONT_NAME,
                    fontSize=9.8,
                    leading=13.8,
                    alignment=0,
                )
                wrapped_rows = [
                    [Paragraph(rich_text(str(cell)), cell_style) for cell in row]
                    for row in rows
                ]
                col_widths = table_col_widths(rows, doc.width)
                table = Table(wrapped_rows, colWidths=col_widths, hAlign="LEFT")
                table.setStyle(
                    TableStyle(
                        [
                            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#E9F0F9")),
                            ("TEXTCOLOR", (0, 0), (-1, 0), colors.HexColor("#0B2545")),
                            ("FONTNAME", (0, 0), (-1, -1), CJK_FONT_NAME),
                            ("FONTSIZE", (0, 0), (-1, -1), 9.8),
                            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#B8C5D4")),
                            ("LINEBELOW", (0, 0), (-1, 0), 0.8, colors.HexColor("#8FA7BF")),
                            ("TOPPADDING", (0, 0), (-1, -1), 4.8),
                            ("BOTTOMPADDING", (0, 0), (-1, -1), 4.8),
                            ("VALIGN", (0, 0), (-1, -1), "TOP"),
                        ]
                    )
                )
                story.append(table)
                story.append(Spacer(1, 3 * mm))
                continue

        numeral = title[0] if title else ""
        if numeral in forced_break_after and idx != section_count - 1:
            story.append(PageBreak())
        else:
            story.append(Spacer(1, 2.2 * mm))

    return story


def main() -> None:
    parser = argparse.ArgumentParser(description="Render institutional-style PDF from markdown report")
    parser.add_argument("input", type=Path, help="Input markdown file path")
    parser.add_argument("output", type=Path, help="Output PDF file path")
    args = parser.parse_args()

    lines = load_markdown(args.input)
    report = parse_report(lines)

    args.output.parent.mkdir(parents=True, exist_ok=True)

    doc = SimpleDocTemplate(
        str(args.output),
        pagesize=A4,
        leftMargin=16 * mm,
        rightMargin=16 * mm,
        topMargin=18 * mm,
        bottomMargin=14 * mm,
    )

    styles = build_styles()
    story = build_story(report, styles, doc)

    header_text = f"{report['company']} | {report['date']}"
    doc.build(story, canvasmaker=make_numbered_canvas(header_text))
    print(f"PDF 已生成: {args.output}")


if __name__ == "__main__":
    main()
