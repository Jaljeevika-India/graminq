"""A small .xlsx writer (Office Open XML), enough for plain tables: several sheets, a bold frozen header row with
filters, column widths, numbers, text and links. The API stays free of a spreadsheet library."""
from __future__ import annotations

import io
import zipfile
from typing import Any
from xml.sax.saxutils import escape

Link = tuple[str, str]          # (url, text): a cell that opens the url


def _col(i: int) -> str:
    """0 -> A, 25 -> Z, 26 -> AA."""
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _text(v: str) -> str:
    # characters XML 1.0 cannot carry are dropped; Excel keeps at most 32,767 per cell
    clean = "".join(ch for ch in v if ch in "\t\n\r" or ord(ch) >= 32)[:32_767]
    return escape(clean)


def _cell(ref: str, v: Any, style: int = 0) -> str:
    s = f' s="{style}"' if style else ""
    if v is None or v == "":
        return f'<c r="{ref}"{s}/>'
    if isinstance(v, bool):
        return f'<c r="{ref}"{s} t="inlineStr"><is><t>{"Yes" if v else "No"}</t></is></c>'
    if isinstance(v, (int, float)):
        return f'<c r="{ref}"{s}><v>{v}</v></c>'
    if isinstance(v, tuple):                     # a link: HYPERLINK formula with its text as the cached value
        url, label = v
        f = 'HYPERLINK("{}","{}")'.format(url.replace('"', '""'), label.replace('"', '""'))
        return f'<c r="{ref}" s="2" t="str"><f>{escape(f)}</f><v>{_text(label)}</v></c>'
    if hasattr(v, "isoformat"):                  # dates as text, the way people read them
        v = v.isoformat()
    try:                                         # Decimal and other numbers from the database
        if not isinstance(v, str):
            return f'<c r="{ref}"{s}><v>{float(v)}</v></c>'
    except (TypeError, ValueError):
        pass
    t = _text(str(v))
    return f'<c r="{ref}"{s} t="inlineStr"><is><t xml:space="preserve">{t}</t></is></c>'


def _sheet(columns: list[tuple[str, int]], rows: list[list[Any]]) -> str:
    ncol = max(1, len(columns))
    last = _col(ncol - 1)
    cols = "".join(f'<col min="{i + 1}" max="{i + 1}" width="{w}" customWidth="1"/>' for i, (_, w) in enumerate(columns))
    head = "".join(_cell(f"{_col(i)}1", name, 1) for i, (name, _) in enumerate(columns))
    body = "".join(f'<row r="{r}">' + "".join(_cell(f"{_col(i)}{r}", v) for i, v in enumerate(row)) + "</row>"
                   for r, row in enumerate(rows, start=2))
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
            '</sheetView></sheetViews>'
            f'<cols>{cols}</cols><sheetData><row r="1">{head}</row>{body}</sheetData>'
            f'<autoFilter ref="A1:{last}{max(1, len(rows) + 1)}"/></worksheet>')


STYLES = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
          '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
          '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>'
          '<font><u/><sz val="11"/><color rgb="FF0A6E7A"/><name val="Calibri"/></font></fonts>'
          '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
          '<fill><patternFill patternType="solid"><fgColor rgb="FFE2F6F8"/></patternFill></fill></fills>'
          '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
          '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
          '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
          '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
          '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
          '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
          '</styleSheet>')


def workbook(sheets: list[tuple[str, list[tuple[str, int]], list[list[Any]]]]) -> bytes:
    """sheets: (name, [(column title, width)], rows). Returns the .xlsx file."""
    names = []
    for name, _, _ in sheets:                    # Excel: at most 31 characters, none of []:*?/\ , unique
        n = "".join(ch for ch in name if ch not in '[]:*?/\\')[:31] or "Sheet"
        while n in names:
            n = n[:28] + f" {len(names) + 1}"
        names.append(n)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                   '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                   + "".join(f'<Override PartName="/xl/worksheets/sheet{i + 1}.xml" '
                             'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                             for i in range(len(sheets)))
                   + '</Types>')
        z.writestr("_rels/.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
                   'Target="xl/workbook.xml"/></Relationships>')
        z.writestr("xl/workbook.xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                   'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
                   + "".join(f'<sheet name="{escape(n)}" sheetId="{i + 1}" r:id="rId{i + 1}"/>' for i, n in enumerate(names))
                   + '</sheets><definedNames>'        # the header filters, the way Excel itself records them
                   + "".join(f'<definedName name="_xlnm._FilterDatabase" localSheetId="{i}" hidden="1">'
                             f"'{escape(n)}'!$A$1:${_col(max(1, len(cols)) - 1)}${max(1, len(rows) + 1)}</definedName>"
                             for i, (n, (_, cols, rows)) in enumerate(zip(names, sheets)))
                   + '</definedNames></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + "".join(f'<Relationship Id="rId{i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
                             f'Target="worksheets/sheet{i + 1}.xml"/>' for i in range(len(sheets)))
                   + f'<Relationship Id="rId{len(sheets) + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
                     'Target="styles.xml"/></Relationships>')
        z.writestr("xl/styles.xml", STYLES)
        for i, (_, cols, rows) in enumerate(sheets):
            z.writestr(f"xl/worksheets/sheet{i + 1}.xml", _sheet(cols, rows))
    return out.getvalue()
