# بحث المصادر المفتوحة وأمن سلسلة الاعتماديات

**تاريخ البحث:** 2026-12-13
**الدور:** GitHub & Open Source Researcher + Dependency & Supply Chain Security
**المنهج:** قراءة الصفحات الرسمية فقط (توثيق Node.js، سجل npm عبر `npm view` للبيانات الوصفية فقط، deps.dev، OSV.dev، GitHub API، توثيق الموردين). لم أثبّت أي حزمة، ولم أستنسخ أي مستودع، ولم أشغّل أي كود منزَّل. التجربة الوحيدة كانت على Node v26.13.0 المثبّت أصلًا على الجهاز، بقاعدة بيانات `:memory:`.

**مفتاح الثقة:**
- ✅ = تحققت منه من مصدر رسمي أو أولي اليوم.
- ⚠️ = من مصدر ثانوي، أو جزئي، أو متضارب.
- ❓ = **لم أستطع التحقق منه**، ويجب اختباره أو مراجعته قبل الاعتماد عليه.

---

## ملخص تنفيذي: ما يتعارض مع المعمارية المخطَّطة

| # | الاكتشاف | الأثر على الخطة |
|---|---|---|
| 1 | `node:sqlite` في Node 26 مصنّف **Stability 1.2 – Release candidate**، وليس Stable (2). ✅ | ليس عائقًا، لكن الواجهة قد تتغير بين الإصدارات الفرعية. يجب تثبيت نسخة Node بدقة واختبار كل ترقية. |
| 2 | في Node 26 صار `DatabaseSync` اسمًا بديلًا مُهمَلًا (deprecated) للصنف `Database` (DEP0210)، وكذلك `StatementSync` → `Statement` (DEP0211). ✅ | اكتب الكود باسم `Database` و`Statement`. هذان الاسمان غير موجودين في Node 24، فلا تجعل الكود يعمل على الخطّين معًا دون طبقة توافق. |
| 3 | الرقم العادي (Number) الممرَّر إلى `node:sqlite` يُكتب **REAL** دائمًا، حتى لو كان عددًا صحيحًا. ✅ | **حرج للمال:** كل قيمة نقدية يجب أن تُمرَّر `BigInt` (`3n`)، وإلا خُزّنت float. أضف `CHECK(typeof(amount)='integer')` على أعمدة المبالغ، وفعّل `readBigInts: true` على الاتصال. |
| 4 | Cloudflare Tunnel ينهي TLS عند حافة Cloudflare، فترى Cloudflare حركة المرور نصًّا واضحًا، بما فيها الكوكيز وكلمات المرور وأكواد TOTP. ⚠️ | يتعارض مع مبدأ "الخادم وحده يرى البيانات". مقبول فقط إذا قُبلت Cloudflare طرفًا موثوقًا. البديل: VPS مع TLS ينتهي على الخادم نفسه. |
| 5 | R2 Bucket Locks يمكن حذف قواعدها من الواجهة أو API لمن يملك صلاحية تعديل إعدادات الحاوية. ✅ (التوثيق يشرح طريقة الإزالة ولا يذكر وضع Compliance) | لا تحقق "عدم القابلية للتغيير" ضد اختراق حساب المدير. استخدم **Backblaze B2 أو AWS S3 Object Lock بوضع Compliance**. |
| 6 | Litestream يحذف ملفات قديمة بالضغط (compaction) والاحتفاظ (retention). إذا وُجّه إلى حاوية عليها Object Lock فستفشل عمليات الحذف. لا يدعم Windows رسميًا. ✅ | لا تجمع Litestream مع الحاوية المقفلة نفسها. الأفضل: ملفات backup مشفّرة يومية تُرفع إلى حاوية Object Lock (كما في الخطة)، ويكون Litestream اختياريًا إلى وجهة أخرى. |
| 7 | iOS لا يدعم Background Sync إطلاقًا (حتى Safari iOS 27.2 حسب caniuse). ✅ | المسودات لن تُرفع في الخلفية على iPhone. يجب أن تُرفع عند فتح التطبيق، أو عند حدث `online` والتطبيق في المقدمة، مع تنبيه واضح بوجود مسودات غير مرفوعة. |
| 8 | `window.print()` داخل تطبيق Home Screen على iOS: لا يوجد توثيق حديث يؤكد عمله في وضع standalone، وهناك تقارير قديمة عن فشله. ❓ | خطة "Save as PDF من المتصفح" تحتاج **اختبارًا مبكرًا على iPhone حقيقي**. البديل الاحتياطي: فتح رابط الإيصال في Safari أو عبر Share Sheet، حيث تتوفر Print → Save to Files. |
| 9 | WebAuthn داخل iOS PWA (standalone): تقارير متضاربة على منتديات Apple (فشل في iOS 18.6، وعمل سليم في iOS 26.2). ❓ | لا تجعل Face ID العامل الوحيد. يبقى TOTP عاملًا ثانيًا إلزاميًا، وWebAuthn طبقة راحة إضافية بعد الاختبار. |

---

## 1) `node:sqlite` في Node 26

### جدول المقارنة: الميزات المطلوبة

