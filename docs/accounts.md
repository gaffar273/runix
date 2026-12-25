# Accounts

Create the first admin promptly. The [private Compose dashboard](compose.md#first-admin) supports keyless first signup on the Docker host with Engine 28+. Other devices need the setup key printed by the Compose launcher. Native host installs use the key in `/root/runix-credentials.txt`. Projects, API keys and GitHub connections made before accounts existed move to that admin.

Projects start personal unless you choose a team. API keys belong to your account and follow your current permissions. Server admins also see Settings → Users, where they make other accounts admins and turn sign-ups on or off. Sign-ups are off by default: with them on, anyone with the link can create an account and run code on the server. Accounts that are not admins get at most 10 projects with up to 1 GB of memory and 1 CPU each (`RUNIX_USER_MAX_PROJECTS`, `RUNIX_USER_MAX_MEMORY_MB`, `RUNIX_USER_MAX_CPU`). Apps run in Docker containers with those limits, but containers share the server's kernel: give accounts only to people you would let run programs on it.

`RUNIX_API_KEY` stays a root key: it sees every project, and Caddy uses it for its certificate check. Keep it secret.

## Sessions and forgotten passwords

A dashboard login lasts 30 days. A `runix login` of the CLI ends after 90 days without use. Changing or resetting your password signs out every other dashboard and CLI login. API keys you create in Settings keep working until you revoke them, so use those for CI. Settings → API keys lists both.

Runix sends no email. If you forget your password, ask a server admin for a reset code: **Settings → Users → Reset password** shows it once. It works once, for 24 hours. Enter it under **Forgot password?** on the sign-in page. An admin who is locked out uses the setup key as the code.

After 10 failed sign-ins for an account within 15 minutes, further tries from that address are refused until the 15 minutes are over. Other addresses can still sign in, so nobody can lock you out. Behind Docker Desktop all LAN devices share one address, and so one count.

## Deleting accounts

**Settings → Users → Delete** removes an account with its sessions and API keys. If it still owns projects, databases or teams, Runix asks first and then hands them over: projects of a team go to the team's owner, everything else goes to you. They keep running.

## Teams and roles

Open **Teams** to create a team and add existing Runix accounts by email. Membership takes effect immediately. Runix sends no email. Open the workspace switcher next to Runix to view all accessible projects, only personal projects or a specific team. **Ctrl+K** or **⌘K** finds a page or project.

| Role | Access |
| --- | --- |
| Viewer | View project URLs, deployment status, commit IDs and metrics. Configuration, error details and logs stay private. |
| Developer | Also deploy, upload, roll back, cancel builds and read build and runtime logs. |
| Admin | Also create, configure and delete projects, manage domains and previews, and manage developers and viewers. |
| Owner | Also appoint and remove admins, rename the team and delete an empty team. The account that creates a team is its owner. |

Team roles apply only to that team. A team admin has no extra server privileges. Server admins need membership to access team projects through their accounts. The server root key retains full access.

Choose the team in **New project** or use **Teams → Projects → Move to team** for a personal project. Its PR previews follow it. Only the original creator who owns the team can move a project back to personal. The original account still carries the project quota. Removing that account from the team ends its project access. Runix uses the creator's GitHub App installation for private clones only while they manage the project.

Treat developers and admins as trusted operators. Code they deploy can read app secrets, including linked database credentials. Admins can also read configuration directly. Databases, backups and GitHub connections remain account resources. Review credentials before sharing a project and rotate them when necessary after removing a member.

[Runix guides](../README.md)
