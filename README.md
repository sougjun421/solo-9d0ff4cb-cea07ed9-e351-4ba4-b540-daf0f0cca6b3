# 交换机相机帧提前转发演练台（Flask）

给网管的一个浏览器演练页：录入**两条入线 + 一条出线**的速率、**共享缓冲槽数**，
以及两个入口各自每帧的**首字节到达时刻、字节数、CRC 是否正确**，对同一批帧同时
推演两种转发方式——

- **边收边发（直通 / cut-through）**：14 字节帧头收齐即可排队开传；
- **收齐再发（存储转发 / store-and-forward）**：整帧收齐（CRC 已知）后才开传。

页面逐帧给出**发送起止、出口占线时长、送达结果、丢弃原因**，并配 SVG 时序图、
槽位占用曲线和两模式对比要点，用来直观回答：

> 交换机提前转发相机帧时，坏帧会占线多久？哪些好帧会被缓冲挤掉？

## 快速开始（Docker Compose，推荐）

```bash
docker compose up --build
# 浏览器打开 http://localhost:5000
```

打开页面后会**自动载入内置样例并立即跑一遍**，可直接看结果；改参数/帧后点
「运行演练：两种模式同批对比」即可。停止：`docker compose down`。

> 容器内用 gunicorn 运行 `app:app`（见 `Dockerfile`），健康检查地址
> `http://localhost:5000/api/health`。

## 本地直接运行（无 Docker）

需要 Python 3.10+：

```bash
pip install -r requirements.txt
python app.py                 # 或 gunicorn --bind 0.0.0.0:5000 app:app
# 打开 http://127.0.0.1:5000
```

仅运行仿真核心不需要任何第三方依赖（`simcore.py` 纯标准库，时间用 `Fraction`
精确运算）。

## 页面怎么用

1. 填三条链路速率（Mbps，可小数）、共享槽数（每帧占 1 槽）、槽满策略：
   - **丢新帧（尾丢弃）**：槽满时新到帧直接丢；
   - **抢占旧帧**：槽满时丢掉「首字节到达最早且尚未开传」的旧帧来接新帧；
     若在槽帧全部已开传，则仍丢新帧。
2. **长记录文件导入（网管排查缓冲丢帧）**：第 2 步「选择相机帧记录 JSON 文件」
   支持点选或拖入与 `POST /api/simulate` **完全相同请求格式**的 JSON
   （`rates` / `slots` / `policy` / `frames`，可带 `name`/`description` 等额外字段），
   单批最多 **20,000 帧**；选文件后横幅显示帧数/速率/槽数/策略，点
   「用所选文件运行两种模式」即同批跑 `cut` 与 `saf`。仓库 `batches/` 自带两个
   2 万帧核验批次（持续抢占、稀疏到达，由 `scripts/generate_batches.py` 生成，
   已随镜像 `COPY . .` 进容器）。
   - 文件 JSON 非法、结构缺字段、超 2 万帧或服务端校验（如同口接收重叠）失败时，
     页面只弹错误，**不清空、不隐藏上一批成功结果**，可继续查看上一批的 KPI、
     时序图与明细分页。
3. 也可以在入口 A / B 两张表里逐行手填帧（到达时刻、帧长、CRC），可增删行；
   同口帧的接收时段不得重叠，提交时会校验并给出冲突帧说明。表单运行即原演练页
   流程，13 帧样例的逐帧 SVG 时序图照常可看。
4. 运行后：
   - 顶部两张 KPI 卡并排对比两模式（送达好帧 / 坏帧上线接收端丢弃 / 坏帧未发
     即弃 / 缓冲压力丢帧 / 坏帧出口累计占线 / 好帧被挤掉清单 / 峰值槽位等），
     并显示本次结果来源徽章（文件文件名 / 表单）；
   - 「本批对比要点」自动生成结论；
   - Tab 切换两种模式，查看**槽位占用阶梯曲线**和**逐帧明细**
     （发送起止、占线、开传延迟、结果徽章、丢弃原因）；
   - **逐帧明细分页**：默认每页 100 行，可选 50/100/200/500，支持首页/上一页/
     下一页/末页与页码跳转，两种模式各自记忆页码；
   - 帧数 ≤ 500 时渲染原来的**逐帧收发时序 SVG**（入线细条 + 14 字节帧头刻度 +
     出口粗条 + 丢弃 ✕，悬停看精确时刻与原因）；帧数 > 500 时自动改为
     **大批次概览时序图**：入线接收按入口、出口发送按结局、丢弃点按结局合并为
     少量 SVG 路径（2 万帧也只有个位数 path、上千矩形子路径），单帧信息以分页
     明细表为准。