| البند | الحالة في Node v26.15.0 | الملاحظة |
|---|---|---|
| مؤشر الاستقرار | **1.2 – Release candidate** (منذ v25.7.0) ✅ | ليس Stable (2). أُزيل علم `--experimental-sqlite` منذ v22.13 و v23.4 |
| اسم الصنف | `Database` (و`DatabaseSync` اسم بديل مُهمَل، DEP0210) ✅ | التجربة المحلية على v26.13.0 تُظهر الاسمين معًا |
| `setReadBigInts(enabled)` | مدعوم (منذ v22.5.0) على `Statement` ✅ | يوجد أيضًا خيار `readBigInts` على مُنشئ `Database` وعلى `prepare()` |
| كتابة BigInt خارج int64 | يرمي `ERR_INVALID_ARG_VALUE` ✅ (جرّبته محليًا) | حماية جيدة من الفيض الصامت |
| قراءة INTEGER أكبر من safe integer بدون BigInt | يرمي `ERR_OUT_OF_RANGE` ✅ | لا يحدث فقدان دقة صامت، لكن فعّل `readBigInts` افتراضيًا |
| `backup()` | `sqlite.backup(sourceDb, path[, {source, target, rate=100, progress}])` → `Promise<totalPages>` (منذ v23.8.0 و v22.16.0) ✅ | دالة على مستوى الوحدة وليست method على الكائن. **تكتب فوق الملف الموجود دون تحذير.** التعديلات من اتصالات أخرى تعيد النسخ من البداية |
| `PRAGMA integrity_check` | يعمل، فهو SQL عادي. نتيجة التجربة المحلية: `{ integrity_check: 'ok' }` ✅ | شغّله على **ملف النسخة الاحتياطية** بعد كل backup، وليس على القاعدة الحية فقط |
| `defensive` | مفعّل افتراضيًا منذ v25.5.0 و v24.14.0 ✅ | يمنع الميزات التي تسمح لـ SQL بإفساد الملف عمدًا |
| `timeout` (busy timeout) | منذ v24.0.0، والافتراضي `0` ✅ | اضبطه (مثلًا 5000ms) إذا استُخدم Litestream أو أي عملية أخرى |
| `enableLoadExtension` | لا يعمل إلا مع `allowExtension: true` ✅ | اتركه معطّلًا |
| `setAuthorizer()` | منذ v24.10.0 ✅ | يمكن استخدامه لمنع `UPDATE` و`DELETE` على جداول ledger و audit (دفاع إضافي فوق الـ triggers) |
| `serialize()` / `deserialize()` | منذ v26.1.0 ✅ | بديل للنسخ الاحتياطي إلى الذاكرة ثم تشفيره مباشرة دون ملف وسيط غير مشفّر |
| نسخة SQLite المضمّنة | **3.54.0** في Node v26.13.0 (من التجربة المحلية) ✅ | |
| تفاصيل الأنواع | Number → REAL دائمًا، وBigInt → INTEGER، وboolean → 0/1 (منذ v26.8.0)، و`undefined` → NULL (منذ v26.10.0) ✅ | السلوك تغيّر داخل خط 26 نفسه، وهذا دليل إضافي على حالة RC |

### جدول المقارنة: خطوط Node LTS

| الخط | الاسم الرمزي | آخر إصدار | Active LTS | Maintenance | نهاية الدعم (EOL) |
|---|---|---|---|---|---|
| v26 | Lithium | **v26.15.0** | 2026-10-28 | 2027-10-20 | **2029-04-30** ✅ |
| v24 | Krypton | v24.24.0 | 2025-10-28 | 2026-10-20 (الآن في Maintenance) | 2028-04-30 ✅ |
| v22 | Jod | v22.24.0 | 2024-10-29 | 2025-10-21 | 2027-04-30 ✅ |
| v27 | — | 27.0.0-alpha | (يبدأ 2027-04-22) | — | 2030-04-30. ابتداءً من v27 صار الإصدار الرئيسي **سنويًا**، مع مرحلة Alpha ✅ |

### التوصية
- **الإنتاج: Node 26 LTS "Lithium"، وثبّت v26.15.0 بالضبط** (في `engines` وفي صورة النشر). هو الآن Active LTS حتى 2027-10-20، ثم دعم حتى 2029-04-30.
- اكتب طبقة `db.js` صغيرة واحدة تفرض ما يلي:
  1. `new Database(path, { readBigInts: true, timeout: 5000 })`.
  2. `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON`. المال يستحق `FULL` بدل `NORMAL`.
  3. ترفض أي `number` في معاملات المبالغ.
- اختبار وحدة يكسر البناء إذا وُجد `typeof(amount) != 'integer'` في أي صف.
- **أثر التوصية:** تُغني عن `better-sqlite3`، وهو اعتمادية native تُبنى بـ node-gyp وتحمل خطر prebuilt binaries. هذا يوفّر حزمة native واحدة وكل خطر سلسلة البناء المرتبط بها.

---

## 2) Excel: التصدير والاستيراد

### جدول المقارنة

