import pytest
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import create_app

REQUIRED = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "FIELD_ASSIST_DATA_KEY", "SESSION_SECRET"]


@pytest.fixture
def client():
    settings = Settings(
        supabase_url="https://example.invalid",
        supabase_anon_key="x",
        field_assist_data_key="x",
        session_secret="x",
        cookie_secure=True,
    )
    return TestClient(create_app(settings))


def test_healthz(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def test_security_headers(client):
    h = client.get("/").headers
    assert "max-age" in h["strict-transport-security"]
    assert h["x-content-type-options"] == "nosniff"
    assert h["referrer-policy"] == "same-origin"
    assert h["x-frame-options"] == "DENY"


def test_index_and_static(client):
    assert "Sign in" in client.get("/").text
    assert client.get("/static/app.css").status_code == 200
    assert client.get("/static/manifest.webmanifest").status_code == 200


def test_missing_env_names_all_vars(monkeypatch, tmp_path):
    for name in REQUIRED:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.chdir(tmp_path)
    get_settings.cache_clear()
    with pytest.raises(RuntimeError) as exc:
        create_app()
    get_settings.cache_clear()
    for name in REQUIRED:
        assert name in str(exc.value)
