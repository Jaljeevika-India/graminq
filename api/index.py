# Vercel Python Function entry point: every /api/* request is rewritten here
# (see vercel.json). The FastAPI app itself lives in backend/app.
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend"))

from app.main import app  # noqa: E402,F401