5. 「载入样例批次」随时恢复内置 13 帧样例并立即重跑。

## 仿真口径（与需求逐条对应）

- 以**首字节到达**计时；帧头固定 **14 字节**，帧头收齐时刻 = 到达 + 14×8 ÷ 入口速率。
- 帧接收时长 = 帧长 × 8 ÷ 入口速率；同口帧接收区间互不重叠（输入校验）。
- 出口为单服务器、**非抢占**，按各帧「可发时刻」先后逐帧转发
  （直通=帧头收齐顺序；存储转发=整帧收齐顺序）；一旦开传就按**出口线速把整帧
  连续发完**，时长 = 帧长 × 8 ÷ 出口速率，不建模欠载/暂停。
- **CRC 收齐才知道**：坏帧未开传 → 收齐事件中立即丢弃并释槽；坏帧已开传 →
  不中断，占满出口发送时长，发完标记「坏帧已发完·接收端丢弃」。若出口比入口
  快、发送先于整帧收齐完成，CRC 结论在收齐事件后补盖。
- 每帧自首字节到达起占 **1 个共享槽**，丢弃或出口发完才释放；同一时刻的事件
  按「发完释放 → CRC 判定/丢弃 → 调度开传 → 新帧到达准入」的相位处理，因此
  **同刻新帧可以使用刚腾出的槽**。
- 事件驱动 + 精确分数时间，同刻先后确定、可复现。

## 大批次性能与选帧索引（2 万帧）

旧实现的出口调度 `pump` 每次全量扫描全部帧、抢占选 victim 全量扫描在槽集合，
最坏 O(n²)，无法承载 2 万帧长记录。现实现**保留同一事件主循环、同刻相位
（发完释放 → CRC 判定/丢弃 → 调度开传 → 新帧到达准入）与完全相同的 tie-break
键**，只把两处选帧换成带 `fid` 位置索引的最小堆（`simcore.IndexedMinHeap`）：

- `ready_heap`（出口选帧）：键 `(可发时刻, t0, 入口, 行号, 输入序)`，与旧
  `min(candidates, key=(ready_time, t0, port, row))` 同序；帧到达可发时刻
  （直通=帧头收齐事件；存储转发=整帧收齐且 CRC 好）入堆，开传即 `pop_min`；
- `evict_heap`（抢占选帧）：键 `(t0, 入口, 行号, 输入序)`，与旧
  `min(occupied, key=(t0, port, row))` 同序；准入即入堆，**开传瞬间立即摘除**
  （已开传帧不能被抢占），被抢占/判坏/释放时幂等 `discard`（按位置上滤/下滤）。

每帧在每个索引中至多一条记录，`push/pop_min/discard` 均 O(log k)，选帧总开销
**O(n log n)**；索引只保留当前仍有资格的帧，额外空间 **O(当前占槽帧数)**
（`summary.index_peak_ready / index_peak_evict` 与 `sim["index_peak"]` 记录历史
峰值）。堆键中的 Fraction 时刻按本批所有时刻分母的最小公倍数换成**精确整数
刻度**（`t·D`，单调单射，排序/同刻判定与 Fraction 键逐值等价），把堆比较的
Fraction 交叉相乘降为 int 比较；Frame 上的时刻仍是 `Fraction`，序列化口径不变。

正确性不靠“看起来差不多”：`scripts/diff_engines.py` 把改动前的引擎逐字快照
`scripts/legacy_simcore.py` 作为 oracle，在 70 组随机合法批次 + 定向边界 +
`--medium` 中批（n≤1600 持续抢占/稀疏/随机）上对两种模式做 **Frame 级 Fraction
字段与 occupancy 精确序列 + 序列化结果** 对拍，共 156 项检查全部一致；
`scripts/bench_stress.py --legacy` 还对两个 2 万帧批次做了全量对拍
（结果见下）。

## 代码结构

