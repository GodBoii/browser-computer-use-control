# Publishing browser-use-control

GitHub Actions tests and packs the JavaScript library. Publish manually from
PowerShell after the checks pass. Use Node.js 24 and Chrome on Windows to
run the full suite.

## Prepare the release

1. Review changes, redistribution rights and the [MIT license](LICENSE).
2. For a new patch, run `npm version patch --no-git-tag-version` and commit
   package.json and package-lock.json separately. Push both to main.
3. Start from a clean checkout of the intended commit. Check its
   [workflow run](https://github.com/GodBoii/browser-computer-use-control/actions).
4. Run the following commands, stopping on any failure.

~~~powershell
git status --short
git rev-parse HEAD
npm ci
npm run typecheck
npm test
npm run benchmark
$version = node -p "require('./package.json').version"
$archive = npm pack --silent
tar -tf $archive
npm publish "./$archive" --access public --dry-run
~~~

Confirm the archive includes LICENSE, README.md, package.json, index.js,
lib and renderer. Check for credentials, user data and private files.

## Publish to npm

Sign in with the maintainer account. Verify the package name and version
before publishing and complete any required two-factor authentication.

~~~powershell
npm login
npm whoami
npm publish "./$archive" --access public
npm view "browser-use-control@$version" version license dist.integrity
~~~

## Verify and release on GitHub

From a separate empty directory in the same PowerShell session, run

~~~powershell
npm init -y
npm install "browser-use-control@$version"
node -e "console.log(require('browser-use-control').tools().length)"
~~~

Expect 36 tools. Run the [first session](README.md#first-session).
Create a [GitHub release](https://github.com/GodBoii/browser-computer-use-control/releases/new)
for the tested commit with the matching tag, for example `npm-v1.0.0`.
Attach the same archive, summarize changes and link to the
[npm package](https://www.npmjs.com/package/browser-use-control).
Use a new version for fixes.
