# Claude Code 的 session transcript —— 讀它之前必讀

> **觸發條件**：要動 `src/main/transcript-*`、`src/main/insights*`、`scripts/probe-insights.mjs`，
> 或任何會去讀 `~/.claude/projects` 的東西。
>
> 這一整份的失效方式幾乎都是同一種：**兩種算法都算得出數字，而錯的那一個看起來完全正常。**
> 沒有一條會拋錯，沒有一條會讓型別檢查變紅。

## 這份資料是什麼

Claude Code 把每個 session 的對話寫成 NDJSON，落在
`<設定目錄>/projects/<cwd 編碼後的目錄名>/<session-id>.jsonl`，逐輪追加。設定目錄預設 `~/.claude`，
以 `CLAUDE_CONFIG_DIR` 覆寫（**實測 2026-09-05：`projects/` 與其中的 transcript 確實一併搬走**，
即使那一趟認證失敗也照樣寫出來）。

**它預設只留 30 天。** 實測（2026-09-04）：本機 44 個專案目錄、488 個檔、31 萬行、1.5 GB，
而最舊的一筆剛好是 30 天前 —— 更早的已經不存在。這是 `conversation-archive` 存在的全部理由。

## 一、判定一律看結構欄位，不看內文長什麼樣

來源裡有一整類記錄其角色是 `user` 但**使用者從未輸入**：skill 與 slash command 被展開的內文、
其他 agent session 送來的訊息、圖片佔位、harness 的追問。它們帶著頂層的 **`isMeta`**。

| 判定方式 | 抓到 |
|---|---|
| 文字樣式比對（`<task-notification>` / `<local-command-caveat>` / 中斷標記三個 pattern） | **53** 筆 |
| `isMeta: true` | **965** 筆 |

漏掉的 912 筆讓每一個數字都偏掉：

| | 文字比對 | `isMeta` |
|---|---|---|
| 使用者訊息數 | 4,777 | **3,839**（高估 24%） |
| 長度中位數 | 33 | **23** |
| 長度平均 | 1,119 | **53** |
| 最長 | 922,812 | **3,784** |

那個「最長 92 萬字元的 prompt」不存在 —— 它是一份 skill 的內文。

**中斷同理**：判定看頂層的 **`interruptedMessageId`**，不要比對內文的
`[Request interrupted by user…]`。那是英文文案，改版即失效 —— 屆時「我什麼時候踩煞車」
會變成一條漂亮的零線。

> **fixture 要放一筆「內文與一般訊息完全無法區分」的 `isMeta`。**
> 實作時的對照組第一次是綠的：fixture 那三筆 `isMeta` 的內文剛好都有明顯特徵
> （`Base directory` / `Another Claude session` / `[Image:`），於是它對「看旗標」與「比對內文開頭」
> 兩種實作給出相同結果。**真實資料裡 skill 的內文可以長成任何樣子，而看起來正常的那一筆
> 才是會被漏掉的那一筆。**

## 二、記錄類型是白名單，不是黑名單

實測本機資料有 **21 種**頂層 `type`：

```
assistant / user / attachment / bridge-session / last-prompt / mode / permission-mode /
ai-title / atis-latch / system / queue-operation / file-history-snapshot / file-history-delta /
worktree-state / relocated / frame-link / agent-name / artifact-autoreact-ledger /
cost-state / pr-link / artifact-comment-monitor
```

多數是隨版本陸續長出來的（參考實作的註解只列了 8 種）。**只認 `user` 與 `assistant`，
其餘一律忽略且不報錯** —— 黑名單式的排除會在下一次更新時把新類型當成資料處理。

## 三、`cwd` 在一支 session 之內會變

實測本 repo 自己的一份 transcript：同一個 session 裡出現過**四個**不同的 `cwd`，
包含 `/tmp/…/scratchpad`。直覺作法 `basename(最後一個 cwd)` 會把那個專案標成 **「scratchpad」**，
而畫面上看起來完全正常。

正解利用目錄名的生成規則反查：在該 session 出現過的 `cwd` 之中，取**編碼後等於目錄名**的那一個。
編碼非單射（`/a/foo-bar` 與 `/a/foo/bar` 編碼後相同），兩者都出現時取**最早出現**的 ——
目錄名由起始 cwd 生成，而起始 cwd 必然最早出現。

反查不到時回傳 `null` 而非猜一個。比照 `SpecInfo.path`：少一個名字，好過給一個錯的。

## 四、`input_tokens` 幾乎恆為 0

有 prompt cache 的時候，真正的輸入量在 **`cache_read_input_tokens`**。實測本機 32 天：

| 欄位 | 量 |
|---|---|
| `input_tokens` | 0.4 M |
| `cache_read_input_tokens` | **26.4 B** |

**差七萬倍。** 照欄位名畫「輸入 token」會顯示成幾乎沒花錢。

## 五、時間戳是 UTC

`"timestamp": "2026-08-06T10:48:10.009Z"`。直接拿它算「星期 × 小時」，對 UTC+8 的使用者
整張熱圖偏移 8 小時 —— 「半夜十一點還在工作」會顯示成下午三點。逐日分組與跨午夜的切段同理。

> **驗收要造一筆「本機日期與 UTC 日期不同」的記錄，而取哪個鐘點取決於時區的方向。**
> 固定取當地 23:30 對東半球無效：UTC+8 的 23:30 是**同一天**的 UTC 15:30，
> 那筆記錄於是沒有鑑別力。東半球取當地 00:30，西半球取 23:30；UTC+0 造不出對比，
> 該條驗收應當**略過而非通過**。

## 六、subagent 有自己的檔案，而兩類資料的歸屬方向相反

subagent 的 transcript 在 `<project>/<session-id>/subagents/*.jsonl`（本機 251 個，
多於主 session 的 237 個）。

- **使用者訊息**：subagent 的 `role: user` 是 orchestrator 寫給它的指令，**不是使用者打的**。排除。
- **工具呼叫與用量**：subagent 跑掉的 Bash 就是這次工作真的跑掉的 Bash，花掉的 token 也是真的
  花掉了。**計入。**

兩種選擇都算得出數字，而「Bash 佔 75%」在兩種定義下是不同的量。**必須寫下來，並讓使用者看得到
用的是哪一個。**

## 七、slash command 在來源裡是展開的 XML

```
<command-message>opsx:continue</command-message>
<command-name>/opsx:continue</command-name>
<command-args>my-change</command-args>
```

不還原的話，「我最常說的那幾句」會列出一堆 XML，而 slash 的使用量會被**低估**：
以訊息開頭找斜線只抓到約 34 次，實際打出來的有 376 次（其中 342 次是展開形式）。

同族的還有 `!` 前綴的 bash：`<bash-input>` **是**使用者打的，`<bash-stdout>` / `<bash-stderr>`
**不是**。

## 八、`<task-notification>` 在真實資料裡只有一種形態

實測 40 個 transcript：非 `isMeta` 的通知記錄 **130 筆全部是「通篇只有通知」**，
夾在真實訊息裡的 **0 筆**。

規格若只寫「移除通知、保留其餘內文」，照字面實作會產出 130 列**空內文的使用者訊息** ——
訊息數灌水、長度中位數被拉低，而數字看起來完全正常。**兩種形態都要寫，而高頻的是前者。**

## 九、資料量會讓「展開運算子」炸掉

```js
Math.min(...times)   // times 有六十幾萬筆 → RangeError: Maximum call stack size exceeded
```

展開運算子把每一筆變成一個函式參數，而參數個數有上限。**fixture 只有二十列，單元測試與探針
都看不到** —— 這是 dogfood 抓到的。任何對「一列一筆」的陣列做 `Math.min/max(...)` 的地方都要改成迴圈。

## 十、掃描的體積與時間

| | |
|---|---|
| 全掃 490 檔 / 31 萬行 | **約 24 秒**（Node 與 Python 同數量級） |
| 存檔（含訊息內文與用量） | 一年約 **145 MB**，其中用量列佔 65%、訊息內文只佔 3% |

24 秒放在主行程上就是 24 秒的 IPC 停擺。**跑在 `utilityProcess`，而決定性的理由是崩潰隔離
不是效能** —— 這個模組解析的是會隨版本改變的內部格式，它出事時使用者正在跑的 agent 不該跟著死。

## 十一、`claude -p` 會寫進 transcript，而那則記錄**沒有** `isMeta`

實測 2026-09-05（`claude` 2.1.261）：非互動模式下，`-p` 的指令與標準輸入**被串成同一則**
`type: "user"` 記錄，`isMeta` 欄位不存在，`cwd` 是委派的工作目錄。

```
$ printf 'ALPHA BRAVO\nCHARLIE DELTA\n' | claude -p '回覆第二個字' --output-format json
$ # → ~/.claude/projects/<cwd 編碼>/<session-id>.jsonl
$ #   {"type":"user","message":{"role":"user","content":"回覆第二個字\nALPHA BRAVO\nCHARLIE DELTA\n"}}
```

意思是：**任何「委派 `claude` 去分析這份資料」的功能，都會逐次污染它自己分析的資料。**
一趟讀後感的語料是 200 KB，那就是一則 200 KB 的「使用者訊息」——
正是本文件 §一 記錄的「最長 92 萬字元的 prompt 其實不存在」，只是這次是我們自己製造的。

處置有三層，缺一不可（見 `conversation-archive` 的規格）：

1. 委派跑在 userData 之下一個**專屬空目錄**（順帶擋掉 repo 的 `CLAUDE.md` 與 skill 滲進分析）。
2. **掃描與呈現都排除它** —— 只擋來源迴圈救不了已經落地的存檔，因為呈現走 `readArchive()`
   而孤兒政策是原地保留。掃描要**主動刪除**符合排除條件的既有存檔。