```
app.py                       Flask 路由：/、/api/health、/api/sample、/api/simulate
simcore.py                   仿真引擎（解析校验 + 离散事件 + 索引选帧 + 汇总序列化，零第三方依赖）
sample_data.json             内置样例（双 100M 入线 / 100M 出线 / 4 槽 / 13 帧含 2 坏帧）
batches/                     两个 2 万帧核验批次（持续抢占 / 稀疏到达，generate_batches.py 生成）
templates/index.html         页面骨架（含批次文件导入卡、分页容器、来源徽章）
static/styles.css            样式（响应式，无外部字体/CDN；含文件拖放区与分页器样式）
static/app.js                帧表录入、文件导入、API 调用、KPI、SVG 甘特/概览/槽位图、分页明细
tests/test_sim.py            15 个引擎语义单测（精确时序/CRC/槽位/抢占/校验/样例）
tests/test_api.py            5 个 Flask 接口测试
tests/test_index_engine.py   8 个新测试：索引堆语义、20k 上限、新旧引擎随机对拍、峰值有界
scripts/verify_scenarios.py  完工核验脚本：样例 + 快出口 + 坏帧占槽场景，14 条断言
scripts/legacy_simcore.py    改动前 simcore 的逐字快照，作为等价性 oracle（不参与运行）
scripts/diff_engines.py      新旧引擎对拍：随机/边界/中批 156 项精确一致性检查
scripts/generate_batches.py  生成 batches/ 下两个 2 万帧请求格式 JSON
scripts/bench_stress.py      20k 批次结果/不变量/耗时/候选峰值核验，--legacy 全量对拍，--scale 缩放表
scripts/jsdom_smoke.cjs      jsdom DOM 冒烟（文件流程/分页/概览图/失败保旧/表单时序图，25 断言）
Dockerfile / docker-compose.yml / requirements.txt / .dockerignore
```

## 自测与实测结果

```bash
# 核心引擎 + 索引/扩容/对拍单测（23 个，纯标准库，无需 flask）
python3 -m unittest tests.test_sim tests.test_index_engine -v
# 全部 28 个用例（含 tests/test_api.py，需要 flask；容器内已装 requirements）
python3 -m unittest discover -s tests -v
# 本机无 flask 时可用：PYTHONPATH=<安装了 flask 的目录> python3 -m unittest discover -s tests -v

# 场景核验（样例 / 快出口 / 坏帧占槽 / 抢占连锁），14/14 断言通过
python3 scripts/verify_scenarios.py

# 新旧引擎等价对拍（156 项检查；加 --medium 含 n≤1600 压力形状）
python3 scripts/diff_engines.py --medium

# 生成两个 2 万帧批次并核验结果/不变量/耗时/候选峰值
python3 scripts/generate_batches.py
python3 scripts/bench_stress.py            # 新引擎两批两模式 + 不变量
python3 scripts/bench_stress.py --legacy    # 追加旧算法 20k 全量对拍（旧稀疏批约 6 分钟）
python3 scripts/bench_stress.py --scale     # n=2k/5k/10k/20k 缩放计时

# 页面 DOM 冒烟（可选；先安装 jsdom，再）
NODE_PATH=<jsdom 的 node_modules> node scripts/jsdom_smoke.cjs   # JSDOM_SMOKE_PASS（25 断言）
node --check static/app.js
```

实测环境：容器沙箱内 Python 3.11（16 核 / 32 GB，单线程计时）、Flask 3.1.3、
gunicorn 23.0.0、Node 22 + jsdom 24.1.3。下列 2 万帧数字均来自**改动后带整数
刻度的索引引擎**（与 `bench_stress.py --legacy` 同一次运行；旧算法为快照
`scripts/legacy_simcore.py`）。

**两个 2 万帧核验批次**（文件在 `batches/`，即页面文件选择器可直接选的现有请求
格式 JSON）：