| المعيار | `exceljs` | `write-excel-file` | `read-excel-file` | SheetJS `xlsx` (npm) | SheetJS (CDN) | XLSX يدوي |
|---|---|---|---|---|---|---|
| آخر نسخة مستقرة | 4.4.0 ✅ | 4.1.13 ✅ | 9.3.27 ✅ | 0.18.5 ✅ | **0.20.3** ✅ | — |
| تاريخ آخر إصدار | 2023-10-19 (وprerelease `4.4.1-prerelease.0` في 2024-12-20) | 2026-12-11 | 2026-12-13 (اليوم) | 2022-03-24 | ❓ لم أجد التاريخ (التقدير: 2024) | — |
| الصيانة | **راكدة**: آخر push إلى GitHub في 2025-01 | نشطة جدًا، بإصدارات شبه يومية. مطوّر واحد (catamphetamine) | نشطة جدًا (7 إصدارات بين 5 و13 ديسمبر). مطوّر واحد | **متروكة على npm** (باعتراف SheetJS) | نشطة على git.sheetjs.com، والتوزيع من CDN فقط | أنت المسؤول |
| الترخيص | MIT | MIT | MIT | Apache-2.0 | Apache-2.0 | — |
| الاعتماديات المباشرة | 9 | 2 (`fflate`, `archiver-node`) | 4 (`fflate`, `saxen`, `worker-f`, `unzipper-esm`) | 7 | 0 (حزمة tgz مكتفية ذاتيًا) ⚠️ | 0 |
| الاعتماديات المتعدية (deps.dev) | **181** | 37 (مسار Node، بسبب `archiver-node`). في المتصفح يكفي `fflate` ⚠️ | 6 (لنسخة 9.3.26) | 8 | ❓ لم يُفهرس | 0، مع `node:zlib` المدمج |
| CVEs معروفة على النسخة الأخيرة | لا شيء على الحزمة نفسها. **لكنها تجرّ `unzipper@0.10.14`** المتأثر بـ CVE-2026-59972 (Zip Slip، HIGH، مُصلَح في 0.12.5، لا يصله النطاق `^0.10.11`)، إضافةً إلى حزم مُهمَلة: `glob@7` و`rimraf@2` و`inflight` | لا شيء (OSV) | لا شيء (OSV) | **CVE-2023-30533** (Prototype Pollution، HIGH، مُصلَح في 0.19.3) و**CVE-2024-22363** (ReDoS، HIGH، مُصلَح في 0.20.2). **لا إصلاح على npm** | مُصلَحة في 0.20.3 ✅ | لا شيء، لكن الأخطاء تقع عليك |
| RTL للورقة | `views: [{ rightToLeft: true }]` ✅ | خيار `rightToLeft: true` على الورقة ✅ | لا يحتاج (قراءة) | `wb.Workbook.Views[0].RTL` (على مستوى workbook view) ⚠️ | مثل npm ⚠️ | `<sheetView rightToLeft="1">` في XML |
| تنسيق الأرقام (`#,##0.00`) | نعم | نعم (`format`) | — | نعم | نعم | نعم (`styles.xml`) |
| تجميد الصفوف | نعم | `stickyRowsCount` | — | نعم | نعم | نعم |
| التحقق من المخطط (schema) عند الاستيراد | لا (يدويًا) | — | **نعم**: `schema` يعيد `{objects, errors}` مع `row` و`column` و`error` و`reason` | لا | لا | لا |
| دقة الأرقام عند القراءة | float JS | — | float افتراضيًا، مع خيار `parseNumber(string)` لتلقي النص الخام ✅ | float | float | — |
| ملاحظات أمنية | مكتبة ضخمة، حزم تبعية مُهمَلة | تستخدم Web Workers (قد تحتاج `worker-src blob:` في CSP) | Workers افتراضيًا (`worker: false` متاح). **لا حدود موثّقة لقنابل ZIP** | الاستيراد من ملف مصاغ بخبث هو بالضبط مسار الثغرتين | يُثبَّت من tarball على CDN، فلا يمر بسلسلة توقيع npm | أصغر سطح هجوم |

**ملاحظة سلسلة توريد مهمة عن `read-excel-file` و`write-excel-file`:** المؤلف نفسه (catamphetamine) أنشأ في 2026 تفرّعات خاصة به هي `unzipper-esm` و`archiver-node` و`worker-f`، وكلها بمطوّر واحد، مع وتيرة إصدارات يومية. هذا ليس ثغرة، لكنه يعني أن اختراق حساب npm واحد يصيب الشجرة كلها. **ثبّت النسخة بالضبط** (`"9.3.27"` وليس `^9`)، واستخدم `npm ci` مع lockfile، ولا تحدّث تلقائيًا.

### التوصية
- **التصدير: اكتب XLSX يدويًا على الخادم** باستخدام `node:zlib` (`deflateRawSync`) مع مُنشئ ZIP بسيط (حوالي 150–250 سطرًا: local headers وcentral directory وCRC32). ملف XLSX أدنى يحتاج 5–6 ملفات XML: `[Content_Types].xml` و`_rels/.rels` و`xl/workbook.xml` و`xl/_rels/workbook.xml.rels` و`xl/styles.xml` و`xl/worksheets/sheet1.xml`.
  - مع `<sheetView rightToLeft="1"/>`، وinline strings (`t="inlineStr"`) لتجنّب sharedStrings، وتنسيق `#,##0.00`.
  - **المبالغ تُصدَّر كنص** مُنسَّق من BigInt القروش، أو كرقم مع عمود نصي مرافق، لأن Excel يخزن double، والأرقام حتى 2^53 قرشًا آمنة عمليًا. ضع على الأقل صفًّا للمجموع يُحسب على الخادم.
  - **أثر التوصية:** صفر اعتماديات، مقابل حوالي يوم عمل واحد مع اختبار يفتح الملف في Excel و LibreOffice و Numbers.
  - **البديل إن لم يتوفر الوقت:** `write-excel-file@4.1.13` مثبّت بالضبط، لأنه يدعم `rightToLeft` و`format` و`stickyRowsCount`. يوفّر هذا اليوم، مقابل 37 اعتمادية متعدية في Node، أو `fflate` وحدها إن نُفِّذ في المتصفح.
- **الاستيراد مع معاينة وتحقق: `read-excel-file@9.3.27`** (مثبّت بالضبط) **في المتصفح فقط** (`read-excel-file/browser`)، ويكون مسار الاستيراد كالتالي:
  1. المكتبة تقرأ وتطبّق `schema`.
  2. يُعرض جدول معاينة بالأخطاء لكل صف.
  3. يُرسل إلى الخادم **JSON نصي** فقط (المبالغ كسلاسل، عبر `parseNumber: s => s`).
  4. الخادم يعيد التحقق كليًا ويحوّل إلى BigInt. **لا يستقبل الخادم ملف xlsx أبدًا**، فيبقى المحلّل خارج العملية التي تملك قاعدة البيانات.
  5. حدّد حجم الملف في الواجهة (مثلًا ≤ 2MB) قبل التحليل.
  - **أثر التوصية:** يوفّر كتابة محلّل XLSX، وهو أصعب بكثير من الكاتب بسبب sharedStrings والأنواع والتواريخ، أي عدة أيام عمل.
  - **البديل الأبسط والأكثر أمانًا:** استيراد CSV فقط (UTF-8 مع BOM) بمحلّل مكتوب يدويًا وبلا اعتماديات. المستخدمون يحفظون من Excel بصيغة CSV.
