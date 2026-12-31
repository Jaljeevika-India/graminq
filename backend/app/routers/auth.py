from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .. import db, federation
from ..auth import ROLES, User, admin_only, any_user, create_token, hash_password, verify_password

router = APIRouter(tags=["auth & users"])


class LoginIn(BaseModel):
    email: str
    password: str


class RegisterIn(BaseModel):
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    full_name: str = ""
    # Anyone can sign up here, so never as an admin: administrators are made by an existing admin (POST /users) or by migrate.py.
    role: str = Field(default="analyst", pattern="^(analyst|field)$")
    password: str = Field(min_length=8)


@router.post("/auth/login")
def login(body: LoginIn):
    row = db.fetch_one(
        "SELECT id, email, full_name, role, password_hash, is_active FROM app_user WHERE lower(email) = lower(%s)",
        (body.email.strip(),),
    )
    if not row or not row["is_active"] or not verify_password(body.password, row["password_hash"]):
        raise HTTPException(401, "Incorrect email or password")
    db.execute("UPDATE app_user SET last_login_at = now() WHERE id = %s", (row["id"],))
    user = User(id=row["id"], email=row["email"], full_name=row["full_name"], role=row["role"])
    return {"token": create_token(user), "user": user.model_dump()}


@router.post("/auth/register", status_code=201)
def register(body: RegisterIn):
    if db.fetch_one("SELECT 1 FROM app_user WHERE lower(email) = lower(%s)", (body.email.strip(),)):
        raise HTTPException(409, "An account with this email already exists")
    name = body.full_name.strip() or body.email.split("@")[0].capitalize()
    row = db.fetch_one(
        "INSERT INTO app_user (email, full_name, role, password_hash) VALUES (%s, %s, %s, %s) "
        "RETURNING id, email, full_name, role, is_active",
        (body.email.strip(), name, body.role, hash_password(body.password)),
    )
    federation.replicate_user(row["id"])
    user = User(id=row["id"], email=row["email"], full_name=row["full_name"], role=row["role"])
    return {"token": create_token(user), "user": user.model_dump()}


@router.get("/auth/me")
def me(user: User = Depends(any_user)):
    return user.model_dump()


class UserIn(BaseModel):
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    full_name: str = ""
    role: str = Field(pattern="^(admin|analyst|field)$")
    password: str = Field(min_length=8)


class UserPatch(BaseModel):
    full_name: str | None = None
    role: str | None = Field(default=None, pattern="^(admin|analyst|field)$")
    password: str | None = Field(default=None, min_length=8)
    is_active: bool | None = None


@router.get("/users")
def list_users(user: User = Depends(any_user)):
    # everyone may see the list of field workers (for assignment); only admins see all details
    rows = db.fetch_all(
        """SELECT id, email, full_name, role, is_active, created_at, last_login_at,
                  (SELECT count(*) FROM field_assignment fa WHERE fa.user_id = u.id AND fa.status = 'open') AS open_assignments
           FROM app_user u ORDER BY role, full_name, email"""
    )
    if not user.is_admin:
        rows = [{"id": r["id"], "full_name": r["full_name"], "email": r["email"], "role": r["role"]}
                for r in rows if r["is_active"]]
    return rows


@router.post("/users", status_code=201)
def create_user(body: UserIn, _: User = Depends(admin_only)):
    if db.fetch_one("SELECT 1 FROM app_user WHERE lower(email) = lower(%s)", (body.email,)):
        raise HTTPException(409, "A user with this email already exists")
    row = db.fetch_one(
        "INSERT INTO app_user (email, full_name, role, password_hash) VALUES (%s, %s, %s, %s) "
        "RETURNING id, email, full_name, role, is_active",
        (body.email, body.full_name, body.role, hash_password(body.password)),
    )
    federation.replicate_user(row["id"])          # the same person in every database (one login)
    return row


@router.patch("/users/{user_id}")
def update_user(user_id: int, body: UserPatch, admin: User = Depends(admin_only)):
    sets, params = [], []
    if body.full_name is not None:
        sets.append("full_name = %s"); params.append(body.full_name)
    if body.role is not None:
        if user_id == admin.id and body.role != "admin":
            raise HTTPException(400, "You cannot remove your own admin role")
        sets.append("role = %s"); params.append(body.role)
    if body.password is not None:
        sets.append("password_hash = %s"); params.append(hash_password(body.password))
    if body.is_active is not None:
        if user_id == admin.id and not body.is_active:
            raise HTTPException(400, "You cannot disable your own account")
        sets.append("is_active = %s"); params.append(body.is_active)
    if not sets:
        raise HTTPException(400, "Nothing to update")
    row = db.fetch_one(
        f"UPDATE app_user SET {', '.join(sets)} WHERE id = %s RETURNING id, email, full_name, role, is_active",
        (*params, user_id),
    )
    if not row:
        raise HTTPException(404, "User not found")
    federation.replicate_user(user_id)
    return row


assert set(ROLES) == {"admin", "analyst", "field"}
