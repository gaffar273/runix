# CI/CD for Runix itself

`.github/workflows/ci.yml` has two jobs:

- **check** runs on every push and pull request: installs dependencies, type-checks, builds the
  dashboard and the CLI package, checks `install.sh`, runs every migration on a fresh Postgres
  (twice, so a migration that cannot run again fails here instead of on the server), boots the API
  and calls it.
- **deploy** runs after `check` passes on a push to `main`: it connects to the server over SSH and
  runs the installer, which updates Runix in place (pulls `main`, installs, builds, migrates,
  restarts the services; secrets and data stay). Then it waits for `https://<domain>/api/health`.
  Deploys run one at a time.

Apps deployed *on* Runix do not need this: pushes to their repositories deploy them through the
GitHub App (Settings → GitHub).

## Turn on deploys

Until `RUNIX_HOST` is set, only `check` runs.

**1. A key for GitHub Actions.** On your computer:

```sh
ssh-keygen -t ed25519 -f runix-deploy -N "" -C "runix github actions"
```

**2. A deploy user on the server**, allowed to run the installer as root (it installs packages and
restarts services, so this key is root on the server: keep it only in GitHub's secrets):

```sh
sudo useradd --create-home --shell /bin/bash runix-deploy
sudo install -d -m 700 -o runix-deploy -g runix-deploy /home/runix-deploy/.ssh
echo 'PASTE THE CONTENTS OF runix-deploy.pub HERE' | sudo tee /home/runix-deploy/.ssh/authorized_keys
sudo chown runix-deploy:runix-deploy /home/runix-deploy/.ssh/authorized_keys
sudo chmod 600 /home/runix-deploy/.ssh/authorized_keys
echo 'runix-deploy ALL=(root) NOPASSWD: ALL' | sudo tee /etc/sudoers.d/runix-deploy
sudo chmod 440 /etc/sudoers.d/runix-deploy
```

Check it from your computer: `ssh -i runix-deploy runix-deploy@<server-ip> sudo true`.

**3. GitHub settings** (repository → Settings):

| Where | Name | Value |
|---|---|---|
| Secrets and variables → Actions → **Variables** | `RUNIX_HOST` | the server's IP |
| Secrets and variables → Actions → **Variables** | `RUNIX_DOMAIN` | e.g. `runix.example.com` |
| Secrets and variables → Actions → **Variables** | `RUNIX_SSH_USER` | `runix-deploy` |
| Environments → `production` → **Secrets** | `RUNIX_SSH_KEY` | the whole `runix-deploy` private key file |
| Environments → `production` → **Secrets** | `RUNIX_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 <server-ip>` |

`RUNIX_HOST` must be a repository variable (not an environment variable): the workflow reads it
to decide whether to deploy at all. Under Environments → `production` you can also require a
reviewer, so each deploy waits for a click.

With the `gh` CLI the same settings are:

```sh
gh variable set RUNIX_HOST --body <server-ip>
gh variable set RUNIX_DOMAIN --body runix.example.com
gh variable set RUNIX_SSH_USER --body runix-deploy
gh secret set RUNIX_SSH_KEY --env production < runix-deploy
ssh-keyscan -t ed25519 <server-ip> | gh secret set RUNIX_KNOWN_HOSTS --env production
```

Then delete the local private key file, or keep it in a password manager.

**4. Push to `main`** (or Actions → CI/CD → Run workflow). The deploy job's log shows the
installer's output with keys masked as `[hidden]`, since the log of a public repository is public.
Read the setup key on the server instead: `sudo cat /root/runix-credentials.txt`.

If a deploy fails, the old version usually keeps running: the installer stops at the failing step
and says which. Fix it and push again, or run the installer by hand on the server.