| 批次 | 配置 | 模式 | 结局计数（送达好/坏帧上线丢/坏帧未发弃/槽满丢新/抢占旧帧） | 峰值槽 | 候选峰值 ready/evict | 新引擎单模式耗时 | 旧算法耗时 / 加速比 |
|---|---|---|---|---|---|---|---|
| 持续抢占 | 入 100/100、出 **10 M**、4 槽、evict_old、20k（A/B 各 10k，全局每 0.07 ms 一帧） | cut | 1369 / **1**（占线 1.2 ms）/ 216 / 0 / **18414** | 4 | **3 / 3** | 2.65 s（≈7.5k 帧/s） | 8.78 s / 3.3× |
| 持续抢占 | 同上 | saf | 1795 / 0 / **217** / 0 / **17988** | 4 | **3 / 4** | 1.97 s（≈10.2k 帧/s） | 9.08 s / 4.6× |
| 稀疏到达 | 入 100/100、出 100 M、10000 槽、drop_new、20k（每口 10 ms 一帧，跨度约 100 s） | cut | 19844 / **156**（累计占线 8.3776 ms）/ 0 / 0 / 0 | **1** | **1 / 1** | 2.43 s（≈8.2k 帧/s） | **174.6 s / 71.9×** |
| 稀疏到达 | 同上 | saf | 19844 / 0 / **156** / 0 / 0 | **1** | **1 / 1** | 2.34 s（≈8.5k 帧/s） | **172.9 s / 73.9×** |

大批次核对结论：

- **结果与旧算法逐值一致**：四个「批次×模式」组合的 Frame 级 Fraction 发送起止、
  CRC 结论、`victim_of` 抢占链、丢弃时刻与 40,001 点占槽序列、序列化汇总全部
  相等（脚本输出 `[PASS] 与旧算法 20k 全量逐帧/占槽/汇总完全一致`）；另有
  156 组随机/边界对拍、28 个 unittest、`verify_scenarios.py` 14/14 全部通过。
- **复杂度与空间**：`--scale` 计时近 O(n log n)（持续抢占 cut：n=2k/5k/10k/20k
  为 0.19/0.48/1.01/2.13 s，n 翻倍耗时约 ×2.1）；候选索引峰值不随 n 增长——
  持续抢占受 4 槽约束稳定在 3~4，稀疏到达始终为 1，印证「选帧索引额外空间随
  当前占槽帧数增长」。
- **安全不变量**（脚本逐条断言）：所有 evicted / bad_pre_drop / full_new 帧
  `tx_start is None`（被抢占或判坏丢弃后绝不开传）；已开传帧无一被抢占；
  出口 1370（持续）/ 20000（稀疏）个发送区间两两不重叠且时长精确等于
  `长度×8/出线速率`；抢占关系全部可追溯；占槽点全部落在 [0, slots]。
- **HTTP 实测**：用 Flask 与 Dockerfile 同款 gunicorn（2 sync worker）实跑，
  `POST /api/simulate` 直接收 `batches/*.json` 原文件：持续抢占 8.2 s 返回
  33.7 MB JSON、稀疏 9.6 s 返回 22.7 MB（含两模式全量逐帧行与占槽点；页面只
  渲染当前页 100 行与合并概览图）；坏 JSON / 同口重叠 / 20001 帧分别返回
  400 与可读中文错误；失败后再 POST 样例立即 200。
- **页面 DOM 冒烟**（jsdom 加载真实 `http://127.0.0.1:5000/` 与 `app.js`，
  fetch 对接真实 Flask）：初始样例自动渲染 13 行与逐帧甘特图；文件流程
  （sample / 300 帧 / 600 帧）来源徽章、100 行分页、翻页首帧 A1→A101→B51、
  每页 200 行切换、600 帧概览图（4 条合并 path 承载 1200 个矩形子路径）全部
  通过；服务端重叠 400 与客户端非法 JSON 后，上一批 600 帧结果/分页仍可见；
  表单重跑恢复 13 行与时序图——共 25 条断言 `JSDOM_SMOKE_PASS`；
  `node --check static/app.js` 通过；`docker-compose.yml` YAML 解析通过；
  Dockerfile 中的 gunicorn 命令已在本机用相同依赖实跑并通过
  `/api/health` 与仿真 POST。

以下为改动前样例场景的历史实测记录（新引擎对这些结果逐值保持一致）：

本机（Python 3.11 + Flask 3.1.3 + gunicorn 23）实际测得：

**内置样例**（A/B 各 100 Mbps、出口 100 Mbps、4 槽、尾丢弃，13 帧，坏帧 A2/B4）：