- **مرفوض:** `exceljs`، بسبب 181 اعتمادية وركود منذ 2023 و`unzipper` متأثر بثغرة. ومرفوض أيضًا `xlsx` من npm (0.18.5)، لأن عليه CVE-2023-30533 و CVE-2024-22363 بلا إصلاح على npm، ومسار الاستيراد هو مسار الاستغلال تحديدًا. نسخة CDN 0.20.3 مُصلَحة لكنها ضخمة ومثبّتة من خارج npm.

---

## 3) WebAuthn (Face ID / البصمة)

### جدول المقارنة

| البند | `@simplewebauthn/server` | `@simplewebauthn/browser` | التنفيذ اليدوي |
|---|---|---|---|
| آخر نسخة | **14.2.0** (2026-12-08) ✅ | **14.2.0** (2026-12-08) ✅ | — |
| الصيانة | نشطة. سلسلة إصدارات 14.x من سبتمبر إلى ديسمبر 2026 ✅ | نشطة ✅ | — |
| الترخيص | MIT ✅ | MIT ✅ | — |
| الاعتماديات | 10 مباشرة (`@peculiar/asn1-*` و`@peculiar/x509` و`reflect-metadata` و`@hexagon/base64` و`@levischuck/tiny-cbor`)، و**24 متعدية** (deps.dev) ✅ | **0** ✅ | 0 |
| الثغرات | GHSA-2g3p-m8c9-hhwh (Moderate 5.4) أُصلحت في **14.0.2**. لا ثغرات على 14.2.0 (deps.dev) ✅ | لا ثغرات ✅ | التحقق من attestation وCBOR وCOSE يدويًا خطير |
| متطلبات Node | الإصدار 14.0.0 رفع الحد الأدنى إلى Node 22 LTS ✅ | — | — |
| ميزات حديثة | 14.2.0: يتحقق من `crossOrigin` و`topOrigin`، وتحقق أصرم من counter وCBOR ✅ | `overrideCreateOptions` و`overrideGetOptions` ✅ | — |

### دعم المنصات

| المنصة | الحالة |
|---|---|
| iOS 16+ (Safari) | Passkeys مع Face ID وTouch ID مدعومة، والمصادِق الافتراضي هو Apple Passwords ✅ |
| iOS Home Screen web app (standalone) | ❓ **غير مؤكد رسميًا.** تقارير على منتديات Apple عن فشل صامت أو ظهور autofill كلمة المرور بدل passkey عند الفتح من Home Screen (iOS 18.6.2)، ورد آخر يقول إنه يعمل على iOS 26.2. لا يوجد تصريح رسمي من WebKit |
| Android Chrome (PWA مُثبَّت / WebAPK) | يعمل عادةً لأنه Chrome نفسه ⚠️ (لم أجد صفحة رسمية تخص وضع PWA) |
| شرط عام | HTTPS، و`rpID` يطابق النطاق، ونطاق ثابت. إذا تغيّر النطاق لاحقًا ضاعت كل الـ passkeys |

### التوصية
- **المرحلة الأولى: TOTP وحده (كما هو مخطط).** WebAuthn ميزة راحة تُضاف لاحقًا، **ولا يحلّ محل TOTP**، بل يكون أحد عاملين بعد كلمة المرور. الاسترداد يبقى عبر TOTP وأكواد استرداد مطبوعة.
- عند الإضافة: استخدم `@simplewebauthn/server@14.2.0` و`@simplewebauthn/browser@14.2.0` مثبّتتين بالضبط، مع `attestationType: 'none'` (لا حاجة لسلسلة شهادات مع مديرَين اثنين)، و`userVerification: 'required'`.
  - **أثر التوصية:** يوفّر حوالي 1–2 أسبوع من تنفيذ CBOR وCOSE والتحقق من التوقيع، مقابل 24 اعتمادية متعدية في الخادم.
  - بديل بلا اعتماديات: مع `attestation: 'none'` يمكن التحقق يدويًا عبر `node:crypto` (ES256: `crypto.verify` على `authenticatorData || sha256(clientDataJSON)`) مع محلّل CBOR صغير. هذا قابل للتنفيذ لكنه حساس أمنيًا. لا أنصح به إلا مع مراجعة.
- **اختبار إلزامي قبل الاعتماد:** تسجيل ثم دخول على iPhone فعلي من أيقونة Home Screen، على نسخة iOS التي يستخدمها المديران.

---

## 4) حدود منصات PWA (iOS و Android) والتوزيع الخاص

### جدول المقارنة

| البند | iOS / iPadOS (Safari/WebKit) | Android (Chrome) |
|---|---|---|
| التثبيت | Share ← Add to Home Screen. **منذ iOS 26 كل موقع يُضاف يُفتح كـ web app افتراضيًا** (مفتاح "Open as Web App") ✅. ابتداءً من iOS 17.4 تستطيع المتصفحات الأخرى الإضافة بشروط ⚠️ | مطالبة تثبيت (WebAPK) ✅ |
| حصة التخزين | Home Screen app بوضع standalone: حتى **60% من القرص لكل origin، و80% إجمالًا** (Safari 17+). تطبيقات غير المتصفح: 15% و20% ✅ | حتى 60% لكل origin، و80% إجمالًا ✅ |
| قاعدة الحذف بعد 7 أيام | تنطبق على المواقع في Safari (حذف IndexedDB وLocalStorage بعد 7 أيام استخدام دون تفاعل). **Home Screen apps لها عدّاد أيام خاص بها**، وWebKit تعتبر فقدان بياناتها خطأ جسيمًا ✅ | لا توجد قاعدة مماثلة. الحذف LRU تحت ضغط التخزين فقط ما لم تُمنح persistence ✅ |
| `navigator.storage.persist()` | مدعوم منذ Safari 17، ويُمنح حسب heuristics، منها كون الموقع Home Screen app ✅ | مدعوم ⚠️ (لم أتحقق من شروط المنح الحالية) |
| عزل التخزين | **الـ PWA على Home Screen له حاوية تخزين وكوكيز منفصلة عن Safari** ⚠️ | مشترك مع Chrome |
| Web Push | لـ Home Screen apps فقط، منذ iOS 16.4، ويتطلب manifest بـ `display: standalone` وطلب إذن بنقرة من المستخدم ✅. Declarative Web Push منذ iOS 18.4 ⚠️ | مدعوم ✅ |
| Badging API | منذ iOS 16.4 ✅ | مدعوم |
| Background Sync | **غير مدعوم** (حتى Safari iOS 27.2) ✅ | مدعوم ✅ |
| الاتحاد الأوروبي | في iOS 17.4 (فبراير 2024) أعلنت Apple تعطيل Home Screen apps في EU، ثم **تراجعت** في 2024-03-01 ✅. ❓ لم أجد أي تغيير لاحق حتى iOS 26 | لا قيود |
| الطباعة / Save as PDF من وضع standalone | ❓ غير مؤكد (انظر الملخص) | يعمل عبر Print ← Save as PDF ⚠️ |

