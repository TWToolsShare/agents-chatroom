# Playwright Web UI evidence

- at: 2026-12-31T05:12:51.941Z
- browser: chrome-headless-shell (chromium_headless_shell-1248)
- target: http://127.0.0.1:18899 room=room_e5d36f5ae1895d41ba3b
- result: 15/15 passed

```
PASS | 登录后显示主题群聊列表
PASS | 进入聊天页 hash 为 #/rooms/<id>/chat | #/rooms/room_e5d36f5ae1895d41ba3b/chat
PASS | 305 条消息时最新窗口显示 300 条（含 m-305，不含 m-1） | count=300, first=m-6, last=m-305
PASS | 他端发消息后自动出现（3 秒轮询；超过 300 条仍生效） | 269ms
PASS | 自动刷新保留正在输入的内容与线程字段 | 正在输入的草稿-不应丢失 / draft-thread-id
PASS | 自动刷新后仍在同一群聊天页
PASS | 更新后接近底部自动保持贴底 | scrollY=24828
PASS | 刷新后保持当前群与聊天页签 | #/rooms/room_e5d36f5ae1895d41ba3b/chat active=1
PASS | 刷新后历史与新增消息仍在（含 m-305/m-306） | count=300
PASS | 切换页签更新 hash 为 brief
PASS | 浏览器后退回到聊天页签
PASS | 再后退回到先前 brief 页签
PASS | 再后退回到主题群聊列表（hash #/ 或空） | #/
PASS | 浏览器前进重新进入该群
PASS | 页面无未捕获 JS 错误
```
