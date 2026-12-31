"""Production guard: on Vercel, laptop defaults must stop the API instead of running half-configured."""
import json
import os
import subprocess
import sys
from pathlib import Path

from app.config import DEFAULT_JWT_SECRET, Settings, production_problems

ROOT = Path(__file__).resolve().parents[2]
GOOD = dict(jwt_secret="x" * 48, pack_storage="supabase", supabase_url="https://abc.supabase.co",
            supabase_service_key="sb_secret_test",
            database_url="postgresql://postgres.abc:pw@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres")
ON_VERCEL = {"VERCEL": "1"}


def settings(**kw) -> Settings:
    return Settings(_env_file=None, **{**GOOD, **kw})


def test_off_vercel_nothing_is_checked():
    assert production_problems(Settings(_env_file=None), env={}) == []


def test_good_vercel_settings_pass():
    assert production_problems(settings(), env=ON_VERCEL) == []


def test_every_laptop_default_is_reported():
    # the defaults themselves (conftest sets JWT_SECRET for the run, so pass them explicitly)
    defaults = {k: f.default for k, f in Settings.model_fields.items()}
    assert defaults["jwt_secret"] == DEFAULT_JWT_SECRET and "localhost" in defaults["database_url"]
    text = " ".join(production_problems(Settings(_env_file=None, **defaults), env=ON_VERCEL))
    assert "JWT_SECRET" in text and "DATABASE_URL" in text and "PACK_STORAGE" in text


def test_short_secret_and_wrong_pooler_port():
    p = production_problems(settings(jwt_secret="short",
                                     database_url="postgresql://u:pw@aws-0-x.pooler.supabase.com:5432/postgres"),
                            env=ON_VERCEL)
    assert any("JWT_SECRET" in m for m in p)
    assert any("6543" in m for m in p)


def test_supabase_storage_needs_url_and_key():
    p = production_problems(settings(supabase_service_key=""), env=ON_VERCEL)
    assert p == ["SUPABASE_URL and SUPABASE_SERVICE_KEY are needed for PACK_STORAGE=supabase."]


def test_messages_never_contain_values():
    s = settings(jwt_secret="tiny-secret-value", database_url="postgresql://u:hunter2@localhost:5432/x",
                 supabase_service_key="")
    text = " ".join(production_problems(s, env=ON_VERCEL))
    for secret in ("tiny-secret-value", "hunter2"):
        assert secret not in text


def test_api_answers_503_when_misconfigured_on_vercel():
    # a fresh interpreter, so the module-level guard runs with these variables (and not this test run's)
    env = {**os.environ, "VERCEL": "1", "JWT_SECRET": "short-secret-xyz", "PACK_STORAGE": "local",
           "DATABASE_URL": "postgresql://u:hunter2@localhost:5440/x"}
    code = ("import json; from fastapi.testclient import TestClient; from app.main import app; "
            "r = TestClient(app).get('/api/health'); print(json.dumps([r.status_code, r.text]))")
    out = subprocess.run([sys.executable, "-c", code], cwd=ROOT / "backend", env=env,
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr[-2000:]
    status, body = json.loads(out.stdout.strip().splitlines()[-1])
    assert status == 503
    assert "JWT_SECRET" in body and "PACK_STORAGE" in body
    assert "short-secret-xyz" not in body and "hunter2" not in body