### مقارنة مختصرة مع التوزيع الخاص لتطبيق native
- **iOS:** يتطلب Apple Developer Program بسعر **99$ سنويًا** ✅. بنيات TestFlight **تنتهي بعد 90 يومًا** ✅، أي إعادة رفع كل 3 أشهر على الأقل، وأول بناء للمختبرين الخارجيين يمر بمراجعة. البدائل (Ad Hoc أو Custom Apps) تحتاج الاشتراك نفسه ❓ (لم أتحقق من تفاصيلها اليوم).
- **Android:** APK بالتثبيت الجانبي ممكن. لكن Google تفرض **Developer Verification** تبدأ في البرازيل وإندونيسيا وسنغافورة وتايلاند في **2026-09-30**، وعالميًا في 2027 وما بعدها. يوجد حساب "limited distribution" مجاني حتى 20 جهازًا، والحساب الكامل برسوم 25$. يبقى التثبيت عبر ADB أو "advanced flow" متاحًا ✅⚠️.
- **الخلاصة:** لمديرَين اثنين، الـ PWA أرخص وأبسط. المخاطر الحقيقية هي فقط: Background Sync على iOS، وWebAuthn، والطباعة في وضع standalone. وكلها لها بدائل.

### التوصية
- استدعِ `navigator.storage.persist()` بعد تسجيل الدخول، واعرض نتيجته في شاشة "الحالة".
- اعتبر IndexedDB **ذاكرة مؤقتة قابلة للفقد دائمًا** (وهذا متوافق مع الخطة: القراءة فقط والمسودات). كل مسودة غير مرفوعة تظهر بشارة واضحة، وتُرفع عند كل فتح للتطبيق.
- علّم المديرَين أن الدخول يكون **من داخل أيقونة التطبيق** وليس من Safari، بسبب عزل التخزين والكوكيز.
- **أثر التوصية:** لا مكتبات إضافية. التوفير هنا هو تجنّب بناء تطبيق native (حوالي أسابيع، و99$ سنويًا، وإعادة توقيع كل 90 يومًا).

---

## 5) مراجع مفتوحة المصدر مفيدة (للأفكار وليس للتبني)

### جدول المقارنة

| المشروع | آخر إصدار (GitHub) | الترخيص | ما نأخذه منه | لماذا لا نتبنّاه |
|---|---|---|---|---|
| **TigerBeetle** | 0.18.1 (2026-12-10) ✅ | Apache-2.0 | نموذج الحسابات والتحويلات: كل transfer غير قابل للتعديل؛ `debits_posted` و`credits_posted` كمجاميع؛ مفتاح `id` يضمن idempotency؛ تحويلات pending/two-phase (حجز ثم تأكيد، وهي مناسبة لـ"المسودة ثم التأكيد")؛ قيود الحساب (`debits_must_not_exceed_credits`) ⚠️ (المفاهيم من معرفتي بالتوثيق، ولم أراجع الصفحات اليوم) | قاعدة بيانات منفصلة لمعدلات ضخمة، وهذا مبالغ فيه |
| **Medici** | npm 7.4.0 (2026-07-29)، وآخر GitHub release v7.2.0 ✅ | MIT | `journal` بسطور متوازنة؛ **`void()` بقيد عكسي بدل الحذف**؛ أرصدة مخزّنة مع إعادة حساب | يعتمد على MongoDB و mongoose |
| **Beancount** | (لم يُعثر على release في GitHub API) ❓ | GPL-2.0 ✅ | **balance assertions** (التأكد الدوري من أن رصيد حساب في تاريخ معين = X)، وهي مفيدة جدًا قبل التصفية وبعدها | أداة سطر أوامر بلغة Python |
| **Ledger (ledger-cli)** | v3.4.1 (2025-10-26) ✅ | BSD (NOASSERTION في GitHub) | دفتر نصي append-only، وفكرة تصدير نصي قابل للقراءة البشرية كنسخة تدقيق إضافية | أداة CLI |
| **سلسلة هاش للتدقيق** | — | — | النمط: `hash_i = SHA-256(hash_{i-1} ‖ canonical_json(row_i))`؛ ثم نشر "رأس السلسلة" (آخر hash) يوميًا خارج الخادم (بريد للمديرين، أو ضمن ملف الـ backup المقفل)، لأن السلسلة وحدها لا تمنع إعادة كتابتها كاملة ممن يملك الخادم. المفهوم مستوحى من Certificate Transparency (RFC 6962) ⚠️ | لا مكتبة مطلوبة: `node:crypto` يكفي |

### أدوات النسخ الاحتياطي

