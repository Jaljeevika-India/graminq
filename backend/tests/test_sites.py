"""One site per database: the tools that set up another site's database and its Vercel settings."""
import cloud_cli
import vercel_env


def test_direct_address_from_the_pooled_one():
    sb = "postgresql://postgres.abcd:pw@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres"
    assert cloud_cli.direct_url(sb) == "postgresql://postgres.abcd:pw@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres"
    neon = "postgresql://neondb_owner:pw@ep-cool-leaf-a1b2c3d4-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require"
    assert cloud_cli.direct_url(neon) == "postgresql://neondb_owner:pw@ep-cool-leaf-a1b2c3d4.us-east-2.aws.neon.tech/neondb?sslmode=require"
    for same in ("postgresql://postgres:pw@localhost:5440/jj", neon.replace("-pooler", ""), sb.replace(":6543", ":5432")):
        assert cloud_cli.direct_url(same) == same


def _ok():
    return {"DATABASE_URL": "postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require",
            "JWT_SECRET": "s" * 40, "SUPABASE_SERVICE_KEY": "k" * 40, "SUPABASE_URL": "https://x.supabase.co",
            "PACK_STORAGE": "supabase"}


def test_site_settings_are_checked_before_anything_is_sent():
    assert vercel_env.problems(_ok()) == []
    # Neon: either string may be pasted; the site always gets the pooled one
    direct = _ok()["DATABASE_URL"].replace("-pooler", "")
    assert vercel_env.pooled_url(direct) == _ok()["DATABASE_URL"] == vercel_env.pooled_url(_ok()["DATABASE_URL"])
    assert vercel_env.problems({**_ok(), "DATABASE_URL": direct}) == []
    session = {**_ok(), "DATABASE_URL": "postgresql://u:p@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres"}
    assert any("6543" in p for p in vercel_env.problems(session))
    # a storage endpoint or an API key pasted in place of the database address is refused
    for wrong in ("https://br-little-dew.storage.c-7.us-east-2.aws.neon.tech", "nt_live_abc", "libsql://x.turso.io"):
        assert any("postgresql://" in p for p in vercel_env.problems({**_ok(), "DATABASE_URL": wrong}))


def test_a_site_without_pack_storage_is_configured_and_refuses_pack_steps(monkeypatch):
    from fastapi.testclient import TestClient

    from app.config import Settings, production_problems
    on_vercel = {"VERCEL": "1"}
    base = dict(jwt_secret="s" * 40, database_url="postgresql://u:p@ep-x-pooler.us-east-2.aws.neon.tech/neondb")
    assert production_problems(Settings(**base, pack_storage="none"), on_vercel) == []
    assert production_problems(Settings(**base, pack_storage="supabase"), on_vercel) != []     # needs its keys
    assert production_problems(Settings(**base, pack_storage="local"), on_vercel) != []

    from app import auth
    from app.main import app
    from app.services import packs
    monkeypatch.setattr(packs, "packs_enabled", lambda: False)
    app.dependency_overrides[auth.any_user] = lambda: auth.User(id=1, email="a@b.c", full_name="A", role="admin")
    try:
        r = TestClient(app).post("/api/state-packs/10000001/load")
        assert r.status_code == 422 and "keeps its states loaded" in r.json()["detail"]
    finally:
        app.dependency_overrides.clear()


def test_another_database_gets_no_storage_key_and_the_main_login(tmp_path, monkeypatch):
    main = tmp_path / ".env.cloud"
    main.write_text("DATABASE_URL=postgresql://main\nJWT_SECRET=" + "m" * 40 + "\nSUPABASE_URL=https://main.supabase.co\n"
                    "SUPABASE_SERVICE_KEY=" + "k" * 40 + "\nPACK_STORAGE=supabase\n", encoding="utf8")
    site = tmp_path / ".env.mh"
    site.write_text("DATABASE_URL=postgresql://u:p@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres\n", encoding="utf8")
    monkeypatch.setattr(vercel_env, "MAIN", main)
    v = vercel_env.site_values(site)
    assert v["PACK_STORAGE"] == "none" and not v.get("SUPABASE_SERVICE_KEY")   # the storage key stays on the main site
    assert v["JWT_SECRET"] == "m" * 40                                      # one sign-in for every state
    assert "JWT_SECRET" not in site.read_text()                             # nothing written into your file
    assert vercel_env.problems(v) == []
    assert vercel_env.site_values(main)["JWT_SECRET"] == "m" * 40           # the main site keeps its own
    neon = tmp_path / ".env.mp"
    neon.write_text("DATABASE_URL=postgresql://u:p@ep-cool-leaf-123.us-east-2.aws.neon.tech/neondb?sslmode=require\n",
                    encoding="utf8")
    assert "@ep-cool-leaf-123-pooler.us-east-2.aws.neon.tech/" in vercel_env.site_values(neon)["DATABASE_URL"]
    assert "-pooler" not in neon.read_text()                                # the file you saved is left as it is
