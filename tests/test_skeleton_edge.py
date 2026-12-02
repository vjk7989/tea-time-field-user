"""Edge-case tests for T1.3 (field app skeleton)."""
import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import create_app

ROOT = Path(__file__).resolve().parents[1]
APP_DIR = ROOT / "app"
STATIC = APP_DIR / "static"
REQUIRED = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "FIELD_ASSIST_DATA_KEY", "SESSION_SECRET"]
SECURITY = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
}
SECRET_VALUES = {
    "SUPABASE_URL": "https://leak-url-7f3a.invalid",
    "SUPABASE_ANON_KEY": "leak-anon-91c2",
    "FIELD_ASSIST_DATA_KEY": "leak-data-key-55e1",
    "SESSION_SECRET": "leak-session-0b9d",
}


def make_settings(cookie_secure=True):
    return Settings(
        supabase_url="https://example.invalid",
        supabase_anon_key="x",
        field_assist_data_key="x",
        session_secret="x",
        cookie_secure=cookie_secure,
    )


@pytest.fixture
def client():
    return TestClient(create_app(make_settings(True)))


@pytest.fixture
def insecure_client():
    return TestClient(create_app(make_settings(False)))


@pytest.fixture
def clean_env(monkeypatch, tmp_path):
    """No required env vars and a cwd without .env; settings cache cleared."""
    for name in REQUIRED + ["COOKIE_SECURE"]:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.chdir(tmp_path)
    get_settings.cache_clear()
    yield tmp_path
    get_settings.cache_clear()


def assert_security_headers(resp):
    for k, v in SECURITY.items():
        assert resp.headers.get(k) == v, (k, resp.status_code)