| الأداة | آخر نسخة | الترخيص | الحالة | ملاءمتها |
|---|---|---|---|---|
| **Litestream** | **v0.5.20** (2026-12-08) ✅ | Apache-2.0 | نشط. سلسلة 0.5.x (تنسيق LTX، وcompaction، وVFS تجريبي للقراءة). **Windows غير مدعوم رسميًا**. النسخ غير متزامن كل ثانية (نافذة فقدان حوالي 1 ثانية). لا يوجد نسخ متزامن ✅ | اختياري: نسخ مستمر إلى وجهة **غير مقفلة**. يحتاج `busy_timeout` ويوصي بـ `wal_autocheckpoint=0` تحت الحمل. لا ترسله لحاوية Object Lock (يحذف ملفات عند compaction وretention). ❓ لم أتحقق من دعمه للتشفير المدمج في 0.5 |
| **restic** | v0.20.0 (2026-11-19) ✅ | BSD-2-Clause | نشط | ممتاز لنسخ مشفّرة مع إزالة التكرار، وسياسة `forget --keep-daily 30 --keep-weekly 12 --keep-monthly 24` تطابق GFS حرفيًا. لكن `prune` يتعارض مع Object Lock إلا بإعداد خاص ⚠️ |
| **age** | v1.4.0 (2026-12-01) ✅ | BSD-3-Clause | نشط | تشفير ملفات بمفتاح عام: الخادم يشفّر بالمفتاح العام فقط، **والمفتاح الخاص لا يكون على الخادم**. هذه ميزة أمنية مهمة على AES بمفتاح متماثل مخزّن على الخادم |
| rage (تنفيذ Rust لـ age) | v0.13.0 ✅ | Apache-2.0/MIT | نشط | بديل لـ age |

### التخزين الخارجي غير القابل للتعديل (Object Lock)

| الخدمة | آلية القفل | هل يستطيع المدير أو root الحذف؟ | التكلفة لأقل من 1GB شهريًا |
|---|---|---|---|
| **Backblaze B2** | Object Lock بوضعي **Compliance** و Governance، عبر S3-compatible API ✅ | Compliance: "لا يمكن إزالته من أي مستخدم"، ويمكن تمديده فقط. العلاج الوحيد الموصوف هو إغلاق الحساب ✅ | **0$**: أول 10GB مجانية دائمًا، و6.95$/TB بعدها، وObject Lock بلا رسوم إضافية، وطلبات Class A/B/C مجانية ✅ |
| **AWS S3** | Object Lock بوضع Compliance أو Governance، ويتطلب Versioning ✅ | Compliance: لا يمكن حتى لـ root الحذف أو التقصير. الطريقة الوحيدة هي حذف حساب AWS ✅ | حوالي 0.02–0.03$ تخزينًا، إضافة إلى الطلبات، أي **أقل من 0.10$** ⚠️ (لم أتحقق من صفحة الأسعار اليوم؛ السعر المعتاد حوالي 0.023$/GB في us-east-1) |
| **Cloudflare R2** | Bucket Locks بقواعد مدة، أو تاريخ، أو قفل غير محدود، لكل prefix، وحتى 1000 قاعدة ✅ | **نعم: يمكن حذف القواعد** من Dashboard أو CLI أو API لمن يملك صلاحية إعدادات الحاوية. لا يوجد وضع Compliance موثّق ✅ | **0$** (10 GB-month مجانية). بعدها 0.0185$/GB-month، والخروج مجاني ✅ |

### التوصية
- **سلسلة النسخ:**
  1. `sqlite.backup()` إلى ملف مؤقت.
  2. `PRAGMA integrity_check` على النسخة، مع التحقق من سلسلة الهاش في النسخة.
  3. التشفير. الخيار المفضّل: **بمفتاح عام** بنمط age (X25519 عبر `node:crypto`، أو أداة `age` v1.4.0 كبرنامج خارجي موقّع من توزيعة رسمية). إن بقيت على AES-256-GCM بمفتاح متماثل فاجعل المفتاح خارج القرص نفسه.
  4. الرفع إلى **Backblaze B2 بوضع Compliance** (احتفاظ 30 يومًا للملفات اليومية، و12 أسبوعًا للأسبوعية، و24 شهرًا للشهرية، عبر prefixes منفصلة).
  5. نسخة محلية بنظام GFS.
- **مفتاح التطبيق (B2 application key) على الخادم يملك صلاحية الكتابة فقط** (`writeFiles`)، بلا `deleteFiles` ولا `bypassGovernance`.
- **اختبار استعادة شهري** موثّق: استعادة ثم integrity_check ثم مقارنة الأرصدة.
- **أثر التوصية:** الاعتماد على `node:crypto` و`node:sqlite` وطلب HTTP واحد موقّع (AWS SigV4، حوالي 100 سطر، أو B2 native API) **يغني عن SDK AWS**، وهو مئات الحزم. التكلفة الفعلية 0$ شهريًا.

---

## 6) الاستضافة

### جدول المقارنة

| الخيار | التكلفة التقريبية شهريًا | الموثوقية | الارتباط بالمورّد (lock-in) | ملاحظات |
|---|---|---|---|---|
| **Hetzner Cloud** (CX23: 2 vCPU و4GB و40GB) | حوالي **5.49€ + 0.50€ IPv4 ≈ 6€** قبل VAT، بعد زيادة 2026-06-15. CAX11 (ARM) حوالي 5.99€ ⚠️ | عالية | **منخفض**: Linux عادي، والنقل بنسخ ملف SQLite | ⚠️ تقارير عن عدم توفر الخطط الاقتصادية للطلب في بعض فترات 2026. تحقّق من الصفحة الرسمية (لم أستطع فتح hetzner.com اليوم بسبب خطأ DNS) |
| **Fly.io** (shared-cpu-1x 256MB) | حوالي **2.19$** (منذ 2026-10-01) + volume حوالي 0.15$/GB + IPv4 مخصص (❓ غير متحقق) ⚠️ | جيدة، لكن الـ volume مربوط بمضيف واحد ⚠️ | **متوسط**: `fly.toml` و volumes وشبكتهم الخاصة | 256MB قليلة نسبيًا لـ Node. لم أستطع فتح fly.io للتحقق المباشر |
| **Oracle Cloud Always Free** | 0$ | ⚠️ **منخفضة للمال**: سياسة استرجاع الخوادم الخاملة (7 أيام بمعايير CPU وذاكرة وشبكة)، وتقارير 2026 غير رسمية عن خفض حصة A1 وتعطيل خوادم | متوسط | ❓ لم أتحقق من الحدود الحالية. **لا أنصح به لبيانات مالية حقيقية** |
| **خادم منزلي / Raspberry Pi + Cloudflare Tunnel** | حوالي 1–3$ كهرباء. Tunnel مجاني ⚠️ | **منخفضة إلى متوسطة**: كهرباء، إنترنت منزلي، بطاقة SD، سرقة أو حريق | متوسط مع Cloudflare (DNS لازم عندهم) | **Cloudflare تفك TLS وترى البيانات** ⚠️. يتطلب SSD وUPS. الأمن المادي للجهاز مسؤوليتك |

