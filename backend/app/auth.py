"""Authentication (JWT bearer tokens) and role checks.

Roles
  admin    upload/delete/reprocess datasets, manage layers and users, everything below
  analyst  view layers, filter, analyse, export, assign field work
  field    view assigned water bodies, navigate, submit surveys and photos
"""
from __future__ import annotations

import datetime as dt
from typing import Callable

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Request, status
from pydantic import BaseModel

from . import db
from .config import get_settings

ROLES = ("admin", "analyst", "field")


class User(BaseModel):
    id: int
    email: str
    full_name: str
    role: str

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"

    @property
    def is_field(self) -> bool:
        return self.role == "field"


def hash_password(pw: str) -> str:
    return bcrypt.hashpw(pw.encode(), bcrypt.gensalt(rounds=12)).decode()


def verify_password(pw: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(pw.encode(), hashed.encode())
    except ValueError:
        return False


def create_token(user: User) -> str:
    s = get_settings()
    now = dt.datetime.now(dt.timezone.utc)
    payload = {"sub": str(user.id), "role": user.role, "iat": now, "exp": now + dt.timedelta(hours=s.jwt_expire_hours)}
    return jwt.encode(payload, s.jwt_secret, algorithm="HS256")


def _token_from_request(request: Request) -> str | None:
    h = request.headers.get("authorization", "")
    if h.lower().startswith("bearer "):
        return h[7:].strip()
    # <img>/<a download> cannot send headers; allow ?token= for GET only
    if request.method == "GET":
        return request.query_params.get("token")
    return None


def current_user(request: Request) -> User:
    token = _token_from_request(request)
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    try:
        payload = jwt.decode(token, get_settings().jwt_secret, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Session expired, please sign in again")
    row = db.fetch_one(
        "SELECT id, email, full_name, role FROM app_user WHERE id = %s AND is_active", (int(payload["sub"]),)
    )
    if not row:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "User not found or disabled")
    return User(**row)


def require(*roles: str) -> Callable[..., User]:
    def dep(user: User = Depends(current_user)) -> User:
        if user.role not in roles:
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"Requires role: {' or '.join(roles)}")
        return user

    return dep


any_user = current_user
analyst_or_admin = require("admin", "analyst")
admin_only = require("admin")
