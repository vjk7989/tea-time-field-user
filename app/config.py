from functools import lru_cache

from pydantic import Field, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env", extra="ignore", str_strip_whitespace=True
    )

    supabase_url: str = Field(min_length=1)
    supabase_anon_key: str = Field(min_length=1)
    field_assist_data_key: str = Field(min_length=1)
    session_secret: str = Field(min_length=1)
    cookie_secure: bool = True


@lru_cache
def get_settings() -> Settings:
    try:
        return Settings()
    except ValidationError as exc:
        missing = sorted(
            str(e["loc"][0]).upper()
            for e in exc.errors()
            if e["type"] in ("missing", "string_too_short")
        )
        if not missing:
            raise RuntimeError("Invalid configuration; check .env against .env.example") from None
        raise RuntimeError(
            "Missing required environment variables: " + ", ".join(missing)
            + ". Copy .env.example to .env and fill them in."
        ) from None
