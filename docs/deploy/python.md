# Deploy Python

[Sign in with the CLI](cli.md). Put `requirements.txt` or `pyproject.toml` at the project root. A Dockerfile takes precedence over Railpack. The Compose image includes Railpack.

For a small Flask app, include these dependencies in `requirements.txt`.

```text
Flask
gunicorn
```

Save this as `app.py` alongside it.

```python
from flask import Flask

app = Flask(__name__)

@app.get("/")
def index():
    return "Hello from Runix"
```

Deploy from that folder or select **Server** for a [Git project](github.md).

```sh
runix deploy --mode server --port 8000
```

Open the deployment log and check the detected language, install step and start command. If detection needs help, set **Configuration → General → Start command** to `gunicorn --bind 0.0.0.0:$PORT app:app`. Set the health check path to `/`, save and redeploy. Open the URL to verify the greeting.

[Runix guides](../../README.md)
