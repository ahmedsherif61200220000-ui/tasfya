# مخطط قاعدة البيانات

Postgres، المخطط `tasfya`. التعريف الكامل والترحيلات في `server/db.js`، وتُنفَّذ وحدها عند أول طلب. المبالغ `bigint` بالقرش، والنِسَب بجزء من المليون.

## جداول لا تُعدَّل ولا تُحذف

تمنع triggers أي `UPDATE` أو `DELETE` أو `TRUNCATE`، ولكل سطر نسخة في سجل التدقيق.

| الجدول | المحتوى |
|---|---|
| `deposits` · `deposit_cancellations` | الإيداعات · إلغاء إيداع خاطئ |
| `rate_changes` · `rate_change_cancellations` | تغيير النسبة من دورة معيّنة · إلغاؤه |
| `withdrawals` · `withdrawal_cancellations` | السحب الجزئي والكامل بتاريخه · إلغاؤه |
| `closures` · `closure_reversals` | التصفية بكل أرقامها · تصحيحها |
| `ledger` | كل حركة مالية برقم إيصال متتالٍ، و`reversal_of` للإلغاء (مرة واحدة لكل حركة) |
| `audit_log` | سجل متسلسل بـHMAC-SHA256 |

أنواع الحركات: `CAPITAL_IN`، `CAPITAL_OUT`، `PROFIT`، `SETTLEMENT_PAYOUT`، `SETTLEMENT_REFUND`، `EXPENSE`، `CASH_IN`، `CASH_OUT`، `REVERSAL`.

## جداول قابلة للتعديل (كل تعديل ببصمة في سجل التدقيق)

`investors` · `fixed_expenses` · `users` · `settings`، ومعها جداول تشغيل: `sessions` (الرمز مُجزَّأ فقط) و`login_failures` و`idempotency`، و`meta` (الإصدار، عداد الإيصالات، حالة النسخ).

الحقول المشفّرة على الهاتف تُخزَّن كنص يبدأ بـ`e1.`.

## ما يُحسب ولا يُخزَّن

الدورات، شهور الأرباح، المتبقي، المستحقات، رصيد النقدية، التوقعات. لا يوجد عمود "رصيد" يمكن تعديله.
