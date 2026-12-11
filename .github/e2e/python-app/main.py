"""Test app for .github/workflows/e2e.yml: built by Railpack (no Dockerfile, no package.json)."""
import os
import platform

from flask import Flask

app = Flask(__name__)


@app.get("/")
def index():
    return f"runix-e2e python {platform.machine()}\n"


@app.get("/db")
def visits():
    # Reads the URL Runix puts into the project's environment when a database is linked.
    import psycopg

    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        connection.execute("CREATE TABLE IF NOT EXISTS visits (id serial PRIMARY KEY)")
        connection.execute("INSERT INTO visits DEFAULT VALUES")
        count = connection.execute("SELECT count(*) FROM visits").fetchone()[0]
    return f"{count}\n"


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
