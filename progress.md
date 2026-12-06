What We've Built (End-to-End MVP Live)
Infrastructure & Monorepo: Dockerized PostgreSQL and Redis running locally, organized into packages/ (db, queue, shared) and apps/ (api, worker).

Database (packages/db): Postgres tables for projects (with slug, repo_url, branch, deployment_mode, active_deployment_id) and deployments.

Queue (packages/queue): Redis Stream (runix:deployments) with createRedisClient and enqueueDeployment helpers.

Control Plane API (apps/api): Fastify server on port 4000 with:

GET /health

POST /projects — registers a project in Postgres.

POST /deployments — creates a deployment record and pushes its ID to Redis.

Build & Deploy Worker (apps/worker):

Consumes jobs from Redis using a consumer group (runix-workers) and acknowledges (xAck) them.

Git Cloner (git.ts): Shallow-clones (--depth 1) the target repo and branch into tmp/builds/<deploymentId>.

Docker Engine (docker.ts): Auto-generates a smart Node.js Dockerfile if one is missing (inspects package.json for start script or entry file), builds the image, runs the container on a dynamic host port (-p 0:3000), and prints the live URL.

Verified End-to-End: Successfully deployed docker/getting-started-app from GitHub URL to a live running container in the browser (http://localhost:32771).

What's Remaining
Deployment State & DB Tracking: Update deployment status in Postgres (queued → building → live / failed), save port and container_name, and update projects.active_deployment_id.

Reverse Proxy (apps/proxy): Route clean subdomain URLs (e.g., [http://docker-hello.localhost:8080](http://docker-hello.localhost:8080)) dynamically to the project's active container port instead of exposing random ports.

Container & Disk Cleanup: Stop/remove the previous container once a new deployment is healthy, and clean up tmp/builds/<deploymentId> after building.

Live Build & Runtime Logs: Capture docker build stdout/stderr (store in DB or stream via Redis) so build failures are visible via API/UI instead of only in the worker terminal.

Environment Variables & Port Config: Allow projects to store custom env vars and custom container ports (not hardcoded to 3000).

Static Site Mode: Support deployment_mode = 'static' (build assets and serve via proxy/object storage without keeping a Node container running).

Dashboard / CLI & GitHub Webhooks: A simple UI or CLI to create projects, view logs, and trigger auto-deploys on git push.

Minor Cleanup: Add repo_url to 001_init.sql (so fresh DB setups don't need ALTER TABLE) and fix workspace imports (@runix/db, @runix/queue) so relative ../../../packages/... paths aren't needed.