3. 排除的判定是「編碼形態**以固定 basename 結尾**」，**不綁單一絕對路徑** ——
   dev 與打包產物的 userData 分家（`spekterm-dev` 對 `Spekterm`）而來源根共用，
   綁路徑的話在 dev 按一次讀後感就會弄髒正式產物的數字，而以「同一個安裝內」為前提的驗收必綠。

**不能用 `CLAUDE_CONFIG_DIR` 把它整個導去別處**（那才是最徹底的隔離）—— 見 §「這份資料是什麼」：
換掉設定目錄會連認證一起換掉。

> **但「使用者自己設了它」是另一回事。** 委派的環境會**原樣轉送**使用者明確指定的
> `CLAUDE_CONFIG_DIR`（而且只在他明確指定時才傳）—— 見第十三節。這裡禁止的是「我們自己
> 挑一個目錄導過去」，不是「照抄使用者的設定」。**合成一個預設值傳進去也在禁止之列，
> 而理由與這一段不同**（設定檔會搬家）。

> **順帶一個獨立的坑**：`content` 可以是**字串**而不是 block 陣列，而真實的 `claude -p`
> 寫出來的正是字串型。產品的 `transcript-extract.ts` 有處理，但
> `transcript-fixture.test.ts` 那份「獨立重算」原本只認陣列 —— 於是任何字串型的使用者記錄
> 都會被它靜默漏掉。**一份漏算的獨立重算比沒有更糟**，它會讓 fixture 的宣告值看起來被驗證過。

## 十二、委派的回覆只依賴少數幾個 JSON 欄位

`--output-format json` 實測有這些可用（同上版本）：`result`（回覆本體）、`is_error` /
`subtype`（成敗）、`session_id`、`total_cost_usd`、
`permission_denials`（**工具有沒有真的被關掉唯一的偵測訊號**）。

> **`session_id` 已不再被消費**（`delegate-billing-attribution`）：委派紀錄的刪除改為以
> **專案目錄**為單位。理由見下面第十三節 —— 失敗的那幾條路根本拿不到它，而失敗的那一趟
> 同樣留下了一份完整語料的紀錄。

**模型不在清單裡** —— 報告記錄的是「本應用程式請求的模型」，那是我們自己傳出去的值。
實際生效的可能因回退而不同，把推測寫成事實正是要避免的。

**不要依賴 stderr 的文字**：它會隨版本與語言環境改變，而且可能含絕對路徑或帳號資訊 ——
那些會被畫到畫面上。



## 十三、委派的環境是一份白名單 —— 而理由不只是費用

（實測 2026-09-06，`claude` 2.1.263）

### 認證優先序共七層，訂閱 OAuth 排**最後**

官方 `docs/en/iam`：雲端供應商選擇（`CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY`）→
`ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → `apiKeyHelper` → `CLAUDE_CODE_OAUTH_TOKEN`
→ profile / federation → `/login` 的訂閱憑證。而關鍵的一句是：

> In interactive mode, you are prompted once to approve or decline the key ...
> **In non-interactive mode (`-p`), the key is always used when present.**

**pty 裡的互動式 claude 會問使用者一次；`-p` 的委派不會。** 於是把使用者 login shell 的整份
環境交給委派，等同讓一個從未被詢問的憑證接管計費，而 `total_cost_usd` 是 client-side 估算、
**看不出這筆走訂閱還是 API**。

`env-vars` 頁上這類變數目前約 25 個，且一年內從三、四個長到這個數量
（`ANTHROPIC_PROFILE`、federation 那組、`ANTHROPIC_FOUNDRY_*`、`ANTHROPIC_AWS_*`、
`ANTHROPIC_BEDROCK_MANTLE_BASE_URL`、`CLAUDE_CODE_USE_FOUNDRY` 都是近期才有的）。
**所以是白名單而不是剝除清單** —— 一份剝除清單需要有人定期比對官方文件，而漏補的徵狀是
「一切正常」。

**`CLAUDE_CODE_OAUTH_TOKEN` 是這一族裡的例外，它在白名單上**：那是 `claude setup-token`
產生的**訂閱**憑證，轉送它**維持**而非改變計費歸屬。拿它去論證「不可用前綴一概剝除」、
然後自己的白名單也沒放它，是同一個錯誤的兩面 —— **「不在清單上」與「明確剝除」後果一樣。**

### `process.env` 這一半同樣要防，而它只在從終端機啟動時才髒

自桌面選單啟動的產物環境很乾淨；**自一個 Claude Code session 之內啟動時**（`npm run dev`
常常就是），`process.env` 實測帶著 11 個：

```
CLAUDECODE  CLAUDE_CODE_ENTRYPOINT  CLAUDE_CODE_SESSION_ID  CLAUDE_CODE_CHILD_SESSION
CLAUDE_CODE_BRIDGE_SESSION_ID  CLAUDE_CODE_MESSAGING_SOCKET  CLAUDE_CODE_MESSAGING_TOKEN
CLAUDE_CODE_EXECPATH  CLAUDE_PID  CLAUDE_EFFORT  CLAUDE_CODE_NO_FLICKER
```

`MESSAGING_SOCKET` / `_TOKEN` 是一條通往**父 session** 的通道 —— 那是剝除它們最直接的理由。
（`terminal.ts` 的 `NESTED_CLAUDE_ENV` 只有 7 個名字，涵蓋上面 5 個 —— pty 那條路的缺口
是 issue #38，不在委派這條路上。）

> **不要把 `terminal.md` 那個二分實測外推到 `-p` 上。** 那份實測（`CLAUDE_CODE_CHILD_SESSION`
> 單獨一個就會讓 `claude` 完全不寫 transcript）的對象是**掛在 pty 上的互動式 claude**。
> 對非互動模式實測過了，結論相反：
>
> | | 帶著 `CLAUDE_CODE_CHILD_SESSION` | `env -u` 剝除 |
> |---|---|---|
> | 是否寫下紀錄 | **有**（221,740 bytes） | **有**（221,758 bytes） |
>
> （以不存在的模型跑 `-p`，`total_cost_usd: 0`，不計費 —— **這是查證這類問題的便宜作法**。）
> 剝除的理由仍然成立，但**理由是那條通往父 session 的管道，不是「它會讓 claude 不寫紀錄」**。

### `CLAUDE_CONFIG_DIR`：**設與不設，主設定檔不是同一個檔**

這是本節最容易從語意推論而推錯的一條。

| | 主設定檔 |
|---|---|
| 未設定 | `~/.claude.json` |
| 設為 `$D` | `$D/.claude.json` |

於是「反正解析出來的預設值就是 `~/.claude`，明確傳進去等於不變」是**錯的**：claude 會去找
`~/.claude/.claude.json`，那個檔不存在，**它就地建出一份「首次啟動」的空設定**
（實測 39,417 bytes、`projects` 為空、沒有 onboarding 狀態），並印出三行
`Claude configuration file not found at: …`。

**而 `report-runner.ts` 的 `JSON.parse(stdout)` 是零容忍的**（不取最後一行、不濾非 JSON
前綴）—— 那三行若落在 stdout，每個使用者的**第一趟**讀後感都會 `unparsableReply`。
「只有第一次會發生」是最容易被放行的形狀：dogfood 跑第二次就再也看不到。
（該訊息走 stdout 還是 stderr **未能重現，查不出結論** —— 正確的做法讓這個問題不必回答。）

**結論：只在使用者明確指定時才轉送它，不合成預設值。** `insights-source.ts` 的
`explicitConfigDir()` 就是那個「有沒有明確指定」的判定；`configDirs()` 一次解析回傳
`explicit` 與 `resolved` 兩個衍生值，因為「委派寫到哪」與「我們去哪刪」必須同源。

> **這與本文件他處那句「不能用 `CLAUDE_CONFIG_DIR` 把它整個導去別處」不衝突。**
> 那句話針對的是「把委派導去一個**不同的**目錄以求隔離」（會連認證一起換掉）。
> 這裡轉送的是使用者**自己已經設定的那個值** —— 他的互動式 claude 看到的也是它。

### 委派**失敗**的那一趟同樣寫了紀錄

實測：無憑證的 `-p` 以 exit 1、`is_error: true` 結束，而
`<configDir>/projects/<編碼後的 cwd>/<session>.jsonl` **仍然產生**，內容含送進去的語料。

而失敗路徑上 `RunOutcome` 只有 `code`，**拿不到 `session_id`**。以識別碼定位單一檔案的刪除
因此在失敗時無事可做 —— 一份 60 萬字元的語料副本留在來源目錄，活 30 天，沒有任何程式碼
會去刪它。**刪除因此改為以委派的專案目錄為單位**（那是本應用程式專屬管理的工作目錄所對應
的專案目錄，其中不會有別人的紀錄），並在成功與失敗兩條路上都執行。

**唯一不能刪的時機是 `busy`** —— 那代表這一趟根本沒有起委派，而另一趟正在跑，刪下去會把
**它的**紀錄一併清掉。

### 白名單「夠不夠」要實測，不要從語意推論

以 `env -i` 只給 `PATH` / `HOME` / `USER` / `LOGNAME` / `LANG` 跑一趟真實的
`claude -p --output-format json`：**exit 0 並取得回覆**。

- 本機的 `claude` 是 **native ELF 單檔**（`~/.local/bin/claude` → `~/.local/share/claude/versions/…`），
  `ldd` 只有 libc/libm/libpthread/libdl/librt —— **不需要 node、與 nvm 無關**。
  （npm 安裝法的 `#!/usr/bin/env node` 由 `PATH` 涵蓋。）
- 認證讀 `~/.claude/.credentials.json`；binary **未連結 libsecret**，所以
  `DBUS_SESSION_BUS_ADDRESS` / `XDG_RUNTIME_DIR` 不需要。
