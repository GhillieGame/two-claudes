@echo off
title Sign in account B
setlocal
set "CLAUDE_CONFIG_DIR=%USERPROFILE%\.claude-b"
set "ANTHROPIC_API_KEY="
set "ANTHROPIC_AUTH_TOKEN="
set "ANTHROPIC_BASE_URL="
set "CLAUDE_CODE_OAUTH_TOKEN="
set "PATH=%PATH%;%USERPROFILE%\.local\bin"
where claude >nul 2>nul
if errorlevel 1 goto noclaude
echo Signing in account B. Its sign-in is kept in %CLAUDE_CONFIG_DIR%
echo.
echo Your browser may already be signed in to your other account.
echo Check the account name on the page before you approve. If it is the
echo wrong one, copy the link into a private window and sign in there.
echo.
call claude auth login --claudeai
echo.
call claude auth status --text
pause
exit /b
:noclaude
echo Claude Code was not found. Install it from https://claude.com/claude-code
pause
exit /b 1
