<div dir="rtl">

# PhaseHerd

**ارکستراتور چندایجنتی محلی، مقاوم و مستقل از Provider برای توسعه فازبندی‌شده نرم‌افزار روی [Herdr](https://herdr.dev)**

> **پروژه مستقل متن‌باز**: PhaseHerd هیچ وابستگی رسمی به Herdr، OpenAI، Google، Anthropic یا OpenCode ندارد.
>
> **لایسنس**: منتشرشده تحت **[The Unlicense](LICENSE)** (Public Domain — کاملاً آزاد برای استفاده، تغییر، توزیع و استفاده تجاری یا غیرتجاری بدون هیچ محدودیتی).

---

## نصب و اجرای سریع با یک دستور (Windows)

ترمینال را در **ریشه مخزن Git پروژه خودتان** باز کنید و یکی از دستورهای زیر را اجرا کنید. این دستور نسخه `v1.0.2` را دانلود و با `SHA256SUMS.txt` راستی‌آزمایی می‌کند، `phaseherd` را نصب می‌کند، `doctor` و `init` را اجرا می‌کند و با `-Launch` خودش **Herdr (با UTF-8)** و **PhaseHerd** را اجرا می‌کند.

### پیش‌نیازهای حداقلی
- **Node.js 24+** (برای `node:sqlite` داخلی)
- **Git** (مخزن با حداقل یک commit مبنا)
- **[Herdr](https://herdr.dev)** نصب‌شده روی `PATH`
- **[OpenCode](https://opencode.ai)** (برای Workerهای مدل رایگان)
- **حداقل یکی از Providerهای اصلی**: `Codex CLI` یا `Antigravity CLI` یا `Claude Code`

*(نیازی به نصب همه Providerها، اکانت دوم Codex، دسترسی ادمین یا `gh` CLI نیست.)*

### در PowerShell
```powershell
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $v="1.0.2"; $f="$env:TEMP\phaseherd-install.ps1"; Invoke-WebRequest "https://github.com/MohamadHoseinSabour/phaseHerd/releases/download/v$v/install.ps1" -OutFile $f -UseBasicParsing; powershell -ExecutionPolicy Bypass -File $f -Version $v -Launch
```

### در CMD
```cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $v='1.0.2'; $f=Join-Path $env:TEMP 'phaseherd-install.ps1'; Invoke-WebRequest ('https://github.com/MohamadHoseinSabour/phaseHerd/releases/download/v'+$v+'/install.ps1') -OutFile $f -UseBasicParsing; & $f -Version $v -Launch"
```

> اگر فقط می‌خواهید نصب و پیکربندی شود و فعلاً اجرا نشود، `-Launch` را حذف کنید. پس از نصب، هر بار فقط کافی است در ریشه پروژه اجرا کنید:
> ```powershell
> phaseherd launch
> ```
> این دستور خودش اگر Herdr باز نباشد، آن را با کدگذاری UTF-8 (و در صورت نصب بودن **Windows Terminal**) باز می‌کند، منتظر اتصال می‌ماند و کنترل‌کننده PhaseHerd را اجرا می‌کند.
>
> *(برای نصب آفلاین از کلون محلی یا فایل‌های منتشرشده: `npm run package` و سپس `-ArchivePath dist/phaseherd-1.0.2.zip -ChecksumsPath dist/SHA256SUMS.txt` را به `install/install.ps1` بدهید. برای ارتقا از `v1.0.0`/`v1.0.1` کافی است کنترلر را متوقف کنید، نصب‌کننده `v1.0.2` را با `-SkipInit -SkipDoctor` اجرا کنید و سپس در ریشه پروژه `phaseherd resume` بزنید. اگر اجرای قبلی در `COMPLETE / NOT APPROVED` متوقف شده است، با `phaseherd recover reopen-phase <phase-id>` فاز را بازگشایی کرده و سپس `phaseherd resume` بزنید.)*

---

## ورکفلوی PhaseHerd

نمودار زیر کل چرخه همکاری ایجنت‌ها و کنترل‌کننده قطعی را نشان می‌دهد:

</div>

```mermaid
flowchart TD
    U([User]) --> L1["INTRO — Tech Lead<br/>Record request.json & architecture"]
    L1 -->|"Lead Idle Guard (esc)"| C["Deterministic Controller<br/>SQLite WAL + Quota Guard (5% / >8%) + Account Locks"]
    C --> S1["ROADMAP — Strategist<br/>Small reviewable phases"]
    S1 --> S2["PLAN — Strategist<br/>workerCount (1..6) + DAG + file scope"]
    S2 --> W["WORK — OpenCode Free Workers<br/>Isolated Git worktrees (TUI or headless --variant)"]
    W -->|"Verify author, trailers & scope"| M["Deterministic --no-ff Merge<br/>+ Incremental Code Memory"]
    M --> RP["REVIEW_PREP<br/>Duplicate candidates + Diff slices"]
    RP --> RS["REVIEW_SLICES (if large)<br/>Independent Reviewer"]
    RS --> RV["REVIEW — Independent Reviewer<br/>Exact SHA + Tests + Dispositions"]
    RV -->|"CHANGES_REQUIRED (<=2 scoped findings)"| FF["Fast Fix Task<br/>(skip Strategist PLAN)"]
    FF --> W
    RV -->|"CHANGES_REQUIRED (broad)"| S2
    RV -->|"APPROVED"| PV["PHASE_VERIFY<br/>phaseChecks + Git tag + SQLite backup"]
    PV -->|"Next phase"| S2
    PV -->|"All phases done"| FV["FINAL_VERIFY<br/>User verificationCommands"]
    FV --> F["FINAL — Tech Lead<br/>final-report.html (no push/merge)"]
    F --> DONE([COMPLETE])

    W -.->|"1st clean idle (no report)"| DR["Deterministic Retry<br/>(0 Supervisor tokens)"]
    DR -.-> W
    W -.->|"timeout / blocked / 2nd idle"| SUP["SUPERVISE — Event-Driven<br/>RETRY / WAIT / ESCALATE / MANUAL"]
    SUP -.->|"ESCALATE"| ESC["Strategist -> Tech Lead<br/>(read-only advice)"]
    W -.->|"manual operator approval"| ET["phaseherd recover escalate-task<br/>(keep worktree & commits)"]
```

<div dir="rtl">

---

## PhaseHerd چیکار می‌کند و چطور کار می‌کند؟

به‌جای اینکه یک ایجنت گران‌قیمت همزمان هم کدنویسی کند، هم منتظر بماند، هم مرور کند و سهمیه را بسوزاند، PhaseHerd توسعه را به **نقش‌های تخصصی جداگانه** با یک **کنترل‌کننده قطعی محلی (Node.js 24+ بدون هیچ وابستگی خارجی)** می‌سپارد:

1. **شروع (`INTRO`)**: فقط `Tech Lead` با شما صحبت می‌کند، هدف و معیارهای پذیرش را در `request.json` ثبت می‌کند و بلافاصله `idle` می‌شود.
2. **فازبندی و DAG (`ROADMAP` / `PLAN`)**: `Strategist` پروژه را به فازهای کوچک تقسیم می‌کند و برای هر فاز تعداد بهینه `Worker` (۱ تا ۶)، وابستگی‌ها (DAG) و `scope` دقیق فایل‌ها را تعیین می‌کند.
3. **اجرای ایزوله (`WORK`)**: `Worker`های رایگان OpenCode روی **Git Worktreeهای جدا** همزمان روی فایل‌های غیرمتداخل کار می‌کنند. کنترل‌کننده قبل از merge معمولی (`--no-ff`)، author، Git trailers، شاخه، scope و تمیزی worktree را بررسی می‌کند.
4. **بازبینی مستقل (`REVIEW_PREP` / `REVIEW_SLICES` / `REVIEW`)**: یک نشست مستقل روی **SHA دقیق** کل diff فاز (یا sliceهای کوچک‌تر در تغییرات بزرگ)، تست‌ها و موارد تکراری حافظه کد را بررسی می‌کند.
5. **گیت و Checkpoint (`PHASE_VERIFY`)**: تا فاز فعلی تأیید نشود، تگ محلی نخورد و backup سالم SQLite ساخته نشود، فاز بعدی شروع نمی‌شود.
6. **تأیید نهایی (`FINAL_VERIFY` / `FINAL`)**: فقط دستورات تستی که شما صریحاً تعریف کرده‌اید اجرا می‌شوند (بدون shell) و گزارش نهایی HTML تولید می‌شود. هیچ `git push`، `reset --hard` یا merge به شاخه `main` خودکار انجام نمی‌شود.

---

## نقاط قوت و مزیتی که به کاربر می‌دهد

| مزیت | چطور به‌دست می‌آید (واقعی و قابل بررسی) |
|---|---|
| **کاهش اتلاف سهمیه/توکن مدل‌های گران** | `Lead Idle Guard` اجازه نمی‌دهد `Tech Lead` در حالت انتظار کار کند؛ صف‌بندی، polling، بررسی dependency و اولین retry تمیز بدون مصرف LLM انجام می‌شوند؛ `Supervisor` فقط روی رویداد خطا بیدار می‌شود؛ polling سهمیه اکانت‌های مشترک تکراری نیست. |
| **صرفه‌جویی در زمان توسعه** | کارهای مستقل به‌صورت موازی روی Worktreeهای جدا اجرا می‌شوند؛ مسیر **Fast Fix** اصلاحات کوچک (۱ تا ۲ finding با scope مشخص) را بدون برگشت به Strategist انجام می‌دهد؛ **Index افزایشی** حافظه کد فقط فایل‌های تغییریافته را دوباره بررسی می‌کند. |
| **کیفیت بالاتر و کد تمیزتر** | هر فاز یک گیت بازبینی مستقل روی SHA دقیق دارد، موارد تکراری توسط `codeMemory` علامت‌گذاری می‌شوند و تا رفع findings اجازه ورود به فاز بعد صادر نمی‌شود. |
| **هزینه کمتر برای Workerها** | Workerها فقط با مدل‌های **صراحتاً رایگان OpenCode** (راستی‌آزمایی‌شده از `opencode models opencode --verbose`) اجرا می‌شوند؛ fallback پولی خودکار وجود ندارد و حالت اختیاری `mode: "headless"` امکان استفاده از `opencode run --variant` را فراهم می‌کند. |
| **پایداری و بازیابی بعد از کرش/قطع برق** | تمام وضعیت‌ها با `SQLite WAL` و `intent` پیش از عمل ذخیره می‌شوند؛ کرش وسط `dispatch` یا `merge` باعث کار تکراری نمی‌شود و کار موجود روی retry/escalation حفظ می‌شود. |
| **اجرای موازی پروژه‌های مستقل** | قفل‌گذاری بر اساس `accountKey` انجام می‌شود: پروژه‌هایی که اکانت مشترک ندارند می‌توانند هم‌زمان اجرا شوند، در حالی که اکانت مشترک محافظت می‌شود. |
| **امنیت و کنترل کامل کاربر** | هیچ توکنی خوانده/ذخیره نمی‌شود؛ داشبورد فقط روی `127.0.0.1` با `X-Local-Token` روی `/state` و `/control` بالا می‌آید؛ هیچ مجوزی خودکار approve نمی‌شود؛ و در پایان کاربر خودش درباره merge تصمیم می‌گیرد. |

> **یادداشت صادقانه درباره بهینه‌سازی توکن/زمان**: درصد صرفه‌جویی دقیق به اندازه پروژه، کیفیت مدل انتخابی و تعداد چرخه‌های Review بستگی دارد؛ PhaseHerd به‌جای وعده درصد ثابت، مکانیزم‌های ساختاری کاهش مصرف (صفر توکن در انتظار، Worker رایگان، Fast Fix، retry قطعی اول و قفل/پایش یکپارچه) را در سطح کنترل‌کننده تضمین می‌کند.

---

## وضعیت فارسی‌نویسی و RTL در Herdr

مشکل جداافتادن و چپ‌به‌راست شدن حروف فارسی در ترمینال‌های شبکه‌ای (مانند ConPTY در ویندوز) یک محدودیت شناخته‌شده است. PhaseHerd این موارد را صادقانه و خودکار مدیریت می‌کند:

1. **فعال‌سازی خودکار UTF-8**: هنگام اجرای `phaseherd launch` / `phaseherd start`، Herdr (در صورت نصب بودن در **Windows Terminal**) با `chcp 65001` باز می‌شود و متغیرهای `PYTHONUTF8=1`، `PYTHONIOENCODING=utf-8` و `LANG=en_US.UTF-8` به محیط نشست‌ها تزریق می‌شوند.
2. **بررسی واقعی قابلیت BiDi در نسخه نصب‌شده Herdr**: دستور `phaseherd doctor` با یک فایل کانفیگ موقت بررسی می‌کند آیا نسخه فعلی Herdr کلید `ui.pane_transforms = ["bidi"]` را می‌پذیرد یا نه (روی **Herdr 0.9.5** این کلید هنوز پشتیبانی نمی‌شود، بنابراین PhaseHerd کانفیگ شما را خراب نمی‌کند).
3. **بهترین تجربه خواندن فارسی**: برای نمایش کاملاً متصل و راست‌به‌چپ فارسی، در `.phaseherd/config.json` مقدار `"reportLanguage": "fa"` بگذارید تا **`phaseherd dashboard`** و **`final-report.html`** به‌صورت کاملاً RTL و صحیح در مرورگر رندر شوند. در داخل paneهای Herdr توصیه می‌شود پرامپت‌های فنی را انگلیسی بنویسید و از فونت دارای گلیف فارسی (مثل *Vazirmatn* در Windows Terminal) استفاده کنید.

---

## جدول سازگاری Providerها

| Provider | نقش‌های مجاز | کنترل `effort` | لیست مدل | تله‌متری سهمیه |
|---|---|---|---|---|
| **OpenAI Codex CLI** | اصلی | `low`, `medium`, `high` | پیش‌فرض CLI یا دستی | درصد واقعی (`app-server`) |
| **Google Antigravity CLI** | اصلی | `none`..`max` | بله (`agy models`) | درصد واقعی (`agy usage --json`) |
| **Anthropic Claude Code** | اصلی | `low`..`max` | alias / ID دستی | نامشخص (سیاست `conservative`) |
| **OpenCode** | فقط Worker | `headless`: `--variant` واقعی / `tui`: `provider-default` | بله (`--verbose` رایگان) | سیاست مدل رایگان (بدون درصد اکانت) |

---

## Presetهای آماده

- `recommended`: چینش چند-Provider پیشنهادی (Codex دو پروفایل برای Lead و Reviewer، Antigravity برای Strategist و Supervisor، OpenCode رایگان برای Workers)
- `codex-opencode`: فقط یک اکانت Codex (نشست‌های جداگانه برای هر نقش) + OpenCode
- `antigravity-opencode`: فقط یک اکانت Antigravity + OpenCode
- `claude-opencode`: فقط یک اکانت Claude Code (`conservative`) + OpenCode
- `custom`: انتخاب دلخواه Provider، پروفایل، مدل و effort برای هر نقش

نمونه فایل‌ها در پوشه [examples/](examples/) قرار دارند.

---

## دستورات اصلی CLI

| دستور | توضیح |
|---|---|
| `phaseherd launch` | آماده‌سازی (در صورت نیاز) + اجرای خودکار Herdr با UTF-8 + شروع PhaseHerd |
| `phaseherd doctor [--json]` | بررسی کامل OS، Node 24+، Git، Herdr، BiDi، Providerها، auth و مدل‌های رایگان |
| `phaseherd init` | ساخت پیکربندی پروژه در `.phaseherd/config.json` |
| `phaseherd configure` | تنظیم تعاملی، `--preset`، `--config`، `--export`، `--import` و `--import-v3` |
| `phaseherd start [--check\|--new]` | پیش‌بررسی بدون ساخت workspace یا شروع کنترل‌کننده |
| `phaseherd status` | نمایش وضعیت مرحله، فاز، سهمیه، jobها و صف دستورات |
| `phaseherd pause` / `resume` | توقف نرم / ادامه کار |
| `phaseherd retry <job-id>` | تلاش مجدد هدفمند روی تسک idle بدون پاک کردن کار قبلی |
| `phaseherd recover escalate-task <job-id>` | ارتقای دستی یک تسک به Primary Provider با حفظ worktree (برای خطاهای غیراسکوپی) |
| `phaseherd recover replan-task <job-id>` | بازبرنامه‌ریزی امن وظایف ناتمام روی تضاد scope یا وابستگی با حفظ کارهای ادغام‌شده و branchها |
| `phaseherd recover rebind\|verify-retry\|lead-consult` | بازیابی نشست، تکرار تست یا پنجره مشورت با Tech Lead |
| `phaseherd dashboard` | اجرای داشبورد محلی (`127.0.0.1`) |
| `phaseherd update` / `uninstall` | نمایش برنامه ارتقای امن / حذف امن متادیتا (کد کاربر هرگز حذف نمی‌شود) |

---

## محدودیت‌های واقعی

- `ui.pane_transforms = ["bidi"]` در `Herdr 0.9.5` پشتیبانی نمی‌شود؛ شکل‌دهی کامل فارسی در paneها وابسته به نسخه آینده Herdr یا ترمینال میزبان است.
- حالت TUI در OpenCode پرچم `--variant` را معرفی نمی‌کند (برای variantهای مدل رایگان از `mode: "headless"` استفاده کنید).
- Claude Code درصد سهمیه ارائه نمی‌دهد (`conservative` لازم است).
- بررسی scope و trailer بعد از commit جایگزین sandbox سطح سیستم‌عامل نیست.
- `install/install.sh` روی Linux/macOS در CI تعریف شده ولی primary platform فعلاً Windows PowerShell است.
- Trailerهای commit بیانگر مدل/effort *پیکربندی‌شده* هستند، نه گواهی رمزنگاری‌شده سمت ارائه‌دهنده.

---

## مستندات تکمیلی

- [معماری و چرخه اجرا](docs/architecture.md)
- [آداپتورها و Providerها](docs/providers.md)
- [پیکربندی و Presetها](docs/configuration.md)
- [بازیابی و عیب‌یابی](docs/recovery.md)
- [مدل امنیتی](docs/security.md)
- [مشارکت در پروژه](CONTRIBUTING.md)
- [تاریخچه تغییرات](CHANGELOG.md)

</div>
