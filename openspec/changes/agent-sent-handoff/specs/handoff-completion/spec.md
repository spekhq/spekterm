## MODIFIED Requirements

### Requirement: 由交接建立的 session，其 agent 被告知如何宣告完成

由交接建立的 claude session（不論其母 session 此刻是否存在），系統 SHALL 於注入自我介紹時
（`agent-handoff-source`）另外告知：

- 完成母 session 或使用者交辦的一件事時，SHALL 投遞一份完成報告（格式與位置見下一條）；
- 完成報告之後，若母 session 在執行中，以 agent CLI 自身的訊息功能把同一份摘要送給母 session；
  母 session 不在執行中或已不存在時不送；
- 其後每完成一件後續要求，重複一次；
- 完成報告的**所有會使它被拒絕的約束**（含摘要的長度上限與不得為空）。

**自我介紹的每一個寫出點 SHALL 一致地包含或不包含這一段** —— 含 session 啟動時的寫出，以及
workspace 的 folder 清單變動時的重寫。後者若漏掉它，agent 的脈絡下一次被重建（續接、壓縮、清除）
之後就不再知道要寫報告，該 session 永遠停在「等你」，而沒有任何東西會失敗。

**A session opened from a teammate's handoff** (`teammate-handoff-return`, linked before it starts) SHALL be told
too, with a variant: the same format and constraints; no mention of a parent session; instead of the message to a
parent session, that each report is sent to the teammate who handed the work over, through the team server, and is
the only thing they receive from the session; and, since the teammate cannot see this machine's files, that details
go where the teammate can reach them (a pushed branch, a pull request, an issue) rather than in a local file. A
session whose teammate's handoff could not be reported on when the session was linked (`teammate-handoff-return`)
SHALL NOT be told, and once reporting for it has stopped or it was declined, the introduction written afterwards
SHALL NOT tell it either. The variant SHALL NOT be longer than the paragraph for a session created by a handoff, and every
write point of the introduction SHALL include it for such a session as consistently as the other.

**A session opened from a handoff an outside agent sent** (`teammate-handoff`: the teammate's handoff carries the
agent mark, recorded with the session's link before it starts and kept across restarts) SHALL be told with a second
variant instead of the teammate one: the same format, constraints and reporting conditions; that each report is sent
to the outside agent that sent the handoff, through the team server, never that it goes to a teammate or to a
parent session; that details go where the agent can reach them rather than in a local file; and that a report SHALL
NOT carry credentials or secrets. This variant SHALL NOT be longer than the paragraph for a session created by a
handoff either.

非由交接建立的 session（且非由隊友的交接開啟者）SHALL NOT 被告知完成報告。

告知的約束 SHALL 與實際生效的判定同源，SHALL NOT 為另行撰寫的數字（理由同 `agent-handoff-source`
的自我介紹：the receipt reports a refusal only after the fact, so an unstated constraint still costs a refused report）。

#### Scenario: 子 session 的自我介紹含完成報告的說明

- **WHEN** session C 由一則交接建立，檢視注入 C 的內容
- **THEN** 其中說明完成時要投遞完成報告、報告的格式與摘要的長度上限，以及要把摘要以訊息送給執行中的母 session

#### Scenario: folder 清單變動後重寫的自我介紹仍含完成報告的說明

- **WHEN** session C 由一則交接建立之後，使用者把一個 folder 加入 workspace
- **THEN** C 此時的自我介紹內容仍含完成報告的說明，且含新加入的 folder

#### Scenario: 沒有母 session 的 session 不被告知

- **WHEN** 使用者自己建立一個 claude session，檢視注入它的內容
- **THEN** 其中沒有完成報告的說明

#### Scenario: A session opened from a teammate's handoff is told its report goes to the teammate

- **WHEN** the user accepts a teammate's handoff that carries no agent mark and its session starts, and the injected
  content is examined
- **THEN** it explains the completion report, its format and the summary's limit, and says the report is sent to
  the teammate
- **AND** it does not tell the agent to send the summary to a parent session

#### Scenario: The teammate variant is not longer

- **WHEN** the introduction of a session opened from a teammate's handoff and of a session created by a handoff are
  composed for the same workspace
- **THEN** the first is not longer than the second

#### Scenario: 告知的長度上限與實際判定同源

- **WHEN** 實際生效的摘要長度上限被調整
- **THEN** 注入的內容所述的值隨之改變，無需另行編輯該段文字

#### Scenario: A session opened from an agent's handoff is told its report goes to that agent

- **WHEN** the user accepts a handoff their agent "Codex" sent, its reports are open, and its session starts
- **THEN** the injected content explains the completion report, its format and the summary's limit, says the report
  is sent to the outside agent through the team server and must not carry credentials or secrets
- **AND** it does not say the report goes to a teammate or to a parent session

#### Scenario: The agent variant survives a restart

- **WHEN** spekterm restarts and that session is resumed
- **THEN** its introduction still contains the agent variant

#### Scenario: The agent variant is not longer

- **WHEN** the introduction of a session opened from an agent's handoff and of a session created by a handoff are
  composed for the same workspace
- **THEN** the first is not longer than the second
