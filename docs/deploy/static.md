# Deploy a static site

[Sign in with the CLI](cli.md). In a directory where `hello` does not exist yet, run the following in PowerShell or a POSIX shell with Node installed.

```sh
mkdir hello
cd hello
node -e "require('fs').writeFileSync('index.html', '<h1>Hello from Runix</h1>')"
runix deploy --mode static --slug hello
```

Open the URL printed by the CLI. Edit `index.html` and run `runix deploy` again from the same folder to publish a change.

For a Git project, choose **Static** in **New project**. If `package.json` has a build script, Runix builds inside Docker and searches `dist`, `build`, `out` and `public` in order for an `index.html`. Without a build, it also checks the repository root. Keep only public files in the served directory. Treat all static build variables as public.

[Runix guides](../../README.md)
