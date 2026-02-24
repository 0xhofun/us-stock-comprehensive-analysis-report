# US Stock Comprehensive Analysis Report

美股综合分析与高Beta重仓决策工具（机构级报告 + 高频投资流程）

> 交付口径：最终提交/分享的是 `PDF` 报告；`Markdown` 是中间产物（用于结构化生成与二次渲染）。

## 功能特性

该工具实现了以下模型与工作流：

| 命令 | 模型 | 描述 |
|------|------|------|
| `fcf` | 自由现金流分析 | FCF计算、利润率分析、5年预测 |
| `dcf` | DCF估值模型 | 现金流折现、WACC计算、敏感性分析 |
| `lbo` | 杠杆收购模型 | IRR/MOIC计算、债务结构、退出分析 |
| `comps` | 可比公司分析 | Trading multiples、估值区间 |
| `precedent` | 先例交易分析 | 控制权溢价、交易倍数 |
| `ipo` | IPO估值与定价 | 发行结构、定价区间、首日涨幅预期 |
| `credit` | 信用分析 | 债务容量、契约测试、定价网格 |
| `sotp` | 部分之和估值 | 分部估值、情景分析 |
| `operating` | 运营模型 | 单位经济学、LTV/CAC、盈亏平衡 |
| `sensitivity` | 敏感性分析 | 龙卷风图、情景分析 |
| `ma` | M&A增益/稀释 | EPS影响、协同效应、信用影响 |
| `ic-memo` | 投资委员会备忘录 | 完整IC文档生成 |
| `3s` | 三报表模型 | 利润表/资产负债表/现金流量表 |
| `high-beta` | 高Beta重仓决策分析 | 波动/回撤/现金流/杠杆/情景/仓位纪律 |
| `beta-watchlist` | 高Beta批量巡检 | 批量评分排序，支持日常扫描 |

## 安装

```bash
nvm use || nvm install 20
npm install
npm run build
npm link  # 全局安装 evm 命令
```

## 运行环境要求

- Node.js `>=20`（推荐 `v22`，见 `.nvmrc`）
- 若你本机默认 Node 版本较低，先执行：

```bash
nvm use
```

## 使用方法

### 快速开始 - 智能估值脚本 (推荐)

```bash
# 运行智能估值脚本（自动检测行业）
./smart-valuate.sh PLTR

# 手动指定行业类型
./smart-valuate.sh NVDA tech
./smart-valuate.sh JPM bank
```

**支持的行业类型：**
| 行业 | 说明 | 估值组合 |
|------|------|----------|
| `saas` | SaaS/软件 | FCF + 运营 + DCF + Comps + 敏感性分析 |
| `tech` | 科技/AI/芯片 | FCF + DCF(高成长) + Comps + 敏感性 + LBO |
| `bank` | 银行/金融 | Comps(P/B) + 信用分析 + 三报表 |
| `auto` | 汽车/电动车 | FCF + DCF + Comps + LBO + 敏感性 |
| `reit` | 房地产 | SOTP + Comps + 信用分析 |
| `consumer` | 消费/零售 | FCF + DCF(稳定) + Comps |
| `energy` | 能源/石油 | Comps + DCF(周期) + 敏感性 |
| `conglomerate` | 多元化集团 | SOTP + DCF + Comps |

### 单独使用各估值模型

```bash
# 自由现金流分析
evm fcf AAPL

# DCF估值
evm dcf TSLA --wacc 0.10 --terminal 0.025

# LBO分析
evm lbo AMZN --premium 0.30 --exit 12

# 可比公司分析
evm comps MSFT

# M&A分析
evm ma AAPL TSLA --premium 0.25

# 高Beta重仓决策分析
evm high-beta NVDA --position-limit 12 --max-drawdown 30

# 生成报告源文件（Markdown 中间产物）
evm high-beta TSLA --out reports/TSLA-high-beta.source.md

# 使用浏览器排版引擎生成最终 PDF（推荐）
python3 scripts/render_browser_pdf.py \
  reports/TSLA-high-beta.source.md \
  reports/TSLA-high-beta.pdf

# 按 ORCL 同款框架生成（可注入关键客户合同参数）
evm high-beta ORCL \
  --key-client OpenAI \
  --contract-years 5 \
  --contract-total-b 300 \
  --contract-annual-b 60 \
  --out reports/ORCL-heavy-position-report.source.md

python3 scripts/render_browser_pdf.py \
  reports/ORCL-heavy-position-report.source.md \
  reports/ORCL-heavy-position-report.pdf

# 备用：机构风格渲染器（ReportLab）
python3 scripts/render_institutional_pdf.py \
  reports/ORCL-heavy-position-report.source.md \
  reports/ORCL-heavy-position-report.institutional.pdf

# 高Beta watchlist 每日巡检
evm beta-watchlist --config config/high-beta-watchlist.example.json --top 8

# 获取帮助
evm --help
evm dcf --help
```

### 面向高Beta投资者的常用流程

1. 每日扫描：
```bash
evm beta-watchlist --config config/high-beta-watchlist.example.json --top 8
```
2. 对候选标的生成源报告：
```bash
evm high-beta NVDA --position-limit 12 --max-drawdown 30 --out reports/NVDA-high-beta.source.md
```
3. 渲染最终 PDF（用于归档/分享/提交）：
```bash
python3 scripts/render_browser_pdf.py reports/NVDA-high-beta.source.md reports/NVDA-high-beta.pdf
```
4. 结合 `docs/high-beta-playbook.md` 执行仓位与风控纪律。

## 输出格式

高Beta报告采用两阶段输出：

1. `evm high-beta ... --out *.source.md` 生成结构化源稿（Markdown）
2. 使用渲染器生成最终交付 PDF

渲染器：
- `scripts/render_browser_pdf.py`（推荐）：
  - 浏览器排版引擎
  - 支持彩色高亮色块与更强版面控制
- `scripts/render_institutional_pdf.py`（备用）：
  - ReportLab机构风格排版

最终 PDF 包含：
- 财务数据表格
- 关键指标与结论高亮
- 颜色编码的上涨/下跌空间
- 敏感性分析矩阵

## 技术栈

- TypeScript
- Node.js
- Commander.js (CLI框架)
- SEC EDGAR API + Yahoo Chart + Stooq (数据获取)

## 数据源说明

本工具默认使用真实公开数据源：

- ✅ **财务报表主源**：SEC EDGAR (`company_tickers.json` + `companyfacts`)
- ✅ **价格主源**：Yahoo Chart endpoint
- ✅ **价格回退**：Stooq CSV（日线）

数据策略：
- 不再生成或注入 demo/估算财务报表数据。
- 若无法获取完整真实财报（利润表/现金流量表/资产负债表任一缺失），命令会直接报错并终止。
- 高Beta模块继续用 `SPY` 历史收益协方差法计算实测 Beta。
- 当前财报主源依赖 SEC，优先支持美股/在美披露主体；非 SEC 覆盖标的会直接返回错误。

可选环境变量：
- `SEC_USER_AGENT`：用于 SEC 请求头（建议带联系方式，如 `your-app/1.0 your@email.com`）。

## 免责声明

本工具仅供教育和研究目的使用，不构成投资建议。数据来源于 SEC / Yahoo / Stooq 等公开渠道，可能存在延迟或不准确。投资有风险，决策需谨慎。

## License

MIT

test