- **`TERM` 不需要**；`HOME` 是致命的。

**這只覆蓋這一種安裝方式。** 換一種安裝法要重測。



---

## 讀 transcript 有兩條路，它們不共用生命週期，也不共用投影

`agent-transcript-view` 之後，這個 repo 有兩條讀同一份來源的路徑。**分清楚它們，否則會想把其中
一條改成另一條的樣子。**

| | `transcript-archive`（存檔） | `transcript-follow`（跟進） |
|---|---|---|
| 觸發 | 應用程式啟動、使用者手動 | session 的生命週期 |
| 範圍 | 全部專案 | **單一 session** |
| 增量單位 | **整個來源檔案**（size/mtime 變了就重讀重寫） | **位元組偏移**（只讀追加的那一段） |
| 行程 | 獨立的 utility process（崩潰隔離） | 主行程 |
| 投影 | 計量用的列 | 要**呈現**的內容 |

共用的是「來源格式的知識」與「白名單處理記錄類型」的紀律。**不共用投影。**

### 位元組偏移，不是字元偏移

檔案大小是位元組數。以字元數當偏移，遇到任何非 ASCII 內容就錯位，而錯位之後解析出來的是
**看起來像壞掉的 JSON** —— 徵狀與「來源被改寫」無法區分。未終止的尾段因此以 `Buffer` 保留：
一次讀取的邊界可能落在一個多位元組字元的中間。

### 對話識別碼會變，而自癒不是唯一的原因

實測（2026-09-06、CLI 2.1.263）：**`/clear` 會直接指派一個新的 session id**，於是紀錄換檔；
`/resume`、`--fork-session` 同理。而這些**全部發生在 pty 之內** —— pty 沒死，
`SessionHealed` 不觸發，spekterm 收不到任何自己發出的訊號。

漏掉它的失效**特別惡劣**：跟進器停在舊檔，落進「檔案不存在 ⇒ 等它出現」，於是**永遠等下去**，
而「跟進失敗」也不會觸發（沒有失敗）。畫面就是一份安靜停住的對話。

**正解是不要只靠算**：hook 事件的基底 payload **每一個都帶 `transcript_path`**，而 statusLine
的 payload 也帶它。算出來的路徑是初始值與後備，**事件帶來的才是權威**。

### `SessionEnd` 這個 hook 不代表 session 結束

同一個實測：`/clear` 會發 `SessionEnd`，**而 pty 還活著**（59ms 後緊接著一個帶新路徑的
`SessionStart`）。

把它接上拆除，使用者按一次清空，跟進就此停住 —— 而 session 正常、終端正常、沒有任何錯誤。
**它的正確語意是「這一段對話結束了，接下來可能換一份紀錄」，因此接到「重新定位」。**
拆除只由 pty 的結束觸發。

**Nor does it say anything about the turn — it leaves the wait state as it was** (CLI 2.1.317 / 2.1.318,
2026-11-04). The agent also sends it (`reason: "other"`) in a process that keeps running, with **no `SessionStart`
after it**. Six live sessions received one within one second (11:15:18.73–19.64): idle ones, one in the middle of a
turn (a subagent's `PreToolUse` 1.9 s before, its `PostToolUse` 2.4 s after; the turn went on), and one with an
`AskUserQuestion` prompt open (requested 6 minutes before, answered 3.5 minutes after). The user did nothing that
touches every session. While it read as unknown, a resting session sat on "running" until its next event — usually
the user's next prompt — and a `Stop` drained in the same batch lost its turn end for good (the seen mark returns
early on a state that is not ready). What raises it in a live process was not found.

- The reasons (2.1.318): `clear` and `resume` come from the conversation switch and a `SessionStart` follows;
  `prompt_input_exit` precedes the exit; `other` is the CLI's shutdown default, so it also precedes a real exit
  (recorded once: the process was gone afterwards); `logout` was not measured. A real exit resets the state through
  the pty's end (`forgetRequests`), so no reason needs its own rule.
- **The same CLI also sends an in-process `SessionStart` with `source: "resume"`** to an idle session — more than once
  per process — carrying `seconds_since_last_response`, `context_tokens`, `prompt_cache_likely_expired` and
  `estimated_cache_write_usd`; once a `SessionEnd` `other` followed 0.5 s later. It is read as any start (ready, the
  turn ends, requests cleared). All three recorded were idle sessions: whether it can arrive mid-turn or over an open
  prompt is not known, and if it can, it would clear an open request.
- **How it was seen:** the drain removes event files within 400 ms, and the transcript records neither event, so a
  recorder copied every file as it appeared:
  `inotifywait -m -r -e moved_to --format '%w%f' <userData>/agent-events` (the hook writes a `.tmp` and renames it).
  Re-measure this way on a CLI upgrade.

> **一般形式：一個由可消費串流推導出來的狀態，其生命週期必須綁在被描述的對象上，
> 不能綁在觀察者上。** 等待狀態一度放在「訂閱物件」裡，於是使用者切走再切回時它重設為未知，
> **而重建它所需的事件早已被前一次訂閱讀走並刪掉**（讀完即刪正是去重的機制）——
> agent 那時閒著不再產生事件，狀態就永遠停在未知、輸入框永遠送不出去。

### hooks 的實測結論（2026-09-06、CLI 2.1.263）

- **注入的 hooks 與使用者 `settings.json` 的 hooks 是「合併」不是覆寫**（兩邊都定義
  `SessionStart`，兩個標記檔都出現）。因此**不需要**像 `statusLine` 那樣自己去讀使用者的設定
  來串接 —— 那是單一值才有的問題。
- **`Notification` 不是 idle 的同義詞。** `permission_prompt` 與 `idle_prompt` **都走它**，
  必須依 `notification_type` 分派。不分派的實作會把許可提示讀成「就緒」。
- **許可的 `Notification` 延遲 6 秒才送**（實測 6002ms / 6026ms 兩次），且可被
  `CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS` 關掉。那六秒內狀態仍是上一個值＝忙碌，
  **而忙碌是允許送出的** —— 同一個災難換一條路走進來，且不需要任何實作錯誤。
- **`PermissionRequest` 是權威訊號**：實測早於畫面上的提示 22ms，且**與工具無關**
  （`ExitPlanMode` 走同一個 hook 並帶 `tool_name`）⇒ 不需要維護一張工具清單。
- **`PermissionRequest` 的 payload 不含它呈現給使用者的選項** —— `permission_suggestions` 是
  「要不要改變權限規則」的建議（例如 `{type:"setMode",mode:"acceptEdits"}`）。因此在對話 view
  裡作答只能靠猜終端畫面上的編號，而那正是被禁止的依賴。**規格因此改成「只說正在被問什麼，
  作答回終端 view」。**
- **基底 payload 帶四個以上的絕對路徑**（`transcript_path` / `cwd` / `scratchpad_dir`，
  工具類再加參數裡的檔案路徑）⇒ 送往 renderer 之前的剝除**必須是白名單**，黑名單會在 agent
  新增一個帶路徑的欄位時靜默失效。
- **`Stop` 帶 `last_assistant_message`**，是「剛講完話」的即時訊號。

### `SessionStart` 的時序，與「往一個剛起來的 TUI 寫字」（2026-09-11、CLI 2.1.267）

此前這份清單逐條記了 `PermissionRequest` 早 22ms、`Notification` 晚 6002ms，**唯獨沒有
`SessionStart` 的時序** —— 而「預填第一則 prompt」整條路徑就建立在它上面。實測（`bash -l -c
claude`，6 次）：

| 事件 | 相對 spawn |
|---|---|
| TUI 進入 alt-screen（`\e[?1049h`） | 1030–1180ms |
| **`SessionStart` hook 觸發** | **1284–1449ms** |

- **`SessionStart` 恆晚於 alt-screen 約 200–300ms，而且晚於 TUI 啟動時的輸入丟棄窗口。**
  以「看到 `SessionStart` 就寫入」重複 5 次，**5 次全部落進輸入框**。
  ⇒ **它是一個可用的閘，不需要第二個條件。**
- **失效的是一個窄帶，不是「越早越糟」。** 掃時間點的結果反直覺：
  **300ms 寫入會成功**（`bash -l -c` 不讀 stdin，位元組留在 tty 緩衝區，claude 起來後讀得到），
  **1000ms 寫入會被吞掉**（正好落在 TUI 啟動時清空輸入的窗口），1150ms 之後一律成功。
  > **因此「marker 有沒有出現在 pty 輸出裡」不是判準** —— 啟動前 tty 仍是 canonical 模式，
  > login shell 會回顯它，而那次回顯會被 alt-screen 切換連同整個畫面抹掉。
  > 判準是「**marker 出現在 `\e[?1049h` 之後的輸出裡**」。第一版的量測正是栽在這裡（300ms 那筆
  > 被判成成功，而它成功的理由與 TUI 無關）。
- **不附 `\r` 的寫入：文字落在輸入框裡、可編輯、且不送出。** 實測寫入後等 16 秒，
  **transcript 檔案根本沒有被建立** —— 沒有任何訊息被送出。
- **閒置時 `Notification` / `idle_prompt` 一次都沒有觸發**（9s 與 25s 各試）。
  ⇒ 把它當作「TUI 就緒」的備選訊號是**行不通的**，那個候選集合實際上是空的。

### 送出的編碼（以讀回紀錄驗證 agent 實際收到什麼）

- **`\n`（0x0A）是訊息內的換行，`\r`（0x0D）才是送出。** 送「多行本文 + `\r`」得到**恰好一則**
  訊息且換行完整保留；**bracketed paste 包與不包結果相同，因此不需要它**。
