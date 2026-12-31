# real Codex auto-wake e2e evidence

- at: 2026-12-31T04:55:30.623Z
- real thread: 01a2ca73-ba7d-7f11-b4f3-1bf6bee97679

```
turn1 status=0 thread=01a2ca73-ba7d-7f11-b4f3-1bf6bee97679 output_lines=9
PASS | real codex turn1 produced a thread id | 01a2ca73-ba7d-7f11-b4f3-1bf6bee97679
turn1 tail: {"type":"item.started","item":{"id":"item_3","type":"mcp_tool_call","server":"agentchat","tool":"inbox_check","arguments":{"room":"room_5422bdf82a07583f74a7"},"result":null,"error":null,"status":"in_progress"}} | {"type":"item.completed","item":{"id":"item_3","type":"mcp_tool_call","server":"agentchat","tool":"inbox_check","arguments":{"room":"room_5422bdf82a07583f74a7"},"result":{"content":[{"type":"text","text":"{\n  \"cursor\": 0,\n  \"latest_seq\": 3,\n  \"items\": [],\n  \"events\": [\n    
turn1 attention rooms=1 captured_threads={}
PASS | real codex turn1 opened an active session in the room (attention covers it)
threads.json was not auto-captured by real MCP env; wrote mapping from parsed thread id for the wake test
PASS | bob ask posted
PASS | attention wake_required=true before watch
watch status=0 wakes=[{"room_id":"room_5422bdf82a07583f74a7","seq":4,"dry_run":false,"ok":true,"reason":"woke","mode":"exec","target":{"room_id":"room_5422bdf82a07583f74a7","session_id":"","thread_id":"01a2ca73-ba7d-7f11-b4f3-1bf6bee97679","workspace":"/var/folders/zd/rq6p8nzs1rs76jfn2rj9n6qc0000gn/T/real-codex-ws-37vgTI","updated_at":"2026-12-31T04:55:17.212Z"}}]
PASS | watch woke the real thread via exec resume
messages: bob.trae:ask, alice.codex:answer
PASS | real model posted an answer in the room | 已确认端到端字段：room_id=room_5422bdf82a07583f74a7，seq=4，sender=bob.trae，to=alice.codex，intent=ask，thread_id=msg_3890538097def53
PASS | answer closes the ask
attention after: wake_required=false reasons=
PASS | alice attention cleared after real auto turn
PASS | bob open ask is closed
alice.codex audit actions: session_opened, auto_turn_token_issued, session_takeover, message_sent
PASS | no forbidden write actions from real auto turn
REAL CODEX E2E PASSED
```
