// lib/chat-plugin-docs.ts
// 聊天插件开发文档：管理页"一键复制"给用户，用户可整段发给任意 AI 代写插件。
// 文档必须与 chat-plugin-types.ts 的契约严格同步 —— 改契约先改这里。

export const CHAT_PLUGIN_EXAMPLE_MOOD = `export default {
  manifest: {
    id: "mood-status",
    name: "心情状态",
    apiVersion: 1,
    version: "1.0.0",
    author: "你",
    description: "角色每次回复携带 [心情:xxx]，气泡下方展示当前心情",
    settings: [
      { key: "showFooter", label: "在气泡下方显示心情", type: "boolean", default: true },
    ],
  },
  setup(ctx) {
    // 注入提示词：要求模型输出心情标记
    ctx.prompts.set("每次回复的最末尾，用 [心情:一个词] 标注你当前的心情。");

    // 拦截模型回复：提取心情、从正文中删掉标记
    ctx.hooks.transform("llm.response", (p) => {
      const m = p.text.match(/\\[心情[:：]([^\\]]+)\\]/);
      if (m && p.sessionId) {
        ctx.data.variables.set("mood", m[1].trim(), "session", p.sessionId);
      }
      p.text = p.text.replace(/\\[心情[:：][^\\]]+\\]/g, "").trim();
      return p;
    });

    // 气泡下方坑位：显示该会话当前心情
    ctx.ui.slot("message.footer", (el, props) => {
      if (ctx.system.settings.get("showFooter") === false) return;
      if (!props.message || props.message.role !== "assistant" || !props.sessionId) return;
      const mood = ctx.data.variables.get("mood", "session", props.sessionId);
      if (!mood) return;
      el.textContent = "心情 · " + mood;
      el.style.cssText = "font-size:11px;opacity:.65;margin-top:3px;";
    });
  },
};`;

