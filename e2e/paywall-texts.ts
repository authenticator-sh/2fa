// The paywall's words in two languages, as the billing server sends them —
// what the e2e mock answers with. The extension ships none of these: they
// come from the server (src/billing/state.ts), and the server's code is not
// in this repository, so the tests keep a copy of the few they need here.
// Any words would do; these are the real ones so a screenshot looks right.

export const PAYWALL_TEXTS: Record<string, Record<string, string>> = 
{
  "en": {
    "copy.default.title": "Protect every account you sign in to",
    "copy.default.body": "Work, email, banking, games — keep every 2FA code in one place, on all your browsers.",
    "backup.title": "Never lose access to your accounts.",
    "backup.body": "Securely back up your 2FA codes and restore them anytime, anywhere.",
    "point.unlimited.title": "Unlimited accounts",
    "point.unlimited": "As many accounts as you need",
    "point.private.title": "Encrypted & private",
    "point.private": "We can't see your keys",
    "point.backup.title": "Cloud backup",
    "point.backup": "Encrypted backup in the cloud",
    "point.auto.title": "Automatic backups",
    "point.auto": "Updates itself when accounts change",
    "point.restore.title": "Restore anywhere",
    "point.restore": "Restore it on a new computer",
    "legal": "Secure payment by Stripe · Cancel anytime"
  },
  "ru": {
    "copy.default.title": "Защитите каждый аккаунт, в который входите",
    "copy.default.body": "Работа, почта, банки, игры — все коды 2FA в одном месте и во всех ваших браузерах.",
    "backup.title": "Никогда не теряйте доступ к аккаунтам.",
    "backup.body": "Надёжно сохраните коды 2FA и восстанавливайте их когда угодно и где угодно.",
    "point.unlimited.title": "Без ограничений",
    "point.unlimited": "Сколько угодно аккаунтов",
    "point.private.title": "Зашифровано и приватно",
    "point.private": "Ключи не видим даже мы",
    "point.backup.title": "Копия в облаке",
    "point.backup": "Зашифрованная копия в облаке",
    "point.auto.title": "Автоматические копии",
    "point.auto": "Обновляется сам при изменениях",
    "point.restore.title": "Восстановить где угодно",
    "point.restore": "Восстановление на новом компьютере",
    "legal": "Безопасная оплата через Stripe · Отмена в любой момент"
  }
}
;
