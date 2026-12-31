"""Public sign-up (POST /api/auth/register) must never create an administrator. No database needed: the role is
refused while the request is validated, before anything is looked up or written."""
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.main import app
from app.routers.auth import RegisterIn

BODY = {"email": "someone@example.org", "password": "long-enough-pw", "full_name": "Someone"}


@pytest.mark.parametrize("role", ["admin", "Admin", "ADMIN", " admin", "admin ", "administrator", "admin|field", ""])
def test_nobody_can_sign_up_as_an_administrator(role):
    r = TestClient(app).post("/api/auth/register", json={**BODY, "role": role})
    assert r.status_code == 422, r.text
    assert "token" not in r.text


def test_the_sign_up_form_roles_are_still_accepted():
    assert RegisterIn(**BODY).role == "analyst"                                   # the default is unchanged
    assert RegisterIn(**BODY, role="analyst").role == "analyst"
    assert RegisterIn(**BODY, role="field").role == "field"
    with pytest.raises(ValidationError):
        RegisterIn(**BODY, role="admin")
