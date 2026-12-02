import mimetypes
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.exceptions import HTTPException

from app.config import Settings, get_settings

BASE = Path(__file__).parent


class SafeStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        try:
            return await super().get_response(path, scope)
        except (OSError, ValueError):
            raise HTTPException(status_code=404) from None


def security_headers(hsts: bool) -> list[tuple[bytes, bytes]]:
    headers = [
        (b"x-content-type-options", b"nosniff"),
        (b"referrer-policy", b"same-origin"),
        (b"x-frame-options", b"DENY"),
    ]
    if hsts:
        headers.append((b"strict-transport-security", b"max-age=63072000; includeSubDomains"))
    return headers


class SecurityHeaders:
    def __init__(self, app, hsts: bool):
        self.app = app
        self.headers = security_headers(hsts)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", [])) + self.headers
            await send(message)

        await self.app(scope, receive, send_with_headers)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    templates = Jinja2Templates(directory=BASE / "templates")
    app.mount("/static", SafeStaticFiles(directory=BASE / "static"), name="static")

    @app.api_route("/healthz", methods=["GET", "HEAD"])
    async def healthz():
        return {"status": "ok"}

    @app.api_route("/", methods=["GET", "HEAD"])
    async def index(request: Request):
        return templates.TemplateResponse(request, "index.html")

    @app.exception_handler(Exception)
    async def server_error(request: Request, exc: Exception):
        # Runs outside user middleware, so it must add the security headers itself.
        response = JSONResponse({"detail": "Internal Server Error"}, status_code=500)
        for k, v in security_headers(settings.cookie_secure):
            response.headers[k.decode()] = v.decode()
        return response

    app.add_middleware(SecurityHeaders, hsts=settings.cookie_secure)
    return app
