# Deploy Node.js or Next.js

[Sign in with the CLI](cli.md) and open your app folder. For Git deployments, put the same files at the repository root and choose **Server** in **New project**.

1. Keep `package.json` and your lockfile together. For Next.js with server rendering, check that `scripts` includes both commands.

```json
{
  "scripts": {
    "build": "next build",
    "start": "next start"
  }
}
```

2. Deploy from the directory containing `package.json`.

```sh
runix deploy --mode server --port 3000
```

3. Open the printed URL. For a Node server, bind to `0.0.0.0` and read `process.env.PORT`. A static export that writes `out/index.html` can use [static mode](static.md).
4. In **Configuration → Environment variables**, add runtime credentials such as mail settings. Only use `NEXT_PUBLIC_` for values visitors can see. Save and redeploy. If the first build needs variables, configure the project before deploying from Git or rerun `runix deploy` after saving them.

The worker honors an existing Dockerfile. Otherwise it chooses a package manager from the lockfile and a Node version from `.nvmrc`, `.node-version` or `engines.node`, defaulting to Node 24. See [build settings](builds.md) for command overrides.

## Multiple Node workers

For a stateless HTTP app, install PM2 as a production dependency with `npm install pm2`. Use [PM2's Docker runtime](https://pm2.keymetrics.io/docs/usage/docker-pm2-nodejs/) in the start script. This example uses [two worker processes](https://pm2.keymetrics.io/docs/usage/cluster-mode/) on one port.

```json
{
  "scripts": {
    "start": "pm2-runtime start server.js -i 2"
  }
}
```

Choose **Server** mode and set the project's CPU and memory limits for the combined workers. A two-worker app needs enough RAM for both Node processes and PM2. Keep sessions in shared storage. Runix manages the container and PM2 manages its workers. See [Logs and hardware usage](../logs.md) for container output and CPU readings.

## Image size

For a single-package Next.js app using the standard scripts above, Runix requests standalone output and copies the traced server, static assets and public folder to a small Node runtime. An explicit Next configuration can override the default. If no standalone server was generated, Runix falls back to `next start`. A custom start command or Dockerfile lets you control runtime files yourself.

Generated single-package npm server images prune dev dependencies after building. Runix skips pruning for custom commands, workspaces and start scripts referencing development tools. Keep runtime packages in `dependencies`. Check the image size in the build log or **Deployments**. For a Compose project this is the public service's image.

[Runix guides](../../README.md)