| 指标 | 边收边发（直通） | 收齐再发 |
|---|---|---|
| 好帧送达 | 9 | 9 |
| 坏帧上线后接收端丢弃 | **1（A2）**，出口累计占线 **0.12 ms**（0.24112→0.36112） | 0 |
| 坏帧未开传即丢 | 0 | **1（A2，0.25 ms 收齐即弃）** |
| 槽满丢新 | B4（坏）、B5、B6 | B4（坏）、B5、B6 |
| 好帧被挤掉 | **B5、B6** | **B5、B6** |
| 峰值槽位 | 4/4 | 4/4 |
| 好帧首字节→开传平均延迟 | 0.2048 ms | 0.2303 ms |

（B4 是坏帧，但它在 0.44 ms 到达时 4 槽已满、在 CRC 判定之前就被尾丢弃，所以
计入「槽满丢新」而非「坏帧收齐即弃」。）

**快出口场景**（入 100/100 Mbps、出 **1000 Mbps**、8 槽；坏帧 A2 1500B，
0.2 ms 到达）：直通下 A2 于帧头收齐 0.20112 ms 开传，**0.21312 ms 即发完，
占线仅 0.012 ms，早于整帧收齐 0.32 ms**；CRC 后知，仍记接收端丢弃。存储转发下
A2 在 0.32 ms 收齐时未开传即丢，出口占线 0。

**坏帧占槽场景**（入 100/100 Mbps、出仅 **10 Mbps**、2 槽、尾丢弃；坏帧 A1
1500B 于 0 ms 到达）：直通下 A1 于 0.00112 ms 开传，**连续占用出口与槽位
1.2 ms 直到 1.20112 ms 发完**（0.12 ms 时 CRC 已确认坏但不能中止）；其间到达的
好帧 A2（0.13 ms）、B2（0.20 ms）因 2 槽全满被丢；A3 恰在 1.20112 ms（A1
发完释槽同刻）到达，**立即复用刚腾出的槽**，排队到 B1 发完后于
2.40112→2.45232 ms 送达。同批次改「抢占旧帧」则出现槽位轮换连锁：A2 抢 B1、
B2 再抢 A2，最新帧 B2 最终占用出口。

另外用 jsdom 加载真实页面与 `app.js`、对接运行中的 Flask 做了 DOM 冒烟：样例
自动渲染 7+6 行输入、2 张 KPI 卡、甘特图/槽位 SVG、13 行明细，Tab 切换与策略
切换重跑均无控制台运行时错误（`JSDOM_SMOKE_PASS`）；`node --check static/app.js`
通过；`docker-compose.yml` YAML 解析通过；Dockerfile 中的 gunicorn 命令已在本机
实跑并通过 `/api/health` 与仿真 POST。

## 未完成 / 已知边界

- 本沙箱**没有 Docker CLI 与守护进程**（无 `docker` 可执行文件、无
  `/var/run/docker.sock`），因此未能在此处实际执行 `docker compose up --build`；
  已验证：`docker-compose.yml` YAML 可解析、服务/端口/健康检查完整，Dockerfile
  的构建步骤与启动命令（`gunicorn --bind 0.0.0.0:5000 --workers 2 --timeout 60
  app:app`）已在本机用 Python 3.11 + 相同版本 Flask/gunicorn 实跑，
  `/api/health`、样例 POST 与 300/20000 帧文件 POST 均 200。请在装有 Docker
  的网管机上执行一次 `docker compose up --build` 做最终环境确认。
- 沙箱无图形浏览器，前端只做了 jsdom DOM 级冒烟（`scripts/jsdom_smoke.cjs`，
  25 断言）与 `node --check` 语法检查，未做真实浏览器像素级截图核对（布局使用
  常规响应式 CSS，无外部资源）。
- 这是**调度/计时演练模型**，不是报文级协议仿真：未建模前导码、IFG、FCS、
  交换机内部总线/队列细化、直通欠载（按需求规定早发也按出口线速连续发完）、
  链路传播时延与重传；每帧固定占 1 槽（不按字节折算槽数）。
- 工具为单机无状态演练页，无登录/多用户/历史保存；帧数据靠页面手填、样例或
  JSON 文件，暂未提供 CSV 批量导入导出（接口本身是 JSON，可直接脚本调用
  `POST /api/simulate`，核验脚本即是范例）。
- 2 万帧×两模式的完整 JSON 响应约 23~34 MB（含两模式全量逐帧行与占槽点），
  页面已改为只渲染当前分页与合并概览图，但传输/解析仍是全量；若后续要支持
  更大批次或弱网，可再加服务端分页/字段裁剪（引擎与 API 已具备按模式取数的
  基础）。