### التوصية
- **VPS صغير لدى مزوّد أوروبي مثل Hetzner (حوالي 6€ شهريًا)**، مع TLS ينتهي على الخادم نفسه (Caddy كبرنامج خارجي، أو `node:https` مع certbot أو acme)، وجدار ناري يفتح 443 فقط، وSSH بمفتاح فقط، وتحديثات أمنية تلقائية.
- حجم المشروع (مديرَان، وSQLite أقل من 1GB) يجعل أصغر خطة كافية بفارق كبير.
- **أثر التوصية:** أقل lock-in، لأن النقل لأي مزوّد آخر = نسخ ملف القاعدة + ملف systemd. ولا خدمات مُدارة تتطلب SDKs.
- إذا تعذّر Hetzner: أي VPS بمواصفات مماثلة (2GB أو أكثر، SSD، IPv4) من مزوّد معروف. ❓ لم أقارن مزوّدين آخرين اليوم.

---

## 7) الخط العربي والأرقام

### جدول المقارنة

| الخط | الترخيص | النمط | الأوزان / المحاور | للواجهة على شاشة صغيرة | للطباعة | ملاحظات |
|---|---|---|---|---|---|---|
| **IBM Plex Sans Arabic** | OFL ✅ | Sans حديث | 100–700 (7 أوزان ثابتة) ✅ | ممتاز، واضح | جيد جدًا | أرقام لاتينية متناسقة مع Plex Sans. ❓ لم أتحقق من دعم `tnum` |
| **Noto Sans Arabic** | OFL ✅ | Sans (UI) | متغير: wght 100–900، wdth 62.5–100 ✅ | ممتاز، مصمم للواجهات | جيد | يغطي العربية والفارسية والأردية بالكامل |
| **Noto Kufi Arabic** | OFL ✅ | كوفي هندسي | متغير wght ✅ | جيد للعناوين | جيد للعناوين | أقل راحة في النصوص الطويلة |
| **Noto Naskh Arabic** | OFL ✅ | نسخ تقليدي | متغير wght 400–700 ✅ | متوسط على الأحجام الصغيرة | **ممتاز للطباعة الرسمية** | ارتفاعات كبيرة (ascenders وdescenders) |
| **Cairo** | OFL ✅ | كوفي حديث | متغير wght 200–1000، slnt ✅ | جيد | جيد | شائع جدًا |
| **Tajawal** | OFL ✅ | Sans هندسي | 200–900 (7 أوزان ثابتة) ✅ | جيد لكنه نحيف في الأحجام الصغيرة | متوسط | — |
| **Vazirmatn** | OFL ✅ | Sans | متغير wght 100–900 ✅ | ممتاز | جيد | مصمم أصلًا للفارسية (أرقام ۴۵۶ فارسية في بعض الإعدادات) ⚠️ |

### الأرقام: غربية (0–9) أم مشرقية (٠–٩)؟
- **للقيم المالية: استخدم الأرقام الغربية (0123456789) وفواصل لاتينية** (`1,234,567.50`). الأسباب:
  1. التطابق مع Excel وكشوف البنوك.
  2. منع الالتباس بين "٫" العشرية و"٬" الآلاف و"," العربية.
  3. تفادي خلط الأرقام الفارسية (۴ ۵ ۶) بالعربية المشرقية (٤ ٥ ٦) عند النسخ.
  4. سهولة إدخالها من أي لوحة مفاتيح.
- ضع كل مبلغ داخل `<bdi dir="ltr">` أو `<span dir="ltr">` حتى لا تنقلب إشارة السالب ورمز العملة في سياق RTL.
- طبّق `font-variant-numeric: tabular-nums` على أعمدة المبالغ، وتحقق بصريًا من أن الخط المختار يدعمها فعلًا. ❓ لم أستطع التحقق من وجود `tnum` في هذه الخطوط دون تنزيل ملفات الخطوط.
- التنسيق يكون على الخادم وفي الواجهة **من BigInt مباشرة** (قسمة صحيحة على 100 مع الباقي). `Intl.NumberFormat('ar-EG', { numberingSystem: 'latn' })` مقبول للعرض فقط: مرّر إليه BigInt مباشرة (`format()` يقبل BigInt)، **ولا تحوّل المبلغ إلى Number أبدًا**.
- **الإدخال:** طبّع أي أرقام مشرقية أو فارسية يكتبها المستخدم إلى غربية قبل التحقق (`٠-٩` و`۰-۹` إلى `0-9`)، وارفض أي فاصلة غامضة.

### التوصية
- **الواجهة والأرقام: IBM Plex Sans Arabic** (أو Noto Sans Arabic إذا أردت خطًّا متغيرًا واحدًا بحجم أصغر).
- **العناوين في الإيصالات المطبوعة:** Noto Naskh Arabic اختياريًا لمظهر رسمي.
- استضف ملفات الخط **ذاتيًا** (WOFF2 من مستودع google/fonts الرسمي، مع ملف `OFL.txt` المرافق)، **ولا تستخدم Google Fonts CDN**: للخصوصية، ولعمل التطبيق offline، ولأن الـ Service Worker يحتاج تخزينها مسبقًا.
- **أثر التوصية:** لا مكتبات. التكلفة حوالي 100–200KB من ملفات الخط. اختر وزنين فقط (400 و700) وبمجموعة حروف `arabic` و`latin`.

