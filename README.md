# Two Claudes

A small Windows app that lets two Claude accounts work on one task. Account A builds, account B reviews with read-only tools, and account A fixes what B found.

## Install

1. Install [Claude Code](https://claude.com/claude-code) and run `claude update`.
2. Download **Two-Claudes-Setup.exe** from the [latest release](https://github.com/GhillieGame/two-claudes/releases/latest) and run it. Windows may warn that the publisher is unknown, because the app is not signed. Choose **More info**, then **Run anyway**.
3. Press **Sign in** on each account. You sign in on Claude's own page. The app never handles passwords or tokens.

After that the app updates itself: it checks when it opens, downloads a new version, and shows **Restart to update**.

To try it without using any usage, press Win+R and run:

    "%LOCALAPPDATA%\Programs\two-claudes\Two Claudes.exe" --demo

## Accounts, projects and runs

- The **Account A** and **Account B** tabs show that account's usage and the projects it has worked in on this computer. Open a project to read its chats, or to open it in Claude Code signed in as that account.
- Projects are read from the folders Claude Code keeps here (`.claude-a` and `.claude-b`). 
- **+ Add** puts any project in an account's list: a claude.ai project link, a folder, or both. The link opens in your browser. claude.ai has no way for other apps to read a project, so its conversations are not shown in the app.
- **Past runs** keeps the last 100 runs. Removing one from the list does not delete its files.
- Shortcuts: Ctrl+Enter runs the task, Ctrl+N starts a new one, Ctrl+1 and Ctrl+2 switch accounts.

## Good to know

- A edits files in the project folder without asking. Use a folder you trust and have a copy of. With no folder given, a new one is made in `Documents\Two Claudes`.
- A cannot run most commands, such as tests or installs. `BUILDER_ARGS` in `engine.js` sets what is allowed.
- If an account reaches its usage limit the run stops, even if paid extra usage is on. The app never switches accounts to get around a limit.
- `ANTHROPIC_API_KEY` and similar settings are removed, so only the signed-in subscriptions are used.
- Checking usage does not spend any.

## effortless

Both accounts use [effortless](https://github.com/HeyCubit/effortless) by HeyCubit (MIT licence), which picks the effort for each step with one small Haiku request. The copy in `plugins/effortless` is version 1.72.0 with one line changed; see `CHANGED-HERE.txt` there.

## Release a new version

Raise `version` in `package.json` and push to `main`. GitHub tests the app on Windows, builds the installer and publishes it. Installed apps then offer the update.

    npm ci
    npm test
    npm start -- --demo
