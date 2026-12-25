# How deployments behave

The following defaults apply to single-app projects. Compose projects follow [their own lifecycle](compose.md).

- **Zero downtime.** A new version starts next to the running one and only receives traffic once it is ready: its container port accepts connections or, when a *health check path* is set (Configuration → Healthcheck), that path answers 2xx/3xx. If it crashes or never becomes ready, the deployment fails, its last output is added to the build log, and the old version keeps serving. The old container then gets 10 seconds to finish in-flight requests.
- **Builds.** A repository with a `Dockerfile` is built with it. Otherwise, with a `package.json`, Runix generates one for Node.js and Bun apps: it picks the Node version from `.nvmrc`, `.node-version` or `engines.node`, installs with the lockfile's package manager (`npm ci`, pnpm, Yarn, Bun) using a persistent download cache, runs the `build` script, and runs the app as an unprivileged user with `NODE_ENV=production`. A folder of plain HTML with none of these is served as a static site. Apps receive `PORT` set to the container port. Variables with public framework prefixes (`NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, ...) are also available at build time; other variables reach generated Node servers at runtime. Static builds receive all project variables. Keep secrets out of static projects.
- **Other languages.** A repository with no `Dockerfile` and no `package.json` is built with [Railpack](https://railpack.com): Python (`requirements.txt`, `pyproject.toml`), Go (`go.mod`), PHP (`composer.json` or `index.php`), Ruby (`Gemfile`) and Java (`pom.xml`, Gradle). Railpack also recognises Rust, Elixir, Deno, .NET and a plain `start.sh` script; those are not part of Runix's own tests. The build log names what was found and what will run:

  ```text
  Detected: Python (python 3.13.18; pip, flask)
    Install  pip install -r requirements.txt   [detected]
    Build    (none)
    Start    gunicorn --bind 0.0.0.0:${PORT:-8000} app:app   [detected]
  ```

  The app must listen on `0.0.0.0` and the port in `$PORT`. Project variables are available to install and build steps as build secrets, never as image layers. Ruby apps need a committed `Gemfile.lock`. PHP apps are served by FrankenPHP on the project's container port. A repository that also has an `index.html` (a PHP site, say) is still built as an app, not served as static files. If nothing is recognised, the deployment fails and says what to add: the language's project file, a `start.sh`, or a `Dockerfile`. If the language is recognised but no way to start the app is, it asks for a start command.

- **Build and start commands.** Configuration → General has an install, a build and a start command per project. Each one is independent: an empty field keeps what Runix detected (shown in the field as its placeholder after the first deployment), and a filled one replaces just that step and is marked `[project setting]` in the build log. They apply to Node.js and Railpack builds, and the install and build commands to static builds; a repository's own `Dockerfile` ignores them, and the log says so. A command is one shell line; project variables are available to it. For Railpack builds the install command runs after the language's own setup (a Python virtualenv is already active, so `pip install -r requirements-prod.txt` is enough); languages that build in one step (Java, plain PHP) run it just before the build. Changes apply on the next deployment.
- **Limits.** A build is stopped after 20 minutes (`RUNIX_BUILD_TIMEOUT_SEC`). Builds can be cancelled from the deployment page. When several deployments of one project are queued, only the newest is built.
- **Several builds at once.** Projects build side by side, one per 2 CPUs and 2 GB of build memory, at most 4 (`RUNIX_BUILD_CONCURRENCY`). One project builds one deployment at a time; the next one waits without holding up others.
- **Build resources.** Builds run in a BuildKit container (`buildx_buildkit_runix-railpack0`), on SSH servers too. All builds on a machine together get three quarters of its CPUs and memory, so a heavy build does not push out running apps. Change that with `RUNIX_BUILD_CPUS` and `RUNIX_BUILD_MEMORY_MB`. The first build downloads BuildKit. If the container cannot start, the build log says so and Docker's own builder is used without limits.

  Set both to `0` to always use Docker's own builder. Do that if a Dockerfile starts `FROM` an image that exists only on this machine, or if builds need the registry mirror or HTTP proxy from Docker's own settings: the build container does not know them. Railpack builds still use the container on engines with the classic image store, such as Docker 28.
- **Failures.** If the worker crashes, a build it was running is marked failed within about two minutes, and queued deployments are picked up again. On a normal restart (`systemctl restart runix@worker`) an interrupted build goes back to the queue and starts again.
- **Disk.** The last 5 inactive successful deployments per project keep their images for instant rollback (`RUNIX_KEEP_DEPLOYMENTS`). Older ones, dangling images, build cache unused for three days, leftover checkouts and orphaned containers are removed every 6 hours. Container logs rotate at 3 × 10 MB per app.
- **Traffic.** WebSockets and server-sent events work. Apps see the original `Host` and the visitor's address in `X-Forwarded-For` / `X-Real-IP`.
- **Health.** `GET /api/health` returns 200 when Postgres and Redis are reachable and 503 otherwise. Point an uptime monitor at it.

[Runix guides](../../README.md)
