# Deploy one service from a monorepo

Create one Runix project per independently buildable folder. Each project gets its own URL, variables, build commands and release history.

## From Git

1. Open **New project**, pick the repository and branch, and choose a unique slug for the service.
2. Enter the **Root directory** relative to the checkout, for example `apps/api`. Use forward slashes and match the spelling and case in Git. Leave the field blank for the repository root.
3. Choose the deployment mode and create the project. Set the port and variables, then deploy. Check the root directory in the build log.
4. Repeat with the same repository and a different slug for `apps/web`. You can change a project's root under **Configuration → General**.

The selected directory is the build context for Docker, generated builds, static sites and Compose. Its manifest, Dockerfile, lockfile and assets must be inside that directory. Parent folders and sibling packages are outside the context. If a workspace needs a shared root lockfile or sibling source, leave the root blank and use a repository Dockerfile or workspace build commands.

## From a local checkout

[Sign in with the CLI](cli.md) and run these commands at the Git root.

```sh
runix deploy apps/api --mode server --port 3000 --slug store-api
runix deploy apps/web --mode static --slug store-web
```

The first deploy detects each Git subfolder, sets the project root and stores its link inside that subfolder. Only files from the selected folder are uploaded, with their repository prefix preserved. Repeat from the same folder or pass the same folder argument. A linked folder keeps its existing project settings. For older links without a root, set the directory in General before switching to Git.

## What triggers a build

On a [GitHub push](github.md), additions, edits and deletions under the root trigger a build. For example, changing `apps/api/index.ts` leaves `apps/web` alone. To trigger an API rebuild for a version file too, enter `release/version.txt` under **Additional paths to watch**. Enter one exact file or directory per line, relative to the Git root. These paths control triggers only.

Runix builds conservatively for force pushes, new branches and missing or incomplete file lists. Manual deploys always run. A project with a blank root watches the entire repository.

[Runix guides](../../README.md)