- **原始控制位元組會讓整則訊息無聲消失** —— 送含 `\x01` / `\x07` / `\t` 的本文再送 `\r`，
  紀錄檔**根本沒有被建立**。失效方向比「訊息被誤解」更難察覺：使用者只會以為自己沒按到送出。
  因此除 `\n` 外的控制位元組一律過濾。

### 注入的 shell 命令：整個 `if…fi` 必須在同一個字串元素裡

把它拆成陣列的多個元素再以 `'; '` 相接，`then` 後面會被塞進一個分號（`then; f=…`）——
**shell 語法錯誤，hook 每一次都失敗**。

而 agent 不會抱怨一個寫壞的 hook：我們只看到一個空的事件目錄、一個永遠「未知」的等待狀態、
一個永遠停用的輸入框，**沒有任何訊息指向真正的原因**。

**一條只斷言「命令字串包含某些片段」的測試擋不住它。唯一擋得住的是執行它**
（`agent-events.test.ts` 以 `sh -c` 真的跑一次，斷言檔案出現、內容正確、`.tmp` 沒殘留）。

## Who typed it, and what the hook events do not say (`companion-test-fixes`, CLI 2.1.300, 2026-10-15)

Measured with a real `claude` driven through a pty, hooks injected through `--settings` with matcher `''`,
plus a survey of a maintainer's local transcripts. **Agent CLI behavior: re-measure after a CLI upgrade**,
above all the `UserPromptSubmit` row of the table below.

### A message typed while tools run is not a `user` record

It is written as an `attachment` record, at the moment the agent absorbs it into the running turn (after the
tool result it rides in with), with the submission time as its timestamp:

```json
{"type":"attachment","uuid":"…","timestamp":"…","attachment":{"type":"queued_command","prompt":"<the text>",
 "source_uuid":"…","delivery_id":"…","commandMode":"prompt","origin":{"kind":"human"}}}
```

`queue-operation` records (`enqueue`, `remove` with `reason: "absorbed_mid_turn"`) accompany it; they have no
`uuid`. No `user` record is written for it. A message typed during a **text-only** answer is different: an
ordinary `user` record with `promptSource: "queued"`, written when the next turn starts.

**The same subtype carries other things.** About 1,340 local `queued_command` records: about 950
`commandMode: "task-notification"`, about 130 human prompts, and a few prompts from other origins
(`origin.kind: "peer"`, one `"auto-continuation"`). So the projection needs all of `queued_command`,
`commandMode: "prompt"` and `origin.kind: "human"`; anything less shows a notice or another session's message
as the user's. No delivery was also written as a `user` record (no `source_uuid` equals a `user` uuid), so
nothing is de-duplicated.

### `isMeta` is not the only "not typed by the user" marker

String-content `user` records not flagged `isMeta`:

| What | `promptSource` | `origin.kind` | Other |
|---|---|---|---|
| typed prompt | `typed` / `queued` / `suggestion_accepted` | `human` | |
| background-task notice (`<task-notification>…`) | `system` | `task-notification` | |
| compacted conversation's summary | — | — | `isCompactSummary: true` |
| slash command, `!` input and its output | — | — | |

`transcript-follow` marks the second and third as meta. The last row carries no marker at all, which is why
`!` output and local command output still show as the user's. Insights (`transcript-extract`) does its own
classification and strips notices by text; the two are deliberately separate.

### Hook events, measured

| Action | Events that followed |
|---|---|
| prompt submitted, text-only answer | `UserPromptSubmit` at once, `Stop` at the end |
| `!echo hi` | `Stop` only |
| `/cost` | none |
| `/clear` | `SessionEnd`, `SessionStart` |
| nothing (CLI 2.1.317+, live process, any state) | `SessionEnd` `reason: "other"`, nothing after it |
| nothing (CLI 2.1.317+, idle 1–12 h, three recordings) | `SessionStart` `source: "resume"` with `seconds_since_last_response` |
| message typed while a tool runs | `UserPromptSubmit` at once, mid-turn |
| message typed during a text-only answer | `UserPromptSubmit` at once; `Stop`, then a second turn and `Stop` (1.8 s later) |
| tool needing permission | `PreToolUse`, `PermissionRequest` (+0.2 s), `Notification`/`permission_prompt` (+6.0 s, all five prompts) **with no `tool_name`** |
| prompt approved, tool fails | `PostToolUseFailure` (not `PostToolUse`), then `Stop` |
| agent service unreachable | `UserPromptSubmit`; `StopFailure` after ten retries (+175 s), no `Stop`; `idle_prompt` 60 s later |
| prompt denied (Esc, or "No") | **nothing** in 70 s |
| text-only answer interrupted (Esc) | **nothing** in 70 s |
| question tool (`AskUserQuestion`) | `PreToolUse`, `PermissionRequest` |
| after a turn ended (once in five runs) | a subagent's `PreToolUse` (it carries `agent_id`), nothing after it |

Three consequences, each in `agent-events.ts`:

- **Text typed into an open permission prompt or question, then Enter, answers it** (the tool ran) and
  reports no `UserPromptSubmit`. That is what makes `UserPromptSubmit` → busy safe: it cannot arrive while a
  prompt is open. It is also why sending into a prompt is refused: free text approves.
- **A denial and an interruption are invisible.** The state stays what the turn last reported until the next
  event, usually the user's next prompt.
- **The injected hook command must print nothing.** The agent adds a `UserPromptSubmit` hook's stdout to the
  prompt, so an `echo` in `EVENT_COMMAND` would ride along with every prompt.
  `agent-events.test.ts` pins an empty stdout.

## Prompts, answers and attachments (`remote-prompts-attachments-rename`, CLI 2.1.300, 2026-10-15)

Measured with a real `claude` driven through a pty, every hook dumping its full payload. Where the
maintainer's own settings would answer the question (they allow reads under the home directory and `/tmp`),
the agent ran with `--setting-sources project`. **Re-measure after a CLI upgrade**: `remote-answer.ts` and
the open-request rules in `agent-events.ts` rest on every row below.

### A permission request does not say which prompt it is, nor what the terminal offers

