# Contributing to Jaljeevika Water Body Cluster Planning & Planning Platform

Thank you for contributing to Jaljeevika! This document outlines local development setup, testing standards, environment configuration, and repository safety policies.

---

## 1. Prerequisites

Before working on the codebase, ensure you have the following installed on your machine:

* **Python**: 3.11 or newer (`python --version`)
* **Node.js**: 20 LTS or newer (`node --version`)
* **PostgreSQL & PostGIS**: PostgreSQL 14+ with PostGIS 3.2+ (developed on PostgreSQL 17.6 / PostGIS 3.6.2).
  - Recommended: A free [Supabase](https://supabase.com) project located in **South Asia (Mumbai / ap-south-1)** with the `postgis` extension enabled under *Database → Extensions*.
  - Local: A local PostgreSQL server with `CREATE EXTENSION postgis;`.

---

## 2. Local Setup

### Step 1: Clone & Configure Environment
```bash
cp .env.example .env
```
Populate `.env` with your connection strings and secrets:
* `DATABASE_URL`: Transaction pooler connection string (port **6543** for Supabase).
* `MIGRATE_DATABASE_URL`: Session pooler connection string (port **5432** for Supabase, needed for migrations and bulk CLI tools).
* `JWT_SECRET`: A secure random secret (`python -c "import secrets; print(secrets.token_urlsafe(48))"`).

### Step 2: Install Backend Dependencies
```bash
# Core API dependencies
python -m pip install -r requirements.txt

# Additional CLI and spatial import tooling (optional, for tools/*.py)
python -m pip install -r tools/requirements.txt
```

### Step 3: Install Frontend Dependencies
```bash
cd frontend
npm install
```

### Step 4: Run Database Migrations
```bash
python backend/migrate.py --admin-email admin@jaljeevika.org
```
*(You will be asked for the admin password at a secure hidden prompt. The `--admin-password` flag still exists for automated scripts and test suites only.)*

### Step 5: (Optional) Load Sample Boundaries
```bash
python tools/load_admin_boundaries.py --topojson sample_data/bihar_admin_boundaries.topojson
```

---

## 3. Windows PowerShell Guidelines

When running development and test commands in Windows PowerShell:
1. **Quoted Executables**: Always use the call operator `&` when running an executable wrapped in quotes:
   ```powershell
   & "C:\Program Files\Python313\python.exe" -m pytest backend/tests
   ```
2. **Command Chaining**: PowerShell does not support POSIX `&&`. Use a semicolon `;` instead:
   ```powershell
   cd frontend; npm test
   ```

---

## 4. Testing Guidelines

Tests are split into **unit tests** (no database required) and **integration tests** (database required).

### Backend Unit Tests (No Database Required)
Fast unit tests under `backend/tests/` validate purely algorithmic, parsing, and configuration logic without any database connection:
```bash
# Plan package export/import validation tests (JJ-6)
python -m pytest backend/tests/test_plan_package.py -v

# Environment and Vercel configuration guards
python -m pytest backend/tests/test_config.py -v
```

### Backend Integration Tests (Database Required)
> ⚠️ **CRITICAL SAFETY RULE**: Integration tests execute live SQL statements against the database specified in `TEST_DATABASE_URL`.
> 
> **NEVER** set `TEST_DATABASE_URL` to point to a production, staging, or shared database. It must strictly point to an isolated, disposable test database.

```bash
# Linux / macOS:
TEST_DATABASE_URL="postgresql://postgres:password@localhost:5432/jaljeevika_test" python -m pytest backend/tests

# Windows PowerShell:
$env:TEST_DATABASE_URL="postgresql://postgres:password@localhost:5432/jaljeevika_test"; python -m pytest backend/tests
```

Key test coverage notes:
* `tests/test_integration.py::test_water_bodies_outside_the_loaded_data` covers file uploads for states whose administrative boundaries or reference layers are not yet loaded (the JJ-2 pipeline).

### Frontend Tests
Frontend unit and worker tests run via `vitest` (single pass):
```bash
cd frontend
npm test
```

---

## 5. Deployment & Vercel Environment Guards

The production application deploys to Vercel (FastAPI serverless function + Vite static build) backed by Supabase:
* **Frontend**: Built via `npm run build --prefix frontend` into `frontend/dist`.
* **API Entry**: Handled by `api/index.py` (FastAPI).

### Fail-Closed 503 Guard
On Vercel, every incoming `/api/*` request fails closed immediately with an HTTP **503** status code naming the specific misconfiguration if any required environment variable is missing **or left at a laptop default**:
1. `JWT_SECRET`: Must be at least 32 characters long.
2. `DATABASE_URL`: Must point to the PostgreSQL transaction pooler (port **6543** on Supabase; rejects localhost or session pooler port 5432).
3. `PACK_STORAGE`: Only `supabase` is supported on Vercel (rejects any other value), and requires both `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` to be set.

This fail-closed guard is validated by `backend/tests/test_config.py` without requiring a database connection.

---

## 6. What is Deliberately NOT in the Repository

To prevent repository bloat, protect beneficiary privacy, and secure credentials, the following artifacts are strictly excluded by `.gitignore` and must **NEVER** be committed or shared into collaborative rooms:

1. **`.env*` files**: Never commit `.env`, `.env.cloud`, or `.env.local`.
2. **`data/`**: State packs, raw KML, GeoJSON, and Shapefile dumps live outside version control.
3. **`reports/`**: Generated import logs, inspection reports, and diagnostic dumps.
4. **Survey Spreadsheets**: Any field survey data containing personal names, contact info, farmer details, or beneficiary PII.

---

## 7. Zero Secrets Policy

* **No Hardcoded Credentials**: Never commit passwords, service tokens, or API keys into source code, test fixtures, ticket descriptions, or chat logs.
* **Interactive Prompts**: Sensitive setup scripts (`setup_cloud.bat`, `cloud.bat keys`, and `migrate.py`) request passwords and secrets via secure hidden CLI prompts.
* If a secret is accidentally committed or shared, revoke and rotate it immediately.
