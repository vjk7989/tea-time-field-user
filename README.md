# Tea Time Field Assist: field app

Officer-facing FastAPI + Jinja2 app (installable as a PWA). The admin repo holds the dashboard and database migrations.

## Setup

```
python -m venv .venv
.venv\Scripts\activate        # source .venv/bin/activate on Linux/macOS
pip install -e ".[test]"
copy .env.example .env        # then fill in the values; never commit .env
```

The app refuses to start if a required variable is missing and names each one.

## Run

```
uvicorn app.asgi:app --reload
```

## Test

```
pytest
```
