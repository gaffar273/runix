# Deploying to several servers over SSH

Start with a [VPS and domain](vps.md). An admin can manage several Linux Docker hosts from **Servers**. Only the main machine runs the
dashboard, API, worker, Postgres and Redis. Each remote host runs its own apps and Caddy proxy.
Apps keep serving if the dashboard or the SSH connection goes down.

1. Install Docker Engine and its CLI on the remote machine. From a trusted console on that machine,
   run the following as the intended SSH account. Docker access gives the account control of the host.

   ```sh
   docker version
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   ```

   Confirm Docker reports the server version without sudo. Copy the field beginning with `SHA256:`.
2. In **Servers → Add server**, enter the SSH address, user, port, fingerprint and an app domain
   such as `east.example.com`. For public HTTPS, point `*.east.example.com` to this machine
   and make TCP ports 80 and 443 available to Caddy. For a private LAN, choose HTTP, select a
   free port and configure local DNS. Both the API and worker need SSH access.
3. Click **Generate SSH key**. Append the public key as one line in that account's
   `~/.ssh/authorized_keys`. The private key stays in Runix's database, [encrypted](../architecture.md#secrets). **Check server** verifies the SSH host key,
   checks Docker, creates the app network and starts Caddy. After a successful check, Runix
   refreshes health, root disk usage and routes every minute.
4. Choose **New project → Deployment server**. The API accepts the same selection as `serverId`
   in `POST /projects`. A project named `shop` with slug `shop` will use `shop.east.example.com`.
   Point any custom domains to that same host. **Check server** applies domain changes immediately.

The worker prepares the checkout locally and sends the build context to Docker over SSH.
Remote static sites use a small Caddy container. Traffic goes directly to the remote proxy.
Container metrics and live logs are available from the dashboard. Request counters and latencies
come from the local proxy and are unavailable for remote sites.

Placement is fixed at creation so that rollback images stay with the project. Existing projects,
serverless apps, managed databases, private links and tunnel integrations stay local.
To remove a connected server, delete its projects first, then click **Remove**. This removes
the managed proxy, retaining its certificate and configuration volumes. Revoke the public key
in `authorized_keys` on the host.

If the server is gone for good, Runix cannot clean it up. Deleting a project or removing the server
then says so and offers to remove it from Runix only. Whatever still runs there keeps running. If the
server answers again while it is still listed, the worker removes containers and stacks of deleted
projects. It keeps the data volumes of Compose stacks.

For an end-to-end check on an HTTP-only LAN test server, set `RUNIX_TEST_API` to the API base
(for example `http://127.0.0.1:4000`), set `RUNIX_API_KEY` to an admin key and run
`node .github/e2e/servers.mjs SERVER_NAME`. The check uses tar and curl, creates a temporary
project, tests deployment failure and rollback, and deletes the project afterwards.

[Runix guides](../../README.md)
