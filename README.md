# OCS AI 答题中转

把大模型包装成 OCS 网课助手能识别的「题库接口」，实现自定义 AI 答题。

```
OCS 脚本 ──POST /search──> 本服务 ──/chat/completions──> 大模型 API
         <── {question,answer} ──        <── 自然语言/JSON ──
```

**零依赖**：只用 Node 内置 `http` 与全局 `fetch`，不需要 `npm install`。要求 Node >= 18。

---

## 它解决的核心问题

OCS 的答题匹配算法是为**题库**写的——假设答案短、干净、和选项文本一致。
而大模型输出的是自然语言，直接接上去会大量失配（实测 15 个用例只有 9 个能答对）。

本服务在中间承担**格式归一化**的全部脏活，让模型只负责语义判断：

| 题型 | 大模型原始输出 | 归一化后（OCS 想要的形状） |
|---|---|---|
| 单选 | `这道题的正确答案是北京，因为…` | `北京` |
| 判断 | `正确。` / `该说法正确。` | `正确`（与页面选项**一字不差**） |
| 多选 | `HTML和JavaScript都属于编程语言。` | `HTML#JavaScript`（按页面顺序） |
| 填空 | `水的化学式是H2O。` | `H2O` |

实测（见 `test/compare-raw-vs-relay.js`）：同样 15 个用例，直喂 OCS 答对 9 个，经中转答对 15 个。

### 多选题为什么容易「全选」

这是最容易踩坑的题型。模型回答多选题时习惯**先给结论、再解释其他选项为什么不对**：

> 工匠精神启示中提到要职业教育的两个国家是德国和日本。德国实行双元制职业教育，日本也高度重视职业教育；**美国和中国在这方面的表述与题意不符**。

如果只是简单地「把回答里出现的选项都选上」，解释里提到的 `美国`、`中国` 会被一并选中 → **四个全选**。
多选题全选必然判错，这就是「大概率全选」的成因。

本服务用了三重措施：

1. **提示词约束**：从题干识别数量提示（「哪两个」「以下三项」），显式告诉模型应选几项；
   并要求模型把错误选项放进 `excluded` 字段，而不是混在答案里。
2. **否定语境识别**：按「句 → 分句」定位，凡出现在含否定词（`不符`/`不是`/`不属于`/`not`…）分句里的选项一律排除；
   否定词所在分句若无选项，则作用于前一个分句（对应「…是蔬菜，不属于水果」这类省略主语的说法）。
3. **数量兜底**：即便模型仍给多了，也按题干数量裁剪，并把该答案标记为低置信（`source` 后缀 `-overcount`、`confident: false`）。

英文选项按词边界匹配（避免 `Java` 命中 `JavaScript`），中文按子串匹配。

---

## 快速开始

### 1. 配置

把 `.env.example` 复制为 `.env`（必须是这个名字，服务只读取 `.env`）。

**Windows（CMD）** —— 注意 `cp` 是 Linux 命令，Windows 上没有，会报「不是内部或外部命令」：

```cmd
cd ai-relay
copy .env.example .env
```

**Windows（PowerShell）**：

```powershell
cd ai-relay
Copy-Item .env.example .env
```

**macOS / Linux / Git Bash**：

```bash
cd ai-relay
cp .env.example .env
```

> 也可以用记事本另存为 `.env`，但要确保文件名不是 `.env.txt`
> （记事本会自作主张加 `.txt`；把「保存类型」选成「所有文件」）。
> 在 CMD 里用 `dir .env` 能确认文件是否存在。

然后用记事本或任意编辑器打开 `.env`，至少填写 API Key：

```ini
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_API_KEY=sk-你的密钥
LLM_MODEL=deepseek-chat
```

`.env.example` 里附了 DeepSeek / 通义 / 智谱 / Kimi / 本地 Ollama 等常见服务商的填写参考。

### 2. 启动

```bash
node server.js
```

看到下面这样就算成功：

```
[20:15:03] INFO  OCS AI 答题中转已启动：http://127.0.0.1:8061
[20:15:03] INFO  模型：deepseek-chat（https://api.deepseek.com/v1）
[20:15:03] INFO  题库接口：http://127.0.0.1:8061/search
```

### 3. 接入 OCS

打开网课页面 → OCS 面板 →「通用」→「全局设置」→「题库配置」，选择**默认**解析器，填入：

```json
[
  {
    "name": "AI答题",
    "url": "http://127.0.0.1:8061/search",
    "homepage": "http://127.0.0.1:8061",
    "method": "post",
    "type": "GM_xmlhttpRequest",
    "contentType": "json",
    "headers": {},
    "data": {
      "question": "${title}",
      "options": "${options}",
      "type": "${type}"
    },
    "handler": "return (res)=> res.code===0 ? [res.question, res.answer, res.extra_data] : undefined"
  }
]
```