`PermissionRequest` carries `tool_name`, `tool_input`, `permission_suggestions`, `agent_id` (for a subagent)
and `prompt_id` (the turn's, shared by every prompt of the turn), but **no `tool_use_id`** and **not the options
the terminal shows**. The desktop gives each request its own id and matches it to the `PreToolUse` with the same
agent, tool and input: parallel calls' starts can arrive 1.5 ms apart, before either request.

| Prompt | Options shown |
|---|---|
| Bash | `1. Yes` / `2. Yes, and always allow access to <dir>…` / `3. Yes, and switch to auto mode` / `4. No` (the third is in no payload) |
| Write, Edit | `1. Yes` / `2. Yes, and switch to accept edits…` / `3. No` |
| WebFetch | `1. Yes` / `2. Yes, and don't ask again for <host>` / `3. No, and tell Claude…` |
| Read outside the working directories | `1. Yes` / `2. Yes, allow reading from <dir> during this session` / `3. No` |
| WebSearch (CLI 2.1.314) | `1. Yes` / `2. Yes, and don't ask again for Web Search commands in <dir>` / `3. No` |
| an MCP tool, `mcp__<server>__<tool>` (CLI 2.1.314) | `1. Yes` / `2. Yes, and don't ask again for <server> — <tool> commands in <dir>` / `3. No` |
| EnterWorktree with a `path` outside `.claude/worktrees/` (CLI 2.1.314) | "permission-root relocation to …" `1. Yes` / `2. No` |
| plan approval (`ExitPlanMode` with `tool_input.plan`) | `1. Yes, and use auto mode` / `2. Yes, manually approve edits` / `3. Tell Claude what to change` |
| `ExitPlanMode` with an empty `tool_input` | "Exit plan mode?" `1. Yes, and switch to default (ask each time)` / `2. No` |

- **Asked nothing** in default mode (CLI 2.1.314): `EnterWorktree` with a `name` (it creates under
  `.claude/worktrees/`), `ExitWorktree` with `keep` or `remove`, and `Skill` for a project skill.
- A digit picks its option at once, with no Enter. Esc dismisses any prompt and reports **no event** (but it leaves a
  record, see "What the conversation record says about a prompt"): the agent's
  own turn ends ("Interrupted"); a question is "declined"; a plan approval leaves the agent in plan mode.
- After a plan answer, every event carries the mode entered (`permission_mode: "auto"` or `"default"`). That
  is how an answer is confirmed.
- **The agent waits for its `PreToolUse` hooks before it shows a prompt** (a hook sleeping 4 s delayed the
  prompt by 4 s), and for `PostToolUse` before the next tool starts. **It does not wait for a
  `PermissionRequest` hook**: the prompt is on screen while that hook runs.

### Several prompts at once, and what a background agent does meanwhile

- Parallel calls of a tool that runs in parallel (Read) report every request before any is answered. The
  terminal shows them one after another, in arrival order ("1 of 2"). Two parallel Bash calls are requested one
  at a time, and Esc interrupts both.
- **While a background subagent's prompt is open, the agent reports its own `Stop`**, and when another
  background task finishes, its notice arrives as a `UserPromptSubmit` (prompt `<task-notification>…`)
  followed by another `Stop`. Nothing in the payload tells such a submission from a typed one. A wait state that
  clears on those events reads ready over an open prompt, and a reply's text and Enter approve it. That shipped
  until this change.
- **The agent's own prompt holds those back**: a background subagent that finished while the agent's own
  prompt was open produced no event for 20 s, and its notice and the `Stop` came right after Esc.
- A subagent whose prompt is dismissed ends: `SubagentStop` with its `agent_id`. `SubagentStop` also arrives for
  helper agents (`agent_type: ""`) that raised nothing, after the turn ended.
- `Stop` lists the background tasks (`background_tasks: [{ id, type, status, … }]`, `id` = the subagent's
  `agent_id`, `status: "running"` while its prompt is open). The fields per kind, and `SubagentStop`'s copy of the
  list, are in "Background tasks" below.
- `SessionStart` carries `source` (`startup`, `resume`, `clear`, `compact`).

### Answering a question

`tool_input.questions[]` is `{ question, header, options: [{ label, description }], multiSelect }`;
`PostToolUse` adds `tool_input.answers: { <question>: "<label>[, <label>…]" }`.

- Per question: options numbered from 1, then "Type something", then "Chat about this". A single-choice digit
  picks and moves on; a several-choice digit toggles; Tab or → leaves a several-choice question. After the last
  one a review opens (`1. Submit answers`), except for a single single-choice question, which submits on its
  digit.
- **Enter toggles the option under the cursor.** So does nothing else in an answer.
- **Every key in one write answered wrongly.** 100 ms and 250 ms gaps answered right.
- Keys written where no prompt is: `1` sits in the input box, → and Tab show nothing, Esc does nothing in an
  empty box ("Esc again to clear" with text in it). Nothing is submitted.

### After the desktop typed into a prompt (`remote-answer-despite-typed`, CLI 2.1.325, 2026-11-14)

Measured in tmux (`--setting-sources project --permission-mode default`), each row once, a device's keys 300 ms
apart. `pty-input.ts`'s split into **moving** and **deciding** keys and `blockedBy` rest on these rows; re-measure
after a CLI upgrade.

- **Moving keys answered and dismissed nothing**, on questions (single, several-choice, two questions), Bash, Write
  and WebFetch permission prompts and a plan approval: ↑ ↓ ← →, Tab, ASCII letters and Space on an option row. That
  set is exactly the moving class; nothing else is in it.
- But they change where a device's keys land:
  - **a text row swallows digits**: a question's "Type something" (with or without text in it), a plan's "Tell
    Claude what to change", and a Bash prompt's amend field (Tab: "Tab to amend", option 1 then reads `Yes, 1`).
    Nothing is submitted; the prompt stays open. Moving back with ↑ to an option, the digit picks it, and the text
    left in the row is not sent;
  - **→ on a two-question prompt** moved to the second question; a device's `2` `3` `1` then answered the second,
    and the review's `1` **submitted** with the first unanswered. ← on the first question did nothing;
  - **an option toggled with Enter** on a several-choice question stays toggled: the device's choice is added to it
    and submitted (`Banana, Apple`). With the cursor on "Type something", a several-choice question's `1` became
    checked text, Tab moved to Submit and the last `1` did nothing;
  - on a WebFetch prompt, "No, and tell Claude what to do differently (esc)" is not a text row: `1` still allowed.
- **Esc dismissed the prompt in every state above**, text in a field included (question "declined", Bash
  "Interrupted", plan "User rejected Claude's plan").
- **After the desktop's `1` allowed a 20 s foreground command, a device's Esc interrupted it**, and no event followed:
  the request stays open. A device's `1` instead stayed in the agent's input box for the next reply. Hence a deciding
  key is a block no override lifts (on a permission prompt; for questions and plans see the next section). (`sleep 25` cannot be used for such a row: the CLI moved it to the background.)
- Not measured: Edit, Read, WebSearch, EnterWorktree and MCP prompts after a key; → or Tab on a single several-choice
  question; modified arrows, punctuation (`?` may open a help screen), non-ASCII text outside a text row; screens a
  key opens; mouse clicks on a prompt (a mouse report is not a keystroke, so a prompt answered with the mouse is not
  `decisive`).
- **The agent turns bracketed paste on** (`BRACKETED_PASTE`, mode 2004, in the CLI's executable), so every paste
  reaches the pty wrapped in `ESC [ 200~ … ESC [ 201~` and is deciding, whatever it holds.

### What the conversation record says about a prompt (`remote-answer-after-stray-key`, CLI 2.1.358, 2026-12-28)

Measured in tmux with a real `claude`, each row once or twice, times after the key. `prompt-record.ts`, `homingKeys` and
`settleDenial` rest on them: **re-measure after a CLI upgrade**.

- **A question's or a plan approval's call gets its `tool_result` at once, also when it is dismissed**: 0.05–0.10 s after
  a digit, Enter, Esc, Ctrl+D or the review's Cancel; an error result for a dismissal, for which there is no event.
  Untouched, or after a key that answered nothing (`?`, Chinese text, a paste, Backspace, one Ctrl+C, Ctrl+O, a digit
  that answered only the first of two questions), the record holds the `tool_use` line and no result.
- **A missing result proves nothing by itself**: a wrong path has none either. `open` needs the `tool_use` line.
- **An allowed command has no result until it ends**, so this cannot tell a running tool from an open prompt. A denied
  one has its error result at 0.06 s.
- A plan rejected **with feedback** has the same error result, and the turn goes on: a result is not "ready".
- **Esc closes the transcript view (Ctrl+O) instead of the prompt under it**, also when the view was opened before the
  prompt appeared. The desktop then read ready, and a reply's text with Enter was recorded as the question's answer.
- Where the cursor goes, on a single-choice question: End → the text row, and it stays there; Up from the text row → the
  last option; Up from the first option wraps to the text row; Home does not leave the text row; **Left does nothing on
  the text row**. On a several-choice question End does nothing. Hence End, Up before each Left.
- **Changed since 2.1.325**: a letter on an option row jumps to the text row and becomes text; Space toggles a
  several-choice option; text left in a question's text row is sent as a note with the option chosen (a plan's feedback
  text as a message after the approval).
- **A prompt of exactly one several-choice question has a Submit row that only Enter presses**
  (`remote-answer-lone-multi-select`, 2026-12-29): Tab goes there, not to a review, and a `1` there toggles option 1. Its
  plan is Left, Tab, Up, Up, the digits, Tab, Enter; right from an option, the Submit row, the empty review, and the text
  row, visited by key or by click. Three traps:
  - **a Submit row reached through the text row looks the same, but digits tick nothing from it**: Enter then submitted
    nothing, or only the text. Hence the two Ups;
  - **the same keys written after the prompt was dismissed sent an earlier prompt with the digits** (`say alpha13`): Up
    recalls history. With no history, `13` was sent. Hence the record is read before every key;
  - options ticked on the desktop stay ticked and a digit unticks them; text in the text row counts as one more choice. A
    mouse click ticks too, and is not a keystroke, so nothing warns of it. Unticking the only choice opens a review "Not
    answered".
- Not measured: how late a result line is on a loaded machine, a subagent's questions, mouse clicks, the external editor.

### Attachments

- Reading a file outside the working directories raises a permission prompt. `permissions.allow:
  ["Read(/<dir>/**)"]` (an absolute path needs the `//`) or `permissions.additionalDirectories` in `--settings`
  removes it. The settings merge with the user's own (the default mode stayed `auto`). The read rule is the one
  used: an additional directory is also writable in accept-edits mode.
- An 8.7 MB PNG named in a prompt was read with the Read tool and described.
- **A reply taken as a paste is recorded inside `<pasted_content id="…">` markers**:
  `\n\n<pasted_content id="55b5">\n<the text>\n</pasted_content id="55b5">\n`. The projection unwraps that
  whole-message shape. A paste among typed text is not measured, and is left as recorded.
- **In a reply taken as a paste, an image path on a line of its own becomes an inline image**
  (`[Image #1]`). The record is then a list of a text block (the path removed) and an image block, which the
  conversation projection does not show. Inside a sentence, in backticks, the path stays text and the agent
  uses Read, which is why the attachment sentence is written that way.

## What is in the agent's input box, from outside (`quick-replies`, CLI 2.1.330–2.1.332, 2026-11-21 / 11-25)

A quick reply is written into the agent's box without the user's keyboard, and the desktop cannot see the box (no
screen reading). **The quick reply does not try to know**: the sentence joins whatever the box holds. Two attempts
failed, and the next person tempted to "protect the draft" should know why.

**A typing gate refused nearly every click** (shipped 2026-11-21, removed 2026-11-25). It refused while any key had
reached the session since the last Enter an own `UserPromptSubmit` confirmed, with a "Send anyway" override. In use the
warning showed almost every time: the keys that answer a permission prompt, Esc, Shift+Tab, a typed slash command or
`!cmd` all count as keystrokes and confirm no submission, and none of them leaves text in the box. Telling them apart
needs the box's contents. What was measured for it (CLI 2.1.330, real agent, Haiku, the hooks injected as the product
does) is still true:

- Text typed during a turn stays in the box after `Stop`, and after a permission prompt answered with Enter; the
  Enter that answered reports no `UserPromptSubmit`.
- A background task's notice is an own `UserPromptSubmit` that no keystroke preceded (`agent_id` absent, the prompt
  starts with `<task-notification>`).
