"""The small .xlsx writer: column letters, and a workbook Excel (here openpyxl) opens with every kind of cell."""
import datetime as dt
import io
from decimal import Decimal

import pytest

from app.services import xlsx


def test_column_letters():
    assert [xlsx._col(i) for i in (0, 25, 26, 51, 52, 701, 702)] == ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]


def test_a_workbook_opens_with_every_kind_of_cell():
    openpyxl = pytest.importorskip("openpyxl")
    data = xlsx.workbook([
        ("Villages: A/B", [("Name", 20), ("Count", 8), ("Link", 10), ("When", 12), ("Area", 8)],
         [["Agai & <Sundarpur> \"x\"", 3, ("https://maps/?q=1,2", "Open map"), dt.date(2026, 10, 30), Decimal("1.25")],
          ["bell\x07 तालाब ↵", None, None, None, True]]),
        ("Villages: A/B", [("Only", 5)], []),      # same name after cleaning, and no rows
    ])
    wb = openpyxl.load_workbook(io.BytesIO(data))
    assert wb.sheetnames == ["Villages AB", "Villages AB 2"]
    ws = wb["Villages AB"]
    assert [c.value for c in ws[1]] == ["Name", "Count", "Link", "When", "Area"] and ws["A1"].font.b
    assert [c.value for c in ws[2]][:2] == ['Agai & <Sundarpur> "x"', 3]
    assert ws["C2"].value == '=HYPERLINK("https://maps/?q=1,2","Open map")'
    assert ws["D2"].value == "2026-10-30" and ws["E2"].value == 1.25
    assert ws["A3"].value == "bell तालाब ↵" and ws["E3"].value == "Yes"     # control characters dropped
    assert ws.freeze_panes == "A2" and ws.column_dimensions["A"].width == 20
    assert wb["Villages AB 2"].max_row == 1
