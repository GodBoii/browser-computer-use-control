# Publishing browser-use-control

The public GitHub repository supports direct installs today. See [Node.js](README.md)
or [Python](PYTHON.md). Publishing to each registry is a separate manual step.
GitHub Actions runs checks only. Run the commands below in PowerShell.

## 1. Review the release

- Confirm you have permission to distribute the extracted AI-OS code and any
  bundled assets. Keep the copyright and permission notice from [LICENSE](LICENSE)
  with copies or substantial portions. Dependencies retain their own licenses.
  See the [MIT terms](https://opensource.org/license/mit).
- Check [npm](https://www.npmjs.com/package/browser-use-control) and
  [PyPI](https://pypi.org/project/browser-use-control/) for name conflicts.
  A missing listing does not guarantee the registry will accept the name.
- Node and Python versions are independent. These examples use npm 0.2.0
  and Python 0.1.0. For later releases update package.json and its lockfile
  together, or pyproject.toml for Python. Adjust filenames below accordingly.
- Review the public history and archives for credentials, screenshots, profiles
  and private data. Keep registry credentials outside the repository.

## 2. Build from a clean checkout

Use Git, Node.js 24, Python 3.13 and Chrome or Edge on Windows for full test
coverage. Start in an empty parent directory. Stop if any command fails.

```powershell
git clone https://github.com/GodBoii/browser-computer-use-control.git
cd browser-computer-use-control
git rev-parse HEAD
npm ci
npm test
npm pack
tar -tf browser-use-control-0.2.0.tgz
npm publish ./browser-use-control-0.2.0.tgz --access public --dry-run

python -m venv .venv
$py = ".\.venv\Scripts\python.exe"
& $py -m pip install . build twine
& $py -m playwright install chromium
& $py -m unittest discover -s tests -v
& $py -m build
& $py -m twine check --strict "dist/*"
tar -tf dist/browser_use_control-0.1.0.tar.gz
tar -tf dist/browser_use_control-0.1.0-py3-none-any.whl
```

Confirm LICENSE is present in all three archives. Check the same commit in
[Actions](https://github.com/GodBoii/browser-computer-use-control/actions).
Use only the reviewed files below. Avoid uploading stale files from dist.

## 3. Publish the JavaScript package

Create or sign into an [npm account](https://www.npmjs.com/signup), verify
your email and enable two-factor authentication. Follow the browser prompts
for [public npm publishing](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/).

```powershell
npm login
npm whoami
npm publish ./browser-use-control-0.2.0.tgz --access public
npm view browser-use-control@0.2.0 version license repository.url
```

## 4. Publish the Python package

Create a [PyPI account](https://pypi.org/account/register/), verify your email
and enable two-factor authentication. For a first upload, create an account-wide
[API token](https://pypi.org/manage/account/token/). Enter it at Twine's
password prompt. Revoke that token after upload and use project-scoped access
for updates. See the [Python packaging guide](https://packaging.python.org/en/latest/tutorials/packaging-projects/).

```powershell
& $py -m twine upload --username __token__ dist/browser_use_control-0.1.0-py3-none-any.whl dist/browser_use_control-0.1.0.tar.gz
& $py -m pip index versions browser-use-control
```

## 5. Verify and announce

In a separate empty directory outside the checkout, test each published package.

```powershell
npm init -y
npm install browser-use-control@0.2.0
node -e "console.log(require('browser-use-control').tools().length)"
python -m venv .venv
.\.venv\Scripts\python -m pip install browser-use-control==0.1.0
.\.venv\Scripts\python -c "from browser_use_control import Browser; print(Browser)"
```

Expect 27 Node browser tools and a successful Python import. Run the examples
in each guide. Add registry install commands to the relevant guide only after
verification. In [GitHub Releases](https://github.com/GodBoii/browser-computer-use-control/releases/new),
tag the tested commit separately for each release, for example
`npm-v0.2.0` and `python-v0.1.0`. Attach the matching reviewed archives,
link the registry listing and describe changes, browser requirements and
Windows-only native controls. Publish fixes under a new version.