- A prompt submitted mid-turn reports `UserPromptSubmit` at once (13 ms after the Enter's write); while ready, 57 ms
  after. The hook's timestamp is always taken after the Enter.

**No key reliably empties the box** (CLI 2.1.332, a draft written into the box, then the key, then a sentence and
Enter; the box read back as the next `user` record's text):

| Key | Result |
|---|---|
| Ctrl+U (`\x15`) | clears only the cursor's line, up to the cursor (`line1\n` and the text after the cursor stay) |
| Ctrl+L (`\x0c`, `chat:clearInput`'s listed default) | nothing at all (the maintainer's keybindings file binds no Ctrl+L) |
| Ctrl+K (`\x0b`) | kills to the end of the line; at the end it joins the next line. 40 of them in one write killed nothing |
| Ctrl+Home / Ctrl+End | the cursor does not move |
| Esc, Ctrl+C | not tried: a quick reply is allowed while the agent works, and both interrupt it; Esc on an empty box opens rewind |
| **Ctrl+S (`\x13`, `chat:stash`)** | **sets the whole box aside** (several lines, cursor anywhere, a `/` command with its menu open, during a turn) and puts it back after the next submission — **but it is a toggle**: on an empty box with a stash held it brings the stash back |

The stash was the nearest to "replace the draft", but deciding when a stash is already held needs a model of the
box the desktop cannot verify; the maintainer chose to join the draft instead (a half-typed draft at the moment of a
click is rare). Re-measure before building on any of this after a CLI upgrade.

## Turn boundaries (`agent-session-control`, CLI 2.1.301, 2026-10-16)

Measured with a real `claude` (`--model haiku`, `--setting-sources project`) driven through a pty, every hook
dumping its full payload, and the pty's output scanned for terminal queries. **Re-measure after a CLI upgrade**:
the turn rule of `agent-session-control` (design D3) rests on every row.

| Action | Events that followed |
|---|---|
| prompt, text answer, then 75 s idle | `UserPromptSubmit`, `Stop` (`background_tasks: []`), **`Notification`/`idle_prompt` 60 s after `Stop`** |
| `!sleep 8; echo done` | **nothing until `Stop`**, 11 s later (the command's end) |
| `/compact` (manual) after one exchange | `PreCompact` (`trigger: "manual"`), a helper `SubagentStop` (+9.5 s), `SessionStart` (`source: "compact"`); **no `Stop`, no `UserPromptSubmit`** |
| Esc 4 s into a text answer, then 75 s idle | **nothing at all**: no `Stop`, no `idle_prompt` |
| `Bash` with `run_in_background`, turn ended | `PreToolUse`, `PostToolUse`, `Stop` with `background_tasks: [{ id, type: "shell", status: "running", description, command }]`; when it finished: `UserPromptSubmit` (the notice), `Stop` with `[]` |

Three consequences:

- **A turn can start with no event.** A `!cmd` reports only its end, so "a turn is in progress" has to start
  from the write into the pty, not from an event.
- **A manual compaction ends without a `Stop`.** Telling it from a compaction inside a turn needs `PreCompact`'s
  `trigger`, which is why `PreCompact` is among the hooked events.
- **A background shell is listed like a background agent**, told apart only by `type: "shell"`.

**Terminal queries.** The agent sends DA1 (`CSI c`), XTVERSION (`CSI > q`) and the kitty keyboard query
(`CSI ? u`) twice at startup, the second time after `SessionStart`, and none afterwards, through a turn and 75 s
of idling. It also turns on focus reporting, bracketed paste, the alternate screen and mouse tracking. xterm.js
6.1 answers the first three (`CSI ? 1 ; 2 c`, `DCS > | xterm.js(<version>) ST`, `CSI ? <flags> u`), and those
answers reach the pty as writes. `isTerminalReport` (`src/main/pty-input.ts`) therefore counts them as the
terminal's own, alongside focus and mouse reports. Without that, a session the user never typed into would
count as typed into after its start.

**CLI 2.1.303 adds two mode queries** (measured in the app, 2026-10-19, `remote-prefill-send`): DECRQM for synchronized
output and SGR-pixel mouse (`CSI ? 2026 $ p`, `CSI ? 1016 $ p`) around `SessionStart`, and the 2026 one again later —
one of xterm.js's answers (DECRPM, `CSI ? 2026 ; 2 $ y`) arrived **after** the agent was ready and its prompt filled in.
It also turns on color-scheme updates (`CSI ? 2031 h`, answered only when the theme changes) and sends `OSC 7501 ; ?`
(xterm.js does not answer it). `isTerminalReport` now counts DECRPM as the terminal's own. **The stub agent sends
none of these by default**: every probe was green while a real agent's fresh prompt read as typed over, which is why
the stub has `queryModes`. A capture of a bare pty (no terminal answering) shows the queries but not the answers, and
missed the DECRQM ones: measure inside the app, logging what `noteWrite` counts.

## Background tasks (`remote-background-tasks`, CLI 2.1.302, 2026-10-18)

Measured on a real spekterm session: a background copier saved the session's event files before the drain removed
them, while a background subagent started a `sleep 45` in the background and a `Monitor`, paused on them, resumed and
reported. **Re-measure after a CLI upgrade**: the remote list's `background` field rests on every line, and so does
the desktop's "idle · running in background" dot (`idle-with-background-work`), which also rests on the `kind`
mapping — a `monitor` is left out (`isBackgroundWork`), so a CLI that starts reporting real work as `monitor`, or a
`Monitor` tool's wait as anything but `shell`, would show it as plain idle.

- **The list is in two payloads**: the agent's own `Stop`, and **`SubagentStop`**, each with the session's complete
  list. No other event carries it (no capture of `SessionStart` does). A helper agent's `SubagentStop` after a `Stop`
  carried the running shell too (CLI 2.1.301).
- **`SubagentStop` lists the stopping subagent itself** as `running` — at a pause on its own background work and at
  its final stop. The agent's `Stop` after the pause no longer listed it; the `Stop` after the final stop was not
  captured.
- **The list is session-wide**: the subagent's own background tasks appear in the agent's `Stop`.
- Shapes:
  - a background subagent: `{ id, type: "subagent", status, description, agent_type }` (`local_agent` appears only in
    hand-written fixtures);
  - a background shell: `{ id, type: "shell", status, description, command }` — `description` is the agent's own
    summary from the tool call;
  - **a `Monitor` tool's task is a `shell`** with the same fields; `type: "monitor"` is another kind (seen for an
    artifact's live-update subscriptions, `description: "live updates for artifact https://… (re-armed on session
    resume)"`, text the CLI wrote, with a URL).
- From the Agent SDK's declarations (0.3.220 ≈ CLI 2.1.220), **not observed**: the hook list is "in-flight
  background work (running/pending + backgrounded)", statuses are `pending | running | completed | failed | killed |
  paused`, and a `workflow` type exists. The SDK's separate background-tasks stream message says to replace the set
  with each payload and to reset it when the CLI process restarts; the hook field is read the same way by analogy.
- **`/clear` does not stop background tasks** (measured CLI 2.1.339, below): the CLI keeps running the earlier
  background shell and keeps listing it in the new conversation's `Stop`. **Still to measure**: whether `pending` ever
  appears in a hook payload.

### Where a task's content is (`remote-background-task-detail`, CLI 2.1.339, 2026-12-08)

A device opens a background subagent's or shell's content by ids (`tasks.watch`); the desktop finds it from the agent's
own hook reports, recorded **when they are reported** (`taskNotesOf` in `agent-events.ts`, the task table in
`agent-wait.ts`). None of this layout is documented by the CLI. **Re-measure after a CLI upgrade**: a moved file or a
dropped field turns every watch into `NO_TASK`, silently — the list still shows the task.

- **A background shell's output** is `<tmp>/claude-<uid>/<slug>/<sid>/tasks/<task id>.output`, plain text appended
  while it runs. The CLI adds a line end after an unterminated tail and then `[exited with code N]`, or `[killed]` when
  the CLI process exits under it. The file **stays** after the task finishes and after the process exits.
- **Where that is reported**: the `Bash` call's `PostToolUse` `tool_response` carries `backgroundTaskId` and
  **`backgroundOutputPath`** — since **2.1.334**; 2.1.301–2.1.333 carried only the id (no path in any transcript before
  2.1.334, one in every one after). A `Bash` the user backgrounds (`backgroundedByUser`) or the CLI backgrounds on a
  timeout (`timedOutAfterMs`) reports the same way. A subagent's own background shell too, with `agent_id`.
- **A `Monitor` tool's task** is a `.output` in the same `tasks/` directory; its `PostToolUse` carries only
  `tool_response.taskId` (no path), so its location is the directory the same process reported for another task plus
  the id. Its background-list kind is `shell`.
- **A background subagent's transcript** is `<transcript dir>/<sid>/subagents/agent-<agent id>.jsonl` (+ `.meta.json`).
  `SubagentStop` carries it as **`agent_transcript_path`**; the `Agent` call's `PostToolUse` (`isAsync`) carries
  `agentId` and `outputFile`, a symlink in `tasks/` pointing at it. A subagent's own hook events carry its `agent_id`
  and the **main session's** `transcript_path`, from which the path is derived. Every user and assistant line is
  `isSidechain: true`; its first user line is a plain string with no `isMeta` — **it is the parent agent's prompt, not
  the user's**, so the sidechain projection marks every user entry `meta`. Nested subagents' transcripts lie flat in
  the main session's `subagents/`. **No backgrounded `Agent` result was observed** (only `async_launched` and
  `completed`); such a subagent is located from its own events or its listing.
- **The list's held marks come from every listing, not the batch's last**: a subagent listed by one `SubagentStop`
  and dropped by the next `Stop` in the same drain was held (a probe caught this as `NO_TASK`).
- **`/clear`**: the session id and transcript change, but the earlier shell's output stays under the **first** session
  id's `tasks/`, and a shell started **after** `/clear` goes there too — the directory is the process's, not the
  conversation's. A subagent launched after `/clear` writes its transcript under the **new** id's `subagents/`, while
  its `outputFile` symlink sits in the process's `tasks/`. **So a location is never derived from the current session
  id**, and the table survives `SessionStart`.
- **`--resume <id>`** (a new process): its tasks directory is `<slug>/<id>/tasks/`. **A worktree** (`EnterWorktree`):
  the transcript moves to the worktree's project directory, the tasks directory keeps the starting directory's slug.
- **Foreground calls** also write `tasks/<id>.output` and delete it soon after; they are never in the background list
  — which is why an id must have been listed, not only reported, before it opens.
- **Content**: of ~1,700 `.output` files on one machine, a few dozen held SGR escapes, one a carriage return, three
  bytes that are not UTF-8; a dev server's grows without bound — hence 64 KiB windows cut at character boundaries.

## The status dots read these boundaries (`session-wait-indicator`)

The rail and tab dots (and the remote list's `seen`) are derived from the same events, so the rows above decide
what they can show. Three consequences, each with a carrier in `src/main/wait-seen.test.ts` or
`src/shared/wait/attention.test.ts`:

- **An interrupted turn stays "working".** Esc reports nothing, and the keystroke keeps `inTurn` true, so the dot
  shows working until the next prompt. No event exists to fix it; it never shows a false "waiting".
- **A denied prompt is read from the keystroke.** Esc or No on a permission prompt reports nothing (the request
  stays open until the next turn event), so a keystroke after every open request's tool start counts as the
  answer. The remote list still says `awaiting-choice` until the agent's next event.
- **A background subagent's late `PreToolUse` is not a turn.** It can arrive after the turn's `Stop` (one run in
  five) and sets the base state to busy with `inTurn: false`; the dot reads it as the turn-ended row.
- **A turn held open is seen, never waiting.** An own `Stop` that lists a running non-shell task does not end the
  turn (`backgroundAgentRunning`), and the seen mark counts a batch in a turn as seen — so the dot shows "idle ·
  running in background" (`idle-with-background-work`), not "waiting for you", until a later `Stop` ends the turn.
  A `monitor` holds a turn open too (the `remote-background-tasks` finding), but is not counted as background work,
  so such a session reads plain idle and never waiting.

Two that come from spekterm, not the CLI:

- **The last keystroke outlives the process.** `pty-input.ts` keeps it for the app's life, and `clearWait` drops
  `turnEndAt` on hibernation, so a woken session is "in a turn" until its `SessionStart(resume)`. The seen mark
  therefore does not count a turn that "ended" in a batch holding a non-compaction `SessionStart`
  (`DrainResult.sessionStarted`).
- **The probe stub fires `Stop` right after `SessionStart` at startup**; a real agent does not. A probe that
  asserts "a started session is not waiting" uses `startupStop: false`, and reports the start after another
  session is displayed — a start shown as it arrives is seen at once and proves nothing.

## A prompt's hook context, slash commands sent as text, and the skill listing (`remote-phone-context`, CLI 2.1.304, 2026-10-20)

Measured with a real `claude --model haiku` in a pty, driven the way spekterm drives it (the text, then the submit key
500 ms later), hooks injected through `--settings` with matcher `''`. **Agent CLI behavior: re-measure after a CLI
upgrade** — every row below fails silently (no note, no list, a reply that stays "not confirmed").

### `UserPromptSubmit` hook context

A `UserPromptSubmit` command printing `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"…"}}`:

| | Result |
|---|---|
| reaches the agent | yes — quoted back verbatim |
| how it is recorded | an `attachment` record, `attachment.type: "hook_additional_context"`, `hookEvent: "UserPromptSubmit"`, `content: [text]`, after the `user` record; **the `user` record's text is exactly what was typed** |
| a message sent while the agent works | the hook runs at submission; the message becomes a `queued_command` attachment, followed by its `hook_additional_context`; the agent's request carries `UserPromptSubmit hook additional context: …` beside the queued message |
| a slash command (`/skill args`) | the hook runs; the context follows the command's records |
| an unknown command (`/notacommand`) | no hook, no record: the CLI answers `Unknown command` locally |
| a command that prints nothing and exits 0 | the prompt is untouched |
| the terminal | shows only the spinner's `running UserPromptSubmit hook`, as for any hook; never the context |

The hook's stdin carries `session_id`, `transcript_path`, `cwd`, `scratchpad_dir`, `prompt_id`, `permission_mode`,
`hook_event_name`, `prompt`. The conversation projection admits no `hook_additional_context`, so the note
(`agent-origin.ts`) shows in neither conversation view.

To re-measure: inject such a hook, arm it for one prompt that asks the agent to quote any text starting with a unique
marker, send one prompt unarmed, one armed while a `sleep` runs, and one armed `/skill args`; read the transcript's
records after each.

### Slash commands sent as text

| Sent | Ran | Recorded |
|---|---|---|
| `/probe-echo a1 b1` | `probe-echo` with `a1 b1` | `user` record, `origin.kind: "human"`: `<command-message>probe-echo</command-message>\n<command-name>/probe-echo</command-name>\n<command-args>a1 b1</command-args>`, then the skill's body as an `isMeta` record |
| `/probe-echo` (a prefix of the listed `probe-echo-long`) | `probe-echo`, empty arguments — **the completion list does not swap it** | as above, without `<command-args>` |
| `/pns:echo c1` (a namespaced command) | `pns:echo` | as above |
| `/probe-echo   sp1  sp2  ` | arguments `sp1  sp2`: **trimmed at both ends, inner spaces kept** | `<command-args>sp1  sp2</command-args>` |
| `<a&b> "q"`, a newline in the arguments | verbatim, no escaping | verbatim |
| `/probe-echo` + arguments, **more than 800 characters in all** (800 runs, 810 does not; bisected) | **not run**: taken as a paste, recorded inside `<pasted_content>` as a plain prompt | `promptSource: "typed"` |
| the same with CJK arguments | the limit is in characters, not bytes: 800 characters (2,220 bytes) run, 850 do not | |
| the same with a newline every 10 characters | newlines change nothing: 700 characters over 70 lines run as one command, 850 do not | |
| `/probe-echo busy1` while a tool runs | run after the turn | an ordinary `user` record (not `queued_command`) |
| `/clear` | — | name first, indented: `<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>`, beside an `isMeta` `<local-command-caveat>` record |
| `/compact` | — | a plain `user` string `/compact` |

So a device reply `/name args` works as typed; the desktop writes it trimmed with one space after the name, so its
`r.text` is the line the projection restores (`remote-phone-context` C5).

### The skill listing (`attachment.type: "skill_listing"`)

| When | Written |
|---|---|
| a fresh session before its first prompt | nothing — the transcript does not exist yet |
| with the first prompt | `isInitial: true`, every skill (52 here: user, repo, plugin; namespaced commands such as `pns:echo` too) |
| a skill added, or a `SKILL.md`'s description edited | with a later prompt, `isInitial: false` naming **only** the added or changed skills, edited descriptions included (here one prompt late: the add and the edit arrived together) |
| a skill removed | **nothing** — the agent is not told; the removed skill stays in what it was told until the next full listing |
| `/clear` | a new transcript, with no listing until its first prompt |
| `/compact` | a new `isInitial: true` record in the same transcript |
| a resume | the same transcript; a new `isInitial: true` record with the first prompt after it |

Hence the reading rule: **`isInitial: true` replaces, `isInitial: false` adds or updates** — the list is what the agent
was told it can invoke, a removed skill included until the next full listing. Local transcripts also hold a few
near-complete `isInitial: false` re-listings that leave out a removed name; the measurement did not produce one, and
the union reads them as additions (the removed name stays, as the agent's own context does).

### What fails silently in the product's use of these (`agent-origin.ts`, `transcript-skills.ts`)

- **The origin hook must print nothing without a mark and always exit 0.** The agent adds a `UserPromptSubmit` hook's
  stdout to the prompt, and an exit code of 2 blocks the user's prompt. `agent-origin.test.ts` runs the command with
  `sh -c` in every case; a test that only reads the command string catches neither.
- **The mark is armed only immediately before a device's submit key**, after every re-check. Armed earlier, a reply
  whose key is withheld leaves a mark that the user's next desktop prompt takes — and the agent is told the user is on
  the phone.
- **The skill list exists only once the transcript holds a listing.** A fresh session, and one just cleared, report
  `null` ("not known"), never `[]`; a client that showed `[]` would tell the user there are no skills.
- **Removing a skill is not reported by the agent**, so the list keeps it until the next full listing. A rule that
  read later records as full lists would drop every skill but the one just added.

## Tool input, message origins and sent files (`remote-tool-detail`, CLI 2.1.30x–2.1.310, 2026-10-24)

Measured over two weeks of one machine's main transcripts (subagent directories excluded). **Re-measure on a CLI
upgrade**: for each record of `type` `assistant`, collect each `tool_use` block's `name` and each input key with its
JSON type; for `user` records and `attachment` / `queued_command` records, count `origin.kind` with `commandMode` and
which origin keys are present; for `SendUserFile`, whether every `input.files` item is absolute and what the result
record's `toolUseResult.attachments` holds. A short Python script over `~/.claude/projects/**/*.jsonl` does it in
seconds.

### Tool input

- **Field types are not stable.** Agent's `run_in_background` is a string (`"true"`) in every call that sets it;
  Monitor's `timeout` sometimes. `transcript-tool-input.ts` passes a scalar with its recorded type and a client
  accepts either: coercing would invent a value for a type it has not seen.
- **`SendMessage` carries the message twice**: `to` / `message` and `recipient` / `content`, where `content` is a
  shorter cut of `message` (896 of 897). Select `message`.
- **`SendMessage.to` has three forms**: a messaging name (`recipient_kind: "name"`), a socket address
  `uds:/run/user/…/….sock` (`"session"`, but **absent in 6 of 151**), a subagent id (`"agent"`, absent in 1 of 86). Only
  a named recipient's `to` is selected; the kind field, not the value's form, decides, and a missing kind loses `to`.
  The call's **result** still names the socket address (every one measured): results are delivered as written.
- Strings over 4,000 characters: Bash `command` (heredocs) and Write `content` hundreds of times, Agent `prompt`
  dozens. Those are what `inputTruncated` names.

### Who sent a message

- **Two peer shapes, told apart by which fields exist**: a session's message carries `verifiedPeerPid` and `msg_id`
  and a `from` that is a socket path; a subagent's report carries `senderTaskId` (and `from` is that task id),
  `name` being the subagent's type (absent in about 2%). They were never seen together. Reading the kind from
  `from`'s form would break the first time the CLI addresses sessions another way.
- **A session's message is wrapped**, and the wrapper names the socket: the `user` form is a lead line ("Another
  Claude session sent a message:"), `<cross-session-message from="uds:…" from-name=… from-mode=…>`, the message, the
  closing tag and a trailing instruction paragraph; the `attachment` form has only the tags. **`origin.body` holds the
  message** (793 of 794; with the body removed, what is left is one of the two fixed wrappers). That field is the
  entry's text; without it the text stays as recorded, socket path included (1 of 794, cause unknown).
- **A subagent's report keeps its recorded text**: the CLI's preamble is where it writes its own warnings
  ("SECURITY WARNING: auto mode blocked this subagent's report…", seen once). `handbackReportText` would drop them.
- **Mid-turn deliveries other than the user's**: a session's message arriving while the agent works is an
  `attachment` / `queued_command` with `commandMode: "prompt"` and a peer origin (209 in two weeks, most with no
  `user` record of the same message); a background-task notice is `commandMode: "task-notification"` with a
  `task-notification` origin (687), and a few carry no origin at all (12, not shown). Both are shown, as not typed.

### Sent files (`remote-sent-files.ts`)

- **`SendUserFile.input.files` holds absolute paths** (no relative one seen). The result record's
  `toolUseResult.attachments[]` has `path`, `size`, `media_type`, `isImage`, `pathValidated`. **The CLI refuses a
  file over 30 MiB** (`upload_error: file_too_large`) — the call still lists it.
- **A tool id appears in more than its `assistant` record**: in the result's `user` record and in `api-request` /
  `api-request-blob` records (up to 62 lines and 3.3 MB for one id). A scan must require `type === "assistant"`.
- **Transcripts reach 112 MB and grow while the agent works.** A cache keyed by size misses on every chunk; record
  every call found and scan only what was appended, leaving an unterminated last line unparsed.
- **Opening a named pipe without `O_NONBLOCK` blocks forever**, holding one of libuv's four pool threads, and a
  Node process with one stuck does not exit even on `process.exit` (killed after 120 s). `stat` first, then open with
  `O_NONBLOCK`.
- **`mtimeNs` does not change between back-to-back equal-size writes** on ext4 (197 of 200): the kernel's coarse
  clock. A version of size and mtime misses such a rewrite; the inode catches a replace by rename, nothing catches an
  in-place rewrite within one tick.

## Images in tool results (`remote-result-images`, CLI 2.1.258–2.1.310, 2026-10-25)

Measured over one machine's 97 main transcripts. Counts are of `user` records only; the `api-request-blob` copies
below are counted apart. **Re-measure on a CLI upgrade**: for each `user` record whose `message.content` is a list,
walk each `tool_result` block's `content` list and count the blocks of `type: "image"` by `source.type` and
`source.media_type`, check `source.data` against `/^[A-Za-z0-9+/]*={0,2}$/` with a length that is a multiple of 4,
and record the base64 length, the line length and the tool's name (from the matching `tool_use`); then count the
other record types holding the same `tool_use_id`, and whether they come before or after the `user` record. A short
Python script over `~/.claude/projects/**/*.jsonl` does it in about a minute.

- **One block shape**: `{ type: "image", source: { type: "base64", media_type, data } }` for all 2,357 images (2,301
  results). `media_type` was `image/png` (1,223) or `image/jpeg` (1,134), never another. **`data` was canonical base64
  every time** — no line breaks. A `Read` of an image yields `[image]` alone; a browser screenshot `[text, text,
  image]`; 1 to 4 images per result. None was on an error result; a record holds at most one `tool_result`.
- **Sizes**: base64 length median 159 KB for `Read`, 52 KB for screenshots, at most 682 KB (≈ 512 KiB decoded). A
  line holding such a result: median 166 KB, at most 1.4 MB.
- **`Read` stores the image twice in one line**: `toolUseResult.file.base64` holds a copy beside the result's
  content, with `dimensions`. It is `Read`'s only; an MCP tool's `toolUseResult` is a list of blocks. The product
  reads the result's content, the same for every tool.
- **A decoy with the same id**: `api-request-blob` records (430) hold the same `tool_use_id` and the same image
  blocks in the same `message.content[]` shape; **297 come after the `user` record, 133 before**. An index that keeps
  the last line holding an id would read the decoy unless the record walk requires `type === "user"`. Among `user`
  records no `tool_use_id` appeared twice (25,460 ids).
- **The CLI's meta line**: after an image the CLI writes a separate `isMeta` `user` record, `[Image: original
  WxH, displayed at WxH. Multiply coordinates by …]` (320 seen). It is not part of the result.
- **Subagents' images** are in their own files under `subagents/`, never in the main transcript.
- **An image the user pasted into the CLI** is a `user` record whose content is a list (`[text, image]`, 80 seen);
  the projection drops such a record entirely, typed text included. A separate defect, not fixed by this change.
- **`Buffer.byteLength(data, "base64")` is the decoded size only for canonical base64**: on 76-column wrapped data
  it counts the newlines (101 against 100). Hence the canonical check before an image is listed.
- **The old `SentFileIndex` answered a cached id without looking at the file**: after the transcript was replaced,
  a call of the old one was still found. `TranscriptLineIndex.check()` now `stat`s on every lookup, hit or miss. An
  in-place rewrite as long or longer is still invisible to a `stat`; the image index, which keeps byte locations,
  verifies the line it reads and starts over once when it no longer holds the id.

## Model switch from a device (`remote-model-switch`, CLI 2.1.310, 2026-10-25)

Measured with a real agent session (warm cache, `--settings` with a `PreModelSwitch` command that logs its stdin and
prints the decision), driven through a pty. Re-run on a CLI upgrade; the script is a 40-line pty driver (type a
prompt, wait for the turn, type `/model x`, read the screen and the hook log).

- **The hook is the way past the box.** Printing nothing: the box ("Switch model? … cached for the current model")
  opens. Printing `{"hookSpecificOutput":{"hookEventName":"PreModelSwitch","permissionDecision":"allow"}}`: no box,
  the switch happens, idle and while the agent writes a long answer.
- **stdin** is compact JSON: `session_id, transcript_path, cwd, scratchpad_dir, prompt_id, hook_event_name,
  from_model, to_model, requested_model, source ("command" for `/model x`), context_tokens, prompt_cache_warm,
  cache_ttl, estimated_cache_write_usd, pricing`. The session's pty environment reaches the hook.
- **`requested_model` is the typed name lower-cased** (`/model Sonnet` → `sonnet`; `opus[1m]` kept as typed).
- **One switch can run the hook twice**: `sonnet`, `opus[1m]` once; `opusplan` and `haiku` twice (two from/to pairs,
  one per permission-mode counterpart). The box is skipped only if every run allows, so an allow must not consume the
  mark. A switch to the current model runs it zero times.
- A bare `/model` and a bare `/effort` open pickers (the phone's author, 2.1.310).

## The text an agent is writing (`phone-live-text`, CLI 2.1.150–2.1.358, 2027-01-01)

The transcript holds a message only once it is whole. Two things in the CLI give the text earlier, and only one of them
leaves the terminal alone. Measured with the real CLI, on a real model and against a stand-in API that sends one word
every 100 ms. **Re-measure on a CLI upgrade: the word-by-word time to the terminal with and without the mod, and the
cases below.** The prototype's drivers are in the maintainer's `~/spekterm-diag/phone-stream-tap/`.

- **Never the `MessageDisplay` hook.** Registered, in any form, it makes the terminal show a paragraph only when the
  whole paragraph is written (the middle of a 180-word paragraph: 3.6–4.2 s, with its beginning, against 2.8–3.5 s and
  1.5–2.0 s without it). `async: true` does not help: a hook that slept two seconds delayed the text by two seconds
  either way. Nothing turns red; the desktop is just worse. Its `message_id` is in no transcript record either.
- **A mod's `turn.step` hook passes the response on as a stream**, and the terminal draws what is yielded. Yield first,
  await nothing between two chunks: median 1,311 ms from API to terminal with and without the mod.
- **The settings file given with `--settings` is not re-read while a session runs**; the user's and the project's own
  settings files are. So nothing injected there can be switched on for a phone. The mod looks for a gate file instead.
- **An unknown hook name in the settings opens a "Settings Warning" at startup that waits for Enter** (2.1.150 and
  2.1.358). Adding a hook event to the injected settings needs a version check. A `--plugin-dir` an older CLI cannot use
  is a line in the debug log and nothing else.
- **`$.fs.rename` is missing in 2.1.330 and older**, and using it stored nothing, silently. Hence whole-text files and a
  reader that leaves a half-written one for its next look.
- **A lost connection is retried inside the same `turn.step` stream**, with the same turn and step and only opaque chunks
  between. The retry may think first, so its text has another block index: watch the index of every kind of chunk.
- **Entry and last piece come in either order**, and the entry of a sentence before a tool call can wait until the call's
  arguments have streamed (4 s in the test). A time limit for the entry counts from the end of the response.
- **An interrupted turn reports no hook event**; the generator's `finally` does run.
- **`/bg` moves the work to an agent that keeps `--plugin-dir` and the environment** and writes into the same place,
  under its own conversation id. `/clear` changes the id too. Compare with the transcript last reported, not with the id
  the session was spawned with.
- **`disableAllHooks` and `--safe-mode` keep the mod from loading**, with a line in the debug log only. A managed policy
  that refuses `--plugin-dir` exists in the changelog (`disableSideloadFlags`); not measured.
- **`bufferedAmount` does not see a slow phone**: 2.6 MB went into the kernel before it passed 16 KB. The answer to a
  numbered WebSocket ping does.