保存后，答题时答案会带上蓝色的 **AI** 标签（由 `extra_data.ai` 触发，是 OCS 内置的 UI 能力）。

> **为什么用 `GM_xmlhttpRequest`**：脚本发起的跨域请求需走脚本管理器的接口。
> 若改用 `fetch`，确保中转的 CORS 头允许页面来源（本服务默认已返回 `Access-Control-Allow-Origin: *`）。

### 4. 验证

用浏览器直接打开 `http://127.0.0.1:8061/health` 即可看到服务状态，最省事。

命令行方式（CMD / Git Bash）：

```cmd
curl http://127.0.0.1:8061/health
```

> PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，行为不同，
> 需要写成 `Invoke-RestMethod http://127.0.0.1:8061/health`。

看到下面这样的输出说明正常：

```json
{"code":0,"status":"ok","model":"deepseek-chat","apiKeyConfigured":true,"concurrency":2}
```

若 `apiKeyConfigured` 为 `false`，说明 `.env` 没被读到或 `LLM_API_KEY` 没填。

---

## 使用注意

**费用与限流**：OCS 默认多线程并发搜题，每题都会请求一次大模型。
- `RELAY_CONCURRENCY`（默认 2）限制同时请求数
- 建议在 OCS 里把「搜题线程」调低，并开启「题库缓存」——同一道题不会重复问 AI

**超时**：OCS 的「搜题最大耗时」默认 120 秒。本服务 `LLM_TIMEOUT_MS` 默认 90 秒，留了余量。
若用推理模型（输出慢），调大 OCS 的超时或换更快的模型。

**分隔符**：`RELAY_SEPARATOR`（默认 `#`）必须与 OCS 的「答案分隔符」配置兼容。多选题与多空填空题依赖它。

**安全**：中转默认监听 `127.0.0.1`，只有本机能访问，API Key 不会进浏览器。
如果部署到服务器，**务必**设置 `RELAY_AUTH_TOKEN`，并在 OCS 配置的 `headers` 里带上：
```json
"headers": { "x-relay-token": "你的token" }
```
否则任何人拿到地址都能消耗你的额度。

---

## 测试

```bash
cd test

# 抽取 ocsjs-4.0 的真实匹配算法到沙箱（首次运行或源码更新后）
node build-ocs-sandbox.cjs

# 端到端测试：中转 -> 假大模型 -> OCS 真实匹配算法
node run-tests.js

# 对照实验：模型原始输出 vs 经中转归一化
node compare-raw-vs-relay.js

# 多选题「全选」问题复现（含用户反馈的真实题目）
node repro-multiple.js

# 多选题否定语境识别回归测试
node regress-multiple.js
```

`run-tests.js` 覆盖 19 项：单选/多选/判断/填空各题型、选项前缀、markdown 包裹、
夹带解释、推理模型 `reasoning_content`、鉴权、`extra_data.ai` 标记等。

`regress-multiple.js` 覆盖 7 项多选题场景：无数量提示的解释性长句、正确答案在第二句、
否定语境只作用于个别选项、选项互为子串、英文选项、等等。

**测试的可信度**：`build-ocs-sandbox.cjs` 会从 `../ocsjs-4.0` 复制**真实的**匹配算法源码，
仅机械地改写导入语句（补 `.ts` 扩展名、把纯类型符号拆成 `import type`），
算法逻辑一行未改。因此测试断言的是 OCS 的真实行为，而不是重写的近似实现。

依赖：`string-similarity`（OCS 的相似度匹配依赖它）。
```
npm install string-similarity@4.0.4 @types/string-similarity@4.0.0 --no-save
```

---

## 已知限制

1. **填空题的"空位数"是推断的**。OCS 传给题库的 `options` 是各填空框 innerText 的拼接，
   而填空框没有文本，所以 N 个空传过来是 N-1 个换行符。本服务据此推断空位数。
   若上游改动了传参方式，此推断会失效（可在请求里显式传 `blankCount` 覆盖）。
2. **低置信答案会被照常返回**。归一化失败时会退化为「原样返回模型文本」
   （日志与 `extra_data.source` 中标记为 `fallback`，`confident: false`）。
   这样做的取舍是：宁可给一个可能错的答案，也好过整题空白——但需留意这类答案。
3. **不支持图片题**。当前只传题干文本与选项，不含图片。
   多模态（图片题）是 AI 相对题库的真正增量，需要额外扩展。
4. **未做答案去重缓存**。服务本身无状态，每题都请求大模型；
   依赖 OCS 侧的题库缓存来避免重复花费。
