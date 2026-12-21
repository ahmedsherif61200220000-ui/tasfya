# نظرة عامة

**الاسم:** إدارة الأموال والتصفية (Tasfya)
**الهدف:** تطبيق هاتف (PWA) بالعربية لمسؤولَين لإدارة رؤوس الأموال التي يسلمها المستثمرون للشركة، والأرباح الشهرية المتفق عليها، والمدفوعات، والتصفية الدورية كل 6 أو 12 شهراً.
**الفلسفة:** أقصى بساطة للمستخدم، أقصى موثوقية للبيانات، أقل تعقيد تقني ضروري.

## التشغيل

```
npm ci --ignore-scripts
npm test                 # كل الاختبارات
npm start                # عرض تجريبي ببيانات وهمية: http://localhost:8090
npm run setup            # تركيب أو تحديث النسخة الحقيقية (DEPLOY_AR.md)
```

بيانات الدخول التجريبية في `data-demo-v6/DEMO_CREDENTIALS.json`، ورمز التحقق: `node scripts/demo-seed.js code admin1`.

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
| DEPLOY_AR.md | التركيب والتحديث |
| AGENTS.md | من فعل ماذا |
