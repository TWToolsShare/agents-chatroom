# launchd real lifecycle evidence 2026-12-31T04:48:40Z
```
install: {
  "ok": true,
  "platform": "darwin",
  "label": "com.agentchat.watch.e2e-1798692520103-codex",
  "service_path": "/Users/tengwang/Library/LaunchAgents/com.agentchat.watch.e2e-1798692520103-codex.plist",
  "commands": [
    "launchctl bootout gui/501/com.agentchat.watch.e2e-1798692520103-codex",
    "launchctl bootstrap gui/501 /Users/tengwang/Library/LaunchAgents/com.agentchat.watch.e2e-1798692520103-codex.plist"
  ],
  "note": "installed via launchctl"
}
status: true
pgrep after install: 31287
lock exists: true
uninstall: {
  "ok": true,
  "platform": "darwin",
  "label": "com.agentchat.watch.e2e-1798692520103-codex",
  "service_path": "/Users/tengwang/Library/LaunchAgents/com.agentchat.watch.e2e-1798692520103-codex.plist",
  "commands": [
    "launchctl bootout gui/501/com.agentchat.watch.e2e-1798692520103-codex"
  ],
  "note": "plist removed"
}
pgrep after uninstall: (none)
```