def raw_get(app, path, method="GET"):
    """Call the ASGI app with an un-normalised path (bypasses httpx URL cleanup)."""
    messages = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(msg):
        messages.append(msg)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8", "surrogateescape"),
        "root_path": "",
        "query_string": b"",
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 1234),
        "server": ("testserver", 80),
    }
    asyncio.run(app(scope, receive, send))
    start = next(m for m in messages if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    headers = {k.decode().lower(): v.decode() for k, v in start["headers"]}
    return start["status"], headers, body


def subprocess_env(with_values):
    env = {k: v for k, v in os.environ.items() if k.upper() not in REQUIRED + ["COOKIE_SECURE"]}
    env["PYTHONPATH"] = str(ROOT)
    if with_values:
        env.update(SECRET_VALUES)
    return env


# ---------- AC1: factory, no env read at import, asgi module-level app ----------

def test_import_app_main_does_not_read_env(tmp_path):
    r = subprocess.run(
        [sys.executable, "-c", "import app.main, app.config; print('ok')"],
        cwd=tmp_path, env=subprocess_env(False), capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert "ok" in r.stdout


def test_create_app_with_explicit_settings_ignores_missing_env(clean_env):
    app = create_app(make_settings())
    assert TestClient(app).get("/healthz").status_code == 200


def test_create_app_returns_independent_apps():
    a, b = create_app(make_settings(True)), create_app(make_settings(False))
    assert a is not b
    assert "strict-transport-security" in TestClient(a).get("/healthz").headers
    assert "strict-transport-security" not in TestClient(b).get("/healthz").headers


def test_asgi_module_exposes_fastapi_app(tmp_path):
    r = subprocess.run(
        [sys.executable, "-c", "from app.asgi import app; print(type(app).__name__)"],
        cwd=tmp_path, env=subprocess_env(True), capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "FastAPI"


def test_asgi_import_without_env_fails_without_leaking(tmp_path):
    env = subprocess_env(False)
    env["SUPABASE_URL"] = SECRET_VALUES["SUPABASE_URL"]
    r = subprocess.run(
        [sys.executable, "-c", "import app.asgi"],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=60,
    )
    assert r.returncode != 0
    assert "RuntimeError" in r.stderr
    for name in ["SUPABASE_ANON_KEY", "FIELD_ASSIST_DATA_KEY", "SESSION_SECRET"]:
        assert name in r.stderr
    assert SECRET_VALUES["SUPABASE_URL"] not in r.stderr


# ---------- AC2: missing env -> RuntimeError, names only ----------

@pytest.mark.parametrize("missing", REQUIRED)
def test_single_missing_var_named_alone_and_no_values(clean_env, monkeypatch, missing):
    for name, value in SECRET_VALUES.items():
        if name != missing:
            monkeypatch.setenv(name, value)
    with pytest.raises(RuntimeError) as exc:
        get_settings()
    msg = str(exc.value)
    assert missing in msg
    for name, value in SECRET_VALUES.items():
        assert value not in msg
        if name != missing:
            assert name not in msg


def test_missing_error_suppresses_validation_context(clean_env):
    with pytest.raises(RuntimeError) as exc:
        get_settings()
    assert exc.value.__cause__ is None
    assert exc.value.__suppress_context__ is True


def test_invalid_value_error_does_not_echo_value(clean_env, monkeypatch):
    for name, value in SECRET_VALUES.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("COOKIE_SECURE", "leak-bool-zz9")
    with pytest.raises(RuntimeError) as exc:
        get_settings()
    msg = str(exc.value)
    assert "leak-bool-zz9" not in msg
    for value in SECRET_VALUES.values():
        assert value not in msg


def test_empty_string_required_var_treated_as_missing(clean_env, monkeypatch):
    """Copying .env.example verbatim gives empty values; they must not pass as configured."""
    for name, value in SECRET_VALUES.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("SESSION_SECRET", "")
    with pytest.raises(RuntimeError) as exc:
        get_settings()
    assert "SESSION_SECRET" in str(exc.value)


def test_dotenv_in_cwd_values_never_in_error(clean_env):
    (clean_env / ".env").write_text(
        "".join(f"{k}={v}\n" for k, v in SECRET_VALUES.items() if k != "FIELD_ASSIST_DATA_KEY"),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeError) as exc:
        get_settings()
    msg = str(exc.value)
    assert "FIELD_ASSIST_DATA_KEY" in msg
    assert "SESSION_SECRET" not in msg
    for value in SECRET_VALUES.values():
        assert value not in msg


def test_repo_dotenv_does_not_leak_into_clean_cwd(clean_env):
    # Even if the repo has a developer .env, a clean cwd must still fail.
    with pytest.raises(RuntimeError) as exc:
        create_app()
    for name in REQUIRED:
        assert name in str(exc.value)


def test_cookie_secure_env_false_disables_hsts(clean_env, monkeypatch):
    for name, value in SECRET_VALUES.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("COOKIE_SECURE", "false")
    r = TestClient(create_app()).get("/healthz")
    assert "strict-transport-security" not in r.headers


def test_cookie_secure_defaults_true(clean_env, monkeypatch):
    for name, value in SECRET_VALUES.items():
        monkeypatch.setenv(name, value)
    assert get_settings().cookie_secure is True


# ---------- AC3: healthz, docs disabled ----------

def test_healthz_exact_body_and_json_type(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/json")
    assert r.json() == {"status": "ok"}


def test_healthz_ignores_query_string(client):
    r = client.get("/healthz", params={"x": "y" * 4000})
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def test_healthz_trailing_slash_not_500(client):
    r = client.get("/healthz/", follow_redirects=False)
    assert r.status_code in (307, 404)


def test_head_healthz_not_server_error(client):
    r = client.head("/healthz")
    assert r.status_code in (200, 405)
    assert_security_headers(r)


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect"])
def test_docs_and_openapi_disabled(client, path):
    r = client.get(path)
    assert r.status_code == 404
    assert_security_headers(r)


# ---------- AC4: security headers on every response ----------

@pytest.mark.parametrize("path", [
    "/", "/healthz", "/nope", "/static/app.css", "/static/manifest.webmanifest", "/static/missing.css",
])
def test_security_headers_everywhere(client, path):
    assert_security_headers(client.get(path))


@pytest.mark.parametrize("method,path", [
    ("POST", "/healthz"), ("PUT", "/"), ("DELETE", "/healthz"), ("PATCH", "/"),
    ("OPTIONS", "/"), ("POST", "/static/app.css"),
])
def test_unknown_methods_rejected_with_headers(client, method, path):
    r = client.request(method, path)
    assert r.status_code in (404, 405)
    assert_security_headers(r)


def test_custom_method_rejected(client):
    r = client.request("FOO", "/healthz")
    assert r.status_code == 405
    assert_security_headers(r)


def test_hsts_present_when_cookie_secure(client):
    for path in ("/", "/nope", "/static/app.css"):
        h = client.get(path).headers["strict-transport-security"]
        assert re.search(r"max-age=\d{7,}", h)


def test_hsts_absent_when_cookie_insecure(insecure_client):
    for path in ("/", "/healthz", "/nope", "/static/app.css"):
        r = insecure_client.get(path)
        assert "strict-transport-security" not in r.headers
        assert_security_headers(r)


def test_security_headers_not_duplicated(client):
    r = client.get("/")
    for k in SECURITY:
        assert len(r.headers.get_list(k)) == 1


def test_very_long_url_404_with_headers(client):
    r = client.get("/" + "a" * 8000)
    assert r.status_code == 404
    assert_security_headers(r)


def test_very_long_static_name_not_500(client):
    r = client.get("/static/" + "a" * 5000 + ".css")
    assert r.status_code == 404
    assert_security_headers(r)


# ---------- AC5: index page / base.html ----------

def test_index_renders_base_layout(client):
    r = client.get("/")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    html = r.text
    assert re.search(r'<meta name="viewport" content="[^"]*width=device-width', html)
    assert "Poppins" in html
    assert 'href="/static/app.css"' in html
    assert re.search(r'<link rel="manifest" href="/static/manifest.webmanifest">', html)
    assert 'id="logo-mark"' in html and 'href="#logo-mark"' in html
    assert ">TEA<" in html and ">TIME<" in html
    assert "<h1>Sign in</h1>" in html
    assert "{%" not in html and "{{" not in html


def test_index_ignores_query_and_escapes(client):
    r = client.get("/", params={"q": "<script>alert(1)</script>"})
    assert r.status_code == 200
    assert "<script>alert(1)</script>" not in r.text


def _templates_from_app(app):
    for route in app.routes:
        if getattr(route, "path", None) == "/":
            for cell in route.endpoint.__closure__ or ():
                if hasattr(cell.cell_contents, "env"):
                    return cell.cell_contents
    return None


def test_jinja_autoescape_on():
    templates = _templates_from_app(create_app(make_settings()))
    assert templates is not None, "seam: Jinja2Templates not reachable from route closure"
    out = templates.env.from_string("{{ v }}").render(v="<b>&\"x\"</b>")
    assert "<b>" not in out
    assert "&lt;b&gt;" in out


# ---------- AC6: static files ----------

def test_css_content_type(client):
    r = client.get("/static/app.css")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/css")


def test_manifest_content_type_and_json(client):
    r = client.get("/static/manifest.webmanifest")
    assert r.status_code == 200
    assert r.headers["content-type"].split(";")[0].strip() == "application/manifest+json"
    data = json.loads(r.content)
    assert data["name"]
    assert data["short_name"]
    assert data["display"] == "standalone"
    assert data["start_url"] == "/"


def test_head_static_ok(client):
    r = client.head("/static/app.css")
    assert r.status_code == 200
    assert_security_headers(r)


@pytest.mark.parametrize("path", ["/static/", "/static", "/static/app.css/"])
def test_no_directory_listing(client, path):
    r = client.get(path, follow_redirects=False)
    assert r.status_code != 200 or "app.css" not in r.text


@pytest.mark.parametrize("path", [
    "/static/../app/config.py",
    "/static/../config.py",
    "/static/%2e%2e/config.py",
    "/static/..%2fconfig.py",
    "/static/%2e%2e%2fconfig.py",
    "/static/..%5cconfig.py",
    "/static/%252e%252e/config.py",
])
def test_traversal_via_client(client, path):
    r = client.get(path)
    assert r.status_code != 200 or "BaseSettings" not in r.text
    assert "BaseSettings" not in r.text
    assert_security_headers(r)


@pytest.mark.parametrize("path", [
    "/static/../config.py",
    "/static/../../app/config.py",
    "/static/../main.py",
    "/static/..\\config.py",
    "/static/..\\..\\app\\config.py",
    "/static/./../config.py",
    "/static/....//config.py",
    "/static/" + str(APP_DIR / "config.py").replace("\\", "/"),
    "/static/" + str(APP_DIR / "config.py"),
    "/static/..%2fconfig.py",
])
def test_traversal_raw_asgi_path(path):
    app = create_app(make_settings())
    status, headers, body = raw_get(app, path)
    assert b"BaseSettings" not in body and b"create_app" not in body
    assert status in (400, 404, 405), status
    for k, v in SECURITY.items():
        assert headers.get(k) == v


def test_static_symlink_escape_not_served(tmp_path):
    link = STATIC / "_t13_link.py"
    try:
        os.symlink(APP_DIR / "config.py", link)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not permitted on this host")
    try:
        r = TestClient(create_app(make_settings())).get("/static/_t13_link.py")
        assert "BaseSettings" not in r.text
    finally:
        link.unlink()


# ---------- AC7: no secrets committed ----------

def test_env_example_names_only():
    lines = [l.strip() for l in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines()]
    pairs = dict(l.split("=", 1) for l in lines if l and not l.startswith("#"))
    for name in REQUIRED:
        assert name in pairs
        assert pairs[name].strip() == "", f"{name} has a value in .env.example"
    for name, value in pairs.items():
        if name not in REQUIRED:
            assert value.strip().lower() in ("", "true", "false"), name


def test_gitignore_ignores_dotenv():
    lines = [l.strip() for l in (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()]
    assert ".env" in lines or "/.env" in lines
    assert "!.env" not in lines


def test_git_check_ignore_dotenv():
    git = shutil.which("git")
    if not git or not (ROOT / ".git").exists():
        pytest.skip("git repo not available")
    r = subprocess.run([git, "check-ignore", "-q", ".env"], cwd=ROOT, capture_output=True)
    assert r.returncode == 0
    r = subprocess.run([git, "check-ignore", "-q", ".env.example"], cwd=ROOT, capture_output=True)
    assert r.returncode == 1, ".env.example must stay tracked"


def test_no_dotenv_tracked():
    git = shutil.which("git")
    if not git or not (ROOT / ".git").exists():
        pytest.skip("git repo not available")
    r = subprocess.run([git, "ls-files", ".env"], cwd=ROOT, capture_output=True, text=True)
    assert r.stdout.strip() == ""


# ---------- AC8: CSS / layout ----------

@pytest.fixture(scope="module")
def css():
    return (STATIC / "app.css").read_text(encoding="utf-8")


def css_rules(css_text):
    text = re.sub(r"/\*.*?\*/", "", css_text, flags=re.S)
    return [(sel.strip(), body) for sel, body in re.findall(r"([^{}]+)\{([^{}]*)\}", text)]


def decl(body, prop):
    m = re.search(r"(?:^|;)\s*" + re.escape(prop) + r"\s*:\s*([^;]+)", body)
    return m.group(1).strip() if m else None


def px(value):
    m = re.match(r"(\d+(?:\.\d+)?)px", value or "")
    return float(m.group(1)) if m else None


def test_css_light_only(css):
    assert "prefers-color-scheme" not in css
    assert re.search(r"color-scheme\s*:\s*light\b", css)
    assert "color-scheme:dark" not in css.replace(" ", "")


def test_css_brand_tokens(css):
    low = css.lower()
    assert "#ec131e" in low
    assert "#1da94a" in low


def test_body_has_background(css):
    bodies = [b for s, b in css_rules(css) if s == "body"]
    assert bodies and any(decl(b, "background") or decl(b, "background-color") for b in bodies)


def test_inputs_font_at_least_16px(css):
    sizes = []
    for sel, body in css_rules(css):
        parts = [p.strip() for p in sel.split(",")]
        if "input" in parts and decl(body, "font-size"):
            sizes.append(px(decl(body, "font-size")))
    assert sizes, "no font-size rule for input"
    assert all(s is not None and s >= 16 for s in sizes)


@pytest.mark.parametrize("selector", [".btn", ".btn.sm", ".chip"])
def test_tap_targets_at_least_44px(css, selector):
    heights = [px(decl(b, "min-height")) for s, b in css_rules(css) if s == selector and decl(b, "min-height")]
    assert heights, f"{selector} has no min-height"
    assert all(h is not None and h >= 44 for h in heights)


def test_no_rule_shrinks_tap_target_below_44(css):
    for sel, body in css_rules(css):
        if re.search(r"\.(btn|chip)\b", sel):
            h = px(decl(body, "min-height"))
            if h is not None:
                assert h >= 44, sel


def test_box_sizing_and_min_width_zero(css):
    star = [b for s, b in css_rules(css) if s == "*"]
    assert star
    assert any(decl(b, "box-sizing") == "border-box" for b in star)
    assert any(decl(b, "min-width") == "0" for b in star)


def test_horizontal_overflow_guard(css):
    bodies = [b for s, b in css_rules(css) if s == "body"]
    assert any(decl(b, "overflow-x") in ("clip", "hidden") for b in bodies)


def test_css_braces_balanced(css):
    assert css.count("{") == css.count("}")