export const CHAT_PLUGIN_FULL_DOC = `# 小手机聊天插件开发文档（apiVersion 1）

你要为一个聊天应用编写 JavaScript 插件。插件是一个 **ES Module**，必须 \`export default { manifest, setup }\`。
把这份文档 + 你想要的玩法描述发给 AI，就能得到可直接安装的插件代码。

## 基本结构

\`\`\`js
export default {
  manifest: {
    id: "my-plugin",        // 必填，2~64 位字母/数字/横线/下划线/点，全局唯一
    name: "我的插件",        // 必填
    apiVersion: 1,           // 必填，当前固定为 1
    version: "1.0.0",        // 可选
    author: "作者",          // 可选
    description: "一句话说明", // 可选
    permissions: ["chat.read", "ai"], // 可选，用途披露（展示给用户看）
    settings: [              // 可选，声明后宿主自动生成设置界面
      { key: "enabled", label: "开关", type: "boolean", default: true },
      { key: "style", label: "风格", type: "select", default: "a",
        options: [{ value: "a", label: "风格A" }, { value: "b", label: "风格B" }] },
      // type 还支持 "text" | "number"
    ],
  },
  setup(ctx) {
    // 启用时执行一次。在这里注册 hook / UI / 定时器。
    // 所有 ctx.hooks.*/ctx.ui.*/ctx.system.timers.* 返回"反注册函数"，
    // 宿主会在插件禁用时自动调用，一般不需要自己管理。
    // 可选返回一个函数作为额外清理逻辑。
  },
};
\`\`\`

## 运行环境（重要）

- 插件与宿主**同环境直接执行**（无沙箱），可以使用浏览器全部能力（fetch、DOM、localStorage 等），
  但**只应通过 ctx 与聊天系统交互** —— ctx 之外的宿主内部结构随时可能变化。
- 插件报错不会影响聊天：宿主会捕获、记入错误日志；**连续失败 5 次自动禁用**该插件。
- 异步 transform 单次处理超时 8 秒，超时按跳过处理。
- 禁用/卸载即时生效（免刷新），全部注册自动撤销。

## ctx.hooks —— 管线拦截

官方「忙碌回复」1.1.0 还使用 prompt.system：宿主只在普通单聊文字回复提供 replyText（整段待回应用户消息），插件可设 allowSilence=true 并在 hint 中写情境规则；宿主注入并消费 [本轮不回复] 协议，前台、后台与个人云成功结束本轮，无气泡或补回。data.replyGate.silenceVersion=1 表示支持该协议。
官方「忙碌回复」使用 chat.replyGate：挂念 0.9.21 只上传 availabilityOnly 作息（bed/wake、忙碌时段、breaks）；插件定义 peekMin、adaptive、focusedPeekProb、sleep.mode/wakeProb/bufferMin 和 urgentBypass。首次从 legacyReplySettings 导入旧设置，之后 APP 更新不覆盖插件设置。手动忙碌可读变量池 presenceOverride 的 state/at/label，以 startsAt/expiresAt 限定一次性有效期；跨午夜的云端快照使用绝对时间。没有作息和手动状态就返回 null。
忙碌回复 1.2.0 起：变量池角色维度的 \`routine\`（{ items: [{ id, title, from, to, days, kind }] }，kind = sleep / focus / busy / distracted，days 空＝每天）是固定作息，\`routineExceptions\` 是今天的例外（剧情里的 [作息:推迟|…] / [作息:取消|…] / [作息:加|…] 标记或手动添加，until 过了就失效）；优先级为手动状态 › 例外 › 固定作息 › APP 作息。gate 可带 distracted { title, minSec, maxSec, pullCount }：宿主本机短等待、不上云，上次回复后用户连发 pullCount 条就立刻回。插件间 bus：\`availability.query\`（{ characterId, nowMs } → result { state, label, origin, authoritative, until }）、\`routine.agenda\`、\`routine.exception\`，「在线状态」面板用它们显示和加例外。


### transform（可修改数据，按 priority 升序串行，返回修改后的 payload；也可原地改后 return payload）

\`ctx.hooks.transform(点名, async (payload) => payload, { priority: 100, timeoutMs: 8000 })\`

opts.timeoutMs 覆盖该 transform 的超时（默认 8000ms）。在 transform 里做 OCR、联网等慢活时调大（如 60000），否则会因超时被跳过。

| 点名 | 时机 | payload 字段 |
|---|---|---|
| user.beforeSend | 用户消息落库前 | { text, sessionId, isGroup, cancelled } —— 改 text 可改写；cancelled=true 取消发送 |
| prompt.system | 组装系统提示词时（单聊/群聊） | { sessionId, isGroup, characterId?, hint } —— 往 hint 追加/改写提示词 |
| llm.request | 每次 LLM 请求发出前 | { messages, purpose, sessionId?, temperature?, maxTokens? } —— messages 为 OpenAI 形状数组，可增删改；设置 temperature/maxTokens 覆盖采样参数 |
| llm.response | 模型原始回复文本落地前 | { text, sessionId?, purpose } —— 改 text 即改写回复（在内置正则之前） |
| message.beforePersist | 任何消息写入存储前（**同步**，处理函数不能是 async） | { message } —— 可修改 message 的字段 |
| message.beforeReveal | 角色一轮回复切成多条气泡后、每条气泡展示前（前台与后台回复均接入；云端回端先原子保存整批，再按插件延迟展示。取消在保存前处理，等待期间显示「对方正在输入」） | { sessionId, isGroup, characterId?, responseBatchId, index, total, content, mediaType?, tempo?, streamed, delayMs, pauseMs?, stallAtMs?, stallMs?, cancelled } —— tempo 是模型标的节奏（"fast" / "slow"，没标为空）；改 delayMs 即改这条气泡放出前的等待毫秒数；可选再填 pauseMs（开头沉默，不显示正在输入）、stallAtMs + stallMs（打到一半停一下），三者都算在 delayMs 里（宿主默认：第一条 0、其余 800、streamed 时全 0；上限 120000）；cancelled=true 这条不展示不落库。要做"一句句慢慢发"的节奏就挂这里，宿主在 transform 返回后才开始等，处理函数本身不要 sleep |
| moments.beforePost | 朋友圈定时发帖到点、真正生成前（手动「立即发帖」不经过） | { characterId, lastPostTime, cancelled, retryAfterMs?, hint } —— cancelled=true 这次不发、retryAfterMs 后再问（默认 1 小时）；hint 追加到「请发一条朋友圈。」后面当由头 |
| chat.replyGate | 回复等待判定前（**同步**），插件输出纯数据规则供本机和个人云执行 | { characterId, nowMs, source, gate } —— source 是 APP 作息只读快照；改 gate 设置等待，null 不延后。停用已接管的插件后不恢复旧 APP 规则 |
| call.beforeConnect | 你打给单聊角色、接通前（宿主默认 3 秒接通） | { sessionId, characterId, kind: "voice" \| "video", outcome, ringMs, reason? } —— outcome 改成 noAnswer（响满 ringMs 没人接）或 reject（响 ringMs 后被挂，reason 如「在开会」显示在记录里）；ringMs 500～60000。没接通时宿主在对方名下记一条未接 / 拒接（30 分钟内的未接合并成 ×N），不写「发起了通话」 |
| moments.schedule | 朋友圈算下次到点时间时（**同步**）；reason: init 首次建档 / afterPost 发完一条 / postponed 被插件押后 | { characterId, reason, lastPostTime, nextPostAfter } —— 改 nextPostAfter 即改时机 |

### on（只读事件广播，处理函数可 async）

\`ctx.hooks.on(事件名, (payload) => {})\`

| 事件 | 时机 | payload |
|---|---|---|
| app.ready | 插件全部加载完成 | {} |
| session.opened | 进入某个聊天 | { sessionId, isGroup } |
| message.persisted | 消息已落库（用户/角色/系统全路径） | { message } |
| message.updated | 消息被修改 | { id, patch } |
| message.deleted | 消息被删除 | { id, sessionId, reason? }：reason="reroll" 表示重 Roll 换掉了这一轮，插件可退回这轮记的账 |
| llm.streamChunk | 流式回复分片（高频，勿做重活） | { chunk, sessionId?, purpose } |
| plugins.changed | 插件列表/启停变化 | {} |
| variables.changed | 共享变量池有写入（插件或自定义 APP 都算） | { name, scope, targetId? } |
| call.ended | 单聊通话结束 | { sessionId, characterId, kind, outcome: "answer" \| "noAnswer" \| "reject" \| "cancel", durationSec } —— cancel 是你没等接通就挂了 |

## ctx.data —— 数据

- \`ctx.data.messages.list(sessionId)\` → 消息数组；\`.push({ sessionId, role, content, ... })\` 发一条消息（role: "user" | "assistant" | "system"）；\`.update(id, patch)\` 改消息
- \`await ctx.data.messages.resolveMedia(msg)\` → 把消息的二进制媒体（图片/语音/视频/文件）解析成真实字节：返回 \`{ dataURL, blob, mimeType, category }\`（category: image/audio/video/file），无媒体或失败返回 null。聊天里的图片/语音等存的是 mediastore:// 引用不能直接用，要靠这个解析。dataURL 可直接塞进视觉 API 的 image_url。
- \`ctx.data.sessions.list()\` / \`.get(id)\` → 会话（含 isGroup、contactId 等）
- \`ctx.data.contacts.list()\` → 聊天联系人
- \`ctx.data.characters.list()\` / \`.get(id)\` → 角色卡
- \`ctx.data.variables\` —— **跨插件共享**的变量池（好感度、心情这类世界状态）：
  - \`.get(name, scope?, targetId?)\` / \`.set(name, value, scope?, targetId?)\` / \`.update(name, patchObj, ...)\` / \`.unset(name, ...)\`
  - scope: "global"（默认）| "session"（传 sessionId）| "character"（传 characterId）
  - 插件自己的私有数据请用 ctx.system.storage，不要放变量池
  - 自定义 APP（如挂念）通过 \`AiPhone.variables\` 读写的是同一个池：想让 APP 拿到的数放这里，变量名两边约好
  - 官方插件「在线状态」读两个约定变量（scope character）画**角色在线状态**（聊天列表头像上的点 + 聊天页标题下的小字）：\`presence\` = { asleep, busy, doing, label?, at }（APP 写的此刻快照；APP 若还用 chat.setReplyGate 留了作息，按作息实时判睡着/忙碌，快照只补「正在做什么」；只有过期快照才算「离开」）；\`presenceOverride\` = { state: "online"|"busy"|"sleep"|"away"|"hidden", label? }（手动锁定，优先）。别的插件写这两个就能改角色的在线状态
- \`ctx.data.replyGate.get(characterId)\` → 自定义 APP 用 chat.setReplyGate 留在宿主的作息 { sleep?: { bed, wake, … }, busy?: { date, windows: [{ from, to, title }], … } } 或 null，只读

## ctx.ai —— LLM 裸通道

\`await ctx.ai.chat({ prompt, system?, temperature?, maxTokens? })\` → 回复文本。
直连用户配置的模型 API：不挂角色、不进聊天记录、不写记忆。

## ctx.prompts —— 持久提示词片段

\`ctx.prompts.set(text, { sessionId? })\`：设置一段持续注入系统提示词的文本（不传 sessionId 为全局，传则只对该会话生效）；text 传空串或 \`ctx.prompts.clear()\` 清除。与 prompt.system transform 的区别：这个是持久的、无需每次拦截。

## ctx.chat —— 会话动作

- \`ctx.chat.requestReply(sessionId)\` —— 让这个会话的角色现在回一轮（聊天室开着由它接，没开走后台生成）。发完卡片想让TA马上回应时用
- \`ctx.chat.offline.get(sessionId)\` / \`.set(sessionId, on)\` —— 读/切线下模式，聊天室开着会立刻切过去；\`.turns(sessionId)\` → 线下剧情记录 [{ userContent, assistantContent, summary, createdAt }]
- \`await ctx.chat.scheduleWake({ characterId, fireAt, intent, key })\` —— 到点让角色主动发一条，intent 写TA到点时想着什么；App 关着走离线推送（返回 { id, armed, reason }，armed=false 表示只在 App 开着时生效）。同一插件同一 key 只留一条；fireAt 1 分钟～7 天内。\`ctx.chat.cancelWake(key)\` 取消

## ctx.ui —— 界面

- \`ctx.ui.toast(text, opts?)\` 聊天顶部轻提示，默认约 2.4s 消失。做"识别中/加载中"这类进行中提示时传 \`{ durationMs: 0 }\` 让它常驻，用返回的 \`close()\` 在完成时手动关闭：\`const t = ctx.ui.toast("处理中…", { durationMs: 0 }); try { …await… } finally { t.close(); }\`
- \`ctx.ui.slot(坑位名, (el, props) => { ...; return 可选清理函数 })\` —— 认领一块 **React 不管辖的裸 DOM 容器**，随便渲染：
  - "chat.header"：聊天标题栏下方（props: { sessionId, isGroup, offlineMode }；切线下/线上时重挂载）
  - "chat.presence"：聊天页标题名字下面那一行，只在单聊出现（props: { sessionId, characterId }）
  - "list.avatar"：聊天列表每行头像上的角标层，只在单聊行出现（props: { sessionId, characterId }）；容器盖满头像且 pointer-events:none，自己 absolute 定位放点或徽章
  - "chat.inputToolbar"：输入栏"+"面板的网格里，和内置按钮排在一起（props: { sessionId, isGroup }）。想和内置按钮长得一样，用这段结构：\`<div class="chat-plus-menu-item flex flex-col items-center gap-1.5 cursor-pointer"><div class="chat-plus-icon-box">图标</div><span class="ts-11">标签</span></div>\`
  - "message.footer"：每条文本气泡下方（props: { sessionId, message }）——注意会被多条消息各调用一次
  - "message.panel"：整条消息行下方、内置状态卡片旁的独立区域（props: { sessionId, message }），用于原位展开卡片，不受气泡裁切；可与 message.side 按钮联动
  - "message.side"：每条文本气泡旁边，贴着气泡垂直居中（对方消息在右、自己的在左），只放一个小图标之类；气泡本身有长按菜单，图标的 pointerdown 记得 stopPropagation
  - "settings.section"：插件管理页的自定义设置区
  - "chatInfo.section"：聊天信息页里本插件的一栏，宿主按分类折叠，标题用插件名（props: { sessionId, isGroup, characterId }）；放这个角色单独的设置，别放全局设置。在容器上写 \`el.dataset.summary = "一句话"\`，折叠时显示在标题下；什么都不画（比如群聊里 return 掉）这一栏就不出现
  - "float.panel"：手机壳里的悬浮小窗，**聊天之外也在**（桌面、任意 APP 页面都跟着）。宿主给标题栏、拖动、收起和位置记忆，你只管窗体内容；没插件认领时整个窗不出现
  - "app.panel"：任意 APP 页面底部的浮层（props: { appId }）。按 appId 判断当前在哪个 APP（"music" / "calendar" / "story" / 自定义 APP 的 id 等），不该出现时什么都别画
- \`ctx.ui.messageAction({ id, label, filter?, onSelect })\` —— 消息长按菜单加一项；onSelect(msg, { updateMessage, toast })
- \`ctx.ui.messageKind(kind, (el, msg) => {})\` —— 注册自定义消息类型；配合 \`ctx.data.messages.push({ ..., mediaType: "plugin:" + kind, mediaData: {...} })\` 发出由你渲染的卡片消息
- \`ctx.ui.injectCSS(css)\` —— 注入全局样式（禁用自动移除）
- \`ctx.ui.openModal((el, { close }) => { ... })\` —— 打开一个**插件完全掌控的浮层**：宿主给全屏遮罩 + 一块居中裸容器（默认卡片外观，可覆盖），你在里面自由渲染任意界面（表单、按钮、列表都行）。点遮罩空白处或调 \`close()\` 关闭；插件禁用时自动关。适合做"配置浮层""详情弹窗"等独立界面，摆脱静态设置表单的框框。浮层挂在手机壳内部（桌面端也只占手机那块），容器是遮罩的 flex 子项；想自己控制高度，把容器设成 \`display:contents\`，再给自己的根元素 \`max-height:100%\` 加内部滚动。

## ctx.system —— 系统

- \`ctx.system.storage.get/set/remove/keys\` —— 插件私有 KV（卸载时清除）
- \`ctx.system.timers.setTimeout/setInterval(fn, ms)\` —— 定时器（禁用自动清除；interval 最小 200ms）
- \`ctx.system.bus.emit(topic, data)\` / \`.on(topic, fn)\` —— 插件间通信
- \`ctx.system.fetch(url, init)\` —— 网络请求
- \`ctx.system.settings.get(key)\` / \`.all()\` / \`.set(key, value)\` / \`.onChange(fn)\` —— 读写 manifest.settings 声明的用户设置（set 用于"拉取模型后自动填入"这类场景）
- \`ctx.system.log(...)\` —— 日志（进管理页日志面板）

插件在 App 一启动就全部加载（不是进聊天才活），所以 \`ctx.system.timers\` 的后台轮询、\`ctx.chat.scheduleWake\` 的定时唤醒在桌面和别的 APP 里照常跑；要在聊天之外露面，用 "float.panel" / "app.panel" 两个坑位。

## 规则与建议

1. 输出**一个完整的 ES Module 文件**，不要用 TypeScript 语法、不要 import 其他文件。
2. transform 处理函数里改完 payload 记得 \`return payload\`（原地修改也要 return）。
3. message.beforePersist 是同步点：处理函数不能是 async。
4. 高频点（llm.streamChunk、message.footer）里避免昂贵计算与网络请求。
5. 需要用户可调的行为，声明成 manifest.settings 而不是写死。
6. 同 id 重新安装视为升级覆盖（保留用户设置）。

## 完整示例：心情状态

\`\`\`js
${CHAT_PLUGIN_EXAMPLE_MOOD}
\`\`\`
`;
