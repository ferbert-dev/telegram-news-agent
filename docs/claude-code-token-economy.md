# Экономия токенов в Claude Code

## Что уже в репозитории

- `.claude/settings.json`: `opusplan` (Opus в режиме плана, Sonnet при выполнении). Режим плана: Shift+Tab.
- `.claude/agents/repo-scanner.md`: сканирование на Sonnet с низким effort.
- `.claude/agents/deep-thinker.md`: сложные вопросы на Opus.
- `CLAUDE.md`: правило отвечать кратко.

Привычки: `/clear` между задачами, `/usage` чтобы видеть расход.

## Jev (выбор модели и effort на каждый запрос), только локально

Это мод `jev-model-router` из `davila7/claude-code-templates` (MIT). Нужен Claude Code 2.1.259+.
Решение принимает Jev через OpenRouter (платно, по ключу OpenRouter); сами модели работают по вашей подписке.

1. В корне локального клона этого репозитория:

       npx claude-code-templates@latest --mod productivity/jev-model-router

2. Запуск (в первый раз подтвердить доверие к папке):

       CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude

3. В `/config` у мода: `provider` = `openrouter`, ключ в `openrouterApiKey`.
   Ключ вводить именно через `/config`: значение, вписанное руками в `settings.json`, мод не получает.
4. Проверка: в начале сессии строка `[jev-model-router] ready on openrouter`.

Важно:

- С `provider: openrouter` полный текст каждого запроса уходит в OpenRouter. По умолчанию (`builtin`) не уходит ничего.
- `routeMainModel` лучше оставить выключенным: смена модели посреди сессии сбрасывает кэш промпта.
- `routeSubagentModel` (включён) может выбрать субагенту другую модель, чем указана в `.claude/agents/`.
- Мод в раннем доступе. В облачных сессиях не проверялся.
