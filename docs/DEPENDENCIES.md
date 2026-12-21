# الاعتماديات

| المكون | الإصدار | أين | الترخيص |
|---|---|---|---|
| `postgres` (postgres.js) | 4.3.0 مثبّت | الخادم على Supabase (`server/deno.json`) والاختبارات | Unlicense |
| `@electric-sql/pglite` | 0.6.3 مثبّت | الاختبارات والعرض المحلي فقط | Apache-2.0 |
| Deno (Supabase Edge Runtime) وPostgres | يديرهما Supabase | الإنتاج | MIT · PostgreSQL |
| Node.js | 26 | الاختبارات والبناء والتركيب فقط | MIT |
| إجراءات GitHub الرسمية (`actions/*`) | مثبتة ببصمة commit | النشر والنسخ | MIT |
| تطبيق الهاتف | **لا شيء** | — | — |

لا اعتماديات متعدية للمكتبتين. `package-lock.json` محفوظ، والتثبيت بـ`npm ci --ignore-scripts`.

## التحديث

1. غيّر الإصدار في `package.json` **و** `server/deno.json` معاً (اختبار آلي يرفض الاختلاف).
2. `npm audit` ثم `npm test` (يشغّل اختبارات الخادم على السواق الحقيقي أيضاً).
3. `npm run setup` لرفع الخادم.
