# 教学展线双路验收档案

用合成观察单核对虚构展线能在什么时段演示。只复核离线资料。规则中的台位、通道、共同条件标识和刻度都是虚构数据。程序没有设备、供电或操作控制接口。

在 Node.js 22 上用 npm ci 安装锁定的 TypeScript 工具，npm run build 编译，npm test 运行单元及集成测试，npm run acceptance 验收两期档案和原件，npm run accept:visits 验收双路参观排期、退订释放与对账文件字节不变。编译后用 npm run desk -- 操作名。合成原件可由 tests/example.ts 生成。

## 报送

原件清单的 sources 列表内有 label 与 file。文件路径相对清单所在目录，标签必须唯一。原件为 UTF-8，物理记录以 LF 或 CRLF 结尾。字段以竖线分隔。字段内部的反斜杠、竖线、换行、回车、制表符用反斜杠转义，顺序见 wire/notation.ts。任意读块边界都不会改变原件字节摘要。单行上限 24576 字节，单原件不超过 32 MiB。

一册首行有 BEGIN、协议版号 1、出具方、册号和收件分钟。末行有 END、正文行数及摘要。将各正文行包括换行的二进制 SHA-256 顺次拼接，再算 SHA-256 得到末行的十六进制摘要。在同份文件可先后接入多册，损坏的册不可办理，相邻有效册独立处置。同一出具方同册号的完全等同副本只使用一册。不同内容均保留为竞争，不能依据文件到达顺序认作其中一册。

- TRIAL 后有单据号、修订号、台位、通道、起止刻度、pass 或 fail，以及说明。
- CHECK 后有单据号、修订号、台位、观察单号、观察单修订号、accept 或 reject，以及目标观察单整行 SHA-256。
- CANCEL 后有单据号、修订号、台位、对象类型 trial 或 review，以及撤回说明。

规则有 event、requiredDuration、stations 和 publishers。台位配置 id、label、channels。通道配置 id、household 和 observer，household 表示需一起失效的共同条件。每个出具方配置 id、role、team、stations。role 只接受 observer 或 reviewer。收件分钟与演练覆盖刻度互不混用。窗口含起点与不含终点。修订从 1 按连续编号接收，原出具方保有修订权，同分钟的不同原件不竞选胜者。检查人必须属于与观察方不同的队且有台位权限，引用必须指到当时有效的准确行。有效拒绝阻止同一观察单发证。

台位拥有两个同时覆盖的合格通道，且共同条件和观察队分别不同，才构成有效证据。全线有效窗口是各台位有效窗口的交集。短于要求的窗口可在预览确认，不能签发。可签时选择最长的一段，并列取更早起点。公开报告只覆盖所选时段的原件引用。

## 运行指令

多数操作需提供 --manifest、--policy、--start、--end、--cutoff。--width 可选，默认 65536 字节。

| 操作 | 查询内容 |
| --- | --- |
| preview | 公共有效时段、不能签发的时段、来源、缺失台位。 |
| station | 用 --station 查看某台位的有效记录、接班及尚未匹配的检查。 |
| trace | 用 --station、--ref 查目标观察单的全版本和被采用区间。 |
| reserves | 看有几组独立搭配，以及失去哪一路会使对应时段没有搭配。 |
| queue | 看等有效检查的观察单，可用 --reviewer 限定检查人。 |
| receipt | 用 --publisher 查看出具方自己的手册状态及观察、检查或更正。 |
| calendar | --applications 指向参观请求 JSON（裸数组）。按数组交接次序逐项安排，每项有 id、start、end、duration、stations。除台位外，还为每个台位选定覆盖整段课时的两路独立通道（共同条件不同、观察队不同），并把观察队作为同一刻度只能接待一场的资源；后到申请可改选另一组或另一个时段，已确认安排不回改。输出含 allocated、routes（lanes/households/observers/teams/trials）、groups、decline 冲突说明、usage 与 groupUsage。 |
| book | 在 calendar 规则上经办一批后来申请：需 --applications、--ledger、--name，--dir 可选。台账记录全部批次与承诺；台账中已释放的退订不再占位，已开始的退订只留取消记录。每个确认班级在 --dir 下写 `<visit>.receipt.json` 对账档案（原子且绝不覆盖），台账原子更新。 |
| withdraw / cancel | 用 --ledger、--visit、--reason、--now 退订一场申请。--now 早于课时起点为未到场，释放该场全部台位与观察队（mode=released）；已开始则只登记原由（mode=recorded），不释放占用。 |
| ledger-audit | 用 --ledger 核对退订释放与后来批次对台位、观察队的新用途复用。 |
| reconcile | 用 --applications、--name、--out 把整批排期写成带校验和的参观对账档案，输出文件不覆盖。 |
| visit-verify | 只需 --manifest 与 --archive，从原件复算单班对账或整批对账档案并核对引用字节范围；一致退出 0，复算不一致或引用不存在退出 3。 |
| continuity | 查看接力边界和所选时段内的完整连续证据。 |
| table | 逐台位和通道查看总时长、有效时长和实际采用时长。 |
| issue | --name、--out 指定档案编号和新档路径。 |
| verify | 只需 --manifest 与 --archive，从原件复算指定档案。 |
| original | 同 verify，另用 --ref 指定原始观察或检查单号，按字节范围查证。 |
| compare | 用 --prior 和 --archive 比对相同展线、相同观察范围和不同收件时点的档案。 |

常规成功退出 0。预览时资料没有可签窗口退出 2。复算不一致或引用不存在退出 3。输入及文件问题退出 1。输出文件不会覆盖。

## 参观双路排期与对账

参观请求的刻度与演练覆盖刻度共用同一整数刻度轴，半开区间 `[start,end)`；请求窗口先与报告窗口求交，`duration` 不得超过窗口长度。每场申请按交接次序贪心确认：候选起点由请求边界、合格观察的起止刻度、既有台位/观察队占用边界和台位有效窗口起点构成，按升序检查；在每个起点枚举每台位的全部合法两路搭配（通道按 id 排序，两路的 household 与 publisher.team 分别不同，且两路各有一条状态 eligible、整段覆盖课时的 TRIAL），再逐站深度组合，凡与先前已确认场次在时间上重叠的同一观察队分支立即剪枝；同一场多台位之间允许复用同一观察队（一个班级的多台位行程是同一场参观），冲突只发生在不同申请之间。同一最早起点取规范序最小的搭配；找不到可行起点时该场记为 declined，并在 `decline.conflicts` 中给出撞期的台位、观察队、先前场次与窗口或缺路原因。

`book` 的台账是可更新的经办状态（原子替换），而发给班级的 `<visit>.receipt.json` 与 `reconcile` 产物是带 `ordered` 规范化 JSON 与 SHA-256 校验和的不可变对账文件，经 `publish` 的临时文件加硬链接方式一次写成，已存在即失败。后续批次、退订和审计都不会改写已发出的对账文件；`visit-verify` 会重新打开校验和、把每条引用定位回原件的精确字节区间，并用当前原件重建证据视图，单班档案还会复核两路独立性、覆盖时长与帧摘要。退订事件保存在台账 `cancellations` 中：未到场退订把承诺置为 `released` 并从后续排期的占用中移除，`ledger-audit` 据此列出释放资源被后续批次复用的记录；已开始退订置为 `recorded`，仅附原因，占用保留。
