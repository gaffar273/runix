# GitHub: private repositories and push deployments

An admin opens Settings → GitHub and clicks **Create GitHub App** (optionally for an organization). GitHub shows the app it is about to create; confirm it, and Runix stores its credentials. Then each account clicks **Add GitHub account or organization**, picks the repositories Runix may read, and comes back signed in. From then on New project lists those repositories, private ones included, and pushes to a project's branch trigger deployment according to its [root and watch paths](monorepo.md). The app delivers pushes itself, so no webhook is set up per repository. Runix clones with a one-hour installation token sent as an HTTP header; it is never stored in a URL or on disk.

GitHub must reach `https://<base-domain>/webhooks/github` for pushes to arrive. An account can only use installations it proved access to by signing in with GitHub. To add or remove repositories later, use **Choose repositories** next to the account. If you installed the app on GitHub directly, **Sync from GitHub** links it.

## Pull request previews

In **Configuration → Preview deployments**, turn on **Deploy pull requests** for a GitHub project. This is off by default. The API also accepts `PATCH /projects/<id>/config` with `{"previewsEnabled":true}`.

New Runix GitHub Apps request **Pull requests → Read and write** and subscribe to **Pull request** events. For an existing app, edit its **Permissions & events** on GitHub, select the same permission and event, save, and approve the permission change for the installation. The project owner needs to link that installation in Settings → GitHub. A manual repository webhook can also subscribe to **Pull requests** alongside pushes. Only GitHub App deliveries enable PR comments.

Open a PR from the same repository into the project's configured branch, or push a new commit to an open PR. Runix checks out the exact head commit and gives the PR a project such as `pr-12-weather.<base-domain>`. Long or occupied names get a hash suffix. Check the preview URL and deployment logs under Preview deployments. The GitHub App posts a link once the preview is live. A failed update leaves the last successful version serving. A failed comment retries after five minutes.

Only enable this for repositories with trusted contributors. Anyone who can push a branch there can run code on this server. Runix skips forks. Preview URLs have the same visibility as regular app URLs, including for private repositories. Use wildcard DNS and keep production cookies scoped to the production host. Previews share the host and app network. Each gets separate deployment history and Compose volumes, and counts toward the account's project limit. It starts with the parent's root directory, server, mode, port, Compose service, health check and resource limits. Runix omits production variables, linked databases, custom commands and custom domains. Keep build instructions in the repository.

Closing or merging the PR, changing its target away from the tracked branch, turning previews off or deleting the parent schedules cleanup of the preview, including its volumes. Reopening the PR builds it again. Runix checks for cleanup every five seconds and retries if the server is unavailable.

## Without the GitHub App

Public repositories deploy from their URL with no setup. For push deployments without the app, in each repository's Settings → Webhooks, add `https://<base-domain>/webhooks/github`. Choose `application/json`, enter the same `GITHUB_WEBHOOK_SECRET`, enable SSL verification, and select push events. Restart the API after changing its secret. Use this instance-wide secret only with repositories administered by the trusted platform operator.

Push a commit to the configured branch. The dashboard shows the commit ID and build logs. Multiple projects can track the same repo and branch. Redelivering a GitHub delivery reuses its existing deployment per project. For a failed delivery (for example while Redis was unavailable), use GitHub's Redeliver action. Manual Deploy builds the current branch head.

To verify the VM, open the project link after a successful build, check the certificate in the browser, and check GitHub's recent deliveries for HTTP 202 on a matching push. Service logs are available with `journalctl -u runix@api -u runix@worker -u runix@proxy -u caddy`.

[Runix guides](../../README.md)
