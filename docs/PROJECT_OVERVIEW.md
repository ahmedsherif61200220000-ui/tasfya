# نظرة عامة

**الاسم:** إدارة الأموال والتصفية (Tasfya)
**الهدف:** تطبيق هاتف (PWA) بالعربية لمسؤولَين لإدارة رؤوس الأموال التي يسلمها المستثمرون للشركة، والأرباح الشهرية المتفق عليها، والمدفوعات، والتصفية الدورية كل 6 أو 12 شهراً.
**الفلسفة:** أقصى بساطة للمستخدم، أقصى موثوقية للبيانات، أقل تعقيد تقني ضروري.

## التشغيل

```
npm test                                   # كل الاختبارات
node scripts/demo-seed.js                  # نسخة تجريبية بأسماء وهمية في data-demo/
node --env-file=.env.demo server/index.js  # http://127.0.0.1:8090
node scripts/demo-seed.js code admin1      # رمز التحقق التجريبي (بيانات الدخول في data-demo/DEMO_CREDENTIALS.json)
```

تثبيت حقيقي: `node server/cli.js init` ← `node server/cli.js add-user <user> <الاسم>` ← `npm start` خلف TLS. انظر `RELEASE_CHECKLIST.md`.

## الوثائق

| الملف | المحتوى |
|---|---|
| REQUIREMENTS.md | ما نُفذ وما لم يُنفذ |
| ACCOUNTING_RULES.md | القواعد والصيغ والقرارات التي تحتاج تأكيدك |
| ARCHITECTURE.md / DECISIONS.md | التصميم وأسبابه |
| DATABASE_SCHEMA.md | الجداول |
| SECURITY.md / THREAT_MODEL.md | الأمان والمخاطر المتبقية |
| BACKUP_AND_RECOVERY.md / EDGE_CASES.md | النسخ والكوارث |
| GITHUB_RESEARCH.md / DEPENDENCIES.md | البحث والمكتبات |
| TEST_REPORT.md | الاختبارات المنفذة فعلاً |
| PROGRESS.md / CHANGELOG.md / RELEASE_CHECKLIST.md | الحالة والخطوات القادمة |
| USER_MANUAL_AR.md | دليل المستخدم |
| AGENTS.md | من فعل ماذا |
