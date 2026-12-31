"""Copy the online settings into a Vercel project (production and preview).

    vercel_env.bat                                          the main site: .env.cloud -> jaljeevika-gis
    python tools/vercel_env.py --env .env.neon --project jaljeevika-mh-mp   another database's deployment

Run it after setup_cloud.bat (main site), or after creating another site's settings file with its DATABASE_URL
(docs/DEPLOYMENT.md, "Several sites"). Values are passed to the Vercel CLI on standard input and are never
printed; secrets are stored as Vercel "sensitive" variables (nobody can read them back, the app can).
Another database's deployment answers for its states behind the main site (backend/app/federation.py): it
has no pack storage (it never gets the storage key) and the main site's login secret, so one sign-in works for
every state. The main site also gets REMOTE_SITES (cloud.bat --env .env.<db> join-main <its url> writes it).
Safe to run again: existing values are replaced (--force).
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
MAIN = ROOT / ".env.cloud"
# name -> sensitive?   DATABASE_URL is the pooled address, the one serverless functions use
VARS = {"DATABASE_URL": True, "JWT_SECRET": True, "SUPABASE_SERVICE_KEY": True,
        "SUPABASE_URL": False, "PACK_STORAGE": False}
OPTIONAL = {"REMOTE_SITES": True}     # main site only, when other databases answer for some states
SHARED = ("SUPABASE_URL", "SUPABASE_SERVICE_KEY", "PACK_STORAGE")     # the main site's pack storage
# another site keeps its states loaded and has no pack storage: it never gets the storage key
TARGETS = ("production", "preview")


def read_env(path: Path) -> dict[str, str]:
    out = {}
    for ln in path.read_text(encoding="utf8").splitlines():
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k, v = s.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def pooled_url(url: str) -> str:
    """Neon's pooled address for a direct one (the endpoint id gets -pooler): either string may be pasted."""
    u = urlsplit(url)
    host = u.hostname or ""
    if host.endswith(".neon.tech") and "-pooler." not in host and host.startswith("ep-"):
        ep, rest = host.split(".", 1)
        return url.replace(f"@{host}", f"@{ep}-pooler.{rest}", 1)
    return url


def problems(v: dict[str, str]) -> list[str]:
    needed = [k for k in VARS if not (v.get("PACK_STORAGE") == "none" and k in ("SUPABASE_URL", "SUPABASE_SERVICE_KEY"))]
    out = [f"{k} is empty" for k in needed if not v.get(k)]
    url = v.get("DATABASE_URL", "")
    if "[YOUR-PASSWORD]" in url:
        out.append("DATABASE_URL still has [YOUR-PASSWORD]")
    u = urlsplit(url)
    host = (u.hostname or "").lower()
    if host.endswith("pooler.supabase.com") and u.port != 6543:
        out.append("DATABASE_URL must be Supabase's transaction pooler (port 6543)")
    if url and not url.startswith(("postgresql://", "postgres://")):
        out.append("DATABASE_URL must start with postgresql:// (a database address, not a storage or API key)")
    if v.get("PACK_STORAGE") and v["PACK_STORAGE"] not in ("supabase", "none"):
        out.append("PACK_STORAGE must be supabase (main site) or none (another site)")
    if v.get("JWT_SECRET") and len(v["JWT_SECRET"]) < 32:
        out.append("JWT_SECRET is shorter than 32 characters")
    return out


def site_values(env_file: Path) -> dict[str, str]:
    """Settings of a deployment: its own file; another database's also has no pack storage and the main site's
    login secret (a person signed in on the main site is signed in for its states too)."""
    v = read_env(env_file)
    if v.get("DATABASE_URL"):
        v["DATABASE_URL"] = pooled_url(v["DATABASE_URL"])   # serverless functions use the pooled address
    if env_file.resolve() != MAIN.resolve():
        v.setdefault("PACK_STORAGE", "none")
        v["JWT_SECRET"] = (read_env(MAIN) if MAIN.exists() else {}).get("JWT_SECRET", "")
        v.pop("REMOTE_SITES", None)
    return v


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--env", default=".env.cloud", help="settings file of the site (default .env.cloud)")
    ap.add_argument("--project", help="Vercel project of the site (default: the linked one, jaljeevika-gis)")
    a = ap.parse_args()
    env_file = Path(a.env) if Path(a.env).is_absolute() else ROOT / a.env
    if not env_file.exists():
        sys.exit(f"{env_file.name} not found. Main site: run setup_cloud.bat. Another site: create it with a "
                 "DATABASE_URL=postgresql://... line.")
    if env_file.resolve() != MAIN.resolve() and not a.project:
        sys.exit("Another site's settings go to its own Vercel project: add --project <name>")
    vercel = shutil.which("vercel")
    if not vercel:
        sys.exit("The Vercel CLI is not installed: npm install -g vercel, then vercel login.")
    if not (ROOT / ".vercel" / "project.json").exists():
        sys.exit("This folder is not linked to a Vercel project: vercel link --project jaljeevika-gis")
    bad = problems(site_values(env_file))
    if bad:
        sys.exit("Not ready, nothing was sent:\n  - " + "\n  - ".join(bad))
    v = site_values(env_file)
    failed = []
    for name, secret in {**VARS, **{k: s for k, s in OPTIONAL.items() if v.get(k)}}.items():
        if v["PACK_STORAGE"] == "none" and name in ("SUPABASE_URL", "SUPABASE_SERVICE_KEY"):
            continue
        for target in TARGETS:
            cmd = [vercel, "env", "add", name, target, "--force", "--yes", "--cwd", str(ROOT),
                   "--sensitive" if secret else "--no-sensitive"] + (["--project", a.project] if a.project else [])
            r = subprocess.run(cmd, input=v[name], capture_output=True, text=True)
            ok = r.returncode == 0
            print(f"  {name:22s} {target:10s} {'set' if ok else 'FAILED'}", flush=True)
            if not ok:
                failed.append(f"{name} ({target}): {(r.stderr or r.stdout).strip()[-300:]}")
    if failed:
        sys.exit("Some variables were not set:\n  " + "\n  ".join(failed))
    print(f"\nThe settings are in Vercel{' project ' + a.project if a.project else ''}. "
          "Next: run the deploy step.")


if __name__ == "__main__":
    main()