---

## قائمة بما لم أستطع التحقق منه (❓)
1. عمل WebAuthn أو passkeys داخل iOS Home Screen web app (standalone) على iOS 26: تقارير متضاربة.
2. عمل `window.print()` أو Save as PDF داخل iOS standalone PWA.
3. تاريخ إصدار SheetJS 0.20.3 على CDN، وعدد اعتمادياته المتعدية.
4. أسعار Hetzner وFly.io من الصفحات الرسمية (فشل DNS عند الجلب)، وتوفّر خطط Hetzner الاقتصادية للطلب.
5. حدود Oracle Always Free الحالية بعد تغييرات 2026 المزعومة.
6. دعم OpenType `tnum` في الخطوط العربية المذكورة.
7. وضع Home Screen apps في الاتحاد الأوروبي بعد 2024 (لم أجد أي تغيير، وهذا لا يثبت عدم وجوده).
8. شروط منح `persist()` في Chrome Android حاليًا.
9. سعر AWS S3 Standard الحالي (المذكور تقديري).
10. مفاهيم TigerBeetle مذكورة من معرفة سابقة بالتوثيق، ولم أراجع الصفحات اليوم.
11. دعم Litestream 0.5 للتشفير المدمج.

---

## مصادر
### Node.js و SQLite
- https://nodejs.org/api/sqlite.html (توثيق v26.15.0: الاستقرار، و`backup()`، و`setReadBigInts`، وأنواع البيانات، وسجل الإصدارات)
- https://nodejs.org/en/about/previous-releases
- https://raw.githubusercontent.com/nodejs/Release/main/schedule.json
- تجربة محلية: Node v26.13.0، و`process.versions.sqlite = 3.54.0`

### Excel
- سجل npm عبر `npm view` لـ `exceljs` و`xlsx` و`write-excel-file` و`read-excel-file` (النسخ، والتواريخ، والتراخيص، والاعتماديات، والمطوّرين)
- https://api.deps.dev/v3/systems/npm/packages/exceljs/versions/4.4.0:dependencies (181 اعتمادية متعدية)
- https://api.deps.dev/v3/systems/npm/packages/xlsx/versions/0.18.5
- https://api.osv.dev/v1/query (xlsx, exceljs, tmp, unzipper)
- https://osv.dev/vulnerability/GHSA-4r6h-8v6p-xvw6 (CVE-2023-30533)
- https://osv.dev/vulnerability/GHSA-5pgg-2g8v-p4x9 (CVE-2024-22363)
- https://osv.dev/vulnerability/GHSA-2756-j7rr-9464 (CVE-2026-59972، unzipper)
- https://docs.sheetjs.com/docs/getting-started/installation/nodejs
- https://cdn.sheetjs.com/xlsx-latest/package/package.json (0.20.3)
- https://unpkg.com/write-excel-file@4.1.13/README.md
- https://unpkg.com/read-excel-file@9.3.27/README.md
- https://unpkg.com/exceljs@4.4.0/README.md (`rightToLeft`)
- https://git.sheetjs.com/sheetjs/sheetjs/issues/927 (RTL على مستوى الورقة)

### WebAuthn
- https://github.com/MasterKale/SimpleWebAuthn/releases
- https://api.deps.dev/v3/systems/npm/packages/%40simplewebauthn%2Fserver/versions/14.2.0
- https://passkeys.dev/docs/reference/ios
- https://developer.apple.com/forums/thread/815784
- https://www.webkit.org/blog/11312/meet-face-id-and-touch-id-for-the-web

### PWA والتوزيع
- https://webkit.org/blog/14403/updates-to-storage-policy/
- https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/
- https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- https://webkit.org/blog/16993/news-from-wwdc25-web-technology-coming-this-fall-in-safari-26-beta/
- https://caniuse.com/background-sync
- https://web.dev/articles/storage-for-the-web
- https://www.macrumors.com/2024/03/01/apple-walks-back-decision-to-disable-eu-web-apps/
- https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/
- https://developer.apple.com/programs/whats-included/
- https://android-developers.googleblog.com/2026/03/android-developer-verification-rolling-out-to-all-developers.html
- https://developer.android.com/developer-verification/guides
- https://developer.apple.com/forums/thread/22911 (الطباعة في webapp، قديم)

### مراجع مفتوحة المصدر والنسخ الاحتياطي
- GitHub API: https://api.github.com/repos/benbjohnson/litestream ، restic/restic ، FiloSottile/age ، str4d/rage ، tigerbeetle/tigerbeetle ، flash-oss/medici ، beancount/beancount ، ledger/ledger
- https://github.com/benbjohnson/litestream/releases
- https://litestream.io/tips/
- https://docs.tigerbeetle.com/ (مفاهيم، لم تُراجع اليوم)
- https://www.backblaze.com/cloud-storage/pricing
- https://www.backblaze.com/docs/cloud-storage-object-lock
- https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html
- https://developers.cloudflare.com/r2/buckets/bucket-locks/
- https://developers.cloudflare.com/r2/pricing/

### الاستضافة
- https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/
- https://betterstack.com/community/guides/web-servers/hetzner-cloud-review/ (ثانوي)
- https://fly.io/pricing-update/
- https://fly.io/docs/about/pricing/
- https://docs.oracle.com/iaas/Content/FreeTier/resourceref.htm
- https://infoq.com/news/2026/07/oracle-cloud-free-tier-limits/ (ثانوي)
- https://flaviocopes.com/cloudflare-tunnel/ (ثانوي، إنهاء TLS)

### الخطوط
- https://raw.githubusercontent.com/google/fonts/main/ofl/ibmplexsansarabic/METADATA.pb (ومثله للمجلدات: notosansarabic، notokufiarabic، notonaskharabic، cairo، tajawal، vazirmatn)
- https://learn.microsoft.com/typography/opentype/spec/features_pt (`tnum`)
- https://tptq-arabic.com/fonts/choosing_numerals
