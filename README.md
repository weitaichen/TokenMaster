<div align="center">

<img src="docs/pet.png" width="96" alt="TokenTrainer">

# TokenTrainer

**把 LLM 訂閱額度變成看得見的修真經驗值**

一個常駐 Windows 桌面的小寵物,替你盯著 Claude Code / Codex / Gemini CLI 的 token 用量。<br>
每次消耗浮出 `+N`,累積到一定量就升級 —— 從練氣一路修到化神。

<sub>A desktop pet that turns your LLM subscription usage into cultivation XP.<br>
Reads local CLI transcripts. Spends no tokens of its own, and reaches the
network only when you press the calibrate button.</sub>

<br>

![Platform](https://img.shields.io/badge/platform-Windows-0078D6?style=flat-square&logo=windows&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-43-47848F?style=flat-square&logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/tests-231%20passing-4c1?style=flat-square)
![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)
![Network](https://img.shields.io/badge/network-on%20demand%20only-8ce8c0?style=flat-square)

<br>

<img src="docs/panel.png" width="420" alt="TokenTrainer 狀態面板">

</div>

---

## 為什麼需要它

訂閱制的額度限制在本機**完全不可見**。

Claude 有 5 小時滾動視窗和週上限,但這兩個數字沒有寫進任何本機檔案 —— session 記錄裡的 `rateLimits` 欄位恆為 `null`,`/usage` 只在畫面上顯示、從不存檔。結果就是:**你只有在撞到牆的那一刻才知道自己快用完了。**

TokenTrainer 從各家 CLI 的原始 session 紀錄即時重建用量視窗,把「還剩多少」變成一個瞄一眼就懂的環境資訊。

---

## 它會做什麼

### 📊 兩條血條,一眼看完

<img src="docs/panel-danger.png" width="380" align="right" alt="超過 75% 時轉紅">

**Current Session Limit** 是 5 小時視窗,**Weekly Limit** 是週上限,下方各自標出重置時間點。

兩條共用同一組嚴重度配色,所以顏色讀起來是「還剩多少」,而不是「這是哪一條」:

| 已使用 | 顏色 |
| --- | --- |
| 0–50% | 🟢 綠 |
| 51–75% | 🟡 黃 |
| 76%+ | 🔴 紅 |

下方會列出**所有正在跑的對話**,包含已經跑多久。每一列前面的燈號代表它現在的狀態:

| 燈號 | 意思 |
| --- | --- |
| 🟡 黃 | Claude 跳出問題在**等你回答**:選項問題、計畫核准、問你「要不要開新對話來做」的卡片(Do it here / New session),或回合結束時「下一步」框裡的問題;或是在**等你按 Allow 授權**(這時寫「等授權」)。沒有跳問題框、直接在文字裡問你的,只要 Claude App 自己判斷需要你回答問題或做決定,也算;如果是要你先去做事再回報(例如到現場跑測試、在實機驗過、在客戶機執行指令貼回來),就算講完了,變紅框。要等你回覆才會解除;按問題框的 X 關掉也算,那一列會變紅框,不會閃畫面(下一步框的 X 可能要等幾十秒才看得到,Claude App 不會馬上把它寫進硬碟)。背景工作回報、讓 Claude 自己接著做事時,那段時間顯示綠燈;它做完、問題還沒回答的話,會再變回黃燈 |
| 🟢 綠 | 正在工作 |
| 🔵 藍 | 這一回合講完了,但還在**等背景 agent / 背景指令 / Monitor 回報**(回來後會自己繼續),包括背景 agent 自己回報完、但它留下的背景指令或 Monitor 還在跑(跑完會再叫醒它,醒來後到它再回報前都算;你手動停掉那個 agent 就不算了),或**等 Claude 自己開的子對話**(Claude App 側欄裡縮排在它底下那種)。背景指令跑超過 2 小時的話,只要啟動它的那個 Claude Code 還開著就仍算在跑,最多算到啟動後 24 小時。子對話有自己的一列:那一列是綠燈或藍燈時這裡才算在等,它問你問題或講完一回合就不算了,這裡也不一定會自己接著做;你自己分岔出來的對話不算。背景掛著的是**服務**(開發伺服器、網頁主控台這類一直開著給你用的)也不算,那一列直接變紅框 |
| 🔴 紅框 | 已完成(或停止)|

Claude Code 和 Codex 的對話都會列在同一個清單裡,不管目前切到哪個來源。Codex 只顯示你開的對話,它內部用來檢查每一步的子對話(guardian)不會列出。Codex 跳出問題(選項卡)等你回答時也會亮黃燈;Codex 一邊等你、一邊繼續做事時也一樣。回覆那個問題,或直接打一句別的話,黃燈就會解除。只是點開舊的 Codex 對話來看、沒有打字的話,不會被列進清單。

排序是**等你回答的放最上面,已完成的接在下面**,還在跑的排最後。跑完的不會消失,而是變成紅框留在原地 —— 你不在的時候結束的,回來還看得到。點一下才清掉;黃燈和藍燈的列點了不會消失。在 Claude App 刪掉的對話,不管是什麼燈,幾秒內會自己從列表消失。程式自動開的 Claude 工作(測試工具、bot 之類,第一句是程式送的,而且 Claude App 裡沒有這個對話)不會列出來,所以不會冒出一堆「(未命名對話)」紅框。

有對話**做完**,或從進行中變成**要問你問題**時,每個螢幕都會閃一下顏色:做完是紅色,要問問題是黃色。它不會搶走焦點,也不會擋到滑鼠。不想要的話,在寵物或系統匣的右鍵選單取消「完成或提問時閃爍畫面」。

預設只列前 4 個,底下點「全部展開」可以看全部,點「收合為 4 項」縮回來。展開後放不下時,清單會在面板裡捲動。

<br clear="right">

### ⚡ 每次消耗都浮一個 `+N`

<img src="docs/cultivate.png" width="440" alt="平時與獲得 token 時的動作">

Token 一進來,寵物就播放修練動作,頭上浮出這次的加權值。**Claude、Codex、Gemini 三家共用同一份修為** —— 一隻寵物,一條修煉路。

### 🥚 電子雞模式:從一顆蛋開始

<img src="docs/evolution.png" width="700" alt="六個進化階段">

每 30M 加權 token 升一級,十級一個境界。切到電子雞模式後,寵物會**隨著境界改變外型**:

> 🥚 蛋 → 練氣 → 築基 → 結丹 → 元嬰 → 化神

進化的當下會播放修練動畫,讓你**當場看到**,而不是下次抬頭才發現變了。

這六個造型是**專案原創的點陣圖**,直接寫在原始碼裡 —— 沒有下載、沒有授權要遵守、沒有出處要標註。

### 🎭 或是八個修真角色

<img src="docs/characters.png" width="560" alt="八個角色">

在寵物身上按右鍵就能換。名字可以自己改,而且**每個角色各自記住你給的名字**。

### 🎯 校準:讓數字對得上官方

<img src="docs/panel-settings.png" width="380" align="right" alt="校準設定面板">

程式內建了實測出來的額度上限,所以**裝好就是準的**。但每個帳號的方案和重置日不同,面板右上角的 ⚙ 可以修正:

- Session / Weekly 的**重置時間**
- 兩者**目前已使用的百分比**

填入 `/usage` 顯示的數字,程式會**反推出對應的上限**並立刻寫入存檔。每個欄位獨立,留空就不動。

或者按 **「從 Claude 取得精準數字」**,直接向官方端點要——進度條會**立刻改用官方的百分比和精確的重置時刻**,之後只再加上本機新增的用量,所以 claude.ai、桌面版或另一台電腦用掉的額度也算得到。表單也會一併填好;按套用則會用這次的讀數重算上限。之後你在表單手動輸入的數字是更新的資訊,會取代這次的讀數。

<br clear="right">

---

## 🔒 它會碰什麼、不會碰什麼

**TokenTrainer 自己不花任何 token。** 那些 `+N` 是**別人花掉的 token 被它看到了**,不是它自己花的。執行期相依只有一個套件(`chokidar`,檔案監看),平時只讀三個本機資料夾:

```
~/.claude    ~/.codex    ~/.gemini
```

另外,有背景指令跑超過一小時還沒回報時,它會每 2 分鐘在本機查一次那個對話的 Claude Code 還開著沒有:讀 `~/.claude/sessions/` 裡的 `.json`(旁邊的 `.key` 不讀),再用隱藏視窗執行一次 `powershell Get-Process`,確認那個程式還在、啟動時間也對得上。全程只在本機,不連網。

對話講完了、但還有背景指令沒回報時,它會用隱藏視窗執行一次 `powershell`,觀察 5 秒,看那個 Claude Code 底下的程式是不是只剩一個固定開著連線埠(port)的程式、其他都沒在動,藉此分辨「服務」和「會做完的工作」。只看程式的名稱、編號、啟動時間、有沒有動作、用了多少 CPU 和有沒有開 port,再用指令輸出檔的建立時間對出是哪個指令(不讀輸出內容),也不會連過去;用 Git Bash 執行的,會再問一次 Git 自帶的 `ps`。剛開始的指令約 10 秒查一次,越久查得越少,最多隔 5 分鐘。

要知道哪個對話在等你按 Allow,它每 2 秒讀一次同一個資料夾裡的 `.json`,只看 `status` 是不是 `waiting`;有對話在等時,同樣用 `powershell Get-Process` 確認那個程式還活著,每分鐘最多一次。

要知道哪個子對話是哪個對話開的,它也會每 5 秒看一下 Claude App 的 `%APPDATA%\Claude\claude-code-sessions\`,有變動的檔案才讀,只取對話編號、開啟來源,以及 App 對最後一則訊息的判斷(是不是需要你處理;只看有沒有,不留內容);順便看哪些對話被刪了(只看 `deleted_` 開頭的檔名)。同樣只在本機。

要知道你按了問題框的 X,有問題開著時它會每 2 秒看一下 Claude App 的 `%APPDATA%\Claude\Local Storage\leveldb`,只取 `epitaxy.dismissedTurnReceipts` 這個鍵,內容只有工具呼叫的編號。同樣只在本機。

**唯一的例外是「從 Claude 取得精準數字」那顆按鈕。** 按下去時,它會用 Claude Code 已經存在 `~/.claude/.credentials.json` 的 OAuth token,向 `api.anthropic.com` 查一次你自己的額度——就是 `/usage` 在查的同一個端點。

- **只在你按的時候發生。** 沒有背景輪詢、沒有開機自動查、沒有定時器
- **一次一個請求**,並強制 180 秒冷卻(端點對密集查詢會回 429)
- **登入過期時,會先請 Claude Code 自己續期。** 這個 token 大約 8 小時就過期,而 Claude 桌面版不會更新這個檔案。所以按下去時若已過期,它會先執行一次官方的 `claude auth status`,由 CLI 去續期並寫回檔案,再重新讀取。TokenTrainer 自己不碰 refresh token;找不到 `claude` 指令時,會告訴你要在終端機執行什麼
- Token **只當成 header 用**,不會被記錄、不會被複製、不會寫進任何檔案(包含啟動診斷檔)
  - 一個例外:程式若剛好在查詢後當機,`crash-reports` 裡的當機報告是記憶體快照,**可能含有這個 token**。報告不會上傳,但不要傳給別人
- 不按,就一個封包都不會出去

> [!NOTE]
> 這個端點會要求 `User-Agent: claude-code/<版本>`,少了就持續 429。所以送出的請求會表明自己是 Claude Code——版本號是從你的 transcript 讀出來的實際版本。這是你自己的帳號查自己的用量,但它畢竟是未公開的端點,提出來讓你知道。

---

## 🧮 用量怎麼算的

不是把四種 token 直接相加 —— 那樣會嚴重失真。**權重跟著各模型的官方定價走**,以 Opus 5 的 input 價格為 1 單位:

| 模型 | input | cache_write(1 小時) | cache_read | output |
| --- | ---: | ---: | ---: | ---: |
| Opus 5 / 4.8 | ×1 | ×2 | ×0.1 | ×5 |
| Fable 5.1 | ×2 | ×4 | **×0.05** | ×10 |
| Sonnet 5 | ×0.4 | ×0.8 | ×0.04 | ×2 |
| Haiku 4.5 | ×0.2 | ×0.4 | ×0.02 | ×1 |

模型 id 用前綴比對(`claude-haiku-4-5-20251001` 這種帶日期的也認得),沒見過的依家族推,再不然當 Opus 5。

兩個容易算錯、而且真的錯過的地方:

1. **模型不同,同樣的 token 燒掉的額度差很多。** 早期版本對所有模型套同一組權重,Opus 一家獨大時看不出來;Fable 5.1 一出現就露餡 —— 它的 input / output 是 Opus 5 的兩倍,cache_read 卻只有一半。用單一權重算,Fable 的用量會被**低估超過一半**,Sonnet 和 Haiku 則被高估 2.5 到 5 倍。
2. **快取寫入有兩種壽命,價格差 60%。** 5 分鐘快取是 input 的 1.25 倍,1 小時快取是 2 倍。Claude Code 寫的**全部是 1 小時快取**(本機兩萬筆紀錄無一例外),早期版本一律用 1.25 算,整個類別低估 37.5%。

**effort 不需要另外加權。** 開高 effort 會產生更多 thinking,而 API 把 thinking 計在 `output_tokens` 裡(transcript 的 `thinking_tokens` 是它的子集,不是另外加的),所以已經算進去了。Fable 5.1 在 `xhigh` 時 thinking 佔 output 的 47%,Opus 5 在 `max` 時約 17% —— 都在數字裡。

至於為什麼 `cache_read` 還是大頭:它佔本機原始 token 的 93–97%,權重壓到 0.1 之後仍然是最大的一塊。**拖垮額度的是長對話,不是囉嗦的回覆。**

---

## 🚀 開始使用

到 [Releases](../../releases) 下載,或自己 build:

```bash
npm install
npm run dist
```

產生兩個檔案:

| 檔案 | 說明 |
| --- | --- |
| `TokenTrainer-0.1.0-portable.exe` | **免安裝**,雙擊就跑。資料存在 exe 旁邊,整個資料夾複製到哪都能用。 |
| `TokenTrainer Setup 0.1.0.exe` | 安裝版,裝到 `%LOCALAPPDATA%`,免系統管理員權限,可從「設定」解除安裝。 |

> [!NOTE]
> **資料存在 exe 旁邊,不是 `%APPDATA%`。** 這是刻意的:Windows 會依程式的啟動方式給它不同的 `%APPDATA%` 視角,同一個 exe 兩次執行可能讀到不同檔案 —— 這正是先前校準值「憑空消失」的原因。放在執行檔旁邊沒有這層轉向。

> [!WARNING]
> **Windows SmartScreen 會跳警告。** 執行檔沒有簽章(沒有程式碼簽署憑證),第一次執行要點「其他資訊 → 仍要執行」。

### 互動方式

| 操作 | 結果 |
| --- | --- |
| **左鍵點寵物** | 開關狀態面板 |
| **拖曳** | 搬家,位置會記住(拖曳時面板自動收起) |
| **右鍵點寵物** | 切換來源 / 換角色 / 電子雞模式 |
| **⚙**(面板右上) | 校準上限與重置時間 |
| **✕**(面板左上) | 結束程式 |

### 寵物突然不見了?

打開 exe 旁邊的 `exit-log.txt`,裡面記著每次啟動和結束。如果上次不是正常結束,**下次啟動時**會補上最後還活著的時間、當時的記憶體,以及判斷:程式當機、電腦重開,或被其他程式強制關閉。

當機報告存在旁邊的 `crash-reports` 資料夾,**只留在這台電腦,不會上傳**。報告裡有程式當時的記憶體內容,不要隨便傳給別人。

### 給別人用的時候

**只複製 exe,不要複製資料檔。** `state.json` 裡有指向你機器上的檔案位移、你的修為、以及對著你的帳號解出來的額度上限 —— 帶過去只會產生「看起來很有把握但完全錯誤」的數字。

對方從**練氣 LV1、經驗 0** 開始,用內建上限,再用自己的 `/usage` 校準即可。

---

## 🧪 品質

- **231 個測試**通過,涵蓋加權計算、5 小時區塊邊界、週視窗錨點、去重、校準反推、境界換算、點陣圖尺寸
- **TypeScript strict**,型別檢查零錯誤
- 核心邏輯不依賴 Electron,可單獨跑單元測試
- README 裡的圖片由 [`scripts/`](scripts/) 從**專案自身的原始碼與素材**產生,不會跟實際畫面脫節

```bash
npm test          # 單元測試
npm run typecheck # 型別檢查
```

---

## 📐 技術細節

想知道 5 小時區塊怎麼切、為什麼要去重(去掉了 59.8% 的重複量)、Codex 的累計值怎麼相減、session 狀態怎麼判斷、以及每個設計取捨背後的理由 ——

👉 **[docs/DESIGN.md](docs/DESIGN.md)**

那份文件記錄了完整的推導過程,包含實地驗證的數字和踩過的坑。

---

## 📜 授權與素材

專案本身為 **[Apache License 2.0](LICENSE)**。

角色素材來自 **[Ninja Adventure Asset Pack](https://pixel-boy.itch.io/ninja-adventure-asset-pack)**,作者 **pixel-boy**,授權 **CC0**(可商用、免標註)。每個角色資料夾的 `character.json` 都內嵌了出處與授權資訊。

> ⚠️ 該素材的 GitHub repo 本身沒有 LICENSE 檔案,CC0 聲明來自作者的 itch.io 頁面。若你需要嚴謹的合規文件,這是目前的狀況。詳見 [`assets/characters/README.md`](assets/characters/README.md)。

電子雞的六個造型為本專案原創,無第三方授權。

**專案未使用任何仙劍奇俠傳素材** —— 那些美術屬於大宇資訊。「李逍遙」僅是預設角色的顯示名稱,可自行更改。

<div align="center">
<br>
<sub>用 token 修煉,別讓額度悄悄見底。</sub>
</div>
